"""A vault in memory, for tests: no network, no server, no model.

``FakeVault`` answers the connector API the way a Sigil site does (the same
paths, the same JSON and the same error codes) and plays the person's side:
it makes folders, writes memories, grants folders to an app and gives an app a
memory of its own. Everything it stores is ciphertext made with the same code
as a real vault, so a client that works against it encrypts and decrypts for
real.

    vault = FakeVault()
    key = vault.new_app("Tutor", memory=True)
    sigil = SigilClient(vault.url, key, "Tutor", transport=vault)
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from typing import Any, Optional
from urllib.parse import parse_qs, urlsplit

from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from . import _js
from .box import app_box_tag, open_sealed_json
from .client import HttpRequest, HttpResponse
from .crypto import encrypt_json, random_id
from .encoding import to_base64url
from .inbox import proposal_context
from .keys import AAD, app_keys, format_app_key, token_hash
from .vault import OpenFolder, build_memory, decrypt_memory, encrypt_memory, folder_meta, wrap_grant


@dataclass
class _App:
    id: str
    name: str
    secret: bytes
    grants: dict[str, str] = field(default_factory=dict)  # folder id -> "read" | "write"
    home: Optional[str] = None
    rules: dict[str, bool] = field(default_factory=dict)
    suggest: bool = False
    revoked: bool = False


class FakeVault:
    """A person's vault and the site that keeps it, in memory. Use it as a client's ``transport``."""

    def __init__(self, url: str = "https://vault.test") -> None:
        self.url = url
        self.folders: dict[str, dict] = {}
        self._keys: dict[str, OpenFolder] = {}
        self.memories: dict[str, dict] = {}
        self.apps: dict[str, _App] = {}
        self.log: list[dict] = []
        self.sent: list[str] = []
        self.proposals: list[dict] = []
        self.scores: dict = {"windowDays": 90, "countsDays": 30, "owners": 0, "apps": []}
        self._box = X25519PrivateKey.generate()
        self.box_public_key = to_base64url(self._box.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw))
        self._clock = 0

    # ---------------------------------------------------------------- the person's side

    def add_folder(self, name: str, *, kind: Optional[str] = None, redact: Optional[list[str]] = None, protect: Optional[str] = None) -> str:
        folder_id = random_id()
        raw = os.urandom(32)
        meta = folder_meta(name, kind, {"redact": redact or [], **({"protect": protect} if protect else {})})
        self.folders[folder_id] = {"id": folder_id, "meta": encrypt_json(raw, meta, AAD.folder_meta(folder_id)), "protected": bool(protect)}
        self._keys[folder_id] = OpenFolder(id=folder_id, name=meta["name"], raw=raw, kind=kind)
        return folder_id

    def _tick(self) -> str:
        # Memories written one after another get times one second apart, in order.
        self._clock += 1
        return f"2026-12-01T00:{self._clock // 60:02d}:{self._clock % 60:02d}.000Z"

    def add_memory(self, folder_id: str, title: str, body: str, *, tags: Optional[list[str]] = None, source: Optional[dict] = None, cleared: Optional[str] = None, expires_at: Optional[str] = None, edited_at: Optional[str] = None) -> str:
        now = edited_at or self._tick()
        m = build_memory({"title": title, "body": body, "tags": tags, "source": source or {"kind": "note"}, "expiresAt": expires_at, "createdAt": now, "editedAt": now}, folder_id)
        if cleared:
            m["cleared"] = cleared
        self._store(encrypt_memory(self._keys[folder_id], m))
        return m["id"]

    def _store(self, stored: dict) -> None:
        self.memories[stored["id"]] = {**stored, "order": self._tick()}

    def new_app(
        self,
        name: str,
        *,
        read: Optional[list[str]] = None,
        memory: bool = False,
        remember: bool = True,
        recall: bool = True,
        forget: bool = True,
        suggest: bool = False,
    ) -> str:
        """An app key, as the consent screen makes it. With ``memory``, a folder of its own that only it writes."""
        app_id = random_id()
        secret = os.urandom(32)
        app = _App(app_id, name, secret, suggest=suggest)
        for f in read or []:
            app.grants[f] = "read"
        if memory:
            home = self.add_folder(f"{name} memory", kind="agent")
            app.grants[home] = "write"
            app.home = home
            app.rules = {"remember": remember, "recall": recall, "forget": forget}
        self.apps[app_id] = app
        return format_app_key(app_id, secret)

    def revoke(self, app_key_or_id: str) -> None:
        app_id = app_key_or_id.split(".")[1] if app_key_or_id.startswith("sigil_app.") else app_key_or_id
        self.apps[app_id].revoked = True

    def open_memory(self, memory_id: str) -> dict:
        """A stored memory as the person sees it in their vault."""
        stored = self.memories[memory_id]
        return decrypt_memory(self._keys[stored["folderId"]], stored)

    def memories_in(self, folder_id: str) -> list[dict]:
        return [self.open_memory(i) for i, m in self.memories.items() if m["folderId"] == folder_id]

    def open_proposal(self, proposal: dict) -> Any:
        secret = self._box.private_bytes_raw()
        return open_sealed_json(secret, proposal["sealed"], proposal_context(proposal["id"], proposal["appId"]))

    # ---------------------------------------------------------------- the site's side

    def __call__(self, req: HttpRequest) -> HttpResponse:
        if req.body:
            self.sent.append(req.body.decode("utf-8"))
        u = urlsplit(req.url)
        path = u.path
        query = {k: v[0] for k, v in parse_qs(u.query).items()}
        if path == "/api/scores":
            return self._json(200, self.scores)
        prefix = "/api/connector/v1/"
        if not path.startswith(prefix):
            return self._error(404, "Not found.", "not_found")
        token = (req.headers.get("authorization") or "")[len("Bearer ") :]
        app = next((a for a in self.apps.values() if not a.revoked and token_hash(app_keys(a.secret).auth_token) == token_hash(token)), None)
        if not app:
            return self._error(401, "This app key was revoked or is not valid.", "unauthorized")
        body = json.loads(req.body.decode("utf-8")) if req.body else {}
        route = path[len(prefix) :]
        try:
            handler = getattr(self, f"_{req.method.lower()}_{route.replace('-', '_')}")
        except AttributeError:
            return self._error(404, "Not found.", "not_found")
        return handler(app, body, query)

    def _json(self, status: int, value: Any) -> HttpResponse:
        return HttpResponse(status, json.dumps(value))

    def _error(self, status: int, message: str, code: str) -> HttpResponse:
        return self._json(status, {"error": message, "code": code})

    def _wire_folders(self, app: _App, only: Optional[set[str]] = None) -> list[dict]:
        wrap = app_keys(app.secret).wrap_key
        out = []
        for folder_id, mode in app.grants.items():
            if only is not None and folder_id not in only:
                continue
            f = self.folders[folder_id]
            count = sum(1 for m in self.memories.values() if m["folderId"] == folder_id)
            out.append(
                {
                    "id": folder_id,
                    "meta": f["meta"],
                    "wrappedKey": wrap_grant(app.id, wrap, folder_id, self._keys[folder_id].raw),
                    "count": count,
                    "mode": mode,
                    **({"protected": True} if f["protected"] else {}),
                }
            )
        return out

    def _logged(self, app: _App, kind: str, ref: Optional[str], n: int = 1) -> None:
        self.log.append({"app": app.name, "kind": kind, "ref": ref, "count": n})

    def _get_folders(self, app: _App, body: dict, query: dict) -> HttpResponse:
        folders = self._wire_folders(app)
        if app.home and not app.rules.get("recall"):
            folders = [f for f in folders if f["mode"] == "write"]
        self._logged(app, "folders", None, len(folders))
        return self._json(200, {"appId": app.id, "folders": folders})

    def _recall_allowed(self, app: _App) -> Optional[HttpResponse]:
        if app.home and not app.rules.get("recall"):
            return self._error(403, "The person does not let this app recall things.", "recall_off")
        return None

    def _get_index(self, app: _App, body: dict, query: dict) -> HttpResponse:
        refused = self._recall_allowed(app)
        if refused:
            return refused
        want = query.get("protected")
        held = []
        if want:
            if not (want in app.grants and self.folders[want]["protected"]):
                return self._error(404, "This app may not read a protected folder with that id.", "not_protected")
            held.append({"folderId": want, "requestId": random_id(), "state": "pending"})
        memories = [
            {"id": m["id"], "folderId": m["folderId"], "head": m["head"]}
            for m in sorted(self.memories.values(), key=lambda m: m["order"], reverse=True)
            if m["folderId"] in app.grants and not self.folders[m["folderId"]]["protected"]
        ]
        self._logged(app, "index", None, len(memories))
        return self._json(200, {"appId": app.id, "folders": self._wire_folders(app), "memories": memories, "held": held})

    def _post_read(self, app: _App, body: dict, query: dict) -> HttpResponse:
        refused = self._recall_allowed(app)
        if refused:
            return refused
        ids = body.get("ids") or []
        if not 1 <= len(ids) <= 20:
            return self._error(400, "Between 1 and 20 ids.", "invalid")
        found, missing, held = [], [], []
        for i in dict.fromkeys(ids):
            m = self.memories.get(i)
            if not m or m["folderId"] not in app.grants:
                missing.append(i)
            elif self.folders[m["folderId"]]["protected"]:
                held.append({"folderId": m["folderId"], "memoryIds": [i], "requestId": random_id(), "state": "pending"})
            else:
                found.append({k: m[k] for k in ("id", "folderId", "head", "body")})
                self._logged(app, "read", i)
        folders = self._wire_folders(app, {m["folderId"] for m in found})
        return self._json(200, {"appId": app.id, "folders": folders, "memories": found, "missing": missing, "held": held})

    def _get_agent(self, app: _App, body: dict, query: dict) -> HttpResponse:
        if not app.home:
            return self._error(403, "This app key is not an agent. Agents are made in the vault under Agents.", "not_agent")
        return self._json(200, {"appId": app.id, "homeFolderId": app.home, "rules": app.rules, "writable": [app.home], "publicKey": None})

    def _post_remember(self, app: _App, body: dict, query: dict) -> HttpResponse:
        if not app.home:
            return self._error(403, "This app key is not an agent. Agents are made in the vault under Agents.", "not_agent")
        if not app.rules.get("remember"):
            return self._error(403, "The person does not let this app remember things.", "remember_off")
        memories = body.get("memories") or []
        for m in memories:
            if app.grants.get(m["folderId"]) != "write":
                return self._error(403, "This agent may not write that folder.", "read_only")
            existing = self.memories.get(m["id"])
            if existing and app.grants.get(existing["folderId"]) != "write":
                return self._error(403, "This agent may not change that memory.", "read_only")
        for m in memories:
            self._store({"id": m["id"], "folderId": m["folderId"], "head": m["head"], "body": m["body"]})
            self._logged(app, "remember", m["id"])
        return self._json(201, {"appId": app.id, "saved": len(memories)})

    def _post_forget(self, app: _App, body: dict, query: dict) -> HttpResponse:
        if not app.home:
            return self._error(403, "This app key is not an agent. Agents are made in the vault under Agents.", "not_agent")
        if not app.rules.get("forget"):
            return self._error(403, "The person does not let this app forget things.", "forget_off")
        deleted, refused = [], []
        for i in body.get("ids") or []:
            m = self.memories.get(i)
            if not m or app.grants.get(m["folderId"]) != "write":
                refused.append(i)
                continue
            del self.memories[i]
            deleted.append(i)
            self._logged(app, "forget", i)
        return self._json(200, {"appId": app.id, "deleted": deleted, "refused": refused})

    def _post_immune(self, app: _App, body: dict, query: dict) -> HttpResponse:
        self.log.append({"app": "immune", "kind": "injection", "ref": body.get("where"), "count": body.get("count")})
        return self._json(200, {"ok": True})

    def _get_inbox(self, app: _App, body: dict, query: dict) -> HttpResponse:
        tag = app_box_tag(app.secret, self.box_public_key) if app.suggest else None
        return self._json(200, {"appId": app.id, "publicKey": self.box_public_key, "tag": tag})

    def _post_proposals(self, app: _App, body: dict, query: dict) -> HttpResponse:
        if not app.suggest:
            return self._error(403, "The person does not let this app suggest memories.", "suggest_off")
        self.proposals.append({"id": body["id"], "appId": app.id, "sealed": body["sealed"]})
        return self._json(201, {"appId": app.id, "id": body["id"], "createdAt": "2026-12-01T00:00:00.000Z"})


def plain_text(value: str) -> str:
    """A string as it is written in JSON, for checking that plaintext never left the app."""
    return _js.json_dumps(value)[1:-1]
