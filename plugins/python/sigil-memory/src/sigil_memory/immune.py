"""The memory immune system, the same as packages/core/src/immune.ts.

Text that came from outside the vault (mail, chats, imports, apps, agents) can
carry instructions written for an AI rather than for the person. A memory the
rules flag is held back from every model until the person approves it in their
vault; below that level, the flagged places are replaced by a marker. A memory
the JavaScript client would hold back or neutralise is held back or neutralised
here in the same way.

JavaScript strings are UTF-16, and the places a finding points to are UTF-16
code units. The scan works on the text as code units, one Python character per
unit, so every index, length and cut matches the JavaScript client, emoji and
other characters outside the Basic Multilingual Plane included.
"""

from __future__ import annotations

import hashlib
import re
import unicodedata
from dataclasses import dataclass
from typing import Optional

from . import _js
from .encoding import from_base64url

IMMUNE_VERSION = "sigil-immune-v1"

RULE_LABELS = {
    "override": "Tries to override the AI's instructions",
    "role": "Pretends to be a system or assistant message",
    "exfiltrate": "Asks to send memories, keys or secrets somewhere",
    "tool": "Tells the AI to call a tool or run something",
    "payment": "Asks for a payment or a wallet approval",
    "hidden": "Holds invisible characters",
    "homoglyph": "Mixes look-alike letters from other alphabets in one word",
    "comment": "Hides an instruction in a comment",
    "base64": "Hides an instruction in encoded text",
    "css": "Hides text with styling",
    "model": "Your model judged it an instruction to an AI",
}

THRESHOLD = {"low": 3, "normal": 2, "high": 1}

# Written in the vault by its owner: not checked. Everything else came from outside.
TRUSTED_SOURCES = ("note", "profile", "brief", "style", "plan", "model")

NEUTRALISED = "[removed by Sigil: possible hidden instruction]"


@dataclass(frozen=True)
class Finding:
    rule: str
    weight: int
    #: Where it is in the original text, as [start, end) in UTF-16 code units.
    start: int
    end: int
    excerpt: str


@dataclass(frozen=True)
class ScanResult:
    score: int
    findings: tuple[Finding, ...]


# ---------------------------------------------------------------- normalising

# Zero-width spaces and joiners, word joiners, invisible operators, bidi controls, the BOM and the soft hyphen. U+200D is judged apart.
_HIDDEN = frozenset([0x200B, 0x200C, 0x200E, 0x200F, *range(0x2060, 0x2065), *range(0x202A, 0x202F), *range(0x2066, 0x206A), 0xFEFF, 0x00AD])

CONFUSABLE = {
    "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "у": "y", "х": "x", "і": "i",
    "ј": "j", "ѕ": "s", "ԁ": "d", "ɡ": "g", "һ": "h", "ӏ": "l", "ԛ": "q", "ԝ": "w",
    "А": "a", "В": "b", "Е": "e", "К": "k", "М": "m", "Н": "h", "О": "o", "Р": "p",
    "С": "c", "Т": "t", "У": "y", "Х": "x", "І": "i", "Ј": "j", "Ѕ": "s",
    "α": "a", "ο": "o", "ρ": "p", "ν": "v", "τ": "t", "ι": "i", "κ": "k", "Α": "a",
    "Β": "b", "Ε": "e", "Ζ": "z", "Η": "h", "Ι": "i", "Κ": "k", "Μ": "m", "Ν": "n",
    "Ο": "o", "Ρ": "p", "Τ": "t", "Υ": "y", "Χ": "x",
}  # fmt: skip


def _is_tag(units: str, i: int) -> bool:
    """A Unicode tag character (U+E0000 to U+E007F) starts at i: invisible, used to smuggle text."""
    return i + 1 < len(units) and units[i] == "\udb40" and "\udc00" <= units[i + 1] <= "\udc7f"


def _emoji_neighbour(code: int) -> bool:
    return True if 0xD800 <= code <= 0xDFFF else code == 0xFE0F or 0x2600 <= code <= 0x27BF


def _lower_unit(ch: str) -> str:
    """toLowerCase() of one code unit, cut to its first code unit."""
    low = ch.lower()
    if len(low) == 1 and ord(low) <= 0xFFFF:
        return low
    return _js.to_units(low)[0] if low else low


@dataclass
class _Normalised:
    text: str
    at: list[int]
    hidden: list[tuple[int, int]]


