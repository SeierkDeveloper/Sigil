"""The same client for asyncio. Each call runs the blocking client in a worker
thread (asyncio.to_thread), so the event loop never waits on the network or
the cryptography."""

from __future__ import annotations

import asyncio
from datetime import datetime
from typing import Optional, Sequence, Union

from .client import SigilClient, Transport, USER_AGENT
from .types import AppMemory, Folder, Forgotten, Head, Memory, ReadResult, Remembered, SearchResult


class AsyncSigilClient:
    """``SigilClient`` with every call awaitable. Takes the same arguments."""

    def __init__(
        self,
        vault: str,
        app_key: str,
        app_name: Optional[str] = None,
        *,
        transport: Optional[Transport] = None,
        timeout: float = 30.0,
        user_agent: Optional[str] = USER_AGENT,
    ) -> None:
        self.sync = SigilClient(vault, app_key, app_name, transport=transport, timeout=timeout, user_agent=user_agent)

    @classmethod
    def wrap(cls, client: SigilClient) -> "AsyncSigilClient":
        out = cls.__new__(cls)
        out.sync = client
        return out

    @property
    def vault(self) -> str:
        return self.sync.vault

    @property
    def app_id(self) -> str:
        return self.sync.app_id

    async def folders(self) -> list[Folder]:
        return await asyncio.to_thread(self.sync.folders)

    async def heads(self, folder: Optional[str] = None) -> list[Head]:
        return await asyncio.to_thread(self.sync.heads, folder)

    async def search(self, query: str, folder: Optional[str] = None, limit: Optional[int] = None) -> list[SearchResult]:
        return await asyncio.to_thread(self.sync.search, query, folder, limit)

    async def read(self, ids: Sequence[str]) -> ReadResult:
        return await asyncio.to_thread(self.sync.read, ids)

    async def profile(self) -> Optional[Memory]:
        return await asyncio.to_thread(self.sync.profile)

    async def app_scores(self, app: Optional[str] = None) -> dict:
        return await asyncio.to_thread(self.sync.app_scores, app)

    async def suggest(self, title: str = "", body: str = "", *, tags: Optional[list[str]] = None, folder: Optional[str] = None, url: Optional[str] = None) -> dict:
        return await asyncio.to_thread(lambda: self.sync.suggest(title, body, tags=tags, folder=folder, url=url))

    async def memory(self) -> Optional[AppMemory]:
        return await asyncio.to_thread(self.sync.memory)

    async def remember(
        self,
        text: Union[str, dict],
        *,
        title: Optional[str] = None,
        tags: Optional[list[str]] = None,
        expires_at: Union[str, datetime, None] = None,
    ) -> Remembered:
        return await asyncio.to_thread(lambda: self.sync.remember(text, title=title, tags=tags, expires_at=expires_at))

    async def recall(self, query: str = "", *, limit: Optional[int] = None, folder: Optional[str] = None) -> list[Memory]:
        return await asyncio.to_thread(lambda: self.sync.recall(query, limit=limit, folder=folder))

    async def forget(self, ids: Union[str, Sequence[str]]) -> Forgotten:
        return await asyncio.to_thread(self.sync.forget, ids)

    async def context(self, query: str = "", *, limit: Optional[int] = None, max_chars: Optional[int] = None) -> str:
        return await asyncio.to_thread(lambda: self.sync.context(query, limit=limit, max_chars=max_chars))
