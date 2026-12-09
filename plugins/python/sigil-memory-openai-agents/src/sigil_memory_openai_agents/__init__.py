"""Sigil for the OpenAI Agents SDK: what your agent learns about each user, kept encrypted in that user's own Sigil vault.

    from agents import Agent, RunConfig, Runner
    from sigil_memory import SigilClient
    from sigil_memory_openai_agents import sigil_context, sigil_tools

    sigil = SigilClient("https://sigilvault.fun", app_key, app_name="Tutor")
    agent = Agent(name="Tutor", instructions="Teach Spanish.", tools=sigil_tools(sigil))
    result = await Runner.run(agent, message, run_config=RunConfig(call_model_input_filter=sigil_context(sigil)))

The Agents SDK keeps the conversation in a ``Session``; Sigil keeps what lasts
beyond it: facts about the user the agent saves with the tools, and the
context put in front of each model call. A session's own items are left to
the session store you already use.
"""

from __future__ import annotations

from typing import Any, Optional, Union

from agents import FunctionTool, function_tool
from agents.run_config import CallModelData, ModelInputData
from sigil_memory import AsyncSigilClient, SigilClient
from sigil_memory import agent

__version__ = "0.1.0"
__all__ = ["sigil_context", "sigil_tools", "latest_user_text"]


def sigil_tools(client: Union[SigilClient, AsyncSigilClient], *, forget: bool = True, prefix: str = "sigil") -> list[FunctionTool]:
    """``sigil_remember``, ``sigil_recall`` and (unless ``forget=False``) ``sigil_forget`` as function tools."""
    aio = agent.as_async(client)

    @function_tool(name_override=f"{prefix}_remember", description_override=agent.REMEMBER_DESCRIPTION)
    async def remember(text: str, tags: Optional[list[str]] = None) -> str:
        """Save one fact about the user.

        Args:
            text: One fact about the user, as a short self-contained sentence.
            tags: A few words to file it under.
        """
        return await agent.aremember(aio, text, tags)

    @function_tool(name_override=f"{prefix}_recall", description_override=agent.RECALL_DESCRIPTION)
    async def recall(query: str, limit: int) -> str:
        """Look up memories.

        Args:
            query: A few key words. Empty for the newest memories.
            limit: How many memories at most, from 1 to 20.
        """
        return await agent.arecall(aio, query, max(1, min(limit, 20)))

    @function_tool(name_override=f"{prefix}_forget", description_override=agent.FORGET_DESCRIPTION)
    async def forget_(ids: list[str]) -> str:
        """Delete memories by id.

        Args:
            ids: Ids of memories recall returned.
        """
        return await agent.aforget(aio, ids)

    return [remember, recall, forget_] if forget else [remember, recall]


def latest_user_text(items: list[Any]) -> str:
    """The text of the last user message among model input items."""
    for item in reversed(items):
        if not isinstance(item, dict) or item.get("role") != "user":
            continue
        content = item.get("content")
        if isinstance(content, str):
            return content
        if isinstance(content, list):
            return " ".join(part.get("text", "") for part in content if isinstance(part, dict) and part.get("type") in ("input_text", "text"))
    return ""


def sigil_context(client: Union[SigilClient, AsyncSigilClient], *, limit: int = 5, max_chars: int = 4000):
    """A ``call_model_input_filter`` for ``RunConfig``: before each model call, what the vault holds that bears on
    the user's latest message is added to the instructions. Within a run the same message is looked up once.
    Nothing is added when the vault holds nothing this app may read or cannot be reached."""
    aio = agent.as_async(client)
    last: dict[str, str] = {}

    async def apply(data: CallModelData[Any]) -> ModelInputData:
        query = latest_user_text(list(data.model_data.input))
        if last.get("query") != query:
            last["query"] = query
            last["context"] = await agent.acontext(aio, query, limit, max_chars)
        block = last["context"]
        if not block:
            return data.model_data
        base = data.model_data.instructions or ""
        instructions = f"{base}\n\n{block}" if base else block
        return ModelInputData(input=data.model_data.input, instructions=instructions)

    return apply
