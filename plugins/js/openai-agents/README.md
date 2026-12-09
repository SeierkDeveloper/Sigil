# sigil-memory-openai-agents

Memory for agents built on the [OpenAI Agents SDK](https://openai.github.io/openai-agents-js/), kept in each person's own [Sigil](https://sigilvault.fun) vault.

Your agent gets three tools to save, look up and delete what it learns about the person, and a context filter puts what their vault already knows in front of each model call. Everything is encrypted where your code runs before it is sent. You run no database for it, and the person sees every memory and every read, and can cut your app off with one click.

```sh
npm install sigil-memory sigil-memory-openai-agents @openai/agents zod
```

```js
import { Agent, run } from "@openai/agents";
import { SigilClient } from "sigil-memory";
import { sigilContext, sigilTools } from "sigil-memory-openai-agents";

const sigil = new SigilClient({ vault: "https://sigilvault.fun", appKey: process.env.SIGIL_APP_KEY, appName: "Tutor" });

const agent = new Agent({ name: "Tutor", instructions: "Teach Spanish.", tools: sigilTools(sigil) });
const result = await run(agent, message, { callModelInputFilter: sigilContext(sigil) });
```

The app key comes from `requestAccess({ memory: true })` in [sigil-memory](https://www.npmjs.com/package/sigil-memory). One key is one person's vault, so make one client per person.

## The tools

`sigilTools(sigil)` gives function tools for an Agent, with strict schemas:

- `sigil_remember({ text, tags })`: saves one fact to your app's own folder in their vault. `tags` may be null.
- `sigil_recall({ query, limit })`: the memories that match a few key words, each with its id. An empty query gives the newest.
- `sigil_forget({ ids })`: deletes memories your app saved. Nothing else can be deleted.

Each tool returns plain text for the model. When the vault says no (the person turned saving off, or revoked your app), the model reads a fixed sentence, never the vault's own words. Pass `{ forget: false }` to leave out the third tool, and `{ prefix: "memory" }` to name them `memory_remember` and so on.

## The context filter

`sigilContext(sigil, { limit, maxChars })` is a `callModelInputFilter` for `run()` or a `Runner`. Before each model call, it looks up what the vault holds about the person's latest message and adds it to the instructions, after the agent's own.

- The search runs here, over titles, tags and first lines. The message is never sent to the vault.
- Every word must appear in a memory, so a long message rarely matches whole. Then the newest memories stand in.
- Within a run the same message is looked up once.
- When the vault holds nothing your app may read, or cannot be reached, the call goes on as it was.

The Agents SDK keeps the conversation in a Session. Sigil keeps what lasts beyond it: the facts your agent saves, and the context in front of each call.

## What the person sees

Every memory your app saves shows in their vault under Agents, as your app's own folder. They read, edit and delete it like any other memory. Every read and write goes into their read log, sealed every hour.

## Tests

```sh
npm test -w sigil-memory-openai-agents
```

The tests run real Agents SDK runs, with the SDK's scripted model, against a vault in memory. No model is called, and any attempt to reach the network fails the test.
