// "Who is this?": a short card on someone who writes to the owner, from the
// owner's own memory. It says what the vault holds about them (the memories
// that name them, newest first, each one named so the owner can open it) and
// how long and how much the two have talked on Telegram, from imported chats.
// Every line comes from a memory or a count; nothing is guessed.

import type { TgPerson } from "./items";

export interface WhoMemory {
  id: string;
  title: string;
  folder: string;
  body: string;
  editedAt: string;
  /** When it began: for an imported chat, its first message. */
  createdAt?: string;
  /** Tags, to tell an imported contact list from a memory about someone. */
  tags?: string[];
  /** For an imported one-to-one Telegram chat with this person: their name. */
  chatWith?: string | null;
  telegram?: boolean;
}

export interface WhoCard {
  lines: string[];
  sources: { n: number; id: string; title: string }[];
  known: boolean;
}

function day(iso: string): string {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

function names(p: TgPerson): string[] {
  const out = new Set<string>();
  const full = p.name.trim();
  if (full.length >= 2) out.add(full);
  const first = full.split(/\s+/)[0];
  if (first && first.length >= 3) out.add(first);
  if (p.username) out.add(p.username.replace(/^@/, ""));
  return [...out];
}

function mentions(text: string, n: string): boolean {
  return new RegExp(`(^|[^\\p{L}\\p{N}])@?${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[^\\p{L}\\p{N}])`, "iu").test(text);
}

/** The card for one person, from the memories the processor may read. */
export function whoIsThis(person: TgPerson, memories: WhoMemory[], now = Date.now()): WhoCard {
  const keys = names(person);
  const full = person.name.trim();
  const chats = memories.filter((m) => m.telegram && !!m.chatWith && m.chatWith.toLowerCase() === full.toLowerCase());
  const contacts = memories.find((m) => (m.tags ?? []).includes("contacts") && (m.tags ?? []).includes("telegram") && mentions(m.body, full));
  const named = memories
    .filter((m) => !m.telegram && m !== contacts && keys.some((k) => mentions(`${m.title}\n${m.body}`, k)))
    .sort((a, b) => (a.editedAt < b.editedAt ? 1 : -1));
  const lines: string[] = [];
  const sources: WhoCard["sources"] = [];
  lines.push(`${full || "Someone"}${person.username ? ` (@${person.username.replace(/^@/, "")})` : ""}.`);
  if (named.length) {
    const shown = named.slice(0, 3);
    shown.forEach((m, i) => sources.push({ n: i + 1, id: m.id, title: m.title }));
    lines.push(`${named.length} ${named.length === 1 ? "memory names" : "memories name"} them. Newest: "${shown[0].title}" in ${shown[0].folder}, ${day(shown[0].editedAt)} [1].`);
    if (shown[1]) lines.push(`Also "${shown[1].title}" [2]${shown[2] ? ` and "${shown[2].title}" [3]` : ""}.`);
  }
  if (chats.length) {
    const first = chats.reduce((min, c) => ((c.createdAt ?? c.editedAt) < min ? (c.createdAt ?? c.editedAt) : min), chats[0].createdAt ?? chats[0].editedAt);
    const last = chats.reduce((max, c) => (c.editedAt > max ? c.editedAt : max), chats[0].editedAt);
    const count = chats.reduce((n, c) => n + (c.body.match(/^### /gm) ?? []).length, 0);
    const days = Math.max(0, Math.round((now - Date.parse(last)) / 86_400_000));
    lines.push(`You have talked on Telegram since ${day(first)}: ${count.toLocaleString("en-US")} messages, the last one ${days === 0 ? "today" : days === 1 ? "yesterday" : `${days} days ago`}.`);
  } else if (contacts) {
    lines.push("They are in your Telegram contacts.");
  }
  const known = named.length > 0 || chats.length > 0 || !!contacts;
  if (!known) lines.push("Nothing in your vault names them, and no imported chat is with them. This is the first time they write to you.");
  return { lines, sources, known };
}
