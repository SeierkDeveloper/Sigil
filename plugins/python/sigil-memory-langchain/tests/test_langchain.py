"""The LangChain tools and retriever, and the LangGraph store, against a vault in memory. No model is called: the chat model is LangChain's fake."""

from __future__ import annotations

import asyncio
import json
import operator
from typing import Annotated, TypedDict

import pytest
from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
from langchain_core.messages import AIMessage, AnyMessage, HumanMessage, SystemMessage
from langgraph.graph import END, START, StateGraph
from langgraph.store.base import BaseStore, MatchCondition
from sigil_memory import AsyncSigilClient, SigilClient
from sigil_memory.testing import FakeVault, plain_text

from sigil_memory_langchain import SigilRetriever, SigilStore, sigil_tools
from sigil_memory_langchain.store import decode_value, encode_value, namespace_tag

CANARY = "CANARY-langgraph-9d"


@pytest.fixture
def vault():
    return FakeVault()


@pytest.fixture
def sigil(vault):
    return SigilClient(vault.url, vault.new_app("Tutor", memory=True), "Tutor", transport=vault)


def test_tools_remember_recall_forget(vault, sigil):
    remember, recall, forget = sigil_tools(sigil)
    assert [t.name for t in (remember, recall, forget)] == ["sigil_remember", "sigil_recall", "sigil_forget"]
    out = remember.invoke({"text": "Prefers short answers.", "tags": ["style"]})
    memory_id = out.split(" as ")[1].rstrip(".")
    assert vault.open_memory(memory_id)["title"] == "Prefers short answers."
    found = recall.invoke({"query": "short answers"})
    assert found.startswith(f"[{memory_id}] Prefers short answers.")
    assert recall.invoke({"query": "nothing like it"}) == "No memories matched."
    assert forget.invoke({"ids": [memory_id, "someone-elses-1"]}) == "Deleted 1. Not deleted (not this app's, or not found): someone-elses-1."


def test_tools_async_and_refusals(vault):
    reader = AsyncSigilClient(vault.url, vault.new_app("Reader"), transport=vault)
    remember, recall, forget = sigil_tools(reader)
    assert asyncio.run(remember.ainvoke({"text": "x"})) == "This app has no memory of its own in the user's vault, so nothing can be saved or deleted."
    assert asyncio.run(recall.ainvoke({"query": ""})) == "No memories matched."
    assert len(sigil_tools(reader, forget=False)) == 2


def test_retriever(vault, sigil):
    sigil.remember("Learning Spanish, prefers lessons in the morning.", tags=["spanish"])
    sigil.remember("Lives near a lake.")
    docs = SigilRetriever(sigil, k=3).invoke("spanish")
    assert [d.page_content for d in docs] == ["Learning Spanish, prefers lessons in the morning."]
    assert docs[0].metadata["source"] == "Remembered by Tutor"
    # A whole sentence rarely matches every word: then the newest stand in.
    assert len(SigilRetriever(sigil, k=3).invoke("what should we plan for this week?")) == 2
    assert SigilRetriever(sigil, k=3, newest_if_none=False).invoke("what should we plan?") == []
    docs = asyncio.run(SigilRetriever(AsyncSigilClient.wrap(sigil), k=1).ainvoke("lake"))
    assert [d.page_content for d in docs] == ["Lives near a lake."]


def test_values_read_back_as_written():
    assert encode_value({"content": "Likes tea."}) == ("Likes tea.", "field:content")
    assert encode_value({"foodPreference": "tea"})[1] == "json"
    text, how = encode_value({"a": 1, "b": [True, None]})
    assert decode_value(text, [how]) == {"a": 1, "b": [True, None]}
    assert decode_value("not json [removed by Sigil: possible hidden instruction]", ["json"]) == {"content": "not json [removed by Sigil: possible hidden instruction]"}
    assert namespace_tag(("Memories", "User 1")) == "ns:memories/user-1"


