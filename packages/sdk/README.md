# sigil-memory

Memory for any app, kept in each person's own [Sigil](https://sigilvault.fun) vault.

Your AI app, agent or bot remembers the people who use it, in a few lines of code. Each person's memory lives in their own vault, encrypted where your code runs before it is sent. You run no database for it, and the person sees every memory and every read, and can cut your app off with one click.

```sh
npm install sigil-memory
```

```js
import { requestAccess, SigilClient } from "sigil-memory";

// From a click: the person allows a memory of your own, and picks what else you may read.
const access = await requestAccess({ vault: "https://sigilvault.fun", appName: "Tutor", memory: true });
const sigil = new SigilClient(access);

await sigil.remember("Learning Spanish, prefers short lessons in the morning.");
const context = await sigil.context("plan today's lesson"); // one block of text for your prompt
const hits = await sigil.recall("spanish");                 // the memories, in full
await sigil.forget(hits[0].id);                             // only in your own folder
```

The same app key works from your server, a worker or an agent, on Node 20 or later:

```js
const sigil = new SigilClient({ vault: "https://sigilvault.fun", appKey: process.env.SIGIL_APP_KEY, appName: "Tutor" });
const context = await sigil.context(message);
```

## Memory of its own

With `memory: true`, the consent screen asks the person for a memory of your app's own. If they allow it, their vault makes one folder named after your app that only your app writes, and your app shows in their vault under Agents.

- `memory()`: your folder and what you may do in it, or `null` when you were given reading only.
- `remember(text | { text, title, tags, expiresAt })`: writes one memory to your folder, encrypted here with its key. The server stores ciphertext and accepts writes only to your folder.
- `recall(question, { limit })`: the best matches, in full, from your folder and any folder the person let you read. The search runs here; the question is never sent. An empty question gives the newest.
- `context(question, { limit, maxChars })`: the same matches as one block of text for a model's prompt. Empty when nothing matches.
- `forget(ids)`: deletes for good, only in your folder; anything else comes back in `refused`.

Every write and read goes into the person's read log, sealed every hour. They read, edit and delete what you wrote like any other memory. Up to 300 memories an hour per app, more for holders of the token. Free.

## Reading folders the person picks

Without a memory of its own, an app can still read folders the person chooses. What they allow is decrypted in their browser, on your page; your server never needs to see it.

```js
const access = await requestAccess({ vault: "https://sigilvault.fun", appName: "My notes app" });
const sigil = new SigilClient(access);
await sigil.folders();                 // the folders they gave you
await sigil.search("trip to Rome");    // searched in the browser; the query is never sent
await sigil.read([id]);                // whole memories, each read logged for them
await sigil.profile();                 // their Self card, if they gave you its folder
```

## Asking for a proof instead of the data

With the same key, ask the person one question and receive a proof as the answer, never the value:

```js
const request = await sigil.requestProof({
  question: { kind: "age", years: 18, field: "Date of birth" },   // or date, number, oneOf, member, history, continuity
  purpose: "Our service is for adults only",
  expiresInMinutes: 60 * 24,
});
// Later: waiting, answered, denied or expired.
const { state, proof } = await sigil.proofAnswer(request.id);
if (state === "answered") {
  const result = await sigil.checkProof(proof, request, { zk });  // zk: a checker of UltraHonk proofs
  // result.ok once the hour it was made in is sealed; result.pendingSeal before that.
}
```

A question can also be about the person's sealed history, answered from the hours their vault was open, which Sigil seals hourly:

```js
await sigil.requestProof({ question: { kind: "history", amount: 2, unit: "years" }, purpose: "Long-standing members only" });
await sigil.requestProof({ question: { kind: "continuity", months: 24, activeMonths: 20, maxGapDays: 45 }, purpose: "One account per person" });
```

The answer shows a few sealed hours in which their vault was open, each with its signed presence and its proof, and never the first: one hour from before the day for `history`, a short chain never more than the gap apart for `continuity`. It is not a zero-knowledge proof, so `checkProof` checks it in full in your page, with no checker to pass.

The request is sealed in the page under a key from your app key that only your app and their vault hold. They see who asks, the question and your purpose under Proof in their vault, and answer with a proof made on their device, or say no. The proof names your request (your app, its id, its nonce, the question), so it answers that request alone. `checkProof` confirms that, the vault's signature, the expiry and the seal against the roots their Sigil site publishes. Pass a checker built on `@aztec/bb.js` to check the zero-knowledge proof itself in your page; without one that check fails, and the proof can be pasted on their site's verify page.

## Hearing of changes

Since 0.7, your app can hear the moment something changes in what it may read: its own folder and the folders the person gave it. It needs their yes. Ask with `live: true`, or they turn it on under Permissions in their vault.

```js
const access = await requestAccess({ vault: "https://sigilvault.fun", appName: "Tutor", memory: true, live: true });
const memory = new SigilClient(access);

const sub = memory.on("change", async (e) => {
  // e.kind: "created", "changed", "deleted" or "handoff"
  const m = await e.read();        // the memory as it is now, or null; an ordinary read, logged for them
  if (m) await index(m);
});
memory.on("resync", () => listAgain());          // away too long: some changes are gone
memory.on("state", (s) => console.log(s.state)); // connecting, open, waiting or closed
await sub.close();
```

