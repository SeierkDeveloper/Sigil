// What the bot does for its owner in their private chat: linking, the privacy
// statement, drafts (send, edit, not now), lockdown, the read log and its
// seals, the emergency card, proofs, approvals, routines, the owner's node,
// agents that ask the owner, and restoring an agent's memory to a pinned
// version. Group features are in groups.ts, the timers in watch.ts.

import { describeDisclosure, fromHex32, parseDisclosure, randomId, sealJson, decodeBoxPublicKey, verifyProof, type ItemResult } from "@sigil/core";
import { tx, type Db } from "../db";
import { HttpError, logRead, revokeApp, type AppAuth } from "../store";
import { getSeal, proofFor } from "../seal";
import { listLog } from "../store";
import { memoriesAt, folderVersion } from "../versions";
import { agentOf } from "../agents";
import { tierOf } from "../holders";
import { getIdentity } from "../identity";
import { botForm, botTry } from "./botapi";
import { createItem, esc, keyboard, origin, say, sayHtml, sendToContact, webApp, type ItemRow } from "./post";
import { linkOf, processorOnline, type LinkRow } from "./store";
import type { TgCallback } from "./bot";

export * from "./groups";

type Row = Record<string, unknown>;
const now = () => new Date().toISOString();

const answer = (q: TgCallback, text?: string, alert = false) => botTry("answerCallbackQuery", { callback_query_id: q.id, ...(text ? { text: text.slice(0, 200), show_alert: alert } : {}) });
const clearButtons = (link: LinkRow, q: TgCallback, rows: unknown[][] = []) => (q.message ? botTry("editMessageReplyMarkup", { chat_id: link.chatId, message_id: q.message.message_id, reply_markup: keyboard(rows) }) : Promise.resolve(null));

// ---------------------------------------------------------------- linking

export function link(db: Db, userId: string, tgUser: string, chatId: string): void {
  tx(db, () => {
    db.prepare("DELETE FROM tg_links WHERE tg_user = ? AND user_id <> ?").run(tgUser, userId);
    db.prepare(
      `INSERT INTO tg_links (user_id, tg_user, chat_id, linked_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET tg_user = excluded.tg_user, chat_id = excluded.chat_id`,
    ).run(userId, tgUser, chatId, now());
    // Business connections made before the link now belong to this vault.
    db.prepare("UPDATE tg_business SET user_id = ? WHERE tg_user = ?").run(userId, tgUser);
    logRead(db, { appId: "telegram", userId }, "device", "telegram-linked", 1);
  });
}

export const MODE_NAME: Record<LinkRow["mode"], string> = { sealed: "Sealed", phone: "On your phone", node: "Your own node" };

export function linkedText(l: LinkRow): string {
  const mode =
    l.mode === "sealed"
      ? "Everything you send here is sealed to your vault at once. The bot can lock your vault but never open it."
      : l.mode === "phone"
        ? "Your vault opens inside Telegram, on your phone, and what it makes there can be posted back here when you tap."
        : "Your own node answers here around the clock.";
  return [
    "<b>Linked. This chat now belongs to your vault.</b>",
    "",
    `<b>Your mode</b>  ${esc(MODE_NAME[l.mode])}`,
    `${mode} Change it in your vault, under Telegram.`,
    "",
    "<b>Start here</b>",
    "Send anything to keep it",
    "End a message with a question mark to ask your self",
    "Send /help for everything else",
  ].join("\n");
}

export function privacyText(l: LinkRow | null): string {
  return [
    "<b>What this bot can and cannot see</b>",
    "",
    "<b>Not end-to-end encrypted</b>",
    "Telegram bot chats are not end-to-end encrypted. Telegram and this bot's server see what you send here as it arrives.",
    "",
    "<b>Your vault key stays with you</b>",
    "The bot never holds your vault key. Your vault opens only on your own device, or on a node you run yourself.",
    "",
    "<b>Three modes, set in your vault under Telegram</b>",
    "",
    "<b>Sealed.</b> Everything the bot receives for you is sealed to your vault the moment it arrives and kept only sealed. What you send here to keep is deleted from this chat. The bot can lock your vault, but never open it. Answers and drafts stay inside your vault.",
    "",
    "<b>On your phone.</b> The same, and your vault opens inside Telegram, decrypted on your phone. Drafts and answers it makes there are posted here, and replies are sent, when you tap.",
    "",
    "<b>Your own node.</b> A node you run in your own cloud account holds a key for what the bot seals, and answers here around the clock. Sigil does not run it and holds none of its keys.",
    "",
    "<b>What passes through this server</b>",
    "In the clear, without being kept readable: what you send here and what reaches your business chats (sealed at once), what your vault or node asks it to post here, replies it sends for you, and questions an agent asks you.",
    "",
    "<b>Groups</b>",
    "Group catch-up keeps a group's messages sealed for the members who asked, for up to seven days. Group memory keeps them only with every member's yes.",
    "",
    l ? `<i>Your mode now is ${esc(MODE_NAME[l.mode])}.</i>` : "<i>This Telegram account is not linked to a vault.</i>",
  ].join("\n");
}

// ---------------------------------------------------------------- app names in messages

