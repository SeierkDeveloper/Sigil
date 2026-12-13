// Recovery through people you trust.
//
// The owner names people (five by default) and how many of them it takes to
// bring the vault back (three by default, never fewer than two). On the
// owner's device:
//
//   recovery secret R   32 random bytes, made new at every deal (a new epoch).
//                       Never stored anywhere whole.
//   recovery slot       the vault key under a key derived from R (AES-256-GCM),
//                       kept by the server next to a lookup id and the hash of a
//                       sign-in token, both derived from R as well. It is the
//                       fourth kind of key slot, after passkey, wallet and
//                       phrase, and it opens only for whoever rebuilt R.
//   pieces              R split with Shamir's secret sharing over GF(256), using
//                       the same shamir-secret-sharing library as the legacy
//                       plan. One piece per person.
//   to a vault          a piece sealed to that person's vault public key (box.ts).
//   to a code           for a person without a vault: a piece under a key
//                       stretched with scrypt from a code the owner hands over
//                       themselves. The server keeps only the hash of a token
//                       made from that key, so it can tell the person from a
//                       stranger without being able to open the piece.
//   commitments         a SHA-256 per piece, carried inside every piece, so a
//                       piece that was changed is named and left out before
//                       anything is combined.
//   owner record        the names, the vault keys and the code keys under the
//                       owner's vault key, so the pieces can be dealt again
//                       without asking anyone for anything.
//
// To recover, a new device makes a one-time X25519 key pair and shows a request
// code that holds its public key. The owner gives that code to the people they
// named, in person or on a call. Each of them opens their own piece and seals
// it again to the key in the code. With enough pieces the new device rebuilds
// R, signs in with the token R gives, opens the vault key, and deals at once:
// a new R, new pieces, a new slot. Pieces from before fit nothing after that.
//
// The server keeps sealed pieces, commitments and the state of a request. It
// never sees a piece, R or the vault key in readable form.

import { hmac } from "@noble/hashes/hmac.js";
import { scryptAsync } from "@noble/hashes/scrypt.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { combine, split } from "shamir-secret-sharing";
import { decodeBoxPublicKey, encodeBoxPublicKey, isBoxPublicKey, newBoxKeyPair, openSealedJson, sealJson, type BoxKeyPair } from "./box";
import { DecryptError, decryptBytes, decryptJson, encryptBytes, encryptJson, hkdf, importKey, randomBytes, randomId } from "./crypto";
import { concatBytes, fromBase64Url, toBase64Url, toHex, utf8 } from "./encoding";
import { AAD } from "./keys";

/** Five people, any three: what the vault offers unless the owner chooses otherwise. */
export const RECOVERY_TOTAL = 5;
export const RECOVERY_THRESHOLD = 3;
export const MIN_RECOVERY_PEOPLE = 3;
export const MAX_RECOVERY_PEOPLE = 9;
/** Never one: no single person may bring a vault back alone. */
export const MIN_RECOVERY_THRESHOLD = 2;
/** A request nobody finished closes after this many days. */
export const RECOVERY_REQUEST_DAYS = 7;

export class RecoveryError extends Error {
  constructor(
    message: string,
    public code: "too_few" | "mismatch" | "invalid" | "wrong_code",
    /** For too_few: how many good pieces there are and how many it takes (null while no piece has come). */
    public have = 0,
    public need: number | null = null,
  ) {
    super(message);
    this.name = "RecoveryError";
  }
}

/** Three of five, three of four, two of three. */
export function defaultRecoveryThreshold(total: number): number {
  return total <= 3 ? 2 : 3;
}

export function checkRecoveryShape(total: number, threshold: number): void {
  if (!Number.isInteger(total) || total < MIN_RECOVERY_PEOPLE || total > MAX_RECOVERY_PEOPLE) {
    throw new RecoveryError(`Recovery takes ${MIN_RECOVERY_PEOPLE} to ${MAX_RECOVERY_PEOPLE} people.`, "invalid");
  }
  if (!Number.isInteger(threshold) || threshold < MIN_RECOVERY_THRESHOLD || threshold > total) {
    throw new RecoveryError(`The number of people needed is ${MIN_RECOVERY_THRESHOLD} to ${total}.`, "invalid");
  }
}

// ---------------------------------------------------------------- the secret and what it gives

export function newRecoverySecret(): Uint8Array {
  return randomBytes(32);
}

