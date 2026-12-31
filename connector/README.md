# sigil-connector

Lets Claude Desktop, Claude Code, Cursor, ChatGPT and other MCP apps read the parts of your Sigil vault you choose, search them by meaning, suggest memories to your inbox, ask your AI self, and ask it before they send mail, answer invites or negotiate for you, when you allow it. With an agent key, an agent also gets a memory of its own, and works in the organisations it was added to. It runs on your own machine: it decrypts, searches, seals and calls your model there.

## Setup

1. In your Sigil vault, open Apps, choose Connect an app, pick the folders it may read, and copy the app key.
2. Add the connector to your MCP app:

```json
{
  "mcpServers": {
    "sigil": {
      "command": "node",
      "args": ["/path/to/Sigil/connector/dist/index.js"],
      "env": {
        "SIGIL_APP_KEY": "sigil_app.<app id>.<secret>",
        "SIGIL_URL": "<address of your Sigil site>"
      }
    }
  }
}
```

Build `dist/index.js` with `npm run build -w sigil-connector` from the repository root.

## Tools

- `get_profile`: the Self card, and the lessons of a model of you when the owner shares them, when this app may read the Self card folder.
- `list_folders`: the folders this app may read.
- `search_memories`: search by meaning and by the words in titles, tags and first lines, locally. Arguments: `query`, optional `folder` and `limit`.
- `read_memory`: the full text of one memory by `id`.
- `propose_memory`: suggest a memory to the vault's inbox (`title`, `body`, optional `tags` and `folder`). Sealed here for the vault; it becomes a memory only when the owner approves it. Needs "May suggest memories" on for this app.
- `ask_self`: ask the owner's AI self a `question`. It answers as the owner, only from the folders the owner's rules allow that this app may also read, with the owner's own model key, called from this machine. Needs "May answer as your AI self" on for this app, under AI self in the vault.
- `ask_owner`: ask the owner a `question` in their Telegram, with up to four `options` to answer with one tap, and wait up to `wait_seconds` for the answer; with an `id`, wait for a question asked before. The answer comes back sealed to a key this connector made for that one question. Needs the owner to have linked Telegram to their vault; they can turn it off for this app under Telegram.

No tool above changes or deletes a memory, and every request shows up in the vault's read log.

## Acting within your thresholds

An AI app that already has your mail or calendar (Claude with its own Gmail tools, say) asks your AI self before it acts. In your vault, under Limits, set the thresholds and ranges and, under *Apps that ask first*, let this app act. The thresholds reach this machine wrapped for this app's key only and are checked here. Nothing here needs a Google client on the site: the app acts with its own access.

- `get_thresholds`: your thresholds in plain lines: whom it may answer, what about, how many a day, meeting lengths, free hours, the ranges for times, prices and terms, and what it never touches.
- `check_action`: before the app sends mail (`area` `mail`, `action` `reply` or `send`) or answers an invite (`calendar`, `accept`, `decline` or `propose`) for `who`, with optional `subject`, `text`, `kinds`, `start`, `minutes`, `conflicts`, `next` (what it would send) and `thread`. Answers `allowed`, `needs-approval` (the step is sealed to the vault and waits for you in Work, with the thread and what the app would send) or `refused` (it names something you never let anyone touch). With `id`, it returns your answer to a step that waited: approved (with your own text, if you changed it) or declined. Your answer comes back under this app's key, so the server cannot forge a yes.
- `report_action`: after the app acted on an allowed or approved step: its `id` and `what` it did. A receipt is signed here with this app's own receipt key (derived from the app key; your self key vouched for it in the vault, so the self key never leaves your device), sealed to the vault and sealed with the hour. Anyone you show it to can check it on the verify page.
- `negotiate`: one step of a negotiation over a `price`, a `time` or `terms`, with what the other side offers (`theirs`), your last offer (`ours`) and the `round`. It accepts, counters with the exact offer and words, or stops at the edge of your range (`ask`), where the step waits for you in Work with what it would say next. The numbers and times come from your ranges.

The steps taken alone each day are counted on the server across your vault and every app, so the most per day holds everywhere. The server sees each step's area, state and time, and nothing of what it is about.

## Asking for a proof instead of the data

- `request_proof`: ask the owner one question and get a proof as the answer, never the value: `kind` `age` (`years`), `date` (`before`, `after`), `number` (`min`, `max`), `oneOf` (`options`), `member` (`space`), and since 0.9.0 `history` (`amount`, `unit`: days, months or years) or `continuity` (`months`, `active_months`, `max_gap_days`), with an optional `field` hint (such as `Date of birth`), a `purpose` the owner reads, and `expires_in_minutes` (one day when left out, at most seven days). The request is sealed here under a key from this app's secret that only this app and the owner's vault hold, and waits under Proof in the vault. With `id` (and optional `wait_seconds`), it returns where the request stands: waiting, refused, expired, or the proof with how it checked. A `history` or `continuity` answer shows a few sealed hours in which the vault was open, never the first, and is checked here in full; it is not a zero-knowledge proof.