/** How the bot names an app: the owner's own label if they shared one, otherwise when it was connected. Apps' names are encrypted in the vault. */
export function appLabel(db: Db, userId: string, appId: string): string {
  const pref = db.prepare("SELECT label FROM tg_app_prefs WHERE app_id = ? AND user_id = ?").get(appId, userId) as Row | undefined;
  if (pref?.label) return String(pref.label);
  const app = db.prepare("SELECT created_at FROM apps WHERE id = ? AND user_id = ?").get(appId, userId) as Row | undefined;
  const kind = agentOf(db, appId) ? "An agent" : "An app";
  if (!app) return kind;
  return `${kind} connected on ${new Date(String(app.created_at)).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" })}`;
}

// ---------------------------------------------------------------- drafts

function draftRow(db: Db, userId: string, id: string): Row | undefined {
  return db.prepare("SELECT * FROM tg_drafts WHERE id = ? AND user_id = ?").get(id, userId) as Row | undefined;
}

export async function sendDraft(db: Db, link: LinkRow, q: TgCallback, id: string): Promise<void> {
  const d = draftRow(db, link.userId, id);
  if (!d || d.state !== "waiting") return void (await answer(q, "This draft was already handled."));
  if (db.prepare("SELECT 1 FROM users WHERE id = ? AND self_frozen_at IS NOT NULL").get(link.userId)) return void (await answer(q, "Your self is frozen. Unfreeze it in your vault first.", true));
  // The draft's text lives only in its message: what the owner sees is exactly what is sent.
  const text = q.message?.text ?? "";
  if (!text.trim()) return void (await answer(q, "This draft has no text to send.", true));
  try {
    await sendToContact(db, link.userId, { connection: String(d.connection_id), chat: String(d.chat_id), text });
  } catch (err) {
    return void (await answer(q, (err as Error).message, true));
  }
  db.prepare("UPDATE tg_drafts SET state = 'sent' WHERE id = ?").run(id);
  await answer(q, `Sent to ${d.to_name}.`);
  await clearButtons(link, q, [[{ text: `Sent to ${d.to_name}`, callback_data: "nop" }]]);
}

export async function editDraft(db: Db, link: LinkRow, q: TgCallback, id: string): Promise<void> {
  const d = draftRow(db, link.userId, id);
  if (!d || d.state !== "waiting") return void (await answer(q, "This draft was already handled."));
  await answer(q);
  const prompt = await botTry<{ message_id: number }>("sendMessage", {
    chat_id: link.chatId,
    text: `Write the reply as it should go to ${d.to_name}. I send exactly what you write, and your self learns from the change.${DRAFT_WAS}${(q.message?.text ?? "").slice(0, 3000)}`,
    reply_markup: { force_reply: true, input_field_placeholder: `Your reply to ${String(d.to_name).slice(0, 40)}`, selective: true },
  });
  if (prompt) db.prepare("INSERT OR REPLACE INTO tg_waits (user_id, prompt_id, kind, ref, created_at) VALUES (?, ?, 'edit', ?, ?)").run(link.userId, String(prompt.message_id), id, now());
}

const DRAFT_WAS = "\n\nThe draft was:\n";

/** The owner's own version of a draft: sent as written, and the change is sealed for their vault to learn from. The draft comes back from the prompt it answers. */
export async function sendEdited(db: Db, link: LinkRow, id: string, text: string, prompt: string): Promise<void> {
  const d = draftRow(db, link.userId, id);
  if (!d || d.state !== "waiting") return void (await say(link.chatId, "That draft was already handled, so nothing was sent."));
  if (!text) return void (await say(link.chatId, "That reply was empty, so nothing was sent."));
  const at = prompt.indexOf(DRAFT_WAS);
  const original = at >= 0 ? prompt.slice(at + DRAFT_WAS.length) : "";
  try {
    await sendToContact(db, link.userId, { connection: String(d.connection_id), chat: String(d.chat_id), text });
  } catch (err) {
    return void (await say(link.chatId, (err as Error).message));
  }
  db.prepare("UPDATE tg_drafts SET state = 'sent' WHERE id = ?").run(id);
  if (d.message_id) await botTry("editMessageReplyMarkup", { chat_id: link.chatId, message_id: Number(d.message_id), reply_markup: keyboard([[{ text: `Sent your version to ${d.to_name}`.slice(0, 60), callback_data: "nop" }]]) });
  const changed = !!original && original.trim() !== text.trim();
  if (changed) createItem(db, link, { kind: "edit", to: { id: String(d.chat_id), name: String(d.to_name), username: null }, original, edited: text, at: now() });
  await say(link.chatId, `Sent to ${d.to_name}.${changed ? " Your self will learn from your edit." : ""}`);
}

export async function dismissDraft(db: Db, link: LinkRow, q: TgCallback, id: string): Promise<void> {
  db.prepare("UPDATE tg_drafts SET state = 'dismissed' WHERE id = ? AND user_id = ? AND state = 'waiting'").run(id, link.userId);
  await answer(q, "Left for later. Nothing was sent.");
  await clearButtons(link, q);
}

