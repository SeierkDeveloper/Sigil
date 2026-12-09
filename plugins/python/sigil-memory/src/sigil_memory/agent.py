"""What the framework plugins share: the three tools a model is given (remember,
recall, forget) as plain functions that return text, and the context block put
in front of a prompt.

The words of a vault's own error messages are never handed to a model: each
error code maps to a fixed sentence here.
"""

from __future__ import annotations

from typing import Optional, Sequence, Union

from .aio import AsyncSigilClient
from .client import SigilClient, format_context
from .types import Memory, SigilError

REMEMBER_DESCRIPTION = (
    "Save one fact about the user to their Sigil vault, so it is there in later conversations. "
    "Write it as a short, self-contained sentence. The user can see, edit and delete everything saved."
)
RECALL_DESCRIPTION = (
    "Look up what the user's Sigil vault says about something. Use a few key words, not a whole sentence: "
    "every word must appear in a memory. An empty query gives the newest memories. Results carry ids for forget."
)
FORGET_DESCRIPTION = "Delete memories this app saved in the user's Sigil vault, by the ids recall gave. Nothing else can be deleted."

_CODES = {
    "no_memory": "This app has no memory of its own in the user's vault, so nothing can be saved or deleted.",
    "remember_off": "The user does not let this app save memories.",
    "forget_off": "The user does not let this app delete memories.",
    "recall_off": "The user does not let this app look up memories.",
    "read_only": "This app's own memory folder is not available.",
    "unauthorized": "The user's vault no longer accepts this app. They may have revoked it.",
    "remember_limit": "Too many memories were saved in the last hour. Try again later.",
    "network": "The user's vault could not be reached.",
    "invalid": "That request was not valid.",
}


def error_text(err: SigilError) -> str:
    """A fixed sentence for an error, safe to show a model."""
    return _CODES.get(err.code, "The user's vault could not do that.")


def memory_line(m: Memory) -> str:
    body = " ".join(m.body.split())
    return f"[{m.id}] {m.title} ({m.edited_at[:10]}, {m.folder}): {body}"


def recall_text(memories: Sequence[Memory]) -> str:
    if not memories:
        return "No memories matched."
    return "\n".join(memory_line(m) for m in memories)


def _ids(ids: Union[str, Sequence[str]]) -> list[str]:
    return [ids] if isinstance(ids, str) else [i for i in ids if isinstance(i, str)]


# ---------------------------------------------------------------- blocking


def remember(client: SigilClient, text: str, tags: Optional[list[str]] = None) -> str:
    try:
        r = client.remember(text, tags=tags)
    except SigilError as err:
        return error_text(err)
    return f"Saved to the user's vault as {r.id}."


def recall(client: SigilClient, query: str = "", limit: int = 5) -> str:
    try:
        return recall_text(client.recall(query, limit=limit))
    except SigilError as err:
        return error_text(err)


def forget(client: SigilClient, ids: Union[str, Sequence[str]]) -> str:
    try:
        out = client.forget(_ids(ids))
    except SigilError as err:
        return error_text(err)
    text = f"Deleted {len(out.deleted)}."
    return f"{text} Not deleted (not this app's, or not found): {', '.join(out.refused)}." if out.refused else text


def relevant(client: SigilClient, query: str, limit: int = 5) -> list[Memory]:
    """The memories that match a prompt, or the newest when none do. Every word of a query must
    appear in a memory, so a long prompt rarely matches whole; then the newest stand in."""
    found = client.recall(query, limit=limit)
    return found or (client.recall("", limit=limit) if query.strip() else [])


def context(client: SigilClient, query: str, limit: int = 5, max_chars: int = 4000) -> str:
    """The context block for a prompt. Empty when the vault holds nothing this app may read, or cannot be reached."""
    try:
        return format_context(relevant(client, query, limit), max_chars)
    except SigilError:
        return ""


# ---------------------------------------------------------------- asyncio


async def aremember(client: AsyncSigilClient, text: str, tags: Optional[list[str]] = None) -> str:
    try:
        r = await client.remember(text, tags=tags)
    except SigilError as err:
        return error_text(err)
    return f"Saved to the user's vault as {r.id}."


async def arecall(client: AsyncSigilClient, query: str = "", limit: int = 5) -> str:
    try:
        return recall_text(await client.recall(query, limit=limit))
    except SigilError as err:
        return error_text(err)


async def aforget(client: AsyncSigilClient, ids: Union[str, Sequence[str]]) -> str:
    try:
        out = await client.forget(_ids(ids))
    except SigilError as err:
        return error_text(err)
    text = f"Deleted {len(out.deleted)}."
    return f"{text} Not deleted (not this app's, or not found): {', '.join(out.refused)}." if out.refused else text


async def arelevant(client: AsyncSigilClient, query: str, limit: int = 5) -> list[Memory]:
    found = await client.recall(query, limit=limit)
    return found or (await client.recall("", limit=limit) if query.strip() else [])


async def acontext(client: AsyncSigilClient, query: str, limit: int = 5, max_chars: int = 4000) -> str:
    try:
        return format_context(await arelevant(client, query, limit), max_chars)
    except SigilError:
        return ""


def as_async(client: Union[SigilClient, AsyncSigilClient]) -> AsyncSigilClient:
    return client if isinstance(client, AsyncSigilClient) else AsyncSigilClient.wrap(client)


def as_sync(client: Union[SigilClient, AsyncSigilClient]) -> SigilClient:
    return client.sync if isinstance(client, AsyncSigilClient) else client
