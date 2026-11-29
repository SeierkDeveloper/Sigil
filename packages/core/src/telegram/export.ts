// The Telegram export, read on the device.
//
// Telegram Desktop writes the whole account (Settings, Advanced, Export
// Telegram data, format JSON) or one chat (the chat's menu, Export chat
// history) as result.json. This reads either, in the browser: each chat
// becomes one memory per month with every message in order, the owner's
// Saved Messages one memory per day, the contact list one memory, and the
// owner's own messages in one-to-one chats measure their voice. Channels and
// groups the owner never wrote in are left out. Nothing here leaves the device:
// the vault encrypts the drafts before they are stored.

import type { MemoryDraft } from "../vault";
import { voiceFrom, type ReplyPair, type VoiceProfile } from "./voice";

export class TelegramExportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportError";
  }
}

type Json = Record<string, unknown>;

export interface ExportMessage {
  id: number;
  at: string;
  fromId: string | null;
  from: string;
  text: string;
  media: string | null;
  mine: boolean;
  replyTo: number | null;
}

export interface ExportChat {
  id: string;
  name: string;
  type: string;
  messages: ExportMessage[];
}

export interface TelegramImport {
  drafts: MemoryDraft[];
  /** The owner, as the export names them. */
  owner: { id: string | null; name: string };
  voice: VoiceProfile;
  /** One-to-one chats, groups and Saved Messages read; chats left out (channels, groups the owner never wrote in, empty ones). */
  chats: number;
  skipped: number;
  messages: number;
}

/** The text of a message: Telegram writes it as a string, or as a list of strings and styled pieces. */
export function messageText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((p) => (typeof p === "string" ? p : p && typeof p === "object" ? String((p as Json).text ?? "") : "")).join("");
  return "";
}

function mediaOf(m: Json): string | null {
  if (typeof m.media_type === "string") return m.media_type.replace(/_/g, " ");
  if (m.photo) return "photo";
  if (m.file) return "file";
  if (m.location_information) return "location";
  if (m.poll) return "poll";
  if (m.contact_information) return "contact";
  return null;
}

