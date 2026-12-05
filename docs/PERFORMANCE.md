# Performance with a big vault

Sigil does its work where the plaintext is: the owner's browser decrypts, searches and builds prompts. A vault with years of mail and chats is a big job for a browser tab. This page says what was measured, what changed, and the budget each step is held to.

## How it is measured

- `npm run seed` writes a vault to a database file a node can open, and prints its recovery phrase (sign in with it to look around). `npm run perf` makes the same vault in memory and times each step against its budget. Neither runs in `npm test`: together they take several minutes of one CPU.
- The vault: 100,000 memories spread over five years in 40 folders, 12 connected apps, 200,000 read-log entries over two years. Every memory is made and encrypted by the same code as a real vault (`web/perf/seed.ts`). `SIGIL_PERF_MEMORIES` sets another size; budgets scale with it.
- The steps run in Node 25 on a laptop (one worker, `nice`), through the same code the browser runs; requests go into the API router in-process, so network time is not included. WebCrypto in Node and in Chrome are close for these operations; a phone is slower (see below).
- The timings of the last run are written to `web/perf/last-run.json` (not committed).

## Results

"Before" is the code of round seven. Its numbers at 100,000 memories came from the first full run, made after only the first, cheap fixes (marked); the 10,000 column is the round seven code as it was.

| Step | Before, 10,000 | First run, 100,000 | After, 100,000 | Budget, 100,000 |
| --- | --- | --- | --- | --- |
| The vault's answer at unlock (`GET /api/vault`, 170 MB) | 269 ms | 3.9 s | 4.4 s | 5 s |
| Unlock: every memory decrypted (`loadVault`) | 3.0 s | 21.5 s (batched already) | 16.1 s | 25 s |
| Fast unlock, heads first, from this device's index (`loadVaultFast`) | | | 1.6 s | 2 s |
| Fast unlock, heads first, on a device that never opened it | | | 8.3 s | 15 s |
| Every body in, in the background after a fast unlock (`loadBodies`) | | | 13.5 s | 30 s |
| Search by words, first search (builds the word index) | 201 ms | 2.3 s | 5.3 s | 6 s |
| Search by words, each keystroke after that | 214 ms | 1.9 s | 201 ms | 250 ms |
| Search by meaning (words plus 100,000 vectors) | 206 ms | 2.5 s | 860 ms | 1 s |
| Ask: every memory made ready for one question (once per change of the vault) | | | 149 ms | 500 ms |
| Ask: the first question (builds the word index, like the first search) | | | 4.5 s | 6 s |
| Ask: each question after that (all words, each word, meaning over 100,000 vectors, time words, immune check of the picks) | | | 763 ms | 1 s |
| Timeline layout (grouping by month and day) | 11 ms | 109 ms | 98 ms | 500 ms |
| Timeline rows drawn | every memory | every memory | 300, more on request | 300 |
| A live sync pass into the vault | 15 ms | 133 ms | 145 ms | 2 s |
| Sealing one hour of 5,000 reads | | 220 ms | 99 ms | 1 s |
| Catching up two years of unsealed hours | 2.4 s | 10.2 s | 10.9 s | once, at start |
| One page of the read log | 2 ms | 2 ms | 5 ms | 200 ms |
| One proof | 0 ms | 65 ms | 49 ms | 50 ms |
| The whole vault as a bundle (164 MB) | 7.3 s | 583 s | 66.5 s | 75 s |

What changed:

- **Bundles.** Each log entry's proof rebuilt its hour's whole Merkle tree, so an hour with thousands of reads cost thousands of trees: 583 seconds for the whole vault. Each sealed hour's tree is now built once (`merkleTree`), the bundle's message is made once for its hash and its signature, and the file is compressed at level 1 (ciphertext barely compresses at any level). 583 s to 66.5 s.
- **Search.** Every keystroke split every memory's text into words again. From 2,000 memories on, search builds a word index once per change of the memories and answers each keystroke from it, with the same hits and scores (a test compares them). The Memories screen keeps the same list of items between keystrokes, so the index is reused. 1.9 s to 201 ms a keystroke; the first search pays for the index.
- **Timeline.** It drew a row for every memory; it now draws the newest 300 and adds 300 with "Show earlier memories". Its dates are formatted with one formatter instead of one per row.
- **Unlock.** Memories were decrypted one after another; they are now opened in batches of 256 that run side by side, so the browser's crypto can overlap them. The first 100,000 run already includes this; in Node the gain was small, and it was not measured in a browser.
- **Ask.** Measured from its first version (24 November). A question searches the same array of memories every time, so the word index built by the first question is reused; the folders and the time range chosen filter the hits rather than the array, and the immune system checks only the memories picked, not the whole vault.
- **Linear parsing.** The backtracking patterns removed for security (see SECURITY-REVIEW.md) also removed multi-second stalls on long mail.

