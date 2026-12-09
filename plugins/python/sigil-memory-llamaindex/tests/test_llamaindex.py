"""The LlamaIndex memory block, retriever and tools against a vault in memory. No model is called."""

from __future__ import annotations

import asyncio

import pytest
from llama_index.core.base.llms.types import ChatMessage, MessageRole
from llama_index.core.memory import Memory
from sigil_memory import AsyncSigilClient, SigilClient
from sigil_memory.testing import FakeVault

from sigil_memory_llamaindex import SigilMemoryBlock, SigilRetriever, sigil_tools


@pytest.fixture
def vault():
    return FakeVault()


@pytest.fixture
def sigil(vault):
    s = SigilClient(vault.url, vault.new_app("Tutor", memory=True), "Tutor", transport=vault)
    s.remember("Learning Spanish, prefers lessons in the morning.", tags=["spanish"])
    s.remember("Allergic to peanuts.")
    return s


def test_memory_block_puts_the_vault_before_each_turn(sigil):
    memory = Memory.from_defaults(session_id="t1", token_limit=4000, memory_blocks=[SigilMemoryBlock(client=sigil)])

    async def run():
        await memory.aput(ChatMessage(role=MessageRole.USER, content="spanish"))
        return await memory.aget()

    messages = asyncio.run(run())
    system = messages[0]
    assert system.role == MessageRole.SYSTEM
    assert "Learning Spanish, prefers lessons in the morning." in system.content
    assert "Allergic to peanuts." not in system.content
    assert messages[-1].content == "spanish"


def test_memory_block_falls_back_to_the_newest(sigil):
    block = SigilMemoryBlock(client=AsyncSigilClient.wrap(sigil), limit=5)
    text = asyncio.run(block.aget([ChatMessage(role=MessageRole.USER, content="What should I cook tonight?")]))
    assert "Allergic to peanuts." in text and "Learning Spanish" in text
    assert asyncio.run(block.aget([])) == "What this person's Sigil vault says that may bear on this:\n" + text.split("\n", 1)[1]


def test_memory_block_saves_user_messages_only_when_asked(vault, sigil):
    folder = sigil.memory().folder_id
    before = len(vault.memories_in(folder))
    quiet = SigilMemoryBlock(client=sigil)
    asyncio.run(quiet.aput([ChatMessage(role=MessageRole.USER, content="I moved to a new city.")], from_short_term_memory=True))
    assert len(vault.memories_in(folder)) == before
    keen = SigilMemoryBlock(client=sigil, remember_messages=True)
    asyncio.run(keen.aput([ChatMessage(role=MessageRole.USER, content="I moved to a new city."), ChatMessage(role=MessageRole.ASSISTANT, content="Nice.")], from_short_term_memory=True))
    bodies = [m["body"] for m in vault.memories_in(folder)]
    assert bodies.count("I moved to a new city.") == 1 and "Nice." not in bodies


def test_memory_block_is_quiet_when_the_vault_is_unreachable(vault):
    def down(req):
        raise OSError("refused")

    block = SigilMemoryBlock(client=SigilClient(vault.url, vault.new_app("Tutor", memory=True), transport=down))
    assert asyncio.run(block.aget([ChatMessage(role=MessageRole.USER, content="hi")])) == ""


def test_retriever(sigil):
    nodes = SigilRetriever(sigil, k=3).retrieve("spanish")
    assert [n.node.get_content() for n in nodes] == ["Learning Spanish, prefers lessons in the morning."]
    assert nodes[0].node.metadata["source"] == "Remembered by Tutor"
    assert len(asyncio.run(SigilRetriever(AsyncSigilClient.wrap(sigil), k=3).aretrieve("what about dinner tonight?"))) == 2


def test_tools(vault, sigil):
    remember, recall, forget = sigil_tools(sigil)
    assert [t.metadata.name for t in (remember, recall, forget)] == ["sigil_remember", "sigil_recall", "sigil_forget"]
    saved = remember.call(text="Has a dog named Rio.").content
    memory_id = saved.split(" as ")[1].rstrip(".")
    assert recall.call(query="dog").content.startswith(f"[{memory_id}] Has a dog named Rio.")
    assert asyncio.run(forget.acall(ids=[memory_id])).content == "Deleted 1."
    assert "parameters" in str(recall.metadata.fn_schema_str) or recall.metadata.fn_schema is not None