export async function deleteAuto(db: Db, link: LinkRow, q: TgCallback, id: string): Promise<void> {
  const d = draftRow(db, link.userId, id);
  if (!d || !d.sent_id) return void (await answer(q, "That reply is not one the bot can delete."));
  const ok = await botTry("deleteBusinessMessages", { business_connection_id: String(d.connection_id), message_ids: [Number(d.sent_id)] });
  await answer(q, ok ? `Deleted from your chat with ${d.to_name}.` : "Telegram did not let the bot delete it. Delete it yourself in the chat.", !ok);
  if (ok) await clearButtons(link, q, [[{ text: "Deleted", callback_data: "nop" }]]);
}

// ---------------------------------------------------------------- lockdown

export async function askLockdown(_db: Db, link: LinkRow): Promise<void> {
  await say(
    link.chatId,
    [
      "<b>Lockdown revokes every app and agent key of your vault</b>",
      "",
      "Every app and agent key revoked",
      "Every ask link turned off",
      "Your public self taken offline",
      "Every signed-in session ended",
      "Your self frozen, so it answers and acts on nothing until you unfreeze it in your vault",
      "",
      "Nothing is deleted.",
      "",
      "<b>Lock everything now?</b>",
    ].join("\n"),
    { parse_mode: "HTML", reply_markup: keyboard([[{ text: "Lock everything now", callback_data: "lk:y" }], [{ text: "Cancel", callback_data: "lk:n" }]]) },
  );
}

export interface LockdownReport {
  apps: number;
  links: number;
  publicSelf: boolean;
  sessions: number;
  at: string;
  wallet: string | null;
}

/** Everything the server can do to lock a vault on its own: no key is needed to take access away. */
export function lockdown(db: Db, userId: string, by = "telegram"): LockdownReport {
  const at = now();
  const apps = (db.prepare("SELECT id FROM apps WHERE user_id = ? AND revoked_at IS NULL").all(userId) as Row[]).map((r) => String(r.id));
  for (const id of apps) revokeApp(db, userId, id);
  return tx(db, () => {
    const links = Number(db.prepare("UPDATE ask_links SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").run(at, userId).changes);
    db.prepare("DELETE FROM ask_questions WHERE link_id IN (SELECT id FROM ask_links WHERE user_id = ?) AND answered_at IS NULL").run(userId);
    const publicSelf = Number(db.prepare("UPDATE public_selves SET enabled = 0, updated_at = ? WHERE user_id = ? AND enabled = 1").run(at, userId).changes) > 0;
    const sessions = Number(db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId).changes);
    db.prepare("UPDATE users SET self_frozen_at = ? WHERE id = ?").run(at, userId);
    logRead(db, { appId: by, userId }, "device", "lockdown", apps.length + links + sessions);
    let wallet: string | null = null;
    const st = getIdentity(db, userId)?.statement;
    if (st) {
      try {
        const w = (JSON.parse(st) as { body?: { wallet?: unknown } }).body?.wallet;
        wallet = typeof w === "string" && /^0x[0-9a-fA-F]{40}$/.test(w) ? w : null;
      } catch {
        wallet = null;
      }
    }
    return { apps: apps.length, links, publicSelf, sessions, at, wallet };
  });
}

export function unfreeze(db: Db, userId: string): void {
  db.prepare("UPDATE users SET self_frozen_at = NULL WHERE id = ?").run(userId);
  logRead(db, { appId: "vault", userId }, "device", "unfrozen", 1);
}

export function frozenAt(db: Db, userId: string): string | null {
  const r = db.prepare("SELECT self_frozen_at FROM users WHERE id = ?").get(userId) as Row | undefined;
  return r?.self_frozen_at ? String(r.self_frozen_at) : null;
}

export async function lockdownAnswer(db: Db, link: LinkRow, q: TgCallback, yes: boolean): Promise<void> {
  await clearButtons(link, q);
  if (!yes) return void (await answer(q, "Nothing was changed."));
  const r = lockdown(db, link.userId);
  await answer(q, "Locked down.");
  const lines = [
    `<b>Locked down at ${r.at.slice(11, 16)} UTC.</b>`,
    `${r.apps} app and agent ${r.apps === 1 ? "key" : "keys"} revoked`,
    `${r.links} ask ${r.links === 1 ? "link" : "links"} turned off`,
    r.publicSelf ? "Your public self is offline" : "You have no public self online",
    `${r.sessions} signed-in ${r.sessions === 1 ? "session" : "sessions"} ended`,
    "Your self is frozen and answers and acts on nothing",
    "",
  ];
  if (r.wallet) lines.push("<b>Your self's wallet</b>", "It is on chain, and the bot cannot freeze it. Only your own wallet can sign that. Tap below to sign the freeze from your wallet.");
  else lines.push("Your self has no wallet on chain, so there is nothing to freeze there.");
  lines.push("", "<i>Unfreeze in your vault, under Telegram, when you are ready. The bot can lock, but it cannot unfreeze anything.</i>");
  await sayHtml(link.chatId, lines.join("\n"), r.wallet ? { reply_markup: keyboard([[webApp("Freeze the wallet on chain", "freeze")]]) } : {});
}

