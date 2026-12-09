"""App keys, the same as packages/core/src/keys.ts.

An app key is one string, "sigil_app.<app id>.<secret>", the secret 32 bytes in
base64url. Two keys come from the secret with HKDF-SHA256 (salt "sigil/hkdf/v1"):

  "sigil:auth:app"  the bearer token the app signs in with (the server keeps only its SHA-256)
  "sigil:wrap:app"  the key that unwraps the folder keys the person granted this app
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass

from . import _js
from .crypto import hkdf
from .encoding import from_base64url, to_base64url

APP_KEY_PREFIX = "sigil_app"
_APP_ID = re.compile(r"[A-Za-z0-9_-]{8,64}")


class AppKeyError(ValueError):
    """The text given as an app key is not one, or is damaged."""


class AAD:
    """The additional authenticated data for each kind of record an app touches."""

    @staticmethod
    def folder_key(folder_id: str) -> str:
        return f"sigil:folder-key:{folder_id}"

    @staticmethod
    def folder_meta(folder_id: str) -> str:
        return f"sigil:folder-meta:{folder_id}"

    @staticmethod
    def memory_head(memory_id: str) -> str:
        return f"sigil:memory-head:{memory_id}"

    @staticmethod
    def memory_body(memory_id: str) -> str:
        return f"sigil:memory-body:{memory_id}"

    @staticmethod
    def app_folder_key(app_id: str, folder_id: str) -> str:
        return f"sigil:app-folder-key:{app_id}:{folder_id}"


@dataclass(frozen=True)
class AppKeyParts:
    app_id: str
    secret: bytes


@dataclass(frozen=True)
class AppKeys:
    auth_token: str
    wrap_key: bytes


def format_app_key(app_id: str, secret: bytes) -> str:
    return f"{APP_KEY_PREFIX}.{app_id}.{to_base64url(secret)}"


def parse_app_key(key: str) -> AppKeyParts:
    if not isinstance(key, str):
        raise AppKeyError("That is not a Sigil app key. It starts with sigil_app.")
    parts = _js.trim(key).split(".")
    if len(parts) != 3 or parts[0] != APP_KEY_PREFIX:
        raise AppKeyError("That is not a Sigil app key. It starts with sigil_app.")
    try:
        secret = from_base64url(parts[2])
    except ValueError as err:
        raise AppKeyError("That Sigil app key is damaged. Copy it again from your vault.") from err
    if len(secret) != 32 or not _APP_ID.fullmatch(parts[1]):
        raise AppKeyError("That Sigil app key is damaged. Copy it again from your vault.")
    return AppKeyParts(app_id=parts[1], secret=secret)


def app_keys(secret: bytes) -> AppKeys:
    return AppKeys(auth_token=to_base64url(hkdf(secret, "sigil:auth:app")), wrap_key=hkdf(secret, "sigil:wrap:app"))


def token_hash(token: str) -> str:
    """SHA-256 hex of a token: what the server stores instead of the token."""
    return hashlib.sha256(_js.utf8(token)).hexdigest()