def test_store_put_get_search_delete(vault, sigil):
    store = SigilStore(sigil)
    ns = ("memories", "user-1")
    store.put(ns, "food", {"content": f"Vegetarian, likes pasta. {CANARY}"})
    store.put(ns, "style", {"tone": "short", "emoji": False})
    store.put(("other",), "x", {"content": "elsewhere"})
    assert CANARY not in "\n".join(vault.sent)
    assert plain_text("Vegetarian") not in "\n".join(vault.sent)

    item = store.get(ns, "food")
    assert item.value == {"content": f"Vegetarian, likes pasta. {CANARY}"}
    assert item.key == "food" and item.namespace == ns
    assert store.get(ns, "style").value == {"tone": "short", "emoji": False}
    assert store.get(ns, "missing") is None

    # The person reads plain words in their vault.
    folder = sigil.memory().folder_id
    titles = {m["title"]: m for m in vault.memories_in(folder)}
    assert titles["food"]["body"].startswith("Vegetarian")
    assert titles["food"]["tags"] == ["langgraph", "ns:memories/user-1", "field:content"]

    hits = store.search(("memories",), query="pasta")
    assert [(h.key, h.namespace) for h in hits] == [("food", ns)]
    assert hits[0].score > 0
    assert {h.key for h in store.search(("memories",))} == {"food", "style"}
    assert [h.key for h in store.search(("memories",), filter={"tone": "short"})] == ["style"]
    assert [h.key for h in store.search((), limit=1, offset=0)] and len(store.search((), limit=10)) == 3

    store.put(ns, "food", {"content": "Vegan now."})
    assert store.get(ns, "food").value == {"content": "Vegan now."}
    assert len([m for m in vault.memories_in(folder) if m["title"] == "food"]) == 1
    store.delete(ns, "food")
    assert store.get(ns, "food") is None

    assert store.list_namespaces() == [("memories", "user-1"), ("other",)]
    assert store.list_namespaces(prefix=("memories",)) == [("memories", "user-1")]
    assert store.list_namespaces(max_depth=1) == [("memories",), ("other",)]
    assert store.list_namespaces(suffix=("user-1",)) == [("memories", "user-1")]
    assert MatchCondition  # imported for the conditions above


def test_store_ttl_becomes_an_expiry(vault, sigil):
    store = SigilStore(sigil)
    store.put(("m",), "soon", {"content": "Temporary."}, ttl=60)
    m = vault.memories_in(sigil.memory().folder_id)[0]
    assert m["expiresAt"].endswith("Z")


def test_store_needs_a_memory_of_its_own(vault):
    reader = SigilClient(vault.url, vault.new_app("Reader"), transport=vault)
    with pytest.raises(Exception) as e:
        SigilStore(reader).get(("m",), "x")
    assert getattr(e.value, "code", None) == "no_memory"


def test_store_in_a_langgraph_graph(vault, sigil):
    """A graph that remembers what the user said in one thread and uses it in the next, through the store LangGraph hands each node."""

    class State(TypedDict):
        messages: Annotated[list[AnyMessage], operator.add]

    model = GenericFakeChatModel(messages=iter([AIMessage(content="Noted."), AIMessage(content="Here is a vegetarian plan.")]))
    seen_prompts: list[str] = []

    def chat(state: State, *, store: BaseStore) -> dict:
        last = state["messages"][-1].content
        if last.lower().startswith("remember:"):
            store.put(("memories",), "diet", {"content": last.split(":", 1)[1].strip()})
        known = "\n".join(i.value["content"] for i in store.search(("memories",)))
        seen_prompts.append(known)
        reply = model.invoke([SystemMessage(content=f"What you know about the user:\n{known}"), *state["messages"]])
        return {"messages": [reply]}

    graph = StateGraph(State).add_node("chat", chat).add_edge(START, "chat").add_edge("chat", END).compile(store=SigilStore(sigil))
    graph.invoke({"messages": [HumanMessage(content="Remember: I am vegetarian.")]})
    out = graph.invoke({"messages": [HumanMessage(content="Plan my dinners.")]})
    assert seen_prompts == ["I am vegetarian.", "I am vegetarian."]
    assert out["messages"][-1].content == "Here is a vegetarian plan."
    assert json.dumps(vault.log).count('"remember"') == 1


def test_async_store(vault, sigil):
    store = SigilStore(AsyncSigilClient.wrap(sigil))

    async def run():
        await store.aput(("a",), "k", {"content": "Async value."})
        return await store.aget(("a",), "k"), await store.asearch(("a",), query="async")

    item, hits = asyncio.run(run())
    assert item.value == {"content": "Async value."}
    assert [h.key for h in hits] == ["k"]
