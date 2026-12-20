// Saving a chat by itself, without a button: which turns are new since the
// person pressed send, what one saved stretch of a chat looks like, and the
// queue that keeps inside the vault's limits. Everything here is plain logic
// with the clock and the storage passed in, so it is tested without a browser.

import type { ProposalDraft } from "@sigil/core";
import { clean, siteName, type Site, type Turn } from "./sites";
import { stripContext } from "./context";

/** What the person chose for one site: nothing, only their own words, or the answers too. */
export type SaveMode = "off" | "mine" | "both";

export const flat = (text: string) => clean(text).replace(/\s+/g, " ").toLowerCase();

const same = (a: string, b: string) => {
  const x = flat(a);
  const y = flat(b);
  return x === y || (x.length > 40 && y.length > 40 && (x.startsWith(y) || y.startsWith(x)));
};

/**
 * The turns that are new since the person sent `sent`.
 *
 * `before` is what the page showed when they pressed send, `after` what it
 * shows once the answer has settled. When the page shows their message, that
 * turn and everything after it is new. When it does not (the site changed and
 * its messages can no longer be read), their own words still come from the
 * message box, with any answer the page gained since.
 */
export function exchangeSince(before: Turn[], after: Turn[], sent: string, mode: SaveMode): Turn[] {
  if (mode === "off") return [];
  const mine = clean(stripContext(sent));
  if (!mine) return [];
  let at = -1;
  // Only a turn that was not there before can be the one just sent.
  const known = before.filter((t) => t.speaker === "user" && same(stripContext(t.text), mine)).length;
  let seen = 0;
  after.forEach((t, i) => {
    if (t.speaker !== "user" || !same(stripContext(t.text), mine)) return;
    seen++;
    if (seen > known) at = i;
  });
  let turns: Turn[];
  if (at >= 0) {
    turns = after.slice(at).map((t) => (t.speaker === "user" ? { speaker: t.speaker, text: clean(stripContext(t.text)) } : t));
  } else {
    const was = new Set(before.filter((t) => t.speaker === "assistant").map((t) => flat(t.text)));
    const gained = after.slice(Math.min(before.length, after.length)).filter((t) => t.speaker === "assistant" && !was.has(flat(t.text)));
    // The last answer may have grown in place rather than been added.
    const last = after.length ? after[after.length - 1] : undefined;
    const grown = !gained.length && last && last.speaker === "assistant" && !was.has(flat(last.text)) && after.length >= before.length && before.length > 0 ? [last] : [];
    turns = [{ speaker: "user", text: mine }, ...gained, ...grown];
  }
  turns = turns.filter((t) => t.text);
  return mode === "mine" ? turns.filter((t) => t.speaker === "user") : turns;
}

/** A piece of one chat waiting to be sealed: the turns since the last save. */
export interface Stretch {
  site: Site;
  /** The chat's id on its site, or a made-up one for a chat that has none yet. */
  chat: string;
  title: string;
  url: string;
  turns: Turn[];
  /** When its first and its newest turn arrived, in milliseconds. */
  since: number;
  at: number;
}

export const STRETCH_CHARS = 180_000;
const PART_CHARS = 90_000;

/** Adds turns to a stretch, or starts one. A chat that got its id takes over the stretch it had before. */
export function addToStretch(held: Stretch | undefined, next: Omit<Stretch, "since" | "at">, now: number): Stretch {
  if (!held) return { ...next, since: now, at: now };
  return { ...held, title: next.title || held.title, url: next.url || held.url, chat: next.chat, turns: [...held.turns, ...next.turns], at: now };
}

function firstLine(text: string): string {
  const line = clean(text).split("\n")[0] ?? "";
  return line.length > 80 ? `${line.slice(0, 77).trimEnd()}...` : line;
}

/**
 * The suggestions for one stretch: what the person wrote and, when they chose
 * so, the answers, under the AI's own folder. Long stretches become numbered
 * parts below the inbox's limit.
 */
export function stretchDrafts(s: Stretch): ProposalDraft[] {
  const name = siteName(s.site);
  const blocks = s.turns.filter((t) => t.text).map((t) => `### ${t.speaker === "user" ? "You" : name}\n\n${t.text}`);
  if (!blocks.length) return [];
  const parts: string[] = [];
  let current = "";
  for (const block of blocks) {
    const piece = block.length > PART_CHARS ? block.slice(0, PART_CHARS) : block;
    if (current && current.length + piece.length + 2 > PART_CHARS) {
      parts.push(current);
      current = "";
    }
    current = current ? `${current}\n\n${piece}` : piece;
  }
  if (current) parts.push(current);
  const title = s.title || firstLine(s.turns.find((t) => t.speaker === "user")?.text ?? "") || `${name} chat`;
  return parts.map((body, i) => ({
    title: parts.length > 1 ? `${title} (part ${i + 1} of ${parts.length})` : title,
    body,
    tags: [s.site, "chat"],
    folder: name,
    url: s.url,
  }));
}

// ---------------------------------------------------------------- the queue

/** The vault takes 30 suggestions an hour from one key; a few are left for what you save by hand. */
export const AUTO_PER_HOUR = 24;
/** And 10 a minute: one every seven seconds stays well inside. */
export const AUTO_GAP_MS = 7_000;
/** A stretch is sent once its chat has been quiet this long. */
export const QUIET_MS = 90_000;
/** A stretch never waits longer than this, quiet or not. */
export const MAX_WAIT_MS = 10 * 60_000;
/** What waits is dropped after this long, so nothing in the clear lingers. */
export const KEEP_MS = 6 * 3600_000;
export const HELD_CHARS = 2_000_000;