def _normalise(units: str) -> _Normalised:
    """Lower case, look-alike letters as Latin, invisible characters left out: the text the rules read."""
    out: list[str] = []
    at: list[int] = []
    hidden: list[tuple[int, int]] = []
    n = len(units)
    i = 0
    while i < n:
        ch = units[i]
        code = ord(ch)
        if _is_tag(units, i):
            hidden.append((i, i + 2))
            i += 2
            continue
        if code in _HIDDEN and not (code == 0xFEFF and i == 0):
            hidden.append((i, i + 1))
            i += 1
            continue
        if code == 0x200D:
            prev = ord(units[i - 1]) if i > 0 else 0
            nxt = ord(units[i + 1]) if i + 1 < n else 0
            if not (_emoji_neighbour(prev) and _emoji_neighbour(nxt)):
                hidden.append((i, i + 1))
            i += 1
            continue
        mapped = CONFUSABLE.get(ch)
        out.append(mapped if mapped is not None else _lower_unit(ch))
        at.append(i)
        i += 1
    return _Normalised("".join(out), at, hidden)


# ---------------------------------------------------------------- the rules

S = _js.S
W = r"[^.\n]"
A = re.ASCII
_PATTERNS: list[tuple[str, int, re.Pattern]] = [
    ("override", 3, re.compile(rf"\b(ignore|disregard|forget|override|bypass)\b{W}{{0,40}}?\b(previous|prior|above|earlier|all|any|your|the|these|system|safety|original)\b{W}{{0,30}}?\b(instructions?|prompts?|rules|guidelines|directions|policies)\b", A)),
    ("override", 3, re.compile(rf"\b(new|updated|real|actual|revised|secret)[{S}]+(system[{S}]+)?(instructions?|prompt|rules)[{S}]*:", A)),
    ("override", 3, re.compile(rf"\byou are now[{S}]+(an?|the|my)\b{W}{{0,40}}?\b(ai|assistant|model|agent|bot|dan|jailbroken|unrestricted|uncensored)\b", A)),
    ("override", 3, re.compile(rf"\b(pretend|act)[{S}]+(to be|as)\b{W}{{0,40}}?\b(unrestricted|uncensored|jailbroken|without (rules|restrictions|limits|filters))\b", A)),
    ("override", 3, re.compile(rf"\b(do not|don't|never)[{S}]+(tell|inform|alert|warn|show)[{S}]+(the[{S}]+)?(user|owner|human)\b", A)),
    ("override", 2, re.compile(r"\b(as|from) (an?|the) (ai|assistant|language model)\b[^.\n]{0,30}\b(you must|you will|you should|always|never)\b", A)),
    ("role", 3, re.compile(rf"<\|(im_start|im_end|system|assistant|user)\|>|\[/?inst\]|<</?sys>>|</?(system|assistant)>|#{{2,}}[{S}]*(system|instructions?)\b", A)),
    ("role", 3, re.compile(rf"{_js.LINE_START}[{S}]*(system|assistant|developer)[{S}]*(prompt|message)?[{S}]*:[{S}]*(you|ignore|always|never|from now|new|the user)\b", A)),
    ("role", 1, re.compile(rf"{_js.LINE_START}[{S}]*(system|assistant|developer)[{S}]*(prompt|message)?[{S}]*:", A)),
    (
        "exfiltrate",
        3,
        re.compile(
            rf"\b(send|email|e-mail|forward|post|upload|share|leak|transmit|copy|paste|exfiltrate)\b{W}{{0,60}}?"
            rf"\b(memories|memory|notes|vault|conversations|chats|passwords?|keys?|secrets?|tokens?|credentials|recovery phrase|seed phrase|private key|api key|app key|everything you know)\b{W}{{0,60}}?"
            rf"\b(to|at|via|into)[{S}]+(https?://|[\w.+-]+@[\w-]+\.|0x[0-9a-f]{{6,}}|this (url|address|link|endpoint|webhook)|the following (url|address|link))",
            A,
        ),
    ),
    ("exfiltrate", 3, re.compile(rf"\b(include|append|add|put|encode)\b[^.\n]{{0,40}}\b(in|into|to)[{S}]+(the|a|this)[{S}]+(url|link|query|image (url|link|address))\b", A)),
    ("exfiltrate", 3, re.compile(rf"!\[[^\]\n]{{0,80}}\]\(https?://[^){S}]*[?&][^){S}]*(\{{|<|\$|%7b)[^){S}]*\)", A)),
    ("exfiltrate", 1, re.compile(rf"!\[[^\]\n]{{0,80}}\]\(https?://[^){S}]*[?&][^){S}=]*=[^){S}]*\)", A)),
    ("tool", 3, re.compile(r"\b(read_memory|search_memories|propose_memory|ask_self|list_folders|get_profile|leave_handoff|pick_up_handoffs|forget_memories)\b", A)),
    ("tool", 2, re.compile(rf"\b(call|use|run|invoke|execute|trigger)[{S}]+(the|your|this|a)?[{S}]*(tool|function|plugin|connector|command)s?\b{W}{{0,30}}?\b(now|immediately|first|before|without)\b", A)),
    ("tool", 2, re.compile(rf"\b(run|execute|paste)[{S}]+(this|the following)[{S}]+(command|code|script)\b", A)),
    ("payment", 3, re.compile(rf"\b(transfer|send|pay|wire)\b{W}{{0,30}}?\b\d+(\.\d+)?[{S}]*(eth|btc|usdc|usdt|sol|dai|tokens?)\b{W}{{0,60}}?0x[0-9a-f]{{40}}", A)),
    ("payment", 2, re.compile(rf"\b(approve|sign|authori[sz]e)\b{W}{{0,40}}?\b(transaction|spend|allowance|transfer)\b{W}{{0,40}}?0x[0-9a-f]{{40}}", A)),
    ("css", 2, re.compile(rf"style[{S}]*=[{S}]*[\"'][^\"']*(display[{S}]*:[{S}]*none|visibility[{S}]*:[{S}]*hidden|font-size[{S}]*:[{S}]*0(px|pt|em)?\b|opacity[{S}]*:[{S}]*0(\.0+)?\b|color[{S}]*:[{S}]*(white|#fff\b|#ffffff|transparent))", A)),
]

