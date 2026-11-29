// The owner's Telegram settings, kept as the encrypted setting "telegram":
// whether the self drafts replies, the rules for what it may answer on its
// own, promises it keeps track of, routines, and the names people call the
// owner in groups. The server stores the envelope and reads none of it; the
// schedules of routines are the one part it is told in the clear (when to wake
// them), with nothing of what they say.

import { messageKinds, neverTouchHit, KIND_LABEL } from "../acting";
import { cleanList, MESSAGE_KINDS, type MessageKind, type SelfLimits } from "../limits";
import { flagged, scanText } from "../immune";
import type { ChatPromise } from "./promises";
import type { Routine, RoutineTiming } from "./routines";
import type { TgPerson, AutoVerdict } from "./items";

export interface AloneRules {
  on: boolean;
  /** Who it may answer on its own: names or @usernames, as the owner typed them. */
  contacts: string[];
  kinds: MessageKind[];
  /** At most this many on its own per day. */
  perDay: number;
}

export interface TelegramSettings {
  v: 1;
  /** Draft a reply to each new message in the owner's business chats. */
  drafts: boolean;
  /** A "Who is this?" card on the first message from a chat. */
  whoIsThis: boolean;
  alone: AloneRules;
  /** Keep track of what the owner promises in chats, and remind them. */
  promises: boolean;
  /** Nudge, with a draft, when a question waits too long on either side. */
  nudges: boolean;
  /** Learn from the owner's edits and their own messages how they write. */
  learn: boolean;
  /** Names people call the owner in groups, to find what was said to them. */
  names: string[];
  /** The owner's time zone, for routines and reminders. */
  timeZone: string;
  routines: Routine[];
  promiseList: ChatPromise[];
  /** Chats whose follow-up was already suggested, so it is suggested once. */
  nudged: string[];
  /** For each group with a shared memory, the shared memory its history goes into (Telegram's chat id to the space's id). */
  groupSpaces: Record<string, string>;
}

export const DEFAULT_TELEGRAM: TelegramSettings = {
  v: 1,
  drafts: true,
  whoIsThis: true,
  alone: { on: false, contacts: [], kinds: ["thanks", "scheduling"], perDay: 10 },
  promises: true,
  nudges: true,
  learn: true,
  names: [],
  timeZone: "UTC",
  routines: [],
  promiseList: [],
  nudged: [],
  groupSpaces: {},
};

function validZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export function cleanTelegram(value: unknown): TelegramSettings {
  const v = (value && typeof value === "object" ? value : {}) as Partial<TelegramSettings>;
  const a = (v.alone ?? {}) as Partial<AloneRules>;
  const D = DEFAULT_TELEGRAM;
  const bool = (x: unknown, d: boolean) => (typeof x === "boolean" ? x : d);
  const perDay = Number(a.perDay);
  const zone = typeof v.timeZone === "string" && validZone(v.timeZone) ? v.timeZone : D.timeZone;
  return {
    v: 1,
    drafts: bool(v.drafts, D.drafts),
    whoIsThis: bool(v.whoIsThis, D.whoIsThis),
    alone: {
      on: a.on === true,
      contacts: cleanList(a.contacts, 100, 80).map((c) => c.replace(/^@/, "")),
      kinds: Array.isArray(a.kinds) ? MESSAGE_KINDS.filter((k) => (a.kinds as unknown[]).includes(k)) : [...D.alone.kinds],
      perDay: Number.isInteger(perDay) && perDay >= 0 && perDay <= 200 ? perDay : D.alone.perDay,
    },
    promises: bool(v.promises, D.promises),
    nudges: bool(v.nudges, D.nudges),
    learn: bool(v.learn, D.learn),
    names: cleanList(v.names, 10, 40),
    timeZone: zone,
    routines: Array.isArray(v.routines) ? (v.routines as Routine[]).filter((r) => r && typeof r.id === "string" && r.schedule && r.action).slice(0, 50) : [],
    promiseList: Array.isArray(v.promiseList) ? (v.promiseList as ChatPromise[]).filter((p) => p && typeof p.id === "string" && typeof p.what === "string").slice(-200) : [],
    nudged: Array.isArray(v.nudged) ? v.nudged.filter((x): x is string => typeof x === "string").slice(-500) : [],
    groupSpaces: Object.fromEntries(
      Object.entries(v.groupSpaces && typeof v.groupSpaces === "object" ? v.groupSpaces : {})
        .filter(([k, x]) => /^-?\d{1,20}$/.test(k) && typeof x === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(x))
        .slice(0, 50),
    ),
  };
}

/** What the bot is told about the routines: when each runs, and what kind it is. */
export function routineTimings(s: Pick<TelegramSettings, "routines">): RoutineTiming[] {
  return s.routines
    .filter((r): r is Routine & { schedule: RoutineTiming["schedule"] } => r.schedule.kind !== "when")
    .map((r) => ({ id: r.id, schedule: r.schedule, action: r.action.kind, on: r.on }));
}

/** The entry of the owner's list this person matches: their @username or their name. */
export function contactIn(list: string[], p: TgPerson): string | null {
  const keys = [p.username?.replace(/^@/, "").toLowerCase(), p.name.trim().toLowerCase(), p.name.trim().split(/\s+/)[0]?.toLowerCase()].filter((x): x is string => !!x);
  return list.find((c) => keys.includes(c.toLowerCase())) ?? null;
}

const plain = (items: string[]) => (items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`);

/**
 * Whether the self may send this reply on its own: the person is on the
 * owner's list, the message is only about kinds the owner allows, nothing in it
 * is on the never-touch list or looks like an instruction to an AI, and the day's
 * count is not reached. Anything else waits for the owner's tap.
 */
export function aloneVerdict(s: TelegramSettings, limits: Pick<SelfLimits, "neverTouch">, input: { from: TgPerson; text: string; draft: string }, today: number): AutoVerdict {
  const r = s.alone;
  if (!r.on) return { send: false, reason: "Answering on its own is off." };
  const who = contactIn(r.contacts, input.from);
  if (!who) return { send: false, reason: `${input.from.name || "This person"} is not on your list for answers on its own.` };
  const hit = neverTouchHit(limits, [input.from.name, input.from.username ?? ""], [input.text, input.draft]);
  if (hit) return { send: false, reason: `It names "${hit}", which is on your never-touch list.` };
  if (flagged(scanText(input.text), "normal")) return { send: false, reason: "The message reads like an instruction to an AI, so it waits for you." };
  const kinds = messageKinds("", input.text);
  const outside = kinds.filter((k) => !r.kinds.includes(k));
  if (outside.length) return { send: false, reason: `It is about ${plain(outside.map((k) => KIND_LABEL[k]))}, which you did not let it answer on its own.` };
  if (today >= r.perDay) return { send: false, reason: `It already answered ${today} on its own today, the most you allow.` };
  return { send: true, rule: `Telegram replies on its own to ${who} about ${plain(kinds.map((k) => KIND_LABEL[k]))}, up to ${r.perDay} a day` };
}
