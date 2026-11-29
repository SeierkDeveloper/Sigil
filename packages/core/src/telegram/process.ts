// The work an open vault or the owner's node does on what the bot sealed: the
// same code in both places, so a draft written in the Mini App and one written
// by the owner's node at three in the morning are made the same way.
//
// Everything here gets the owner's memories and model from its caller, and
// returns results as plain values; the caller seals, saves and sends them.

import { askLife, findEvidence, NOTHING_TEXT, type AskMemory, type LifeAnswer } from "../ask";
import { disagreementSignals } from "../thinks";
import { tokenize } from "../search";
import { editLessons, lessonPrompt, cleanLesson, weekAgenda, plainPlan } from "../work";
import type { ModelCaller } from "../model";
import type { ImmuneSettings } from "../immune";
import type { SelfLimits } from "../limits";
import { readTranscript, replyPairs } from "./export";
import type { DmPayload, EditPayload, ItemResult, ResultSource, TgPerson } from "./items";
import { aloneVerdict, type TelegramSettings } from "./settings";
import { chatDraftPrompt, cleanModelDraft, draftWithoutModel, pickExamples, type ChatLine, type ReplyPair, type VoiceProfile } from "./voice";
import { whoIsThis, type WhoMemory } from "./whois";
import { catchupPrompt, plainCatchup, type GroupLine } from "./catchup";
import { followUpFor, promiseLine, type ThreadLine } from "./promises";
import { styleDraft } from "./voice";
import type { Routine } from "./routines";

/** A memory as the work reads it; one imported from a Telegram chat names that chat. */
export type TgMemory = AskMemory & { chat?: { id: string | null; name: string; group: boolean } | null };

export interface Brain {
  /** The owner's name, as the self uses it. */
  name: string;
  settings: TelegramSettings;
  limits: Pick<SelfLimits, "neverTouch">;
  voice: VoiceProfile;
  /** Lines the owner's edits taught ("How I write"). */
  lessons: string[];
  model: ModelCaller | null;
  /** Every memory this vault or node may read for Telegram. */
  memories: TgMemory[];
  /** Folders the self may answer from; empty for all the caller gave. */
  folderIds?: string[];
  immune?: ImmuneSettings;
  embedQuery?: (q: string) => Promise<Float32Array | null>;
  vectors?: Map<string, Float32Array>;
  now?: number;
}

const isChat = (m: TgMemory) => !!m.chat;

/** Whether an imported one-to-one chat is with this person: by Telegram's id, or else by name. */
function chatWith(m: TgMemory, person: TgPerson): boolean {
  if (!m.chat || m.chat.group) return false;
  if (m.chat.id && m.chat.id === person.id) return true;
  return !!person.name.trim() && m.chat.name.toLowerCase() === person.name.trim().toLowerCase();
}

/** The imported chats with this person, as lines, oldest first. */
export function historyWith(brain: Pick<Brain, "memories">, person: TgPerson): { at: string; from: string; text: string; mine: boolean }[] {
  if (!person.name.trim() && !person.id) return [];
  const chats = brain.memories.filter((m) => chatWith(m, person)).sort((a, b) => ((a.createdAt ?? a.editedAt) < (b.createdAt ?? b.editedAt) ? -1 : 1));
  return chats.flatMap((m) => readTranscript(m.body));
}

/** The owner's replies to use as examples: to this person first, then to anyone. */
export function examplesFor(brain: Pick<Brain, "memories">, person: TgPerson, max = 400): { pairs: ReplyPair[]; mine: string[] } {
  const own = replyPairs(historyWith(brain, person));
  const others = brain.memories
    .filter((m) => m.chat && !m.chat.group && !chatWith(m, person))
    .slice(-60)
    .flatMap((m) => replyPairs(readTranscript(m.body)));
  const pairs = [...own.slice(-max), ...others.slice(-max)];
  const mine = brain.memories.filter((m) => isChat(m)).flatMap((m) => readTranscript(m.body).filter((l) => l.mine).map((l) => l.text)).slice(-2000);
  return { pairs, mine };
}

