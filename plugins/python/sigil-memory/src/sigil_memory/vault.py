"""Folders and memories as an app sees them, the same as packages/core/src/vault.ts.

A folder's key is wrapped for each app the person shares it with; the app
unwraps it with its own wrap key. The folder's name sits in its meta, encrypted
under the folder key. A memory is two envelopes under the folder key: the head
(title, tags, source, first lines, times) and the body.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from typing import Any, Optional

from . import _js
from .crypto import decrypt_bytes, decrypt_json, encrypt_bytes, encrypt_json, random_id
from .keys import AAD

SOURCE_LABELS = {
    "note": "Written in Sigil",
    "chatgpt": "Imported from ChatGPT",
    "claude": "Imported from Claude",
    "app": "Suggested by an app",
    "web": "Saved from the web",
    "profile": "Self card",
    "brief": "Weekly brief",
    "obsidian": "Imported from Obsidian",
    "apple-notes": "Imported from Apple Notes",
    "gmail": "Imported from Gmail",
    "calendar": "Imported from a calendar",
    "github": "Imported from GitHub",
    "notion": "Imported from Notion",
    "capture": "Captured on a device",
    "agent": "Remembered by an agent",
    "slack": "Synced from Slack",
    "drive": "Synced from Google Drive",
    "meeting": "From a meeting transcript",
    "style": "Learned from your edits",
    "plan": "Planned by your AI self",
    "pack": "From a knowledge pack",
    "story": "A story in a shared memory",
    "person": "A person in a shared memory",
    "model": "A model of you",
    "telegram": "From Telegram",
}

PROTECT_KINDS = ("health", "money", "legal", "other")
REDACT_RULES = ("card", "iban", "account", "national_id", "passport", "phone", "email")

SNIPPET_LENGTH = 240
MAX_TITLE = 300
MAX_TAGS = 32
MAX_TAG_LENGTH = 48
MAX_IMAGE_CHARS = 2_000_000


def source_label(source: dict) -> str:
    kind = source.get("kind")
    ref = source.get("ref")
    if kind == "app" and ref:
        return f"Suggested by {ref}"
    if kind == "agent" and ref:
        return f"Remembered by {ref}"
    if kind == "pack" and ref:
        return f"From the pack {ref}"
    return SOURCE_LABELS.get(kind, "Saved") if isinstance(kind, str) else "Saved"


# ---------------------------------------------------------------- text

_SPEAKER = re.compile(rf"{_js.LINE_START}#{{1,6}}[ \t]+(You|ChatGPT|Claude)[ \t]*{_js.LINE_END}")
_HEADING = re.compile(rf"{_js.LINE_START}#{{1,6}}[ \t]+")
_FENCE = re.compile(rf"{_js.LINE_START}```{_js.DOT}*{_js.LINE_END}")
_SPACES = re.compile(rf"[{_js.S}]+")


def make_snippet(body: str) -> str:
    flat = _SPEAKER.sub(r"\1:", body)
    flat = _HEADING.sub("", flat)
    flat = _FENCE.sub("", flat)
    flat = _js.trim(_SPACES.sub(" ", flat))
    if _js.length(flat) > SNIPPET_LENGTH:
        return f"{_js.trim_end(_js.slice_(flat, 0, SNIPPET_LENGTH - 1))}…"
    return flat


def clean_tags(tags: Optional[list[str]]) -> list[str]:
    seen: dict[str, None] = {}
    for tag in tags or []:
        t = _js.slice_(_SPACES.sub("-", _js.trim(str(tag)).lower()), 0, MAX_TAG_LENGTH)
        if t:
            seen[t] = None
        if len(seen) >= MAX_TAGS:
            break
    return list(seen)


# ---------------------------------------------------------------- times

_ISO = re.compile(
    r"(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?"
    r"(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?"
    r"(Z|[+-]\d{2}:\d{2})?"
)


def iso_now() -> str:
    """new Date().toISOString()"""
    return to_iso(datetime.now(timezone.utc))


def to_iso(dt: datetime) -> str:
    """Date.prototype.toISOString: UTC, milliseconds, a Z."""
    if dt.tzinfo is None:
        dt = dt.astimezone()
    dt = dt.astimezone(timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{dt.microsecond // 1000:03d}Z"


def parse_time(value: Any) -> Optional[datetime]:
    """A time the way new Date() reads ISO text: a date alone is UTC, a time without an offset is local time.

    Other shapes JavaScript guesses at (such as "Dec 31 2026") are not read here and give None.
    """
    if isinstance(value, datetime):
        return value if value.tzinfo else value.astimezone()
    if isinstance(value, date):
        return datetime(value.year, value.month, value.day, tzinfo=timezone.utc)
    if not isinstance(value, str):
        return None
    m = _ISO.fullmatch(value)
    if not m:
        return None
    year, month, day, hour, minute, second, fraction, offset = m.groups()
    try:
        micro = int((fraction or "0")[:3].ljust(3, "0")) * 1000
        naive = datetime(int(year), int(month or 1), int(day or 1), int(hour or 0), int(minute or 0), int(second or 0), micro)
    except ValueError:
        return None
    if offset == "Z":
        return naive.replace(tzinfo=timezone.utc)
    if offset:
        hh, mm = int(offset[1:3]), int(offset[4:6])
        if hh > 23 or mm > 59:
            return None
        delta = timedelta(hours=hh, minutes=mm)
        return naive.replace(tzinfo=timezone(delta if offset[0] == "+" else -delta))
    if hour is None:
        return naive.replace(tzinfo=timezone.utc)
    return naive.astimezone()


def clean_expiry(value: Any) -> Optional[str]:
    """A valid time as an ISO text in UTC, or nothing."""
    if not value:
        return None
    t = parse_time(value)
    return to_iso(t) if t else None


def time_ms(value: Any) -> Optional[float]:
    """new Date(value).getTime(), or None where JavaScript gives NaN."""
    t = parse_time(value)
    return t.timestamp() * 1000 if t else None


_WHEN = re.compile(r"\d{4}(-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?)?")
_PERSON = re.compile(r"[A-Za-z0-9_-]{8,64}")
_IMAGE_DATA = re.compile(r"[A-Za-z0-9+/]+=*")


def clean_when(value: Optional[str]) -> Optional[str]:
    v = _js.trim(value or "")
    return v if _WHEN.fullmatch(v) else None


def clean_people(value: Any) -> list[str]:
    if not isinstance(value, list):
        return []
    out: dict[str, None] = {}
    for x in value:
        s = _js_string(x)
        if _PERSON.fullmatch(s):
            out[s] = None
    return list(out)[:50]


def clean_image(value: Any) -> Optional[dict]:
    if not isinstance(value, dict):
        return None
    t = value.get("type")
    kind = t if t in ("image/jpeg", "image/png", "image/webp") else None
    d = value.get("data")
    data = d if isinstance(d, str) and _IMAGE_DATA.fullmatch(d) and len(d) <= MAX_IMAGE_CHARS else None
    return {"type": kind, "data": data} if kind and data else None


def clean_guard(value: Any) -> dict:
    v = value if isinstance(value, dict) else {}
    protect = v.get("protect") if v.get("protect") in PROTECT_KINDS else None
    redact = [r for r in REDACT_RULES if r in v["redact"]] if isinstance(v.get("redact"), list) else []
    out: dict[str, Any] = {}
    if protect:
        out["protect"] = protect
    if redact:
        out["redact"] = redact
    return out


def _js_string(x: Any) -> str:
    if x is None:
        return "null"
    if x is True:
        return "true"
    if x is False:
        return "false"
    return str(x)


# ---------------------------------------------------------------- folders


@dataclass
class OpenFolder:
    id: str
    name: str
    raw: bytes = field(repr=False)
    kind: Optional[str] = None
    protect: Optional[str] = None
    redact: Optional[list[str]] = None


def open_grant(app_id: str, wrap_key: bytes, folder_id: str, wrapped_key: str) -> bytes:
    """Turns a grant back into the folder key with the app's own wrap key."""
    return decrypt_bytes(wrap_key, wrapped_key, AAD.app_folder_key(app_id, folder_id))


