"""Byte helpers, the same as packages/core/src/encoding.ts."""

from __future__ import annotations

import base64
import hmac
import re

_B64URL = re.compile(r"[A-Za-z0-9_-]*")


def to_base64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def from_base64url(text: str) -> bytes:
    """Base64url without padding. Fails on any other character, and on a length no base64 text can have."""
    if not isinstance(text, str) or not _B64URL.fullmatch(text):
        raise ValueError("Invalid base64url string")
    if len(text) % 4 == 1:
        raise ValueError("Invalid base64url string")
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def to_hex(data: bytes) -> str:
    return data.hex()


def equal_bytes(a: bytes, b: bytes) -> bool:
    return hmac.compare_digest(a, b)
