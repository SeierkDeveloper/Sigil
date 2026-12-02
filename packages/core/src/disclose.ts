// Proving a fact without showing it, version 1: selective disclosure.
//
// The owner picks one claim. The vault signs a statement of it with the
// vault's Ed25519 signing key, the server writes the statement's hash into the
// read log as a "disclose" entry, and once that hour is sealed the proof is
// complete: anyone can check the signature, the evidence and that the
// statement was sealed then, against the roots the site publishes (and the
// chain, when the seals are anchored). Four kinds of claim:
//
//   field     one field of one memory, revealed with its salt and a Merkle path
//             to the commitment of all the memory's fields; the rest stay hidden
//   before    a date field (a birth date) is before a given date. The date stays
//             hidden. This is the owner's own statement: it is committed, so it
//             can be opened later, but nothing here computes the comparison for
//             the checker. Version 2 (zk.ts) proves it instead: the vault makes
//             version 2 proofs for dates, numbers, lists and team spaces, and
//             this file checks both versions.
//   history   the vault has at least N months of sealed history: the first and a
//             latest sealed presence statement, each signed by the same key and
//             each with its proof. Checked in full by anyone.
//   member    the vault joined a team space at a time: the sealed log entry of the
//             join, with its proof. The space's name is the owner's own label.
//
// Version 3 (history.ts, since 1.10) proves sealed history without the first
// sealed hour: how far back it goes, and that it was kept through a span of
// months without a long gap. It shows the few hours it rests on; this file
// signs, checks and answers requests with it like the other versions.
//
// Version 4 (scoreproof.ts, since 1.11) shares an app's privacy score: the
// score and its parts, signed by a key the vault made for that app alone, with
// the read log behind it hidden. It is checked here like the others, and with
// the site's word on whether it counts the score.
//
// Leaves of a memory's fields:  leaf = SHA-256(0x00 || "sigil-field-v1" \n name \n value \n salt)
// Statement hash, the "disclose" entry's memory id:
//   hex32(SHA-256("sigil-disclosure-v1" \n canonical JSON of the statement))

import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { randomBytes } from "./crypto";
import { fromBase64Url, toBase64Url, toHex, utf8 } from "./encoding";
import { canonicalJson, isSigningKey, presenceLeaf, signingFingerprint, verifyPresence, type CertificateCheck, type CertificateHour, type RootSource, type SigningKey } from "./life";
import { fromHex32, hex32, leafHash, merkleProof, merkleRoot, readEntryLeaf, verifyProof, type ReadKind } from "./merkle";
import {
  addDays,
  ageBound,
  circuitFor,
  COMMIT_KIND,
  describeZkClaim,
  encodeSpace,
  fieldNumber,
  parseDay,
  randomField,
  zkFieldValue,
  zkWitnessInputs,
  proofBytes,
  zkAttestedBy,
  zkClaimParts,
  zkClaimProblem,
  zkPublicInputs,
  zkStatementHash,
  zkStatementMessage,
  ZK_PROOF_SYSTEM,
  type ZkCircuitId,
  type ZkClaim,
  type ZkProof,
  type ZkSecret,
  type ZkStatement,
} from "./zk";
import {
  checkHistoryEvidence,
  historyParams,
  describeHistoryClaim,
  historyAttestedBy,
  historyClaimFor,
  historyClaimParts,
  historyParamsProblem,
  historyStatementHash,
  historyStatementMessage,
  HISTORY_SEAL_WINDOW_MS,
  pickWitnesses,
  signHistoryStatement,
  type AnchoredTimes,
  type HistoryParams,
  type HistoryStatement,
  type SealTimeSource,
} from "./history";
import {
  describeScoreClaim,
  scoreAttestedBy,
  scoreClaimProblem,
  scoreParts,
  scoreSignatureHolds,
  scoreStatementHash,
  signScoreStatement,
  type ScoreClaim,
  type ScoreSigner,
  type ScoreStatement,
  type ScoreStatusSource,
} from "./scoreproof";
import {
  bindingProblem,
  claimAnswersQuestion,
  cleanProofQuestion,
  describeProofQuestion,
  proofRequestExpired,
  proofRequestProblem,
  requestBinding,
  PROOF_CLOCK_SKEW_MS,
  type ProofQuestion,
  type ProofRequest,
  type ProofRequestBinding,
} from "./proofrequest";

export const DISCLOSURE_FORMAT = "sigil-disclosure";
export const DISCLOSE_APP = "vault";

// ---------------------------------------------------------------- fields of a memory

export interface Field {
  name: string;
  value: string;
}

export interface FieldOpening extends Field {
  salt: string;
}

