"""SigilMemory in a real Crew, with a fake model that answers from a script, against a vault in memory. No model or network is called."""

from __future__ import annotations

import os
import socket
from typing import Any

os.environ.setdefault("CREWAI_DISABLE_TELEMETRY", "true")
os.environ.setdefault("OTEL_SDK_DISABLED", "true")
os.environ.setdefault("CREWAI_TRACING_ENABLED", "false")
os.environ.setdefault("CREWAI_DISABLE_TRACKING", "true")

import pytest
from crewai import Agent, Crew, Task
from crewai.llms.base_llm import BaseLLM
from crewai.tools.memory_tools import create_memory_tools
from sigil_memory import SigilClient
from sigil_memory.testing import FakeVault, plain_text

from sigil_memory_crewai import SigilMemory

CANARY = "CANARY-crewai-5e"


class ScriptedLLM(BaseLLM):
    """Answers every call with the same final answer and keeps the prompts it was given."""

    prompts: list[str] = []

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(model="scripted", **kwargs)

    def call(self, messages, tools=None, callbacks=None, available_functions=None, from_task=None, from_agent=None, response_model=None):
        text = messages if isinstance(messages, str) else "\n".join(str(m.get("content", "")) for m in messages)
        ScriptedLLM.prompts.append(text)
        return "Thought: I have what I need.\nFinal Answer: A vegetarian dinner plan."

    def supports_function_calling(self) -> bool:
        return False

    def supports_stop_words(self) -> bool:
        return False

    def get_context_window_size(self) -> int:
        return 8192


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    attempts = []

    def refuse(self, address, *args, **kwargs):
        attempts.append(address)
        raise OSError("no network in tests")

    monkeypatch.setattr(socket.socket, "connect", refuse)
    yield
    assert attempts == [], f"something tried to reach the network: {attempts}"


@pytest.fixture
def vault():
    return FakeVault()


@pytest.fixture
def sigil(vault):
    return SigilClient(vault.url, vault.new_app("Crew", memory=True), "Crew", transport=vault)


def test_remember_recall_forget_reset(vault, sigil):
    memory = SigilMemory(sigil)
    r = memory.remember(f"The user is vegetarian. {CANARY}", categories=["Diet"], scope="/users")
    assert r.categories == ["diet"] and r.scope == "/users"
    assert CANARY not in "\n".join(vault.sent) and plain_text("vegetarian") not in "\n".join(vault.sent)
    memory.remember_many(["Lives in a small flat.", "Has a dog."])

    matches = memory.recall("vegetarian")
    assert [m.record.content for m in matches] == [f"The user is vegetarian. {CANARY}"]
    assert matches[0].match_reasons == ["words"]
    newest = memory.recall("Plan meals for the whole family next week")
    assert len(newest) == 3 and newest[0].match_reasons == ["newest"]
    assert [m.record.content for m in memory.recall("dog", categories=["diet"])] == []

    assert memory.info("/").record_count == 3
    assert memory.list_categories() == {"diet": 1}
    assert memory.list_scopes("/") == ["/users"]
    assert [x.content for x in memory.list_records(scope="/users")] == [f"The user is vegetarian. {CANARY}"]

    updated = memory.update(r.id, content="The user is vegan.")
    assert updated.content == "The user is vegan." and updated.scope == "/users"
    assert memory.forget(record_ids=[updated.id]) == 1
    memory.reset()
    assert memory.info("/").record_count == 0


def test_nothing_is_saved_on_its_own_unless_asked(sigil):
    memory = SigilMemory(sigil)
    assert memory.extract_memories("Task: x\nResult: y") == []


def test_crewai_tools_use_the_vault(vault, sigil):
    memory = SigilMemory(sigil)
    recall_tool, remember_tool = create_memory_tools(memory)
    assert "Saved to memory" in remember_tool.run(contents=["Prefers trains to planes."])
    assert "Prefers trains to planes." in recall_tool.run(queries=["trains"])
    assert vault.memories_in(sigil.memory().folder_id)[0]["source"] == {"kind": "agent", "ref": "Crew"}


def test_a_crew_gets_the_vault_before_its_task(vault, sigil):
    memory = SigilMemory(sigil)
    memory.remember("The user is vegetarian and cooks on weekdays.")
    ScriptedLLM.prompts = []
    llm = ScriptedLLM()
    planner = Agent(role="Meal planner", goal="Plan meals the user will eat", backstory="Knows the user well.", llm=llm, allow_delegation=False)
    task = Task(description="Plan dinners for the week", expected_output="A short plan", agent=planner)
    crew = Crew(agents=[planner], tasks=[task], memory=memory, verbose=False)
    out = crew.kickoff()
    assert "vegetarian dinner plan" in str(out)
    assert any("The user is vegetarian and cooks on weekdays." in p for p in ScriptedLLM.prompts)
    # Nothing was written after the task: auto_save is off.
    assert len(vault.memories_in(sigil.memory().folder_id)) == 1
