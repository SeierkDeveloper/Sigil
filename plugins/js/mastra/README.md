# sigil-memory-mastra

Memory for [Mastra](https://mastra.ai) agents, kept in each person's own [Sigil](https://sigilvault.fun) vault.

Your agent gets three tools to save, look up and delete what it learns about the person, and an input processor puts what their vault already knows in front of the model. Everything is encrypted where your code runs before it is sent. You run no database for it, and the person sees every memory and every read, and can cut your app off with one click.

```sh
npm install sigil-memory sigil-memory-mastra @mastra/core zod
```

```js
import { Agent } from "@mastra/core/agent";
import { SigilClient } from "sigil-memory";
import { sigilContext, sigilTools } from "sigil-memory-mastra";

const sigil = new SigilClient({ vault: "https://sigilvault.fun", appKey: process.env.SIGIL_APP_KEY, appName: "Tutor" });

const agent = new Agent({
  id: "tutor",
  name: "Tutor",
  instructions: "Teach Spanish.",
  model,
  tools: sigilTools(sigil),
  inputProcessors: [sigilContext(sigil)],
});
const { text } = await agent.generate(message);
```

The app key comes from `requestAccess({ memory: true })` in [sigil-memory](https://www.npmjs.com/package/sigil-memory). One key is one person's vault, so make one client, and one agent, per person.

## The tools

`sigilTools(sigil)` gives Mastra tools keyed by name, for an Agent's `tools`:

- `sigil_remember({ text, tags })`: saves one fact to your app's own folder in their vault.
- `sigil_recall({ query, limit })`: the memories that match a few key words, each with its id. An empty query gives the newest.
- `sigil_forget({ ids })`: deletes memories your app saved. Nothing else can be deleted.

Each tool returns plain text for the model. When the vault says no (the person turned saving off, or revoked your app), the model reads a fixed sentence, never the vault's own words. Pass `{ forget: false }` to leave out the third tool, and `{ prefix: "memory" }` to name them `memory_remember` and so on.

## The input processor

`sigilContext(sigil, { limit, maxChars })` is an input processor (a `SigilContextProcessor`). Once per request, before the model is called, it looks up what the vault holds about the person's latest message and adds it as a system message, after the agent's instructions. It is not saved to the conversation's history.

- The search runs here, over titles, tags and first lines. The message is never sent to the vault.
- Every word must appear in a memory, so a long message rarely matches whole. Then the newest memories stand in.
- When the vault holds nothing your app may read, or cannot be reached, the request goes on as it was.

Mastra's own Memory keeps the thread. Sigil keeps what lasts beyond it, in the person's hands.

## What the person sees

Every memory your app saves shows in their vault under Agents, as your app's own folder. They read, edit and delete it like any other memory. Every read and write goes into their read log, sealed every hour.

## Tests

```sh
npm test -w sigil-memory-mastra
```

The tests run a real Mastra Agent, with the AI SDK's mock model playing a script, against a vault in memory. No model is called, and any attempt to reach the network fails the test.
