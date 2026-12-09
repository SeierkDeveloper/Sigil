"""The client side of an app key, the same as VaultClient in packages/core/src/client.ts
and SigilClient in packages/sdk.

It holds one app key, asks the vault for the ciphertext that key was granted,
and decrypts it here, where the app runs. What the app remembers is encrypted
here with its own folder's key before it is sent. Nothing is cached between
calls, so a revoked key stops working on the very next request.
"""

from __future__ import annotations

import json
import math
import re
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable, Iterable, Optional, Sequence, Union
from urllib.parse import quote, urlsplit

from . import _js
from .box import decode_box_public_key, verify_app_box_tag
from .crypto import random_id
from .immune import TRUSTED_SOURCES, cleared_hash, flagged, is_held, neutralise, reasons, scan_memory, scan_text, strip_hidden
from .inbox import clean_proposal, seal_proposal
from .keys import app_keys, parse_app_key
from .protect import redact_memory
from .search import search as run_search
from .types import AppMemory, Folder, Forgotten, Head, HeldRead, Memory, ReadResult, Remembered, SearchResult, SigilError, Withheld
from .vault import (
    OpenFolder,
    build_memory,
    decrypt_head,
    decrypt_memory,
    encrypt_memory,
    is_profile_memory,
    open_folder_with_raw,
    open_grant,
    source_label,
    time_ms,
)

USER_AGENT = "sigil-memory-python"

NO_MEMORY = (
    "This app has no memory of its own in this vault. Ask for one with requestAccess({ memory: true }) "
    "in the JavaScript SDK, or in the vault under Agents; the person decides."
)


@dataclass
class HttpRequest:
    method: str
    url: str
    headers: dict[str, str]
    body: Optional[bytes] = None


@dataclass
class HttpResponse:
    status: int
    text: str
    headers: dict[str, str] = field(default_factory=dict)

    @property
    def ok(self) -> bool:
        return 200 <= self.status < 300


Transport = Callable[[HttpRequest], HttpResponse]


def urllib_transport(timeout: float = 30.0) -> Transport:
    """Plain HTTP with the standard library."""

    def send(req: HttpRequest) -> HttpResponse:
        r = urllib.request.Request(req.url, data=req.body, method=req.method, headers=req.headers)
        try:
            with urllib.request.urlopen(r, timeout=timeout) as res:  # noqa: S310 (the vault address is the caller's)
                return HttpResponse(res.status, res.read().decode("utf-8", "replace"), dict(res.headers))
        except urllib.error.HTTPError as err:
            return HttpResponse(err.code, err.read().decode("utf-8", "replace"), dict(err.headers or {}))

    return send


def vault_origin(vault: str) -> str:
    """new URL(vault).origin: scheme, host and a port other than the default."""
    try:
        u = urlsplit(_js.trim(vault))
        port = u.port
    except ValueError as err:
        raise SigilError("The vault address is not valid.", 0, "invalid") from err
    scheme = u.scheme.lower()
    if scheme not in ("http", "https") or not u.hostname:
        raise SigilError("The vault address is not valid. It starts with https://", 0, "invalid")
    host = u.hostname.lower()
    if ":" in host:
        host = f"[{host}]"
    if port is not None and not ((scheme == "http" and port == 80) or (scheme == "https" and port == 443)):
        host = f"{host}:{port}"
    return f"{scheme}://{host}"


_URI_SAFE = "!~*'()"  # what encodeURIComponent leaves as it is, besides letters, digits and -_.
_CODE = re.compile(r"[a-z_]{1,40}")
_SPACES = re.compile(rf"[{_js.S}]+")
_LINES = re.compile(r"\r?\n")


def _title_from(text: str) -> str:
    line = next((l for l in _LINES.split(text) if _js.trim(l)), "")
    t = _SPACES.sub(" ", _js.trim(line))
    return f"{_js.trim_end(_js.slice_(t, 0, 77))}..." if _js.length(t) > 80 else t


def _now_ms() -> float:
    return datetime.now(timezone.utc).timestamp() * 1000


def _clamp_limit(value: Optional[float], default: int, low: int, high: int) -> int:
    v = default if value is None else value
    return int(min(max(v, low), high))


