"""Sigil as a LangGraph store: long-term memory kept in the user's own vault.

    graph = builder.compile(store=SigilStore(sigil))

Each item is one memory in the app's own folder of the user's vault, encrypted
here before it is sent:

  title  the item's key
  text   the value: when it is one text field (such as {"content": "..."}) that
         text, so the user reads plain words in their vault; otherwise the value
         as JSON
  tags   "langgraph", the namespace ("ns:memories/user-1"), and how to read the
         text back ("field:content" or "json")

What this store does not do the way an in-memory store does:

- Namespaces are matched the way Sigil cleans tags: without regard to case,
  spaces as dashes, cut at 48 characters with the "ns:" in front. A vault
  belongs to one person, so a user id in the namespace is not needed.
- Search is by words, here, over titles, tags and first lines, not by meaning.
  ``index`` settings are ignored. Scores are the word scores.
- A TTL becomes the memory's expiry date. It is not pushed back by reading.
- Everything read back has passed Sigil's immune system: text that looks like
  hidden instructions to an AI is replaced by a marker, and a memory the system
  holds back is left out until the user approves it in their vault.
- Putting an existing key deletes the old memory and writes a new one. When the
  user does not let the app forget, the new one is written next to the old one
  and the newest is what ``get`` returns; deleting a key then fails.
"""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timedelta, timezone
from typing import Any, Iterable, Optional, Union

from langgraph.store.base import BaseStore, GetOp, Item, ListNamespacesOp, Op, PutOp, Result, SearchItem, SearchOp
from sigil_memory import AsyncSigilClient, Head, Memory, SigilClient, SigilError
from sigil_memory import agent
from sigil_memory._js import length as js_length
from sigil_memory.search import search as word_search
from sigil_memory.vault import MAX_TITLE, clean_tags

try:  # The in-memory store's own matching, so filters and namespace conditions mean the same here.
    from langgraph.store.memory import _compare_values, _does_match
except ImportError:  # pragma: no cover

    def _compare_values(item_value: Any, filter_value: Any) -> bool:
        return item_value == filter_value

    def _does_match(match_condition: Any, key: tuple[str, ...]) -> bool:
        path = match_condition.path
        if len(key) < len(path):
            return False
        pairs = zip(key, path) if match_condition.match_type == "prefix" else zip(reversed(key), reversed(path))
        return all(p == "*" or k == p for k, p in pairs)


TAG = "langgraph"


def namespace_tag(namespace: tuple[str, ...]) -> str:
    return clean_tags(["ns:" + "/".join(namespace)])[0]


def _when(text: str) -> datetime:
    return datetime.fromisoformat(text.replace("Z", "+00:00"))


def encode_value(value: dict[str, Any]) -> tuple[str, str]:
    """The memory text and the tag that says how to read it back."""
    if len(value) == 1:
        (name, text), = value.items()
        tag = f"field:{name}"
        if isinstance(text, str) and text.strip() and clean_tags([tag]) == [tag]:
            return text, tag
    return json.dumps(value, ensure_ascii=False, indent=2), "json"


def decode_value(body: str, tags: list[str]) -> dict[str, Any]:
    if "json" in tags:
        try:
            value = json.loads(body)
            if isinstance(value, dict):
                return value
        except ValueError:
            pass
        return {"content": body}
    field = next((t[len("field:") :] for t in tags if t.startswith("field:")), "content")
    return {field: body}


class _Entry:
    __slots__ = ("head", "ns_tag")

    def __init__(self, head: Head, ns_tag: str) -> None:
        self.head = head
        self.ns_tag = ns_tag


