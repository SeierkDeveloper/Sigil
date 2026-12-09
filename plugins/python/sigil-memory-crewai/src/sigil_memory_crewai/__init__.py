"""Sigil for CrewAI: the crew's memory of each user, kept encrypted in that user's own Sigil vault.

    from crewai import Crew
    from sigil_memory import SigilClient
    from sigil_memory_crewai import SigilMemory

    sigil = SigilClient("https://sigilvault.fun", app_key, app_name="Research crew")
    crew = Crew(agents=[...], tasks=[...], memory=SigilMemory(sigil))

``SigilMemory`` takes the place of CrewAI's ``Memory``. Before each task the
agents get what the vault holds that bears on it, and CrewAI gives them its
"Search memory" and "Save to memory" tools, which now read and write the vault.

What is different from CrewAI's own memory:

- No embeddings and no model calls. Recall is by words, here, over titles, tags
  and first lines. Every word of a query must appear, so for a whole task
  description that matches nothing the newest memories stand in.
- By default nothing is saved on its own after a task: CrewAI's automatic save
  asks a model to pull facts out of each result. Pass ``auto_save=True`` (and an
  ``llm``) to keep that behaviour; then the facts it finds go to the vault.
- Scopes and categories are kept as tags. Importance and privacy flags are not
  kept: everything saved is the user's, and they see all of it.
- Records get Sigil's ids, and an update deletes the old memory and writes a
  new one.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from typing import Any, Optional, Union

from crewai.memory.types import MemoryMatch, MemoryRecord, ScopeInfo
from crewai.memory.unified_memory import Memory
from pydantic import PrivateAttr
from sigil_memory import AsyncSigilClient, Head, SigilClient, SigilError
from sigil_memory import Memory as SigilMemoryItem
from sigil_memory import agent
from sigil_memory.vault import clean_tags

__version__ = "0.1.0"
__all__ = ["SigilMemory", "SigilStorage"]

TAG = "crewai"


def _naive_utc(text: str) -> datetime:
    # CrewAI's records carry naive UTC times.
    return datetime.fromisoformat(text.replace("Z", "+00:00")).astimezone(timezone.utc).replace(tzinfo=None)


def _scope_tag(scope: Optional[str]) -> Optional[str]:
    path = (scope or "/").strip() or "/"
    return None if path == "/" else clean_tags([f"scope:{path}"])[0]


def _scope_of(tags: list[str]) -> str:
    return next((t[len("scope:") :] for t in tags if t.startswith("scope:")), "/")


def _under(scope: str, prefix: Optional[str]) -> bool:
    if not prefix or prefix.strip() in ("", "/"):
        return True
    p = _scope_of([_scope_tag(prefix) or "scope:/"]).rstrip("/")
    return scope == p or scope.startswith(p + "/")


def _categories(tags: list[str]) -> list[str]:
    return [t for t in tags if t != TAG and not t.startswith("scope:")]


class SigilStorage:
    """CrewAI's storage backend over the app's own folder of the user's vault. It keeps no embeddings, so
    ``search`` by vector finds nothing; ``SigilMemory`` searches by words instead."""

    def __init__(self, client: SigilClient) -> None:
        self.client = client

    def _home(self) -> str:
        info = self.client.memory()
        if info is None:
            raise SigilError("This app has no memory of its own in this vault.", 403, "no_memory")
        return info.folder_id

    def _heads(self, scope_prefix: Optional[str] = None) -> list[Head]:
        home = self._home()
        heads = [h for h in self.client.heads() if h.folder_id == home and _under(_scope_of(h.tags), scope_prefix)]
        return sorted(heads, key=lambda h: h.edited_at, reverse=True)

    def _read(self, ids: list[str]) -> list[SigilMemoryItem]:
        out: dict[str, SigilMemoryItem] = {}
        for i in range(0, len(ids), 20):
            for m in self.client.read(ids[i : i + 20]).memories:
                out[m.id] = m
        return [out[i] for i in ids if i in out]

    @staticmethod
    def to_record(m: SigilMemoryItem) -> MemoryRecord:
        return MemoryRecord(
            id=m.id,
            content=m.body,
            scope=_scope_of(m.tags),
            categories=_categories(m.tags),
            metadata={"title": m.title, "folder": m.folder, "source": m.source},
            created_at=_naive_utc(m.created_at),
            last_accessed=_naive_utc(m.edited_at),
        )

    def write(self, content: str, scope: Optional[str] = None, categories: Optional[list[str]] = None) -> MemoryRecord:
        tags = [TAG, *(categories or [])]
        scope_tag = _scope_tag(scope)
        if scope_tag:
            tags.append(scope_tag)
        r = self.client.remember(content, tags=tags)
        now = datetime.now(timezone.utc).replace(tzinfo=None)
        return MemoryRecord(id=r.id, content=content.strip(), scope=_scope_of(clean_tags(tags)), categories=_categories(clean_tags(tags)), metadata={"folder": r.folder}, created_at=now, last_accessed=now)

    # ---------------------------------------------------------------- the StorageBackend protocol

    def save(self, records: list[MemoryRecord]) -> None:
        for r in records:
            self.write(r.content, r.scope, r.categories)

    def search(self, query_embedding: list[float], scope_prefix: Optional[str] = None, categories: Optional[list[str]] = None, metadata_filter: Optional[dict[str, Any]] = None, limit: int = 10, min_score: float = 0.0) -> list[tuple[MemoryRecord, float]]:
        return []

    def delete(self, scope_prefix: Optional[str] = None, categories: Optional[list[str]] = None, record_ids: Optional[list[str]] = None, older_than: Optional[datetime] = None, metadata_filter: Optional[dict[str, Any]] = None) -> int:
        wanted = set(clean_tags(categories)) if categories else None
        ids = [
            h.id
            for h in self._heads(scope_prefix)
            if (record_ids is None or h.id in record_ids)
            and (wanted is None or wanted & set(h.tags))
            and (older_than is None or _naive_utc(h.created_at) < (older_than.astimezone(timezone.utc).replace(tzinfo=None) if older_than.tzinfo else older_than))
        ]
        if metadata_filter:
            ids = [r.id for r in map(self.to_record, self._read(ids)) if all(r.metadata.get(k) == v for k, v in metadata_filter.items())]
        deleted = 0
        for i in range(0, len(ids), 50):
            deleted += len(self.client.forget(ids[i : i + 50]).deleted)
        return deleted

    def update(self, record: MemoryRecord) -> None:
        self.client.forget([record.id])
        self.write(record.content, record.scope, record.categories)

    def get_record(self, record_id: str) -> Optional[MemoryRecord]:
        found = self._read([record_id])
        return self.to_record(found[0]) if found else None

    def list_records(self, scope_prefix: Optional[str] = None, limit: int = 200, offset: int = 0) -> list[MemoryRecord]:
        heads = self._heads(scope_prefix)[offset : offset + limit]
        return [self.to_record(m) for m in self._read([h.id for h in heads])]

    def get_scope_info(self, scope: str) -> ScopeInfo:
        heads = self._heads(scope)
        cats = sorted({c for h in heads for c in _categories(h.tags)})
        times = sorted(_naive_utc(h.created_at) for h in heads)
        return ScopeInfo(path=scope, record_count=len(heads), categories=cats, oldest_record=times[0] if times else None, newest_record=times[-1] if times else None, child_scopes=self.list_scopes(scope))

    def list_scopes(self, parent: str = "/") -> list[str]:
        base = _scope_of([_scope_tag(parent) or "scope:/"]).rstrip("/")
        children = set()
        for h in self._heads(parent):
            s = _scope_of(h.tags)
            rest = s[len(base) :].strip("/") if s.startswith(base) else ""
            if rest:
                children.add(f"{base}/{rest.split('/')[0]}")
        return sorted(children)

    def list_categories(self, scope_prefix: Optional[str] = None) -> dict[str, int]:
        counts: dict[str, int] = {}
        for h in self._heads(scope_prefix):
            for c in _categories(h.tags):
                counts[c] = counts.get(c, 0) + 1
        return counts

    def count(self, scope_prefix: Optional[str] = None) -> int:
        return len(self._heads(scope_prefix))

    def reset(self, scope_prefix: Optional[str] = None) -> None:
        self.delete(scope_prefix=scope_prefix)

    async def asave(self, records: list[MemoryRecord]) -> None:
        await asyncio.to_thread(self.save, records)

    async def asearch(self, query_embedding: list[float], scope_prefix: Optional[str] = None, categories: Optional[list[str]] = None, metadata_filter: Optional[dict[str, Any]] = None, limit: int = 10, min_score: float = 0.0) -> list[tuple[MemoryRecord, float]]:
        return []

    async def adelete(self, scope_prefix: Optional[str] = None, categories: Optional[list[str]] = None, record_ids: Optional[list[str]] = None, older_than: Optional[datetime] = None, metadata_filter: Optional[dict[str, Any]] = None) -> int:
        return await asyncio.to_thread(self.delete, scope_prefix, categories, record_ids, older_than, metadata_filter)


class SigilMemory(Memory):
    """CrewAI's ``Memory``, kept in the user's Sigil vault. Pass a ``SigilClient`` made with an app key that was
    given a memory of its own."""

    auto_save: bool = False
    _sigil: SigilStorage = PrivateAttr()

    def __init__(self, client: Union[SigilClient, AsyncSigilClient], **kwargs: Any) -> None:
        storage = SigilStorage(agent.as_sync(client))
        super().__init__(storage=storage, **kwargs)
        self._sigil = storage

    @property
    def client(self) -> SigilClient:
        return self._sigil.client

    def remember(self, content: str, scope: Optional[str] = None, categories: Optional[list[str]] = None, metadata: Optional[dict[str, Any]] = None, importance: Optional[float] = None, source: Optional[str] = None, private: bool = False, agent_role: Optional[str] = None, root_scope: Optional[str] = None) -> Optional[MemoryRecord]:
        if self.read_only or not (content or "").strip():
            return None
        root = root_scope if root_scope is not None else self.root_scope
        path = "/".join(p.strip("/") for p in (root, scope) if p and p.strip("/")) if (root or scope) else None
        return self._sigil.write(content, f"/{path}" if path else None, categories)

    def remember_many(self, contents: list[str], scope: Optional[str] = None, categories: Optional[list[str]] = None, metadata: Optional[dict[str, Any]] = None, importance: Optional[float] = None, source: Optional[str] = None, private: bool = False, agent_role: Optional[str] = None, root_scope: Optional[str] = None) -> list[MemoryRecord]:
        out = []
        for c in contents or []:
            r = self.remember(c, scope=scope, categories=categories, root_scope=root_scope)
            if r is not None:
                out.append(r)
        return out

    def extract_memories(self, content: str) -> list[str]:
        """Only with ``auto_save``: CrewAI's own extraction, which asks the model given as ``llm``."""
        return super().extract_memories(content) if self.auto_save else []

    def recall(self, query: str, scope: Optional[str] = None, categories: Optional[list[str]] = None, limit: int = 10, depth: str = "deep", source: Optional[str] = None, include_private: bool = False) -> list[MemoryMatch]:
        n = max(1, min(int(limit), 20))
        try:
            found = self.client.recall(query, limit=n)
            how = "words"
            if not found and (query or "").strip():
                found, how = self.client.recall("", limit=n), "newest"
        except SigilError:
            return []
        records = [SigilStorage.to_record(m) for m in found]
        if categories:
            wanted = set(clean_tags(categories))
            records = [r for r in records if wanted & set(r.categories)]
        return [MemoryMatch(record=r, score=round(1 - i / (len(records) + 1), 4), match_reasons=[how]) for i, r in enumerate(records)]

    def update(self, record_id: str, content: Optional[str] = None, scope: Optional[str] = None, categories: Optional[list[str]] = None, metadata: Optional[dict[str, Any]] = None, importance: Optional[float] = None) -> MemoryRecord:
        existing = self._sigil.get_record(record_id)
        if existing is None:
            raise ValueError(f"Record not found: {record_id}")
        if self.read_only:
            return existing
        self.client.forget([record_id])
        return self._sigil.write(content if content is not None else existing.content, scope if scope is not None else existing.scope, categories if categories is not None else existing.categories)
