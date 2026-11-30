// Proving a fact with the value hidden, version 2 of proofs of a fact: real
// zero-knowledge proofs, made on the owner's device and checked by anyone.
//
// The vault commits to one hidden value with Poseidon2 and a fresh salt, signs
// a statement that holds the commitment and the claim with the vault's Ed25519
// signing key, and the statement's hash goes into the read log as a "disclose"
// entry, sealed with the hour, exactly as in version 1. A zero-knowledge proof
// (UltraHonk over BN254, keccak transcript, zero-knowledge on) then shows that
// the committed value meets the claim, computed in the proof, without showing
// the value. The proof is tied to the statement: one of its public inputs is
// the statement's hash, so it cannot be moved to another statement or vault.
//
// Three circuits (circuits/*/src/main.nr), each with no setup of its own: they
// use the universal BN254 setup of the Aztec Ignition ceremony.
//
//   sigil-range-v1    a hidden date or number lies within public bounds
//   sigil-one-of-v1   a hidden text is one of up to 32 public options
//   sigil-member-v1   the prover holds the key of a team space as it is now
//
// Who stands behind a claim does not change: the hidden value is still what the
// owner wrote in their own vault. What changes is that the comparison is
// computed in the proof and checked by the checker, and the value never leaves
// the device.
//
// Encodings, all as field elements of BN254 (r below):
//   a day            2^63 + days since 1970-01-01
//   a number         2^63 + the number times 10^6 (at most six decimals)
//   a text           SHA-256("sigil-zk-text-v1" \n normalised text) mod r
//   a space          SHA-256("sigil-zk-space-v1" \n space id) mod r
//   commitment       Poseidon2(kind, value, salt), kind 1 a day, 2 a number, 3 a text
//   space tag        Poseidon2(4, space, key), key = HKDF(space key, "sigil:space:proof:v1:" id ":" epoch) mod r
//   bind             the statement's hash mod r

import { sha256 } from "@noble/hashes/sha2.js";
import { hkdf, randomBytes } from "./crypto";
import { fromBase64Url, toHex, utf8 } from "./encoding";
import { canonicalJson } from "./life";
import { ZK_ARTIFACTS, type ZkCircuitId } from "./zkCircuits";
import type { ProofRequestBinding } from "./proofrequest";

export { ZK_ARTIFACTS, ZK_CRS, ZK_TOOLCHAIN, type ZkCircuitId } from "./zkCircuits";

/** The order of BN254's scalar field: every public input and value is below it. */
export const BN254_R = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
export const ZK_PROOF_SYSTEM = "ultrahonk-keccak-zk";
export const ZK_OFFSET = 1n << 63n;
export const U64_MAX = (1n << 64n) - 1n;
/** A number is committed with six decimals. */
export const NUMBER_DECIMALS = 6;
export const ONE_OF_SIZE = 32;
export const MAX_OPTION_LENGTH = 120;

export const COMMIT_KIND = { date: 1n, number: 2n, text: 3n, space: 4n } as const;

const DAY_MS = 86_400_000;

export function fieldHex(v: bigint): string {
  if (v < 0n || v >= BN254_R) throw new Error("Not a field element.");
  return "0x" + v.toString(16).padStart(64, "0");
}

export function fromFieldHex(hex: string): bigint {
  if (!/^0x[0-9a-f]{64}$/.test(hex)) throw new Error("Not a field element.");
  const v = BigInt(hex);
  if (v >= BN254_R) throw new Error("Not a field element.");
  return v;
}

function hashToField(domain: string, text: string): bigint {
  return BigInt("0x" + toHex(sha256(utf8(`${domain}\n${text}`)))) % BN254_R;
}

/** 31 random bytes: a salt or a key that is always below r. */
export function randomField(): bigint {
  return BigInt("0x" + toHex(randomBytes(31)));
}

// ---------------------------------------------------------------- encodings

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isDay(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const m = ISO_DAY.exec(v);
  if (!m) return false;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === v;
}

/** A day as the range circuit reads it. */
export function encodeDay(day: string): bigint {
  if (!isDay(day)) throw new Error(`${day} is not a day.`);
  return ZK_OFFSET + BigInt(Math.round(Date.parse(`${day}T00:00:00.000Z`) / DAY_MS));
}

