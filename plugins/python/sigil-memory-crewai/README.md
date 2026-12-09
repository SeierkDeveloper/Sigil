# sigil-memory-crewai

Memory for [CrewAI](https://www.crewai.com) crews, kept in each person's own [Sigil](https://sigilvault.fun) vault.

`SigilMemory` takes the place of CrewAI's own `Memory`. Before each task, the agents get what the person's vault holds that bears on it, and CrewAI's memory tools read and write the vault. Everything is encrypted where your code runs before it is sent. There are no embeddings and no model calls for it, you run no database for it, and the person sees every memory and every read, and can cut your app off with one click.

```sh
pip install sigil-memory-crewai
```

```python
import os
from crewai import Crew
from sigil_memory import SigilClient
from sigil_memory_crewai import SigilMemory

sigil = SigilClient("https://sigilvault.fun", os.environ["SIGIL_APP_KEY"], app_name="Meal planner")

crew = Crew(agents=[planner], tasks=[plan_week], memory=SigilMemory(sigil))
result = crew.kickoff()
```

The app key comes from the person, through `requestAccess({ memory: true })` of the JavaScript [sigil-memory](https://www.npmjs.com/package/sigil-memory) in your web app, or made in their vault under Agents. It needs a memory of its own. One key is one person's vault, so make one client, and one crew, per person. Python 3.10 or later.

## What the crew gets

- **Before each task**, what the vault holds that bears on it, in the agent's prompt.
- **Search memory and Save to memory**, CrewAI's own tools, now reading and writing the vault.
- **The calls of CrewAI's `Memory`**: `remember`, `remember_many`, `recall`, `update`, `forget`, `reset`, `list_records`, `list_scopes`, `list_categories` and `info`.

Scopes and categories are kept as tags on each memory. An update deletes the old memory and writes a new one.

## What is different from CrewAI's own memory

- No embeddings and no model calls. Recall is by words, here, over titles, tags and first lines. The query is never sent to the vault.
- Every word of a query must appear in a memory, so a whole task description rarely matches. Then the newest memories stand in.
- Nothing is saved on its own after a task, since CrewAI's automatic save asks a model to pull facts out of each result. Pass `SigilMemory(sigil, auto_save=True, llm=llm)` to keep that; the facts it finds then go to the vault.
- Importance and privacy flags are not kept. Everything saved is the person's, and they see all of it.

## What the person sees

Every memory the crew saves shows in their vault under Agents, as your app's own folder. They read, edit and delete it like any other memory. Every read and write goes into their read log, sealed every hour. Text that looks like hidden instructions to an AI is removed or held back by Sigil's immune system before your model sees it.

## Tests

From this folder:

```sh
pip install -e ../sigil-memory -e . pytest
pytest
```

The tests run a real Crew, with a model that answers from a script, against a vault in memory. No model is called, and any attempt to reach the network fails the test.
