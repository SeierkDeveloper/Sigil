"""JavaScript string rules, so text is cut, trimmed and encoded exactly as the
Sigil core does it in a browser or in Node.

JavaScript strings are UTF-16: lengths, slices and the places the immune system
reports are counted in UTF-16 code units, and an emoji counts as two. Python
strings count code points. The helpers here convert between the two, and keep
the whitespace JavaScript means by ``\\s`` and ``trim()``, which differs from
Python's.
"""

from __future__ import annotations

import json
from array import array
from typing import Any

# What JavaScript's \s and String.prototype.trim() match: WhiteSpace and LineTerminator.
JS_SPACE = "\t\n\x0b\x0c\r \xa0                　﻿"
# The same set as the inside of a regular expression class.
S = r"\t\n\x0b\x0c\r \xa0  -     　﻿"
# Line terminators, for ^ and $ in a JavaScript regular expression with the m flag, and for "."
LT = r"\n\r  "
# ^ and $ of a JavaScript regular expression with the m flag.
LINE_START = rf"(?<![^{LT}])"
LINE_END = rf"(?![^{LT}])"
DOT = rf"[^{LT}]"


def to_units(text: str) -> str:
    """The text as UTF-16 code units, one Python character for each (surrogates kept apart)."""
    if text.isascii():
        return text
    data = text.encode("utf-16-le", "surrogatepass")
    units = array("H")
    units.frombytes(data)
    return "".join(map(chr, units))


def from_units(units: str) -> str:
    """Code units back to a Python string. Pairs join into one character; a lone surrogate stays as it is."""
    if units.isascii():
        return units
    return units.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "surrogatepass")


def length(text: str) -> int:
    """String.prototype.length: UTF-16 code units."""
    if text.isascii():
        return len(text)
    return len(text) + sum(1 for c in text if ord(c) > 0xFFFF)


def slice_(text: str, start: int, end: int | None = None) -> str:
    """String.prototype.slice, counted in UTF-16 code units."""
    if text.isascii():
        return text[start:end]
    return from_units(to_units(text)[start:end])


def trim(text: str) -> str:
    return text.strip(JS_SPACE)


def trim_end(text: str) -> str:
    return text.rstrip(JS_SPACE)


def utf8(text: str) -> bytes:
    """TextEncoder: UTF-8, with a lone surrogate written as U+FFFD."""
    try:
        return text.encode("utf-8")
    except UnicodeEncodeError:
        joined = from_units(to_units(text))
        return "".join("�" if 0xD800 <= ord(c) <= 0xDFFF else c for c in joined).encode("utf-8")


def from_utf8(data: bytes) -> str:
    """TextDecoder("utf-8", { fatal: true }): a leading byte order mark is dropped, bad bytes fail."""
    if data[:3] == b"\xef\xbb\xbf":
        data = data[3:]
    return data.decode("utf-8")


def _no_constants(name: str) -> Any:
    raise ValueError(f"JSON does not allow {name}")


def json_dumps(value: Any) -> str:
    """JSON.stringify: no spaces, characters as they are, a lone surrogate escaped."""
    text = json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    if text.isascii():
        return text
    text = from_units(to_units(text))
    if not any(0xD800 <= ord(c) <= 0xDFFF for c in text):
        return text
    return "".join(f"\\u{ord(c):04x}" if 0xD800 <= ord(c) <= 0xDFFF else c for c in text)


def json_loads(text: str) -> Any:
    """JSON.parse: NaN and Infinity are not JSON."""
    return json.loads(text, parse_constant=_no_constants)
