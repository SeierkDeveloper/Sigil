// A privacy score shared as a proof: version 4 of proofs of a fact (open
// standard 1.11, part 8).
//
// The vault computes an app's privacy score from the owner's own read log
// (score.ts). An owner who chooses to share it signs a statement of the score:
// the app, the 30 days it covers, the score, its level and the points each of
// its five parts took away. Nothing else goes in it: not the log, not which
// memories or folders were read, not when.
//
// By default the statement is signed by a key the vault makes for that app
// alone (HKDF of the vault key with the app's public id), so shared scores of
// one vault for two apps cannot be linked to each other or to the vault's own
// signing key. The owner may sign with the vault's own key instead, which links
// the score to their other proofs.
//
// The statement's hash is sealed as a "disclose" entry in the owner's read log
// within the hour it was made, as for every proof. The site that holds the log
// recomputes the score from the entries it sealed before it counts it, keeps
// one counted score per vault and app (a newer one replaces the older), and
// counts it once its hour is sealed and for 90 days after it was made. The
// owner can withdraw it at any time.
//
// This is not a zero-knowledge proof. Anyone can check the signature, that the
// parts add up to the score, and the seal; that the score matches the log rests
// on the site that sealed the log, which says whether it counts the score.

import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hkdf } from "./crypto";
import { fromBase64Url, toBase64Url, toHex, utf8 } from "./encoding";
import { canonicalJson, isSigningKey, type SigningKey } from "./life";
import { LEVEL_TEXT, privacyScore, SCORE_WINDOW_DAYS, type PrivacyScore, type ScoreInput, type ScorePart } from "./score";
import type { AppKind } from "./vault";

export const SCORE_PROOF_VERSION = 4;
/** A shared score counts on its site for this many days after it was made. */
export const SCORE_COUNTS_DAYS = 90;

export const SCORE_PART_KEYS = ["reads", "folders", "protected", "often", "writes"] as const;
export type ScorePartKey = (typeof SCORE_PART_KEYS)[number];
export const SCORE_PART_MAX: Record<ScorePartKey, number> = { reads: 30, folders: 20, protected: 25, often: 15, writes: 10 };
export const SCORE_PART_LABEL: Record<ScorePartKey, string> = { reads: "How much it read", folders: "Folders", protected: "Protected reads", often: "How often", writes: "Writes" };

export type SharedLevel = "light" | "regular" | "heavy";
/** Who signs: a key the vault made for this app alone, or the vault's own signing key. */
export type ScoreSigner = "app" | "vault";

/** The app a score is about, as every vault names it: the same id for the same app in every vault. */
export interface ScoreApp {
  id: string;
  name: string;
}

export interface ScoreClaim {
  kind: "score";
  app: ScoreApp;
  windowDays: number;
  /** The start of the window: windowDays of 24 hours before issuedAt. The window ends at issuedAt. */
  from: string;
  score: number;
  level: SharedLevel;
  parts: Record<ScorePartKey, number>;
}

export interface ScoreStatement {
  origin: string;
  periodSeconds: number;
  signingKey: string;
  signer: ScoreSigner;
  issuedAt: string;
  claim: ScoreClaim;
}

/** Where a site stands on a shared score, found by the statement's hash. */
export type ScoreShareState = "counted" | "replaced" | "withdrawn" | "expired";

export interface ScoreShareStatus {
  state: ScoreShareState;
  /** When it stopped counting: replaced, withdrawn or past its 90 days. */
  endedAt: string | null;
}

/** The site's word on a shared score, by its statement's hash. Null when the site does not hold it. */
export type ScoreStatusSource = (hash: string) => Promise<ScoreShareStatus | null>;

const DAY_MS = 86_400_000;

// ---------------------------------------------------------------- the app's public id

/** Apps every vault names the same way, by the kind the owner picked when connecting them. */
export const SCORE_CLIENTS: Record<string, string> = {
  "claude-desktop": "Claude Desktop",
  "claude-code": "Claude Code",
  cursor: "Cursor",
  chatgpt: "ChatGPT",
  "browser-extension": "Sigil browser extension",
};

const HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/;

/** A name as a short id: lower case letters, digits and single dashes. */
export function scoreSlug(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
}

const cleanName = (name: string) => name.replace(/\s+/g, " ").trim().slice(0, 80);

