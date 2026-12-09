"""Sigil for LlamaIndex: what your app learns about each user, kept encrypted in that user's own Sigil vault.

    from llama_index.core.memory import Memory
    from sigil_memory import SigilClient
    from sigil_memory_llamaindex import SigilMemoryBlock, SigilRetriever, sigil_tools

    sigil = SigilClient("https://sigilvault.fun", app_key, app_name="Tutor")
    memory = Memory.from_defaults(session_id="chat-1", memory_blocks=[SigilMemoryBlock(client=sigil)])
    agent = FunctionAgent(tools=sigil_tools(sigil), llm=llm)
"""

from __future__ import annotations

from typing import Any, List, Optional, Union

from llama_index.core.base.base_retriever import BaseRetriever
from llama_index.core.base.llms.types import ChatMessage, MessageRole
from llama_index.core.memory.memory import BaseMemoryBlock
from llama_index.core.schema import NodeWithScore, QueryBundle, TextNode
from llama_index.core.tools import FunctionTool
from pydantic import Field
from sigil_memory import AsyncSigilClient, Memory, SigilClient
from sigil_memory import agent

__version__ = "0.1.0"
__all__ = ["SigilMemoryBlock", "SigilRetriever", "sigil_tools", "to_node"]


def _text(message: ChatMessage) -> str:
    return message.content if isinstance(message.content, str) else " ".join(getattr(b, "text", "") for b in message.blocks)


class SigilMemoryBlock(BaseMemoryBlock[str]):
    """A memory block for LlamaIndex's ``Memory``: before each turn, what the user's vault holds that bears on
    their latest message, as one block of text.

    The search runs here, over titles, tags and first lines; every word must
    appear, so for a whole sentence that matches nothing the newest memories
    stand in. With ``remember_messages=True`` the user's messages that leave the
    short-term memory are saved to the app's own folder, one memory each; by
    default nothing is saved, and an agent saves facts with the tools.
    """

    name: str = Field(default="sigil", description="The name of the memory block.")
    description: Optional[str] = Field(default="What the user's Sigil vault says that may bear on this conversation.")
    client: Any = Field(exclude=True, description="A SigilClient or AsyncSigilClient.")
    limit: int = Field(default=5, ge=1, le=20)
    max_chars: int = Field(default=4000, ge=200)
    remember_messages: bool = Field(default=False)
    accept_short_term_memory: bool = Field(default=False)

    def model_post_init(self, __context: Any) -> None:
        if self.remember_messages:
            self.accept_short_term_memory = True

    async def _aget(self, messages: Optional[List[ChatMessage]] = None, **block_kwargs: Any) -> str:
        users = [m for m in messages or [] if m.role == MessageRole.USER]
        query = _text(users[-1]) if users else ""
        return await agent.acontext(agent.as_async(self.client), query, self.limit, self.max_chars)

    async def _aput(self, messages: List[ChatMessage]) -> None:
        if not self.remember_messages:
            return
        aio = agent.as_async(self.client)
        for m in messages:
            text = _text(m).strip()
            if m.role == MessageRole.USER and text:
                await aio.remember(text, tags=["llamaindex"])


def to_node(m: Memory, score: Optional[float] = None) -> NodeWithScore:
    node = TextNode(
        id_=m.id,
        text=m.body,
        metadata={"title": m.title, "folder": m.folder, "tags": m.tags, "source": m.source, "created_at": m.created_at, "edited_at": m.edited_at},
    )
    return NodeWithScore(node=node, score=score)


class SigilRetriever(BaseRetriever):
    """A LlamaIndex retriever over the user's vault: the app's own folder and any folder the user let it read.
    The question is never sent. A question nothing matches gives the newest memories unless ``newest_if_none=False``."""

    def __init__(self, client: Union[SigilClient, AsyncSigilClient], k: int = 5, folder: Optional[str] = None, newest_if_none: bool = True, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self.client = client
        self.k = k
        self.folder = folder
        self.newest_if_none = newest_if_none

    def _retrieve(self, query_bundle: QueryBundle) -> List[NodeWithScore]:
        sync = agent.as_sync(self.client)
        found = sync.recall(query_bundle.query_str, limit=self.k, folder=self.folder)
        if not found and self.newest_if_none and query_bundle.query_str.strip():
            found = sync.recall("", limit=self.k, folder=self.folder)
        return [to_node(m) for m in found]

    async def _aretrieve(self, query_bundle: QueryBundle) -> List[NodeWithScore]:
        aio = agent.as_async(self.client)
        found = await aio.recall(query_bundle.query_str, limit=self.k, folder=self.folder)
        if not found and self.newest_if_none and query_bundle.query_str.strip():
            found = await aio.recall("", limit=self.k, folder=self.folder)
        return [to_node(m) for m in found]


def sigil_tools(client: Union[SigilClient, AsyncSigilClient], *, forget: bool = True, prefix: str = "sigil") -> list[FunctionTool]:
    """``sigil_remember``, ``sigil_recall`` and (unless ``forget=False``) ``sigil_forget`` as FunctionTools, blocking and async."""
    sync = agent.as_sync(client)
    aio = agent.as_async(client)

    def remember(text: str, tags: Optional[List[str]] = None) -> str:
        """Save one fact about the user."""
        return agent.remember(sync, text, tags)

    async def aremember(text: str, tags: Optional[List[str]] = None) -> str:
        """Save one fact about the user."""
        return await agent.aremember(aio, text, tags)

    def recall(query: str = "", limit: int = 5) -> str:
        """Look up memories."""
        return agent.recall(sync, query, limit)

    async def arecall(query: str = "", limit: int = 5) -> str:
        """Look up memories."""
        return await agent.arecall(aio, query, limit)

    def forget_(ids: List[str]) -> str:
        """Delete memories by id."""
        return agent.forget(sync, ids)

    async def aforget(ids: List[str]) -> str:
        """Delete memories by id."""
        return await agent.aforget(aio, ids)

    tools = [
        FunctionTool.from_defaults(fn=remember, async_fn=aremember, name=f"{prefix}_remember", description=agent.REMEMBER_DESCRIPTION),
        FunctionTool.from_defaults(fn=recall, async_fn=arecall, name=f"{prefix}_recall", description=agent.RECALL_DESCRIPTION),
    ]
    if forget:
        tools.append(FunctionTool.from_defaults(fn=forget_, async_fn=aforget, name=f"{prefix}_forget", description=agent.FORGET_DESCRIPTION))
    return tools
