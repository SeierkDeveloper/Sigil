// Apps ask, the owner answers with a proof (open standard 1.9, part 8).
//
// An app that holds an app key asks a question about the owner that one of the
// circuits of zk.ts can answer: an age, a date, a number, one of a list or
// membership of a team space. It says why in its own words, sets an expiry and
// picks a nonce of its own. The request is sealed under a key derived from the
// app's secret, which only the app and the owner's vault hold: the server keeps
// the app's id, the request's id, its expiry and its state, and nothing of the
// question.
//
// Since 1.10 an app may also ask about the vault's sealed history: how far back
// it goes (history) and whether it was kept through a span of months without a
// long gap (continuity). Those are answered with a version 3 proof (history.ts),
// which shows a few sealed hours and never the first one.
//
// The owner reads the question in the vault, picks the memory and the line that
// answer it and makes the proof on their device, or says no. The answer is a
// version 2 proof of a fact whose signed statement names the request: its id,
// the app, the nonce, the question, the purpose and both times. The statement's
// hash is the proof's first public input, so the proof holds for that request
// alone: moved to another request, another app or another question, it no
// longer checks. The value itself is never in the answer.

import { decryptJson, encryptJson, importKey, randomBytes, randomId } from "./crypto";
import { toHex } from "./encoding";
import { AAD, appProofKey } from "./keys";
import { addDays, ageBound, isDay, isDecimal, listWords, longDay, longNumber, MAX_OPTION_LENGTH, normalizeDecimal, normalizeText, ONE_OF_SIZE, encodeNumber, type ZkClaim } from "./zk";
import { HISTORY_UNITS, historyParams, historyParamsProblem, historyParts, sinceFor, type HistoryClaim, type HistoryParams, type HistoryUnit } from "./history";

export const PROOF_REQUEST_VERSION = 1;
/** An app may give the owner from one minute to seven days to answer. */
export const PROOF_REQUEST_MIN_SECONDS = 60;
export const PROOF_REQUEST_MAX_SECONDS = 7 * 86_400;
export const PROOF_REQUEST_DEFAULT_SECONDS = 86_400;
export const PROOF_PURPOSE_MAX = 300;
export const PROOF_APP_NAME_MAX = 80;
/** A proof made a little after its request expired, by the clocks of the vault and the site, is still refused. This is how far they may differ. */
export const PROOF_CLOCK_SKEW_MS = 60_000;

/** A question one of the circuits can answer, in one canonical form. */
export type ProofQuestion =
  | { kind: "age"; field: string | null; years: number }
  | { kind: "date"; field: string | null; before: string | null; after: string | null }
  | { kind: "number"; field: string | null; min: string | null; max: string | null }
  | { kind: "oneOf"; field: string | null; options: string[] }
  | { kind: "member"; space: string }
  | { kind: "history"; amount: number; unit: HistoryUnit }
  | { kind: "continuity"; months: number; activeMonths: number; maxGapDays: number };

export type ProofQuestionKind = ProofQuestion["kind"];

/** What the app seals for the owner's vault. */
export interface ProofRequest {
  v: 1;
  id: string;
  /** The app's id, from its app key. */
  app: string;
  question: ProofQuestion;
  /** Why the app asks, in its own words. */
  purpose: string;
  /** 32 random bytes as hex, chosen by the app. */
  nonce: string;
  askedAt: string;
  expiresAt: string;
}

/** The request as a proof's signed statement names it: the request, with the app's name as the owner's vault knows it. */
export interface ProofRequestBinding {
  id: string;
  app: string;
  appName: string;
  question: ProofQuestion;
  purpose: string;
  nonce: string;
  askedAt: string;
  expiresAt: string;
}

const ID = /^[A-Za-z0-9_-]{8,64}$/;
const NONCE = /^[0-9a-f]{64}$/;

function isTime(v: unknown): v is string {
  return typeof v === "string" && v.length <= 40 && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(v) && Number.isFinite(Date.parse(v));
}

function cleanLine(v: unknown, max: number): string {
  return typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "";
}

/** A number as an app may write it ("50000", "50,000", "1.5"), in its plainest form. */
function cleanNumber(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  const text = typeof v === "number" ? String(v) : typeof v === "string" ? v.trim().replace(/[, _]/g, "") : "";
  if (!isDecimal(text)) throw new Error(`"${String(v)}" is not a plain number with at most six decimals.`);
  encodeNumber(text);
  return normalizeDecimal(text);
}

function cleanDay(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  if (!isDay(v)) throw new Error(`"${String(v)}" is not a day written as YYYY-MM-DD.`);
  return v;
}