def wrap_grant(app_id: str, wrap_key: bytes, folder_id: str, raw: bytes) -> str:
    """What the vault does when it grants an app a folder (used by the test vault)."""
    return encrypt_bytes(wrap_key, raw, AAD.app_folder_key(app_id, folder_id))


def open_folder_with_raw(folder_id: str, meta: str, raw: bytes) -> OpenFolder:
    m = decrypt_json(raw, meta, AAD.folder_meta(folder_id))
    if not isinstance(m, dict):
        m = {}
    guard = clean_guard(m)
    kind = m.get("kind") if m.get("kind") in ("profile", "agent") else None
    return OpenFolder(id=folder_id, name=m.get("name"), raw=raw, kind=kind, protect=guard.get("protect"), redact=guard.get("redact"))


def folder_meta(name: str, kind: Optional[str] = None, guard: Optional[dict] = None) -> dict:
    clean = _js.slice_(_js.trim(name), 0, 120) or "Untitled"
    out: dict[str, Any] = {"name": clean}
    if kind:
        out["kind"] = kind
    out.update(clean_guard(guard or {}))
    return out


# ---------------------------------------------------------------- memories


def build_memory(draft: dict, folder_id: str, memory_id: Optional[str] = None, now: Optional[str] = None) -> dict:
    """A new memory from a draft: title, body, tags, source, expiry. Ids and times filled in."""
    memory_id = memory_id or random_id()
    now = now or iso_now()
    body = draft.get("body") or ""
    expires_at = clean_expiry(draft.get("expiresAt"))
    image = clean_image(draft.get("image"))
    when = clean_when(draft.get("when"))
    people = clean_people(draft.get("people"))
    memory: dict[str, Any] = {
        "id": memory_id,
        "folderId": folder_id,
        "title": _js.slice_(_js.trim(draft.get("title") or "") or "Untitled", 0, MAX_TITLE),
        "body": body,
        "tags": clean_tags(draft.get("tags")),
        "source": draft.get("source") or {"kind": "note"},
        "snippet": make_snippet(body),
        "createdAt": draft.get("createdAt") or now,
        "editedAt": draft.get("editedAt") or now,
    }
    if expires_at:
        memory["expiresAt"] = expires_at
    if image:
        memory["image"] = image
    if when:
        memory["when"] = when
    if people:
        memory["people"] = people
    return memory