function iso(m: Json): string | null {
  const unix = Number(m.date_unixtime);
  if (Number.isFinite(unix) && unix > 0) return new Date(unix * 1000).toISOString();
  const d = typeof m.date === "string" ? new Date(m.date) : null;
  return d && Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

const PERSONAL = new Set(["personal_chat", "bot_chat"]);
const GROUPS = new Set(["private_group", "private_supergroup", "public_supergroup"]);
const CHANNELS = new Set(["private_channel", "public_channel"]);

function readChat(c: Json, ownerId: string | null): ExportChat | null {
  if (!Array.isArray(c.messages)) return null;
  const type = String(c.type ?? "personal_chat");
  const messages: ExportMessage[] = [];
  for (const raw of c.messages as Json[]) {
    if (!raw || typeof raw !== "object" || raw.type !== "message") continue;
    const at = iso(raw);
    if (!at) continue;
    const text = messageText(raw.text).replace(/\r\n/g, "\n").trim();
    const media = mediaOf(raw);
    if (!text && !media) continue;
    const fromId = typeof raw.from_id === "string" ? raw.from_id : null;
    messages.push({
      id: Number(raw.id) || 0,
      at,
      fromId,
      from: typeof raw.from === "string" && raw.from.trim() ? raw.from.trim() : "Someone",
      text,
      media,
      mine: !!ownerId && fromId === ownerId,
      replyTo: Number.isFinite(Number(raw.reply_to_message_id)) ? Number(raw.reply_to_message_id) : null,
    });
  }
  return { id: String(c.id ?? c.name ?? "chat"), name: String(c.name ?? (type === "saved_messages" ? "Saved Messages" : "A chat")).trim() || "A chat", type, messages };
}

/**
 * In a one-chat export there is no account section: the owner is the one
 * person in a personal chat whose id is not the chat's (Telegram gives a
 * personal chat the other person's id).
 */
function guessOwner(chats: Json[]): string | null {
  const counts = new Map<string, number>();
  for (const c of chats) {
    if (!PERSONAL.has(String(c.type)) || !Array.isArray(c.messages)) continue;
    for (const m of c.messages as Json[]) {
      const f = typeof m?.from_id === "string" ? m.from_id : null;
      if (f && f !== `user${c.id}`) counts.set(f, (counts.get(f) ?? 0) + 1);
    }
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** The lines of one chat as a memory body: "### date time name", then the text. The owner is "You". */
export function transcript(messages: ExportMessage[]): string {
  return messages
    .map((m) => {
      const when = `${m.at.slice(0, 10)} ${m.at.slice(11, 16)}`;
      const body = [m.text, m.media ? `[${m.media}]` : ""].filter(Boolean).join(" ");
      return `### ${when} ${m.mine ? "You" : m.from}\n${body}`;
    })
    .join("\n");
}

const MAX_BODY = 60_000;

function monthDrafts(chat: ExportChat, kind: "personal" | "group"): MemoryDraft[] {
  const byMonth = new Map<string, ExportMessage[]>();
  for (const m of chat.messages) {
    const k = m.at.slice(0, 7);
    if (!byMonth.has(k)) byMonth.set(k, []);
    byMonth.get(k)!.push(m);
  }
  const out: MemoryDraft[] = [];
  for (const [month, msgs] of byMonth) {
    const [y, mo] = month.split("-").map(Number);
    const label = `${MONTHS[mo - 1]} ${y}`;
    // A very busy month is split so no memory grows past what search reads well.
    let part = 1;
    let buf: ExportMessage[] = [];
    const flush = () => {
      if (!buf.length) return;
      const head = kind === "personal" ? `Telegram chat with ${chat.name}, ${label}.` : `Telegram group ${chat.name}, ${label}.`;
      out.push({
        title: `Telegram: ${chat.name}, ${label}${part > 1 ? ` (part ${part})` : ""}`,
        body: `${head}\n\n${transcript(buf)}`,
        tags: ["telegram", kind === "personal" ? "chat" : "group"],
        source: { kind: "telegram", ref: `${chat.id}:${month}${part > 1 ? `:${part}` : ""}` },
        createdAt: buf[0].at,
        editedAt: buf[buf.length - 1].at,
        when: month,
      });
      part++;
      buf = [];
    };
    let size = 0;
    for (const m of msgs) {
      const add = m.text.length + 40;
      if (size + add > MAX_BODY && buf.length) {
        flush();
        size = 0;
      }
      buf.push(m);
      size += add;
    }
    flush();
  }
  return out;
}

function savedDrafts(chat: ExportChat): MemoryDraft[] {
  const byDay = new Map<string, ExportMessage[]>();
  for (const m of chat.messages) {
    const k = m.at.slice(0, 10);
    if (!byDay.has(k)) byDay.set(k, []);
    byDay.get(k)!.push(m);
  }
  return [...byDay.entries()].map(([day, msgs]) => ({
    title: `Saved on Telegram, ${day}`,
    body: msgs.map((m) => [m.text, m.media ? `[${m.media}]` : ""].filter(Boolean).join(" ")).join("\n\n"),
    tags: ["telegram", "saved"],
    source: { kind: "telegram" as const, ref: `saved:${day}` },
    createdAt: msgs[0].at,
    editedAt: msgs[msgs.length - 1].at,
    when: day,
  }));
}

function contactsDraft(data: Json): MemoryDraft | null {
  const list = (data.contacts as Json | undefined)?.list;
  if (!Array.isArray(list) || list.length === 0) return null;
  const names = (list as Json[])
    .map((c) => [c.first_name, c.last_name].filter((x) => typeof x === "string" && x.trim()).join(" ").trim())
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
  if (!names.length) return null;
  return {
    title: "Telegram contacts",
    body: `${names.length} contacts in Telegram.\n\n${names.map((n) => `- ${n}`).join("\n")}`,
    tags: ["telegram", "contacts"],
    source: { kind: "telegram", ref: "contacts" },
  };
}

/** Reads a Telegram Desktop export (result.json, the whole account or one chat). */
export function parseTelegramExport(text: string): TelegramImport {
  let data: Json;
  try {
    data = JSON.parse(text) as Json;
  } catch {
    throw new TelegramExportError("This file is not valid JSON. Export from Telegram Desktop with the format set to JSON, then pick result.json.");
  }
  if (!data || typeof data !== "object") throw new TelegramExportError("This is not a Telegram export.");
  const single = Array.isArray(data.messages);
  const rawChats: Json[] = single ? [data] : [...(((data.chats as Json | undefined)?.list as Json[] | undefined) ?? []), ...(((data.left_chats as Json | undefined)?.list as Json[] | undefined) ?? [])];
  if (!single && !data.chats) throw new TelegramExportError("This is not a Telegram export. Pick result.json from the folder Telegram Desktop made.");
  const me = data.personal_information as Json | undefined;
  const ownerId = me?.user_id != null ? `user${me.user_id}` : guessOwner(rawChats);
  const ownerName = me ? [me.first_name, me.last_name].filter((x) => typeof x === "string" && x).join(" ") : "";
  const drafts: MemoryDraft[] = [];
  const mine: string[] = [];
  let chats = 0;
  let skipped = 0;
  let messages = 0;
  for (const raw of rawChats) {
    const chat = readChat(raw, ownerId);
    if (!chat || chat.messages.length === 0) {
      skipped++;
      continue;
    }
    const wrote = chat.messages.some((m) => m.mine);
    if (CHANNELS.has(chat.type) || (GROUPS.has(chat.type) && !wrote)) {
      skipped++;
      continue;
    }
    chats++;
    messages += chat.messages.length;
    if (chat.type === "saved_messages") drafts.push(...savedDrafts(chat));
    else drafts.push(...monthDrafts(chat, PERSONAL.has(chat.type) ? "personal" : "group"));
    if (PERSONAL.has(chat.type) && chat.type !== "bot_chat") for (const m of chat.messages) if (m.mine && m.text) mine.push(m.text);
  }
  const contacts = contactsDraft(data);
  if (contacts) drafts.push(contacts);
  if (chats === 0) throw new TelegramExportError("This export has no chats with messages in it.");
  const ownerFromChats = rawChats.flatMap((c) => (Array.isArray(c.messages) ? (c.messages as Json[]) : [])).find((m) => m?.from_id === ownerId)?.from;
  return { drafts, owner: { id: ownerId, name: ownerName || (typeof ownerFromChats === "string" ? ownerFromChats : "") }, voice: voiceFrom(mine), chats, skipped, messages };
}

// ---------------------------------------------------------------- reading a chat memory back

/** Which chat a memory imported from Telegram holds: Telegram's id for it (a person's own id for a one-to-one chat) and its name. */
export function chatInfo(m: { title: string; tags?: string[]; source?: { kind: string; ref?: string } }): { id: string | null; name: string; group: boolean } | null {
  if (m.source?.kind !== "telegram") return null;
  const tags = m.tags ?? [];
  const group = tags.includes("group");
  if (!group && !tags.includes("chat")) return null;
  const t = /^Telegram: (.+), [A-Z][a-z]+ \d{4}(?: \(part \d+\))?$/.exec(m.title);
  if (!t) return null;
  const id = m.source.ref ? m.source.ref.split(":")[0] : null;
  return { id: id && /^-?\d{1,20}$/.test(id) ? id : null, name: t[1], group };
}

/** The lines of a chat memory (as written above, or by the bot), oldest first. */
export function readTranscript(body: string): { at: string; from: string; text: string; mine: boolean }[] {
  const out: { at: string; from: string; text: string; mine: boolean }[] = [];
  const blocks = body.split(/^### /m).slice(1);
  for (const b of blocks) {
    const nl = b.indexOf("\n");
    const head = (nl < 0 ? b : b.slice(0, nl)).trim();
    const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) (.+)$/.exec(head);
    if (!m) continue;
    const text = (nl < 0 ? "" : b.slice(nl + 1)).trim();
    out.push({ at: `${m[1]}T${m[2]}:00.000Z`, from: m[3], text, mine: m[3] === "You" });
  }
  return out;
}

/**
 * The owner's replies in a chat, each with the message it answered: the last
 * message from the other side before the owner wrote, within a day. Messages
 * the owner sent in a row count as one reply.
 */
export function replyPairs(lines: { at: string; from: string; text: string; mine: boolean }[]): ReplyPair[] {
  const out: ReplyPair[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cur = lines[i];
    const prev = lines[i - 1];
    if (!cur.mine || prev.mine || !cur.text || !prev.text) continue;
    if (Date.parse(cur.at) - Date.parse(prev.at) > 86_400_000) continue;
    let reply = cur.text;
    let j = i + 1;
    while (j < lines.length && lines[j].mine && Date.parse(lines[j].at) - Date.parse(lines[j - 1].at) <= 300_000) reply += `\n${lines[j++].text}`;
    out.push({ incoming: prev.text, reply, from: prev.from, at: cur.at });
  }
  return out;
}
