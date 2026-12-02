# 8. Proofs of a fact

A vault can prove one claim without showing anything else. There are four versions, and a checker must accept each:

- **Version 1, selective disclosure**: a statement signed by the vault's Ed25519 signing key (part 5), with its evidence, and the statement's hash sealed in the hour it was made. It is not a zero-knowledge proof: where a claim is the owner's own statement, it says so.
- **Version 2, zero-knowledge proofs** (since 1.7): the same signed and sealed statement, holding a commitment to one hidden value, and a zero-knowledge proof that the committed value meets the claim. The comparison is computed in the proof and checked by the checker; the value never leaves the owner's device.
- **Version 3, sealed history without the first hour** (since 1.10): how far back a vault's sealed history goes, and that it was kept through a span of months with no long gap, each shown by the fewest sealed presence hours the claim needs and never by the first sealed hour. It is not a zero-knowledge proof: the hours it rests on are listed in it.
- **Version 4, a shared privacy score** (since 1.11): an app's privacy score (part 4), computed by the vault from its own read log and shared so other owners learn how the app behaves. It shows the score and its five parts and keeps the log hidden. It is not a zero-knowledge proof: the site that sealed the log checks the score against it.

Since 1.9 an app can ask the owner a question and receive a version 2 proof as the answer, bound to that one request (proof requests, below); since 1.10 a question about sealed history, answered with a version 3 proof.

## Fields of a memory

The fields of a memory are its title (`Title`), every body line of the form `Name: value` (a name of up to 40 characters starting with a letter, a value of up to 500, the first line of each name only), and the day it was written (`Written`). Each field is committed with its own 32 random bytes of salt:

```
leaf       = SHA-256(0x00 || "sigil-field-v1" \n name \n value \n salt hex)
commitment = Merkle root of the leaves in field order (part 5)
```

Without the salts the commitment says nothing about the fields. The `fieldCommitment` vector shows three fields, their salts, leaves, root and the proof of the third.

## Claims

| Kind | What it holds | Who stands behind it |
| --- | --- | --- |
| `field` | One field revealed with its salt, its index and its proof to the `commitment` | The owner's vault: the value is what the owner's memory says |
| `before` | A date field's name, a day, optionally a number of years, and the `commitment`. The date itself stays hidden | The owner's vault alone. The device refuses to sign a claim the field does not support; nobody else computes the comparison |
| `history` | The first and a latest sealed presence hour (part 6), each with its entry, proof and root, and a number of months | The site's seals: a checker confirms both presence signatures, both proofs and the roots, and that the hours lie at least that many 30-day months apart |
| `member` | A space id, the owner's own label for it, and the sealed `space` entry with memoryId `joined-<space id>` (part 4) with its proof | The site's seals for the time of joining; the label is the owner's |

## The statement and its seal

```json
{ "format": "sigil-disclosure", "version": 1,
  "statement": { "origin": "...", "periodSeconds": 3600, "signingKey": "...", "issuedAt": "...", "claim": { "kind": "...", ... } },
  "signature": "<base64url>",
  "anchor": { "id", "appId": "vault", "kind": "disclose", "memoryId": "<statement hash>", "count": 1, "at", "salt", "hour", "index", "proof", "root" } }
```

The signature is Ed25519 over `sigil-disclosure-v1`, a newline and the statement as canonical JSON. The statement hash is hex32 of SHA-256 over the same bytes. When the owner makes a proof, the device sends only that hash; the site writes it into the log as a `disclose` entry. Once its hour is sealed, the proof is completed with that entry and its proof. The `disclosure` vector shows a canonical statement, its hash and signature.

A checker must confirm, on its own:

1. the statement is signed by the key it names;
2. the claim's evidence holds, as in the table above;
3. the anchor is a `disclose` entry by `vault` with count 1, whose memoryId is the statement's hash, made no earlier than the statement, in the hour it names, and its proof leads to the listed root;
4. every root (of the anchor and of the evidence) is one the site publishes, and the one on chain when the seals are anchored.

## Version 2: zero-knowledge proofs

### The proof system