// ---------------------------------------------------------------- the read log and its seals

const KIND_WORDS: Record<string, string> = {
  read: "read",
  index: "looked through",
  folders: "listed the folders of",
  propose: "suggested",
  ask: "answered as your self from",
  protected: "asked to read a protected folder of",
  remember: "remembered in",
  forget: "forgot in",
  capture: "kept",
  injection: "caught hidden instructions in",
};

function logLine(db: Db, userId: string, e: { appId: string; kind: string; count: number; at: string; memoryId: string | null }): string {
  const who = e.appId === "vault" ? "You" : e.appId === "telegram" ? "This bot" : e.appId === "immune" ? "The immune system" : appLabel(db, userId, e.appId);
  const what = KIND_WORDS[e.kind] ?? e.kind;
  const n = e.kind === "read" || e.kind === "index" ? ` ${e.count} ${e.count === 1 ? "memory" : "memories"}` : e.count > 1 ? ` (${e.count})` : "";
  return `${e.at.slice(11, 16)} ${who} ${what}${n}`;
}

export async function showLog(db: Db, link: LinkRow): Promise<void> {
  const entries = listLog(db, link.userId, 12);
  const lines = entries.length ? ["Your read log, newest first (UTC):", ...entries.map((e) => logLine(db, link.userId, e))] : ["Your read log is empty."];
  await say(link.chatId, lines.join("\n"), { reply_markup: keyboard([[link.liveLog ? { text: "Stop following", callback_data: "lg:off" } : { text: "Follow it live", callback_data: "lg:on" }], [webApp("Open the full log", "log")]]) });
}

export async function followLog(db: Db, link: LinkRow, q: TgCallback, on: boolean): Promise<void> {
  db.prepare("UPDATE tg_links SET live_log = ?, log_after = ? WHERE user_id = ?").run(on ? 1 : 0, now(), link.userId);
  await answer(q, on ? "Following your read log here." : "Stopped following.");
  await clearButtons(link, q, [[on ? { text: "Stop following", callback_data: "lg:off" } : { text: "Follow it live", callback_data: "lg:on" }]]);
}

/** New lines of the log for owners who follow it, a few at a time. */
export async function liveLogTick(db: Db): Promise<void> {
  const follow = (db.prepare("SELECT user_id, chat_id, log_after FROM tg_links WHERE live_log = 1").all() as Row[]);
  for (const f of follow) {
    const after = String(f.log_after ?? now());
    const rows = db.prepare("SELECT app_id, kind, count, at, memory_id FROM read_log WHERE user_id = ? AND at > ? AND app_id <> 'telegram' ORDER BY at LIMIT 20").all(String(f.user_id), after) as Row[];
    if (!rows.length) continue;
    db.prepare("UPDATE tg_links SET log_after = ? WHERE user_id = ?").run(String(rows[rows.length - 1].at), String(f.user_id));
    await say(String(f.chat_id), rows.map((r) => logLine(db, String(f.user_id), { appId: String(r.app_id), kind: String(r.kind), count: Number(r.count), at: String(r.at), memoryId: r.memory_id == null ? null : String(r.memory_id) })).join("\n"));
  }
}

/** The latest sealed hour with lines of this vault, checked here: every line's proof leads to the root this node published. */
export function checkLatestSeal(db: Db, userId: string): { hour: number; root: string; lines: number; ok: number } | null {
  const r = db.prepare("SELECT hour FROM read_log WHERE user_id = ? AND sealed = 1 ORDER BY hour DESC LIMIT 1").get(userId) as Row | undefined;
  if (!r) return null;
  const hour = Number(r.hour);
  const seal = getSeal(db, hour);
  if (!seal) return null;
  const entries = listLog(db, userId, 5000).filter((e) => e.hour === hour && e.sealed);
  let ok = 0;
  for (const e of entries) {
    const p = proofFor(db, e);
    if (p && verifyProof(fromHex32(seal.root), fromHex32(e.leaf), p.proof.map((x) => fromHex32(x)))) ok++;
  }
  return { hour, root: seal.root, lines: entries.length, ok };
}

export async function verify(db: Db, link: LinkRow): Promise<void> {
  const { serverConfig } = await import("../config");
  const c = checkLatestSeal(db, link.userId);
  if (!c) return void (await say(link.chatId, "None of your read log is sealed yet. Each hour is sealed once it is over."));
  const start = new Date(c.hour * serverConfig.sealSeconds * 1000).toISOString();
  const lines = [
    `Checked here, against the seal this node published for ${start.slice(0, 10)} ${start.slice(11, 16)} UTC:`,
    `Root ${c.root.slice(0, 18)}...${c.root.slice(-6)}`,
    `${c.ok} of your ${c.lines} ${c.lines === 1 ? "line" : "lines"} in it lead to that root.`,
    "",
    "To check it in your own browser, without trusting this bot, open the seal there.",
  ];
  await say(link.chatId, lines.join("\n"), { reply_markup: keyboard([[{ text: "Open the seal", url: `${origin()}/seals` }]]) });
}

// ---------------------------------------------------------------- the emergency card