/** Tells whether combined pieces gave the right secret, and nothing about the secret. */
export function recoveryCheck(secret: Uint8Array, planId: string, epoch: number): string {
  return toHex(hmac(sha256, secret, utf8(`sigil-recovery-check:v1:${planId}:${epoch}`)));
}

export interface RecoveryKeys {
  /** Wraps the vault key in the recovery slot. */
  kek: Uint8Array;
  /** Signs the rebuilt secret in; the server keeps only its SHA-256. */
  authToken: string;
  /** Lets the server find the slot without learning anything that opens it. */
  lookupId: string;
}

export async function recoveryKeys(secret: Uint8Array, planId: string, epoch: number): Promise<RecoveryKeys> {
  if (secret.length !== 32) throw new RecoveryError("A recovery secret is 32 bytes.", "invalid");
  const scope = `${planId}:${epoch}`;
  return {
    kek: await hkdf(secret, `sigil:kek:recovery:${scope}`),
    authToken: toBase64Url(await hkdf(secret, `sigil:auth:recovery:${scope}`)),
    lookupId: toHex(await hkdf(secret, `sigil:lookup:recovery:${scope}`, 16)),
  };
}

export async function wrapForRecovery(kek: Uint8Array, vaultKey: Uint8Array, planId: string, epoch: number): Promise<string> {
  if (vaultKey.length !== 32) throw new RecoveryError("A vault key is 32 bytes.", "invalid");
  return encryptBytes(await importKey(kek), vaultKey, AAD.recoverySlot(planId, epoch));
}

export async function unwrapFromRecovery(kek: Uint8Array, wrapped: string, planId: string, epoch: number): Promise<Uint8Array> {
  const raw = await decryptBytes(await importKey(kek), wrapped, AAD.recoverySlot(planId, epoch));
  if (raw.length !== 32) throw new DecryptError("Unexpected vault key length.");
  return raw;
}

// ---------------------------------------------------------------- splitting and combining

/** Splits the secret into `total` pieces, any `threshold` of which give it back. Fewer give nothing. */
export async function splitRecoverySecret(secret: Uint8Array, total: number, threshold: number): Promise<Uint8Array[]> {
  if (secret.length !== 32) throw new RecoveryError("A recovery secret is 32 bytes.", "invalid");
  checkRecoveryShape(total, threshold);
  return split(secret, total, threshold);
}

/** The SHA-256 that names one person's piece of one deal. A piece that differs by one bit has another. */
export function pieceCommitment(planId: string, epoch: number, holderId: string, share: Uint8Array): string {
  return toHex(sha256(concatBytes(utf8(`sigil-recovery-piece:v1:${planId}:${epoch}:${holderId}:`), share)));
}

export interface PieceIn {
  holderId: string;
  share: Uint8Array;
}

export interface CombineExpect {
  planId: string;
  epoch: number;
  threshold: number;
  check: string;
  commitments: Record<string, string>;
}

export interface Combined {
  secret: Uint8Array;
  /** The people whose pieces were used. */
  used: string[];
  /** The people whose pieces did not match their commitment and were left out. */
  rejected: string[];
}

/**
 * Checks every piece against its commitment, leaves out the ones that fail,
 * and combines the rest when there are enough. The result is checked against
 * the deal's check value, so pieces of another deal never pass as this one.
 */
export async function combineRecoveryPieces(pieces: PieceIn[], expect: CombineExpect): Promise<Combined> {
  const good = new Map<string, Uint8Array>();
  const rejected: string[] = [];
  for (const p of pieces) {
    const want = expect.commitments[p.holderId];
    if (!want || pieceCommitment(expect.planId, expect.epoch, p.holderId, p.share) !== want) {
      if (!rejected.includes(p.holderId)) rejected.push(p.holderId);
      continue;
    }
    good.set(p.holderId, p.share);
  }
  for (const id of good.keys()) {
    const at = rejected.indexOf(id);
    if (at >= 0) rejected.splice(at, 1);
  }
  if (good.size < expect.threshold) {
    throw new RecoveryError(`This takes ${expect.threshold} pieces. There ${good.size === 1 ? "is" : "are"} ${good.size}.`, "too_few", good.size, expect.threshold);
  }
  let secret: Uint8Array;
  try {
    secret = await combine([...good.values()]);
  } catch {
    throw new RecoveryError("These pieces do not fit together.", "mismatch");
  }
  if (secret.length !== 32 || recoveryCheck(secret, expect.planId, expect.epoch) !== expect.check) {
    throw new RecoveryError("These pieces do not fit together. They may be from before the pieces were dealt again.", "mismatch");
  }
  return { secret, used: [...good.keys()], rejected };
}

