// Alex's vault: a ready-made AI self on /vault that a visitor can ask before
// signing up. Alex is made up, and so are the memories: a handful of plain,
// everyday ones, kept in this file and public by design.
//
// An answer is found without a model: the question's words are matched against
// the memories (title, tags and a few words people use for them), and the
// answer is the text of the memory that fits best, shown with that memory as
// its source. Nothing is paid and no model is called.
//
// Each answer is a real read of a real vault: Alex has a row in users (with no
// way to sign in), and the read goes into the read log like any other, with
// its salted fingerprint joining the seal of the hour. Nothing of the
// visitor's question is kept. Sealed entries older than two days are cleared;
// their fingerprints stay in the seals, so their proofs keep working.

import { tokenize } from "@sigil/core";
import type { Db } from "./db";
import { serverConfig } from "./config";
import { logRead, type LogEntry } from "./store";

/** Alex's vault. A fixed id no sign-up can make (random ids have no dashes in this shape). */
export const READY_SELF_USER = "ready-self-alex";
/** How the reads show in Alex's log: a visitor asking on /vault. */
export const READY_SELF_APP = "visitor-on-vault";
export const READY_SELF_NAME = "Alex";
export const QUESTION_CHARS = 300;
/** Sealed entries of Alex's log are cleared after this long. */
export const KEEP_MS = 2 * 86_400_000;

export interface ReadyMemory {
  id: string;
  title: string;
  body: string;
  tags: string[];
  /** Words people use when they ask about it, besides the title and tags. */
  words: string[];
}

export const READY_MEMORIES: ReadyMemory[] = [
  {
    id: "alex-short-answers",
    title: "Prefers short answers",
    body: "Alex prefers short answers: three sentences at most, then ask before going on.",
    tags: ["preferences", "writing"],
    words: ["answer", "answers", "reply", "replies", "long", "length", "brief", "concise", "talk", "write", "respond", "like"],
  },
  {
    id: "alex-penicillin",
    title: "Allergic to penicillin",
    body: "Alex is allergic to penicillin. It caused a rash and swelling in 2019, so amoxicillin is out too.",
    tags: ["health", "allergy"],
    words: ["allergic", "allergy", "allergies", "medicine", "medication", "drug", "drugs", "antibiotic", "antibiotics", "amoxicillin", "doctor", "reaction", "sick", "rash"],
  },
  {
    id: "alex-mornings",
    title: "Works best before nine",
    body: "Alex works best before nine in the morning: hard work first, calls after lunch.",
    tags: ["work", "schedule"],
    words: ["best", "morning", "mornings", "early", "focus", "productive", "hours", "time", "when", "meeting", "meetings", "call", "calls", "deep", "nine", "schedule"],
  },
  {
    id: "alex-coffee",
    title: "Coffee order",
    body: "Alex drinks an oat flat white with no sugar, and only decaf after two in the afternoon.",
    tags: ["food", "preferences"],
    words: ["coffee", "drink", "drinks", "order", "cafe", "latte", "milk", "oat", "decaf", "caffeine", "tea"],
  },
  {
    id: "alex-food",
    title: "Vegetarian",
    body: "Alex has been vegetarian since 2021, eats fish now and then, and loves a Thai green curry.",
    tags: ["food"],
    words: ["eat", "eats", "food", "dinner", "lunch", "meat", "vegetarian", "vegan", "restaurant", "cook", "curry", "fish", "diet", "meal"],
  },
  {
    id: "alex-running",
    title: "Running",
    body: "Alex runs 5 km along the river on Tuesdays and Saturdays, training for a 10 km race in spring.",
    tags: ["health", "sport"],
    words: ["run", "runs", "running", "sport", "sports", "exercise", "training", "fitness", "race", "weekend", "hobby", "hobbies"],
  },
  {
    id: "alex-sister",
    title: "Sister Maya",
    body: "Alex's sister Maya has her birthday on 14 March. She likes house plants and crime novels.",
    tags: ["family", "dates"],
    words: ["sister", "maya", "birthday", "gift", "present", "family", "plants", "books", "novel", "novels", "buy", "get"],
  },
  {
    id: "alex-travel",
    title: "How Alex travels",
    body: "Alex books a window seat, travels with carry-on only and takes the train for trips under five hours.",
    tags: ["travel", "preferences"],
    words: ["travel", "trip", "trips", "flight", "fly", "plane", "seat", "train", "luggage", "bag", "holiday", "book"],
  },
];

/** Questions a visitor can tap. Each is answered by one memory above. */
export const READY_SUGGESTIONS = ["Is Alex allergic to anything?", "When does Alex work best?", "How does Alex like answers?", "What could I get Alex's sister?"];

// Words that say nothing about which memory is meant.
const STOP = new Set(
  "a an and any anything are about as at be best can could did do does for from get has have how i in is it its me my of on or should so tell that the their them there they this to was what when where which who why will with would you your alex alex's alexs".split(
    " ",
  ),
);
// "best" and "get" are common, but they still help a little through the memory's own words.
const SOFT = new Set(["best", "get"]);