class _Batch:
    """One batch of operations: the app's folder and its heads are fetched once, and again after a write."""

    def __init__(self, client: SigilClient) -> None:
        self.client = client
        self._home: Optional[str] = None
        self._entries: Optional[list[_Entry]] = None

    def home(self) -> str:
        if self._home is None:
            info = self.client.memory()
            if info is None:
                raise SigilError("This app has no memory of its own in this vault, so a store cannot keep anything there.", 403, "no_memory")
            self._home = info.folder_id
        return self._home

    def entries(self) -> list[_Entry]:
        if self._entries is None:
            home = self.home()
            out = []
            for h in self.client.heads():
                if h.folder_id != home or TAG not in h.tags:
                    continue
                ns = next((t for t in h.tags if t.startswith("ns:")), None)
                if ns:
                    out.append(_Entry(h, ns))
            self._entries = out
        return self._entries

    def find(self, namespace: tuple[str, ...], key: str) -> list[_Entry]:
        tag = namespace_tag(namespace)
        found = [e for e in self.entries() if e.ns_tag == tag and e.head.title == key]
        return sorted(found, key=lambda e: e.head.edited_at, reverse=True)

    def read(self, ids: list[str]) -> dict[str, Memory]:
        out: dict[str, Memory] = {}
        for i in range(0, len(ids), 20):
            for m in self.client.read(ids[i : i + 20]).memories:
                out[m.id] = m
        return out

    # ---------------------------------------------------------------- operations

    def get(self, op: GetOp) -> Optional[Item]:
        found = self.find(op.namespace, op.key)
        if not found:
            return None
        m = self.read([found[0].head.id]).get(found[0].head.id)
        if not m:
            return None
        return Item(value=decode_value(m.body, m.tags), key=op.key, namespace=op.namespace, created_at=_when(m.created_at), updated_at=_when(m.edited_at))

    def put(self, op: PutOp) -> None:
        if js_length(op.key) > MAX_TITLE or not op.key.strip():
            raise ValueError(f"A key for the Sigil store is between 1 and {MAX_TITLE} characters, with something other than spaces.")
        old = [e.head.id for e in self.find(op.namespace, op.key)]
        if old:
            try:
                self.client.forget(old)
            except SigilError as err:
                # Without leave to forget, the new memory is written next to the old one, and the newest is the one read.
                if err.code != "forget_off" or op.value is None:
                    raise
        if op.value is not None:
            text, how = encode_value(dict(op.value))
            expires = (datetime.now(timezone.utc) + timedelta(minutes=op.ttl)) if op.ttl else None
            self.client.remember(text, title=op.key, tags=[TAG, namespace_tag(op.namespace), how], expires_at=expires)
        self._entries = None

    def search(self, op: SearchOp) -> list[SearchItem]:
        prefix = namespace_tag(op.namespace_prefix) if op.namespace_prefix else "ns:"
        candidates = [e for e in self.entries() if not op.namespace_prefix or e.ns_tag == prefix or e.ns_tag.startswith(prefix + "/")]
        if op.query and op.query.strip():
            by_head = {id(e.head): e for e in candidates}
            ranked = [(by_head[id(h)], score) for h, score in word_search([e.head for e in candidates], op.query)]
        else:
            ranked = [(e, None) for e in sorted(candidates, key=lambda e: e.head.edited_at, reverse=True)]
        if op.filter:
            memories = self.read([e.head.id for e, _ in ranked])
            kept = []
            for e, score in ranked:
                m = memories.get(e.head.id)
                if m and all(_compare_values(decode_value(m.body, m.tags).get(k), v) for k, v in op.filter.items()):
                    kept.append((e, score, m))
            page = kept[op.offset : op.offset + op.limit]
        else:
            window = ranked[op.offset : op.offset + op.limit]
            memories = self.read([e.head.id for e, _ in window])
            page = [(e, score, memories[e.head.id]) for e, score in window if e.head.id in memories]
        return [
            SearchItem(
                namespace=self.namespace_of(e.ns_tag, op.namespace_prefix),
                key=m.title,
                value=decode_value(m.body, m.tags),
                created_at=_when(m.created_at),
                updated_at=_when(m.edited_at),
                score=score,
            )
            for e, score, m in page
        ]

    @staticmethod
    def namespace_of(ns_tag: str, asked: tuple[str, ...]) -> tuple[str, ...]:
        """The namespace as the caller wrote it where the cleaned forms agree, and as stored past that."""
        stored = tuple(ns_tag[len("ns:") :].split("/"))
        if asked and namespace_tag(asked) == ns_tag:
            return tuple(asked)
        if asked and len(stored) >= len(asked) and namespace_tag(asked) == namespace_tag(stored[: len(asked)]):
            return tuple(asked) + stored[len(asked) :]
        return stored

    def list_namespaces(self, op: ListNamespacesOp) -> list[tuple[str, ...]]:
        seen: dict[tuple[str, ...], None] = {}
        for e in self.entries():
            ns = tuple(e.ns_tag[len("ns:") :].split("/"))
            if op.match_conditions and not all(_does_match(c, ns) for c in op.match_conditions):
                continue
            seen[ns[: op.max_depth] if op.max_depth is not None else ns] = None
        return sorted(seen)[op.offset : op.offset + op.limit]


class SigilStore(BaseStore):
    """A LangGraph ``BaseStore`` whose items live in the user's Sigil vault, in the app's own folder.

    ``client`` is a ``SigilClient`` (or ``AsyncSigilClient``) made with an app key
    that was given a memory of its own.
    """

    supports_ttl = True

    def __init__(self, client: Union[SigilClient, AsyncSigilClient]) -> None:
        self.client = agent.as_sync(client)

    def batch(self, ops: Iterable[Op]) -> list[Result]:
        b = _Batch(self.client)
        results: list[Result] = []
        for op in ops:
            if isinstance(op, GetOp):
                results.append(b.get(op))
            elif isinstance(op, PutOp):
                b.put(op)
                results.append(None)
            elif isinstance(op, SearchOp):
                results.append(b.search(op))
            elif isinstance(op, ListNamespacesOp):
                results.append(b.list_namespaces(op))
            else:
                raise ValueError(f"Unknown operation: {type(op).__name__}")
        return results

    async def abatch(self, ops: Iterable[Op]) -> list[Result]:
        return await asyncio.to_thread(self.batch, list(ops))