/**
 * The public id and name of an app, from what the owner's vault knows of it:
 * a known client by its kind; a web app that signed in with Sigil by the host
 * its name ends with; any other app by its name. The name is the owner's own
 * label, as for every app: no site can check which app it really is.
 */
export function scoreAppFor(app: { name: string; kind: AppKind }): ScoreApp {
  const kind = app.kind === "extension" ? "browser-extension" : app.kind;
  if (SCORE_CLIENTS[kind]) return { id: kind, name: SCORE_CLIENTS[kind] };
  const name = cleanName(app.name);
  if (app.kind === "web") {
    const m = /\(([^()\s]+)\)$/.exec(name);
    const host = m?.[1].toLowerCase();
    if (host && HOST.test(host)) return { id: `web:${host}`, name };
  }
  const slug = scoreSlug(name);
  if (!slug) throw new Error("Give this app a name first: its score is shared under it.");
  return { id: `app:${slug}`, name };
}

/** Checks an app's public id and name. Returns what is wrong, or null. */
export function scoreAppProblem(app: unknown): string | null {
  const a = app as ScoreApp;
  if (!a || typeof a !== "object" || typeof a.id !== "string" || typeof a.name !== "string") return "The app is missing.";
  if (a.name !== cleanName(a.name) || a.name.length < 1) return "The app's name is not well formed.";
  if (SCORE_CLIENTS[a.id]) return a.name === SCORE_CLIENTS[a.id] ? null : "A known app goes by its own name.";
  if (a.id.startsWith("web:")) {
    const host = a.id.slice(4);
    if (!HOST.test(host)) return "The web app's host is not well formed.";
    return a.name.toLowerCase().endsWith(`(${host})`) ? null : "A web app's name ends with its host.";
  }
  if (a.id.startsWith("app:")) return a.id.length > 4 && scoreSlug(a.name) === a.id.slice(4) ? null : "The app's id is not the one its name gives.";
  return "This kind of app id is not known.";
}

// ---------------------------------------------------------------- the score and the claim

export function levelOf(score: number): SharedLevel {
  return score >= 80 ? "light" : score >= 50 ? "regular" : "heavy";
}

/** The start of the window a shared score covers: windowDays of 24 hours before it was made. */
export function scoreFrom(issuedAt: string, windowDays = SCORE_WINDOW_DAYS): string {
  const t = Date.parse(issuedAt);
  if (!Number.isFinite(t)) throw new Error("The time is not a time.");
  return new Date(t - windowDays * DAY_MS).toISOString();
}

/**
 * The score as it is shared: every log entry of the app from the start of the
 * window up to the moment the statement is made, and none after it. The vault
 * and the site compute it the same way, each from its own copy of the log.
 */
export function shareableScore(input: Omit<ScoreInput, "now" | "windowDays" | "partial"> & { issuedAt: string }): PrivacyScore {
  const to = Date.parse(input.issuedAt);
  const from = Date.parse(scoreFrom(input.issuedAt));
  const entries = input.entries.filter((e) => {
    const t = Date.parse(e.at);
    return Number.isFinite(t) && t >= from && t <= to;
  });
  return privacyScore({ entries, memoryFolder: input.memoryFolder, folders: input.folders, readable: input.readable, now: to, windowDays: SCORE_WINDOW_DAYS });
}

function pointsOf(parts: ScorePart[]): Record<ScorePartKey, number> {
  const out = {} as Record<ScorePartKey, number>;
  for (const k of SCORE_PART_KEYS) out[k] = parts.find((p) => p.key === k)?.points ?? 0;
  return out;
}

/** The claim for a score made by shareableScore. Refuses an app that did nothing in the window. */
export function scoreClaimFor(app: ScoreApp, s: PrivacyScore, issuedAt: string): ScoreClaim {
  const problem = scoreAppProblem(app);
  if (problem) throw new Error(problem);
  if (s.level === "quiet") throw new Error(`This app did nothing in your vault in the last ${s.windowDays} days, so there is no score to share yet.`);
  if (s.windowDays !== SCORE_WINDOW_DAYS) throw new Error(`A shared score covers ${SCORE_WINDOW_DAYS} days.`);
  return { kind: "score", app: { id: app.id, name: app.name }, windowDays: s.windowDays, from: scoreFrom(issuedAt), score: s.score, level: s.level, parts: pointsOf(s.parts) };
}