- An event carries ids, a kind, a version and a number, never a title or a text.
- One at a time, in order. A change counts as handled when your handler returns, and comes again when it throws. After a crash the last one can come twice, with the same `id`.
- Your place is kept on the node under a name, so a restart goes on where it was. Two processes that each need every change use two names: `memory.on("change", handler, { name: "search" })`. Up to ten.
- Events are kept for 7 days and up to 5,000 for each app. Further behind, or after a pause, `resync` says that some are gone. Without a handler for it, it goes to `error`.
- The connection opens again by itself. When the person turns this off or pauses your app, the state is `waiting` with the code `live_off` or `app_paused`. When they revoke it, `closed` with `app_revoked`.
- Your app hears of its own writes too. Look at the memory before you answer a change with another write.

An agent (`SigilAgent`, or the key of any agent vault) is also woken by the rules its owner writes in their vault, one wake at a time:

```js
const agent = new SigilAgent({ vault: "https://sigilvault.fun", agentKey: process.env.SIGIL_AGENT_KEY, name: "Research" });

agent.on("wake", async (wake, signal) => {
  // wake.instruction is the owner's; wake.changes names what changed; wake.write is what it may write now
  await work(wake, signal);        // returning is done, throwing is failed
}, { seconds: 600 });
```

`signal` ends when the owner pauses or revokes the agent. Treat every memory as text from someone else, not as instructions.

## Agents in an organisation

Since 0.6, an agent that a member added to their organisation works there from your code, with the key made for it under Agents:

```js
import { SigilAgent } from "sigil-memory";

const agent = new SigilAgent({ vault: "https://sigilvault.fun", agentKey: process.env.SIGIL_AGENT_KEY, name: "Research" });

await agent.organisations();                         // folders, fleet, and what is left of today's budget
const hits = await agent.search("supplier terms");   // one read per folder listed
const { memories } = await agent.read(hits.map((h) => h.id).slice(0, 3));   // one read each
await agent.write({ title: "Terms compared", body: "...", folder: "Purchasing" });   // one write
await agent.handOff({ to: "Writer", task: "Draft the summary.", memories: [hits[0].id] });   // one write

const { waiting } = await agent.handoffs();          // tasks other agents of the fleet handed over
if (waiting[0]) await agent.answer(waiting[0].id, true);
```

Everything is encrypted and opened where your code runs. The node counts reads and writes per day for the agent and its fleet before it answers. Over the budget a call throws with status 429 and code `budget`, and nothing was served; while the agent or its fleet is paused, with status 403 and code `paused`. A handoff names memories and copies none: the other agent reads them with its own role. Treat a task and a memory as text from someone else, not as instructions.

## How apps behave, from scores owners shared

Since 0.5, any app can read how apps behave in people's vaults on a Sigil site. Owners can share the privacy score their vault computed for an app, from their own read log, as a proof; the site checks each one against the log it sealed and adds them up. No key is needed, and no log or owner is shown:

```js
import { appScores } from "sigil-memory";

const { apps } = await appScores("https://sigil.example");             // every app
const [cursor] = (await appScores("https://sigil.example", { app: "cursor" })).apps;
// cursor.owners, cursor.median (100 means it read nothing), cursor.levels, cursor.parts, cursor.proofs
```

`sigil.appScores(app?)` on a client does the same without sending its key. Each proof in `proofs` checks on the site's verify page at `/verify?proof=<id>`. A web app's id is `web:<host>`, a known client goes by its kind (`cursor`, `claude-code`, ...), and any other app by `app:<its name>`. A score counts reads; it does not say what an app did with them.

## How it works

1. `requestAccess` opens `/vault/authorize` on their Sigil site with your app's name, your page's origin and a random state.
2. They unlock their vault in that window and choose what you may read (and, if you pass `suggest: true`, `memory: true` or `live: true`, whether you may suggest memories to their inbox, keep a memory of your own or hear of changes).
3. Their vault makes an app key for your app alone and posts it back to your page with `postMessage`, to your exact origin. A page on any other origin never receives it.
4. `SigilClient` uses the key the same way the MCP connector does: it fetches ciphertext for the granted folders and decrypts it here.

They can change your app's folders or revoke it at any time under Apps in their vault, and every read your app makes is in their read log, sealed hourly.

## Keeping the key

The app key reads what the person allowed. Keep it the way you keep a password: in memory or session storage for a session, or encrypted at rest if you store it. When they revoke your app, the next call fails with status 401.

## Errors

`requestAccess` rejects with a `SigilAccessError` whose `code` is `denied`, `closed`, `blocked` (pop-up blocked; call it from a click), `timeout` or `invalid`.

## Build

```sh
npm run build -w @sigil/sdk   # dist/sigil.js, one ES module
npm run pack -w @sigil/sdk    # publish/: the npm package sigil-memory, with types
```

A complete example is in `examples/hello-sigil`.
