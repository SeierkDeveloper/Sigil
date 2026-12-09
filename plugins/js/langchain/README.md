# sigil-memory-langchain

Memory for [LangChain.js](https://js.langchain.com) and LangGraph.js agents, kept in each person's own [Sigil](https://sigilvault.fun) vault.

Your agent gets three tools to save, look up and delete what it learns about the person, a middleware puts what their vault already knows in front of each model call, and a retriever gives their memories as Documents. Everything is encrypted where your code runs before it is sent. You run no database for it, and the person sees every memory and every read, and can cut your app off with one click.

```sh
npm install sigil-memory sigil-memory-langchain langchain @langchain/core zod
```

```js
import { createAgent } from "langchain";
import { SigilClient } from "sigil-memory";
import { SigilRetriever, sigilContext, sigilTools } from "sigil-memory-langchain";

const sigil = new SigilClient({ vault: "https://sigilvault.fun", appKey: process.env.SIGIL_APP_KEY, appName: "Tutor" });

const agent = createAgent({
  model,
  systemPrompt: "Teach Spanish.",
  tools: sigilTools(sigil),
  middleware: [sigilContext(sigil)],
});
await agent.invoke({ messages: [{ role: "user", content: message }] });

const retriever = new SigilRetriever({ client: sigil, k: 5 });
```

The app key comes from `requestAccess({ memory: true })` in [sigil-memory](https://www.npmjs.com/package/sigil-memory). One key is one person's vault, so make one client per person.

## The tools

`sigilTools(sigil)` gives LangChain tools for `createAgent`, a LangGraph `ToolNode` or `bindTools`:

- `sigil_remember({ text, tags })`: saves one fact to your app's own folder in their vault.
- `sigil_recall({ query, limit })`: the memories that match a few key words, each with its id. An empty query gives the newest.
- `sigil_forget({ ids })`: deletes memories your app saved. Nothing else can be deleted.

Each tool returns plain text for the model. When the vault says no (the person turned saving off, or revoked your app), the model reads a fixed sentence, never the vault's own words. Pass `{ forget: false }` to leave out the third tool, and `{ prefix: "memory" }` to name them `memory_remember` and so on.

## The middleware

`sigilContext(sigil, { limit, maxChars })` is a middleware for `createAgent`. Before each model call, it looks up what the vault holds about the person's latest message and adds it to the system message, after your own system prompt.

- The search runs here, over titles, tags and first lines. The message is never sent to the vault.
- Every word must appear in a memory, so a long message rarely matches whole. Then the newest memories stand in.
- The model calls of one turn ask about the same message, so it is looked up once.
- When the vault holds nothing your app may read, or cannot be reached, the call goes on as it was.

## The retriever

`new SigilRetriever({ client, k, folder, newestIfNone })` recalls from your app's own folder and any folder the person let it read. Each memory comes back as a Document: its text as `pageContent`, and its id, title, folder, tags, source and dates as metadata. With `newestIfNone` (on by default), a question nothing matches gives the newest memories instead.

## In a LangGraph graph

The tools work in a `ToolNode` like any other. In a node of your own, put `await sigil.context(question)` in the prompt, or use the retriever.

## What the person sees

Every memory your app saves shows in their vault under Agents, as your app's own folder. They read, edit and delete it like any other memory. Every read and write goes into their read log, sealed every hour.

## Tests

```sh
npm test -w sigil-memory-langchain
```

The tests run a real `createAgent` and a real LangGraph graph, with a chat model that plays a script, against a vault in memory. No model is called, and any attempt to reach the network fails the test.