export function decodeDay(v: bigint): string {
  return new Date(Number(v - ZK_OFFSET) * DAY_MS).toISOString().slice(0, 10);
}

export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

const NUMBER = /^[-+]?\d+(\.\d+)?$/;

/** A number written plainly, with at most six decimals: "-12", "1850.5". */
export function isDecimal(v: unknown): v is string {
  if (typeof v !== "string" || !NUMBER.test(v)) return false;
  const frac = v.split(".")[1] ?? "";
  return frac.length <= NUMBER_DECIMALS && v.replace(/^[-+]/, "").replace(".", "").length <= 19;
}

/** A plain number as the range circuit reads it: 2^63 plus the number times 10^6. */
export function encodeNumber(decimal: string): bigint {
  if (!isDecimal(decimal)) throw new Error(`${decimal} is not a number with at most ${NUMBER_DECIMALS} decimals.`);
  const neg = decimal.startsWith("-");
  const [int, frac = ""] = decimal.replace(/^[-+]/, "").split(".");
  const scaled = BigInt(int) * 10n ** BigInt(NUMBER_DECIMALS) + BigInt((frac + "000000").slice(0, NUMBER_DECIMALS));
  const v = ZK_OFFSET + (neg ? -scaled : scaled);
  if (v < 0n || v > U64_MAX) throw new Error(`${decimal} is too large to prove.`);
  return v;
}

/** The plainest way to write a number: no plus sign, no trailing zeros. */
export function normalizeDecimal(decimal: string): string {
  if (!isDecimal(decimal)) throw new Error(`${decimal} is not a number.`);
  const neg = decimal.startsWith("-");
  let [int, frac = ""] = decimal.replace(/^[-+]/, "").split(".");
  int = int.replace(/^0+(?=\d)/, "");
  frac = frac.replace(/0+$/, "");
  const out = frac ? `${int}.${frac}` : int;
  return neg && out !== "0" ? `-${out}` : out;
}

const FIELD_NUMBER = /^(?:([$€£¥])\s?)?([-+]?\d{1,3}(?:[, _ ]\d{3})+|[-+]?\d+)(\.\d+)?(?:\s?([A-Za-z%°][A-Za-z%°/ ]{0,11}))?$/;

/** A number in a memory's field, such as "85,000", "1.82 m" or "$4,200": the number and the unit written with it. */
export function fieldNumber(value: string): { number: string; unit: string | null } | null {
  const m = FIELD_NUMBER.exec(value.trim());
  if (!m) return null;
  const decimal = `${m[2].replace(/[, _ ]/g, "")}${m[3] ?? ""}`;
  if (!isDecimal(decimal)) return null;
  try {
    encodeNumber(decimal);
  } catch {
    return null;
  }
  const unit = (m[1] ?? m[4]?.trim() ?? "") || null;
  return { number: normalizeDecimal(decimal), unit };
}

/** Text as it is compared: Unicode NFC, spaces collapsed, lower case. */
export function normalizeText(text: string): string {
  return text.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
}

export function encodeText(text: string): bigint {
  return hashToField("sigil-zk-text-v1", normalizeText(text));
}

export function encodeSpace(spaceId: string): bigint {
  return hashToField("sigil-zk-space-v1", spaceId);
}

/** The secret a member proves it holds: derived from the space key of one epoch. */
export async function spaceProofKey(spaceKey: Uint8Array, spaceId: string, epoch: number): Promise<bigint> {
  const k = await hkdf(spaceKey, `sigil:space:proof:v1:${spaceId}:${epoch}`, 31);
  return BigInt("0x" + toHex(k));
}

// ---------------------------------------------------------------- claims

export type ZkClaim =
  | { kind: "range"; type: "date"; field: string; commitment: string; min: string | null; max: string | null; years?: number; on?: string }
  | { kind: "range"; type: "number"; field: string; commitment: string; min: string | null; max: string | null; unit: string | null }
  | { kind: "oneOf"; field: string; commitment: string; options: string[] }
  | { kind: "spaceMember"; space: string; label: string; epoch: number; tag: string };