// ---------------------------------------------------------------- a piece, as its holder opens it

export interface RecoveryPiece {
  v: 1;
  planId: string;
  epoch: number;
  holderId: string;
  /** The Shamir share, base64url. */
  share: string;
  threshold: number;
  total: number;
  check: string;
  /** Every person's commitment in this deal, by holder id. */
  commitments: Record<string, string>;
  /** The owner's name, as they wrote it. */
  owner: string;
  /** What the owner calls this person. */
  label: string;
}

function pieceContext(planId: string, epoch: number, holderId: string): string {
  return `recovery-piece:${planId}:${epoch}:${holderId}`;
}

const HEX64 = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9_-]{8,64}$/;

/** A piece is kept only if it is whole and its own share matches its own commitment. */
function cleanPiece(p: RecoveryPiece, ref: { planId: string; epoch: number; holderId: string }): RecoveryPiece {
  if (!p || p.planId !== ref.planId || p.epoch !== ref.epoch || p.holderId !== ref.holderId) throw new DecryptError("This piece belongs to another vault or another deal.");
  const commitments: Record<string, string> = {};
  for (const [id, c] of Object.entries(p.commitments ?? {})) if (ID.test(id) && typeof c === "string" && HEX64.test(c)) commitments[id] = c;
  const total = Object.keys(commitments).length;
  const threshold = Number(p.threshold);
  let share: Uint8Array;
  try {
    share = fromBase64Url(String(p.share ?? ""));
  } catch {
    throw new DecryptError("This piece is damaged.");
  }
  if (!Number.isInteger(threshold) || threshold < MIN_RECOVERY_THRESHOLD || threshold > total || !HEX64.test(String(p.check ?? ""))) throw new DecryptError("This piece is damaged.");
  if (commitments[ref.holderId] !== pieceCommitment(ref.planId, ref.epoch, ref.holderId, share)) throw new DecryptError("This piece was changed after it was dealt.");
  return {
    v: 1,
    planId: ref.planId,
    epoch: ref.epoch,
    holderId: ref.holderId,
    share: toBase64Url(share),
    threshold,
    total,
    check: p.check,
    commitments,
    owner: String(p.owner ?? "").slice(0, 80),
    label: String(p.label ?? "").slice(0, 80),
  };
}

export interface PieceRef {
  planId: string;
  epoch: number;
  holderId: string;
  sealed: string;
}

export function sealPieceToVault(publicKey: string, piece: RecoveryPiece): string {
  return sealJson(decodeBoxPublicKey(publicKey), piece, pieceContext(piece.planId, piece.epoch, piece.holderId));
}

export function openPieceWithVault(pair: BoxKeyPair, ref: PieceRef): RecoveryPiece {
  return cleanPiece(openSealedJson<RecoveryPiece>(pair, ref.sealed, pieceContext(ref.planId, ref.epoch, ref.holderId)), ref);
}

// ---------------------------------------------------------------- a person without a vault: a link and a code

/** Crockford base32: no I, L, O or U, so a code is easy to read out and type. */
const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_CHARS = 20;
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, dkLen: 32 } as const;

/** Twenty characters, 100 random bits, shown as XXXXX-XXXXX-XXXXX-XXXXX. */
export function newRecoveryCode(): string {
  const bytes = randomBytes(CODE_CHARS);
  let out = "";
  // 256 is a multiple of 32, so the low five bits of a random byte are uniform.
  for (const b of bytes) out += B32[b & 31];
  return out.match(/.{5}/g)!.join("-");
}

/** Accepts what a person types: any case, spaces or dashes, and the letters people confuse with digits. */
export function normalizeRecoveryCode(input: string): string | null {
  const clean = input
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/[IL]/g, "1")
    .replace(/O/g, "0");
  if (!new RegExp(`^[0-9A-HJKMNP-TV-Z]{${CODE_CHARS}}$`).test(clean)) return null;
  return clean.match(/.{5}/g)!.join("-");
}

