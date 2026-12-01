// Sealed history without the first sealed hour: version 3 of proofs of a fact
// (open standard 1.10, part 8).
//
// While the vault is open it signs one presence statement per seal period, and
// each one is sealed in that hour's root (life.ts). Version 1 proved months of
// history by showing the first sealed hour and a latest one. Version 3 proves
// two claims and never needs the first hour:
//
//   history      the vault has sealed history going back at least N days,
//                months or years: one sealed presence hour that ended on or
//                before the day N back. The vault shows the latest such hour,
//                so the proof says nothing about how much further back the
//                history goes.
//   continuity   the vault was kept through at least N months: sealed hours
//                from on or before the day N months back up to within G days
//                of the proof, never more than G days apart, in at least K
//                different calendar months. The vault shows the fewest hours
//                that make the chain, never the first one unless it is needed.
//
// What is shown is exactly the hours listed in the proof, each with its signed
// presence statement and its proof up to the hour's root, and nothing else:
// not the first sealed hour, not how many hours there are, nothing in the
// vault. These proofs are not zero-knowledge: hiding the hours too would mean
// checking Ed25519 signatures and SHA-256 seals inside a circuit, far larger
// than the browser setup the circuits of zk.ts use. So the proof names the
// hours it rests on, and the vault picks as few as the claim needs.
//
// The day a history must reach is counted back from the moment the proof is
// signed (issuedAt, UTC): N days of 24 hours, or N calendar months (a year is
// twelve), the day of the month held where the month is long enough. The
// statement is sealed as a "disclose" entry within the hour it was signed, so
// it cannot be dated later than it was made.

import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { toBase64Url, toHex, utf8 } from "./encoding";
import { canonicalJson, presenceLeaf, verifyPresence, type CertificateHour, type SigningKey } from "./life";
import { fromHex32, verifyProof } from "./merkle";
import type { ProofRequestBinding } from "./proofrequest";

export const HISTORY_UNITS = ["days", "months", "years"] as const;
export type HistoryUnit = (typeof HISTORY_UNITS)[number];

/** The longest history a claim may ask about, in each unit. */
export const HISTORY_MAX: Record<HistoryUnit, number> = { days: 3650, months: 600, years: 50 };
export const CONTINUITY_MAX_MONTHS = 600;
export const CONTINUITY_MAX_GAP_DAYS = 365;
/** The most sealed hours a proof may show. Each is about a kilobyte. */
export const MAX_WITNESSES = 160;
/** A statement must be sealed within this long of being signed. */
export const HISTORY_SEAL_WINDOW_MS = 3_600_000;

const DAY_MS = 86_400_000;
/** The clocks of the vault and the site may differ by this much. */
const SKEW_MS = 60_000;

/** What a history proof claims, before the hours that show it are picked. */
export type HistoryParams = { kind: "history"; amount: number; unit: HistoryUnit } | { kind: "continuity"; months: number; activeMonths: number; maxGapDays: number };

export type HistoryClaim =
  | { kind: "history"; amount: number; unit: HistoryUnit; since: string; witness: CertificateHour }
  | { kind: "continuity"; months: number; activeMonths: number; maxGapDays: number; since: string; witnesses: CertificateHour[] };

export interface HistoryStatement {
  origin: string;
  periodSeconds: number;
  signingKey: string;
  issuedAt: string;
  claim: HistoryClaim;
  /** The app's request this proof answers, as in version 2. */
  request?: ProofRequestBinding;
}

/** On-chain times of seals, in milliseconds, for the hours asked; hours not on chain are left out. */
export type SealTimeSource = (hours: number[]) => Promise<Map<number, number>>;

// ---------------------------------------------------------------- time

/** The moment a history must reach: N days of 24 hours, or N calendar months, before the given time. */
export function historySince(issuedAt: string, amount: number, unit: HistoryUnit): string {
  const t = Date.parse(issuedAt);
  if (!Number.isFinite(t)) throw new Error("The time is not a time.");
  if (unit === "days") return new Date(t - amount * DAY_MS).toISOString();
  const months = unit === "years" ? amount * 12 : amount;
  const d = new Date(t);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() - months;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d.getUTCDate(), last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds())).toISOString();
}

export function sinceFor(p: HistoryParams, issuedAt: string): string {
  return p.kind === "history" ? historySince(issuedAt, p.amount, p.unit) : historySince(issuedAt, p.months, "months");
}

const hourStart = (h: number, period: number) => h * period * 1000;
const hourEnd = (h: number, period: number) => (h + 1) * period * 1000;
const monthOf = (h: number, period: number) => new Date(hourStart(h, period)).toISOString().slice(0, 7);
/** The time between two sealed hours with nothing sealed, as the life certificate counts it. */
const gapMs = (a: number, b: number, period: number) => (b - a - 1) * period * 1000;

