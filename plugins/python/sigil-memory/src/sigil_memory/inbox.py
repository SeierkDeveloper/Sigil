"""Suggested memories, the same as packages/core/src/inbox.ts: sealed here to the
vault's public key, so the server holds a proposal it cannot read. Nothing
becomes a memory until the person approves it in their vault."""

from __future__ import annotations

import re
from typing import Any, Optional
from urllib.parse import urlsplit, urlunsplit

from . import _js
from .box import seal_json
from .vault import MAX_TITLE, clean_tags, iso_now

MAX_PROPOSAL_BODY = 100_000
_SPACES = re.compile(rf"[{_js.S}]+")


def proposal_context(proposal_id: str, app_id: str) -> str:
    return f"proposal:{proposal_id}:{app_id}"


def _clean_url(value: str) -> Optional[str]:
    """An http or https address, in the usual written form (the JavaScript client uses the URL class)."""
    try:
        u = urlsplit(_js.trim(value))
        port = u.port
    except ValueError:
        return None
    scheme = u.scheme.lower()
    if scheme not in ("http", "https") or not u.hostname:
        return None
    host = u.hostname.lower()
    if ":" in host:
        host = f"[{host}]"
    if port is not None and not ((scheme == "http" and port == 80) or (scheme == "https" and port == 443)):
        host = f"{host}:{port}"
    userinfo = ""
    if u.username is not None:
        userinfo = u.username + (f":{u.password}" if u.password is not None else "") + "@"
    return urlunsplit((scheme, userinfo + host, u.path or "/", u.query, u.fragment))


def clean_proposal(draft: dict, via: str = "sdk", now: Optional[str] = None) -> dict:
    title = _js.slice_(_js.trim(_SPACES.sub(" ", draft.get("title") or "")), 0, MAX_TITLE)
    body = _js.slice_(_js.trim((draft.get("body") or "").replace("\r\n", "\n")), 0, MAX_PROPOSAL_BODY)
    if not title and not body:
        raise ValueError("A suggested memory needs a title or some text.")
    url = None
    if draft.get("url"):
        clean = _clean_url(str(draft["url"]))
        url = _js.slice_(clean, 0, 2000) if clean else None
    folder_text = draft.get("folder")
    folder = (_js.slice_(_js.trim(folder_text), 0, 120) or None) if isinstance(folder_text, str) else None
    payload: dict[str, Any] = {
        "v": 1,
        "title": title or _js.slice_(body, 0, 80),
        "body": body,
        "tags": clean_tags(draft.get("tags")),
        "folder": folder,
        "url": url,
        "via": via,
        "createdAt": now or iso_now(),
    }
    return payload


def seal_proposal(vault_public_key: bytes, proposal_id: str, app_id: str, payload: dict) -> str:
    return seal_json(vault_public_key, payload, proposal_context(proposal_id, app_id))