/** The vault sent its card's link and code here: the message is pinned, and only its number is kept. */
export async function keepEmergencyMessage(db: Db, link: LinkRow, photo: string, caption: string): Promise<void> {
  const bytes = Buffer.from(photo, "base64");
  const form = new FormData();
  form.set("chat_id", link.chatId);
  form.set("caption", caption.slice(0, 1000));
  form.set("photo", new Blob([bytes], { type: "image/png" }), "emergency-card.png");
  let sent: { message_id: number };
  try {
    sent = await botForm<{ message_id: number }>("sendPhoto", form);
  } catch {
    throw new HttpError(502, "Telegram did not take the card. Try again.", "telegram");
  }
  const body = { result: sent };
  await botTry("pinChatMessage", { chat_id: link.chatId, message_id: body.result.message_id, disable_notification: true });
  db.prepare("UPDATE tg_links SET emergency_message = ? WHERE user_id = ?").run(String(body.result.message_id), link.userId);
}

export async function emergency(db: Db, link: LinkRow): Promise<void> {
  if (link.emergencyMessage) {
    const copied = await botTry("copyMessage", { chat_id: link.chatId, from_chat_id: link.chatId, message_id: Number(link.emergencyMessage) });
    if (copied) return;
  }
  await say(link.chatId, "No medical card was sent here yet. Open Emergency in your vault and tap Send to Telegram: the card's code is made on your device and comes here as a picture, pinned in this chat.", {
    reply_markup: keyboard([[webApp("Open Emergency", "emergency")]]),
  });
}

// ---------------------------------------------------------------- proofs

function publishedProofs(db: Db, userId: string): { id: string; claim: string }[] {
  return (db.prepare("SELECT id, published FROM disclosures WHERE user_id = ? AND published IS NOT NULL ORDER BY created_at DESC LIMIT 20").all(userId) as Row[]).flatMap((r) => {
    try {
      return [{ id: String(r.id), claim: describeDisclosure(parseDisclosure(String(r.published))) }];
    } catch {
      return [];
    }
  });
}

export async function prove(db: Db, link: LinkRow): Promise<void> {
  const proofs = publishedProofs(db, link.userId);
  const rows: unknown[][] = proofs.slice(0, 8).map((p) => [{ text: `Share: ${p.claim}`.slice(0, 60), switch_inline_query: `proof ${p.id}` }]);
  rows.push([webApp("Make a new proof", "proof")]);
  const text = proofs.length
    ? "Your shared proofs. Tap one to send it into any chat; whoever opens it checks it in their browser and sees only the claim, never the data behind it."
    : "You have not shared a proof yet. Make one in your vault: a date, an age, a number or one of a list can be proved with zero knowledge, so the value itself never leaves your phone.";
  await say(link.chatId, text, { reply_markup: keyboard(rows) });
}

export function proofResults(db: Db, link: LinkRow, filter: string) {
  const f = filter.trim();
  return publishedProofs(db, link.userId)
    .filter((p) => !f || p.id === f || p.claim.toLowerCase().includes(f.toLowerCase()))
    .slice(0, 10)
    .map((p) => ({
      type: "article",
      id: `p${p.id}`.slice(0, 64),
      title: `Proof: ${p.claim}`.slice(0, 120),
      description: "Checked in the browser of whoever opens it. The data behind it stays hidden.",
      input_message_content: { message_text: `${p.claim}\n\nProved with Sigil. Check it here: ${origin()}/verify?proof=${p.id}`, link_preview_options: { is_disabled: true } },
    }));
}

// ---------------------------------------------------------------- what waits for the owner

export function waitingCounts(db: Db, userId: string) {
  const acts = Number((db.prepare("SELECT COUNT(*) AS n FROM acts WHERE user_id = ? AND state = 'waiting'").get(userId) as Row).n);
  const drafts = Number((db.prepare("SELECT COUNT(*) AS n FROM drafts WHERE user_id = ? AND state = 'waiting'").get(userId) as Row).n);
  const access = Number((db.prepare("SELECT COUNT(*) AS n FROM access_requests WHERE user_id = ? AND state = 'pending'").get(userId) as Row).n);
  const tgDrafts = Number((db.prepare("SELECT COUNT(*) AS n FROM tg_drafts WHERE user_id = ? AND state = 'waiting'").get(userId) as Row).n);
  return { acts, drafts, access, tgDrafts };
}

export async function waiting(db: Db, link: LinkRow): Promise<void> {
  const w = waitingCounts(db, link.userId);
  const parts: string[] = [];
  if (w.acts) parts.push(`${w.acts} ${w.acts === 1 ? "step an app asks about" : "steps apps ask about"}`);
  if (w.drafts) parts.push(`${w.drafts} ${w.drafts === 1 ? "draft or payment" : "drafts and payments"} in Work`);
  if (w.access) parts.push(`${w.access} ${w.access === 1 ? "request" : "requests"} to read a protected folder`);
  if (w.tgDrafts) parts.push(`${w.tgDrafts} Telegram ${w.tgDrafts === 1 ? "draft" : "drafts"} above in this chat`);
  if (!parts.length) return void (await say(link.chatId, "Nothing waits for your yes."));
  await say(link.chatId, `Waiting for your yes: ${parts.join(", ")}. Your yes is given in your vault: the server cannot say yes for you.`, { reply_markup: keyboard([[webApp("Open Work", "work")], ...(w.access ? [[webApp("Open Inbox", "inbox")]] : [])]) });
}