export interface ZkStatement {
  origin: string;
  periodSeconds: number;
  signingKey: string;
  issuedAt: string;
  claim: ZkClaim;
  /** Since 1.9: the app's request this proof answers. Signed with the rest, so the proof holds for that request alone. */
  request?: ProofRequestBinding;
}

export interface ZkProof {
  system: typeof ZK_PROOF_SYSTEM;
  circuit: ZkCircuitId;
  /** The proof's bytes, base64url. */
  bytes: string;
}

export function circuitFor(c: ZkClaim): ZkCircuitId {
  if (c.kind === "range") return "sigil-range-v1";
  if (c.kind === "oneOf") return "sigil-one-of-v1";
  return "sigil-member-v1";
}

export function zkStatementMessage(s: ZkStatement): Uint8Array {
  return utf8(`sigil-disclosure-v2\n${canonicalJson(s)}`);
}

/** The statement's hash: the memory id of its "disclose" entry, and (mod r) the proof's first public input. */
export function zkStatementHash(s: ZkStatement): string {
  return "0x" + toHex(sha256(zkStatementMessage(s)));
}

export function zkBind(s: ZkStatement): bigint {
  return BigInt(zkStatementHash(s)) % BN254_R;
}

/** The age claim's bound: born on or before this day means at least that many years old on the day named. */
export function ageBound(on: string, years: number): string {
  const [y, m, d] = on.split("-").map(Number);
  // Someone born on 29 February is a year older on 28 February in a year without one.
  const last = new Date(Date.UTC(y - years, m, 0)).getUTCDate();
  return `${String(y - years).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(Math.min(d, last)).padStart(2, "0")}`;
}

/** Checks the shape of a claim, so that its public inputs follow from it in exactly one way. Returns what is wrong, or null. */
export function zkClaimProblem(c: ZkClaim): string | null {
  const name = (v: unknown) => typeof v === "string" && v.length >= 1 && v.length <= 40;
  if (!c || typeof c !== "object") return "The claim is missing.";
  if (c.kind === "range") {
    if (!name(c.field) || !/^0x[0-9a-f]{64}$/.test(c.commitment ?? "")) return "The claim is not well formed.";
    if (c.min === null && c.max === null) return "The claim has no bound.";
    if (c.type === "date") {
      if ((c.min !== null && !isDay(c.min)) || (c.max !== null && !isDay(c.max))) return "A bound is not a day.";
      if (c.min !== null && c.max !== null && c.min > c.max) return "The bounds are the wrong way round.";
      if (c.years !== undefined || c.on !== undefined) {
        if (!Number.isInteger(c.years) || c.years! < 1 || c.years! > 150 || !isDay(c.on) || c.min !== null || c.max !== ageBound(c.on!, c.years!)) return "The age does not match its bound.";
      }
      return null;
    }
    if (c.type === "number") {
      if ((c.min !== null && (!isDecimal(c.min) || normalizeDecimal(c.min) !== c.min)) || (c.max !== null && (!isDecimal(c.max) || normalizeDecimal(c.max) !== c.max))) return "A bound is not a plain number.";
      if (c.min !== null && c.max !== null && encodeNumber(c.min) > encodeNumber(c.max)) return "The bounds are the wrong way round.";
      if (c.unit !== null && (typeof c.unit !== "string" || c.unit.length < 1 || c.unit.length > 12)) return "The unit is not well formed.";
      return null;
    }
    return "This kind of range is not known.";
  }
  if (c.kind === "oneOf") {
    if (!name(c.field) || !/^0x[0-9a-f]{64}$/.test(c.commitment ?? "")) return "The claim is not well formed.";
    if (!Array.isArray(c.options) || c.options.length < 1 || c.options.length > ONE_OF_SIZE) return `A list has from 1 to ${ONE_OF_SIZE} options.`;
    if (c.options.some((o) => typeof o !== "string" || !normalizeText(o) || o.length > MAX_OPTION_LENGTH)) return "An option is empty or too long.";
    if (new Set(c.options.map(normalizeText)).size !== c.options.length) return "An option is listed twice.";
    return null;
  }
  if (c.kind === "spaceMember") {
    if (typeof c.space !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(c.space)) return "The space is not well formed.";
    if (typeof c.label !== "string" || c.label.length > 120 || !Number.isInteger(c.epoch) || c.epoch < 1 || !/^0x[0-9a-f]{64}$/.test(c.tag ?? "")) return "The claim is not well formed.";
    return null;
  }
  return "This kind of claim is not known.";
}

