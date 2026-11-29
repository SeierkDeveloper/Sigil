// Promises the owner makes in chats, and the follow-ups they owe or are owed.
//
// "I'll send you the deck tomorrow", "will get back to you by Friday", "let me
// check tonight": each is read on the device (or the owner's node) from the
// owner's own messages, with who it was made to and when it is due. A promise
// is kept in the owner's encrypted Telegram settings; the bot only learns the
// time to remind, never what was promised. Follow-ups are read from the same
// conversations: a question to the owner still unanswered, or a question the
// owner asked that nobody answered.

import { randomId } from "../crypto";

export interface ChatPromise {
  id: string;
  /** Who it was made to. */
  to: string;
  /** The chat it was made in (Telegram's id for the person), to draft the follow-up there. */
  chat: string;
  /** What was promised, in the owner's words: "send you the deck". */
  what: string;
  /** The sentence it came from. */
  said: string;
  madeAt: string;
  /** When it is due, or null when no time was given (then a day later). */
  dueAt: string;
  state: "open" | "done" | "dropped";
  remindedAt: string | null;
}

const VERBS =
  "send|share|forward|get back|come back|call|ring|check|look into|look at|have a look|ping|email|mail|text|message|write|pay|transfer|book|bring|finish|review|do|sort|fix|update|confirm|let you know|follow up|reply|answer|sign|deliver|drop|pick up|grab|order|make|prepare|draft|set up|organize|organise|arrange|ask|find|try";

const VERB_PART = `((?:just |quickly |definitely |also |try to |have to |def )?(?:${VERBS})\\b[^.!?\\n]*)`;
/** "I'll send it", "let me check": the owner says what they will do. */
const PROMISE = new RegExp(`(?:^|[\\s,;:(])(i'll|i will|ill|i'm going to|im going to|i am going to|i'm gonna|im gonna|let me|lemme)\\s+${VERB_PART}`, "i");
/** "will send tonight", "gonna call later": the same, with the "I" left out at the start. */
const BARE = new RegExp(`(?:^\\s*|[,;:]\\s*)(will|gonna|going to)\\s+${VERB_PART}`, "i");

const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

function at(base: Date, days: number, hour: number, minute = 0): Date {
  const d = new Date(base.getTime());
  d.setUTCDate(d.getUTCDate() + days);
  d.setUTCHours(hour, minute, 0, 0);
  return d;
}

/** A time in plain words, read from now (UTC, shifted by the owner's offset in minutes). Null when there is none. */
export function dueFrom(text: string, now: Date, offsetMinutes = 0): { due: Date; words: string } | null {
  const t = text.toLowerCase();
  const local = new Date(now.getTime() + offsetMinutes * 60_000);
  const back = (d: Date) => new Date(d.getTime() - offsetMinutes * 60_000);
  const clock = /\b(?:at|by|before)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/.exec(t);
  let hour: number | null = null;
  let minute = 0;
  if (clock) {
    hour = Number(clock[1]);
    minute = clock[2] ? Number(clock[2]) : 0;
    if (clock[3] === "pm" && hour < 12) hour += 12;
    if (clock[3] === "am" && hour === 12) hour = 0;
    if (!clock[3] && hour < 8) hour += 12;
    if (hour > 23 || minute > 59) hour = null;
  }
  const pick = (days: number, defHour: number, words: string) => {
    let d = at(local, days, hour ?? defHour, hour === null ? 0 : minute);
    if (d.getTime() <= local.getTime()) d = at(local, days + 1, hour ?? defHour, hour === null ? 0 : minute);
    return { due: back(d), words };
  };
  if (/\b(tonight|this evening)\b/.test(t)) return pick(0, 20, "tonight");
  if (/\b(this afternoon)\b/.test(t)) return pick(0, 15, "this afternoon");
  if (/\b(this morning)\b/.test(t)) return pick(0, 11, "this morning");
  if (/\b(end of (the )?day|eod|today|later today)\b/.test(t)) return pick(0, 18, "today");
  if (/\b(tomorrow|tmrw|tmr|tomorow)\b/.test(t)) return { due: back(at(local, 1, hour ?? 10, hour === null ? 0 : minute)), words: "tomorrow" };
  if (/\b(this weekend|over the weekend)\b/.test(t)) {
    const toSat = (6 - local.getUTCDay() + 7) % 7 || (local.getUTCDay() === 6 ? 0 : 7);
    return { due: back(at(local, toSat, hour ?? 11)), words: "this weekend" };
  }
  if (/\bnext week\b/.test(t)) {
    const toMon = ((1 - local.getUTCDay() + 7) % 7) || 7;
    return { due: back(at(local, toMon, hour ?? 10)), words: "next week" };
  }
  const inN = /\bin (\d{1,2}|a|an|one|two|three|a couple of) (minute|min|hour|hr|day|week)s?\b/.exec(t);
  if (inN) {
    const n = { a: 1, an: 1, one: 1, two: 2, three: 3, "a couple of": 2 }[inN[1] as "a"] ?? Number(inN[1]);
    const unit = inN[2].startsWith("min") ? 60_000 : inN[2].startsWith("h") ? 3_600_000 : inN[2] === "day" ? 86_400_000 : 7 * 86_400_000;
    return { due: new Date(now.getTime() + n * unit), words: inN[0].replace(/^in /, "in ") };
  }
  for (let i = 0; i < 7; i++) {
    if (new RegExp(`\\b(on |by |this |next )?${DAYS[i]}\\b`).test(t)) {
      let ahead = (i - local.getUTCDay() + 7) % 7;
      if (ahead === 0) ahead = 7;
      return { due: back(at(local, ahead, hour ?? 10, hour === null ? 0 : minute)), words: DAYS[i][0].toUpperCase() + DAYS[i].slice(1) };
    }
  }
  if (hour !== null) return pick(0, hour, `at ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`);
  if (/\b(later|soon|in a bit|shortly)\b/.test(t)) return { due: new Date(now.getTime() + 4 * 3_600_000), words: "later" };
  return null;
}