class SigilClient:
    """Reads what the person allowed, and keeps the app's own memory of them, decrypting and encrypting here.

    ``vault`` is the address of the person's Sigil site, ``app_key`` the key their
    vault made for your app (``sigil_app.<app id>.<secret>``). Keep the key as you
    would a password. ``app_name`` is written as the source of what the app
    remembers ("Remembered by <app_name>").

    The key comes from the person: through ``requestAccess({ memory: true })`` of
    the JavaScript SDK in your web app, or made in their vault under Agents and
    pasted into your app. There is no consent window in Python.
    """

    def __init__(
        self,
        vault: str,
        app_key: str,
        app_name: Optional[str] = None,
        *,
        transport: Optional[Transport] = None,
        timeout: float = 30.0,
        user_agent: Optional[str] = USER_AGENT,
    ) -> None:
        parts = parse_app_key(app_key)
        self.app_id = parts.app_id
        self._secret = parts.secret
        keys = app_keys(parts.secret)
        self._auth_token = keys.auth_token
        self._wrap_key = keys.wrap_key
        self.vault = vault_origin(vault)
        self._transport = transport or urllib_transport(timeout)
        self._user_agent = user_agent
        self._name = _js.slice_(_js.trim(_SPACES.sub(" ", app_name or "")), 0, 80)
        #: Protected folders the last index left out, by name.
        self.last_skipped: list[str] = []
        #: The reads the server held back last.
        self.last_held: list[HeldRead] = []

    def __repr__(self) -> str:
        return f"SigilClient(vault={self.vault!r}, app_id={self.app_id!r})"

    # ---------------------------------------------------------------- the wire

    def _send(self, req: HttpRequest) -> HttpResponse:
        try:
            return self._transport(req)
        except SigilError:
            raise
        except Exception as err:  # noqa: BLE001 (any failure to reach the vault)
            raise SigilError(f"Could not reach Sigil at {self.vault}: {err}", 0, "network") from err

    def _call(self, method: str, path: str, body: Any = None) -> dict:
        headers = {"authorization": f"Bearer {self._auth_token}"}
        if self._user_agent:
            headers["user-agent"] = self._user_agent
        data = None
        if body is not None:
            headers["content-type"] = "application/json"
            data = _js.utf8(_js.json_dumps(body))
        res = self._send(HttpRequest(method, f"{self.vault}/api/connector/v1/{path}", headers, data))
        parsed: Any = {}
        try:
            parsed = json.loads(res.text) if res.text else {}
        except ValueError:
            parsed = {}
        if not isinstance(parsed, dict):
            parsed = {}
        if not res.ok:
            err = parsed.get("error")
            code = parsed.get("code")
            raise SigilError(
                err[:500] if isinstance(err, str) else f"Sigil answered {res.status}.",
                res.status,
                code if isinstance(code, str) and _CODE.fullmatch(code) else "error",
                True,
            )
        return parsed

    def _open_folders(self, wire: Iterable[dict]) -> dict[str, OpenFolder]:
        out: dict[str, OpenFolder] = {}
        for f in wire:
            raw = open_grant(self.app_id, self._wrap_key, f["id"], f["wrappedKey"])
            out[f["id"]] = open_folder_with_raw(f["id"], f["meta"], raw)
        return out

    # ---------------------------------------------------------------- reading

    def folders(self) -> list[Folder]:
        """The folders this app may read, with how many memories each holds."""
        r = self._call("GET", "folders")
        opened = self._open_folders(r["folders"])
        return [Folder(id=f["id"], name=opened[f["id"]].name, memories=f["count"], kind=opened[f["id"]].kind, protected=bool(f.get("protected"))) for f in r["folders"]]

    def heads(self, folder: Optional[str] = None) -> list[Head]:
        """Titles, tags and first lines of every memory this app may see, decrypted here and masked
        with each folder's redaction rules. Protected folders are left out; naming one in ``folder``
        asks the person for a look at it."""
        r = self._call("GET", "index")
        opened = self._open_folders(r["folders"])
        wanted = _js.trim(folder).lower() if folder else None
        guarded = [opened[f["id"]] for f in r["folders"] if f.get("protected")]
        asked = next((f for f in guarded if (f.name or "").lower() == wanted or f.id == folder), None) if wanted else None
        self.last_held = []
        if asked:
            r = self._call("GET", f"index?protected={quote(asked.id, safe=_URI_SAFE)}")
            opened = self._open_folders(r["folders"])
            self.last_held = [HeldRead(h["folderId"], asked.name, h.get("memoryIds") or [], h["requestId"], h["state"]) for h in r.get("held") or []]
        shown = {m["folderId"] for m in r["memories"]}
        self.last_skipped = [f.name for f in guarded if f.id not in shown]
        now = _now_ms()
        out: list[Head] = []
        for m in r["memories"]:
            f = opened.get(m["folderId"])
            if not f:
                continue
            if wanted and (f.name or "").lower() != wanted and f.id != folder:
                continue
            head = decrypt_head(f, m["id"], m["head"])
            # An expired memory waits in the person's Expired view and is not offered to apps.
            expires = time_ms(head["expiresAt"]) if head.get("expiresAt") else None
            if expires is not None and expires <= now:
                continue
            masked = redact_memory({**head, "body": ""}, f.redact)
            kind = (head.get("source") or {}).get("kind")
            # What the heads show (title and first lines) is checked too; a held one is not offered at all.
            if kind not in TRUSTED_SOURCES and not head.get("cleared") and flagged(scan_text(f"{head['title']}\n{head['snippet']}"), "normal"):
                continue
            out.append(
                Head(
                    id=m["id"],
                    folder_id=f.id,
                    folder=f.name,
                    title=strip_hidden(masked["title"]),
                    tags=masked["tags"],
                    snippet=strip_hidden(masked["snippet"]),
                    source=masked["source"],
                    created_at=masked["createdAt"],
                    edited_at=masked["editedAt"],
                    expires_at=masked.get("expiresAt"),
                )
            )
        return out

    def search(self, query: str, folder: Optional[str] = None, limit: Optional[int] = None) -> list[SearchResult]:
        """Searches titles, tags and first lines, here. The query never leaves this machine."""
        heads = self.heads(folder)
        n = _clamp_limit(limit, 10, 1, 50)
        return [SearchResult(h.id, h.title, h.folder, h.tags, h.snippet, h.edited_at, "words") for h, _ in run_search(heads, query, n)]

    def read(self, ids: Sequence[str]) -> ReadResult:
        """Reads whole memories by id, masked with each folder's redaction rules. Each read lands in the
        person's read log. A memory from outside the vault with hidden instructions is withheld."""
        r = self._call("POST", "read", {"ids": list(ids)})
        opened = self._open_folders(r["folders"])
        memories: list[Memory] = []
        withheld: list[Withheld] = []
        neutralised = 0
        for m in r["memories"]:
            f = opened.get(m["folderId"])
            if not f:
                continue
            mem = decrypt_memory(f, m)
            if is_held(mem):
                withheld.append(Withheld(mem["id"], strip_hidden(mem["title"]), reasons(scan_memory(mem))))
                continue
            approved = bool(mem.get("cleared")) and mem.get("cleared") == cleared_hash(mem["body"])
            full = redact_memory(mem, f.redact)
            kind = (full.get("source") or {}).get("kind")
            if approved or kind in TRUSTED_SOURCES:
                text, removed = strip_hidden(full["body"]), 0
            else:
                text, removed = neutralise(full["body"])
            if removed:
                neutralised += 1
            memories.append(
                Memory(
                    id=full["id"],
                    title=strip_hidden(full["title"]),
                    folder=f.name,
                    tags=full["tags"],
                    source=source_label(full["source"]),
                    created_at=full["createdAt"],
                    edited_at=full["editedAt"],
                    body=text,
                    kind=kind,
                    cleared=cleared_hash(text) if approved else None,
                )
            )
        if withheld or neutralised:
            self._report_caught(len(withheld) + neutralised)
        held = [HeldRead(h["folderId"], "a protected folder", h.get("memoryIds") or [], h["requestId"], h["state"]) for h in r.get("held") or []]
        self.last_held = held
        return ReadResult(memories, list(r.get("missing") or []), held, withheld)

    def _report_caught(self, count: int) -> None:
        """Puts what the immune system caught on the person's record: a count, never the text."""
        try:
            self._call("POST", "immune", {"where": "connector", "count": min(count, 10_000)})
        except SigilError:
            pass

    def profile(self) -> Optional[Memory]:
        """The Self card, if the person gave this app its folder."""
        heads = [h for h in self.heads() if is_profile_memory({"source": h.source})]
        if not heads:
            return None
        card = sorted(heads, key=lambda h: _js.to_units(h.edited_at), reverse=True)[0]
        memories = self.read([card.id]).memories
        return memories[0] if memories else None

    def app_scores(self, app: Optional[str] = None) -> dict:
        """How apps read people's vaults on this site, from the privacy scores owners shared. The app key is not sent."""
        return fetch_app_scores(self.vault, app=app, transport=self._transport)

    # ---------------------------------------------------------------- suggesting

    def _inbox_key(self) -> bytes:
        r = self._call("GET", "inbox")
        if not r.get("tag") or not verify_app_box_tag(self._secret, r.get("publicKey"), r.get("tag")):
            raise SigilError(
                "The vault public key could not be verified, so nothing was sent. Turn suggestions off and on again for this app in your vault.",
                0,
                "unverified_key",
            )
        return decode_box_public_key(r["publicKey"])

    def suggest(self, title: str = "", body: str = "", *, tags: Optional[list[str]] = None, folder: Optional[str] = None, url: Optional[str] = None) -> dict:
        """Suggests a memory to the person's inbox, sealed here for their vault. Needs their permission."""
        try:
            payload = clean_proposal({"title": title, "body": body, "tags": tags, "folder": folder, "url": url}, "sdk")
        except ValueError as err:
            raise SigilError(str(err), 0, "invalid") from err
        public_key = self._inbox_key()
        proposal_id = random_id()
        sealed = seal_proposal(public_key, proposal_id, self.app_id, payload)
        self._call("POST", "proposals", {"id": proposal_id, "sealed": sealed})
        return {"id": proposal_id}

    # ---------------------------------------------------------------- a memory of its own

    def _agent_record(self) -> Optional[dict]:
        try:
            return self._call("GET", "agent")
        except SigilError as err:
            if err.code == "not_agent":
                return None
            raise

    def _home_folder(self, home: str) -> OpenFolder:
        r = self._call("GET", "folders")
        wire = next((f for f in r["folders"] if f["id"] == home and f.get("mode") == "write"), None)
        if not wire:
            raise SigilError("This app's own memory folder is not available. The person may have removed it.", 403, "read_only")
        return self._open_folders([wire])[wire["id"]]

    def memory(self) -> Optional[AppMemory]:
        """The memory of its own your app was given (its folder and what it may do), or None when it only reads."""
        a = self._agent_record()
        if not a:
            return None
        f = self._home_folder(a["homeFolderId"])
        rules = a.get("rules") or {}
        return AppMemory(a["homeFolderId"], f.name, bool(rules.get("remember")), bool(rules.get("recall")), bool(rules.get("forget")))

    def remember(
        self,
        text: Union[str, dict],
        *,
        title: Optional[str] = None,
        tags: Optional[list[str]] = None,
        expires_at: Union[str, datetime, None] = None,
    ) -> Remembered:
        """Remembers something about the person, in your app's own folder of their vault.
        Encrypted here before it is sent; the person sees it in their vault."""
        if isinstance(text, dict):
            title = text.get("title", title)
            tags = text.get("tags", tags)
            expires_at = text.get("expiresAt", text.get("expires_at", expires_at))
            text = text.get("text")
        body = _js.trim("" if text is None else str(text))
        if not body:
            raise SigilError("A memory needs some text.", 0, "invalid")
        a = self._agent_record()
        if not a:
            raise SigilError(NO_MEMORY, 403, "no_memory")
        if not (a.get("rules") or {}).get("remember"):
            raise SigilError("The person does not let this app remember things. They can allow it in their vault, under Agents.", 403, "remember_off")
        f = self._home_folder(a["homeFolderId"])
        source: dict[str, Any] = {"kind": "agent"}
        if self._name:
            source["ref"] = self._name
        memory = build_memory(
            {"title": _js.trim(title or "") or _title_from(body), "body": body, "tags": tags, "expiresAt": expires_at, "source": source},
            f.id,
        )
        self._call("POST", "remember", {"memories": [encrypt_memory(f, memory)]})
        return Remembered(memory["id"], f.name)

    def recall(self, query: str = "", *, limit: Optional[int] = None, folder: Optional[str] = None) -> list[Memory]:
        """The memories that best match a question, in full: from your own folder and any folder the
        person let you read. The search runs here. An empty question gives the newest."""
        n = _clamp_limit(None if limit is None else math.floor(limit), 5, 1, 20)
        q = _js.trim(query or "")
        if q:
            ids = [h.id for h in self.search(q, folder=folder, limit=n)]
        else:
            heads = sorted(self.heads(folder), key=lambda h: _js.to_units(h.edited_at), reverse=True)
            ids = [h.id for h in heads[:n]]
        if not ids:
            return []
        by_id = {m.id: m for m in self.read(ids).memories}
        return [by_id[i] for i in ids if i in by_id]

    def forget(self, ids: Union[str, Sequence[str]]) -> Forgotten:
        """Deletes memories from your own folder. You can never delete anything else."""
        given = [ids] if isinstance(ids, str) else list(ids or [])
        lst = list(dict.fromkeys(x for x in given if isinstance(x, str) and x))
        if not lst:
            return Forgotten([], [])
        if not self._agent_record():
            raise SigilError(NO_MEMORY, 403, "no_memory")
        r = self._call("POST", "forget", {"ids": lst[:50]})
        return Forgotten(list(r.get("deleted") or []), [*(r.get("refused") or []), *lst[50:]])

    def context(self, query: str = "", *, limit: Optional[int] = None, max_chars: Optional[int] = None) -> str:
        """What you know about the person that bears on a question, as one block of text for a model's prompt. Empty when nothing matches."""
        memories = self.recall(query, limit=5 if limit is None else limit)
        return format_context(memories, 4000 if max_chars is None else max_chars)


