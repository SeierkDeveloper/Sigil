# @sigil/sdk: Sign in with Sigil

Let people give your web app read access to chosen folders of their Sigil vault. What they allow is decrypted in their browser, on your page; your server never needs to see it. Or ask them a question and receive a proof as the answer, never the data.

```js
import { requestAccess, SigilClient } from "@sigil/sdk";

// From a click: opens a window from their vault, where they choose folders and allow.
const access = await requestAccess({ vault: "https://their-sigil.example", appName: "My notes app" });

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

## How it works

1. `requestAccess` opens `/vault/authorize` on their Sigil site with your app's name, your page's origin and a random state.
2. They unlock their vault in that window and choose what you may read (and, if you pass `suggest: true`, whether you may suggest memories to their inbox).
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
```

A complete example is in `examples/hello-sigil`.
