"""Sigil as a LangChain retriever: the memories that match a question, as Documents."""

from __future__ import annotations

from typing import Any, Optional, Union

from langchain_core.callbacks import AsyncCallbackManagerForRetrieverRun, CallbackManagerForRetrieverRun
from langchain_core.documents import Document
from langchain_core.retrievers import BaseRetriever
from pydantic import ConfigDict
from sigil_memory import AsyncSigilClient, Memory, SigilClient
from sigil_memory import agent


def to_document(m: Memory) -> Document:
    return Document(
        page_content=m.body,
        id=m.id,
        metadata={"id": m.id, "title": m.title, "folder": m.folder, "tags": m.tags, "source": m.source, "created_at": m.created_at, "edited_at": m.edited_at},
    )


class SigilRetriever(BaseRetriever):
    """Recalls from the user's vault: the app's own folder and any folder the user let it read.

    The search runs here, over titles, tags and first lines; the question is never
    sent. Every word of the question must appear in a memory. With ``newest_if_none``
    (on by default), a question nothing matches gives the newest memories instead.
    """

    model_config = ConfigDict(arbitrary_types_allowed=True)

    client: Any
    k: int = 5
    folder: Optional[str] = None
    newest_if_none: bool = True

    def __init__(self, client: Union[SigilClient, AsyncSigilClient], **kwargs: Any) -> None:
        super().__init__(client=client, **kwargs)

    def _get_relevant_documents(self, query: str, *, run_manager: CallbackManagerForRetrieverRun) -> list[Document]:
        sync = agent.as_sync(self.client)
        found = sync.recall(query, limit=self.k, folder=self.folder)
        if not found and self.newest_if_none and query.strip():
            found = sync.recall("", limit=self.k, folder=self.folder)
        return [to_document(m) for m in found]

    async def _aget_relevant_documents(self, query: str, *, run_manager: AsyncCallbackManagerForRetrieverRun) -> list[Document]:
        aio = agent.as_async(self.client)
        found = await aio.recall(query, limit=self.k, folder=self.folder)
        if not found and self.newest_if_none and query.strip():
            found = await aio.recall("", limit=self.k, folder=self.folder)
        return [to_document(m) for m in found]