function sourcesOf(found: { n: number; id: string; title: string }[]): ResultSource[] {
  return found.map((s) => ({ n: s.n, id: s.id, title: s.title }));
}

/** Memories that may help answer a message, from the self's folders, without the chats themselves. */
function helpful(brain: Brain, text: string, max = 4): { n: number; id: string; title: string; text: string }[] {
  const pool = brain.memories.filter((m) => !isChat(m));
  if (!pool.length || !tokenize(text).some((t) => t.length >= 3)) return [];
  const ev = findEvidence({ question: text.slice(0, 500), memories: pool, folderIds: brain.folderIds?.length ? brain.folderIds : null, immune: brain.immune, now: brain.now, maxSources: max });
  return ev.sources.map((s) => ({ n: s.n, id: s.id, title: s.title, text: s.text }));
}

export interface DmContext {
  /** The conversation since the bot was connected, oldest first, without the message being answered. */
  recent: ChatLine[];
  /** Replies the self already sent on its own today. */
  aloneToday: number;
}

/** A draft reply to one DM, in the owner's voice, with the "Who is this?" card on a first message. */
export async function draftDm(brain: Brain, dm: DmPayload, ctx: DmContext): Promise<Extract<ItemResult, { kind: "draft" }>> {
  const history = historyWith(brain, dm.from);
  const { pairs, mine } = examplesFor(brain, dm.from);
  const thread: ChatLine[] = [...history.slice(-10).map((l) => ({ from: l.mine ? "me" : dm.from.name, text: l.text, at: l.at })), ...ctx.recent.slice(-10), { from: dm.from.name, text: dm.text, at: dm.at }];
  const who =
    dm.first && brain.settings.whoIsThis
      ? whoIsThis(
          dm.from,
          brain.memories.map((m): WhoMemory => ({ id: m.id, title: m.title, folder: m.folder, body: m.body, editedAt: m.editedAt, createdAt: m.createdAt, tags: m.tags, chatWith: m.chat && !m.chat.group && chatWith(m, dm.from) ? dm.from.name : null, telegram: isChat(m) })),
          brain.now,
        )
      : null;
  let text = "";
  let basis: "model" | "example" | "holding" = "holding";
  let sources: ResultSource[] = who?.sources ?? [];
  const incoming = dm.text || (dm.media ? `[${dm.media}]` : "");
  if (brain.model && incoming.trim()) {
    try {
      const found = helpful(brain, incoming);
      const examples = pickExamples(pairs, incoming, dm.from.name);
      const prompt = chatDraftPrompt({ name: brain.name, contact: dm.from.name, thread, voice: brain.voice, examples, lessons: brain.lessons, memories: found });
      text = cleanModelDraft(await brain.model.complete(prompt), brain.name, brain.voice);
      if (text) {
        basis = "model";
        if (!who) sources = sourcesOf(found);
      }
    } catch {
      text = "";
    }
  }
  if (!text) {
    const d = draftWithoutModel(incoming, pairs, mine, brain.voice, dm.from.name);
    text = d.text;
    basis = d.basis;
  }
  const auto = brain.settings.alone.on && basis !== "holding" ? aloneVerdict(brain.settings, brain.limits, { from: dm.from, text: dm.text, draft: text }, ctx.aloneToday) : null;
  return { kind: "draft", to: dm.from.name, text, who: who?.lines ?? null, basis, auto, sources };
}

/** An answer as a chat shows it: each sentence with the numbers of its memories, then the memories by number. */
export function answerText(a: LifeAnswer): { text: string; sources: ResultSource[] } {
  const num = new Map(a.sources.map((s, i) => [s.id, i + 1]));
  const sources = a.sources.slice(0, 8).map((s, i) => ({ n: i + 1, id: s.id, title: s.title }));
  if (a.kind === "nothing") return { text: NOTHING_TEXT, sources: [] };
  if (a.kind === "answer") {
    const body = a.sentences.map((s) => `${s.text} ${s.ids.map((id) => `[${num.get(id)}]`).join("")}`).join(" ");
    return { text: body, sources };
  }
  const lines = ["No model key is set for your self, so these are the memories that answer best:"];
  for (const s of a.sources.slice(0, 5)) lines.push(`[${num.get(s.id)}] ${s.title}: ${s.passage.replace(/\s+/g, " ").slice(0, 220)}`);
  return { text: lines.join("\n"), sources };
}

