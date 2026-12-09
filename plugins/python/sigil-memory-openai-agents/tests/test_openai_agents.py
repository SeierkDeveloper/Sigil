"""The tools and the context filter in real Agents SDK runs, with the SDK's scripted model, against a vault in memory. No model or network is called."""

from __future__ import annotations

import asyncio
import json
import socket

import pytest
from agents import Agent, RunConfig, Runner, set_tracing_disabled
from agents.testing import ScriptedModel, assistant_message, function_call
from sigil_memory import AsyncSigilClient, SigilClient
from sigil_memory.testing import FakeVault, plain_text

from sigil_memory_openai_agents import latest_user_text, sigil_context, sigil_tools

set_tracing_disabled(True)
CANARY = "CANARY-openai-agents-3b"


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    def refuse(*args, **kwargs):
        raise AssertionError("a test tried to reach the network")

    monkeypatch.setattr(socket.socket, "connect", refuse)


@pytest.fixture
def vault():
    return FakeVault()


@pytest.fixture
def sigil(vault):
    return SigilClient(vault.url, vault.new_app("Tutor", memory=True), "Tutor", transport=vault)


def test_tool_schemas(sigil):
    tools = sigil_tools(sigil)
    assert [t.name for t in tools] == ["sigil_remember", "sigil_recall", "sigil_forget"]
    assert set(tools[1].params_json_schema["properties"]) == {"query", "limit"}
    assert len(sigil_tools(sigil, forget=False)) == 2


def test_an_agent_remembers_then_uses_it_in_a_later_run(vault, sigil):
    model = ScriptedModel(
        [
            [function_call("sigil_remember", {"text": f"Prefers lessons in the morning. {CANARY}", "tags": ["schedule"]}, call_id="c1")],
            [assistant_message("Noted.")],
            [assistant_message("Here is a morning lesson.")],
        ]
    )
    agent = Agent(name="Tutor", instructions="Teach Spanish.", tools=sigil_tools(sigil), model=model)
    config = RunConfig(call_model_input_filter=sigil_context(sigil), tracing_disabled=True)

    first = asyncio.run(Runner.run(agent, "Remember that I like mornings.", run_config=config))
    assert first.final_output == "Noted."
    folder = sigil.memory().folder_id
    assert [m["body"] for m in vault.memories_in(folder)] == [f"Prefers lessons in the morning. {CANARY}"]
    assert CANARY not in "\n".join(vault.sent) and plain_text("Prefers lessons") not in "\n".join(vault.sent)

    second = asyncio.run(Runner.run(agent, "Plan my lesson for the morning", run_config=config))
    assert second.final_output == "Here is a morning lesson."
    instructions = model.calls[-1].system_instructions
    assert instructions.startswith("Teach Spanish.\n\nWhat this person's Sigil vault says that may bear on this:")
    assert "Prefers lessons in the morning." in instructions


def test_recall_and_forget_tools(vault, sigil):
    r = sigil.remember("Has a cat.")
    model = ScriptedModel(
        [
            [function_call("sigil_recall", {"query": "cat", "limit": 5}, call_id="c1")],
            [function_call("sigil_forget", {"ids": [r.id]}, call_id="c2")],
            [assistant_message("Done.")],
        ]
    )
    agent = Agent(name="Tutor", tools=sigil_tools(AsyncSigilClient.wrap(sigil)), model=model)
    out = asyncio.run(Runner.run(agent, "Forget my cat.", run_config=RunConfig(tracing_disabled=True)))
    assert out.final_output == "Done."
    outputs = [i for i in out.new_items if i.type == "tool_call_output_item"]
    assert outputs[0].output.startswith(f"[{r.id}] Has a cat.")
    assert outputs[1].output == "Deleted 1."
    assert r.id not in vault.memories


def test_the_filter_adds_nothing_without_memories(vault):
    reader = SigilClient(vault.url, vault.new_app("Reader"), transport=vault)
    model = ScriptedModel([[assistant_message("Hi.")]])
    agent = Agent(name="A", instructions="Be brief.", model=model)
    asyncio.run(Runner.run(agent, "hello", run_config=RunConfig(call_model_input_filter=sigil_context(reader), tracing_disabled=True)))
    assert model.calls[0].system_instructions == "Be brief."


def test_latest_user_text():
    items = [
        {"role": "user", "content": "first"},
        {"role": "assistant", "content": "x"},
        {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "second"}, {"type": "input_image", "image_url": "u"}]},
    ]
    assert latest_user_text(items) == "second"
    assert latest_user_text([]) == ""
    assert json.dumps(latest_user_text(items[:1])) == '"first"'