/** The public inputs of the proof, in the circuit's order, from the statement alone. */
export function zkPublicInputs(s: ZkStatement): string[] {
  const c = s.claim;
  const problem = zkClaimProblem(c);
  if (problem) throw new Error(problem);
  const bind = zkBind(s);
  if (c.kind === "range") {
    const enc = c.type === "date" ? encodeDay : encodeNumber;
    const lo = c.min === null ? 0n : enc(c.min);
    const hi = c.max === null ? U64_MAX : enc(c.max);
    return [bind, fromFieldHex(c.commitment), c.type === "date" ? COMMIT_KIND.date : COMMIT_KIND.number, lo, hi].map(fieldHex);
  }
  if (c.kind === "oneOf") {
    const codes = c.options.map(encodeText);
    while (codes.length < ONE_OF_SIZE) codes.push(codes[codes.length - 1]);
    return [bind, fromFieldHex(c.commitment), ...codes].map(fieldHex);
  }
  return [bind, encodeSpace(c.space), fromFieldHex(c.tag)].map(fieldHex);
}

/** What the owner's device feeds the circuit: the public inputs and the hidden ones. Never leaves the device. */
export type ZkSecret = { value: bigint; salt: bigint } | { key: bigint };

export function zkWitnessInputs(s: ZkStatement, secret: ZkSecret): Record<string, string | string[]> {
  const pub = zkPublicInputs(s);
  const c = s.claim;
  if (c.kind === "spaceMember") {
    if (!("key" in secret)) throw new Error("A membership proof needs the space's key.");
    return { key: fieldHex(secret.key), bind: pub[0], space: pub[1], tag: pub[2] };
  }
  if (!("value" in secret)) throw new Error("This proof needs the hidden value.");
  if (c.kind === "range") return { value: secret.value.toString(), salt: fieldHex(secret.salt), bind: pub[0], commitment: pub[1], kind: pub[2], lo: BigInt(pub[3]).toString(), hi: BigInt(pub[4]).toString() };
  return { value: fieldHex(secret.value), salt: fieldHex(secret.salt), bind: pub[0], commitment: pub[1], set: pub.slice(2) };
}

/** The hidden value's code and the commitment's kind, for a claim about a field. Refuses a claim the value does not meet. */
export function zkFieldValue(claim: ZkClaim, value: string): { kind: bigint; code: bigint } {
  if (claim.kind === "range" && claim.type === "date") {
    const day = parseDay(value);
    if (!day) throw new Error(`"${value}" is not a date.`);
    if (claim.min !== null && day < claim.min) throw new Error(`The field says ${day}, which is before ${claim.min}. That claim would not be true.`);
    if (claim.max !== null && day > claim.max) throw new Error(`The field says ${day}, which is after ${claim.max}. That claim would not be true.`);
    return { kind: COMMIT_KIND.date, code: encodeDay(day) };
  }
  if (claim.kind === "range" && claim.type === "number") {
    const n = fieldNumber(value);
    if (!n) throw new Error(`"${value}" is not a number this proof can use.`);
    const code = encodeNumber(n.number);
    if (claim.min !== null && code < encodeNumber(claim.min)) throw new Error(`The field says ${n.number}, which is less than ${claim.min}. That claim would not be true.`);
    if (claim.max !== null && code > encodeNumber(claim.max)) throw new Error(`The field says ${n.number}, which is more than ${claim.max}. That claim would not be true.`);
    return { kind: COMMIT_KIND.number, code };
  }
  if (claim.kind === "oneOf") {
    const code = encodeText(value);
    if (!claim.options.some((o) => encodeText(o) === code)) throw new Error(`The field says something that is not in the list. That claim would not be true.`);
    return { kind: COMMIT_KIND.text, code };
  }
  throw new Error("A membership claim is not about a field.");
}