/** The key a code gives for one person, stretched with scrypt so a guess costs work. */
export async function recoveryCodeKey(code: string, holderId: string): Promise<Uint8Array> {
  const clean = normalizeRecoveryCode(code);
  if (!clean) throw new RecoveryError("That is not a recovery code. It has 20 letters and digits.", "wrong_code");
  return scryptAsync(utf8(clean), utf8(`sigil-recovery-code:v1:${holderId}`), SCRYPT);
}

/** What the person shows the server in place of a sign-in. The server keeps only its SHA-256. */
export async function recoveryCodeAuth(codeKey: Uint8Array): Promise<string> {
  return toBase64Url(await hkdf(codeKey, "sigil:recovery-code:auth"));
}

async function codeSealKey(codeKey: Uint8Array): Promise<CryptoKey> {
  return importKey(await hkdf(codeKey, "sigil:recovery-code:seal"));
}

export async function sealPieceToCode(codeKey: Uint8Array, piece: RecoveryPiece): Promise<string> {
  return encryptJson(await codeSealKey(codeKey), piece, AAD.recoveryPiece(piece.planId, piece.epoch, piece.holderId));
}

export async function openPieceWithCode(codeKey: Uint8Array, ref: PieceRef): Promise<RecoveryPiece> {
  return cleanPiece(await decryptJson<RecoveryPiece>(await codeSealKey(codeKey), ref.sealed, AAD.recoveryPiece(ref.planId, ref.epoch, ref.holderId)), ref);
}

/** The link a person without a vault keeps. It names their piece and opens nothing without the code. */
export function formatHolderLink(origin: string, holderId: string): string {
  return `${origin.replace(/\/$/, "")}/recover/help#hold=${holderId}`;
}

/** The holder id from a link, from the part after the #, or typed on its own. */
export function parseHolderLink(text: string): string {
  const t = text.trim();
  const m = /hold=([A-Za-z0-9_-]{8,64})/.exec(t);
  if (m) return m[1];
  if (ID.test(t)) return t;
  throw new RecoveryError("That link is incomplete. Copy all of it, with the part after the #.", "invalid");
}

// ---------------------------------------------------------------- a request from a new device

export const REQUEST_CODE_PREFIX = "sigil_recover";

export interface NewRecoveryRequest {
  id: string;
  pair: BoxKeyPair;
  publicKey: string;
  /** Only the new device holds it; it lets that device, and only it, read what came back. */
  pollSecret: string;
  code: string;
}

function requestCheck(requestId: string, publicKey: string): string {
  return toBase64Url(sha256(utf8(`sigil-recovery-request:v1:${requestId}:${publicKey}`)).slice(0, 4));
}

/**
 * What the owner hands to the people they named: the request and the new
 * device's one-time public key, with a short check against copying errors. It
 * goes from person to person, so the server cannot put a key of its own in it.
 */
export function formatRequestCode(requestId: string, publicKey: string): string {
  return `${REQUEST_CODE_PREFIX}.${requestId}.${publicKey}.${requestCheck(requestId, publicKey)}`;
}

export function parseRequestCode(code: string): { requestId: string; publicKey: string } {
  const parts = code.trim().split(".");
  if (parts.length !== 4 || parts[0] !== REQUEST_CODE_PREFIX) throw new RecoveryError("That is not a recovery request. It starts with sigil_recover.", "invalid");
  if (!ID.test(parts[1]) || !isBoxPublicKey(parts[2]) || parts[3] !== requestCheck(parts[1], parts[2])) {
    throw new RecoveryError("That recovery request is damaged. Ask for it again and copy all of it.", "invalid");
  }
  return { requestId: parts[1], publicKey: parts[2] };
}

export function newRecoveryRequest(): NewRecoveryRequest {
  const pair = newBoxKeyPair();
  const publicKey = encodeBoxPublicKey(pair.publicKey);
  const id = randomId();
  return { id, pair, publicKey, pollSecret: toBase64Url(randomBytes(32)), code: formatRequestCode(id, publicKey) };
}

/** Five groups of four the owner and a trusted person read to each other before a piece is sent. */
export function requestFingerprint(publicKey: string): string {
  const hex = toHex(sha256(utf8(`sigil-recovery-fingerprint:${publicKey}`))).slice(0, 20).toUpperCase();
  return hex.match(/.{4}/g)!.join(" ");
}

