# sigil-memory

Memory for any Python app, kept in each person's own [Sigil](https://sigilvault.fun) vault.

Your AI app, agent or bot remembers the people who use it, in a few lines of code. Each person's memory lives in their own vault, encrypted where your code runs before it is sent. You run no database for it, and the person sees every memory and every read, and can cut your app off with one click.

This is the Python port of the JavaScript [sigil-memory](https://www.npmjs.com/package/sigil-memory). It speaks to the same vault with the same app key, and test vectors made by the JavaScript core check both sides.

```sh
pip install sigil-memory
```

```python
import os
from sigil_memory import SigilClient

sigil = SigilClient("https://sigilvault.fun", os.environ["SIGIL_APP_KEY"], app_name="Tutor")

sigil.remember("Learning Spanish, prefers short lessons in the morning.")
context = sigil.context("plan today's lesson")  # one block of text for your prompt
hits = sigil.recall("spanish")                  # the memories, in full
sigil.forget(hits[0].id)                        # only in your own folder
```

The app key comes from the person. In a web app, `requestAccess({ memory: true })` of the JavaScript sigil-memory opens the consent window and hands your page the key. They can also make a key in their vault under Agents and give it to your app. There is no consent window in Python. One key is one person's vault, so make one client per person.

## Memory of its own

With a memory of its own, the person's vault has one folder named after your app that only your app writes, and your app shows in their vault under Agents.

- `memory()`: your folder and what you may do in it, or `None` when you were given reading only.
- `remember(text, title=, tags=, expires_at=)`: writes one memory to your folder, encrypted here with its key. The server stores ciphertext and accepts writes only to your folder.
- `recall(query, limit=, folder=)`: the best matches, in full, from your folder and any folder the person let you read. The search runs here; the query is never sent. An empty query gives the newest.
- `context(query, limit=, max_chars=)`: the same matches as one block of text for a model's prompt. Empty when nothing matches.
- `forget(ids)`: deletes for good, only in your folder. Anything else comes back in `refused`.

Every write and read goes into the person's read log, sealed every hour. They read, edit and delete what you wrote like any other memory. Up to 300 memories an hour per app, more for holders of the token. Free.

## Reading folders the person picks

An app key can also read folders the person chose. What they allow is decrypted here; the server only hands over ciphertext.

```python
sigil.folders()                  # the folders they gave you
sigil.search("trip to Rome")     # searched here; the query is never sent
sigil.read([memory_id])          # whole memories, each read logged for them
sigil.profile()                  # their Self card, if they gave you its folder
sigil.suggest("Trip", "Rome in May.")  # a memory for their inbox, if they let you suggest
```

A memory from outside the vault with hidden instructions in it is held back by Sigil's immune system and never reaches your model. A folder the person protected is asked for first, and the read waits for their yes.

## asyncio

`AsyncSigilClient` takes the same arguments and has the same calls, each one awaitable. The network and the cryptography run in a worker thread, so the event loop never waits.

```python
from sigil_memory import AsyncSigilClient

sigil = AsyncSigilClient("https://sigilvault.fun", os.environ["SIGIL_APP_KEY"], app_name="Tutor")
context = await sigil.context(message)
```

## Frameworks

Plugins built on this package give a framework's agents the same memory:

- [sigil-memory-langchain](https://pypi.org/project/sigil-memory-langchain/) for LangChain and LangGraph
- [sigil-memory-llamaindex](https://pypi.org/project/sigil-memory-llamaindex/) for LlamaIndex
- [sigil-memory-crewai](https://pypi.org/project/sigil-memory-crewai/) for CrewAI
- [sigil-memory-openai-agents](https://pypi.org/project/sigil-memory-openai-agents/) for the OpenAI Agents SDK

## Keeping the key

The app key reads what the person allowed. Keep it the way you keep a password: in an environment variable or a secret store, never in your code. Nothing is cached between calls, so when they revoke your app the very next call fails.

## Errors

Every failed call raises `SigilError`. Its `code` is short and stable: `no_memory`, `remember_off`, `recall_off`, `forget_off`, `unauthorized`, `remember_limit`, `network`, `invalid` and a few more. When `from_server` is true, the message is the server's own words, so do not hand it to a model as it is.

## Tests

`sigil_memory.testing.FakeVault` is a vault in memory for your own tests. It answers the way a Sigil site does and encrypts for real, with no network and no server.

```python
from sigil_memory import SigilClient
from sigil_memory.testing import FakeVault

vault = FakeVault()
key = vault.new_app("Tutor", memory=True)
sigil = SigilClient(vault.url, key, "Tutor", transport=vault)
```

This package's own tests, from this folder:

```sh
pip install -e . pytest
pytest
```

They run against the fake vault and the JavaScript core's test vectors. Any attempt to reach the network fails the test.