/** The promises in one message the owner sent. A promise without a time is due a day later. */
export function findPromises(text: string, ctx: { to: string; chat: string; at: string; offsetMinutes?: number }): ChatPromise[] {
  const out: ChatPromise[] = [];
  const now = new Date(ctx.at);
  for (const sentence of text.split(/(?<=[.!?\n])\s+/)) {
    const m = PROMISE.exec(sentence) ?? BARE.exec(sentence);
    if (!m) continue;
    // A question back ("will you send it?") is not a promise.
    if (/\?\s*$/.test(sentence)) continue;
    const what = m[2].replace(/\s+/g, " ").replace(/[,;:]\s*$/, "").trim().slice(0, 160);
    if (what.split(" ").length < 2 && !/get back|let you know|follow up/i.test(what)) continue;
    const due = dueFrom(sentence, now, ctx.offsetMinutes ?? 0);
    out.push({
      id: randomId(),
      to: ctx.to,
      chat: ctx.chat,
      what,
      said: sentence.trim().slice(0, 300),
      madeAt: ctx.at,
      dueAt: (due?.due ?? new Date(now.getTime() + 86_400_000)).toISOString(),
      state: "open",
      remindedAt: null,
    });
  }
  return out;
}

/** A later message that keeps a promise: the thing was sent, or the owner said it is done. */
export function keeps(promise: Pick<ChatPromise, "what">, laterText: string, media: string | null = null): boolean {
  const t = laterText.toLowerCase();
  if (media && /\b(send|share|forward|deck|file|photo|doc|pdf|slides)\b/i.test(promise.what)) return true;
  if (/\b(here you go|here it is|here's|heres|attached|just sent|sent it|sent you|done|did it|all done|booked|paid|transferred|signed)\b/.test(t)) return true;
  const key = promise.what
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length > 3 && !["send", "share", "check", "will", "with", "your", "you", "back", "about", "tomorrow", "tonight"].includes(w));
  return key.length > 0 && key.some((w) => t.includes(w)) && /\b(here|sent|attached|done|found)\b/.test(t);
}

export function promiseLine(p: ChatPromise, now = Date.now()): string {
  const due = Date.parse(p.dueAt);
  const when = due <= now ? "due now" : `due ${new Date(due).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  return `To ${p.to}: ${p.what} (${when})`;
}

// ---------------------------------------------------------------- follow-ups

export interface ThreadLine {
  mine: boolean;
  text: string;
  at: string;
}

export type FollowUp = { kind: "owed"; question: string; since: string } | { kind: "waiting"; question: string; since: string };

/**
 * What a conversation is waiting on: a question to the owner left without an
 * answer for a day, or a question of the owner's left without one for three.
 */
export function followUpFor(lines: ThreadLine[], now = Date.now(), owedAfterMs = 86_400_000, waitingAfterMs = 3 * 86_400_000): FollowUp | null {
  if (!lines.length) return null;
  const last = lines[lines.length - 1];
  const age = now - Date.parse(last.at);
  if (!last.text.trim().endsWith("?")) return null;
  if (!last.mine && age >= owedAfterMs) return { kind: "owed", question: last.text, since: last.at };
  if (last.mine && age >= waitingAfterMs) return { kind: "waiting", question: last.text, since: last.at };
  return null;
}
