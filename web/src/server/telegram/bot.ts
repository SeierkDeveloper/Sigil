// What the bot does with each update Telegram sends to the webhook.
//
// The bot can lock, seal, count and route. It can never open: everything a
// person writes is sealed to the owner's keys the moment it arrives (into the
// inbox for what the owner keeps, to the Telegram key for what the self works
// on), and the work that needs the owner's memory happens in their vault or on
// their own node. Text from Telegram never reaches a model on this server: the
// server has no model for it.

import { cleanProposal, decodeBoxPublicKey, randomId, sealProposal, tokenHash, type DmPayload, type TgPerson } from "@sigil/core";
import { tx, type Db } from "../db";
import { getBoxKey, INBOX_LIMIT } from "../inbox";
import { logRead } from "../store";
import { checkIn } from "../legacy";
import { botDownload, botTry } from "./botapi";
import { tgConfig } from "./config";
import { chatHash, createItem, esc, keyboard, postDueCards, say, sayHtml, webApp, getItem, origin } from "./post";
import { linkByTelegram, linkOf, processorOnline, type LinkRow } from "./store";
import * as F from "./features";

type Row = Record<string, unknown>;

export interface TgUser {
  id: number;
  is_bot?: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
}
export interface TgChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
  title?: string;
  first_name?: string;
  last_name?: string;
  username?: string;
}
export interface TgMessage {
  message_id: number;
  from?: TgUser;
  chat: TgChat;
  date: number;
  text?: string;
  caption?: string;
  photo?: { file_id: string; file_size?: number; width: number; height: number }[];
  voice?: { file_id: string; duration: number; mime_type?: string; file_size?: number };
  audio?: { file_id: string; duration: number; mime_type?: string; file_size?: number };
  document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
  video?: { file_id: string };
  sticker?: { file_id: string };
  reply_to_message?: TgMessage;
  business_connection_id?: string;
  entities?: { type: string; offset: number; length: number; user?: TgUser }[];
  new_chat_members?: TgUser[];
  left_chat_member?: TgUser;
}
export interface TgCallback {
  id: string;
  from: TgUser;
  message?: TgMessage;
  data?: string;
}
export interface TgInline {
  id: string;
  from: TgUser;
  query: string;
}
export interface TgBusinessConnection {
  id: string;
  user: TgUser;
  user_chat_id: number;
  date: number;
  can_reply?: boolean;
  rights?: { can_reply?: boolean };
  is_enabled: boolean;
}
export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  edited_message?: TgMessage;
  callback_query?: TgCallback;
  inline_query?: TgInline;
  business_connection?: TgBusinessConnection;
  business_message?: TgMessage;
  edited_business_message?: TgMessage;
  my_chat_member?: { chat: TgChat; new_chat_member: { status: string; user: TgUser } };
}

// ---------------------------------------------------------------- the update

/** Handles one update. An update Telegram sends again (after a slow answer) is handled once. */
export async function handleUpdate(db: Db, update: TgUpdate): Promise<void> {
  if (!Number.isInteger(update.update_id)) return;
  const fresh = Number(db.prepare("INSERT OR IGNORE INTO tg_updates (update_id, at) VALUES (?, ?)").run(update.update_id, Date.now()).changes) === 1;
  if (!fresh) return;
  if (update.business_connection) return onBusinessConnection(db, update.business_connection);
  if (update.business_message) return onBusinessMessage(db, update.business_message);
  if (update.callback_query) return onCallback(db, update.callback_query);
  if (update.inline_query) return onInline(db, update.inline_query);
  if (update.my_chat_member) return F.onMembership(db, update.my_chat_member.chat, update.my_chat_member.new_chat_member);
  const m = update.message;
  if (!m || !m.from || m.from.is_bot) return;
  if (m.chat.type === "private") return onPrivate(db, m);
  if (m.chat.type === "group" || m.chat.type === "supergroup") return F.onGroupMessage(db, m);
}

export const personOf = (u: TgUser): TgPerson => ({ id: String(u.id), name: [u.first_name, u.last_name].filter(Boolean).join(" ").trim() || "Someone", username: u.username ?? null });