/** A date written in a field, read as a day: ISO first ("1990-04-02"), then other shapes ("2 April 1990"), as UTC. */
export function parseDay(value: string): string | null {
  const v = value.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
  if (iso) {
    const day = `${iso[1]}-${iso[2]}-${iso[3]}`;
    return isDay(day) ? day : null;
  }
  const t = Date.parse(`${v} UTC`);
  if (!Number.isFinite(t)) {
    const d = new Date(v);
    if (!Number.isFinite(d.getTime())) return null;
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }
  return new Date(t).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------- words

export function longDay(day: string): string {
  return new Date(`${day}T00:00:00.000Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

export function longNumber(decimal: string, unit: string | null): string {
  const neg = decimal.startsWith("-");
  const [int, frac] = decimal.replace(/^-/, "").split(".");
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (frac ? `.${frac}` : "");
  const n = `${neg ? "-" : ""}${grouped}`;
  if (!unit) return n;
  return /^[$€£¥]$/.test(unit) ? `${unit}${n}` : `${n} ${unit}`;
}

export function listWords(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;
}

/** The claim in one plain sentence. */
export function describeZkClaim(c: ZkClaim): string {
  if (c.kind === "range" && c.type === "date") {
    if (c.years && c.on && c.max) return `${c.field} is on or before ${longDay(c.max)}: at least ${c.years} years on ${longDay(c.on)}`;
    if (c.min && c.max) return `${c.field} is between ${longDay(c.min)} and ${longDay(c.max)}`;
    if (c.max) return `${c.field} is before ${longDay(addDays(c.max, 1))}`;
    return `${c.field} is after ${longDay(addDays(c.min!, -1))}`;
  }
  if (c.kind === "range") {
    if (c.min !== null && c.max !== null) return `${c.field} is between ${longNumber(c.min, c.unit)} and ${longNumber(c.max, c.unit)}`;
    if (c.min !== null) return `${c.field} is at least ${longNumber(c.min, c.unit)}`;
    return `${c.field} is at most ${longNumber(c.max!, c.unit)}`;
  }
  if (c.kind === "oneOf") return c.options.length === 1 ? `${c.field} is ${c.options[0]}` : `${c.field} is one of ${listWords(c.options)}`;
  return `Member of the team space ${c.label || c.space}`;
}

/** What the checker sees, and what stays hidden, in short lines. */
export function zkClaimParts(c: ZkClaim): { shown: string[]; hidden: string[] } {
  if (c.kind === "spaceMember")
    return {
      shown: ["The space's id and the owner's own name for it", "That the prover held the space's key when the proof was made"],
      hidden: ["Which member of the space this vault is", "When it joined", "The space's key, its name and everything in it"],
    };
  const rest = "The memory it is in, and every other line of it";
  if (c.kind === "oneOf")
    return {
      shown: [`The name of the field (${c.field}) and the list`],
      hidden: c.options.length === 1 ? [rest] : [`Which of the ${c.options.length} it is`, rest],
    };
  return {
    shown: [`The name of the field (${c.field}) and the ${c.min !== null && c.max !== null ? "bounds" : "bound"}`],
    hidden: [c.type === "date" ? "The date itself" : "The number itself", rest],
  };
}

export function zkAttestedBy(c: ZkClaim): string {
  if (c.kind === "spaceMember")
    return "The proof is computed and checked here: whoever made it held the space's key at that time. The space's tag is this site's record, set by a member when the key was made; the name of the space is the owner's own label.";
  return "The comparison is computed in the proof and checked here. The value itself is the owner's own statement: committed and signed by this vault and sealed with the hour, not checked by anyone else.";
}

// ---------------------------------------------------------------- proof bytes

export function proofBytes(p: ZkProof): Uint8Array {
  const b = fromBase64Url(p.bytes);
  if (b.length === 0 || b.length % 32 !== 0 || b.length > 64 * 1024) throw new Error("The proof is not well formed.");
  return b;
}

export function circuitInfo(id: ZkCircuitId) {
  const a = ZK_ARTIFACTS[id];
  if (!a) throw new Error("This circuit is not known.");
  return a;
}
