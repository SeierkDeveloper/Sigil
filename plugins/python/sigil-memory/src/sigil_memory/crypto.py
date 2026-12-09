"""Authenticated encryption, the same as packages/core/src/crypto.ts.

An envelope is "v1.<iv>.<ciphertext>", both parts base64url: AES-256-GCM with a
fresh 12-byte IV, a 16-byte tag, and additional authenticated data (AAD) that
names the exact record the envelope belongs to. Moved to another record, it
fails to decrypt.
"""

from __future__ import annotations

import os
import re
from typing import Any

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from . import _js
from .encoding import from_base64url, to_base64url

ENVELOPE_VERSION = "v1"
IV_BYTES = 12
HKDF_SALT = b"sigil/hkdf/v1"
_ENVELOPE = re.compile(r"v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,}")


class DecryptError(Exception):
    def __init__(self, message: str = "This data could not be decrypted with the given key.") -> None:
        super().__init__(message)


def random_bytes(n: int) -> bytes:
    return os.urandom(n)


def random_id() -> str:
    """128 random bits, base64url."""
    return to_base64url(os.urandom(16))


def is_envelope(value: Any) -> bool:
    return isinstance(value, str) and _ENVELOPE.fullmatch(value) is not None


def hkdf(secret: bytes, info: str, length: int = 32) -> bytes:
    """HKDF-SHA256 with the fixed Sigil salt. `info` separates every purpose a secret is used for."""
    return HKDF(algorithm=hashes.SHA256(), length=length, salt=HKDF_SALT, info=_js.utf8(info)).derive(bytes(secret))


def _key(raw: bytes) -> AESGCM:
    if len(raw) != 32:
        raise ValueError("Keys must be 32 bytes.")
    return AESGCM(bytes(raw))


def encrypt_bytes(key: bytes, plaintext: bytes, aad: str, iv: bytes | None = None) -> str:
    iv = iv if iv is not None else os.urandom(IV_BYTES)
    if len(iv) != IV_BYTES:
        raise ValueError("An IV is 12 bytes.")
    ct = _key(key).encrypt(iv, bytes(plaintext), _js.utf8(aad))
    return f"{ENVELOPE_VERSION}.{to_base64url(iv)}.{to_base64url(ct)}"


def decrypt_bytes(key: bytes, envelope: str, aad: str) -> bytes:
    if not is_envelope(envelope):
        raise DecryptError("This is not a Sigil envelope.")
    _, iv_text, ct_text = envelope.split(".")
    try:
        return _key(key).decrypt(from_base64url(iv_text), from_base64url(ct_text), _js.utf8(aad))
    except (InvalidTag, ValueError) as err:
        raise DecryptError() from err


def encrypt_json(key: bytes, value: Any, aad: str) -> str:
    return encrypt_bytes(key, _js.utf8(_js.json_dumps(value)), aad)


def decrypt_json(key: bytes, envelope: str, aad: str) -> Any:
    data = decrypt_bytes(key, envelope, aad)
    try:
        return _js.json_loads(_js.from_utf8(data))
    except (ValueError, UnicodeDecodeError) as err:
        raise DecryptError("Decrypted data is not valid.") from err
