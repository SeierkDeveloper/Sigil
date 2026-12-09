# sigil-memory-ai-sdk

Memory for apps built on the [Vercel AI SDK](https://ai-sdk.dev), kept in each person's own [Sigil](https://sigilvault.fun) vault.

Your model gets three tools to save, look up and delete what it learns about the person, and a middleware puts what their vault already knows in front of each call. Everything is encrypted where your code runs before it is sent. You run no database for it, and the person sees every memory and every read, and can cut your app off with one click.

```sh
npm install sigil-memory sigil-memory-ai-sdk ai zod
```

```js
import { generateText, stepCountIs, wrapLanguageModel } from "ai";
import { SigilClient } from "sigil-memory";
import { sigilContext, sigilTools } from "sigil-memory-ai-sdk";

const sigil = new SigilClient({ vault: "https://sigilvault.fun", appKey: process.env.SIGIL_APP_KEY, appName: "Tutor" });

const { text } = await generateText({
  model: wrapLanguageModel({ model, middleware: sigilContext(sigil) }),
  system: "Teach Spanish.",
  tools: sigilTools(sigil),
  prompt: message,
  stopWhen: stepCountIs(5),
});
```

The app key comes from `requestAccess({ memory: true })` in [sigil-memory](https://www.npmjs.com/package/sigil-memory). One key is one person's vault, so make one client per person.

## The tools

`sigilTools(sigil)` gives a tool set for `generateText`, `streamText` or an `Agent`:

- `sigil_remember({ text, tags })`: saves one fact to your app's own folder in their vault.
- `sigil_recall({ query, limit })`: the memories that match a few key words, each with its id. An empty query gives the newest.
- `sigil_forget({ ids })`: deletes memories your app saved. Nothing else can be deleted.

Each tool returns plain text for the model. When the vault says no (the person turned saving off, or revoked your app), the model reads a fixed sentence, never the vault's own words. Pass `{ forget: false }` to leave out the third tool, and `{ prefix: "memory" }` to name them `memory_remember` and so on.

## The middleware

`sigilContext(sigil, { limit, maxChars })` is a language model middleware. Before each call to the model, it looks up what the vault holds about the person's latest message and adds it to the system message, after your own instructions. With no system message, it becomes one.

- The search runs here, over titles, tags and first lines. The message is never sent to the vault.
- Every word must appear in a memory, so a long message rarely matches whole. Then the newest memories stand in.
- The steps of one tool loop ask about the same message, so it is looked up once.
- When the vault holds nothing your app may read, or cannot be reached, the call goes on as it was.

`limit` is how many memories at most (5 by default, 20 at most). `maxChars` caps the block (4,000 by default).

## What the person sees

Every memory your app saves shows in their vault under Agents, as your app's own folder. They read, edit and delete it like any other memory. Every read and write goes into their read log, sealed every hour.

## Tests

```sh
npm test -w sigil-memory-ai-sdk
```

The tests run real `generateText` calls with the AI SDK's mock model against a vault in memory. No model is called, and any attempt to reach the network fails the test.
