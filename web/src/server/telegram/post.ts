// Items, results and what the bot posts for them.
//
// An item is sealed the moment it arrives and handed to whichever of the
// owner's processors is online: their own node first, then an open vault (in a
// browser or in the Mini App). If one is online, the bot waits a little for its
// result before posting anything; if none is, or the wait runs out, it posts a
// short card with a button that opens the vault on that item. What the result
// may say in the chat follows the owner's privacy mode: in Sealed mode none of
// it is posted, only the card.

import { cleanResult, randomId, sealItem, type ItemKind, type ItemPayload, type ItemResult } from "@sigil/core";
import { createHash } from "node:crypto";
import { tx, type Db } from "../db";
import { serverConfig } from "../config";
import { HttpError } from "../store";
import { botCall, botTry } from "./botapi";
import { tgConfig } from "./config";
import { linkOf, processorOnline, type LinkRow } from "./store";

type Row = Record<string, unknown>;

// ---------------------------------------------------------------- where links point

let seenOrigin = "";

/** The site's own address, for buttons that open the Mini App. Set from the requests the node answers. */
export function rememberOrigin(origin: string): void {
  if (/^https?:\/\/[^\s/]+$/.test(origin)) seenOrigin = origin;
}

export function origin(): string {
  return serverConfig.origin || seenOrigin || "http://localhost:3000";
}

/** The Mini App, opened on one thing: a draft, an answer, an approval, a section of the vault. */
export function miniAppUrl(start?: string): string {
  return `${origin()}/tg${start ? `?start=${encodeURIComponent(start)}` : ""}`;
}

export function webApp(text: string, start?: string) {
  return { text, web_app: { url: miniAppUrl(start) } };
}

/** A link that opens the Mini App from anywhere in Telegram (a message, an inline result). */
export function tmeLink(start?: string): string {
  const bot = tgConfig.username ?? "bot";
  const app = tgConfig.miniAppName;
  if (app) return `https://t.me/${bot}/${app}${start ? `?startapp=${encodeURIComponent(start)}` : ""}`;
  return `https://t.me/${bot}${start ? `?start=${encodeURIComponent(start)}` : ""}`;
}

export const keyboard = (rows: unknown[][]) => ({ inline_keyboard: rows });

/** Escapes text placed inside a message sent with HTML formatting. */
export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Sends a message written with Telegram's HTML formatting (bold section titles), for the bot's longer texts. */
export async function sayHtml(chatId: string, html: string, extra: Record<string, unknown> = {}): Promise<string | null> {
  return say(chatId, html, { parse_mode: "HTML", ...extra });
}

export async function say(chatId: string, text: string, extra: Record<string, unknown> = {}): Promise<string | null> {
  const r = await botTry<{ message_id: number }>("sendMessage", { chat_id: chatId, text: text.slice(0, 4096), link_preview_options: { is_disabled: true }, ...extra });
  return r ? String(r.message_id) : null;
}

// ---------------------------------------------------------------- items

const KEEP_MS: Partial<Record<ItemKind, number>> = { dm: 14 * 86_400_000, mine: 14 * 86_400_000, group: 7 * 86_400_000, gmem: 7 * 86_400_000, inline: 60_000 };
const WAIT_MS: Partial<Record<ItemKind, number>> = { dm: 25_000, ask: 20_000, catchup: 30_000, routine: 60_000, reminder: 60_000, check: 20_000 };
/** Kinds the bot says something about when no processor took them in time. */
const CARD_KINDS = new Set<ItemKind>(["dm", "ask", "catchup", "routine", "reminder"]);

export interface ItemRow {
  id: string;
  userId: string;
  kind: ItemKind;
  box: string;
  chat: string | null;
  route: Record<string, string>;
  state: "new" | "done";
  cardMessage: string | null;
  createdAt: string;
}

function toItem(r: Row): ItemRow {
  let route: Record<string, string> = {};
  try {
    route = r.route ? (JSON.parse(String(r.route)) as Record<string, string>) : {};
  } catch {
    route = {};
  }
  return { id: String(r.id), userId: String(r.user_id), kind: String(r.kind) as ItemKind, box: String(r.box), chat: r.chat == null ? null : String(r.chat), route, state: String(r.state) as "new" | "done", cardMessage: r.card_message == null ? null : String(r.card_message), createdAt: String(r.created_at) };
}