const whole = (v: unknown, lo: number, hi: number) => typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;

/** Checks a score claim on its own: the app, the window, every part within its bounds, and that they add up to the score and its level. Returns what is wrong, or null. */
export function scoreClaimProblem(c: unknown, issuedAt: string): string | null {
  const x = c as ScoreClaim;
  if (!x || typeof x !== "object" || x.kind !== "score") return "This kind of score claim is not known.";
  const app = scoreAppProblem(x.app);
  if (app) return app;
  if (x.windowDays !== SCORE_WINDOW_DAYS) return `A shared score covers ${SCORE_WINDOW_DAYS} days.`;
  let from: string;
  try {
    from = scoreFrom(issuedAt);
  } catch {
    return "The time the score was made is not well formed.";
  }
  if (x.from !== from) return `The window does not end when the score was made: it must start ${SCORE_WINDOW_DAYS} days before.`;
  if (!x.parts || typeof x.parts !== "object" || Object.keys(x.parts).sort().join() !== [...SCORE_PART_KEYS].sort().join()) return "The score's parts are not the five it is made of.";
  for (const k of SCORE_PART_KEYS) if (!whole(x.parts[k], 0, SCORE_PART_MAX[k])) return `${SCORE_PART_LABEL[k]} takes away a whole number of points from 0 to ${SCORE_PART_MAX[k]}.`;
  const sum = SCORE_PART_KEYS.reduce((s, k) => s + x.parts[k], 0);
  if (x.score !== 100 - sum) return "The parts do not add up to the score.";
  if (x.level !== levelOf(x.score)) return "The level is not the one the score gives.";
  return null;
}

// ---------------------------------------------------------------- words

/** The claim in one plain sentence. */
export function describeScoreClaim(c: ScoreClaim): string {
  return `One owner's privacy score for ${c.app.name}: ${c.score} of 100, ${LEVEL_TEXT[c.level].toLowerCase()}`;
}

/** What the checker sees, and what stays hidden, in short lines. */
export function scoreParts(s: Pick<ScoreStatement, "signer">): { shown: string[]; hidden: string[] } {
  const shown = ["The app, by the name the owner's vault knows it by", "The score and how many points each of its five parts took away", "The 30 days it covers"];
  const hidden = ["The read log: which memories were read, and when", "Which folders were read, and their names"];
  if (s.signer === "vault") shown.push("The vault's own signing key, which links it to the owner's other proofs");
  else hidden.push("Who the owner is: it is signed by a key their vault made for this app alone");
  hidden.push("Everything in the vault");
  return { shown, hidden };
}

export function scoreAttestedBy(): string {
  return "The owner's vault, which computed the score from its own read log and signed it, and the site that sealed that log, which counts the score only after checking it against the entries it sealed. This is not a zero-knowledge proof: the score and its parts are shown, the log is not.";
}

// ---------------------------------------------------------------- keys and the document

/** The key a vault signs one app's shared scores with: the same for every score of that app, unlinked to every other key of the vault. */
export async function scoreSigningKey(vaultKey: Uint8Array, app: Pick<ScoreApp, "id">): Promise<SigningKey> {
  const seed = await hkdf(vaultKey, `sigil:sign:score:v1:${app.id}`);
  return { seed, publicKey: toBase64Url(ed25519.getPublicKey(seed)) };
}

export function scoreStatementMessage(s: ScoreStatement): Uint8Array {
  return utf8(`sigil-disclosure-v4\n${canonicalJson(s)}`);
}

/** The statement's hash: the memory id of its "disclose" entry, and how a site finds it. */
export function scoreStatementHash(s: ScoreStatement): string {
  return "0x" + toHex(sha256(scoreStatementMessage(s)));
}

export function signScoreStatement(key: SigningKey, s: ScoreStatement): string {
  if (s.signingKey !== key.publicKey) throw new Error("The statement names another signing key.");
  return toBase64Url(ed25519.sign(scoreStatementMessage(s), key.seed));
}

/** Whether a statement is signed by the key it names. */
export function scoreSignatureHolds(s: ScoreStatement, signature: string): boolean {
  try {
    return isSigningKey(s.signingKey) && ed25519.verify(fromBase64Url(signature), scoreStatementMessage(s), fromBase64Url(s.signingKey));
  } catch {
    return false;
  }
}