function terms(question: string): string[] {
  const words = tokenize(question.replace(/'s\b/gi, ""));
  return [...new Set(words.filter((w) => (!STOP.has(w) || SOFT.has(w)) && w.length > 1))];
}

const stem = (w: string) => w.replace(/(ies|es|s|ing|ed)$/, "") || w;

function same(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a))) return true;
  return stem(a) === stem(b) && stem(a).length >= 3;
}

/** How well a memory fits the question: titles weigh most, then tags and the memory's words, then its text. */
export function scoreMemory(m: ReadyMemory, question: string): number {
  const title = tokenize(m.title);
  const tags = m.tags.flatMap(tokenize);
  const body = tokenize(m.body);
  let score = 0;
  for (const t of terms(question)) {
    const soft = SOFT.has(t) ? 0.25 : 1;
    if (title.some((w) => same(w, t))) score += 3 * soft;
    else if (m.words.some((w) => same(w, t)) || tags.some((w) => same(w, t))) score += 2 * soft;
    else if (body.some((w) => same(w, t))) score += 1 * soft;
  }
  return score;
}

/** The memories that answer the question, best first: the best one, and a second only when it fits nearly as well. */
export function bestMemories(question: string): ReadyMemory[] {
  const ranked = READY_MEMORIES.map((m) => ({ m, s: scoreMemory(m, question) }))
    .filter((x) => x.s >= 1.5)
    .sort((a, b) => b.s - a.s);
  if (!ranked.length) return [];
  const [top, next] = ranked;
  return next && next.s >= top.s * 0.8 && next.s >= 2 ? [top.m, next.m] : [top.m];
}

export function ensureReadySelf(db: Db): void {
  db.prepare("INSERT OR IGNORE INTO users (id, created_at) VALUES (?, ?)").run(READY_SELF_USER, new Date(0).toISOString());
}

export interface ReadyEntry {
  id: string;
  at: string;
  kind: string;
  count: number;
  memory: string | null;
  leaf: string;
  hour: number;
  sealed: boolean;
}

function viewEntry(e: Pick<LogEntry, "id" | "at" | "kind" | "count" | "memoryId" | "leaf" | "hour" | "sealed">): ReadyEntry {
  const ids = (e.memoryId ?? "").split(",");
  const titles = ids.map((x) => READY_MEMORIES.find((m) => m.id === x)?.title).filter(Boolean);
  return { id: e.id, at: e.at, kind: e.kind, count: e.count, memory: titles.length ? titles.join(", ") : null, leaf: e.leaf, hour: e.hour, sealed: e.sealed };
}

/** The last reads of Alex's vault, newest first: when, what and the fingerprint. Never a question. */
export function readyLog(db: Db, limit = 5): ReadyEntry[] {
  return (
    db.prepare("SELECT id, at, kind, count, memory_id, leaf, hour, sealed FROM read_log WHERE user_id = ? ORDER BY at DESC, id DESC LIMIT ?").all(READY_SELF_USER, limit) as Record<
      string,
      unknown
    >[]
  ).map((r) =>
    viewEntry({
      id: String(r.id),
      at: String(r.at),
      kind: String(r.kind) as LogEntry["kind"],
      count: Number(r.count),
      memoryId: r.memory_id == null ? null : String(r.memory_id),
      leaf: String(r.leaf),
      hour: Number(r.hour),
      sealed: Number(r.sealed) === 1,
    }),
  );
}

export function readySelf(db: Db) {
  return {
    name: READY_SELF_NAME,
    memories: READY_MEMORIES.map(({ id, title, tags }) => ({ id, title, tags })),
    suggestions: READY_SUGGESTIONS,
    periodSeconds: serverConfig.sealSeconds,
    log: readyLog(db),
  };
}

export interface ReadyAnswer {
  answer: string | null;
  sources: { id: string; title: string; body: string; tags: string[] }[];
  /** The read-log entry this answer made, or null when no memory was read. */
  entry: ReadyEntry | null;
  /** When the seal that takes this entry is made. */
  sealAt: string | null;
  periodSeconds: number;
  suggestions: string[];
  log: ReadyEntry[];
}

/** Answers one question from Alex's memories, and logs the read. */
export function askReadySelf(db: Db, question: string, at = new Date()): ReadyAnswer {
  const q = question.trim().slice(0, QUESTION_CHARS);
  const hits = bestMemories(q);
  const periodSeconds = serverConfig.sealSeconds;
  if (!hits.length) return { answer: null, sources: [], entry: null, sealAt: null, periodSeconds, suggestions: READY_SUGGESTIONS, log: readyLog(db) };
  ensureReadySelf(db);
  db.prepare("DELETE FROM read_log WHERE user_id = ? AND sealed = 1 AND at < ?").run(READY_SELF_USER, new Date(at.getTime() - KEEP_MS).toISOString());
  const e = logRead(db, { userId: READY_SELF_USER, appId: READY_SELF_APP }, "public", hits.map((m) => m.id).join(","), hits.length, at);
  return {
    answer: hits.map((m) => m.body).join(" "),
    sources: hits.map(({ id, title, body, tags }) => ({ id, title, body, tags })),
    entry: viewEntry(e),
    sealAt: new Date((e.hour + 1) * periodSeconds * 1000).toISOString(),
    periodSeconds,
    suggestions: READY_SUGGESTIONS.filter((s) => !bestMemories(s).some((m) => hits.includes(m))).slice(0, 3),
    log: readyLog(db),
  };
}