/** A contact's chat as the server keeps it for threads: salted with the vault id, so it cannot be matched across vaults. */
export function chatHash(userId: string, chatId: string): string {
  return createHash("sha256").update(`sigil-tg-chat-v1:${userId}:${chatId}`).digest("hex").slice(0, 32);
}

const waiters = new Map<string, Set<() => void>>();

/** Wakes processors waiting on a long poll for this vault. */
function wake(userId: string): void {
  const set = waiters.get(userId);
  if (!set) return;
  waiters.delete(userId);
  for (const fn of set) fn();
}

export function waitForItems(userId: string, ms: number): Promise<void> {
  return new Promise((resolve) => {
    let set = waiters.get(userId);
    if (!set) waiters.set(userId, (set = new Set()));
    const done = () => {
      clearTimeout(timer);
      set!.delete(done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    set.add(done);
  });
}

/** Seals a payload to the owner's Telegram key and keeps it as an item. Null when the vault has no Telegram key yet. */
export function createItem(db: Db, link: LinkRow, payload: ItemPayload, opts: { chat?: string | null; route?: Record<string, string>; now?: number } = {}): ItemRow | null {
  if (!link.publicKey) return null;
  const id = randomId();
  const now = opts.now ?? Date.now();
  const kind = payload.kind;
  // In Sealed mode an open vault posts nothing on its own, so the card goes out at once unless the owner's node takes it.
  const online = processorOnline(link, now);
  const taken = online === "node" || (online === "vault" && link.mode !== "sealed");
  const fallbackAt = CARD_KINDS.has(kind) ? (taken ? now + (WAIT_MS[kind] ?? 20_000) : now) : null;
  db.prepare("INSERT INTO tg_items (id, user_id, kind, box, chat, route, state, fallback_at, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, 'new', ?, ?, ?)").run(
    id,
    link.userId,
    kind,
    sealItem(link.publicKey, id, payload),
    opts.chat ?? null,
    JSON.stringify(opts.route ?? {}),
    fallbackAt,
    new Date(now).toISOString(),
    new Date(now + (KEEP_MS[kind] ?? 2 * 86_400_000)).toISOString(),
  );
  wake(link.userId);
  return getItem(db, link.userId, id);
}

export function getItem(db: Db, userId: string, id: string): ItemRow | null {
  const r = db.prepare("SELECT * FROM tg_items WHERE id = ? AND user_id = ?").get(id, userId) as Row | undefined;
  return r ? toItem(r) : null;
}

export interface PendingView {
  id: string;
  kind: ItemKind;
  box: string;
  chat: string | null;
  createdAt: string;
}

const view = (i: ItemRow): PendingView => ({ id: i.id, kind: i.kind, box: i.box, chat: i.chat, createdAt: i.createdAt });

/**
 * What waits for a processor, oldest first, with the recent conversation of
 * each chat a DM came from. An open vault gets nothing while the owner's node is
 * online, so the same item is not worked on twice.
 */
export function pendingFor(db: Db, link: LinkRow, who: "vault" | "node", now = Date.now()): { items: PendingView[]; threads: Record<string, PendingView[]> } {
  const iso = new Date(now).toISOString();
  db.prepare(`UPDATE tg_links SET ${who === "node" ? "node_seen_at" : "vault_seen_at"} = ? WHERE user_id = ?`).run(iso, link.userId);
  if (who === "vault" && processorOnline(link, now) === "node") return { items: [], threads: {} };
  const rows = (db.prepare("SELECT * FROM tg_items WHERE user_id = ? AND state = 'new' AND kind NOT IN ('group', 'gmem') AND expires_at > ? ORDER BY created_at LIMIT 25").all(link.userId, iso) as Row[]).map(toItem);
  const threads: Record<string, PendingView[]> = {};
  for (const i of rows) {
    if ((i.kind !== "dm" && i.kind !== "mine") || !i.chat || threads[i.chat]) continue;
    threads[i.chat] = (db.prepare("SELECT * FROM tg_items WHERE user_id = ? AND chat = ? AND kind IN ('dm', 'mine') AND state = 'done' ORDER BY created_at DESC LIMIT 20").all(link.userId, i.chat) as Row[]).map(toItem).reverse().map(view);
  }
  return { items: rows.map(view), threads };
}

/** Group messages kept for this owner in one group (to catch up on, or for the group's shared memory). */
export function groupItems(db: Db, userId: string, chat: string, kind: "group" | "gmem"): PendingView[] {
  return (db.prepare("SELECT * FROM tg_items WHERE user_id = ? AND chat = ? AND kind = ? ORDER BY created_at LIMIT 2000").all(userId, chat, kind) as Row[]).map(toItem).map(view);
}

export function deleteItems(db: Db, userId: string, ids: string[]): number {
  let n = 0;
  const del = db.prepare("DELETE FROM tg_items WHERE id = ? AND user_id = ?");
  for (const id of ids.slice(0, 2000)) n += Number(del.run(id, userId).changes);
  return n;
}

// ---------------------------------------------------------------- cards when no processor answered

const CARD: Record<string, { sealed: string; open: (name: string) => string; button: string }> = {
  dm: {
    sealed: "A new message in your business chats. Open your vault to read it with your self.",
    open: (name) => `New message from ${name}. Your vault is closed, so your self has not drafted a reply yet.`,
    button: "Draft a reply",
  },
  ask: {
    sealed: "In Sealed mode answers stay in your vault. Open it to read this one.",
    open: () => "Your vault is closed, so your self cannot answer here yet. Open it and the answer appears.",
    button: "Open your self",
  },
  catchup: {
    sealed: "Your catch-up is ready to read in your vault.",
    open: () => "Your vault is closed, so the catch-up waits. Open it to read what you missed.",
    button: "Catch me up",
  },
  routine: {
    sealed: "A routine of yours is due. Open your vault to run it.",
    open: () => "A routine of yours is due, and your vault is closed. Open it to run it.",
    button: "Run it",
  },
  reminder: {
    sealed: "A promise you made is due now.",
    open: () => "A promise you made is due now. Open your vault to see it, with a draft to follow up.",
    button: "Open it",
  },
};

/** Posts the card for an item no processor answered in time. */
export async function postCard(db: Db, item: ItemRow): Promise<void> {
  const link = linkOf(db, item.userId);
  const card = CARD[item.kind];
  if (!link || !card) return;
  const text = link.mode === "sealed" ? card.sealed : card.open(item.route.name || "someone");
  const id = await say(link.chatId, text, { reply_markup: keyboard([[webApp(card.button, `${item.kind}_${item.id}`)]]) });
  db.prepare("UPDATE tg_items SET card_message = ?, fallback_at = NULL WHERE id = ?").run(id, item.id);
}

/** Items whose processor did not answer in time get their card. */
export async function postDueCards(db: Db, now = Date.now()): Promise<number> {
  const due = (db.prepare("SELECT * FROM tg_items WHERE state = 'new' AND fallback_at IS NOT NULL AND fallback_at <= ? AND card_message IS NULL LIMIT 50").all(now) as Row[]).map(toItem);
  for (const i of due) {
    db.prepare("UPDATE tg_items SET fallback_at = NULL WHERE id = ?").run(i.id);
    await postCard(db, i);
  }
  return due.length;
}

// ---------------------------------------------------------------- results

const BASIS: Record<string, string> = {
  model: "Your self drafted this with your model, in your words.",
  example: "Your self drafted this from your own earlier replies.",
  holding: "A holding reply in your words. With a model key your self can answer the question itself.",
};

function sourceButtons(sources: { n: number; id: string; title: string }[]) {
  return sources.slice(0, 6).map((s) => [webApp(`${s.n}. ${s.title}`.slice(0, 60), `m_${s.id}`)]);
}

/** A result from the owner's vault or node: posted as the owner's mode allows. */
export async function applyResult(db: Db, userId: string, itemId: string, raw: ItemResult): Promise<{ posted: boolean; sent?: { messageId: string } }> {
  const item = getItem(db, userId, itemId);
  if (!item) throw new HttpError(404, "That item is gone.", "not_found");
  if (item.state === "done") throw new HttpError(409, "That item was already answered.", "done");
  const link = linkOf(db, userId);
  if (!link) throw new HttpError(409, "Telegram is not linked to this vault.", "not_linked");
  if (db.prepare("SELECT 1 FROM users WHERE id = ? AND self_frozen_at IS NOT NULL").get(userId) && raw.kind !== "none") {
    tx(db, () => db.prepare("UPDATE tg_items SET state = 'done' WHERE id = ?").run(itemId));
    throw new HttpError(423, "Your self is frozen. Unfreeze it in your vault, under Telegram.", "frozen");
  }
  const result = cleanResult(raw);
  const keep = item.kind === "dm" || item.kind === "mine";
  db.prepare(keep ? "UPDATE tg_items SET state = 'done', fallback_at = NULL WHERE id = ?" : "DELETE FROM tg_items WHERE id = ?").run(itemId);
  if (item.cardMessage) await botTry("editMessageReplyMarkup", { chat_id: link.chatId, message_id: Number(item.cardMessage), reply_markup: keyboard([]) });
  if (result.kind === "none" || link.mode === "sealed") return { posted: false };

  if (item.kind === "inline" && result.kind === "answer") {
    await botTry("answerInlineQuery", inlineAnswer(item.route.inline, result.text));
    return { posted: true };
  }
  if (result.kind === "draft" && item.kind === "dm") return postDraft(db, link, item, result);
  if (result.kind === "answer") {
    const lines = [result.text];
    if (result.sources.length) lines.push("", "Sources:", ...result.sources.map((s) => `${s.n}. ${s.title}`));
    if (result.dropped) lines.push("", `${result.dropped} ${result.dropped === 1 ? "sentence was" : "sentences were"} left out because no memory backs ${result.dropped === 1 ? "it" : "them"}.`);
    await say(link.chatId, lines.join("\n"), result.sources.length ? { reply_markup: keyboard(sourceButtons(result.sources)) } : {});
    return { posted: true };
  }
  if (result.kind === "summary") {
    await say(link.chatId, result.text);
    return { posted: true };
  }
  if (result.kind === "notice") {
    const buttons = (result.buttons ?? []).map((b) => (b.start === "checkin" ? { text: b.text, callback_data: "ci" } : webApp(b.text, b.start)));
    await say(link.chatId, result.text, buttons.length ? { reply_markup: keyboard(buttons.map((b) => [b])) } : {});
    return { posted: true };
  }
  return { posted: false };
}

export function inlineAnswer(inlineId: string, text: string) {
  return {
    inline_query_id: inlineId,
    cache_time: 0,
    is_personal: true,
    results: [
      {
        type: "article",
        id: randomId().slice(0, 20),
        title: "Answer from my self",
        description: text.slice(0, 120),
        input_message_content: { message_text: `${text.slice(0, 3800)}\n\nAnswered by my Sigil self, from my own vault.` },
      },
    ],
  };
}

async function postDraft(db: Db, link: LinkRow, item: ItemRow, d: Extract<ItemResult, { kind: "draft" }>): Promise<{ posted: boolean; sent?: { messageId: string } }> {
  const connection = item.route.connection;
  const chatId = item.route.chat;
  const name = d.to || item.route.name || "them";
  if (!connection || !chatId) return { posted: false };
  const biz = db.prepare("SELECT can_reply, enabled FROM tg_business WHERE connection_id = ? AND user_id = ?").get(connection, link.userId) as Row | undefined;
  const canReply = !!biz && Number(biz.can_reply) === 1 && Number(biz.enabled) === 1;
  if (d.auto?.send && canReply) {
    const sent = await botTry<{ message_id: number }>("sendMessage", { business_connection_id: connection, chat_id: chatId, text: d.text });
    if (sent) {
      const draftId = randomId();
      db.prepare("INSERT INTO tg_drafts (id, user_id, connection_id, chat_id, sent_id, to_name, state, created_at) VALUES (?, ?, ?, ?, ?, ?, 'sent', ?)").run(draftId, link.userId, connection, chatId, String(sent.message_id), name, new Date().toISOString());
      db.prepare("INSERT INTO tg_alone (user_id, at) VALUES (?, ?)").run(link.userId, new Date().toISOString());
      await say(link.chatId, `Your self answered ${name} on its own:\n\n${d.text}\n\nUnder your rule: ${d.auto.rule}.`, { reply_markup: keyboard([[{ text: "Delete it", callback_data: `ad:${draftId}` }]]) });
      return { posted: true, sent: { messageId: String(sent.message_id) } };
    }
  }
  const head: string[] = [];
  if (d.who?.length) head.push("Who is this?", ...d.who, "");
  head.push(`${name} wrote to you. ${BASIS[d.basis]}`);
  if (d.auto && !d.auto.send) head.push(`It did not send it on its own: ${d.auto.reason}`);
  if (!canReply) head.push("Telegram has not given this bot the right to reply in your chats, so Send is off. Allow it in Telegram under Settings, Business, Chatbots.");
  await say(link.chatId, head.join("\n"), d.sources.length ? { reply_markup: keyboard(sourceButtons(d.sources)) } : {});
  const draftId = randomId();
  const buttons = canReply ? [[{ text: "Send", callback_data: `ds:${draftId}` }, { text: "Edit", callback_data: `de:${draftId}` }, { text: "Not now", callback_data: `dn:${draftId}` }]] : [[{ text: "Not now", callback_data: `dn:${draftId}` }]];
  const msg = await botTry<{ message_id: number }>("sendMessage", { chat_id: link.chatId, text: d.text, reply_markup: keyboard(buttons) });
  if (!msg) return { posted: false };
  db.prepare("INSERT INTO tg_drafts (id, user_id, connection_id, chat_id, reply_to, message_id, to_name, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting', ?)").run(
    draftId,
    link.userId,
    connection,
    chatId,
    item.route.message ?? null,
    String(msg.message_id),
    name,
    new Date().toISOString(),
  );
  return { posted: true };
}

/** Replies the self sent on its own today (UTC), for the owner's daily limit. */
export function aloneToday(db: Db, userId: string, now = new Date()): number {
  const day = now.toISOString().slice(0, 10);
  return Number((db.prepare("SELECT COUNT(*) AS n FROM tg_alone WHERE user_id = ? AND substr(at, 1, 10) = ?").get(userId, day) as Row).n);
}

/** Sends text the owner settled on to a business chat, from the bot chat or the Mini App. */
export async function sendToContact(db: Db, userId: string, input: { connection: string; chat: string; text: string }): Promise<string> {
  const biz = db.prepare("SELECT can_reply, enabled FROM tg_business WHERE connection_id = ? AND user_id = ?").get(input.connection, userId) as Row | undefined;
  if (!biz || Number(biz.enabled) !== 1) throw new HttpError(409, "That business chat is no longer connected.", "no_business");
  if (Number(biz.can_reply) !== 1) throw new HttpError(409, "Telegram has not given this bot the right to reply in your chats. Allow it under Settings, Business, Chatbots.", "no_reply_right");
  const sent = await botCall<{ message_id: number }>("sendMessage", { business_connection_id: input.connection, chat_id: input.chat, text: input.text.slice(0, 4096) });
  return String(sent.message_id);
}

/** A follow-up: what waits, then a draft with Send, Edit and Not now, like a draft for a new message. */
export async function postNudge(db: Db, link: LinkRow, n: { connection: string; chat: string; to: string; text: string; draft: string }): Promise<void> {
  const biz = db.prepare("SELECT can_reply, enabled FROM tg_business WHERE connection_id = ? AND user_id = ?").get(n.connection, link.userId) as Row | undefined;
  const canReply = !!biz && Number(biz.can_reply) === 1 && Number(biz.enabled) === 1;
  await say(link.chatId, n.text);
  const draftId = randomId();
  const buttons = canReply ? [[{ text: "Send", callback_data: `ds:${draftId}` }, { text: "Edit", callback_data: `de:${draftId}` }, { text: "Not now", callback_data: `dn:${draftId}` }]] : [[{ text: "Not now", callback_data: `dn:${draftId}` }]];
  const msg = await botTry<{ message_id: number }>("sendMessage", { chat_id: link.chatId, text: n.draft, reply_markup: keyboard(buttons) });
  if (!msg) return;
  db.prepare("INSERT INTO tg_drafts (id, user_id, connection_id, chat_id, message_id, to_name, state, created_at) VALUES (?, ?, ?, ?, ?, ?, 'waiting', ?)").run(draftId, link.userId, n.connection, n.chat, String(msg.message_id), n.to.slice(0, 80) || "them", new Date().toISOString());
}