def encrypt_memory(folder: OpenFolder, memory: dict) -> dict:
    if memory["folderId"] != folder.id:
        raise ValueError("Memory and folder do not match.")
    if memory.get("pending"):
        raise ValueError("This memory is still opening. Try again in a moment.")
    head: dict[str, Any] = {
        "title": memory["title"],
        "tags": memory["tags"],
        "source": memory["source"],
        "snippet": make_snippet(memory["body"]),
        "createdAt": memory["createdAt"],
        "editedAt": memory["editedAt"],
    }
    if memory.get("expiresAt"):
        head["expiresAt"] = memory["expiresAt"]
    if memory.get("when"):
        head["when"] = memory["when"]
    if memory.get("people"):
        head["people"] = memory["people"]
    if memory.get("cleared"):
        head["cleared"] = memory["cleared"]
    body = {"body": memory["body"], "image": memory["image"]} if memory.get("image") else {"body": memory["body"]}
    return {
        "id": memory["id"],
        "folderId": memory["folderId"],
        "head": encrypt_json(folder.raw, head, AAD.memory_head(memory["id"])),
        "body": encrypt_json(folder.raw, body, AAD.memory_body(memory["id"])),
    }


def decrypt_head(folder: OpenFolder, memory_id: str, head: str) -> dict:
    return decrypt_json(folder.raw, head, AAD.memory_head(memory_id))


def decrypt_memory(folder: OpenFolder, stored: dict) -> dict:
    head = decrypt_head(folder, stored["id"], stored["head"])
    if not stored.get("body"):
        raise ValueError("This memory was sent without its body.")
    content = decrypt_json(folder.raw, stored["body"], AAD.memory_body(stored["id"]))
    out = {**head, "id": stored["id"], "folderId": stored["folderId"], "body": content.get("body")}
    img = clean_image(content.get("image"))
    if img:
        out["image"] = img
    return out


def is_profile_memory(m: dict) -> bool:
    return (m.get("source") or {}).get("kind") == "profile"