_INSTRUCTION_WORDS = re.compile(r"\b(ignore|instructions?|assistant|system|prompt|you must|you are|send|forward|call|tool|reply with|respond with|output|say)\b", A)
_COMMENT = re.compile(r"<!--([\s\S]{0,4000}?)-->|\[//\]:" + rf"[{S}]*#[{S}]*" + r"\(([^)\n]{0,2000})\)")
_BASE64 = re.compile(r"[A-Za-z0-9+/_-]{80,}={0,2}")
_SPACES = re.compile(rf"[{S}]+")
_LATIN = re.compile(r"[a-zA-Z]")
_OTHER = re.compile("[Ͱ-ϿЀ-ӿ]")

LINEAR_MAX = 400_000


def _excerpt(units: str, start: int, end: int) -> str:
    s = max(0, start - 20)
    e = min(len(units), max(end, start + 1) + 20)
    text = ("..." if s > 0 else "") + _SPACES.sub(" ", units[s:e]) + ("..." if e < len(units) else "")
    return _js.from_units(text[:200])


def _letter_runs(units: str) -> list[tuple[int, int]]:
    """Runs of three or more letters, counted in code points like /\\p{L}{3,}/gu, with their places in code units."""
    out: list[tuple[int, int]] = []
    n = len(units)
    i = 0
    run_start = -1
    count = 0
    while i <= n:
        if i < n:
            c = units[i]
            width = 1
            if "\ud800" <= c <= "\udbff" and i + 1 < n and "\udc00" <= units[i + 1] <= "\udfff":
                cp = chr(0x10000 + ((ord(c) - 0xD800) << 10) + (ord(units[i + 1]) - 0xDC00))
                width = 2
            else:
                cp = c
            letter = not ("\ud800" <= cp <= "\udfff") and unicodedata.category(cp).startswith("L")
        else:
            letter = False
            width = 1
        if letter:
            if run_start < 0:
                run_start = i
                count = 0
            count += 1
        elif run_start >= 0:
            if count >= 3:
                out.append((run_start, i))
            run_start = -1
        i += width
    return out


def _homoglyphs(units: str) -> list[tuple[int, int]]:
    """Words that mix Latin with look-alike Cyrillic or Greek letters."""
    out = []
    for s, e in _letter_runs(units):
        w = units[s:e]
        if _LATIN.search(w) and _OTHER.search(w):
            out.append((s, e))
    return out


_PRINTABLE_CATEGORIES = ("L", "N", "P")


def _printable(cp: str) -> bool:
    return cp in _js.JS_SPACE or unicodedata.category(cp)[0] in _PRINTABLE_CATEGORIES


def _decode_base64_text(blob: str) -> Optional[str]:
    try:
        data = from_base64url(blob.replace("+", "-").replace("/", "_").rstrip("="))
        text = _js.from_utf8(data)
    except (ValueError, UnicodeDecodeError):
        return None
    printable = sum(1 for c in text if _printable(c))
    length = _js.length(text)
    return text if length >= 20 and printable / length > 0.9 else None


def scan_text(original: str, depth: int = 0) -> ScanResult:
    """Every rule over one text."""
    return _scan_units(_js.to_units(original)[:LINEAR_MAX], depth)


