"""Search on the app's side, the same as packages/core/src/search.ts.

Every word of the query must appear in a memory's title, tags or text (a word
that starts with it counts too). A word in the title weighs 6 (4 as a prefix),
in the tags 5 (3), in the text 1 (0.5) each time up to about 5. A query found
whole in the title adds 4. Ties go to the newest. The query never leaves the
machine.
"""

from __future__ import annotations

import unicodedata
from typing import Any, Callable, Sequence, TypeVar

from . import _js

T = TypeVar("T")

INDEX_FROM = 2000


def _strip_marks(text: str) -> str:
    return "".join(c for c in text if not ("̀" <= c <= "ͯ"))


def _flat(text: str) -> str:
    return _strip_marks(unicodedata.normalize("NFKD", text.lower()))


def tokenize(text: str) -> list[str]:
    """Lower case, accents off, split on everything that is not a letter or a number."""
    flat = _flat(text)
    out: list[str] = []
    word: list[str] = []
    for c in flat:
        if not ("\ud800" <= c <= "\udfff") and unicodedata.category(c)[0] in "LN":
            word.append(c)
        elif word:
            out.append("".join(word))
            word = []
    if word:
        out.append("".join(word))
    return out


def _get(item: Any, key: str) -> Any:
    return item[key] if isinstance(item, dict) else getattr(item, key)


def _by_recent_key(hits: list[tuple[Any, float]]) -> None:
    """Newest first, stable: the order of String comparison on editedAt."""
    hits.sort(key=lambda h: _js.to_units(_get(h[0], "editedAt")), reverse=True)


def _sort_hits(hits: list[tuple[Any, float]]) -> list[tuple[Any, float]]:
    # Stable sorts, last key first: newest first, then by score, high to low.
    _by_recent_key(hits)
    hits.sort(key=lambda h: -h[1])
    return hits


def search(items: Sequence[Any], query: str, limit: float = float("inf")) -> list[tuple[Any, float]]:
    """Scores every item (with title, tags, text and editedAt) against the query. An empty query gives everything, newest first."""
    terms = list(dict.fromkeys(tokenize(query)))
    cap = None if limit == float("inf") else int(limit)
    if not terms:
        hits = [(item, 0.0) for item in items]
        _by_recent_key(hits)
        return hits[:cap]
    phrase = _js.trim(query).lower()
    if len(items) >= INDEX_FROM:
        return _indexed_search(items, terms, phrase)[:cap]
    hits: list[tuple[Any, float]] = []
    for item in items:
        title = _get(item, "title")
        tags = _get(item, "tags")
        text = _get(item, "text")
        flat = _flat(f"{title}\n{' '.join(tags)}\n{text}")
        if not all(t in flat for t in terms):
            continue
        title_tokens = tokenize(title)
        tag_tokens = [t for tag in tags for t in tokenize(tag)]
        text_tokens = tokenize(text)
        score = 0.0
        found_all = True
        for term in terms:
            in_title = 6 if term in title_tokens else 4 if any(t.startswith(term) for t in title_tokens) else 0
            in_tags = 5 if term in tag_tokens else 3 if any(t.startswith(term) for t in tag_tokens) else 0
            in_text = 0.0
            for t in text_tokens:
                if t == term:
                    in_text += 1
                elif t.startswith(term):
                    in_text += 0.5
                if in_text >= 5:
                    break
            if in_title + in_tags + in_text == 0:
                found_all = False
                break
            score += in_title + in_tags + in_text
        if not found_all:
            continue
        if _js.length(phrase) > 2 and phrase in title.lower():
            score += 4
        hits.append((item, score))
    return _sort_hits(hits)[:cap]


def _indexed_search(items: Sequence[Any], terms: list[str], phrase: str) -> list[tuple[Any, float]]:
    """The word-index path the JavaScript client takes from 2,000 items: text counts up to 5 exactly."""
    title_idx: dict[str, list[int]] = {}
    tags_idx: dict[str, list[int]] = {}
    text_idx: dict[str, list[tuple[int, int]]] = {}
    for i, item in enumerate(items):
        for t in dict.fromkeys(tokenize(_get(item, "title"))):
            title_idx.setdefault(t, []).append(i)
        for t in dict.fromkeys(t for tag in _get(item, "tags") for t in tokenize(tag)):
            tags_idx.setdefault(t, []).append(i)
        counts: dict[str, int] = {}
        for t in tokenize(_get(item, "text")):
            counts[t] = counts.get(t, 0) + 1
        for t, c in counts.items():
            text_idx.setdefault(t, []).append((i, c))
    n = len(items)
    total: list[float] | None = None
    for term in terms:
        title = [0.0] * n
        tags = [0.0] * n
        text = [0.0] * n
        for token, lst in title_idx.items():
            w = 6 if token == term else 4 if token.startswith(term) else 0
            if w:
                for i in lst:
                    if title[i] < w:
                        title[i] = w
        for token, lst in tags_idx.items():
            w = 5 if token == term else 3 if token.startswith(term) else 0
            if w:
                for i in lst:
                    if tags[i] < w:
                        tags[i] = w
        for token, pairs in text_idx.items():
            w = 1 if token == term else 0.5 if token.startswith(term) else 0
            if w:
                for i, c in pairs:
                    text[i] += w * c
        nxt = [0.0] * n
        for i in range(n):
            s = title[i] + tags[i] + min(text[i], 5)
            nxt[i] = -1 if s == 0 or (total is not None and total[i] < 0) else (total[i] if total is not None else 0) + s
        total = nxt
    hits: list[tuple[Any, float]] = []
    for i in range(n):
        if total is None or total[i] <= 0:
            continue
        score = total[i]
        if _js.length(phrase) > 2 and phrase in _get(items[i], "title").lower():
            score += 4
        hits.append((items[i], score))
    return _sort_hits(hits)


SearchFn = Callable[[Sequence[Any], str, float], list]