Proofs are UltraHonk proofs over BN254 (Barretenberg), made for the EVM target: a keccak transcript with zero knowledge on, so the same bytes check in a browser and in the Solidity verifiers. They need no setup of their own: the commitment key is the first 8,192 points of the universal setup of the Aztec Ignition ceremony, kept with the reference code (`packages/core/zk`), whose consecutive points the tests check are powers of one secret. A checker only needs the setup's G2 point and the generator. The circuits are written in Noir 1.0.0 (`circuits/`); their compiled bytecode and verification keys are generated from the sources (`npm run circuits -w @sigil/core`) and checked against them on every test run. A checker must use the verification key of the circuit the proof names, never one carried with a proof.

| Circuit | Hidden inputs | Public inputs, in order | What it proves |
| --- | --- | --- | --- |
| `sigil-range-v1` | `value` (u64), `salt` | `bind`, `commitment`, `kind`, `lo`, `hi` | `commitment = Poseidon2(kind, value, salt)`, `kind` is 1 (a day) or 2 (a number), and `lo <= value <= hi` |
| `sigil-one-of-v1` | `value`, `salt` | `bind`, `commitment`, `set[0..31]` | `commitment = Poseidon2(3, value, salt)` and `value` is one of `set` |
| `sigil-member-v1` | `key` | `bind`, `space`, `tag` | `tag = Poseidon2(4, space, key)` |

Poseidon2 is Barretenberg's hash over BN254: a sponge of rate 3 whose capacity holds the input length times 2^64, so for three inputs `Poseidon2(a, b, c)` is the first element of the Poseidon2 permutation of `[a, b, c, 3 * 2^64]`.

### Encodings

Every value is an element of BN254's scalar field (`r`), written as hex32.

| Value | Encoding |
| --- | --- |
| A day | 2^63 plus the number of days since 1970-01-01 (negative before it) |
| A number | 2^63 plus the number times 10^6; at most six decimals |
| A text | SHA-256 of `sigil-zk-text-v1`, a newline and the text after Unicode NFC, trimming, collapsing spaces and lower case, mod `r` |
| A space | SHA-256 of `sigil-zk-space-v1`, a newline and the space id, mod `r` |
| `bind` | The statement's hash (below) mod `r` |
| `salt` | 31 random bytes, new for every proof |

A field's value is read as a day when it starts with `YYYY-MM-DD`, or as a date in words; as a number when it is digits with optional thousands separators and decimals, optionally with a currency sign before it or a unit of up to 12 letters after it. The unit is shown with the claim and is not committed. The `zkEncoding` vector shows days, numbers, texts and a space encoded; the `zkCommitment` vector shows a commitment and a space tag.

### Claims