const FIELD_LINE = /^\s*([A-Za-z][A-Za-z0-9 ()/'-]{0,39}?)\s*:\s*(.{1,500})$/;

/** The fields a memory offers for a claim: its title, every "Name: value" line of its body, and the day it was written. */
export function memoryFields(memory: { title: string; body: string; createdAt: string }): Field[] {
  const out: Field[] = [{ name: "Title", value: memory.title }];
  const seen = new Set(["title"]);
  for (const line of memory.body.split("\n")) {
    const m = FIELD_LINE.exec(line);
    if (!m) continue;
    const name = m[1].trim();
    if (seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push({ name, value: m[2].trim() });
    if (out.length >= 64) break;
  }
  if (!seen.has("written")) out.push({ name: "Written", value: memory.createdAt.slice(0, 10) });
  return out;
}

export function fieldLeaf(f: FieldOpening): Uint8Array {
  return leafHash(["sigil-field-v1", f.name, f.value, f.salt].join("\n"));
}

export interface FieldCommitment {
  root: string;
  openings: FieldOpening[];
}

/** Commits to every field with its own fresh salt. The root says nothing about the fields without their salts. */
export function commitFields(fields: Field[], salts?: string[]): FieldCommitment {
  if (fields.length === 0) throw new Error("There is nothing to commit to.");
  const openings = fields.map((f, i) => ({ name: f.name, value: f.value, salt: salts?.[i] ?? toHex(randomBytes(32)) }));
  return { root: hex32(merkleRoot(openings.map(fieldLeaf))), openings };
}

/** A date written in a field, read as a day. Null when it is not a date. */
export function fieldDate(value: string): string | null {
  const v = value.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
  if (iso) {
    const t = Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
    return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null;
  }
  // Other shapes ("2 April 1990") are read as a day where the device is.
  const d = new Date(v);
  if (!Number.isFinite(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** The day N years before a given day: born before it means at least N years old on that day. */
export function yearsBefore(day: string, years: number): string {
  const d = new Date(`${day.slice(0, 10)}T00:00:00.000Z`);
  d.setUTCFullYear(d.getUTCFullYear() - years);
  return d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------- claims

export interface SealedEntry {
  id: string;
  appId: string;
  kind: ReadKind;
  memoryId: string | null;
  count: number;
  at: string;
  salt: string;
  hour: number;
  index: number;
  proof: string[];
  root: string;
}

export type Claim =
  | { kind: "field"; opening: FieldOpening & { index: number; proof: string[] }; commitment: string }
  | { kind: "before"; field: string; date: string; years: number | null; commitment: string }
  | { kind: "history"; months: number; first: CertificateHour; latest: CertificateHour }
  | { kind: "member"; space: string; label: string; entry: SealedEntry };

export interface DisclosureStatement {
  origin: string;
  periodSeconds: number;
  signingKey: string;
  issuedAt: string;
  claim: Claim;
}

export interface Disclosure {
  format: typeof DISCLOSURE_FORMAT;
  version: 1;
  statement: DisclosureStatement;
  /** Ed25519 by the signing key over the statement, base64url. */
  signature: string;
  /** The "disclose" entry with the statement's hash, once its hour is sealed. */
  anchor: SealedEntry | null;
}

/** Version 2: a zero-knowledge proof of a claim about a hidden value (zk.ts). */
export interface ZkDisclosure {
  format: typeof DISCLOSURE_FORMAT;
  version: 2;
  statement: ZkStatement;
  /** Ed25519 by the signing key over "sigil-disclosure-v2", a newline and the statement, base64url. */
  signature: string;
  proof: ZkProof;
  /** The "disclose" entry with the statement's hash, once its hour is sealed. */
  anchor: SealedEntry | null;
}

/** Version 3: sealed history shown by a few sealed hours, never the first (history.ts). Not a zero-knowledge proof. */
export interface HistoryDisclosure {
  format: typeof DISCLOSURE_FORMAT;
  version: 3;
  statement: HistoryStatement;
  /** Ed25519 by the signing key over "sigil-disclosure-v3", a newline and the statement, base64url. */
  signature: string;
  /** The "disclose" entry with the statement's hash, once its hour is sealed. */
  anchor: SealedEntry | null;
}

/** Version 4: an app's privacy score, shared with the read log behind it hidden (scoreproof.ts). Not a zero-knowledge proof. */
export interface ScoreDisclosure {
  format: typeof DISCLOSURE_FORMAT;
  version: 4;
  statement: ScoreStatement;
  /** Ed25519 by the signing key over "sigil-disclosure-v4", a newline and the statement, base64url. */
  signature: string;
  /** The "disclose" entry with the statement's hash, once its hour is sealed. */
  anchor: SealedEntry | null;
}

export type AnyDisclosure = Disclosure | ZkDisclosure | HistoryDisclosure | ScoreDisclosure;

/** A proof that can answer an app's request: version 2, or version 3 for a question about sealed history. */
export type AnswerDisclosure = ZkDisclosure | HistoryDisclosure;

export function isZkDisclosure(d: AnyDisclosure): d is ZkDisclosure {
  return d.version === 2;
}

export function isHistoryDisclosure(d: AnyDisclosure): d is HistoryDisclosure {
  return d.version === 3;
}

export function isScoreDisclosure(d: AnyDisclosure): d is ScoreDisclosure {
  return d.version === 4;
}

export function statementMessage(s: DisclosureStatement): Uint8Array {
  return utf8(`${DISCLOSURE_FORMAT}-v1\n${canonicalJson(s)}`);
}

/** The statement's hash, written as the memory id of the "disclose" entry. */
export function statementHash(s: DisclosureStatement): string {
  return hex32(sha256(statementMessage(s)));
}

const DAY = 86_400_000;

function formatDay(day: string): string {
  const d = new Date(`${day.slice(0, 10)}T00:00:00.000Z`);
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

/** The claim in one plain sentence. */
export function describeClaim(c: Claim): string {
  if (c.kind === "field") return `${c.opening.name}: ${c.opening.value}`;
  if (c.kind === "before") return c.years ? `${c.field} is before ${formatDay(c.date)}: at least ${c.years} years` : `${c.field} is before ${formatDay(c.date)}`;
  if (c.kind === "history") return `At least ${c.months} ${c.months === 1 ? "month" : "months"} of sealed history`;
  return `Member of the team space ${c.label || c.space} since ${formatDay(c.entry.at)}`;
}

/** Who stands behind the claim, in words, for the checker to read. */
export function claimAttestedBy(c: Claim): string {
  if (c.kind === "history") return "The site's seals: the signed presence and its proofs are checked here.";
  if (c.kind === "member") return "The site's seals for the time of joining; the space's name is the owner's own label.";
  if (c.kind === "field") return "The owner's vault: the value is what the owner's memory says, committed and signed, not checked by anyone else.";
  return "The owner's vault alone: the date stays hidden and the comparison is the owner's own statement, not computed here.";
}

/** What a checker sees of a version 1 claim, and what stays hidden. */
export function claimParts(c: Claim): { shown: string[]; hidden: string[] } {
  if (c.kind === "field") return { shown: [`${c.opening.name}: ${c.opening.value}`], hidden: ["Every other line of the memory"] };
  if (c.kind === "before") return { shown: [`The name of the field (${c.field}) and the day`], hidden: ["The date itself: that it is before the day is the owner's own statement, not computed"] };
  if (c.kind === "history") return { shown: ["The first and a latest sealed hour, with their presence statements"], hidden: ["Everything in the vault"] };
  return { shown: ["The space's id, the owner's name for it and the sealed record of joining it, with its time"], hidden: ["Everything in the space"] };
}

/** Any proof's claim in one plain sentence. */
export function describeDisclosure(d: AnyDisclosure): string {
  if (isScoreDisclosure(d)) return describeScoreClaim(d.statement.claim);
  if (isHistoryDisclosure(d)) return describeHistoryClaim(d.statement.claim);
  return isZkDisclosure(d) ? describeZkClaim(d.statement.claim) : describeClaim(d.statement.claim);
}

export function disclosureParts(d: AnyDisclosure): { shown: string[]; hidden: string[] } {
  if (isScoreDisclosure(d)) return scoreParts(d.statement);
  if (isHistoryDisclosure(d)) return historyClaimParts(d.statement.claim);
  return isZkDisclosure(d) ? zkClaimParts(d.statement.claim) : claimParts(d.statement.claim);
}

export function historyMonths(first: number, latest: number, periodSeconds: number): number {
  return Math.floor(((latest + 1 - first) * periodSeconds * 1000) / DAY / 30);
}

// ---------------------------------------------------------------- making one

export function signDisclosure(key: SigningKey, statement: DisclosureStatement): Disclosure {
  if (statement.signingKey !== key.publicKey) throw new Error("The statement names another signing key.");
  return { format: DISCLOSURE_FORMAT, version: 1, statement, signature: toBase64Url(ed25519.sign(statementMessage(statement), key.seed)), anchor: null };
}

/** Signs a version 2 statement, with the proof made for it. */
export function signZkDisclosure(key: SigningKey, statement: ZkStatement, proof: ZkProof): ZkDisclosure {
  if (statement.signingKey !== key.publicKey) throw new Error("The statement names another signing key.");
  return { format: DISCLOSURE_FORMAT, version: 2, statement, signature: toBase64Url(ed25519.sign(zkStatementMessage(statement), key.seed)), proof, anchor: null };
}

/** The hash a proof's "disclose" entry carries, for either version. */
export function disclosureHash(d: AnyDisclosure): string {
  if (isScoreDisclosure(d)) return scoreStatementHash(d.statement);
  if (isHistoryDisclosure(d)) return historyStatementHash(d.statement);
  return isZkDisclosure(d) ? zkStatementHash(d.statement) : statementHash(d.statement);
}

/** The field claim for one field of a commitment. */
export function fieldClaim(commitment: FieldCommitment, index: number): Claim {
  const o = commitment.openings[index];
  if (!o) throw new Error("That field is not in the commitment.");
  return { kind: "field", commitment: commitment.root, opening: { ...o, index, proof: merkleProof(commitment.openings.map(fieldLeaf), index).map(hex32) } };
}

/** A claim that a date field is before a day. Refuses to sign a claim the field does not support. */
export function beforeClaim(commitment: FieldCommitment, index: number, date: string, years: number | null = null): Claim {
  const o = commitment.openings[index];
  if (!o) throw new Error("That field is not in the commitment.");
  const day = fieldDate(o.value);
  if (!day) throw new Error(`"${o.value}" is not a date.`);
  const before = fieldDate(date);
  if (!before) throw new Error("Choose a date to compare with.");
  if (!(day < before)) throw new Error(`The field says ${day}, which is not before ${before}. That claim would not be true.`);
  return { kind: "before", field: o.name, date: before, years, commitment: commitment.root };
}

/** A history claim from the first sealed presence hour and a later one. */
export function historyClaim(first: CertificateHour, latest: CertificateHour, periodSeconds: number): Claim {
  const months = historyMonths(first.hour, latest.hour, periodSeconds);
  if (months < 1) throw new Error("There is less than a month of sealed history yet.");
  return { kind: "history", months, first, latest };
}

// ---------------------------------------------------------------- checking one

export function parseDisclosure(text: string): AnyDisclosure {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new Error("This is not a proof: it is not valid JSON.");
  }
  const d = v as AnyDisclosure;
  if (!d || d.format !== DISCLOSURE_FORMAT || (d.version !== 1 && d.version !== 2 && d.version !== 3 && d.version !== 4) || !d.statement || typeof d.signature !== "string" || !d.statement.claim) throw new Error("This is not a Sigil proof of a fact.");
  if (d.version === 2 && (!d.proof || d.proof.system !== ZK_PROOF_SYSTEM || typeof d.proof.bytes !== "string" || typeof d.proof.circuit !== "string")) throw new Error("This proof of a fact has no zero-knowledge proof in a form this checker knows.");
  return d;
}

export function entryLeaf(e: SealedEntry): string {
  return hex32(readEntryLeaf({ id: e.id, appId: e.appId, kind: e.kind, memoryId: e.memoryId, count: e.count, at: e.at, salt: e.salt }));
}

function proofOk(leaf: string, proof: string[], root: string): boolean {
  try {
    return verifyProof(fromHex32(root), fromHex32(leaf), proof.map(fromHex32));
  } catch {
    return false;
  }
}

function hourOk(at: string, hour: number, period: number): boolean {
  const t = Date.parse(at);
  return Number.isFinite(t) && Math.floor(t / 1000 / period) === hour;
}

export interface DisclosureResult {
  ok: boolean;
  /** The claim in a sentence, when the signature holds. */
  claim: string | null;
  attestedBy: string;
  checks: CertificateCheck[];
  /** Whether the claim was proved with the value hidden (version 2). */
  zeroKnowledge: boolean;
  /** What the proof shows the checker, and what it keeps hidden, in short lines. */
  shown: string[];
  hidden: string[];
  /** Since 1.9: the app's request the proof answers, when it answers one. */
  request: ProofRequestInfo | null;
}

/** The request a proof answers, as a checker shows it. */
export interface ProofRequestInfo {
  id: string;
  app: string;
  appName: string;
  /** The question in plain words. */
  question: string;
  purpose: string;
  askedAt: string;
  expiresAt: string;
}

/** Checks a zero-knowledge proof against a circuit's own verification key. */
export interface ZkChecker {
  verify(circuit: ZkCircuitId, proof: Uint8Array, publicInputs: string[]): Promise<boolean>;
}

/** What a site records of a team space's tag for one epoch of its key. */
export interface SpaceTagRecord {
  tag: string;
  /** Whether this epoch's key is still the space's key. */
  current: boolean;
  /** When the next key replaced it, if the site knows. */
  endedAt: string | null;
}

export interface DisclosureVerifyOptions {
  published?: RootSource;
  onChain?: RootSource;
  /** Since 1.10: when each hour was sealed on chain, for a history proof's earliest hour. */
  onChainTimes?: SealTimeSource;
  /** The checker of version 2 proofs. "skip" leaves the proof itself unchecked (a site storing a proof its owner shares). */
  zk?: ZkChecker | "skip";
  /** The site's record of a team space's tag, for a membership proof. */
  spaceTag?: (space: string, epoch: number) => Promise<SpaceTagRecord | null>;
  /** Since 1.11: the site's word on a shared privacy score, by its statement's hash. */
  scoreStatus?: ScoreStatusSource;
  /** For the app that asked: the request the proof must answer. A proof for any other request, app or question fails. */
  expect?: Pick<ProofRequest, "id" | "app" | "nonce" | "question">;
}

function formatTime(iso: string): string {
  return new Date(iso).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

/** The request a statement names: well formed, answered by the claim, made before it expired. */
function requestCheck(s: ZkStatement | HistoryStatement, anchor: SealedEntry | null, kept = "The value was never shared."): { ok: boolean; detail: string } {
  const b = s.request!;
  const problem = bindingProblem(b);
  if (problem) return { ok: false, detail: `The request this proof answers is not well formed: ${problem}` };
  const answers = claimAnswersQuestion(b.question, s.claim, s.issuedAt);
  if (answers) return { ok: false, detail: `The proof does not answer the question that was asked. ${answers}` };
  const end = Date.parse(b.expiresAt);
  if (Date.parse(s.issuedAt) > end) return { ok: false, detail: `The proof was made after the request expired at ${formatTime(b.expiresAt)}.` };
  if (Date.parse(s.issuedAt) < Date.parse(b.askedAt) - PROOF_CLOCK_SKEW_MS) return { ok: false, detail: "The proof was made before the request was asked." };
  if (anchor && Date.parse(anchor.at) > end + PROOF_CLOCK_SKEW_MS) return { ok: false, detail: `The proof was sealed after the request expired at ${formatTime(b.expiresAt)}.` };
  return {
    ok: true,
    detail: `It answers the question ${b.appName} asked on ${formatTime(b.askedAt)}, and was made before the request expired at ${formatTime(b.expiresAt)}. ${kept}`,
  };
}

/** Whether the proof answers exactly the request the checker expects: the same id, app, nonce and question. */
function expectCheck(s: ZkStatement | HistoryStatement, want: NonNullable<DisclosureVerifyOptions["expect"]>): { ok: boolean; detail: string } {
  const b = s.request;
  if (!b) return { ok: false, detail: "This proof answers no request: it was not made for this one." };
  if (b.app !== want.app) return { ok: false, detail: "This proof was made for another app." };
  if (b.id !== want.id || b.nonce !== want.nonce) return { ok: false, detail: "This proof answers another request, not this one." };
  let asked: ProofQuestion;
  try {
    asked = cleanProofQuestion(want.question);
  } catch {
    return { ok: false, detail: "The question expected is not well formed." };
  }
  if (JSON.stringify(asked) !== JSON.stringify(b.question)) return { ok: false, detail: "This proof answers another question than the one asked." };
  return { ok: true, detail: "It is the answer to this request: the same app, request, nonce and question." };
}

function requestInfo(b: ProofRequestBinding): ProofRequestInfo {
  return { id: b.id, app: b.app, appName: b.appName, question: describeProofQuestion(b.question), purpose: b.purpose, askedAt: b.askedAt, expiresAt: b.expiresAt };
}

function anchorCheck(a: SealedEntry | null, hash: string, issuedAt: string, period: number): { ok: boolean; detail: string } {
  if (!a) return { ok: false, detail: "The statement is not sealed yet. Its proof is complete once the hour it was made in is over." };
  const ok =
    a.kind === "disclose" &&
    a.appId === DISCLOSE_APP &&
    a.memoryId === hash &&
    a.count === 1 &&
    hourOk(a.at, a.hour, period) &&
    Date.parse(a.at) >= Date.parse(issuedAt) - 60_000 &&
    proofOk(entryLeaf(a), a.proof ?? [], a.root);
  return {
    ok,
    detail: ok ? `The statement was sealed in the hour that began ${new Date(a.hour * period * 1000).toISOString().replace("T", " ").slice(0, 16)} UTC.` : "The sealed entry does not carry this statement's hash, or its proof does not hold.",
  };
}

async function compareRoots(checks: CertificateCheck[], roots: { hour: number; root: string }[], opts: DisclosureVerifyOptions): Promise<void> {
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  const compare = async (name: string, source: RootSource | undefined, what: string) => {
    if (!source || roots.length === 0) return;
    let found: Map<number, string>;
    try {
      found = await source(roots.map((r) => r.hour));
    } catch (err) {
      add(name, false, `The ${what} could not be read: ${(err as Error).message}`);
      return;
    }
    const missing = roots.filter((r) => !found.has(r.hour)).length;
    const differ = roots.filter((r) => found.has(r.hour) && found.get(r.hour)!.toLowerCase() !== r.root.toLowerCase()).length;
    add(name, missing === 0 && differ === 0, differ ? `${differ} roots differ from the ${what}.` : missing ? `${missing} of ${roots.length} hours are not in the ${what}.` : roots.length === 1 ? `The root matches the ${what}.` : `All ${roots.length} roots match the ${what}.`);
  };
  await compare("published", opts.published, "seals this site publishes");
  await compare("chain", opts.onChain, "seals on chain");
  // Roots taken from the proof itself prove nothing on their own: a proof may make up its own root.
  if (roots.length && !opts.published && !opts.onChain) add("roots", false, "The roots were not compared with any published or on-chain seals, so the proofs only show the document agrees with itself.");
}

/** Checks a version 2 proof: the signature, the zero-knowledge proof against the claim's public values, the space's tag for a membership, the seal. */
async function verifyZkDisclosure(d: ZkDisclosure, opts: DisclosureVerifyOptions): Promise<DisclosureResult> {
  const checks: CertificateCheck[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  const s = d.statement;
  const c = s.claim;
  const period = Number(s.periodSeconds);
  let sigOk = false;
  try {
    sigOk = isSigningKey(s.signingKey) && ed25519.verify(fromBase64Url(d.signature), zkStatementMessage(s), fromBase64Url(s.signingKey));
  } catch {
    sigOk = false;
  }
  add("signature", sigOk, sigOk ? `Signed by the vault key ${signingFingerprint(s.signingKey)}.` : "The statement is not signed by the key it names, or it was changed after signing.");

  const problem = zkClaimProblem(c);
  let inputs: string[] | null = null;
  if (!problem) {
    try {
      inputs = zkPublicInputs(s);
    } catch {
      inputs = null;
    }
  }
  const circuit = !problem ? circuitFor(c) : null;
  if (!inputs || !circuit || d.proof.circuit !== circuit) {
    add("claim", false, problem ?? "The proof is for another circuit than its claim.");
  } else if (opts.zk !== "skip") {
    let ok = false;
    if (opts.zk) {
      try {
        ok = await opts.zk.verify(circuit, proofBytes(d.proof), inputs);
      } catch {
        ok = false;
      }
    }
    add(
      "proof",
      ok,
      !opts.zk
        ? "The zero-knowledge proof was not checked: this checker has no prover library loaded."
        : ok
          ? `The zero-knowledge proof holds for this claim, computed against the circuit ${circuit}. The hidden value never left the owner's device.`
          : "The zero-knowledge proof does not hold for this claim: the value does not meet it, or the proof, the claim or the commitment was changed.",
    );
  }

  if (c.kind === "spaceMember" && !problem) {
    let rec: SpaceTagRecord | null = null;
    let readFailed = false;
    if (opts.spaceTag) {
      try {
        rec = await opts.spaceTag(c.space, c.epoch);
      } catch {
        readFailed = true;
      }
    }
    const at = d.anchor ? Date.parse(d.anchor.at) : NaN;
    const inTime = !!rec && (rec.current || (rec.endedAt !== null && Number.isFinite(at) && at < Date.parse(rec.endedAt)));
    const ok = !!rec && rec.tag.toLowerCase() === c.tag.toLowerCase() && inTime;
    add(
      "space",
      ok,
      !opts.spaceTag
        ? "The space's tag was not compared with the record of the site the proof was made on."
        : readFailed
          ? "The site's record of this space could not be read."
          : !rec
            ? "This site has no record of that space's key."
            : rec.tag.toLowerCase() !== c.tag.toLowerCase()
              ? "The tag in the proof is not the one this site records for the space."
              : !inTime
                ? "The space had a new key before this proof was sealed: whoever made it was not shown to hold the key it had then."
                : rec.current
                  ? "The tag is the one this site records for the space's current key."
                  : "The tag is the one this site recorded for the space's key when the proof was made. The space has had a new key since.",
    );
  }

  let request: ProofRequestInfo | null = null;
  if (s.request !== undefined) {
    const r = requestCheck(s, d.anchor);
    add("request", r.ok, r.detail);
    if (!bindingProblem(s.request)) request = requestInfo(s.request);
  }
  if (opts.expect) {
    const e = expectCheck(s, opts.expect);
    add("for", e.ok, e.detail);
  }

  const anchor = anchorCheck(d.anchor, zkStatementHash(s), s.issuedAt, period);
  add("anchor", anchor.ok, anchor.detail);
  await compareRoots(checks, anchor.ok && d.anchor ? [{ hour: d.anchor.hour, root: d.anchor.root }] : [], opts);

  const parts = problem ? { shown: [], hidden: [] } : zkClaimParts(c);
  return { ok: checks.every((x) => x.ok), claim: sigOk && !problem ? describeZkClaim(c) : null, attestedBy: problem ? "" : zkAttestedBy(c), checks, zeroKnowledge: true, ...parts, request };
}

/**
 * Checks a version 3 proof: the signature, every hour it shows (the presence
 * signed by the same key and its proof), that together they hold the claim, the
 * chain's time of the earliest hour when the chain is asked, the request it
 * answers, the seal of the statement (within the hour it was signed) and every
 * root against the site's and the chain's.
 */
async function verifyHistoryDisclosure(d: HistoryDisclosure, opts: DisclosureVerifyOptions): Promise<DisclosureResult> {
  const checks: CertificateCheck[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  const s = d.statement;
  const period = Number(s.periodSeconds);
  let sigOk = false;
  try {
    sigOk = isSigningKey(s.signingKey) && ed25519.verify(fromBase64Url(d.signature), historyStatementMessage(s), fromBase64Url(s.signingKey));
  } catch {
    sigOk = false;
  }
  add("signature", sigOk, sigOk ? `Signed by the vault key ${signingFingerprint(s.signingKey)}.` : "The statement is not signed by the key it names, or it was changed after signing.");

  const evidence = checkHistoryEvidence(s);
  add("claim", !evidence.problem, evidence.detail);

  if (!evidence.problem && evidence.earliest !== null && opts.onChainTimes) {
    const hour = evidence.earliest;
    let at: number | undefined;
    let failed: string | null = null;
    try {
      at = (await opts.onChainTimes([hour])).get(hour);
    } catch (err) {
      failed = (err as Error).message;
    }
    const since = Date.parse(s.claim.since);
    add(
      "chain-time",
      at !== undefined && at <= since,
      failed !== null
        ? `The chain could not be read: ${failed}`
        : at === undefined
          ? "The earliest hour shown is not on chain, so when it was sealed rests on this site's word."
          : at <= since
            ? `The earliest hour shown was put on chain on ${formatTime(new Date(at).toISOString())}, on or before ${formatTime(s.claim.since)}.`
            : `The earliest hour shown was put on chain on ${formatTime(new Date(at).toISOString())}, after ${formatTime(s.claim.since)}: the chain does not show it was sealed that early.`,
    );
  }

  let request: ProofRequestInfo | null = null;
  if (s.request !== undefined) {
    const r = requestCheck(s, d.anchor, "Only the sealed hours listed were shown, and nothing in the vault.");
    add("request", r.ok, r.detail);
    if (!bindingProblem(s.request)) request = requestInfo(s.request);
  }
  if (opts.expect) {
    const e = expectCheck(s, opts.expect);
    add("for", e.ok, e.detail);
  }

  const anchor = anchorCheck(d.anchor, historyStatementHash(s), s.issuedAt, period);
  // The history is counted back from when the proof was made, so it must be sealed when it says it was made.
  const late = anchor.ok && d.anchor && Date.parse(d.anchor.at) > Date.parse(s.issuedAt) + HISTORY_SEAL_WINDOW_MS;
  add("anchor", anchor.ok && !late, late ? "The statement was sealed more than an hour after the time it gives, so it may be dated earlier than it was made." : anchor.detail);
  const roots = [...evidence.roots, ...(anchor.ok && d.anchor ? [{ hour: d.anchor.hour, root: d.anchor.root }] : [])];
  await compareRoots(checks, roots, opts);

  const known = !!s.claim && (s.claim.kind === "history" || s.claim.kind === "continuity") && !historyParamsProblem(historyParams(s.claim));
  const parts = known ? historyClaimParts(s.claim) : { shown: [], hidden: [] };
  return { ok: checks.every((x) => x.ok), claim: sigOk && known ? describeHistoryClaim(s.claim) : null, attestedBy: known ? historyAttestedBy() : "", checks, zeroKnowledge: false, ...parts, request };
}

/**
 * Checks a version 4 proof: the signature, that the claim is well formed and
 * its parts add up to the score, the site's word on whether it counts the
 * score (it checked it against the sealed log, and the owner has not withdrawn
 * it), the seal of the statement within the hour it was made, and its root.
 */
async function verifyScoreDisclosure(d: ScoreDisclosure, opts: DisclosureVerifyOptions): Promise<DisclosureResult> {
  const checks: CertificateCheck[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  const s = d.statement;
  const period = Number(s.periodSeconds);
  const sigOk = scoreSignatureHolds(s, d.signature);
  const signer = s.signer === "vault" ? "the vault key" : "a key the vault made for this app alone";
  add("signature", sigOk, sigOk ? `Signed by ${signer} ${signingFingerprint(s.signingKey)}.` : "The statement is not signed by the key it names, or it was changed after signing.");

  const problem = s.signer === "app" || s.signer === "vault" ? scoreClaimProblem(s.claim, s.issuedAt) : "The statement does not say which key signs it.";
  add("claim", !problem, problem ?? `The five parts add up to the score, over the ${s.claim.windowDays} days before ${formatTime(s.issuedAt)}. The log behind it is not shown.`);

  const hash = scoreStatementHash(s);
  if (opts.scoreStatus) {
    let st: Awaited<ReturnType<ScoreStatusSource>> = null;
    let failed: string | null = null;
    try {
      st = await opts.scoreStatus(hash);
    } catch (err) {
      failed = (err as Error).message;
    }
    const ended = st?.endedAt ? formatTime(st.endedAt) : "";
    add(
      "shared",
      !failed && !!st && st.state !== "withdrawn",
      failed !== null
        ? `The site's record of shared scores could not be read: ${failed}`
        : !st
          ? "This site does not count this score: it was not shared here, or its owner has since deleted their vault."
          : st.state === "counted"
            ? "This site counts it: it checked the score against the vault's sealed read log when it was shared, and it is that vault's latest score for this app."
            : st.state === "replaced"
              ? `This site counted it until ${ended}, when the same vault shared a newer score for this app. The newer one counts now.`
              : st.state === "expired"
                ? `This site counted it for 90 days after it was made, until ${ended}. It no longer counts.`
                : `Its owner withdrew it on ${ended}. It no longer counts.`,
    );
  } else {
    add("shared", false, "No site was asked whether it counts this score, so nothing shows it was checked against a sealed read log.");
  }

  if (opts.expect) add("for", false, "This proof answers no request: it was not made for this one.");

  const anchor = anchorCheck(d.anchor, hash, s.issuedAt, period);
  const late = anchor.ok && d.anchor && Date.parse(d.anchor.at) > Date.parse(s.issuedAt) + HISTORY_SEAL_WINDOW_MS;
  add("anchor", anchor.ok && !late, late ? "The statement was sealed more than an hour after the time it gives, so it may be dated earlier than it was made." : anchor.detail);
  await compareRoots(checks, anchor.ok && d.anchor ? [{ hour: d.anchor.hour, root: d.anchor.root }] : [], opts);

  const known = !problem;
  return {
    ok: checks.every((x) => x.ok),
    claim: sigOk && known ? describeScoreClaim(s.claim) : null,
    attestedBy: known ? scoreAttestedBy() : "",
    checks,
    zeroKnowledge: false,
    ...(known ? scoreParts(s) : { shown: [], hidden: [] }),
    request: null,
  };
}

/** Checks a proof on this device. Lookups of published and on-chain roots, and the checker of zero-knowledge proofs, are passed in. */
export async function verifyDisclosure(d: AnyDisclosure, opts: DisclosureVerifyOptions = {}): Promise<DisclosureResult> {
  if (isScoreDisclosure(d)) return verifyScoreDisclosure(d, opts);
  if (isHistoryDisclosure(d)) return verifyHistoryDisclosure(d, opts);
  if (isZkDisclosure(d)) return verifyZkDisclosure(d, opts);
  const checks: CertificateCheck[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  const s = d.statement;
  const period = Number(s.periodSeconds);
  const roots: { hour: number; root: string }[] = [];

  let sigOk = false;
  try {
    sigOk = isSigningKey(s.signingKey) && ed25519.verify(fromBase64Url(d.signature), statementMessage(s), fromBase64Url(s.signingKey));
  } catch {
    sigOk = false;
  }
  add("signature", sigOk, sigOk ? `Signed by the vault key ${signingFingerprint(s.signingKey)}.` : "The statement is not signed by the key it names, or it was changed after signing.");

  const c = s.claim;
  if (c.kind === "field") {
    const o = c.opening;
    const ok = !!o && typeof o.name === "string" && typeof o.value === "string" && /^[0-9a-f]{64}$/.test(o.salt ?? "") && proofOk(hex32(fieldLeaf(o)), o.proof ?? [], c.commitment);
    add("claim", ok, ok ? "The revealed field, with its salt, leads to the commitment of the whole memory. The other fields stay hidden." : "The revealed field does not lead to the commitment.");
  } else if (c.kind === "before") {
    const ok = /^\d{4}-\d{2}-\d{2}$/.test(c.date ?? "") && /^0x[0-9a-f]{64}$/.test(c.commitment ?? "");
    add("claim", ok, ok ? "The date stays hidden, committed under the signed statement. That it is before the day named is the owner's own statement." : "The claim is not well formed.");
  } else if (c.kind === "history") {
    const hours = [c.first, c.latest];
    let bad = 0;
    for (const h of hours) {
      const fine =
        !!h?.entry &&
        hourOk(h.entry.at, h.hour, period) &&
        verifyPresence(s.signingKey, s.origin, h.hour, period, h.entry.sig) &&
        proofOk(presenceLeaf(h.entry), h.proof ?? [], h.root);
      if (fine) roots.push({ hour: h.hour, root: h.root });
      else bad++;
    }
    const months = bad === 0 ? historyMonths(c.first.hour, c.latest.hour, period) : 0;
    const ok = bad === 0 && c.latest.hour >= c.first.hour && months >= c.months && c.months >= 1;
    add(
      "claim",
      ok,
      ok
        ? `Presence signed by the same key on ${formatDay(new Date(c.first.hour * period * 1000).toISOString())} and on ${formatDay(new Date(c.latest.hour * period * 1000).toISOString())}, each sealed: ${months} months apart.`
        : bad
          ? "A presence statement or its proof does not hold."
          : "The two sealed hours are not as far apart as the claim says.",
    );
  } else if (c.kind === "member") {
    const e = c.entry;
    const ok = !!e && e.kind === "space" && e.memoryId === `joined-${c.space}` && hourOk(e.at, e.hour, period) && proofOk(entryLeaf(e), e.proof ?? [], e.root);
    if (ok) roots.push({ hour: e.hour, root: e.root });
    add("claim", ok, ok ? `The join of the space was sealed in the log at ${e.at}.` : "The sealed entry of the join does not hold.");
  } else {
    add("claim", false, "This kind of claim is not known.");
  }

  const a = d.anchor;
  const anchor = anchorCheck(a, statementHash(s), s.issuedAt, period);
  if (anchor.ok && a) roots.push({ hour: a.hour, root: a.root });
  add("anchor", anchor.ok, anchor.detail);
  await compareRoots(checks, roots, opts);

  if (opts.expect) add("for", false, "This proof answers no request: it was not made for this one.");
  return { ok: checks.every((x) => x.ok), claim: sigOk ? describeClaim(c) : null, attestedBy: claimAttestedBy(c), checks, zeroKnowledge: false, ...claimParts(c), request: null };
}

// ---------------------------------------------------------------- making a version 2 proof

/** What a device needs to make a zero-knowledge proof: Poseidon2 and the prover, run where the hidden value is. */
export interface ZkEngine {
  hash(inputs: bigint[]): Promise<bigint>;
  prove(circuit: ZkCircuitId, inputs: Record<string, unknown>): Promise<{ proof: Uint8Array; publicInputs: string[] }>;
}

/** A claim to prove, with the hidden value it is about. The value stays on this device. */
export type ZkRequest =
  | { kind: "date"; field: string; value: string; years: number; on: string }
  | { kind: "date"; field: string; value: string; before?: string | null; after?: string | null }
  | { kind: "number"; field: string; value: string; min?: string | null; max?: string | null }
  | { kind: "oneOf"; field: string; value: string; options: string[] }
  | { kind: "spaceMember"; space: string; label: string; epoch: number; key: bigint };

/** The claim a request would make, before its commitment is made: for showing it in words first. */
export function draftZkClaim(r: ZkRequest): ZkClaim {
  const field = r.kind === "spaceMember" ? "" : r.field.trim().slice(0, 40);
  if (r.kind === "date") {
    if ("years" in r) {
      if (!Number.isInteger(r.years) || r.years < 1 || r.years > 150) throw new Error("Choose a number of years from 1 to 150.");
      return { kind: "range", type: "date", field, commitment: ZERO, min: null, max: ageBound(r.on, r.years), years: r.years, on: r.on };
    }
    const before = r.before ? parseDay(r.before) : null;
    const after = r.after ? parseDay(r.after) : null;
    if (!before && !after) throw new Error("Choose a day to compare with.");
    return { kind: "range", type: "date", field, commitment: ZERO, min: after ? addDays(after, 1) : null, max: before ? addDays(before, -1) : null };
  }
  if (r.kind === "number") {
    const value = fieldNumber(r.value);
    if (!value) throw new Error(`"${r.value}" is not a number this proof can use.`);
    const bound = (v: string | null | undefined) => {
      if (v === null || v === undefined || v.trim() === "") return null;
      const n = fieldNumber(v);
      if (!n) throw new Error(`"${v}" is not a number.`);
      return n.number;
    };
    const min = bound(r.min);
    const max = bound(r.max);
    if (min === null && max === null) throw new Error("Choose a number to compare with.");
    return { kind: "range", type: "number", field, commitment: ZERO, min, max, unit: value.unit };
  }
  if (r.kind === "oneOf") {
    const options = r.options.map((o) => o.trim().replace(/\s+/g, " ")).filter(Boolean);
    return { kind: "oneOf", field, commitment: ZERO, options };
  }
  return { kind: "spaceMember", space: r.space, label: r.label.trim().slice(0, 120), epoch: r.epoch, tag: ZERO };
}

const ZERO = "0x" + "00".repeat(32);
const hexField = (v: bigint) => "0x" + v.toString(16).padStart(64, "0");

/**
 * Makes a version 2 proof on this device: commits to the hidden value, signs the
 * statement with the vault's signing key and proves the claim against it. Refuses
 * a claim the value does not meet. The caller writes the statement's hash into
 * the log (disclosureHash), as for version 1.
 */
export async function makeZkDisclosure(
  engine: ZkEngine,
  key: SigningKey,
  base: { origin: string; periodSeconds: number; issuedAt?: string; answers?: ProofRequestBinding },
  request: ZkRequest,
): Promise<ZkDisclosure> {
  const claim = draftZkClaim(request);
  let secret: ZkSecret;
  if (claim.kind === "spaceMember") {
    if (request.kind !== "spaceMember") throw new Error("A membership needs the space's key.");
    claim.tag = hexField(await engine.hash([COMMIT_KIND.space, encodeSpace(claim.space), request.key]));
    secret = { key: request.key };
  } else {
    if (request.kind === "spaceMember") throw new Error("This claim needs a value.");
    const v = zkFieldValue(claim, request.value);
    const salt = randomField();
    claim.commitment = hexField(await engine.hash([v.kind, v.code, salt]));
    secret = { value: v.code, salt };
  }
  const problem = zkClaimProblem(claim);
  if (problem) throw new Error(problem);
  const statement: ZkStatement = { origin: base.origin.replace(/\/$/, ""), periodSeconds: base.periodSeconds, signingKey: key.publicKey, issuedAt: base.issuedAt ?? new Date().toISOString(), claim };
  if (base.answers) {
    const answers = claimAnswersQuestion(base.answers.question, claim, statement.issuedAt);
    if (answers) throw new Error(answers);
    statement.request = base.answers;
  }
  const circuit = circuitFor(claim);
  const made = await engine.prove(circuit, zkWitnessInputs(statement, secret));
  if (made.publicInputs.join() !== zkPublicInputs(statement).join()) throw new Error("The proof was made for other public values than the claim's.");
  return signZkDisclosure(key, statement, { system: ZK_PROOF_SYSTEM, circuit, bytes: toBase64Url(made.proof) });
}

// ---------------------------------------------------------------- answering an app's request

/** What answers a request: a line of a memory, or the key of the team space asked about. The value stays on this device. */
export type ProofAnswerInput = { field: string; value: string } | { space: { label: string; epoch: number; key: bigint } };

/** The claim a request asks for, made from the line the owner picked: for showing it in words before the proof is made. */
export function zkRequestFor(question: ProofQuestion, input: ProofAnswerInput, day: string): ZkRequest {
  if (question.kind === "history" || question.kind === "continuity") throw new Error("A question about sealed history is answered from the vault's sealed presence, not a line of a memory.");
  if (question.kind === "member") {
    if (!("space" in input)) throw new Error("A membership question is answered with the space's key.");
    return { kind: "spaceMember", space: question.space, label: input.space.label, epoch: input.space.epoch, key: input.space.key };
  }
  if (!("field" in input)) throw new Error("This question is answered with a line of a memory.");
  const { field, value } = input;
  if (question.kind === "age") return { kind: "date", field, value, years: question.years, on: day };
  if (question.kind === "date") return { kind: "date", field, value, before: question.before, after: question.after };
  if (question.kind === "number") return { kind: "number", field, value, min: question.min, max: question.max };
  return { kind: "oneOf", field, value, options: question.options };
}

/**
 * Answers an app's request with a version 2 proof made on this device. Refuses
 * an expired request, and a line that does not meet the question. The statement
 * names the request (id, app, nonce, question, purpose and times), so the proof
 * answers this request alone. The caller writes the statement's hash into the
 * log, as for any proof, and seals the proof for the app.
 */
export async function answerProofRequest(
  engine: ZkEngine,
  key: SigningKey,
  base: { origin: string; periodSeconds: number; now?: number },
  request: ProofRequest,
  appName: string,
  input: ProofAnswerInput,
): Promise<ZkDisclosure> {
  const problem = proofRequestProblem(request);
  if (problem) throw new Error(problem);
  const now = base.now ?? Date.now();
  if (proofRequestExpired(request, now)) throw new Error("This request has expired. It can no longer be answered.");
  const issuedAt = new Date(now).toISOString();
  return makeZkDisclosure(engine, key, { origin: base.origin, periodSeconds: base.periodSeconds, issuedAt, answers: requestBinding(request, appName) }, zkRequestFor(request.question, input, issuedAt.slice(0, 10)));
}

// ---------------------------------------------------------------- version 3: sealed history

/** The vault's sealed presence, as the site hands it to the owner's device: every hour with its proof, and when each seal was put on chain. */
export interface PresenceHistory {
  hours: CertificateHour[];
  anchored?: AnchoredTimes;
}

/**
 * Makes a version 3 proof on this device: picks the fewest sealed hours that
 * show the claim (history.ts), checks them, and signs the statement. Refuses a
 * claim the vault's history does not hold. The caller writes the statement's
 * hash into the log (disclosureHash), as for every proof.
 */
export function makeHistoryDisclosure(
  key: SigningKey,
  base: { origin: string; periodSeconds: number; issuedAt?: string; answers?: ProofRequestBinding },
  params: HistoryParams,
  presence: PresenceHistory,
): HistoryDisclosure {
  const problem = historyParamsProblem(params);
  if (problem) throw new Error(problem);
  const issuedAt = base.issuedAt ?? new Date().toISOString();
  const witnesses = pickWitnesses(params, presence.hours, issuedAt, base.periodSeconds, presence.anchored);
  const statement: HistoryStatement = { origin: base.origin.replace(/\/$/, ""), periodSeconds: base.periodSeconds, signingKey: key.publicKey, issuedAt, claim: historyClaimFor(params, witnesses, issuedAt) };
  const evidence = checkHistoryEvidence(statement);
  if (evidence.problem) throw new Error(`The sealed hours from this site do not hold: ${evidence.problem}`);
  if (base.answers) {
    const answers = claimAnswersQuestion(base.answers.question, statement.claim, issuedAt);
    if (answers) throw new Error(answers);
    statement.request = base.answers;
  }
  return { format: DISCLOSURE_FORMAT, version: 3, statement, signature: signHistoryStatement(key, statement), anchor: null };
}

/** Answers an app's question about sealed history with a version 3 proof that names the request. Refuses an expired request. */
export function answerHistoryRequest(
  key: SigningKey,
  base: { origin: string; periodSeconds: number; now?: number },
  request: ProofRequest,
  appName: string,
  presence: PresenceHistory,
): HistoryDisclosure {
  const problem = proofRequestProblem(request);
  if (problem) throw new Error(problem);
  const q = request.question;
  if (q.kind !== "history" && q.kind !== "continuity") throw new Error("This question is not about sealed history.");
  const now = base.now ?? Date.now();
  if (proofRequestExpired(request, now)) throw new Error("This request has expired. It can no longer be answered.");
  return makeHistoryDisclosure(key, { origin: base.origin, periodSeconds: base.periodSeconds, issuedAt: new Date(now).toISOString(), answers: requestBinding(request, appName) }, q, presence);
}

// ---------------------------------------------------------------- version 4: a privacy score, shared

/**
 * Makes a version 4 proof on this device from a score claim (scoreproof.ts):
 * signs the statement with the key given, the vault's own or the one it made
 * for this app. The caller sends it to the site, which writes its hash into the
 * log, checks the score against the log and counts it.
 */
export function makeScoreDisclosure(key: SigningKey, base: { origin: string; periodSeconds: number; issuedAt: string }, signer: ScoreSigner, claim: ScoreClaim): ScoreDisclosure {
  const problem = scoreClaimProblem(claim, base.issuedAt);
  if (problem) throw new Error(problem);
  const statement: ScoreStatement = { origin: base.origin.replace(/\/$/, ""), periodSeconds: base.periodSeconds, signingKey: key.publicKey, signer, issuedAt: base.issuedAt, claim };
  return { format: DISCLOSURE_FORMAT, version: 4, statement, signature: signScoreStatement(key, statement), anchor: null };
}

/** What the app learns from checking an answer. */
export interface ProofAnswerResult extends DisclosureResult {
  /** True when every check holds but the seal: the hour the proof was made in is not over yet. Ask again after it. */
  pendingSeal: boolean;
}

/**
 * Checks an answer against the request the app made: the proof, its signature,
 * that it answers exactly this request (id, app, nonce and question), that it
 * was made before the request expired, and its seal. The zero-knowledge proof is
 * checked with the checker passed in; without one, that check fails.
 */
export async function checkProofAnswer(d: AnyDisclosure, request: Pick<ProofRequest, "id" | "app" | "nonce" | "question">, opts: DisclosureVerifyOptions = {}): Promise<ProofAnswerResult> {
  const r = await verifyDisclosure(d, { ...opts, expect: request });
  const failing = r.checks.filter((c) => !c.ok);
  return { ...r, pendingSeal: !d.anchor && failing.length > 0 && failing.every((c) => c.name === "anchor") };
}
