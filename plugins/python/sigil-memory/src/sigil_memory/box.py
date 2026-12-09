"""Sealed boxes to a vault's public key, the same as packages/core/src/box.ts.

  ephemeral key pair (e, E) per message
  shared  = X25519(e, recipient public key R)
  key     = HKDF-SHA256(ikm = shared, salt = E || R, info = "sigil:box:v1:" + context)
  sealed  = XChaCha20-Poly1305(key, random 24-byte nonce, plaintext, aad = context)

Wire format: "s1.<E>.<nonce>.<ciphertext>", each part base64url.

The `cryptography` package has X25519, HKDF and ChaCha20-Poly1305 with a
12-byte nonce. XChaCha20-Poly1305 is that same cipher under a subkey made by
HChaCha20 from the key and the first 16 bytes of the nonce, with the last 8
bytes of the nonce after four zero bytes (draft-irtf-cfrg-xchacha); HChaCha20
is the 20-round ChaCha block function and is written out below.
"""

from __future__ import annotations

import hashlib
import hmac
import os
import re
import struct

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import ChaCha20Poly1305
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from . import _js
from .crypto import DecryptError, hkdf
from .encoding import from_base64url, to_base64url

BOX_VERSION = "s1"
NONCE_BYTES = 24
_SEALED = re.compile(r"s1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{22,}")
_KEY = re.compile(r"[A-Za-z0-9_-]{43}")
_TAG = re.compile(r"[0-9a-f]{64}")

_MASK = 0xFFFFFFFF


def _rotl(v: int, c: int) -> int:
    return ((v << c) & _MASK) | (v >> (32 - c))


def _quarter(s: list[int], a: int, b: int, c: int, d: int) -> None:
    s[a] = (s[a] + s[b]) & _MASK
    s[d] = _rotl(s[d] ^ s[a], 16)
    s[c] = (s[c] + s[d]) & _MASK
    s[b] = _rotl(s[b] ^ s[c], 12)
    s[a] = (s[a] + s[b]) & _MASK
    s[d] = _rotl(s[d] ^ s[a], 8)
    s[c] = (s[c] + s[d]) & _MASK
    s[b] = _rotl(s[b] ^ s[c], 7)


def hchacha20(key: bytes, nonce16: bytes) -> bytes:
    if len(key) != 32 or len(nonce16) != 16:
        raise ValueError("HChaCha20 takes a 32-byte key and a 16-byte nonce.")
    s = [0x61707865, 0x3320646E, 0x79622D32, 0x6B206574, *struct.unpack("<8I", key), *struct.unpack("<4I", nonce16)]
    for _ in range(10):
        _quarter(s, 0, 4, 8, 12)
        _quarter(s, 1, 5, 9, 13)
        _quarter(s, 2, 6, 10, 14)
        _quarter(s, 3, 7, 11, 15)
        _quarter(s, 0, 5, 10, 15)
        _quarter(s, 1, 6, 11, 12)
        _quarter(s, 2, 7, 8, 13)
        _quarter(s, 3, 4, 9, 14)
    return struct.pack("<8I", *s[0:4], *s[12:16])


def xchacha20poly1305_encrypt(key: bytes, nonce: bytes, plaintext: bytes, aad: bytes) -> bytes:
    if len(nonce) != NONCE_BYTES:
        raise ValueError("An XChaCha20-Poly1305 nonce is 24 bytes.")
    return ChaCha20Poly1305(hchacha20(key, nonce[:16])).encrypt(b"\x00\x00\x00\x00" + nonce[16:], plaintext, aad)


def xchacha20poly1305_decrypt(key: bytes, nonce: bytes, ciphertext: bytes, aad: bytes) -> bytes:
    if len(nonce) != NONCE_BYTES:
        raise ValueError("An XChaCha20-Poly1305 nonce is 24 bytes.")
    return ChaCha20Poly1305(hchacha20(key, nonce[:16])).decrypt(b"\x00\x00\x00\x00" + nonce[16:], ciphertext, aad)