| Kind | What it holds | Circuit, `lo` and `hi` or the set |
| --- | --- | --- |
| `range`, `type` `date` | `field`, `commitment`, `min` and `max` (days, either may be null, both inclusive). An age has `years` and `on` (a day), with `min` null and `max` the day `years` before `on` (28 February for 29 February in a year without one) | `sigil-range-v1`, `kind` 1, `lo` the encoded `min` or 0, `hi` the encoded `max` or 2^64 - 1 |
| `range`, `type` `number` | `field`, `commitment`, `min` and `max` (plain decimals, either may be null, both inclusive), `unit` or null | `sigil-range-v1`, `kind` 2, as above |
| `oneOf` | `field`, `commitment`, `options`: 1 to 32 texts, none twice after normalising | `sigil-one-of-v1`, the encoded options, the last repeated to 32 |
| `spaceMember` | `space` (its id), `label` (the owner's own name for it), `epoch` (of the space key), `tag` | `sigil-member-v1`, `space` the encoded id |

The vault commits to a field's value with a fresh salt for each proof and refuses to prove a claim the value does not meet; the circuit cannot give a proof for one. For a membership, `key` is HKDF-SHA256 of the space key of that epoch with the info `sigil:space:proof:v1:<space id>:<epoch>`, 31 bytes, read as a number. The site keeps one tag per epoch of a space (`GET /api/spaces/<id>/proof-tag/<epoch>`: the tag, whether the epoch is the current one, and when the next key replaced it): a member sets it when it is missing, and an admin may set it again. Removing a member gives the space a new key (part 2), so a former member can no longer prove membership.

### The document

```json
{ "format": "sigil-disclosure", "version": 2,
  "statement": { "origin": "...", "periodSeconds": 3600, "signingKey": "...", "issuedAt": "...", "claim": { "kind": "range", ... } },
  "signature": "<base64url>",
  "proof": { "system": "ultrahonk-keccak-zk", "circuit": "sigil-range-v1", "bytes": "<base64url>" },
  "anchor": { "id", "appId": "vault", "kind": "disclose", "memoryId": "<statement hash>", ... } }
```

The signature is Ed25519 over `sigil-disclosure-v2`, a newline and the statement as canonical JSON; the statement hash is hex32 of SHA-256 over the same bytes, and it is sealed as a `disclose` entry exactly as in version 1. Because the proof's first public input is that hash mod `r`, the proof holds for this one statement: moved into a statement with another commitment, another bound or another vault's key, it no longer checks. The `zkStatement` vector shows each claim's canonical statement, hash, `bind`, public inputs and signature; the `zkDisclosure` vectors are whole documents with proofs, which carry fresh randomness: a checker must find each signature and proof valid.

A checker must confirm, on its own:

1. the statement is signed by the key it names;
2. the claim is well formed, and the proof names the circuit of its kind;
3. the proof holds against that circuit's verification key, with the public inputs computed from the statement as above;
4. for a `spaceMember` claim, the tag is the one the site records for that space and epoch, and that epoch's key was the space's key when the anchor was sealed;
5. the anchor and its root, as in steps 3 and 4 of version 1.

Solidity verifiers for the three circuits are in `contracts/src/zk` (generated by Barretenberg from the verification keys, checked against them on every test run); `verify(proof, publicInputs)` takes the proof's bytes and the public inputs above. They are not deployed.

### What stays hidden

| Claim | Shown | Hidden |
| --- | --- | --- |
| A day | The field's name and the bounds | The day, the memory and every other line of it |
| A number | The field's name, the bounds and the unit | The number, the memory and every other line of it |
| One of a list | The field's name and the list | Which entry it is, the memory and every other line of it |
| A team space | The space's id and the owner's label for it | Which member is proving, when it joined, the space's key, name and memories |

## Version 3: sealed history without the first hour (since 1.10)

While the vault is open it signs one presence statement per seal period, and each is sealed in that period's root (parts 5 and 6). Version 1's `history` claim showed the first sealed period and a latest one. Version 3 proves two claims without the first period:

| Kind | What it holds | What a checker confirms |
| --- | --- | --- |
| `history` | `amount` and `unit` (`days` 1 to 3650, `months` 1 to 600 or `years` 1 to 50), `since`, and one `witness` | The witness's period ended no later than `since` |
| `continuity` | `months` (1 to 600), `activeMonths` (1 to `months` + 1), `maxGapDays` (1 to 365), `since`, and `witnesses`, in order of their periods, each once | The first witness's period ended no later than `since`; between the end of one witness's period and the start of the next there are no more than `maxGapDays` days; the last witness's period ended no more than `maxGapDays` days before `issuedAt`; the witnesses fall in at least `activeMonths` calendar months (UTC) |

A witness is a sealed presence period exactly as a certificate lists it (part 6): the period, the entry (`id`, `at`, `salt`, `sig`), its index in the seal, the proof and the root. `since` is counted back from `issuedAt` (UTC): `amount` days of 24 hours, or that many calendar months (a year is twelve), keeping the time of day and the day of the month, or the month's last day where the month is shorter. For `continuity`, `since` is `months` calendar months back. The claim holds at most 160 witnesses; a `continuity` claim is refused when 2 * ceil((31 * `months` + `maxGapDays`) / `maxGapDays`) + 2 is more than 160.

The vault picks the witnesses from its own sealed presence: for `history` the latest period sealed, and put on chain where the site anchors its seals, no later than `since`; for `continuity` that period, then each time the latest period within `maxGapDays` of the one before, until one is within `maxGapDays` of `issuedAt`, then the latest period of each calendar month still missing until there are `activeMonths`. So the first sealed period is shown only when the history starts just before `since`, and nothing says how much further back it goes. `GET /api/proof/presence` gives the vault every sealed presence period with its proof and, since 1.10, `anchored`: when the site put each period's seal on chain.

```json
{ "format": "sigil-disclosure", "version": 3,
  "statement": { "origin": "...", "periodSeconds": 3600, "signingKey": "...", "issuedAt": "...",
                 "claim": { "kind": "history", "amount": 2, "unit": "years", "since": "...", "witness": { "hour", "entry", "index", "proof", "root" } } },
  "signature": "<base64url>",
  "anchor": { "id", "appId": "vault", "kind": "disclose", "memoryId": "<statement hash>", ... } }
```

The signature is Ed25519 over `sigil-disclosure-v3`, a newline and the statement as canonical JSON; the statement hash is hex32 of SHA-256 over the same bytes, sealed as a `disclose` entry as in version 1. The `historyStatement` vector shows presence every 20 days for three years, the first sealed period, and a `history` and a `continuity` statement made from it at a fixed time, with their messages, hashes, signatures, `since` and the periods each one shows.

A checker must confirm, on its own:

1. the statement is signed by the key it names;
2. the claim is well formed and `since` is the one its length gives from `issuedAt`;
3. every witness's presence statement is signed by that key, for that period and origin, its time falls in that period, its entry hashes to its leaf (part 4, kind `presence`, appId `vault`, count 1) and the proof leads to its root;
4. the witnesses hold the claim, as in the table above;
5. the anchor, as in step 3 of version 1, and sealed no more than one hour after `issuedAt`, so that the statement cannot be dated earlier than it was made;
6. every root (of the witnesses and of the anchor) is one the site publishes, and the one on chain when the seals are anchored;
7. when the seals are anchored, the first witness's seal was put on chain (`sealedAt` of SigilSeal's `sealOf`) no later than `since`.