export interface QueueState {
  /** Stretches waiting, by site and chat. */
  held: Record<string, Stretch>;
  /** When suggestions were sent in the last hour. */
  sent: number[];
  /** Nothing is sent before this time (after the vault said to slow down). */
  holdUntil: number;
  /** Stretches given up on, with the reason of the last one, for the popup to show. */
  dropped: number;
  lastError: string;
  /** How many suggestions the queue has sent since the browser started. */
  saved: number;
}

export const emptyQueue = (): QueueState => ({ held: {}, sent: [], holdUntil: 0, dropped: 0, lastError: "", saved: 0 });

export const stretchKey = (site: Site, chat: string) => `${site}:${chat}`;

const size = (s: Stretch) => s.turns.reduce((n, t) => n + t.text.length, 0);

/** Puts new turns of a chat in the queue, merged with what already waits for it. */
export function enqueue(q: QueueState, next: Omit<Stretch, "since" | "at">, now: number, was?: string): QueueState {
  if (!next.turns.length) return q;
  const held = { ...q.held };
  const key = stretchKey(next.site, next.chat);
  const oldKey = was ? stretchKey(next.site, was) : key;
  const before = held[key] ?? held[oldKey];
  delete held[oldKey];
  let merged = addToStretch(before, next, now);
  if (size(merged) > STRETCH_CHARS) merged = { ...merged, turns: trimTurns(merged.turns, STRETCH_CHARS) };
  held[key] = merged;
  let out: QueueState = { ...q, held };
  // Too much waiting: the oldest stretch goes, and the popup says so.
  while (Object.values(out.held).reduce((n, s) => n + size(s), 0) > HELD_CHARS && Object.keys(out.held).length > 1) {
    const oldest = Object.entries(out.held).sort((a, b) => a[1].since - b[1].since)[0][0];
    const rest = { ...out.held };
    delete rest[oldest];
    out = { ...out, held: rest, dropped: out.dropped + 1, lastError: "Too much was waiting to be saved, so the oldest chat was let go." };
  }
  return out;
}

function trimTurns(turns: Turn[], max: number): Turn[] {
  const out: Turn[] = [];
  let n = 0;
  for (const t of turns) {
    if (n + t.text.length > max) {
      const room = max - n;
      if (room > 200) out.push({ speaker: t.speaker, text: t.text.slice(0, room) });
      break;
    }
    out.push(t);
    n += t.text.length;
  }
  return out;
}

/** The stretches ready to go: their chat has been quiet, was asked to flush, or has waited long enough. */
export function ready(q: QueueState, now: number, flush: string[] = []): string[] {
  return Object.entries(q.held)
    .filter(([key, s]) => flush.includes(key) || now - s.at >= QUIET_MS || now - s.since >= MAX_WAIT_MS)
    .sort((a, b) => a[1].since - b[1].since)
    .map(([key]) => key);
}

/** How many suggestions may still be sent right now, inside the hour's and the minute's limits. */
export function room(q: QueueState, now: number): number {
  if (now < q.holdUntil) return 0;
  const hour = q.sent.filter((t) => now - t < 3600_000);
  if (hour.length && now - Math.max(...hour) < AUTO_GAP_MS) return 0;
  return Math.max(0, AUTO_PER_HOUR - hour.length);
}

export type SendResult = { ok: true } | { ok: false; code: string; message: string };

/**
 * Sends what is ready, one suggestion at a time, and returns the queue as it
 * is afterwards. A stretch the vault would not take yet stays for the next
 * round; one it will never take (the key was revoked, suggestions were turned
 * off) is let go, and the reason is kept for the popup.
 */
export async function drain(q: QueueState, now: number, sendOne: (draft: ProposalDraft) => Promise<SendResult>, flush: string[] = []): Promise<QueueState> {
  let out: QueueState = { ...q, held: { ...q.held }, sent: q.sent.filter((t) => now - t < 3600_000) };
  // What waited too long is let go rather than kept in the clear.
  for (const [key, s] of Object.entries(out.held)) {
    if (now - s.since > KEEP_MS) {
      delete out.held[key];
      out = { ...out, dropped: out.dropped + 1, lastError: "A chat waited too long to be saved and was let go." };
    }
  }
  for (const key of ready(out, now, flush)) {
    const stretch = out.held[key];
    const drafts = stretchDrafts(stretch);
    if (!drafts.length) {
      delete out.held[key];
      continue;
    }
    // A stretch goes whole or waits: the hour's room must cover every part of it.
    if (room(out, now) < drafts.length) break;
    let failed: SendResult | null = null;
    for (const d of drafts) {
      const r = await sendOne(d);
      if (!r.ok) {
        failed = r;
        break;
      }
      out = { ...out, sent: [...out.sent, now], saved: out.saved + 1 };
    }
    if (!failed) {
      delete out.held[key];
      out = { ...out, lastError: "" };
      // One stretch a round keeps to the pace of the minute's limit.
      break;
    }
    if (failed.code === "propose_limit" || failed.code === "rate_limited" || failed.code === "inbox_full") {
      out = { ...out, holdUntil: now + (failed.code === "inbox_full" ? 30 : 10) * 60_000, lastError: failed.message };
    } else if (failed.code === "network") {
      out = { ...out, holdUntil: now + 60_000, lastError: failed.message };
    } else {
      delete out.held[key];
      out = { ...out, dropped: out.dropped + 1, lastError: failed.message };
    }
    break;
  }
  return out;
}
