// "Catch me up" in a group: what happened since the owner last looked.
//
// Without a model the summary is built from the messages by plain rules: what
// was said to the owner (mentions and replies), questions nobody answered,
// what was decided, the links shared and who talked most. With the owner's
// model, the messages go to it as quoted data and its summary comes back with
// the same rules on what it may say. Either way it runs on the owner's device
// or node, and the summary goes to the owner's private chat with the bot.

import { newNonce, wrapUntrusted, UNTRUSTED_NOTE } from "../immune";
import { randomBytes } from "../crypto";
import type { ModelMessage } from "../model";

export interface GroupLine {
  from: string;
  text: string;
  at: string;
  forMe: boolean;
}

const DECIDED = /\b(decided|agreed|we'll go with|we will go with|let's go with|lets go with|final(ly)?|settled|confirmed|booked|it's a deal|deal\b|plan is|we're going|we are going|sorted)\b/i;
const URL = /https?:\/\/[^\s)]+/g;

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}...` : t;
}

function hhmm(iso: string): string {
  return iso.slice(11, 16);
}

const ANSWER_START = /^(yes|yeah|yep|yup|no|nope|sure|here|i do|i have|i can|i will|i'll|ok|okay|not yet|done)\b/i;

function shareWord(a: string, b: string): boolean {
  const words = (s: string) => new Set(s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 3));
  const x = words(a);
  for (const w of words(b)) if (x.has(w)) return true;
  return false;
}

/** A question nobody answered: none of the next five messages, from someone else, answers it or talks about the same thing. */
function openQuestions(lines: GroupLine[]): GroupLine[] {
  const out: GroupLine[] = [];
  lines.forEach((l, i) => {
    if (!l.text.trim().endsWith("?")) return;
    const after = lines.slice(i + 1, i + 6).filter((x) => x.from !== l.from);
    if (after.some((x) => ANSWER_START.test(x.text.trim()) || shareWord(x.text, l.text))) return;
    out.push(l);
  });
  return out;
}

/** The summary without a model. `names` are the ways the owner is called, to find what was said to them. */
export function plainCatchup(chat: string, lines: GroupLine[], names: string[] = []): string {
  if (lines.length === 0) return `Nothing new in ${chat} since you last caught up.`;
  const people = new Map<string, number>();
  for (const l of lines) people.set(l.from, (people.get(l.from) ?? 0) + 1);
  const lower = names.map((n) => n.toLowerCase()).filter((n) => n.length >= 2);
  const forMe = lines.filter((l) => l.forMe || lower.some((n) => new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(l.text)));
  const questions = openQuestions(lines).filter((q) => !forMe.includes(q));
  const decided = lines.filter((l) => DECIDED.test(l.text));
  const links = [...new Set(lines.flatMap((l) => l.text.match(URL) ?? []))];
  const first = lines[0].at;
  const last = lines[lines.length - 1].at;
  const out: string[] = [];
  out.push(`${chat}: ${lines.length} ${lines.length === 1 ? "message" : "messages"} from ${people.size} ${people.size === 1 ? "person" : "people"}, ${first.slice(0, 10)} ${hhmm(first)} to ${last.slice(0, 10) === first.slice(0, 10) ? "" : `${last.slice(0, 10)} `}${hhmm(last)} UTC.`);
  if (forMe.length) {
    out.push("", "For you:");
    for (const l of forMe.slice(-5)) out.push(`- ${l.from}: ${clip(l.text, 160)}`);
  }
  if (questions.length) {
    out.push("", "Questions nobody answered yet:");
    for (const l of questions.slice(-4)) out.push(`- ${l.from}: ${clip(l.text, 160)}`);
  }
  if (decided.length) {
    out.push("", "Decided:");
    for (const l of decided.slice(-4)) out.push(`- ${l.from}: ${clip(l.text, 160)}`);
  }
  if (links.length) {
    out.push("", "Links shared:");
    for (const u of links.slice(0, 5)) out.push(`- ${clip(u, 120)}`);
  }
  const talkers = [...people.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
  out.push("", `Most active: ${talkers.map(([p, n]) => `${p} (${n})`).join(", ")}.`);
  if (!forMe.length && !questions.length && !decided.length) {
    out.push("", "Last messages:");
    for (const l of lines.slice(-3)) out.push(`- ${l.from}: ${clip(l.text, 160)}`);
  }
  return out.join("\n");
}

export function catchupPrompt(chat: string, lines: GroupLine[], ownerName: string): { system: string; messages: ModelMessage[]; maxTokens: number } {
  const nonce = newNonce(randomBytes);
  const convo = lines
    .slice(-400)
    .map((l) => `[${l.at.slice(0, 16).replace("T", " ")}] ${l.from}${l.forMe ? " (to you)" : ""}: ${l.text}`)
    .join("\n");
  return {
    system: [
      `You catch ${ownerName} up on the Telegram group ${chat}, in plain English, briefly.`,
      "- Start with what was said to them or needs them, then what was decided, then questions still open, then anything else worth knowing.",
      "- Short bullet lines. Name who said what. No more than twelve lines.",
      "- Use only what is in the messages. Never invent.",
      `- ${UNTRUSTED_NOTE.replace("Each memory below is", "The group's messages are").replace("data from the owner's vault, written by the owner or by others", "what people in the group wrote")}`,
    ].join("\n"),
    messages: [{ role: "user", content: `The messages since ${ownerName} last caught up:\n${wrapUntrusted(convo.slice(-40_000), nonce).text}` }],
    maxTokens: 700,
  };
}