// ---------------------------------------------------------------- routines and the owner's node

export const ROUTINE_LIMITS = { none: 3, bearer: 10, keeper: 25, warden: 50 } as const;

export async function routines(db: Db, link: LinkRow): Promise<void> {
  const { nextRun, scheduleWords } = await import("@sigil/core");
  type Timing = { id: string; schedule: Parameters<typeof nextRun>[0]; action: string; on: boolean };
  const list = (link.routines as Timing[]).filter((r) => r.on);
  const limit = ROUTINE_LIMITS[tierOf(db, link.userId) ?? "none"];
  if (!list.length) return void (await say(link.chatId, `You have no routines yet. Write one in plain words in your vault, under Telegram, such as "every weekday at 8:30 send me my day". You can keep ${limit}.`, { reply_markup: keyboard([[webApp("Write a routine", "routines")]]) }));
  const next = list.map((r) => ({ r, at: nextRun(r.schedule, new Date()) })).sort((a, b) => a.at.getTime() - b.at.getTime());
  const lines = [`You have ${list.length} ${list.length === 1 ? "routine" : "routines"} (you can keep ${limit}). What each one says stays in your vault; the bot knows only when they run.`, ""];
  for (const { r, at } of next.slice(0, 10)) lines.push(`- ${scheduleWords(r.schedule)}, next ${at.toISOString().slice(0, 16).replace("T", " ")} UTC`);
  await say(link.chatId, lines.join("\n"), { reply_markup: keyboard([[webApp("Edit routines", "routines")]]) });
}

export async function nodeStatus(db: Db, link: LinkRow): Promise<void> {
  if (!link.nodeAppId) return void (await say(link.chatId, "You do not run a node of your own yet. With one, your self answers here around the clock from your own cloud account, and Sigil holds none of its keys. Set it up in your vault, under Telegram.", { reply_markup: keyboard([[webApp("Set up my node", "node")]]) }));
  const seen = link.nodeSeenAt ? Math.round((Date.now() - Date.parse(link.nodeSeenAt)) / 1000) : null;
  const online = processorOnline(link) === "node";
  await say(link.chatId, online ? `Your node is online. It last checked in ${seen} seconds ago.` : seen === null ? "Your node has not checked in yet. Start it in your cloud account with the key your vault gave you." : `Your node is offline. It last checked in ${Math.round(seen / 60)} minutes ago.`);
}

// ---------------------------------------------------------------- agents asking their owner

export const ASK_LIMITS = { none: 3, bearer: 10, keeper: 25, warden: 50 } as const;
export const ASK_MINUTES = 24 * 60;

/** An agent's question, posted in the owner's chat. The question is not kept; the answer is kept only sealed to the agent's one-time key. */
export async function askOwner(db: Db, auth: AppAuth, input: { question: string; options: string[]; replyKey: string }): Promise<{ id: string; expiresAt: string }> {
  const link = linkOf(db, auth.userId);
  if (!link) throw new HttpError(409, "The owner has not linked Telegram to their vault.", "no_telegram");
  if (frozenAt(db, auth.userId)) throw new HttpError(423, "The owner's self is frozen.", "frozen");
  const pref = db.prepare("SELECT asks FROM tg_app_prefs WHERE app_id = ?").get(auth.appId) as Row | undefined;
  if (pref && Number(pref.asks) !== 1) throw new HttpError(403, "The owner turned off questions in Telegram for this app.", "asks_off");
  const limit = ASK_LIMITS[tierOf(db, auth.userId) ?? "none"];
  const askers = (db.prepare("SELECT DISTINCT app_id FROM tg_asks WHERE user_id = ? AND created_at > ?").all(auth.userId, new Date(Date.now() - 30 * 86_400_000).toISOString()) as Row[]).map((r) => String(r.app_id));
  if (!askers.includes(auth.appId) && askers.length >= limit) throw new HttpError(403, `The owner's plan lets ${limit} apps ask in Telegram; holders can let more.`, "asks_limit");
  const open = Number((db.prepare("SELECT COUNT(*) AS n FROM tg_asks WHERE app_id = ? AND state = 'waiting'").get(auth.appId) as Row).n);
  if (open >= 5) throw new HttpError(429, "This app already has five questions waiting for the owner.", "queue_full");
  const id = randomId();
  const expiresAt = new Date(Date.now() + ASK_MINUTES * 60_000).toISOString();
  const label = appLabel(db, auth.userId, auth.appId);
  const options = input.options.map((o) => o.replace(/\s+/g, " ").trim().slice(0, 60)).filter(Boolean).slice(0, 4);
  const rows: unknown[][] = options.map((o, i) => [{ text: o, callback_data: `ao:${id}:${i}` }]);
  rows.push([{ text: "Answer in words", callback_data: `aw:${id}` }]);
  db.prepare("INSERT INTO tg_asks (id, user_id, app_id, reply_key, options, state, created_at, expires_at) VALUES (?, ?, ?, ?, ?, 'waiting', ?, ?)").run(id, auth.userId, auth.appId, input.replyKey, JSON.stringify(options), now(), expiresAt);
  const msg = await say(link.chatId, `${label} asks you:\n\n${input.question.slice(0, 3000)}`, { reply_markup: keyboard(rows) });
  if (!msg) {
    db.prepare("DELETE FROM tg_asks WHERE id = ?").run(id);
    throw new HttpError(502, "Telegram did not take the question. Try again.", "telegram");
  }
  db.prepare("UPDATE tg_asks SET message_id = ? WHERE id = ?").run(msg, id);
  logRead(db, auth, "ask", `owner-${id}`, 1);
  return { id, expiresAt };
}

