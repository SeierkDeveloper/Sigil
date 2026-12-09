"""Redaction, the same as packages/core/src/protect.ts.

A folder can carry rules that mask patterns (card numbers, IBANs, phone
numbers...) before anything from it reaches an app. The rules run here, where
the keys are, in a fixed order, and the masks are the same words as in the
vault. They mask the shape of the thing: an unusual way of writing a number can
slip past, and a number that only looks like one can be masked.

The patterns are JavaScript regular expressions; written for Python they keep
JavaScript's meaning: \\b, \\d and \\w are ASCII, \\s is JavaScript's whitespace.
"""

from __future__ import annotations

import re
from typing import Callable, Optional, Sequence

from . import _js

REDACT_LABELS = {
    "card": "Card numbers",
    "iban": "IBANs",
    "account": "Account numbers",
    "national_id": "National ID numbers",
    "passport": "Passport numbers",
    "phone": "Phone numbers",
    "email": "Email addresses",
}

REDACT_MASKS = {
    "card": "[card number hidden]",
    "iban": "[IBAN hidden]",
    "account": "[account number hidden]",
    "national_id": "[ID number hidden]",
    "passport": "[passport number hidden]",
    "phone": "[phone number hidden]",
    "email": "[email hidden]",
}

# The most specific shapes first, so a card number is not taken for an account number.
ORDER = ("email", "iban", "card", "national_id", "passport", "phone", "account")

S = _js.S
A = re.ASCII
_NOT_DIGIT = re.compile(r"[^0-9]")
_SPACES = re.compile(rf"[{S}]+")


def _digits(s: str) -> str:
    return _NOT_DIGIT.sub("", s)


def luhn_valid(number: str) -> bool:
    d = _digits(number)
    if len(d) < 12:
        return False
    total = 0
    for i in range(len(d)):
        n = int(d[len(d) - 1 - i])
        if i % 2 == 1:
            n *= 2
            if n > 9:
                n -= 9
        total += n
    return total % 10 == 0


_IBAN_SHAPE = re.compile(r"[A-Z]{2}[0-9]{2}[A-Z0-9]{10,30}")


def iban_valid(value: str) -> bool:
    s = _SPACES.sub("", value).upper()
    if not _IBAN_SHAPE.fullmatch(s):
        return False
    moved = s[4:] + s[:4]
    rest = 0
    for ch in moved:
        code = str(ord(ch) - 55) if "A" <= ch <= "Z" else ch
        for c in code:
            rest = (rest * 10 + int(c)) % 97
    return rest == 1


_ISO_DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
_PHONE_START = re.compile(r"[+(0]")
_PHONE_US = re.compile(r"[0-9]{3}[-. ][0-9]{3}[-. ][0-9]{4}")

_EMAIL = re.compile(r"[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}")
_IBAN = re.compile(r"\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b", A)
_CARD = re.compile(r"\b\d(?:[ -]?\d){11,18}\b", A)
_NATIONAL = (
    re.compile(r"\b\d{3}-\d{2}-\d{4}\b", A),
    re.compile(r"\b(?:19|20)?\d{6}[-+]\d{4}\b", A),
    re.compile(r"\b[A-CEGHJ-PR-TW-Z]{2} ?\d{2} ?\d{2} ?\d{2} ?[A-D]\b", A),
)
_PASSPORT = re.compile(rf"\b(passport(?:[{S}]+(?:no\.?|number|nr\.?|#))?[{S}]*[:#]?[{S}]*)([A-Z0-9]{{6,9}})\b", A | re.IGNORECASE)
_PHONE = re.compile(rf"(?:\+\d{{1,3}}[{S}.-]?)?(?:\(\d{{1,4}}\)[{S}.-]?)?\d{{2,4}}(?:[{S}.-]?\d{{2,4}}){{1,4}}", A)
_ACCOUNT_WORD = re.compile(rf"\b((?:account|acct|acc\.?)(?:[{S}]+(?:no\.?|number|nr\.?|#))?[{S}]*[:#]?[{S}]*)(\d[\d -]{{4,22}}\d)\b", A | re.IGNORECASE)
_ACCOUNT_RUN = re.compile(r"\b\d{8,18}\b", A)


def _replace_all(text: str, pattern: re.Pattern, fn: Callable[[str, list[str]], Optional[str]]) -> tuple[str, int]:
    n = 0

    def sub(m: re.Match) -> str:
        nonlocal n
        groups = [g if isinstance(g, str) else "" for g in m.groups()]
        r = fn(m.group(0), groups)
        if r is None:
            return m.group(0)
        n += 1
        return r

    return pattern.sub(sub, text), n


def _email(text: str, mask: str) -> tuple[str, int]:
    return _replace_all(text, _EMAIL, lambda m, g: mask)


def _iban(text: str, mask: str) -> tuple[str, int]:
    return _replace_all(text, _IBAN, lambda m, g: mask if iban_valid(m) else None)


def _card(text: str, mask: str) -> tuple[str, int]:
    def check(m: str, g: list[str]) -> Optional[str]:
        n = len(_digits(m))
        return mask if 13 <= n <= 19 and luhn_valid(m) else None

    return _replace_all(text, _CARD, check)


def _national(text: str, mask: str) -> tuple[str, int]:
    n = 0
    for pattern in _NATIONAL:
        text, k = _replace_all(text, pattern, lambda m, g: mask)
        n += k
    return text, n


def _passport(text: str, mask: str) -> tuple[str, int]:
    return _replace_all(text, _PASSPORT, lambda m, g: f"{g[0]}{mask}")


def _phone(text: str, mask: str) -> tuple[str, int]:
    def check(m: str, g: list[str]) -> Optional[str]:
        t = _js.trim(m)
        n = len(_digits(t))
        if n < 7 or n > 15 or _ISO_DATE.fullmatch(t):
            return None
        looks = _PHONE_START.match(t) is not None or _PHONE_US.fullmatch(t) is not None
        return m.replace(t, mask, 1) if looks else None

    return _replace_all(text, _PHONE, check)


def _account(text: str, mask: str) -> tuple[str, int]:
    a, na = _replace_all(text, _ACCOUNT_WORD, lambda m, g: f"{g[0]}{mask}")
    b, nb = _replace_all(a, _ACCOUNT_RUN, lambda m, g: mask)
    return b, na + nb


_RULES = {
    "email": _email,
    "iban": _iban,
    "card": _card,
    "national_id": _national,
    "passport": _passport,
    "phone": _phone,
    "account": _account,
}


def redact(text: str, rules: Optional[Sequence[str]]) -> tuple[str, dict[str, int]]:
    """Masks every pattern the rules name. Returns the text and how many matches each rule masked."""
    masked: dict[str, int] = {}
    if not rules or not text:
        return text, masked
    out = text
    for rule in ORDER:
        if rule not in rules:
            continue
        out, n = _RULES[rule](out, REDACT_MASKS[rule])
        if n:
            masked[rule] = n
    return out, masked


def redact_memory(memory: dict, rules: Optional[Sequence[str]]) -> dict:
    """A memory as it may leave the vault: title, tags, text and first lines masked with its folder's rules."""
    if not rules:
        return memory
    out = {**memory, "title": redact(memory["title"], rules)[0], "body": redact(memory["body"], rules)[0]}
    if memory.get("tags") is not None:
        out["tags"] = [redact(t, rules)[0] for t in memory["tags"]]
    if memory.get("snippet") is not None:
        out["snippet"] = redact(memory["snippet"], rules)[0]
    return out