export function command(text: string | undefined): { name: string; arg: string } | null {
  const m = /^\/([a-z_]{1,32})(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i.exec((text ?? "").trim());
  if (!m) return null;
  if (m[2] && tgConfig.username && m[2].toLowerCase() !== tgConfig.username.toLowerCase()) return null;
  return { name: m[1].toLowerCase(), arg: (m[3] ?? "").trim() };
}

const NOT_LINKED = "This chat is not linked to a vault yet, so nothing you send is kept. Open your vault, go to Telegram and tap Link Telegram, or open it here.";

function frozen(db: Db, userId: string): boolean {
  return !!db.prepare("SELECT 1 FROM users WHERE id = ? AND self_frozen_at IS NOT NULL").get(userId);
}

// ---------------------------------------------------------------- the private chat with the bot

async function onPrivate(db: Db, m: TgMessage): Promise<void> {
  const chatId = String(m.chat.id);
  const from = String(m.from!.id);
  const cmd = command(m.text);
  if (cmd?.name === "start") return start(db, m, cmd.arg);
  const link = linkByTelegram(db, from);
  if (cmd?.name === "privacy") return void (await sayHtml(chatId, F.privacyText(link)));
  if (cmd?.name === "help") return void (await sayHtml(chatId, helpText()));
  if (!link) {
    if (cmd) return void (await say(chatId, NOT_LINKED, { reply_markup: keyboard([[webApp("Open my vault")]]) }));
    // Not linked: whatever was sent is not kept. It is left where the person put it.
    return void (await say(chatId, NOT_LINKED, { reply_markup: keyboard([[webApp("Open my vault")]]) }));
  }
  // A reply to something the bot asked: an edited draft, an answer to an agent.
  const waitFor = m.reply_to_message ? (db.prepare("SELECT kind, ref FROM tg_waits WHERE user_id = ? AND prompt_id = ?").get(link.userId, String(m.reply_to_message.message_id)) as Row | undefined) : undefined;
  if (waitFor && m.text) return onWaitReply(db, link, m, String(waitFor.kind), String(waitFor.ref));
  if (cmd) return onCommand(db, link, m, cmd);
  const text = (m.text ?? m.caption ?? "").trim();
  if (text.endsWith("?") && !m.photo && !m.voice && !m.document) return ask(db, link, m, text);
  return capture(db, link, m);
}

async function start(db: Db, m: TgMessage, arg: string): Promise<void> {
  const chatId = String(m.chat.id);
  const tgUser = String(m.from!.id);
  const existing = linkByTelegram(db, tgUser);
  if (/^link_[A-Za-z0-9_-]{20,64}$/.test(arg)) {
    const code = arg.slice(5);
    const row = db.prepare("SELECT user_id, expires_at FROM tg_codes WHERE code_hash = ?").get(tokenHash(code)) as Row | undefined;
    if (!row || Number(row.expires_at) < Date.now()) return void (await say(chatId, "That link code is not valid any more. Make a new one in your vault, under Telegram."));
    const userId = String(row.user_id);
    if (existing && existing.userId !== userId) return void (await say(chatId, "This Telegram account is already linked to another vault. Unlink it there first, under Telegram."));
    F.link(db, userId, tgUser, chatId);
    db.prepare("DELETE FROM tg_codes WHERE code_hash = ?").run(tokenHash(code));
    return void (await sayHtml(chatId, F.linkedText(linkOf(db, userId)!), { reply_markup: keyboard([[webApp("Open my vault")], [{ text: "What the bot can see", callback_data: "pv" }]]) }));
  }
  if (existing) {
    // A deep link into the Mini App from a message or an inline result.
    if (/^[a-z]{1,8}_[A-Za-z0-9_-]{4,64}$|^[a-z]{3,12}$/.test(arg)) return void (await say(chatId, "Open it here:", { reply_markup: keyboard([[webApp("Open", arg)]]) }));
    return void (await sayHtml(chatId, F.linkedText(existing), { reply_markup: keyboard([[webApp("Open my vault")], [{ text: "What the bot can see", callback_data: "pv" }]]) }));
  }
  await say(
    chatId,
    [
      "<b>Welcome to Sigil</b>",
      "",
      "Sigil keeps one memory for every AI you use, encrypted on your own device. This bot lets your AI self work in Telegram without the bot ever holding your vault key.",
      "",
      "<b>To begin</b>",
      "Tap Open my vault below to open or make your vault right here",
      "In your vault, go to Telegram and tap Link Telegram",
    ].join("\n"),
    { parse_mode: "HTML", reply_markup: keyboard([[webApp("Open my vault")], [{ text: "What the bot can see", callback_data: "pv" }]]) },
  );
}

export function helpText(): string {
  const bot = tgConfig.username ? `@${tgConfig.username}` : "this bot";
  const cmds: [string, string][] = [
    ["/ask", "ask your self"],
    ["/catchup", "catch me up on a group"],
    ["/prove", "share a proof of a fact without showing the data"],
    ["/seal", "seal an agreement from a chat"],
    ["/meet", "let two selves find a meeting time"],
    ["/approve", "what waits for your yes"],
    ["/routines", "your routines"],
    ["/lockdown", "lock everything now"],
    ["/log", "your live read log"],
    ["/verify", "check the latest seal"],
    ["/emergency", "your medical card and its code"],
    ["/here", "tell your legacy plan you are still here"],
    ["/groupmemory", "keep a group's history in a shared memory"],
    ["/node", "your own node"],
    ["/privacy", "what this bot can and cannot see"],
  ];
  return [
    "<b>How to use this bot</b>",
    "",
    "<b>Keep anything</b>",
    "Send text, voice notes, photos or links. They are sealed into your vault's inbox, then deleted from this chat.",
    "",
    "<b>Ask your self</b>",
    "End a message with a question mark, or start it with /ask. Your self answers from your whole vault, each sentence with its source.",
    "",
    "<b>In any chat</b>",
    `Type ${esc(bot)} and a question to ask your self there, or ${esc(bot)} proof to share a proof.`,
    "",
    "<b>In a group</b>",
    "/catchup sends you what you missed, in private.",
    "",
    "<b>Every command</b>",
    ...cmds.map(([c, t]) => `${c}  ${esc(t)}`),
  ].join("\n");
}

async function onCommand(db: Db, link: LinkRow, m: TgMessage, cmd: { name: string; arg: string }): Promise<void> {
  const chatId = link.chatId;
  switch (cmd.name) {
    case "ask":
      if (!cmd.arg) return void (await say(chatId, "Ask after the command, for example: /ask when is the dentist?"));
      if (/^@[a-z0-9_-]{3,30}\s/i.test(cmd.arg)) return F.askPublicSelf(db, chatId, cmd.arg, m.message_id);
      return ask(db, link, m, cmd.arg);
    case "capture":
    case "keep":
      return capture(db, link, { ...m, text: cmd.arg });
    case "lockdown":
      return F.askLockdown(db, link);
    case "log":
      return F.showLog(db, link);
    case "verify":
      return F.verify(db, link);
    case "emergency":
      return F.emergency(db, link);
    case "here":
      checkIn(db, link.userId);
      return void (await say(chatId, "Thank you. Your legacy plan counts this as a check-in."));
    case "prove":
      return F.prove(db, link);
    case "approve":
      return F.waiting(db, link);
    case "routines":
      return F.routines(db, link);
    case "node":
      return F.nodeStatus(db, link);
    case "catchup":
      return F.catchupList(db, link);
    case "seal":
      return void (await say(chatId, "To seal an agreement with someone, reply to their message in a group I am in and type /seal. To write one here, open Agreements in your vault.", { reply_markup: keyboard([[webApp("Open Agreements", "agreements")]]) }));
    case "meet":
      return F.meetCommand(db, link, m, cmd.arg);
    case "groupmemory":
      return void (await say(chatId, "Group memory is started from inside a group: add me to the group and type /groupmemory there. Every member is asked before anything is kept."));
    default:
      return void (await say(chatId, "I do not know that command. Send /help to see what I can do."));
  }
}

// ---------------------------------------------------------------- talking to the self

async function ask(db: Db, link: LinkRow, m: TgMessage, question: string): Promise<void> {
  if (frozen(db, link.userId)) return void (await say(link.chatId, "Your self is frozen since the lockdown. Unfreeze it in your vault, under Telegram, to ask it again."));
  if (!link.publicKey) return void (await say(link.chatId, "Open your vault once on any device so the bot gets a key to seal with, then ask again.", { reply_markup: keyboard([[webApp("Open my vault")]]) }));
  const item = createItem(db, link, { kind: "ask", question: question.slice(0, 2000), at: new Date(m.date * 1000).toISOString() });
  void botTry("sendChatAction", { chat_id: link.chatId, action: "typing" });
  // The question was sealed; in Sealed mode the message itself goes too.
  if (link.mode === "sealed") await botTry("deleteMessage", { chat_id: link.chatId, message_id: m.message_id });
  // No processor to take it: the card goes out at once.
  if (item) await postDueCards(db);
}

// ---------------------------------------------------------------- sealed capture

const MAX_PHOTO = 1_400_000;
const MAX_VOICE = 2_000_000;

function audioType(mime: string | undefined): "audio/ogg" | "audio/mpeg" | "audio/mp4" | "audio/webm" {
  if (mime === "audio/mpeg" || mime === "audio/mp4" || mime === "audio/webm") return mime;
  return "audio/ogg";
}

/** Seals what the owner sent into the vault's inbox, then deletes the message from the chat. */
async function capture(db: Db, link: LinkRow, m: TgMessage): Promise<void> {
  const box = getBoxKey(db, link.userId);
  if (!box) return void (await say(link.chatId, "Open your vault once so it has a key to seal with, then send it again."));
  const waiting = Number((db.prepare("SELECT COUNT(*) AS n FROM proposals WHERE user_id = ?").get(link.userId) as Row).n);
  if (waiting >= INBOX_LIMIT) return void (await say(link.chatId, "Your inbox is full. Go through it in your vault, then send this again. Your message is still here."));
  const text = (m.text ?? m.caption ?? "").trim();
  let what = "Sealed into your inbox. Only your vault can open it.";
  const draft: Parameters<typeof cleanProposal>[0] = { title: "", body: text, tags: ["telegram"] };
  try {
    if (m.photo?.length) {
      const best = [...m.photo].filter((p) => (p.file_size ?? 0) <= MAX_PHOTO).sort((a, b) => b.width * b.height - a.width * a.height)[0] ?? m.photo[0];
      const file = await botDownload(best.file_id, MAX_PHOTO);
      draft.image = { type: file.path.endsWith(".png") ? "image/png" : file.path.endsWith(".webp") ? "image/webp" : "image/jpeg", data: Buffer.from(file.bytes).toString("base64") };
      what = "Photo sealed into your inbox. Only your vault can open it.";
    } else if (m.voice || m.audio) {
      const v = (m.voice ?? m.audio)!;
      const file = await botDownload(v.file_id, MAX_VOICE);
      draft.audio = { type: audioType(v.mime_type), data: Buffer.from(file.bytes).toString("base64"), seconds: v.duration };
      draft.title = "Voice note";
      what = "Voice note sealed into your inbox. It is turned into text on your device when you open it.";
    } else if (m.document) {
      draft.body = [text, `A file was sent too (${m.document.file_name ?? "a file"}); files are not kept, only this note.`].filter(Boolean).join("\n\n");
    }
  } catch {
    return void (await say(link.chatId, "That could not be fetched from Telegram to seal. It is still here; try again, or send it as text."));
  }
  if (!draft.body && !draft.image && !draft.audio) return void (await say(link.chatId, "There was nothing in that to keep. Send text, a voice note, a photo or a link."));
  const url = /https?:\/\/[^\s]+/.exec(text)?.[0];
  if (url) draft.url = url;
  const id = randomId();
  const at = new Date(m.date * 1000);
  const sealed = sealProposal(decodeBoxPublicKey(box.publicKey), id, "telegram", cleanProposal(draft, "capture", at.toISOString()));
  tx(db, () => {
    db.prepare("INSERT INTO proposals (id, user_id, app_id, sealed, size, created_at) VALUES (?, ?, 'telegram', ?, ?, ?)").run(id, link.userId, sealed, sealed.length, new Date().toISOString());
    logRead(db, { appId: "telegram", userId: link.userId }, "capture", id, 1);
  });
  // A short text is also checked against the vault for memories it disagrees with, by the owner's own vault or node.
  if (text && !draft.image && !draft.audio && text.length <= 2000) createItem(db, link, { kind: "check", text, at: at.toISOString() });
  const deleted = await botTry("deleteMessage", { chat_id: link.chatId, message_id: m.message_id });
  await say(link.chatId, deleted ? what : `${what} I could not delete your message here; delete it yourself if you want it gone from this chat.`);
}

// ---------------------------------------------------------------- replies the bot asked for

async function onWaitReply(db: Db, link: LinkRow, m: TgMessage, kind: string, ref: string): Promise<void> {
  db.prepare("DELETE FROM tg_waits WHERE user_id = ? AND prompt_id = ?").run(link.userId, String(m.reply_to_message!.message_id));
  if (kind === "edit") return F.sendEdited(db, link, ref, m.text!.trim(), m.reply_to_message?.text ?? "");
  if (kind === "ask") return F.answerAsk(db, link, ref, m.text!.trim());
}

// ---------------------------------------------------------------- business chats (Telegram Premium)

async function onBusinessConnection(db: Db, c: TgBusinessConnection): Promise<void> {
  const tgUser = String(c.user.id);
  const link = linkByTelegram(db, tgUser);
  const canReply = c.rights ? c.rights.can_reply === true : c.can_reply === true;
  db.prepare(
    `INSERT INTO tg_business (connection_id, user_id, tg_user, can_reply, enabled, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (connection_id) DO UPDATE SET user_id = excluded.user_id, can_reply = excluded.can_reply, enabled = excluded.enabled, updated_at = excluded.updated_at`,
  ).run(c.id, link?.userId ?? null, tgUser, canReply ? 1 : 0, c.is_enabled ? 1 : 0, new Date().toISOString());
  const chat = String(c.user_chat_id);
  if (!c.is_enabled) return void (await say(chat, "Your business chats are disconnected from this bot. It reads none of them now."));
  if (!link) return void (await say(chat, `Your business chats are connected, but this Telegram account is not linked to a vault, so nothing is kept. ${NOT_LINKED}`, { reply_markup: keyboard([[webApp("Open my vault")]]) }));
  const lines = [
    "Your business chats are connected.",
    "When someone writes to you, their message is sealed to your vault at once, and your self drafts a reply in your words for you to send or change. Nothing is sent without your tap, unless you set rules in your vault for what it may answer on its own.",
  ];
  if (!canReply) lines.push("", "Telegram did not give this bot the right to reply, so it can draft but not send. Allow it in Telegram under Settings, Business, Chatbots.");
  if (link.mode === "sealed") lines.push("", "Your mode is Sealed, so drafts stay in your vault. Open it here to see them, or change the mode under Telegram.");
  await say(chat, lines.join("\n"));
}

async function onBusinessMessage(db: Db, m: TgMessage): Promise<void> {
  const conn = m.business_connection_id;
  if (!conn || !m.from) return;
  const biz = db.prepare("SELECT user_id, tg_user, enabled FROM tg_business WHERE connection_id = ?").get(conn) as Row | undefined;
  if (!biz || !biz.user_id || Number(biz.enabled) !== 1) return;
  const link = linkOf(db, String(biz.user_id));
  if (!link || !link.publicKey) return;
  const at = new Date(m.date * 1000).toISOString();
  const chat = String(m.chat.id);
  const hash = chatHash(link.userId, chat);
  const text = (m.text ?? m.caption ?? "").slice(0, 8000);
  const media = m.photo ? "photo" : m.voice ? "voice note" : m.document ? "file" : m.video ? "video" : m.sticker ? "sticker" : null;
  if (String(m.from.id) === String(biz.tg_user)) {
    // The owner wrote: their voice and their promises are learned from it, sealed.
    if (!text) return;
    const name = [m.chat.first_name, m.chat.last_name].filter(Boolean).join(" ").trim();
    createItem(db, link, { kind: "mine", to: { id: chat, name, username: m.chat.username ?? null }, text, at }, { chat: hash, route: { connection: conn, chat } });
    return;
  }
  const first = Number(db.prepare("INSERT OR IGNORE INTO tg_contacts (user_id, chat_hash, first_at) VALUES (?, ?, ?)").run(link.userId, hash, at).changes) === 1;
  const from = personOf(m.from);
  const payload: DmPayload = { kind: "dm", from, text, at, first, media };
  if (frozen(db, link.userId)) {
    // Frozen: kept sealed for the owner to read later, nothing drafted.
    createItem(db, link, payload, { chat: hash, route: { connection: conn, chat, message: String(m.message_id), name: from.name } });
    return;
  }
  createItem(db, link, payload, { chat: hash, route: { connection: conn, chat, message: String(m.message_id), name: from.name } });
  await postDueCards(db);
}

// ---------------------------------------------------------------- buttons

async function onCallback(db: Db, q: TgCallback): Promise<void> {
  const data = q.data ?? "";
  const [act, a = "", b = ""] = data.split(":");
  const link = linkByTelegram(db, String(q.from.id));
  const answer = (text?: string, alert = false) => botTry("answerCallbackQuery", { callback_query_id: q.id, ...(text ? { text: text.slice(0, 200), show_alert: alert } : {}) });
  // Buttons in groups are pressed by whoever is there; they act only for that person.
  if (act === "gm") return F.groupMemoryAgree(db, q, a);
  if (act === "sl") return F.sealConsent(db, q, a, b);
  if (act === "mt") return F.meetConsent(db, q, a, b);
  if (act === "pv") {
    await answer();
    return void (await sayHtml(String(q.message?.chat.id ?? q.from.id), F.privacyText(link)));
  }
  if (!link || (q.message && String(q.message.chat.id) !== link.chatId)) return void (await answer("This button belongs to someone else's vault.", true));
  switch (act) {
    case "ds":
      return F.sendDraft(db, link, q, a);
    case "de":
      return F.editDraft(db, link, q, a);
    case "dn":
      return F.dismissDraft(db, link, q, a);
    case "ad":
      return F.deleteAuto(db, link, q, a);
    case "lk":
      return F.lockdownAnswer(db, link, q, a === "y");
    case "rv":
      return F.revokeFromAlert(db, link, q, a);
    case "ok":
      return F.thatWasMe(db, link, q, a);
    case "rs":
      return F.askRestore(db, link, q, a, Number(b));
    case "rS":
      return F.restore(db, link, q, a, Number(b));
    case "ci":
      checkIn(db, link.userId);
      await answer("Checked in.");
      if (q.message) await botTry("editMessageReplyMarkup", { chat_id: link.chatId, message_id: q.message.message_id, reply_markup: keyboard([]) });
      return void (await say(link.chatId, "Thank you. Your legacy plan counts this as a check-in."));
    case "ao":
      return F.answerAskOption(db, link, q, a, Number(b));
    case "aw":
      return F.answerAskInWords(db, link, q, a);
    case "lg":
      return F.followLog(db, link, q, a === "on");
    case "cu":
      return F.catchupNow(db, link, q, a);
    case "no":
      await answer();
      if (q.message) await botTry("editMessageReplyMarkup", { chat_id: link.chatId, message_id: q.message.message_id, reply_markup: keyboard([]) });
      return;
    case "nop":
      return void (await answer());
    default:
      return void (await answer("This button is not in use any more."));
  }
}

// ---------------------------------------------------------------- inline mode, in any chat

const INLINE_WAIT_MS = 6000;

async function onInline(db: Db, q: TgInline): Promise<void> {
  const link = linkByTelegram(db, String(q.from.id));
  const query = q.query.trim();
  if (!link) {
    return void (await botTry("answerInlineQuery", { inline_query_id: q.id, cache_time: 0, is_personal: true, results: [], button: { text: "Link your vault to use Sigil here", start_parameter: "inline" } }));
  }
  const proofs = F.proofResults(db, link, /^proofs?\b/i.test(query) ? query.replace(/^proofs?\s*/i, "") : "");
  if (/^proofs?\b/i.test(query) || query.length < 3) {
    return void (await botTry("answerInlineQuery", { inline_query_id: q.id, cache_time: 0, is_personal: true, results: proofs, button: { text: "Open your vault", web_app: { url: `${origin()}/tg?start=inline` } } }));
  }
  const online = processorOnline(link);
  if (!online || link.mode === "sealed" || frozen(db, link.userId) || !link.publicKey) {
    const why = link.mode === "sealed" ? "Answers stay in your vault in Sealed mode" : frozen(db, link.userId) ? "Your self is frozen" : "Your self is offline: open your vault";
    return void (await botTry("answerInlineQuery", { inline_query_id: q.id, cache_time: 0, is_personal: true, results: proofs, button: { text: why, web_app: { url: `${origin()}/tg?start=inline` } } }));
  }
  // A newer query from the same person replaces the one before it.
  db.prepare("DELETE FROM tg_items WHERE user_id = ? AND kind = 'inline' AND state = 'new'").run(link.userId);
  const item = createItem(db, link, { kind: "inline", query: query.slice(0, 500), at: new Date().toISOString() }, { route: { inline: q.id } });
  if (!item) return;
  const until = Date.now() + INLINE_WAIT_MS;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 150));
    if (!getItem(db, link.userId, item.id)) return; // answered (or replaced): the result was posted with it
  }
  db.prepare("DELETE FROM tg_items WHERE id = ?").run(item.id);
  await botTry("answerInlineQuery", { inline_query_id: q.id, cache_time: 0, is_personal: true, results: proofs, button: { text: "Your self needs longer: open your vault", web_app: { url: `${origin()}/tg?start=inline` } } });
}