def _field(m: Any, *names: str) -> Any:
    for n in names:
        if isinstance(m, dict):
            if n in m:
                return m[n]
        elif hasattr(m, n):
            return getattr(m, n)
    raise KeyError(names[0])


def format_context(memories: Sequence[Any], max_chars: float = 4000) -> str:
    """Memories as one block of text for a prompt: title, date and text of each, in the order given, cut to a length."""
    cap = max(200, math.floor(max_chars))
    lines: list[str] = []
    used = 0
    for m in memories:
        body = _js.trim(_SPACES.sub(" ", _field(m, "body")))
        line = f"- {_field(m, 'title')} ({_js.slice_(_field(m, 'edited_at', 'editedAt'), 0, 10)}, {_field(m, 'folder')}): {body}"
        size = _js.length(line)
        if used + size + 1 > cap:
            room = cap - used - 4
            if room > 60:
                lines.append(f"{_js.trim_end(_js.slice_(line, 0, room))}...")
            break
        lines.append(line)
        used += size + 1
    return "What this person's Sigil vault says that may bear on this:\n" + "\n".join(lines) if lines else ""


def fetch_app_scores(vault: str, app: Optional[str] = None, transport: Optional[Transport] = None) -> dict:
    """How apps read people's vaults on a Sigil site, from the privacy scores owners chose to share.
    Public: no app key is needed or sent."""
    base = vault_origin(vault)
    send = transport or urllib_transport()
    url = f"{base}/api/scores" + (f"?app={quote(app, safe=_URI_SAFE)}" if app else "")
    try:
        res = send(HttpRequest("GET", url, {"accept": "application/json"}))
    except Exception as err:  # noqa: BLE001
        raise SigilError(f"Could not reach Sigil at {base}: {err}", 0, "network") from err
    if not res.ok:
        raise SigilError(f"Sigil answered {res.status}.", res.status, "invalid" if res.status == 400 else "error")
    try:
        body = json.loads(res.text)
    except ValueError as err:
        raise SigilError("Sigil sent shared scores in a form this client does not know.", 0, "invalid") from err
    if not isinstance(body, dict) or not isinstance(body.get("apps"), list):
        raise SigilError("Sigil sent shared scores in a form this client does not know.", 0, "invalid")
    return body


def app_scores(vault: str, app: Optional[str] = None, transport: Optional[Transport] = None) -> dict:
    return fetch_app_scores(vault, app, transport)