| Claim | Shown | Hidden |
| --- | --- | --- |
| `history` | One sealed period no later than `since`, in which the vault was open: the latest such period | The first sealed period, how far back the history goes, every other period and how many there are, everything in the vault |
| `continuity` | The witnesses: a short chain of sealed periods, no more than the gap apart, each showing that the vault was open in it | The first sealed period (unless the history starts just before `since`), how far back the history goes, every other period and how many there are, everything in the vault |

## Version 4: a shared privacy score (since 1.11)

An owner may share the privacy score their vault computed for an app (part 4), so that the scores of many owners add up to a public picture of how each app behaves, and nobody shares a log.

### The app's public id

The same app must have the same id in every vault. The vault makes it from what it knows of the app:

| App | `id` | `name` |
| --- | --- | --- |
| A client picked by kind: Claude Desktop, Claude Code, Cursor, ChatGPT, the browser extension | `claude-desktop`, `claude-code`, `cursor`, `chatgpt`, `browser-extension` | `Claude Desktop`, `Claude Code`, `Cursor`, `ChatGPT`, `Sigil browser extension` |
| A web app that signed in with Sigil, named `<name> (<host>)` by the consent screen | `web:<host>` in lower case | The app's name as the vault holds it, ending with `(<host>)` |
| Any other app | `app:<slug>`: the name in lower case, accents removed, every run of other characters a single `-`, at most 60 characters | The app's name, spaces collapsed, at most 80 characters |

The name is the owner's own label for the app, as in every proof: no site can check which app it really is.

### The claim and the key

```json
{ "kind": "score", "app": { "id": "cursor", "name": "Cursor" }, "windowDays": 30, "from": "...",
  "score": 79, "level": "regular", "parts": { "reads": 15, "folders": 5, "protected": 0, "often": 1, "writes": 0 } }
```

`from` is `issuedAt` minus 30 days of 24 hours, and the score is computed over the entries in that window (part 4). Each part is a whole number from 0 to its maximum (30, 20, 25, 15, 10), the score is 100 minus their sum, and `level` is `light` (80 and above), `regular` (50 to 79) or `heavy` (below 50). An app with no entries in the window has no score to share.

The statement is the version 1 statement with `signer` beside the claim: `app` when it is signed by the score key, Ed25519 from HKDF(vault key, `sigil:sign:score:v1:<app id>`), which is the same for every score of that app and unlinked to the vault's signing key and to its score keys for other apps; `vault` when the owner chose to sign with the vault's signing key (part 5), which links it to their other proofs. The signature is Ed25519 over `sigil-disclosure-v4`, a newline and the statement as canonical JSON; the statement hash is hex32 of SHA-256 over the same bytes, sealed as a `disclose` entry as in version 1.