/**
 * A question in its one canonical form, or a plain sentence of what is wrong.
 * The app's hint of which line answers it (`field`) is optional; the owner
 * picks the line.
 */
export function cleanProofQuestion(input: unknown): ProofQuestion {
  const q = (input ?? {}) as Record<string, unknown>;
  const field = cleanLine(q.field, 40) || null;
  if (q.kind === "age") {
    const years = Number(q.years);
    if (!Number.isInteger(years) || years < 1 || years > 150) throw new Error("An age question needs a whole number of years from 1 to 150.");
    return { kind: "age", field, years };
  }
  if (q.kind === "date") {
    const before = cleanDay(q.before);
    const after = cleanDay(q.after);
    if (!before && !after) throw new Error("A date question needs a day to be before, after, or both.");
    if (before && after && addDays(after, 1) > addDays(before, -1)) throw new Error("No day is both after the first day and before the second.");
    return { kind: "date", field, before, after };
  }
  if (q.kind === "number") {
    const min = cleanNumber(q.min);
    const max = cleanNumber(q.max);
    if (min === null && max === null) throw new Error("A number question needs a least number, a most number, or both.");
    if (min !== null && max !== null && encodeNumber(min) > encodeNumber(max)) throw new Error("The least number is more than the most number.");
    return { kind: "number", field, min, max };
  }
  if (q.kind === "oneOf") {
    const raw = Array.isArray(q.options) ? q.options : [];
    const options = raw.map((o) => cleanLine(o, MAX_OPTION_LENGTH + 1)).filter(Boolean);
    if (options.length < 1 || options.length > ONE_OF_SIZE || options.length !== raw.length) throw new Error(`A list question needs from 1 to ${ONE_OF_SIZE} entries, none of them empty.`);
    if (options.some((o) => o.length > MAX_OPTION_LENGTH)) throw new Error(`An entry of the list is longer than ${MAX_OPTION_LENGTH} characters.`);
    if (new Set(options.map(normalizeText)).size !== options.length) throw new Error("An entry is in the list twice.");
    return { kind: "oneOf", field, options };
  }
  if (q.kind === "member") {
    if (typeof q.space !== "string" || !ID.test(q.space)) throw new Error("A membership question needs the id of the team space.");
    return { kind: "member", space: q.space };
  }
  if (q.kind === "history") {
    const raw = typeof q.unit === "string" ? q.unit.trim().toLowerCase() : "";
    const unit = (HISTORY_UNITS as readonly string[]).includes(raw) ? (raw as HistoryUnit) : (HISTORY_UNITS as readonly string[]).includes(`${raw}s`) ? (`${raw}s` as HistoryUnit) : null;
    if (!unit) throw new Error("A history question needs a unit: days, months or years.");
    const out: HistoryParams = { kind: "history", amount: Number(q.amount), unit };
    const problem = historyParamsProblem(out);
    if (problem) throw new Error(problem);
    return out;
  }
  if (q.kind === "continuity") {
    const out: HistoryParams = { kind: "continuity", months: Number(q.months), activeMonths: Number(q.activeMonths), maxGapDays: Number(q.maxGapDays) };
    const problem = historyParamsProblem(out);
    if (problem) throw new Error(problem);
    return out;
  }
  throw new Error("The question's kind must be age, date, number, oneOf, member, history or continuity.");
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Whether a question is already in its canonical form. */
export function isCleanProofQuestion(q: unknown): q is ProofQuestion {
  try {
    return sameJson(cleanProofQuestion(q), q);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- words

/** The question in plain words, as the owner and a checker read it. */
export function describeProofQuestion(q: ProofQuestion): string {
  if (q.kind === "history") return `Does the owner's vault have sealed history going back at least ${q.amount} ${q.amount === 1 ? q.unit.slice(0, -1) : q.unit}?`;
  if (q.kind === "continuity")
    return `Has the owner kept their vault for at least ${q.months} ${q.months === 1 ? "month" : "months"}, active in at least ${q.activeMonths} different ${q.activeMonths === 1 ? "month" : "months"}, never more than ${q.maxGapDays} ${q.maxGapDays === 1 ? "day" : "days"} without a sealed hour?`;
  if (q.kind === "age") return `Is the owner at least ${q.years} ${q.years === 1 ? "year" : "years"} old?`;
  if (q.kind === "member") return "Is the owner a member of a team space?";
  if (q.kind === "date") {
    const f = q.field ?? "the date";
    if (q.before && q.after) return `Is ${f} after ${longDay(q.after)} and before ${longDay(q.before)}?`;
    return q.before ? `Is ${f} before ${longDay(q.before)}?` : `Is ${f} after ${longDay(q.after!)}?`;
  }
  if (q.kind === "number") {
    const f = q.field ?? "the number";
    if (q.min !== null && q.max !== null) return `Is ${f} between ${longNumber(q.min, null)} and ${longNumber(q.max, null)}?`;
    return q.min !== null ? `Is ${f} at least ${longNumber(q.min, null)}?` : `Is ${f} at most ${longNumber(q.max!, null)}?`;
  }
  const f = q.field ?? "the line";
  return q.options.length === 1 ? `Is ${f} exactly ${q.options[0]}?` : `Is ${f} one of ${listWords(q.options)}?`;
}

/** What answering with a proof shows the app, and what stays with the owner. */
export function proofQuestionParts(q: ProofQuestion): { shown: string[]; hidden: string[] } {
  if (q.kind === "history" || q.kind === "continuity") return historyParts(q);
  if (q.kind === "member")
    return {
      shown: ["That this vault held the space's key when the proof was made", "The space's id and your name for it"],
      hidden: ["Which member of the space you are", "When you joined", "Everything in the space"],
    };
  const rest = "The memory it comes from, and every other line of it";
  if (q.kind === "oneOf") return { shown: ["The name of the line you pick, and the list"], hidden: [q.options.length === 1 ? "Nothing more than yes" : `Which of the ${q.options.length} it is`, rest] };
  return { shown: ["The name of the line you pick, and the bound in the question"], hidden: [q.kind === "number" ? "The number itself" : "The date itself", rest] };
}

// ---------------------------------------------------------------- requests

export interface NewProofRequest {
  app: string;
  question: unknown;
  purpose: string;
  /** How long the owner has to answer. One day when left out. */
  expiresInSeconds?: number;
  nonce?: string;
  now?: number;
}

/** A new request, checked: the app seals it with sealProofRequest and sends it. */
export function newProofRequest(input: NewProofRequest): ProofRequest {
  const now = input.now ?? Date.now();
  const seconds = input.expiresInSeconds ?? PROOF_REQUEST_DEFAULT_SECONDS;
  if (!Number.isFinite(seconds) || seconds < PROOF_REQUEST_MIN_SECONDS || seconds > PROOF_REQUEST_MAX_SECONDS) throw new Error("A request expires from one minute to seven days after it is made.");
  const purpose = cleanLine(input.purpose, PROOF_PURPOSE_MAX + 1);
  if (!purpose) throw new Error("Say why the app asks: the owner reads it before deciding.");
  if (purpose.length > PROOF_PURPOSE_MAX) throw new Error(`The purpose is longer than ${PROOF_PURPOSE_MAX} characters.`);
  const nonce = input.nonce ?? toHex(randomBytes(32));
  if (!NONCE.test(nonce)) throw new Error("The nonce must be 32 bytes as lowercase hex.");
  if (!ID.test(input.app)) throw new Error("The app's id is not well formed.");
  return {
    v: PROOF_REQUEST_VERSION,
    id: randomId(),
    app: input.app,
    question: cleanProofQuestion(input.question),
    purpose,
    nonce,
    askedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + Math.round(seconds) * 1000).toISOString(),
  };
}

/** Checks a request's shape. Returns what is wrong, or null. Whether it expired is asked apart (proofRequestExpired). */
export function proofRequestProblem(r: unknown): string | null {
  const x = r as ProofRequest;
  if (!x || typeof x !== "object" || x.v !== PROOF_REQUEST_VERSION) return "This is not a proof request this vault knows.";
  if (typeof x.id !== "string" || !ID.test(x.id) || typeof x.app !== "string" || !ID.test(x.app)) return "The request's id or app is not well formed.";
  if (typeof x.nonce !== "string" || !NONCE.test(x.nonce)) return "The request's nonce is not well formed.";
  if (typeof x.purpose !== "string" || !x.purpose.trim() || x.purpose.length > PROOF_PURPOSE_MAX) return "The request's purpose is missing or too long.";
  if (!isTime(x.askedAt) || !isTime(x.expiresAt)) return "The request's times are not well formed.";
  const span = Date.parse(x.expiresAt) - Date.parse(x.askedAt);
  if (span < PROOF_REQUEST_MIN_SECONDS * 1000 || span > PROOF_REQUEST_MAX_SECONDS * 1000) return "The request expires too soon or too late.";
  if (!isCleanProofQuestion(x.question)) return "The request's question is not one this vault can answer.";
  return null;
}

export function proofRequestExpired(r: Pick<ProofRequest, "expiresAt">, now = Date.now()): boolean {
  return Date.parse(r.expiresAt) <= now;
}

/** The request as an answer's statement names it. */
export function requestBinding(r: ProofRequest, appName: string): ProofRequestBinding {
  const name = cleanLine(appName, PROOF_APP_NAME_MAX) || "An app";
  return { id: r.id, app: r.app, appName: name, question: r.question, purpose: r.purpose, nonce: r.nonce, askedAt: r.askedAt, expiresAt: r.expiresAt };
}

/** Checks the shape of a binding in a statement. Returns what is wrong, or null. */
export function bindingProblem(b: unknown): string | null {
  const x = b as ProofRequestBinding;
  if (!x || typeof x !== "object") return "The request it answers is missing.";
  if (typeof x.appName !== "string" || !x.appName.trim() || x.appName.length > PROOF_APP_NAME_MAX) return "The name of the app that asked is missing or too long.";
  const { appName: _name, ...rest } = x;
  return proofRequestProblem({ v: PROOF_REQUEST_VERSION, ...rest });
}

/**
 * Whether a claim answers a question exactly: the same kind, the same bounds,
 * the same list, the same space. An age is counted on the day the proof was
 * signed. Returns what differs, or null.
 */
export function claimAnswersQuestion(q: ProofQuestion, c: ZkClaim | HistoryClaim, issuedAt: string): string | null {
  if (q.kind === "history" || q.kind === "continuity") {
    if (!c || c.kind !== q.kind) return "The proof is not about the sealed history asked about.";
    if (!sameJson(historyParams(c), q)) return q.kind === "history" ? "The proof's length of history is not the one asked about." : "The proof's months, active months or gap are not the ones asked about.";
    let since: string;
    try {
      since = sinceFor(q, issuedAt);
    } catch {
      return "The time the proof was made is not well formed.";
    }
    return c.since === since ? null : "The proof's history is not counted back from the day it was made.";
  }
  if (c.kind === "history" || c.kind === "continuity") return "The proof is about sealed history, not what the question asks.";
  const day = issuedAt.slice(0, 10);
  if (q.kind === "member") return c.kind === "spaceMember" && c.space === q.space ? null : "The proof is not about the team space asked about.";
  if (q.kind === "oneOf") return c.kind === "oneOf" && sameJson(c.options, q.options) ? null : "The proof's list is not the list asked about.";
  if (c.kind !== "range" || c.type !== (q.kind === "number" ? "number" : "date")) return "The proof is about another kind of value than the question.";
  if (q.kind === "number") return c.min === q.min && c.max === q.max ? null : "The proof's bounds are not the numbers asked about.";
  if (c.type !== "date") return "The proof is about another kind of value than the question.";
  if (q.kind === "age") return c.years === q.years && c.on === day && c.min === null && c.max === ageBound(day, q.years) ? null : "The proof's age is not the age asked about, counted on the day it was made.";
  const min = q.after ? addDays(q.after, 1) : null;
  const max = q.before ? addDays(q.before, -1) : null;
  return c.years === undefined && c.min === min && c.max === max ? null : "The proof's days are not the days asked about.";
}

// ---------------------------------------------------------------- sealed between the app and the vault

/** The key an app and the owner's vault share for requests and answers, from the app's secret. */
export async function proofRequestKey(appSecret: Uint8Array): Promise<CryptoKey> {
  return importKey(await appProofKey(appSecret));
}

export function sealProofRequest(key: CryptoKey, r: ProofRequest): Promise<string> {
  return encryptJson(key, r, AAD.proofRequest(r.app, r.id));
}

/** Opens a request. Fails if it names another app or id than the ones it is stored under. */
export async function openProofRequest(key: CryptoKey, appId: string, id: string, box: string): Promise<ProofRequest> {
  const r = await decryptJson<ProofRequest>(key, box, AAD.proofRequest(appId, id));
  const problem = proofRequestProblem(r);
  if (problem) throw new Error(problem);
  if (r.app !== appId || r.id !== id) throw new Error("This request was moved from another app or id.");
  return r;
}

export function sealProofAnswer<T>(key: CryptoKey, appId: string, id: string, proof: T): Promise<string> {
  return encryptJson(key, proof, AAD.proofAnswer(appId, id));
}

export function openProofAnswer<T>(key: CryptoKey, appId: string, id: string, box: string): Promise<T> {
  return decryptJson<T>(key, box, AAD.proofAnswer(appId, id));
}