## The server engine

`npm run perf:engine` (in `web/`) keeps a 20,000 memory vault in a real database file, as a node does, and times what the server itself spends on the requests people and AI apps make most: the owner's session, devices, usage and inbox, and an app's folder list, index and reads. 200 rounds, 1,400 requests; the app's own decryption is not counted. Timings go to `web/perf/last-engine.json` (not committed).

Changes in this round: every query is compiled once and the compiled statement reused; the file is memory-mapped with a 32 MB page cache and temporary data in memory; an app's read is logged in one write instead of one per memory; and once an hour expired sessions and login challenges are deleted, the planner's statistics refreshed and the write-ahead log folded back into the file. Durability is unchanged (every commit reaches the disk before the answer).

| Request (median) | Before | After |
|---|---|---|
| Owner: session | 0.22 ms | 0.16 ms |
| Owner: devices | 0.27 ms | 0.17 ms |
| Owner: usage | 2.84 ms | 0.82 ms |
| Owner: inbox | 0.26 ms | 0.15 ms |
| App: folders | 1.63 ms | 1.21 ms |
| App: index | 13.4 ms | 11.2 ms |
| App: read | 4.26 ms | 2.72 ms |
| Server time per request, all 1,400 | 3.38 ms | 2.48 ms |

## Upkeep: backups, restarts and a vault that stays current

`npm run perf:infra` (in `web/`) fills a real database file to the size of a 100,000 memory vault (about 1.7 KB of ciphertext a memory, two read-log lines each) and times the nightly backup and an open vault's change check. Timings go to `web/perf/last-infra.json` (not committed).

- **Nightly backups.** From 02:00 UTC the node copies its whole database into a new file beside it (SQLite `VACUUM INTO`, one consistent copy made while the node keeps answering), opens the copy on its own, runs SQLite's check on it and counts its rows. A copy that fails is deleted, never kept. The last seven nights are kept, in `snapshots/` beside the database, and `/api/health` says the day, size and result of the last one. The copies are ciphertext like the database. They sit on the same disk, so they protect against a damaged file or a bad update, not against losing the disk.
- **Clean restarts.** The container runs the server as its own process (before, npm and a shell sat in between and could keep the stop signal from it). On an update the server stops taking requests, answers the ones already running, folds the write-ahead log back and closes the database, and Railway gives it 20 seconds for that before stopping it (before: none).
- **A vault that keeps itself current.** Every half minute while the vault is in view, and whenever the owner comes back to it, the vault asks `GET /api/vault/changes`: two numbers kept by the database itself (a per-vault counter moved by triggers on memories, folders, suggestions, apps and agents, and the newest read-log line). Only when the counter moved is the vault loaded and decrypted again; when only the log moved, the read log refreshes. Nothing reloads while the owner is typing, and above 20,000 memories the vault does not decrypt everything again on its own (the read log stays live). The check writes nothing and does not count as the owner being active, so a tab left open never holds back a legacy plan.

| 100,000 memories | Result |
|---|---|
| Nightly backup: copy and check | 1.5 s, 247 MB, all 100,000 memories in the copy |
| Change check, server time (median of 200) | 0.018 ms, 57 bytes |
| Whole vault again, server time (median of 5) | 1.29 s, 178 MB |

## Budgets

The budgets above are for a laptop at 100,000 memories. They scale with the number of memories (the check divides by 100,000). A phone is held to four times the laptop budget. That factor is an assumption, not a measurement: check it on a real phone (docs/GO-LIVE-CHECKS.md) before relying on it. At 10,000 memories the laptop unlock was 3 seconds, so a phone would be held to 12.

## What is still slow, and the next step

Unlocking a vault of 100,000 memories by decrypting every memory takes about 16 seconds, and the server's answer is 170 MB. From 5,000 memories the vault now opens heads first instead (web/src/vault/fastUnlock.ts): the server sends each memory's encrypted head without its body (`GET /api/vault?heads=1`), the vault shows at once, and the bodies are fetched in pages of 500 (`POST /api/vault/bodies`) and decrypted in the background, the one the owner opens first. The device keeps an index of the heads it opened, in parts of 2,000 encrypted with the vault key and stored as bytes, so the next unlock asks the server only for heads changed since (`&since=`) and reads the rest from the index while the server answers: 1.6 s at 100,000 (index 1.2 s and the server's answer 0.6 s side by side, then 0.4 s to build the list). A memory still opening is `pending`: it shows its first lines, search by words reads those, and encryptMemory refuses to save it. The AI self, live sync, Telegram, backups, the weekly brief and search by meaning wait until every body is in. Measured in Node on a laptop; not yet measured in a browser or on a phone.

Searching by words the first time also builds the index (5 s at 100,000); doing that in a worker after unlock, before the first search, is part of the same step.