function keepAnswer(db: Db, ask: Row, text: string): void {
  const sealed = sealJson(decodeBoxPublicKey(String(ask.reply_key)), { v: 1, text, at: now() }, `sigil:tg-ask:${ask.id}`);
  db.prepare("UPDATE tg_asks SET state = 'answered', answer = ? WHERE id = ? AND state = 'waiting'").run(sealed, String(ask.id));
}

async function closeAsk(db: Db, link: LinkRow, ask: Row, text: string): Promise<void> {
  if (!ask.message_id) return;
  await botTry("editMessageReplyMarkup", { chat_id: link.chatId, message_id: Number(ask.message_id), reply_markup: keyboard([[{ text: `You answered: ${text}`.slice(0, 60), callback_data: "nop" }]]) });
}

function askRow(db: Db, userId: string, id: string): Row | undefined {
  return db.prepare("SELECT * FROM tg_asks WHERE id = ? AND user_id = ?").get(id, userId) as Row | undefined;
}

export async function answerAskOption(db: Db, link: LinkRow, q: TgCallback, id: string, n: number): Promise<void> {
  const a = askRow(db, link.userId, id);
  if (!a || a.state !== "waiting" || Date.parse(String(a.expires_at)) < Date.now()) return void (await answer(q, "This question is closed."));
  const options = JSON.parse(String(a.options)) as string[];
  const text = options[n];
  if (text === undefined) return void (await answer(q));
  keepAnswer(db, a, text);
  await answer(q, "Sent to the app.");
  await closeAsk(db, link, a, text);
}

export async function answerAskInWords(db: Db, link: LinkRow, q: TgCallback, id: string): Promise<void> {
  const a = askRow(db, link.userId, id);
  if (!a || a.state !== "waiting") return void (await answer(q, "This question is closed."));
  await answer(q);
  const prompt = await botTry<{ message_id: number }>("sendMessage", { chat_id: link.chatId, text: `Write your answer for ${appLabel(db, link.userId, String(a.app_id))}.`, reply_markup: { force_reply: true, input_field_placeholder: "Your answer", selective: true } });
  if (prompt) db.prepare("INSERT OR REPLACE INTO tg_waits (user_id, prompt_id, kind, ref, created_at) VALUES (?, ?, 'ask', ?, ?)").run(link.userId, String(prompt.message_id), id, now());
}

export async function answerAsk(db: Db, link: LinkRow, id: string, text: string): Promise<void> {
  const a = askRow(db, link.userId, id);
  if (!a || a.state !== "waiting") return void (await say(link.chatId, "That question was already closed, so your answer was not sent."));
  keepAnswer(db, a, text.slice(0, 4000));
  await closeAsk(db, link, a, text);
  await say(link.chatId, `Sent your answer to ${appLabel(db, link.userId, String(a.app_id))}.`);
}

export function askStatus(db: Db, auth: AppAuth, id: string): { state: "waiting" | "answered" | "expired"; answer: string | null } {
  const a = db.prepare("SELECT * FROM tg_asks WHERE id = ? AND app_id = ?").get(id, auth.appId) as Row | undefined;
  if (!a) throw new HttpError(404, "That question was not found.", "not_found");
  if (a.state === "waiting" && Date.parse(String(a.expires_at)) < Date.now()) {
    db.prepare("UPDATE tg_asks SET state = 'expired' WHERE id = ?").run(id);
    return { state: "expired", answer: null };
  }
  if (a.state === "answered") {
    // Picked up once: the sealed answer is not kept after the app has it.
    db.prepare("DELETE FROM tg_asks WHERE id = ?").run(id);
    logRead(db, auth, "ask", `owner-answered-${id}`, 1);
    return { state: "answered", answer: String(a.answer) };
  }
  return { state: String(a.state) as "waiting" | "expired", answer: null };
}

// ---------------------------------------------------------------- agents: pins, rollbacks, problems

