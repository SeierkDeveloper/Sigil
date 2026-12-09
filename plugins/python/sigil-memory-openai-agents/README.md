# sigil-memory-openai-agents

Memory for agents built on the [OpenAI Agents SDK](https://openai.github.io/openai-agents-python/) in Python, kept in each person's own [Sigil](https://sigilvault.fun) vault.

Your agent gets three tools to save, look up and delete what it learns about the person, and a context filter puts what their vault already knows in front of each model call. Everything is encrypted where your code runs before it is sent. You run no database for it, and the person sees every memory and every read, and can cut your app off with one click.

```sh
pip install sigil-memory-openai-agents
```

```python
import os
from agents import Agent, RunConfig, Runner
from sigil_memory import SigilClient
from sigil_memory_openai_agents import sigil_context, sigil_tools

sigil = SigilClient("https://sigilvault.fun", os.environ["SIGIL_APP_KEY"], app_name="Tutor")

agent = Agent(name="Tutor", instructions="Teach Spanish.", tools=sigil_tools(sigil))
result = await Runner.run(agent, message, run_config=RunConfig(call_model_input_filter=sigil_context(sigil)))
```

The app key comes from the person, through `requestAccess({ memory: true })` of the JavaScript [sigil-memory](https://www.npmjs.com/package/sigil-memory) in your web app, or made in their vault under Agents. One key is one person's vault, so make one client per person.

## The tools

`sigil_tools(sigil)` gives function tools for an Agent:

- `sigil_remember(text, tags)`: saves one fact to your app's own folder in their vault. `tags` may be left out.
- `sigil_recall(query, limit)`: the memories that match a few key words, each with its id. An empty query gives the newest.
- `sigil_forget(ids)`: deletes memories your app saved. Nothing else can be deleted.

Each tool returns plain text for the model. When the vault says no (the person turned saving off, or revoked your app), the model reads a fixed sentence, never the vault's own words. Pass `forget=False` to leave out the third tool, and `prefix="memory"` to name them `memory_remember` and so on.

## The context filter

`sigil_context(sigil, limit=5, max_chars=4000)` is a `call_model_input_filter` for `RunConfig`. Before each model call, it looks up what the vault holds about the person's latest message and adds it to the instructions, after the agent's own.

- The search runs here, over titles, tags and first lines. The message is never sent to the vault.
- Every word must appear in a memory, so a long message rarely matches whole. Then the newest memories stand in.
- Within a run the same message is looked up once.
- When the vault holds nothing your app may read, or cannot be reached, the call goes on as it was.

The Agents SDK keeps the conversation in a Session. Sigil keeps what lasts beyond it: the facts your agent saves, and the context in front of each call.

## What the person sees

Every memory your app saves shows in their vault under Agents, as your app's own folder. They read, edit and delete it like any other memory. Every read and write goes into their read log, sealed every hour. Text that looks like hidden instructions to an AI is removed or held back by Sigil's immune system before your model sees it.

## Tests

From this folder:

```sh
pip install -e ../sigil-memory -e . pytest
pytest
```

The tests run real Agents SDK runs, with the SDK's scripted model, against a vault in memory. No model is called, and any attempt to reach the network fails the test.
