# sigil-memory-llamaindex

Memory for [LlamaIndex](https://www.llamaindex.ai) agents, kept in each person's own [Sigil](https://sigilvault.fun) vault.

Your agent gets three tools to save, look up and delete what it learns about the person, a memory block puts what their vault already knows in front of each turn, and a retriever gives their memories as nodes. Everything is encrypted where your code runs before it is sent. You run no database for it, and the person sees every memory and every read, and can cut your app off with one click.

```sh
pip install sigil-memory-llamaindex
```

```python
import os
from llama_index.core.agent.workflow import FunctionAgent
from llama_index.core.memory import Memory
from sigil_memory import SigilClient
from sigil_memory_llamaindex import SigilMemoryBlock, SigilRetriever, sigil_tools

sigil = SigilClient("https://sigilvault.fun", os.environ["SIGIL_APP_KEY"], app_name="Tutor")

memory = Memory.from_defaults(session_id="chat-1", memory_blocks=[SigilMemoryBlock(client=sigil)])
agent = FunctionAgent(tools=sigil_tools(sigil), llm=llm, system_prompt="Teach Spanish.")
response = await agent.run(message, memory=memory)

retriever = SigilRetriever(sigil, k=5)
```

The app key comes from the person, through `requestAccess({ memory: true })` of the JavaScript [sigil-memory](https://www.npmjs.com/package/sigil-memory) in your web app, or made in their vault under Agents. One key is one person's vault, so make one client per person.

## The tools

`sigil_tools(sigil)` gives FunctionTools for an agent, each with a blocking and an async version:

- `sigil_remember(text, tags)`: saves one fact to your app's own folder in their vault.
- `sigil_recall(query, limit)`: the memories that match a few key words, each with its id. An empty query gives the newest.
- `sigil_forget(ids)`: deletes memories your app saved. Nothing else can be deleted.

Each tool returns plain text for the model. When the vault says no (the person turned saving off, or revoked your app), the model reads a fixed sentence, never the vault's own words. Pass `forget=False` to leave out the third tool, and `prefix="memory"` to name them `memory_remember` and so on.

## The memory block

`SigilMemoryBlock(client=sigil, limit=5, max_chars=4000)` is a block for LlamaIndex's `Memory`. Before each turn, it looks up what the vault holds about the person's latest message and gives it as one block of text.

- The search runs here, over titles, tags and first lines. The message is never sent to the vault.
- Every word must appear in a memory, so a long message rarely matches whole. Then the newest memories stand in.
- When the vault holds nothing your app may read, or cannot be reached, the block is empty and the turn goes on.
- By default it saves nothing; the agent saves facts with the tools. With `remember_messages=True`, the person's messages that leave the short-term memory are saved to your folder, one memory each.

## The retriever

`SigilRetriever(sigil, k=5, folder=None, newest_if_none=True)` recalls from your app's own folder and any folder the person let it read. Each memory comes back as a node: its text, and its title, folder, tags, source and dates as metadata. With `newest_if_none`, a question nothing matches gives the newest memories instead.

## What the person sees

Every memory your app saves shows in their vault under Agents, as your app's own folder. They read, edit and delete it like any other memory. Every read and write goes into their read log, sealed every hour. Text that looks like hidden instructions to an AI is removed or held back by Sigil's immune system before your model sees it.

## Tests

From this folder:

```sh
pip install -e ../sigil-memory -e . pytest
pytest
```

The tests run the memory block in a real LlamaIndex `Memory`, the retriever and the tools against a vault in memory. No model is called, and any attempt to reach the network fails the test.