The answer is checked here: that it answers exactly this request (this app, the request's id and nonce, the question), that it was made before the request expired, the vault's signature, and, once the hour it was made in is sealed, its seal against the roots the site publishes. The zero-knowledge proof itself is checked here when Barretenberg (`@aztec/bb.js`) is installed next to the connector (`npm install @aztec/bb.js`); without it the answer says so, and the proof can be pasted on the site's verify page, which checks it in the browser.

## How apps behave, from scores owners shared

- `app_scores` (since 0.10.0): how apps read people's vaults on the vault's Sigil site, from the privacy scores owners chose to share as proofs. For each app: how many owners shared, the middle score out of 100, how many read lightly, regularly or heavily, and the points each part of the score took away on average, with links to check each proof. With `app`, the apps matching a name or id. It reads the public picture at `/api/scores` without sending this app's key. App names are the owners' own labels and reach the model as plain words.

## Agent keys

When the key belongs to an agent (made under Agents in the vault), the connector checks that at start and adds seven tools. The server enforces the switch the owner set for each, and which folders the agent may write.

- `remember`: write a memory (`title`, `body`, optional `tags` and `folder`) to the agent's own folder, or to a folder or team space it may write. Encrypted here.
- `recall`: search what it may read, its team spaces included, by meaning and words here, and return the best matches in full (`query`, optional `limit`).
- `forget`: delete memories by `ids`, for good, only where it may write. Off unless the owner allows it.
- `leave_handoff`: an encrypted note (`text`) for its next session, or (`space`, optional `to`) for the agents in a team space.
- `pick_up_handoffs`: the notes waiting for it, marked as picked up.
- `pin_memory`: pins the agent's own folder exactly as it is now and returns a pointer (node, vault, folder, version, fingerprint) to keep, for example in a checkpoint.
- `restore_memory`: brings the folder back exactly as it was at a pinned version (`pointer`, or just its `version`), checked against its fingerprint on this machine.

### Live memory: woken by a rule

Since 0.12.0 an agent can wait for work instead of asking for it. The owner writes a rule in the vault, under Agents, Live memory: what it waits for, what this agent should do and which folders it may write meanwhile.

```sh
SIGIL_APP_KEY=sigil_app.<app id>.<secret> SIGIL_URL=<address of your Sigil site> \
  node /path/to/Sigil/connector/dist/index.js live --save "Research" -- node work.mjs
```

This keeps running and starts `node work.mjs` once for every wake. Everything after `--` is the program and its arguments, as written.

- **What the program gets.** One text on standard input: the owner's instruction, what changed, then each memory quoted as data between lines with a code that is new every time. `SIGIL_WAKE_ID` holds the id of the wake. With `--file` the text is in a file only this user can read, named in `SIGIL_WAKE_FILE`, and is deleted after the run.
- **What decides what runs.** That command line, or a file named with `--config` that no other user of the computer can change. Nothing from the vault, the node or a wake. There is no shell, and nothing from a wake is in the arguments or the environment.
- **One run at a time**, with a limit of 600 seconds (`--timeout`, 5 to 3600). Then the program and what it started are stopped. Pausing or revoking the agent, or ending the connector, stops it too.
- **How it ended.** Exit code 0 is done, anything else failed. The read log says which.
- `--save FOLDER` keeps what the program prints as a memory there, when the rule allows it. The first line is its title.
- `--with-key` gives the program `SIGIL_APP_KEY` and `SIGIL_URL`. Without it they are left out.
- `--name NAME` keeps a separate place for a second machine.

The same as a file, for `live --config live.json`:

```json
{ "command": ["node", "work.mjs"], "timeoutSeconds": 600, "input": "stdin", "save": "Research" }
```

On Windows, name an executable: a `.cmd` or `.bat` file needs a shell and does not start.

In an MCP client that is open:

- `wait_for_work`: waits up to `seconds` (45 by default) for a wake and returns the instruction with what changed. The work is this agent's for `minutes` (15 by default).
- `finish_work`: says how it ended (`done`, `failed`, or `released` to have it given out again).

While a wake runs, the server refuses a write by this agent outside the folders the rule names. After it ends the agent has its own rights again. A memory can hold text from anyone, and quoting it does not make a model immune, so let a rule write only where a mistake can be undone.

### In an organisation

Since 0.11.0, seven more tools let an agent work in the organisations a member added it to. Everything is encrypted, opened and searched here. The server checks the agent's role, its fleet, a pause and the day's budget before it answers, and writes a line to the organisation's read log.

- `list_organisations`: the organisations the agent is in, the folders it may read or write there, its fleet with the other agents, and what it used today. Costs nothing of the budget.
- `search_organisation`: search titles, tags and first lines (`query`, optional `folder`, `organisation`, `limit`). One read per folder listed; a folder listed in the last five minutes is not listed again.
- `read_organisation_memory`: memories in full by `ids`. One read each.
- `write_organisation_memory`: save a memory (`title`, `body`, `folder`, optional `tags` and `organisation`). One write.
- `hand_off_task`: hand a `task` `to` another agent of the same fleet, optionally with the ids of `memories` it needs. Sealed to that agent and signed by this one. The memories are named, not copied, and nothing is sent if the other agent may not read one of them. One write.
- `check_handoffs`: tasks waiting for this agent, each checked to come from the agent it names, and how the ones it sent stand.
- `answer_handoff`: `accept` or decline a task by `id`, once.

What others wrote reaches the model as quoted text, marked as not being instructions. A request over the budget is refused whole; the tool says so.

Claude Code, for every project:

```sh
claude mcp add sigil --scope user \
  --env SIGIL_APP_KEY=sigil_app.<app id>.<secret> \
  --env SIGIL_URL=<address of your Sigil site> \
  -- node /path/to/Sigil/connector/dist/index.js
```

Cursor (`~/.cursor/mcp.json`), Claude Desktop and VS Code (`.vscode/mcp.json`, under `servers` with `"type": "stdio"`) take the JSON above. The handoff notes are signed with the name the MCP client gives itself.

## Answering ask links

```sh
SIGIL_APP_KEY=... SIGIL_URL=... node dist/index.js --self
```

Answers the ask links the owner gave this app, and the owner's public AI self when the owner picked this app for it (booked sessions included, with their house rules and intake), while it runs, so they work with the vault closed. Questions arrive as relay boxes only this machine and the asker can open; the answer goes back the same way, and the question and answer go to the owner's read log sealed to the vault's public key. The links show as online while it runs.

## Your own Telegram node

```sh
SIGIL_APP_KEY=... SIGIL_URL=... node dist/index.js --telegram --self
```

Runs as the owner's own Telegram node, with an app key the owner made for it under Telegram, Your own node. The vault wrapped the Telegram key and the owner's Telegram settings for this key alone; with them the node opens what the bot sealed for the owner and answers around the clock: drafts in the owner's words, answers from the folders this key may read, catch-ups, routines and promise reminders. It waits on the server for new work (a long poll), so answers come within a second or two. `--self` answers ask links too. `deploy/node` in the repository builds it as a container, and the site's `/node` page deploys it in one click.

## Live sync and Obsidian

```sh
SIGIL_APP_KEY=... SIGIL_URL=... node dist/index.js --watch                                       # live sync sources given to this app
SIGIL_APP_KEY=... SIGIL_URL=... node dist/index.js --watch "/path/to/Obsidian vault" [--folder Obsidian]
```

Without a folder, it keeps the live sync sources (Gmail, Google Calendar, Google Drive, Slack) the owner lets this app sync in the background: every 5 minutes (`SIGIL_SYNC_MINUTES`) it opens each source with this app's key, asks the service for what changed, encrypts every item here with the folder key and writes it to the source's folder only. A client type that asks for a secret at the token step can be given `SIGIL_GOOGLE_CLIENT_SECRET` or `SIGIL_SLACK_CLIENT_SECRET` on this machine; it is never sent to Sigil.

With a folder, it also watches it and suggests new and changed notes to the owner's inbox, sealed here, with the note's path, so the vault offers to update the memory imported from the same note. Use an app key that may suggest memories and read the folder the vault was imported into: on the first run, notes the vault already holds unchanged are not suggested again. Up to 8 notes go in one pass and the rest follow a minute later. What was sent is remembered as hashes in `~/.sigil-connector` (or `SIGIL_STATE_DIR`).

## Backups

When the owner lets this app back the vault up (under Storage in the vault), `--watch` also stores a copy of the vault on the owner's schedule: it asks the node for the vault's bundle (ciphertext), writes it from this machine to the owner's own storage (an S3-compatible bucket, IPFS or Arweave) with the owner's tokens, which only this app's key opens, and logs it with a record of where it went sealed to the vault's key. This app never holds the vault key, so its bundles are not signed; the owner's device checks every part when it restores one.

## After a move

When the vault moves to another node, the old node answers this app with the new address. Set `SIGIL_URL` to it; the same app key keeps working there.

## Search by meaning

A small sentence model (`Xenova/all-MiniLM-L6-v2` by default) runs here on WebAssembly. Its files are fetched once from the public model hub into `SIGIL_MODEL_DIR` (`.data/models` in the repository, `~/.sigil/models` elsewhere); vectors stay in memory and are never sent anywhere. `SIGIL_MODEL_FETCH=off` uses only files already on disk, and `SIGIL_SEMANTIC=off` searches by words only.

## Protected folders

Folders the owner protected are left out of searches; the tool says which. Naming one in a search, or reading a memory in one, asks the owner in their inbox; the same call works once they say yes, within 10 minutes, for that one read. Each folder's redaction rules (card, IBAN, account, ID, passport and phone numbers, email addresses) are applied here before any text is handed to the app.

## HTTP mode

For apps that connect to a URL instead of starting a program:

```sh
SIGIL_APP_KEY=... SIGIL_URL=... SIGIL_HTTP_TOKEN=<long random string> node dist/index.js --http --port 8787
```

It serves `http://127.0.0.1:8787/mcp/<token>`. Anyone with the full address can read what the app key can read, so keep it private and revoke the key in your vault when you are done.