// ---------------------------------------------------------------- the claim's shape

const whole = (v: unknown, lo: number, hi: number) => typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;

/** The most hours a chain over this many months with this longest gap can need: every two steps cover more than the gap. */
export function witnessesNeeded(months: number, maxGapDays: number): number {
  return 2 * Math.ceil((months * 31 + maxGapDays) / maxGapDays) + 2;
}

/** Checks what a history claim asks. Returns what is wrong, or null. */
export function historyParamsProblem(p: unknown): string | null {
  const x = p as HistoryParams;
  if (!x || typeof x !== "object") return "The claim is missing.";
  if (x.kind === "history") {
    if (!HISTORY_UNITS.includes(x.unit)) return "A length of history is counted in days, months or years.";
    if (!whole(x.amount, 1, HISTORY_MAX[x.unit])) return `A length of history is a whole number of ${x.unit} from 1 to ${HISTORY_MAX[x.unit]}.`;
    return null;
  }
  if (x.kind === "continuity") {
    if (!whole(x.months, 1, CONTINUITY_MAX_MONTHS)) return `A continuous history is a whole number of months from 1 to ${CONTINUITY_MAX_MONTHS}.`;
    if (!whole(x.maxGapDays, 1, CONTINUITY_MAX_GAP_DAYS)) return `The longest gap is a whole number of days from 1 to ${CONTINUITY_MAX_GAP_DAYS}.`;
    if (!whole(x.activeMonths, 1, x.months + 1)) return `The months with activity are a whole number from 1 to ${x.months + 1}: a span of ${x.months} months touches at most that many.`;
    if (witnessesNeeded(x.months, x.maxGapDays) > MAX_WITNESSES) return "That would need too many sealed hours in one proof: choose a longer gap or fewer months.";
    return null;
  }
  return "This kind of history claim is not known.";
}

export function historyParams(c: HistoryClaim): HistoryParams {
  return c.kind === "history" ? { kind: "history", amount: c.amount, unit: c.unit } : { kind: "continuity", months: c.months, activeMonths: c.activeMonths, maxGapDays: c.maxGapDays };
}

export function claimWitnesses(c: HistoryClaim): CertificateHour[] {
  if (c.kind === "history") return c.witness ? [c.witness] : [];
  return Array.isArray(c.witnesses) ? c.witnesses : [];
}

// ---------------------------------------------------------------- words

const unitWord = (n: number, unit: HistoryUnit) => `${n} ${n === 1 ? unit.slice(0, -1) : unit}`;