```json
{ "format": "sigil-disclosure", "version": 4,
  "statement": { "origin": "...", "periodSeconds": 3600, "signingKey": "...", "signer": "app", "issuedAt": "...", "claim": { "kind": "score", ... } },
  "signature": "<base64url>",
  "anchor": { "id", "appId": "vault", "kind": "disclose", "memoryId": "<statement hash>", ... } }
```

The `scoreStatement` vector shows the public ids of four apps, a month of one app's log, the claim made from it at a fixed time, the score key, the message, the hash and the signature.

### Sharing it

The vault sends the proof, before its seal, with the id of the connected app it is about (`POST /api/scores`, with the owner's session). The site must refuse it unless:

1. the statement names this site and its seal period, is signed by the key it names, and its claim is well formed as above;
2. `issuedAt` is within five minutes of the site's clock;
3. the app is one of this vault's, not revoked; with `signer` `vault`, the key is the vault's signing key, and with `app`, it is not;
4. the site computes the same score and parts from the entries it holds in this vault's log for that app over the same window, with the vault's memories and the folders granted to the app.

It then writes the statement hash to the log as a `disclose` entry, and counts the score: one per vault and app (a newer score replaces the older) and one per signing key and app. A score counts once its hour is sealed, for 90 days after `issuedAt`, until the owner withdraws it (`DELETE /api/scores/mine/<id>`, logged as `withdrawn-<id>`). The site serves the proof at `GET /api/proofs/<id>`, with its `anchor` once its hour is sealed, and the public picture at `GET /api/scores` (with `?app=<id>`, one app and every proof behind it): for each app the number of owners, the middle score, how many are light, regular and heavy, the average points of each part, and the counted proofs. `GET /api/scores/status/<hash without 0x>` gives a score's state: `counted`, `replaced` (with when), `withdrawn` (with when) or `expired` (past its 90 days), or 404 when the site does not hold it.

### Checking it

A checker must confirm, on its own:

1. the statement is signed by the key it names;
2. the claim is well formed: the app's id follows from its name, `from` is 30 days before `issuedAt`, every part is within its bounds, and they add up to the score and its level;
3. the site's state for the statement hash: `counted`, `replaced` or `expired` holds (the site checked it against the sealed log when it was shared); `withdrawn`, or a site that does not hold it, fails;
4. the anchor, as in step 3 of version 1, and sealed no more than one hour after `issuedAt`;
5. the anchor's root is one the site publishes, and the one on chain when the seals are anchored.

| Shown | Hidden |
| --- | --- |
| The app by the name the owner's vault knows it by, the score, the points each part took away, the 30 days it covers; with `signer` `vault`, the vault's signing key | The read log: which memories were read, which folders and their names, when; everything in the vault; with `signer` `app`, which vault made it |

That the score matches the log rests on the site that sealed the log: a checker cannot compute it again without the log. One vault counts once per app, but a person with many vaults could share from each; the site's limits on new vaults are all that stands in the way.

## Proof requests (since 1.9)

An app can ask the owner one question and receive a proof as the answer, never the value. The app holds an app key (part 2); the owner's vault holds the same app's secret. Both derive the proof key, HKDF(secret, `sigil:wrap:proof`), which the server never holds.

### The question

A question is one of five kinds, each answered by one of the circuits above. It has one canonical form, with every key present:

| Kind | Fields | The claim that answers it |
| --- | --- | --- |
| `age` | `field` (a hint, or null), `years` (1 to 150) | `range` of type `date` with `years` and `on` the day the statement is signed (`issuedAt`, UTC), `min` null and `max` the age bound |
| `date` | `field`, `before`, `after` (days, either may be null, not both) | `range` of type `date` with `min` the day after `after` and `max` the day before `before` (or null), and no `years` |
| `number` | `field`, `min`, `max` (plain decimals as in a claim, either may be null, not both) | `range` of type `number` with the same `min` and `max` |
| `oneOf` | `field`, `options` (1 to 32 texts, trimmed, spaces collapsed, none twice after normalising) | `oneOf` with the same `options` in the same order |
| `member` | `space` (a team space's id) | `spaceMember` of that space |
| `history` (since 1.10) | `amount`, `unit` (`days`, `months` or `years`, within the bounds of a version 3 claim) | A version 3 `history` claim with the same `amount` and `unit`, and `since` counted from `issuedAt` |
| `continuity` (since 1.10) | `months`, `activeMonths`, `maxGapDays` (within the bounds of a version 3 claim) | A version 3 `continuity` claim with the same three numbers, and `since` counted from `issuedAt` |

`field` is the app's hint of which line answers it (up to 40 characters), such as `Date of birth`; the owner picks the line, and the claim carries the name of the line picked. A `history` or `continuity` question has no `field`: it is answered from the vault's sealed presence.

### The request

```json
{ "v": 1, "id": "<request id>", "app": "<app id>", "question": { "kind": "age", "field": null, "years": 18 },
  "purpose": "<why the app asks, 1 to 300 characters>", "nonce": "<32 random bytes, hex>",
  "askedAt": "...", "expiresAt": "..." }
```

The app sends it as an envelope under the proof key with the AAD `sigil:proof-request:<app id>:<request id>`, with its id and `expiresAt` in the clear (`POST /api/connector/v1/proof-requests`, part 3). A request expires from one minute to seven days after `askedAt`. The site keeps the app's id, the request's id, its expiry and its state (`waiting`, `answered`, `denied`, or `expired` once a waiting request is past its expiry), and nothing of the question or the purpose. It refuses an answer or a refusal after the expiry. The vault opens the request with the app's secret, and must refuse one whose sealed `expiresAt` is not the one the site holds.

### The answer

The owner answers with a version 2 proof (a version 3 proof for `history` and `continuity`) whose statement carries, beside the claim, the request it answers:

```json
"request": { "id", "app", "appName", "question", "purpose", "nonce", "askedAt", "expiresAt" }
```

`appName` is the app's name as the owner's vault knows it (up to 80 characters); every other field is the request's own. The statement is signed and its hash written to the log as for any proof (a `disclose` entry by `vault`), so the proof's first public input binds it to this request: moved to another request, another app, another nonce or another question, the signature or the proof no longer holds. The vault keeps the proof under the vault key with the owner's other proofs, and sends the app a copy as an envelope under the proof key with the AAD `sigil:proof-answer:<app id>:<request id>`. The app reads it, with the sealed `disclose` entry once its hour is over, from `GET /api/connector/v1/proof-requests/<id>`. A statement without `request` hashes exactly as before 1.9. The `proofRequest` vector shows a canonical request, the proof key and both AADs for the app secret of `input`, and the age statement of `zkStatement` answering it, with its hash, `bind`, public inputs and signature.

A checker of any proof whose statement has `request` must also confirm:

1. the request is well formed, and the claim answers its question exactly, as in the table above;
2. the statement was signed no later than `expiresAt`, and no earlier than one minute before `askedAt`;
3. the anchor, when there is one, was sealed no later than one minute after `expiresAt`.

The app that asked must further confirm that `request.app` is its own id and that `id`, `nonce` and `question` are those of the request it made. Until the hour the proof was made in is sealed, every check holds but the anchor; the app asks again after it for the seal.

### What the app learns

The answer to its question and nothing else: the claim (the name of the line the owner picked, and the bound, the list or the space it asked about), signed by the owner's vault and sealed with the hour. For `history` and `continuity`, the sealed periods the proof shows, each saying only that the vault was open in it. A refusal tells it only that the owner said no. The owner's read log holds every question (`asked-<id>`), answer (`answered-<id>`) and refusal (`denied-<id>`) under the app's id (part 4).

## Limits

A proof says nothing about who holds the vault. A `field`, `before`, `range` or `oneOf` claim is only as true as what the owner wrote in their own vault: Sigil does not check a passport. In version 2 the comparison is computed and checked, but the hidden value is still the owner's own statement, committed and signed by the vault and sealed with the hour. A `spaceMember` proof rests on the site's record of the space's tag. Sealed history is proved by version 3 without the first sealed hour, but not with every hour hidden: the periods it rests on are listed, each with its presence statement. Hiding them too would mean checking Ed25519 signatures and SHA-256 seals inside a circuit, far larger than the setup of version 2, so it is not part of this version. While a site's seals are not anchored, when a period was sealed rests on the site's word; once they are, on the chain's, and a period whose seal went on chain only after `since` (anchored later in a batch) cannot show a history reaches back that far. A long sealed history shows that whoever held the vault's key kept coming back to it; it does not show who that is, or that it is one person. A shared privacy score counts reads, not what an app did with them, and is checked against the log by the site, not by the checker.