export async function notifyAgent(db: Db, auth: AppAuth, event: { kind: "pin"; version: number } | { kind: "rollback"; version: number } | { kind: "problem"; text: string }): Promise<void> {
  const link = linkOf(db, auth.userId);
  if (!link || !link.alerts) return;
  const label = appLabel(db, auth.userId, auth.appId);
  if (event.kind === "pin") {
    await say(link.chatId, `${label} pinned version ${event.version} of its memory.`, { reply_markup: keyboard([[{ text: `Restore version ${event.version}`, callback_data: `rs:${auth.appId}:${event.version}` }]]) });
  } else if (event.kind === "rollback") {
    await say(link.chatId, `${label} read back version ${event.version} of its memory, an earlier state of what it remembered.`, { reply_markup: keyboard([[{ text: `Restore version ${event.version}`, callback_data: `rs:${auth.appId}:${event.version}` }]]) });
  } else {
    await say(link.chatId, `A problem with ${label}: ${event.text}`, { reply_markup: keyboard([[{ text: `Revoke it`, callback_data: `rv:${auth.appId}` }]]) });
  }
}

export async function askRestore(db: Db, link: LinkRow, q: TgCallback, appId: string, version: number): Promise<void> {
  if (!agentOf(db, appId) || !Number.isInteger(version)) return void (await answer(q, "That agent is gone."));
  await answer(q);
  await say(link.chatId, `Restore ${appLabel(db, link.userId, appId)}'s memory to version ${version}? What it remembered after that is put away, and version ${version} comes back exactly as it was. The versions in between are kept.`, {
    reply_markup: keyboard([[{ text: "Restore now", callback_data: `rS:${appId}:${version}` }], [{ text: "Cancel", callback_data: "no" }]]),
  });
}

/** Puts an agent's own folder back as it was at a version: the same envelopes, so no key is needed and nothing is read. */
export function restoreAgentFolder(db: Db, userId: string, appId: string, version: number): { version: number; restored: number; removed: number } {
  const agent = agentOf(db, appId);
  if (!agent || agent.userId !== userId) throw new HttpError(404, "That agent was not found.", "not_found");
  const folderId = agent.homeFolderId;
  const newest = folderVersion(db, userId, folderId);
  if (version < 0 || version > newest) throw new HttpError(400, "There is no such version.", "invalid");
  const then = memoriesAt(db, userId, folderId, version);
  return tx(db, () => {
    const keep = new Set(then.map((m) => m.id));
    const nowRows = db.prepare("SELECT id FROM memories WHERE user_id = ? AND folder_id = ?").all(userId, folderId) as Row[];
    let removed = 0;
    for (const r of nowRows) if (!keep.has(String(r.id))) removed += Number(db.prepare("DELETE FROM memories WHERE user_id = ? AND id = ?").run(userId, String(r.id)).changes);
    let restored = 0;
    const at = now();
    for (const m of then) {
      const cur = db.prepare("SELECT head, body FROM memories WHERE user_id = ? AND id = ?").get(userId, m.id) as Row | undefined;
      if (cur && cur.head === m.head && cur.body === m.body) continue;
      if (cur) db.prepare("UPDATE memories SET head = ?, body = ?, size = ?, updated_at = ? WHERE user_id = ? AND id = ?").run(m.head, m.body, m.head.length + m.body.length, at, userId, m.id);
      else db.prepare("INSERT INTO memories (user_id, id, folder_id, head, body, size, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(userId, m.id, folderId, m.head, m.body, m.head.length + m.body.length, m.updatedAt, at);
      restored++;
    }
    logRead(db, { appId: "telegram", userId }, "remember", `restored-${appId}-${version}`, restored + removed);
    return { version: folderVersion(db, userId, folderId), restored, removed };
  });
}

export async function restore(db: Db, link: LinkRow, q: TgCallback, appId: string, version: number): Promise<void> {
  await clearButtons(link, q);
  try {
    const r = restoreAgentFolder(db, link.userId, appId, version);
    await answer(q, "Restored.");
    await say(link.chatId, `Restored to version ${version}: ${r.restored} ${r.restored === 1 ? "memory" : "memories"} brought back, ${r.removed} put away. That is now version ${r.version}, and every version in between is kept.`);
  } catch (err) {
    await answer(q, (err as Error).message, true);
  }
}

// ---------------------------------------------------------------- unusual reads

export async function revokeFromAlert(db: Db, link: LinkRow, q: TgCallback, appId: string): Promise<void> {
  try {
    revokeApp(db, link.userId, appId);
  } catch {
    return void (await answer(q, "That app was already gone."));
  }
  logRead(db, { appId: "telegram", userId: link.userId }, "device", `revoked-${appId}`, 1);
  await answer(q, "Revoked.");
  await clearButtons(link, q, [[{ text: "Revoked", callback_data: "nop" }]]);
  await say(link.chatId, `${appLabel(db, link.userId, appId)} is revoked. Its key stopped working with the very next request.`);
}

export async function thatWasMe(db: Db, link: LinkRow, q: TgCallback, appId: string): Promise<void> {
  const since = new Date(Date.now() - 600_000).toISOString();
  const n = Number((db.prepare("SELECT COALESCE(SUM(count), 0) AS n FROM read_log WHERE app_id = ? AND kind IN ('read', 'index') AND at > ?").get(appId, since) as Row).n);
  db.prepare("UPDATE tg_app_prefs SET usual = MAX(usual, ?) WHERE app_id = ? AND user_id = ?").run(n, appId, link.userId);
  await answer(q, "Noted. Reads like these will not raise an alert again.");
  await clearButtons(link, q);
}

export type { ItemRow, ItemResult };