function returnContext(requestId: string, planId: string, epoch: number, holderId: string): string {
  return `recovery-return:${requestId}:${planId}:${epoch}:${holderId}`;
}

/** A trusted person's yes: their piece, sealed again to the new device's key and to this request alone. */
export function returnPiece(piece: RecoveryPiece, requestId: string, requestPublicKey: string): string {
  return sealJson(decodeBoxPublicKey(requestPublicKey), piece, returnContext(requestId, piece.planId, piece.epoch, piece.holderId));
}

export function openReturnedPiece(pair: BoxKeyPair, requestId: string, ref: PieceRef): RecoveryPiece {
  return cleanPiece(openSealedJson<RecoveryPiece>(pair, ref.sealed, returnContext(requestId, ref.planId, ref.epoch, ref.holderId)), ref);
}

export interface Rebuilt extends Combined {
  planId: string;
  epoch: number;
  threshold: number;
  total: number;
  owner: string;
}

function dealKey(p: RecoveryPiece): string {
  const ids = Object.keys(p.commitments).sort();
  return [p.planId, p.epoch, p.threshold, p.check, ...ids.map((id) => `${id}=${p.commitments[id]}`)].join("|");
}

/**
 * On the new device: opens what came back, keeps the pieces that agree on one
 * deal (the same vault, epoch, threshold and commitments), leaves out any
 * that was changed, and rebuilds the secret when enough are left.
 */
export async function rebuildFromReturns(pair: BoxKeyPair, requestId: string, returns: PieceRef[]): Promise<Rebuilt> {
  const groups = new Map<string, RecoveryPiece[]>();
  const unreadable: string[] = [];
  for (const r of returns) {
    try {
      const piece = openReturnedPiece(pair, requestId, r);
      const key = dealKey(piece);
      const g = groups.get(key) ?? [];
      if (!g.some((x) => x.holderId === piece.holderId)) g.push(piece);
      groups.set(key, g);
    } catch {
      unreadable.push(r.holderId);
    }
  }
  const best = [...groups.values()].sort((a, b) => b.length - a.length)[0];
  if (!best) throw new RecoveryError("No piece has come back yet.", "too_few", 0, null);
  const first = best[0];
  const combined = await combineRecoveryPieces(
    best.map((p) => ({ holderId: p.holderId, share: fromBase64Url(p.share) })),
    { planId: first.planId, epoch: first.epoch, threshold: first.threshold, check: first.check, commitments: first.commitments },
  );
  const others = [...groups.values()].filter((g) => g !== best).flatMap((g) => g.map((p) => p.holderId));
  return {
    ...combined,
    rejected: [...new Set([...combined.rejected, ...unreadable, ...others])].filter((id) => !combined.used.includes(id)),
    planId: first.planId,
    epoch: first.epoch,
    threshold: first.threshold,
    total: first.total,
    owner: first.owner,
  };
}

// ---------------------------------------------------------------- the owner's record and a deal

export interface RecoveryHolder {
  id: string;
  /** What the owner calls them. */
  label: string;
  kind: "vault" | "code";
  /** For a vault: its public key, as the owner entered it. */
  publicKey: string | null;
  /** For a code: the key the code gives, base64url. It lets the owner deal again without a new code. */
  codeKey: string | null;
}

export interface RecoveryOwnerRecord {
  v: 1;
  epoch: number;
  owner: string;
  threshold: number;
  holders: RecoveryHolder[];
}

function cleanHolder(h: RecoveryHolder): RecoveryHolder {
  const kind = h.kind === "code" ? "code" : "vault";
  let codeKey: string | null = null;
  if (kind === "code" && typeof h.codeKey === "string") {
    try {
      if (fromBase64Url(h.codeKey).length === 32) codeKey = h.codeKey;
    } catch {
      codeKey = null;
    }
  }
  return { id: String(h.id), label: String(h.label ?? "").slice(0, 80), kind, publicKey: kind === "vault" && isBoxPublicKey(h.publicKey) ? h.publicKey : null, codeKey };
}

export async function sealRecoveryRecord(vaultKey: CryptoKey, planId: string, r: RecoveryOwnerRecord): Promise<string> {
  return encryptJson(vaultKey, r, AAD.recoveryOwner(planId));
}