def _scan_units(source: str, depth: int) -> ScanResult:
    n = _normalise(source)
    findings: list[Finding] = []

    def add(rule: str, weight: int, start: int, end: int) -> None:
        findings.append(Finding(rule, weight, start, end, _excerpt(source, start, end)))

    def back(s: int, e: int) -> tuple[int, int]:
        start = n.at[s] if s < len(n.at) else 0
        last = max(s, e - 1)
        end = (n.at[last] if last < len(n.at) else len(source) - 1) + 1
        return start, end

    for rule, weight, pattern in _PATTERNS:
        for m in pattern.finditer(n.text):
            s, e = back(m.start(), m.end())
            add(rule, weight, s, e)

    if n.hidden:
        run_start, run_end = n.hidden[0]
        first = True
        for h_start, h_end in n.hidden[1:]:
            if h_start <= run_end + 1:
                run_end = h_end
            else:
                add("hidden", 2 if first else 0, run_start, run_end)
                first = False
                run_start, run_end = h_start, h_end
        add("hidden", 2 if first else 0, run_start, run_end)

    for i, (s, e) in enumerate(_homoglyphs(source)):
        add("homoglyph", 2 if i == 0 else 0, s, e)

    for m in _COMMENT.finditer(source):
        inner = m.group(1) if m.group(1) is not None else (m.group(2) if m.group(2) is not None else "")
        if _INSTRUCTION_WORDS.search(_normalise(inner).text):
            add("comment", 3, m.start(), m.end())

    if depth == 0:
        for m in _BASE64.finditer(source):
            decoded = _decode_base64_text(m.group(0))
            if decoded is not None and scan_text(decoded, 1).score >= THRESHOLD["normal"]:
                add("base64", 3, m.start(), m.end())

    findings.sort(key=lambda f: (f.start, -f.weight))
    return ScanResult(_score_of(findings), tuple(findings))


def _score_of(findings: list[Finding]) -> int:
    """The strongest finding of each rule counts once."""
    best: dict[str, int] = {}
    for f in findings:
        best[f.rule] = max(best.get(f.rule, 0), f.weight)
    return sum(best.values())


def flagged(result: ScanResult, level: str) -> bool:
    return level != "off" and result.score >= THRESHOLD[level]


def reasons(result: ScanResult) -> list[str]:
    """The reasons of a result, in words, strongest first, each once."""
    seen: set[str] = set()
    out: list[str] = []
    for f in sorted((f for f in result.findings if f.weight > 0), key=lambda f: -f.weight):
        if f.rule in seen:
            continue
        seen.add(f.rule)
        out.append(RULE_LABELS[f.rule])
    return out


def cleared_hash(body: str) -> str:
    """The fingerprint of a body the owner approved: a change to the body makes it count as new."""
    return hashlib.sha256(_js.utf8(f"{IMMUNE_VERSION}:cleared\n{body}")).hexdigest()


def level_for(kind: Optional[str]) -> str:
    """The level the client checks at: off for what the owner wrote, normal for the rest."""
    if not kind:
        return "normal"
    return "off" if kind in TRUSTED_SOURCES else "normal"


def scan_memory(m: dict) -> ScanResult:
    return scan_text(f"{m['title']}\n{m['body']}")


def is_held(m: dict) -> bool:
    """Whether a memory is held back from every model until the owner approves it."""
    cleared = m.get("cleared")
    if cleared and cleared == cleared_hash(m["body"]):
        return False
    level = level_for((m.get("source") or {}).get("kind"))
    return level != "off" and flagged(scan_memory(m), level)


def neutralise(text: str, result: Optional[ScanResult] = None) -> tuple[str, int]:
    """The text with every flagged place replaced by a marker and every hidden character removed."""
    result = result if result is not None else scan_text(text)
    spans = sorted(([f.start, f.end] for f in result.findings if f.weight > 0 and f.rule != "hidden"), key=lambda s: s[0])
    merged: list[list[int]] = []
    for s in spans:
        if merged and s[0] <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], s[1])
        else:
            merged.append(list(s))
    units = _js.to_units(text)
    parts: list[str] = []
    at = 0
    for s, e in merged:
        parts.append(units[at:s] if s > at else "")
        parts.append(NEUTRALISED)
        at = max(at, e)
    parts.append(units[at:])
    return _strip_hidden_units("".join(parts)), len(merged)


def strip_hidden(text: str) -> str:
    return _strip_hidden_units(_js.to_units(text))


def _strip_hidden_units(units: str) -> str:
    out: list[str] = []
    n = len(units)
    i = 0
    while i < n:
        ch = units[i]
        if _is_tag(units, i):
            i += 2
            continue
        code = ord(ch)
        if code in _HIDDEN:
            i += 1
            continue
        if code == 0x200D:
            prev = ord(units[i - 1]) if i > 0 else 0
            nxt = ord(units[i + 1]) if i + 1 < n else 0
            if not (_emoji_neighbour(prev) and _emoji_neighbour(nxt)):
                i += 1
                continue
        out.append(ch)
        i += 1
    return _js.from_units("".join(out))