/** A question to the self, answered from the whole vault the caller gave, every sentence linked to a memory. */
export async function answerQuestion(brain: Brain, question: string): Promise<Extract<ItemResult, { kind: "answer" }>> {
  const q = question.replace(/\s+/g, " ").trim();
  if (!q) return { kind: "answer", text: "Ask a question after /ask, for example: /ask when is the dentist?", sources: [], dropped: 0 };
  const queryVector = brain.embedQuery ? await brain.embedQuery(q).catch(() => null) : null;
  const life = await askLife({ question: q, memories: brain.memories, folderIds: brain.folderIds?.length ? brain.folderIds : null, model: brain.model, immune: brain.immune, now: brain.now, queryVector, vectors: brain.vectors });
  const { text, sources } = answerText(life);
  return { kind: "answer", text, sources, dropped: life.dropped };
}

/** "Catch me up" on a group, with the owner's model when there is one. */
export async function catchUp(brain: Brain, chat: string, lines: GroupLine[]): Promise<Extract<ItemResult, { kind: "summary" }>> {
  const names = [...brain.settings.names, brain.name].filter(Boolean);
  if (brain.model && lines.length >= 8) {
    try {
      const out = (await brain.model.complete(catchupPrompt(chat, lines, brain.name))).trim();
      if (out) return { kind: "summary", text: `${chat}, ${lines.length} new messages:\n\n${out}` };
    } catch {
      // The plain summary below stands in.
    }
  }
  return { kind: "summary", text: plainCatchup(chat, lines, names) };
}

/** What an edit to a draft teaches, as plain lines for "How I write". */
export async function lessonFromEdit(brain: Pick<Brain, "model">, edit: EditPayload, withModel = true): Promise<string[]> {
  if (edit.original.trim() === edit.edited.trim()) return [];
  if (brain.model && withModel) {
    try {
      const lines = cleanLesson(await brain.model.complete({ ...lessonPrompt(edit.original, edit.edited), maxTokens: 400 }));
      if (lines.length) return lines;
    } catch {
      // The plain summary below stands in.
    }
  }
  return editLessons(edit.original, edit.edited, edit.to.name);
}

function overlap(a: string, b: string): number {
  const sa = new Set(tokenize(a).filter((t) => t.length > 2));
  const sb = new Set(tokenize(b).filter((t) => t.length > 2));
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter++;
  return inter / Math.min(sa.size, sb.size);
}

/** A memory that may disagree with what the owner just told the bot, and why. */
export function disagreesWith(brain: Pick<Brain, "memories">, text: string): { memory: TgMemory; signals: string[] } | null {
  let best: { memory: TgMemory; signals: string[]; score: number } | null = null;
  for (const m of brain.memories) {
    if (isChat(m)) continue;
    const other = `${m.title}\n${m.body.slice(0, 2000)}`;
    const o = overlap(text, other);
    if (o < 0.5) continue;
    const signals = disagreementSignals(text, other);
    if (!signals.length) continue;
    const score = o + signals.length * 0.2;
    if (!best || score > best.score) best = { memory: m, signals, score };
  }
  return best ? { memory: best.memory, signals: best.signals } : null;
}

export function checkResult(brain: Pick<Brain, "memories">, text: string): ItemResult {
  const hit = disagreesWith(brain, text);
  if (!hit) return { kind: "none" };
  return {
    kind: "notice",
    text: `What you just kept may disagree with "${hit.memory.title}" (${hit.memory.folder}, ${hit.memory.editedAt.slice(0, 10)}): ${hit.signals.join("; ")}. Both are in your vault; open Review to keep one or mark both true.`,
    buttons: [{ text: "Open Review", start: "review" }],
  };
}