export async function openRecoveryRecord(vaultKey: CryptoKey, planId: string, envelope: string): Promise<RecoveryOwnerRecord> {
  const r = await decryptJson<RecoveryOwnerRecord>(vaultKey, envelope, AAD.recoveryOwner(planId));
  return {
    v: 1,
    epoch: Number(r.epoch) || 0,
    owner: String(r.owner ?? "").slice(0, 80),
    threshold: Number(r.threshold) || RECOVERY_THRESHOLD,
    holders: (Array.isArray(r.holders) ? r.holders : []).map(cleanHolder),
  };
}

export interface RecoveryDealInput {
  planId: string;
  /** One more than the last deal's epoch. */
  epoch: number;
  owner: string;
  threshold: number;
  holders: RecoveryHolder[];
  /** The vault key, as bytes: it goes into the recovery slot. */
  vaultKey: Uint8Array;
}

export interface DealtHolder {
  id: string;
  kind: "vault" | "code";
  publicKey: string | null;
  /** For a code: the token the person shows the server. The server keeps its hash. */
  auth: string | null;
  sealed: string;
}

export interface RecoveryDeal {
  id: string;
  epoch: number;
  threshold: number;
  check: string;
  lookupId: string;
  authToken: string;
  wrappedKey: string;
  ownerBox: string;
  commitments: Record<string, string>;
  holders: DealtHolder[];
}

/**
 * Makes a new recovery secret and everything dealt from it. Called for the
 * first deal and for every change, so a piece from an earlier deal fits nothing.
 */
export async function dealRecovery(input: RecoveryDealInput): Promise<RecoveryDeal> {
  const holders = input.holders.map(cleanHolder);
  checkRecoveryShape(holders.length, input.threshold);
  if (!Number.isInteger(input.epoch) || input.epoch < 1) throw new RecoveryError("A deal has an epoch of one or more.", "invalid");
  if (new Set(holders.map((h) => h.id)).size !== holders.length || holders.some((h) => !ID.test(h.id))) throw new RecoveryError("A person is listed twice.", "invalid");
  const keys = holders.filter((h) => h.kind === "vault").map((h) => h.publicKey);
  if (keys.some((k) => !k)) throw new RecoveryError("A person's vault code is missing.", "invalid");
  if (new Set(keys).size !== keys.length) throw new RecoveryError("Two people have the same vault.", "invalid");
  if (holders.some((h) => h.kind === "code" && !h.codeKey)) throw new RecoveryError("A person's code is missing.", "invalid");
  const owner = input.owner.trim().slice(0, 80) || "The owner";

  const secret = newRecoverySecret();
  const shares = await splitRecoverySecret(secret, holders.length, input.threshold);
  const check = recoveryCheck(secret, input.planId, input.epoch);
  const commitments: Record<string, string> = {};
  holders.forEach((h, i) => (commitments[h.id] = pieceCommitment(input.planId, input.epoch, h.id, shares[i])));

  const dealt: DealtHolder[] = [];
  for (const [i, h] of holders.entries()) {
    const piece: RecoveryPiece = {
      v: 1,
      planId: input.planId,
      epoch: input.epoch,
      holderId: h.id,
      share: toBase64Url(shares[i]),
      threshold: input.threshold,
      total: holders.length,
      check,
      commitments,
      owner,
      label: h.label,
    };
    if (h.kind === "vault") {
      dealt.push({ id: h.id, kind: "vault", publicKey: h.publicKey, auth: null, sealed: sealPieceToVault(h.publicKey!, piece) });
    } else {
      const codeKey = fromBase64Url(h.codeKey!);
      dealt.push({ id: h.id, kind: "code", publicKey: null, auth: await recoveryCodeAuth(codeKey), sealed: await sealPieceToCode(codeKey, piece) });
    }
  }

  const keysOf = await recoveryKeys(secret, input.planId, input.epoch);
  const wrappedKey = await wrapForRecovery(keysOf.kek, input.vaultKey, input.planId, input.epoch);
  const ownerBox = await sealRecoveryRecord(await importKey(input.vaultKey), input.planId, { v: 1, epoch: input.epoch, owner, threshold: input.threshold, holders });
  secret.fill(0);
  for (const s of shares) s.fill(0);
  keysOf.kek.fill(0);
  return { id: input.planId, epoch: input.epoch, threshold: input.threshold, check, lookupId: keysOf.lookupId, authToken: keysOf.authToken, wrappedKey, ownerBox, commitments, holders: dealt };
}

export function newHolderId(): string {
  return randomId();
}