export function longTime(iso: string): string {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

/** The claim in one plain sentence, from what it asks. */
export function describeHistoryParams(p: HistoryParams): string {
  if (p.kind === "history") return `Sealed history going back at least ${unitWord(p.amount, p.unit)}`;
  return `Kept for at least ${unitWord(p.months, "months")}: active in at least ${unitWord(p.activeMonths, "months")}, never more than ${unitWord(p.maxGapDays, "days")} without a sealed hour`;
}

export function describeHistoryClaim(c: HistoryClaim): string {
  return describeHistoryParams(historyParams(c));
}

/** What the checker sees, and what stays hidden, in short lines. With no claim yet, the hours are counted in words. */
export function historyParts(p: HistoryParams, shownHours?: number): { shown: string[]; hidden: string[] } {
  if (p.kind === "history")
    return {
      shown: [`One sealed hour from on or before the day ${unitWord(p.amount, p.unit)} back, in which the vault was open: the latest such hour, not the first`],
      hidden: ["The first sealed hour, and how far back the history goes", "Every other hour, and how many there are", "Everything in the vault"],
    };
  const hours = shownHours === undefined ? "A few sealed hours" : shownHours === 1 ? "One sealed hour" : `${shownHours} sealed hours`;
  return {
    shown: [`${hours}, no more than ${unitWord(p.maxGapDays, "days")} apart, each showing only that the vault was open in it`],
    hidden: ["The first sealed hour, and how far back the history goes", "Every other hour, and how many there are", "Everything in the vault"],
  };
}

export function historyClaimParts(c: HistoryClaim): { shown: string[]; hidden: string[] } {
  return historyParts(historyParams(c), claimWitnesses(c).length);
}

export function historyAttestedBy(): string {
  return "The site's seals, and SigilSeal on chain when they are anchored: the presence the vault signed in each hour shown and its proof are checked here. This is not a zero-knowledge proof: it lists the hours it rests on, and nothing in the vault.";
}

// ---------------------------------------------------------------- the evidence

export interface HistoryEvidence {
  /** Null when the evidence holds; otherwise what is wrong, in a sentence. */
  problem: string | null;
  /** What the evidence shows, in a sentence, when it holds. */
  detail: string;
  /** The hours shown, with their roots, when every one holds. */
  roots: { hour: number; root: string }[];
  /** The hour the history reaches back to. */
  earliest: number | null;
}

function witnessOk(w: CertificateHour, s: Pick<HistoryStatement, "signingKey" | "origin" | "periodSeconds">): boolean {
  try {
    const period = Number(s.periodSeconds);
    const at = Date.parse(w?.entry?.at ?? "");
    if (!Number.isInteger(w.hour) || w.hour < 0 || !Number.isFinite(at) || Math.floor(at / 1000 / period) !== w.hour) return false;
    if (!verifyPresence(s.signingKey, s.origin, w.hour, period, w.entry.sig)) return false;
    return verifyProof(fromHex32(w.root), fromHex32(presenceLeaf(w.entry)), (w.proof ?? []).map(fromHex32));
  } catch {
    return false;
  }
}

function day(ms: number): string {
  return longTime(new Date(ms).toISOString());
}

/**
 * Checks a history claim against the hours it lists: each one signed by the
 * statement's key for that hour and leading to its root, and together reaching
 * back as far as the claim says (and, for continuity, never further apart than
 * the gap, up to the time of the proof, in enough months). The roots themselves
 * are compared with the site's and the chain's by the caller.
 */
export function checkHistoryEvidence(s: Pick<HistoryStatement, "signingKey" | "origin" | "periodSeconds" | "issuedAt" | "claim">): HistoryEvidence {
  const fail = (problem: string): HistoryEvidence => ({ problem, detail: problem, roots: [], earliest: null });
  const c = s.claim;
  const period = Number(s.periodSeconds);
  if (!Number.isInteger(period) || period < 1) return fail("The seal period is not well formed.");
  const params = c && (c.kind === "history" || c.kind === "continuity") ? historyParams(c) : null;
  const problem = params ? historyParamsProblem(params) : "This kind of history claim is not known.";
  if (problem || !params) return fail(problem ?? "The claim is not well formed.");
  let since: string;
  try {
    since = sinceFor(params, s.issuedAt);
  } catch {
    return fail("The time the proof was made is not well formed.");
  }
  if (c.since !== since) return fail("The day the history must reach is not the one its length gives, counted from when the proof was made.");
  const ws = claimWitnesses(c);
  if (ws.length < 1 || ws.length > MAX_WITNESSES) return fail(`A proof shows from 1 to ${MAX_WITNESSES} sealed hours.`);
  for (let i = 1; i < ws.length; i++) if (!(ws[i]?.hour > ws[i - 1]?.hour)) return fail("The sealed hours are not listed in order, each once.");
  const bad = ws.filter((w) => !witnessOk(w, s)).length;
  if (bad) return fail(bad === 1 && ws.length === 1 ? "The presence statement or its proof does not hold." : `${bad} of ${ws.length} presence statements or their proofs do not hold.`);
  const first = ws[0];
  const last = ws[ws.length - 1];
  const issued = Date.parse(s.issuedAt);
  if (hourEnd(first.hour, period) > Date.parse(since)) return fail(`The earliest hour shown ended after ${longTime(since)}, so it does not reach back that far.`);
  if (hourEnd(last.hour, period) > issued + SKEW_MS) return fail("An hour shown ends after the proof was made.");
  const roots = ws.map((w) => ({ hour: w.hour, root: w.root }));
  if (c.kind === "history") {
    return { problem: null, detail: `Presence signed by the vault's key in a sealed hour that ended ${day(hourEnd(first.hour, period))}, on or before ${longTime(since)}. The first sealed hour is not shown.`, roots, earliest: first.hour };
  }
  const gap = c.maxGapDays * DAY_MS;
  for (let i = 1; i < ws.length; i++) {
    if (gapMs(ws[i - 1].hour, ws[i].hour, period) > gap) return fail(`Two of the hours shown are more than ${unitWord(c.maxGapDays, "days")} apart.`);
  }
  if (issued - hourEnd(last.hour, period) > gap) return fail(`The latest hour shown is more than ${unitWord(c.maxGapDays, "days")} before the proof was made.`);
  const months = new Set(ws.map((w) => monthOf(w.hour, period))).size;
  if (months < c.activeMonths) return fail(`The hours shown fall in ${unitWord(months, "months")}, fewer than the ${c.activeMonths} claimed.`);
  return {
    problem: null,
    detail: `${ws.length} sealed hours with presence signed by the vault's key, from ${day(hourStart(first.hour, period))} (on or before ${longTime(since)}) to within ${unitWord(c.maxGapDays, "days")} of the proof, never more than ${unitWord(c.maxGapDays, "days")} apart, in ${unitWord(months, "months")}. The first sealed hour is not shown.`,
    roots,
    earliest: first.hour,
  };
}

// ---------------------------------------------------------------- picking the hours

/** When each hour's seal was put on chain, in milliseconds, where the site knows it. */
export type AnchoredTimes = Map<number, number>;

function sealTime(h: number, period: number, anchored?: AnchoredTimes): number {
  return Math.max(hourEnd(h, period), anchored?.get(h) ?? 0);
}

/**
 * Picks the hours that show a claim, from every sealed presence hour of the
 * vault: for history the latest hour sealed (and anchored, where the site
 * anchors) on or before the day the history must reach; for continuity that
 * hour, then each time the latest hour within the gap of the one before, up to
 * the time of the proof, and then one hour in each month still missing.
 * Throws a plain sentence when the vault's history does not hold the claim.
 */
export function pickWitnesses(p: HistoryParams, hoursIn: CertificateHour[], issuedAt: string, periodSeconds: number, anchored?: AnchoredTimes): CertificateHour[] {
  const problem = historyParamsProblem(p);
  if (problem) throw new Error(problem);
  const hours = [...hoursIn].sort((a, b) => a.hour - b.hour).filter((h, i, all) => i === 0 || all[i - 1].hour !== h.hour);
  const since = Date.parse(sinceFor(p, issuedAt));
  const issued = Date.parse(issuedAt);
  const startAt = hours.reduce((best, h, i) => (sealTime(h.hour, periodSeconds, anchored) <= since ? i : best), -1);
  if (startAt < 0) {
    const what = p.kind === "history" ? unitWord(p.amount, p.unit) : unitWord(p.months, "months");
    if (hours.length === 0) throw new Error("There is no sealed presence yet. Each hour your vault is open is sealed once that hour is over.");
    if (hours.some((h) => hourEnd(h.hour, periodSeconds) <= since))
      throw new Error(`Your sealed history reaches back ${what}, but its seals from then were put on chain later than that day, so the chain does not show it was sealed in time. This proof cannot be made.`);
    throw new Error(`Your sealed history does not reach back ${what} yet, so this proof cannot be made.`);
  }
  if (p.kind === "history") return [hours[startAt]];

  const gap = p.maxGapDays * DAY_MS;
  const chain = [startAt];
  let cur = startAt;
  while (issued - hourEnd(hours[cur].hour, periodSeconds) > gap) {
    let next = -1;
    for (let j = cur + 1; j < hours.length && gapMs(hours[cur].hour, hours[j].hour, periodSeconds) <= gap && hourEnd(hours[j].hour, periodSeconds) <= issued; j++) next = j;
    if (next < 0) throw new Error(`Your sealed history has a gap of more than ${unitWord(p.maxGapDays, "days")} after ${day(hourStart(hours[cur].hour, periodSeconds))}, so this proof cannot be made.`);
    chain.push(next);
    cur = next;
  }
  const picked = new Set(chain);
  const months = new Set(chain.map((i) => monthOf(hours[i].hour, periodSeconds)));
  for (let i = startAt; i <= cur && months.size < p.activeMonths; i++) {
    const m = monthOf(hours[i].hour, periodSeconds);
    if (months.has(m)) continue;
    months.add(m);
    picked.add(i);
  }
  if (months.size < p.activeMonths) throw new Error(`Your sealed history since then falls in ${unitWord(months.size, "months")}, fewer than ${p.activeMonths}, so this proof cannot be made.`);
  if (picked.size > MAX_WITNESSES) throw new Error("This would show too many sealed hours in one proof: choose a longer gap.");
  return [...picked].sort((a, b) => a - b).map((i) => hours[i]);
}

/** The claim for the hours picked. */
export function historyClaimFor(p: HistoryParams, witnesses: CertificateHour[], issuedAt: string): HistoryClaim {
  const since = sinceFor(p, issuedAt);
  if (p.kind === "history") return { kind: "history", amount: p.amount, unit: p.unit, since, witness: witnesses[0] };
  return { kind: "continuity", months: p.months, activeMonths: p.activeMonths, maxGapDays: p.maxGapDays, since, witnesses };
}

// ---------------------------------------------------------------- the document

export const HISTORY_VERSION = 3;

export function historyStatementMessage(s: HistoryStatement): Uint8Array {
  return utf8(`sigil-disclosure-v3\n${canonicalJson(s)}`);
}

/** The statement's hash: the memory id of its "disclose" entry. */
export function historyStatementHash(s: HistoryStatement): string {
  return "0x" + toHex(sha256(historyStatementMessage(s)));
}

export function signHistoryStatement(key: SigningKey, s: HistoryStatement): string {
  if (s.signingKey !== key.publicKey) throw new Error("The statement names another signing key.");
  return toBase64Url(ed25519.sign(historyStatementMessage(s), key.seed));
}
