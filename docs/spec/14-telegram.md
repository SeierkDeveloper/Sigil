# 14. The Telegram bot

Since 1.8. A node may run a Telegram bot for the vaults on it. This part says what the bot keeps and how, what reaches the owner's vault or node, and what comes back. A bot following it never holds a vault key and keeps nothing a person wrote in a form it can read.

Telegram bot chats are not end-to-end encrypted: Telegram and the node see what reaches the bot as it arrives. Everything below is about what the node keeps and what it can do afterwards.

## The Telegram key

Each vault linked to the bot has a Telegram key, an X25519 key pair of its own (part 2), made in the vault. Its public half is given to the node. Its private half is kept by the node as an envelope under the vault key with the AAD `sigil:telegram-key`, so any open vault opens it. It is not the vault box key: a node of the owner's own that is given the Telegram key can open what the bot sealed, and nothing sealed to the vault itself.

## Items

Whatever the bot receives that needs the owner's memory (a message in the owner's business chats, a question to the self, an inline query, a group to catch up on, a routine that is due) is sealed to the Telegram key the moment it arrives, as a sealed box (part 2) with the context `sigil:tg-item:<item id>`, and kept only as that box: an item. Next to it the node keeps only what it needs to route an answer: which business connection and chat a reply goes to, which inline query to answer, and a salted hash of the contact's chat for the thread.

The payloads are JSON with a `kind`:

| Kind | Payload | Comes from |
| --- | --- | --- |
| `dm` | `from` (`id`, `name`, `username`), `text`, `at`, `first` (the chat's first message since the owner connected), `media` | A message to the owner in a business chat |
| `mine` | `to`, `text`, `at` | A message the owner sent there: their voice and promises are learned from it |
| `ask` | `question`, `at` | A question to the self in the bot chat |
| `inline` | `query`, `at` | A question typed after the bot's name in any chat |
| `catchup` | `chat` (the group's name), `at` | A catch-up the owner asked for |
| `group`, `gmem` | `chat`, `from`, `text`, `at`, `forMe`, `replyTo` | A group message kept for a member who turned catch-up on, or for the group's shared memory |
| `routine` | `routineId`, `at` | A routine that is due |
| `edit` | `to`, `original`, `edited`, `at` | The owner changed a draft before it was sent |
| `check` | `text`, `at` | Something the owner kept, to compare with the vault |
| `reminder` | `promiseId`, `at` | A promise that is due |

The vector `telegramItem` holds an item sealed to a Telegram key, with its id and the plaintext it opens to.

What the owner sends the bot to keep is not an item: it is a proposal for the inbox (part 1), sealed to the vault box key with the app id `telegram` and `via` `capture`. A voice note travels as `audio` in the proposal (`type`, base64 `data`, `seconds`), to be turned into text on the owner's device.

## Results

A processor (an open vault, or the owner's own node) opens an item, works on it with the owner's memory and model, and sends back one result:

```json
{ "kind": "draft", "to": "A friend", "text": "anytime", "who": ["A friend (@friend)."], "basis": "example", "auto": null, "sources": [] }
```

Kinds are `draft` (a reply in the owner's words; `basis` is `model`, `example` or `holding`; `auto` says whether the owner's rules let it go out on its own and under which rule, or why not), `answer` (`text` whose sentences end with the numbers of their `sources`, and how many were `dropped` for having none), `summary`, `notice` and `none`. Text is at most 3,500 characters. In the Sealed mode a node posts no result into the chat; the owner reads it in the vault.

## The owner's own node

A node of the owner's own is an app of the vault (part 3) whose key the owner gives it. The vault hands it the Telegram key and the owner's Telegram settings as one envelope under `HKDF(app secret, "sigil:wrap:telegram")` with the AAD `sigil:tg-node:<app id>`:

```json
{ "v": 1, "tgSecret": "<base64url>", "tgPublic": "<Telegram key>", "settings": { }, "boxPublic": "<vault box key>", "origin": "https://vault.example" }
```

What the node keeps between runs (the promises it tracks, the voice and the lessons it learned) is an envelope under the same key with the AAD `sigil:tg-node-state:<app id>`, which its owner's vault opens too. The vector `telegramFormats` holds the key derived from the inputs' app secret and these AADs; `telegramNodeConfig` holds a config envelope and what it opens to.

## Agents asking the owner

An app may ask its owner a question in Telegram. It sends the question, up to four short answers to choose from, and a fresh X25519 public key of its own. The node posts the question to the owner and keeps nothing of it. The owner's answer is kept only as a sealed box to that key with the context `sigil:tg-ask:<question id>`, `{ "v": 1, "text", "at" }`, and deleted once the app has it.

## What the node keeps in the clear

The Telegram account a vault is linked to and its private chat with the bot; the privacy mode (`sealed`, `phone`, `node`); the business connections and whether the bot may reply in them; when each routine runs (its schedule and kind of action, never what it says); when each promise is due (never what it is); per app, whether it may ask the owner and a name the owner chose to give the bot, if any; the names of groups where a member turned catch-up on; for a group's shared memory, who agreed. Every message, question, answer, draft and summary is either sealed as above, or posted and not kept.

## Imported chats

The Telegram export (part 1's import) becomes one memory per chat and month with the source kind `telegram`, the tags `telegram` and `chat` (or `group`), the title `Telegram: <name>, <Month> <year>` and the source ref `<Telegram chat id>:<YYYY-MM>`; each message is a line `### <YYYY-MM-DD HH:MM> <name>` followed by its text, the owner written as `You`. The `chat` value of `telegramFormats` shows what such a memory names.