/** What a timed routine says when it runs. A catch-up routine is run by the caller, which has the group's messages. */
export async function runRoutine(brain: Brain, routine: Routine): Promise<ItemResult> {
  const now = new Date(brain.now ?? Date.now());
  switch (routine.action.kind) {
    case "day": {
      const calendar = brain.memories.filter((m) => m.source?.kind === "calendar");
      const today = weekAgenda(calendar.map((m) => ({ id: m.id, title: m.title, body: m.body, createdAt: m.createdAt ?? m.editedAt })), now)[0];
      const due = brain.settings.promiseList.filter((p) => p.state === "open" && Date.parse(p.dueAt) < now.getTime() + 86_400_000);
      const lines = [`Your day, ${now.toISOString().slice(0, 10)}:`];
      if (today.events.length) for (const e of today.events) lines.push(`- ${e.allDay ? "All day" : e.start.slice(11, 16)}: ${e.title}`);
      else lines.push("- Nothing in your calendar.");
      if (due.length) {
        lines.push("", "Promises due:");
        for (const p of due.slice(0, 6)) lines.push(`- ${promiseLine(p, now.getTime())}`);
      }
      return { kind: "summary", text: lines.join("\n") };
    }
    case "week": {
      const calendar = brain.memories.filter((m) => m.source?.kind === "calendar");
      return { kind: "summary", text: plainPlan(weekAgenda(calendar.map((m) => ({ id: m.id, title: m.title, body: m.body, createdAt: m.createdAt ?? m.editedAt })), now)) };
    }
    case "promises": {
      const open = brain.settings.promiseList.filter((p) => p.state === "open").sort((a, b) => (a.dueAt < b.dueAt ? -1 : 1));
      if (!open.length) return { kind: "summary", text: "No open promises. Everything you promised in your chats is done." };
      return { kind: "summary", text: [`${open.length} open ${open.length === 1 ? "promise" : "promises"}:`, ...open.slice(0, 12).map((p) => `- ${promiseLine(p, now.getTime())}`)].join("\n") };
    }
    case "ask":
      return answerQuestion(brain, routine.action.question);
    case "remind":
      return { kind: "notice", text: `Reminder: ${routine.action.text}` };
    case "checkin":
      return { kind: "notice", text: "Your routine asks: are you still here? Tap below so your legacy plan knows.", buttons: [{ text: "I am still here", start: "checkin" }] };
    default:
      return { kind: "none" };
  }
}

function ago(iso: string, now: number): string {
  const days = Math.round((now - Date.parse(iso)) / 86_400_000);
  return days <= 1 ? "yesterday" : `${days} days ago`;
}

/**
 * A follow-up for one conversation, when a question waits too long on either
 * side: their question the owner has not answered (with a draft answer), or
 * the owner's question nobody answered (with a short follow-up in the owner's
 * words). Null when nothing waits.
 */
export async function nudgeFor(brain: Brain, contact: TgPerson, lines: (ThreadLine & { from?: string })[], recent: ChatLine[]): Promise<{ text: string; draft: string; key: string } | null> {
  const now = brain.now ?? Date.now();
  const f = followUpFor(lines, now);
  if (!f) return null;
  const quote = f.question.length > 200 ? `${f.question.slice(0, 197)}...` : f.question;
  if (f.kind === "owed") {
    const d = await draftDm(brain, { kind: "dm", from: contact, text: f.question, at: f.since, first: false, media: null }, { recent: recent.slice(0, -1), aloneToday: 0 });
    return { key: `${contact.id}:${f.since}`, text: `${contact.name} asked you ${ago(f.since, now)}: "${quote}" You have not answered yet. A draft in your words:`, draft: d.text };
  }
  return { key: `${contact.id}:${f.since}`, text: `You asked ${contact.name} ${ago(f.since, now)}: "${quote}" There is no answer yet. A follow-up in your words:`, draft: styleDraft("Just checking in on this.", brain.voice) };
}
