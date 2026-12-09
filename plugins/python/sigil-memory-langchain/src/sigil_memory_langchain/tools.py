"""Sigil as LangChain tools: the model saves, looks up and deletes what it learns about the user."""

from __future__ import annotations

from typing import Optional, Union

from langchain_core.tools import BaseTool, StructuredTool
from pydantic import BaseModel, Field
from sigil_memory import AsyncSigilClient, SigilClient
from sigil_memory import agent


class RememberInput(BaseModel):
    text: str = Field(description="One fact about the user, as a short self-contained sentence.")
    tags: Optional[list[str]] = Field(default=None, description="A few words to file it under.")


class RecallInput(BaseModel):
    query: str = Field(default="", description="A few key words. Empty for the newest memories.")
    limit: int = Field(default=5, ge=1, le=20, description="How many memories at most.")


class ForgetInput(BaseModel):
    ids: list[str] = Field(description="Ids of memories recall returned.")


def sigil_tools(client: Union[SigilClient, AsyncSigilClient], *, forget: bool = True, prefix: str = "sigil") -> list[BaseTool]:
    """``sigil_remember``, ``sigil_recall`` and (unless ``forget=False``) ``sigil_forget``, each with a blocking and an async version."""
    sync = agent.as_sync(client)
    aio = agent.as_async(client)
    tools: list[BaseTool] = [
        StructuredTool.from_function(
            func=lambda text, tags=None: agent.remember(sync, text, tags),
            coroutine=lambda text, tags=None: agent.aremember(aio, text, tags),
            name=f"{prefix}_remember",
            description=agent.REMEMBER_DESCRIPTION,
            args_schema=RememberInput,
        ),
        StructuredTool.from_function(
            func=lambda query="", limit=5: agent.recall(sync, query, limit),
            coroutine=lambda query="", limit=5: agent.arecall(aio, query, limit),
            name=f"{prefix}_recall",
            description=agent.RECALL_DESCRIPTION,
            args_schema=RecallInput,
        ),
    ]
    if forget:
        tools.append(
            StructuredTool.from_function(
                func=lambda ids: agent.forget(sync, ids),
                coroutine=lambda ids: agent.aforget(aio, ids),
                name=f"{prefix}_forget",
                description=agent.FORGET_DESCRIPTION,
                args_schema=ForgetInput,
            )
        )
    return tools
