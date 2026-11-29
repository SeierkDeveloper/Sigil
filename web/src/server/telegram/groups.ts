// The bot in groups: catch-up for members who ask for it, a group's shared
// memory with every member's yes, sealed agreements and meetings of selves
// asked for by replying to someone's message, and questions to a public self.
//
// A group's messages are never kept for anyone who did not ask: only for a
// member who turned catch-up on (sealed to that member's Telegram key, for up
// to seven days, deleted once they caught up), and for a group whose members
// all said yes to a shared memory (sealed to the member who started it, whose
// vault writes them into the shared memory, readable by its members only).

import { newAskSession, openAskMessage, randomId, sealAskMessage, sealItem, type PublicReply } from "@sigil/core";
import { tx, type Db } from "../db";
import { HttpError } from "../store";
import { tierOf } from "../holders";
import { getBoxKey } from "../inbox";
import { askPublic, publicPage, publicQuestionStatus, visitorOf } from "../public";
import { botTry } from "./botapi";
import { tgConfig } from "./config";
import { createItem, keyboard, say, webApp } from "./post";
import { linkByTelegram, linkOf, type LinkRow } from "./store";
import type { TgCallback, TgChat, TgMessage, TgUser } from "./bot";

type Row = Record<string, unknown>;
const now = () => new Date().toISOString();
const nameOf = (u: TgUser) => [u.first_name, u.last_name].filter(Boolean).join(" ").trim() || "Someone";

