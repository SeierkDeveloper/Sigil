# sigil-memory-langchain

Memory for [LangChain](https://python.langchain.com) and [LangGraph](https://langchain-ai.github.io/langgraph/) agents in Python, kept in each person's own [Sigil](https://sigilvault.fun) vault.

Your agent gets three tools to save, look up and delete what it learns about the person, a retriever gives their memories as Documents, and a LangGraph store keeps a graph's long-term memory in their vault. Everything is encrypted where your code runs before it is sent. You run no database for it, and the person sees every memory and every read, and can cut your app off with one click.

```sh
pip install "sigil-memory-langchain[langgraph]"
```

```python
import os
from sigil_memory import SigilClient
from sigil_memory_langchain import SigilRetriever, SigilStore, sigil_tools

sigil = SigilClient("https://sigilvault.fun", os.environ["SIGIL_APP_KEY"], app_name="Tutor")

tools = sigil_tools(sigil)                        # remember, recall, forget
retriever = SigilRetriever(sigil, k=5)            # memories as Documents
graph = builder.compile(store=SigilStore(sigil))  # LangGraph long-term memory
```

The app key comes from the person, through `requestAccess({ memory: true })` of the JavaScript [sigil-memory](https://www.npmjs.com/package/sigil-memory) in your web app, or made in their vault under Agents. One key is one person's vault, so make one client per person. Without LangGraph, `pip install sigil-memory-langchain` gives the tools and the retriever.

## The tools

`sigil_tools(sigil)` gives LangChain tools for `create_agent`, a LangGraph `ToolNode` or `bind_tools`, each with a blocking and an async version:

- `sigil_remember(text, tags)`: saves one fact to your app's own folder in their vault.
- `sigil_recall(query, limit)`: the memories that match a few key words, each with its id. An empty query gives the newest.
- `sigil_forget(ids)`: deletes memories your app saved. Nothing else can be deleted.

Each tool returns plain text for the model. When the vault says no (the person turned saving off, or revoked your app), the model reads a fixed sentence, never the vault's own words. Pass `forget=False` to leave out the third tool, and `prefix="memory"` to name them `memory_remember` and so on.

## The retriever

`SigilRetriever(sigil, k=5, folder=None, newest_if_none=True)` recalls from your app's own folder and any folder the person let it read. Each memory comes back as a Document: its text as `page_content`, and its id, title, folder, tags, source and dates as metadata.

- The search runs here, over titles, tags and first lines. The question is never sent to the vault.
- Every word must appear in a memory, so a long question rarely matches whole. With `newest_if_none`, the newest memories stand in.

## The LangGraph store

`SigilStore(sigil)` is a LangGraph `BaseStore`. Each item is one memory in your app's own folder: the key is its title, and a value with one text field (such as `{"content": "..."}`) is kept as plain words the person can read. Other values are kept as JSON.

- Namespaces are kept as tags, matched without regard to case. A vault belongs to one person, so a user id in the namespace is not needed.
- Search is by words, here, not by meaning. `index` settings are ignored.
- A TTL becomes the memory's expiry date.
- Putting a key again deletes the old memory and writes a new one.

## What the person sees

Every memory your app saves shows in their vault under Agents, as your app's own folder. They read, edit and delete it like any other memory. Every read and write goes into their read log, sealed every hour. Text that looks like hidden instructions to an AI is removed or held back by Sigil's immune system before your model sees it.

## Tests

From this folder:

```sh
pip install -e ../sigil-memory -e ".[langgraph]" pytest
pytest
```

The tests run the tools, the retriever and a real LangGraph graph, with LangChain's fake chat model, against a vault in memory. No model is called, and any attempt to reach the network fails the test.