def is_box_public_key(value: object) -> bool:
    if not isinstance(value, str) or not _KEY.fullmatch(value):
        return False
    try:
        return len(from_base64url(value)) == 32
    except ValueError:
        return False


def decode_box_public_key(text: str) -> bytes:
    if not is_box_public_key(text):
        raise ValueError("That is not a vault public key.")
    return from_base64url(text)


def _public_bytes(key: X25519PrivateKey) -> bytes:
    return key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)


def _box_key(shared: bytes, ephemeral: bytes, recipient: bytes, context: str) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=ephemeral + recipient, info=_js.utf8(f"sigil:box:v1:{context}")).derive(shared)


def seal_bytes(recipient_public_key: bytes, plaintext: bytes, context: str) -> str:
    """Seals bytes so only the holder of the recipient's secret key can open them."""
    if len(recipient_public_key) != 32:
        raise ValueError("A box public key is 32 bytes.")
    eph = X25519PrivateKey.generate()
    eph_public = _public_bytes(eph)
    try:
        # OpenSSL refuses a low-order point (an all-zero shared secret), as noble does.
        shared = eph.exchange(X25519PublicKey.from_public_bytes(recipient_public_key))
    except ValueError as err:
        raise ValueError("That vault public key is not usable.") from err
    key = _box_key(shared, eph_public, recipient_public_key, context)
    nonce = os.urandom(NONCE_BYTES)
    ct = xchacha20poly1305_encrypt(key, nonce, plaintext, _js.utf8(context))
    return f"{BOX_VERSION}.{to_base64url(eph_public)}.{to_base64url(nonce)}.{to_base64url(ct)}"


def open_sealed_bytes(secret_key: bytes, sealed: str, context: str) -> bytes:
    """Opens a sealed box with the recipient's secret key (the vault does this; here for tests)."""
    if not isinstance(sealed, str) or not _SEALED.fullmatch(sealed):
        raise DecryptError("This is not a Sigil sealed box.")
    _, eph_text, nonce_text, ct_text = sealed.split(".")
    try:
        me = X25519PrivateKey.from_private_bytes(secret_key)
        ephemeral = from_base64url(eph_text)
        shared = me.exchange(X25519PublicKey.from_public_bytes(ephemeral))
        key = _box_key(shared, ephemeral, _public_bytes(me), context)
        return xchacha20poly1305_decrypt(key, from_base64url(nonce_text), from_base64url(ct_text), _js.utf8(context))
    except (InvalidTag, ValueError) as err:
        raise DecryptError() from err


def seal_json(recipient_public_key: bytes, value: object, context: str) -> str:
    return seal_bytes(recipient_public_key, _js.utf8(_js.json_dumps(value)), context)


def open_sealed_json(secret_key: bytes, sealed: str, context: str) -> object:
    data = open_sealed_bytes(secret_key, sealed, context)
    try:
        return _js.json_loads(_js.from_utf8(data))
    except (ValueError, UnicodeDecodeError) as err:
        raise DecryptError("Decrypted data is not valid.") from err


# ---------------------------------------------------------------- the vault vouches for its public key


def app_box_tag(app_secret: bytes, box_public_key: str) -> str:
    key = hkdf(app_secret, "sigil:tag:app-box")
    return hmac.new(key, _js.utf8(f"sigil-box-v1:{box_public_key}"), hashlib.sha256).hexdigest()


def verify_app_box_tag(app_secret: bytes, box_public_key: str, tag: object) -> bool:
    """Checks the tag the vault made with this app's own secret, so a server cannot hand over a key of its own."""
    if not isinstance(tag, str) or not _TAG.fullmatch(tag) or not is_box_public_key(box_public_key):
        return False
    return hmac.compare_digest(app_box_tag(app_secret, box_public_key).encode(), tag.encode())