function command(text: string | undefined): { name: string; arg: string } | null {
  const m = /^\/([a-z_]{1,32})(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i.exec((text ?? "").trim());
  if (!m) return null;
  if (m[2] && tgConfig.username && m[2].toLowerCase() !== tgConfig.username.toLowerCase()) return null;
  return { name: m[1].toLowerCase(), arg: (m[3] ?? "").trim() };
}

const CATCHUP_MAX = 2000;

export async function onGroupMessage(db: Db, m: TgMessage): Promise<void> {
  const chat = String(m.chat.id);
  const cmd = command(m.text);
  if (cmd) {
    switch (cmd.name) {
      case "catchup":
        return catchupInGroup(db, m);
      case "seal":
        return sealInGroup(db, m);
      case "meet":
        return meetInGroup(db, m, cmd.arg);
      case "groupmemory":
        return groupMemory(db, m, cmd.arg);
      case "ask":
        if (/^@[a-z0-9_-]{3,30}\b/i.test(cmd.arg)) return askPublicSelf(db, chat, cmd.arg, m.message_id);
        return void (await say(chat, "In a group I answer questions to a public self: /ask @handle and your question. Ask your own self in your private chat with me.", { reply_to_message_id: m.message_id }));
      case "privacy":
        return void (await say(chat, "This bot keeps a group's messages only for members who turned catch-up on (sealed, for up to seven days), and for a shared memory only after every member said yes. Telegram bot chats are not end-to-end encrypted. Open a private chat with me and send /privacy for the whole of it."));
      default:
        return;
    }
  }
  if (m.new_chat_members?.length) return membersJoined(db, m);
  const text = (m.text ?? m.caption ?? "").trim();
  if (!text || !m.from) return;
  const at = new Date(m.date * 1000).toISOString();
  const title = m.chat.title ?? "A group";
  const subs = db.prepare("SELECT user_id FROM tg_catchup WHERE chat_id = ?").all(chat) as Row[];
  for (const s of subs) {
    const link = linkOf(db, String(s.user_id));
    if (!link || !link.publicKey || link.tgUser === String(m.from.id)) continue;
    const kept = Number((db.prepare("SELECT COUNT(*) AS n FROM tg_items WHERE user_id = ? AND chat = ? AND kind = 'group'").get(link.userId, chat) as Row).n);
    if (kept >= CATCHUP_MAX) db.prepare("DELETE FROM tg_items WHERE id IN (SELECT id FROM tg_items WHERE user_id = ? AND chat = ? AND kind = 'group' ORDER BY created_at LIMIT 100)").run(link.userId, chat);
    const forMe = String(m.reply_to_message?.from?.id ?? "") === link.tgUser || (m.entities ?? []).some((e) => e.type === "text_mention" && String(e.user?.id) === link.tgUser);
    createItem(db, link, { kind: "group", chat: title, from: { id: String(m.from.id), name: nameOf(m.from), username: m.from.username ?? null }, text: text.slice(0, 4000), at, forMe, replyTo: m.reply_to_message ? String(m.reply_to_message.message_id) : null }, { chat });
  }
  const g = db.prepare("SELECT user_id, state FROM tg_gmem WHERE chat_id = ?").get(chat) as Row | undefined;
  if (g && g.state === "on") {
    const link = linkOf(db, String(g.user_id));
    if (link?.publicKey) createItem(db, link, { kind: "gmem", chat: title, from: { id: String(m.from.id), name: nameOf(m.from), username: m.from.username ?? null }, text: text.slice(0, 4000), at, forMe: false, replyTo: null }, { chat });
  }
}

// ---------------------------------------------------------------- catch-up

async function catchupInGroup(db: Db, m: TgMessage): Promise<void> {
  const chat = String(m.chat.id);
  const link = m.from ? linkByTelegram(db, String(m.from.id)) : null;
  if (!link) return void (await say(chat, "Catch-up works for members who linked a Sigil vault to this bot. Open a private chat with me to link yours.", { reply_to_message_id: m.message_id }));
  const sub = db.prepare("SELECT since FROM tg_catchup WHERE user_id = ? AND chat_id = ?").get(link.userId, chat) as Row | undefined;
  if (!sub) {
    db.prepare("INSERT INTO tg_catchup (user_id, chat_id, since, title) VALUES (?, ?, ?, ?)").run(link.userId, chat, now(), (m.chat.title ?? "A group").slice(0, 120));
    await say(chat, `${nameOf(m.from!)} turned on catch-up. From now on this bot keeps this group's messages for them, sealed so only their own vault can read them, for up to seven days, and deletes them once they caught up. They can turn it off in their vault. Send /privacy for more.`);
    await say(link.chatId, `Catch-up is on for ${m.chat.title ?? "this group"}. Type /catchup there, or here, whenever you want to know what you missed.`);
    return;
  }
  await requestCatchup(db, link, chat, m.chat.title ?? "A group");
  await say(chat, "Sent to you in private.", { reply_to_message_id: m.message_id });
}

async function requestCatchup(db: Db, link: LinkRow, chat: string, title: string): Promise<void> {
  const kept = Number((db.prepare("SELECT COUNT(*) AS n FROM tg_items WHERE user_id = ? AND chat = ? AND kind = 'group'").get(link.userId, chat) as Row).n);
  if (!kept) return void (await say(link.chatId, `Nothing new in ${title} since you last caught up.`));
  createItem(db, link, { kind: "catchup", chat: title, at: now() }, { chat });
  const { postDueCards } = await import("./post");
  await postDueCards(db);
}

export async function catchupList(db: Db, link: LinkRow): Promise<void> {
  const rows = db.prepare("SELECT c.chat_id, c.title, (SELECT COUNT(*) FROM tg_items i WHERE i.user_id = c.user_id AND i.chat = c.chat_id AND i.kind = 'group') AS n FROM tg_catchup c WHERE c.user_id = ? ORDER BY c.since").all(link.userId) as Row[];
  if (!rows.length) return void (await say(link.chatId, "Catch-up is not on in any group. Add me to a group and type /catchup there to turn it on for you."));
  await say(link.chatId, "Which group?", { reply_markup: keyboard(rows.map((r) => [{ text: `${String(r.title ?? "A group")} (${Number(r.n)} new)`.slice(0, 60), callback_data: `cu:${String(r.chat_id)}` }])) });
}

export async function catchupNow(db: Db, link: LinkRow, q: TgCallback, chat: string): Promise<void> {
  const r = db.prepare("SELECT title FROM tg_catchup WHERE user_id = ? AND chat_id = ?").get(link.userId, chat) as Row | undefined;
  await botTry("answerCallbackQuery", { callback_query_id: q.id });
  if (!r) return void (await say(link.chatId, "Catch-up is off for that group."));
  await requestCatchup(db, link, chat, String(r.title ?? "A group"));
}

// ---------------------------------------------------------------- the bot joins or leaves

export async function onMembership(db: Db, chat: TgChat, member: { status: string; user: TgUser }): Promise<void> {
  if (!tgConfig.username || member.user.username?.toLowerCase() !== tgConfig.username.toLowerCase()) return;
  const id = String(chat.id);
  if (member.status === "left" || member.status === "kicked") {
    // Removed from a group: nothing more is kept for it, and what was kept goes.
    tx(db, () => {
      db.prepare("DELETE FROM tg_items WHERE chat = ? AND kind IN ('group', 'gmem')").run(id);
      db.prepare("DELETE FROM tg_catchup WHERE chat_id = ?").run(id);
      db.prepare("DELETE FROM tg_gmem WHERE chat_id = ?").run(id);
    });
    return;
  }
  if (member.status === "member" || member.status === "administrator") {
    await say(id, "Hello. I keep nothing from this group unless a member asks: /catchup keeps its messages sealed for that member to catch up on, and /groupmemory asks every member before a shared history is kept. Send /privacy for what I can and cannot see.");
  }
}

// ---------------------------------------------------------------- a group's shared memory

async function memberCount(chat: string): Promise<number> {
  const n = await botTry<number>("getChatMemberCount", { chat_id: chat });
  return Math.max(1, (n ?? 2) - 1);
}

async function groupMemory(db: Db, m: TgMessage, arg: string): Promise<void> {
  const chat = String(m.chat.id);
  const g = db.prepare("SELECT * FROM tg_gmem WHERE chat_id = ?").get(chat) as Row | undefined;
  if (/^off\b/i.test(arg)) {
    if (!g) return void (await say(chat, "Group memory is not on here."));
    // Any member may stop it: a yes can be taken back.
    db.prepare("DELETE FROM tg_gmem WHERE chat_id = ?").run(chat);
    db.prepare("DELETE FROM tg_items WHERE chat = ? AND kind = 'gmem'").run(chat);
    return void (await say(chat, `${nameOf(m.from!)} turned group memory off. Nothing more from this group is kept, and nothing waiting to be written is kept either. What is already in the shared memory stays with its members.`));
  }
  const link = m.from ? linkByTelegram(db, String(m.from.id)) : null;
  if (!link) return void (await say(chat, "Group memory is started by a member with a Sigil vault linked to this bot.", { reply_to_message_id: m.message_id }));
  if (!tierOf(db, link.userId)) return void (await say(chat, "Group memory comes with holding Sigil. The rest of the bot works for everyone.", { reply_to_message_id: m.message_id }));
  if (g && g.state !== "asking") return void (await say(chat, g.state === "on" ? "Group memory is on here. Anyone can turn it off with /groupmemory off." : "Group memory is paused until every member said yes."));
  const members = await memberCount(chat);
  const agreed = [String(m.from!.id)];
  const msg = await say(
    chat,
    `${nameOf(m.from!)} asks to keep this group's history in a shared memory: from now on, each day's messages are sealed and written into a shared memory that only its members can read, in their own vaults. Nothing is kept until every member says yes here, and anyone can stop it later with /groupmemory off.\n\n1 of ${members} said yes.`,
    { reply_markup: keyboard([[{ text: "Yes, keep it", callback_data: `gm:${chat}` }]]) },
  );
  db.prepare(
    `INSERT INTO tg_gmem (chat_id, user_id, state, agreed, members, message_id, created_at, updated_at) VALUES (?, ?, 'asking', ?, ?, ?, ?, ?)
     ON CONFLICT (chat_id) DO UPDATE SET user_id = excluded.user_id, state = 'asking', agreed = excluded.agreed, members = excluded.members, message_id = excluded.message_id, updated_at = excluded.updated_at`,
  ).run(chat, link.userId, JSON.stringify(agreed), members, msg, now(), now());
  if (members <= 1) await turnOn(db, chat);
}

async function turnOn(db: Db, chat: string): Promise<void> {
  db.prepare("UPDATE tg_gmem SET state = 'on', updated_at = ? WHERE chat_id = ?").run(now(), chat);
  const g = db.prepare("SELECT user_id FROM tg_gmem WHERE chat_id = ?").get(chat) as Row;
  await say(chat, "Every member said yes. From now on this group's messages are sealed and written into its shared memory. Anyone can stop it with /groupmemory off.");
  const link = linkOf(db, String(g.user_id));
  if (link) await say(link.chatId, "Group memory is on. Pick the shared memory this group's history goes into, in your vault under Telegram; until then the messages wait there, sealed.", { reply_markup: keyboard([[webApp("Pick the shared memory", "gmem")]]) });
}

export async function groupMemoryAgree(db: Db, q: TgCallback, chat: string): Promise<void> {
  const g = db.prepare("SELECT * FROM tg_gmem WHERE chat_id = ?").get(chat) as Row | undefined;
  if (!g || (g.state !== "asking" && g.state !== "paused")) return void (await botTry("answerCallbackQuery", { callback_query_id: q.id, text: "This question is closed." }));
  const agreed = new Set(JSON.parse(String(g.agreed)) as string[]);
  agreed.add(String(q.from.id));
  const members = await memberCount(chat);
  db.prepare("UPDATE tg_gmem SET agreed = ?, members = ?, updated_at = ? WHERE chat_id = ?").run(JSON.stringify([...agreed]), members, now(), chat);
  await botTry("answerCallbackQuery", { callback_query_id: q.id, text: "Your yes is counted." });
  if (g.message_id) await botTry("editMessageText", { chat_id: chat, message_id: Number(g.message_id), text: `A member asks to keep this group's history in a shared memory, sealed, readable only by its members in their own vaults. Nothing is kept until every member says yes, and anyone can stop it with /groupmemory off.\n\n${agreed.size} of ${members} said yes.`, reply_markup: agreed.size >= members ? keyboard([]) : keyboard([[{ text: "Yes, keep it", callback_data: `gm:${chat}` }]]) });
  if (agreed.size >= members) await turnOn(db, chat);
}

async function membersJoined(db: Db, m: TgMessage): Promise<void> {
  const chat = String(m.chat.id);
  const g = db.prepare("SELECT * FROM tg_gmem WHERE chat_id = ?").get(chat) as Row | undefined;
  if (!g || g.state === "asking") return;
  const people = (m.new_chat_members ?? []).filter((u) => !u.is_bot);
  if (!people.length) return;
  db.prepare("UPDATE tg_gmem SET state = 'paused', updated_at = ? WHERE chat_id = ?").run(now(), chat);
  const msg = await say(chat, `Welcome. This group keeps a shared memory of its history, and it is paused until you say yes too: ${people.map(nameOf).join(", ")}. If you do not, nothing more is kept.`, { reply_markup: keyboard([[{ text: "Yes, keep it", callback_data: `gm:${chat}` }]]) });
  db.prepare("UPDATE tg_gmem SET message_id = ? WHERE chat_id = ?").run(msg, chat);
}

// ---------------------------------------------------------------- agreements and meetings asked for in a chat

async function requestFromReply(db: Db, m: TgMessage, kind: "seal" | "meet", note: string): Promise<void> {
  const chat = String(m.chat.id);
  const from = m.from ? linkByTelegram(db, String(m.from.id)) : null;
  const other = m.reply_to_message?.from;
  const what = kind === "seal" ? "seal an agreement" : "let your selves find a meeting time";
  if (!other || other.is_bot) return void (await say(chat, `Reply to the other person's message and type /${kind} to ${what}.`, { reply_to_message_id: m.message_id }));
  if (!from) return void (await say(chat, `To ${what}, link your Sigil vault to this bot first, in a private chat with me.`, { reply_to_message_id: m.message_id }));
  if (String(other.id) === from.tgUser) return void (await say(chat, "That is your own message.", { reply_to_message_id: m.message_id }));
  const to = linkByTelegram(db, String(other.id));
  if (!to) return void (await say(chat, `${nameOf(other)} has no Sigil vault linked to this bot, so this needs a vault on both sides.`, { reply_to_message_id: m.message_id }));
  const id = randomId();
  const text = kind === "seal" ? (m.reply_to_message?.text ?? m.reply_to_message?.caption ?? "").trim() : note;
  if (kind === "seal" && !text) return void (await say(chat, "Reply to a message with the terms in it, then type /seal.", { reply_to_message_id: m.message_id }));
  const box = from.publicKey ? sealItem(from.publicKey, id, { kind: "request", text: text.slice(0, 8000), with: nameOf(other), by: nameOf(m.from!) }) : null;
  db.prepare("INSERT INTO tg_requests (id, kind, from_user, to_user, chat_id, box, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'asked', ?, ?)").run(id, kind, from.userId, to.userId, chat, box, now(), now());
  const ask =
    kind === "seal"
      ? `${nameOf(m.from!)} asks ${nameOf(other)} to seal this as an agreement. ${nameOf(other)}, tap to say you are in; then each of you signs it in your own vault, and nothing is signed before that.`
      : `${nameOf(m.from!)} asks ${nameOf(other)} to let their AI selves find a meeting time${note ? ` (${note.slice(0, 200)})` : ""}. ${nameOf(other)}, tap to say yes; the two selves then talk in private, and each of you approves the time they agree.`;
  await say(chat, ask, { reply_to_message_id: m.reply_to_message!.message_id, reply_markup: keyboard([[{ text: "Yes", callback_data: `${kind === "seal" ? "sl" : "mt"}:y:${id}` }, { text: "No", callback_data: `${kind === "seal" ? "sl" : "mt"}:n:${id}` }]]) });
}

async function sealInGroup(db: Db, m: TgMessage): Promise<void> {
  return requestFromReply(db, m, "seal", "");
}

async function meetInGroup(db: Db, m: TgMessage, note: string): Promise<void> {
  return requestFromReply(db, m, "meet", note);
}

export async function meetCommand(_db: Db, link: LinkRow, _m: TgMessage, _arg: string): Promise<void> {
  await say(link.chatId, "To let your self find a time with someone's self, reply to their message in a group I am in and type /meet, with what it is about. Or invite their self by vault code under Meet in your vault.", { reply_markup: keyboard([[webApp("Open Meet", "meet")]]) });
}

async function consent(db: Db, q: TgCallback, kind: "seal" | "meet", yes: string, id: string): Promise<void> {
  const r = db.prepare("SELECT * FROM tg_requests WHERE id = ? AND kind = ?").get(id, kind) as Row | undefined;
  const reply = (text: string) => botTry("answerCallbackQuery", { callback_query_id: q.id, text, show_alert: false });
  if (!r || r.state !== "asked") return void (await reply("This was already answered."));
  const to = r.to_user ? linkOf(db, String(r.to_user)) : null;
  if (!to || to.tgUser !== String(q.from.id)) return void (await reply("Only the person asked can answer this."));
  const agreed = yes === "y";
  db.prepare("UPDATE tg_requests SET state = ?, updated_at = ? WHERE id = ?").run(agreed ? "agreed" : "declined", now(), id);
  await reply(agreed ? "Thank you." : "Declined.");
  if (q.message) await botTry("editMessageReplyMarkup", { chat_id: String(q.message.chat.id), message_id: q.message.message_id, reply_markup: keyboard([[{ text: agreed ? `${nameOf(q.from)} said yes` : `${nameOf(q.from)} said no`, callback_data: "nop" }]]) });
  const from = linkOf(db, String(r.from_user));
  if (!from) return;
  if (!agreed) return void (await say(from.chatId, `${nameOf(q.from)} said no, so nothing goes further.`));
  if (kind === "seal") {
    await say(from.chatId, `${nameOf(q.from)} is in. Sign the agreement in your vault and it goes to theirs to sign.`, { reply_markup: keyboard([[webApp("Sign and send", `seal_${id}`)]]) });
  } else {
    await say(from.chatId, `${nameOf(q.from)} said yes. Your self invites theirs as soon as your vault is open.`, { reply_markup: keyboard([[webApp("Open my vault", `meet_${id}`)]]) });
    await say(to.chatId, "Your self will talk with theirs to find a time while your vault is open. Each of you approves the time they agree.", { reply_markup: keyboard([[webApp("Open my vault", "meet")]]) });
  }
}

export const sealConsent = (db: Db, q: TgCallback, yes: string, id: string) => consent(db, q, "seal", yes, id);
export const meetConsent = (db: Db, q: TgCallback, yes: string, id: string) => consent(db, q, "meet", yes, id);

/** A request the owner's vault works on: the sealed text, and the other vault's code once they said yes. */
export function requestFor(db: Db, userId: string, id: string): { id: string; kind: string; box: string | null; state: string; peer: string | null; ref: string | null; role: "from" | "to" } {
  const r = db.prepare("SELECT * FROM tg_requests WHERE id = ? AND (from_user = ? OR to_user = ?)").get(id, userId, userId) as Row | undefined;
  if (!r) throw new HttpError(404, "That request was not found.", "not_found");
  const role = String(r.from_user) === userId ? "from" : "to";
  const other = role === "from" ? String(r.to_user ?? "") : String(r.from_user);
  // The other vault's code (its public key) only once they said yes.
  const peer = r.state === "agreed" || r.state === "started" ? (getBoxKey(db, other)?.publicKey ?? null) : null;
  return { id, kind: String(r.kind), box: role === "from" ? (r.box == null ? null : String(r.box)) : null, state: String(r.state), peer, ref: r.ref == null ? null : String(r.ref), role };
}

export function listRequests(db: Db, userId: string) {
  return (db.prepare("SELECT id FROM tg_requests WHERE (from_user = ? OR to_user = ?) AND state IN ('asked', 'agreed', 'started') ORDER BY created_at DESC LIMIT 50").all(userId, userId) as Row[]).map((r) => requestFor(db, userId, String(r.id)));
}

export function startRequest(db: Db, userId: string, id: string, ref: string): void {
  const r = db.prepare("UPDATE tg_requests SET state = 'started', ref = ?, updated_at = ? WHERE id = ? AND from_user = ? AND state = 'agreed'").run(ref, now(), id, userId);
  if (r.changes === 0) throw new HttpError(409, "That request is not waiting to start.", "invalid");
}

// ---------------------------------------------------------------- asking a public self

const VISITOR_KEYS = new Map<string, { key: Uint8Array; linkId: string; session: string }>();

/** /ask @handle question: the bot asks the public self as a visitor would, and posts its answer where it was asked. */
export async function askPublicSelf(db: Db, chat: string, arg: string, replyTo?: number): Promise<void> {
  const m = /^@([a-z0-9_-]{3,30})\s+([\s\S]+)$/i.exec(arg.trim());
  if (!m) return void (await say(chat, "Ask like this: /ask @handle and your question."));
  const handle = m[1].toLowerCase();
  const question = m[2].trim().slice(0, 1000);
  let page: ReturnType<typeof publicPage>;
  try {
    page = publicPage(db, handle);
  } catch {
    return void (await say(chat, `There is no public self at @${handle} on this node.`, replyTo ? { reply_to_message_id: replyTo } : {}));
  }
  if (!page.enabled) return void (await say(chat, `@${handle}'s public self is turned off.`));
  if (!page.online) return void (await say(chat, `@${handle}'s public self is offline right now: its owner's vault is closed and their node is not running. Ask again later.`));
  const session = newAskSession(page.id, page.publicKey);
  const id = randomId();
  const ids = { linkId: page.id, sessionId: session.id, messageId: id };
  try {
    askPublic(db, handle, visitorOf(`telegram:${chat}`, page.id), { id, sessionId: session.id, askerKey: session.publicKey, sealed: sealAskMessage(session.key, ids, "q", { v: 1, text: question, history: [] }) });
  } catch (err) {
    return void (await say(chat, (err as Error).message));
  }
  VISITOR_KEYS.set(id, { key: session.key, linkId: page.id, session: session.id });
  db.prepare("INSERT INTO tg_visitors (id, chat_id, handle, session, reply_to, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, chat, handle, session.id, replyTo ? String(replyTo) : null, Date.now());
  await botTry("sendChatAction", { chat_id: chat, action: "typing" });
}

/** Answers that came back for questions asked from Telegram, posted where they were asked. */
export async function visitorTick(db: Db, nowMs = Date.now()): Promise<void> {
  const rows = db.prepare("SELECT * FROM tg_visitors ORDER BY created_at LIMIT 50").all() as Row[];
  for (const r of rows) {
    const id = String(r.id);
    const keys = VISITOR_KEYS.get(id);
    const old = nowMs - Number(r.created_at) > 120_000;
    if (!keys) {
      db.prepare("DELETE FROM tg_visitors WHERE id = ?").run(id);
      continue;
    }
    const s = publicQuestionStatus(db, String(r.handle), id, nowMs);
    if (s.status === "answered" && s.answer) {
      db.prepare("DELETE FROM tg_visitors WHERE id = ?").run(id);
      VISITOR_KEYS.delete(id);
      let reply: PublicReply | null = null;
      try {
        reply = openAskMessage<PublicReply>(keys.key, { linkId: keys.linkId, sessionId: keys.session, messageId: id }, "a", s.answer);
      } catch {
        reply = null;
      }
      const text = reply ? `@${r.handle}'s AI self answers:\n\n${String(reply.text ?? "").slice(0, 3500)}${reply.sources?.length ? `\n\nFrom what @${r.handle} made public: ${reply.sources.map((x) => x.title).slice(0, 4).join("; ")}.` : ""}\n\nThis is an AI answer, not @${r.handle} in person.` : "The answer could not be opened.";
      await say(String(r.chat_id), text, r.reply_to ? { reply_to_message_id: Number(r.reply_to) } : {});
    } else if (s.status === "gone" || old) {
      db.prepare("DELETE FROM tg_visitors WHERE id = ?").run(id);
      VISITOR_KEYS.delete(id);
      await say(String(r.chat_id), `@${r.handle}'s public self did not answer in time. Ask again later.`);
    }
  }
}
