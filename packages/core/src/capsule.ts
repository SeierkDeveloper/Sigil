// Time capsules: memories and a message that open on a date, at an age, or on
// an event the owner defines. For the owner or for people the owner chooses.
//
// On the owner's device:
//
//   capsule key K   32 random bytes, made for one capsule and kept nowhere in
//                   readable form: not in the owner's vault, not on the node.
//   content         the message and copies of the chosen memories, AES-256-GCM
//                   under a key derived from K. One envelope for everyone the
//                   capsule is for.
//   note            per person the capsule is for, sealed to their vault public
//                   key (box.ts) and readable at once: who it is from, what is
//                   written on the outside and when it opens. Nothing that
//                   opens anything.
//
// What holds K until the capsule opens depends on the lock:
//
//   time            (a date, or an age the device turned into a date) K is
//                   sealed to each person's vault public key, and the node
//                   keeps that box back until its clock passes the date.
//   legacy          the same box, kept back until the owner's legacy plan is
//                   released (legacy.ts: the whole period without a sign of
//                   the owner, then enough trusted people combining shares).
//   people          K is split with Shamir's secret sharing among the people
//                   the owner asks to confirm the event. Each share is sealed
//                   to one confirmer. A confirmer who says the event happened
//                   opens their share and seals it again to every person the
//                   capsule is for. With enough of them the capsule opens in
//                   that person's browser; with fewer nothing does, whatever
//                   the node does.
//
// The node stores sealed boxes, one envelope, public keys, the date and
// counts. It never holds K, a share or the content in readable form.

import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { combine, split } from "shamir-secret-sharing";
import { decodeBoxPublicKey, isBoxPublicKey, openSealedJson, sealJson, type BoxKeyPair } from "./box";
import { DecryptError, decryptJson, encryptJson, hkdf, importKey, randomBytes, randomId } from "./crypto";
import { equalBytes, fromBase64Url, toBase64Url, toHex, utf8 } from "./encoding";
import { AAD } from "./keys";

export const MAX_CAPSULE_PEOPLE = 12;
export const MAX_CAPSULE_CONFIRMERS = 9;
export const MAX_CAPSULE_TITLE = 120;
export const MAX_CAPSULE_MESSAGE = 20_000;
export const MAX_CAPSULE_MEMORIES = 40;
/** The longest a copied memory's text may be; longer ones are cut and marked. */
export const MAX_CAPSULE_MEMORY_BODY = 20_000;
export const MAX_CAPSULE_EVENT = 280;
export const MAX_CAPSULE_AGE = 120;
/** A capsule opens within a hundred years of being sealed. */
export const MAX_CAPSULE_YEARS = 100;

export class CapsuleError extends Error {
  constructor(
    message: string,
    public code: string,
  ) {
    super(message);
    this.name = "CapsuleError";
  }
}

// ---------------------------------------------------------------- when it opens

/** What the node is told about a capsule's lock. An age is a date to the node; the birth date stays sealed. */
export type CapsuleLock = "time" | "legacy" | "people";

export type CapsuleTrigger =
  /** On a date and time the owner picks. */
  | { kind: "date"; opensAt: string }
  /** The day someone reaches an age. `who` is how the owner names them; `born` is the date the owner set (YYYY-MM-DD). */
  | { kind: "age"; who: string; born: string; age: number; opensAt: string }
  /** When the owner's legacy plan is released. */
  | { kind: "legacy" }
  /** When enough of the people the owner asked say the event happened. */
  | { kind: "people"; event: string; threshold: number };

export function lockOf(t: CapsuleTrigger): CapsuleLock {
  return t.kind === "date" || t.kind === "age" ? "time" : t.kind;
}

const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseDay(day: string): { y: number; m: number; d: number } {
  const m = DAY_PATTERN.exec(String(day ?? "").trim());
  if (!m) throw new CapsuleError("Give the date of birth as a full date.", "invalid");
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (y < 1900 || probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) throw new CapsuleError("That date of birth does not exist.", "invalid");
  return { y, m: mo, d };
}

/**
 * The start of the day someone born on `born` reaches `age`, in the time zone
 * of the device that seals the capsule. Someone born on 29 February reaches an
 * age on 1 March in a year without one.
 */
export function ageOpensAt(born: string, age: number): string {
  const { y, m, d } = parseDay(born);
  if (!Number.isInteger(age) || age < 1 || age > MAX_CAPSULE_AGE) throw new CapsuleError(`The age is 1 to ${MAX_CAPSULE_AGE}.`, "invalid");
  // The Date constructor rolls 29 February over to 1 March by itself when the year has none.
  return new Date(y + age, m - 1, d, 0, 0, 0, 0).toISOString();
}

/** Checks a trigger and returns it in the form that is sealed. Throws CapsuleError with words for the owner. */
export function cleanTrigger(t: CapsuleTrigger, opts: { now?: number; confirmers?: number } = {}): CapsuleTrigger {
  const now = opts.now ?? Date.now();
  const latest = now + MAX_CAPSULE_YEARS * 366 * 86_400_000;
  const inWindow = (iso: string, what: string): string => {
    const at = Date.parse(iso);
    if (!Number.isFinite(at)) throw new CapsuleError(`Choose ${what}.`, "invalid");
    if (at <= now) throw new CapsuleError(what === "a date" ? "That date has already passed. Choose one that is still to come." : "That birthday has already passed. Choose an age still to come.", "past");
    if (at > latest) throw new CapsuleError(`A capsule opens within ${MAX_CAPSULE_YEARS} years.`, "too_far");
    return new Date(at).toISOString();
  };
  if (t?.kind === "date") return { kind: "date", opensAt: inWindow(t.opensAt, "a date") };
  if (t?.kind === "age") {
    const who = String(t.who ?? "").trim().slice(0, 80);
    if (!who) throw new CapsuleError("Say whose age it is.", "invalid");
    const opensAt = ageOpensAt(t.born, Number(t.age));
    return { kind: "age", who, born: String(t.born).trim(), age: Number(t.age), opensAt: inWindow(opensAt, "an age") };
  }
  if (t?.kind === "legacy") return { kind: "legacy" };
  if (t?.kind === "people") {
    const event = String(t.event ?? "").trim().slice(0, MAX_CAPSULE_EVENT);
    if (!event) throw new CapsuleError("Say what has to happen, in words the people you ask will understand.", "invalid");
    const n = opts.confirmers ?? 0;
    if (n < 1) throw new CapsuleError("Add at least one person to confirm the event.", "invalid");
    const threshold = Number(t.threshold);
    if (!Number.isInteger(threshold) || threshold < 1 || threshold > n) throw new CapsuleError(`The number of people needed must be between 1 and ${n}.`, "invalid");
    return { kind: "people", event, threshold };
  }
  throw new CapsuleError("Choose when the capsule opens.", "invalid");
}

// ---------------------------------------------------------------- the key and what it proves

export function newCapsuleKey(): Uint8Array {
  return randomBytes(32);
}

/** Tells whether a key is this capsule's key, and says nothing about the key. */
export function capsuleCheck(key: Uint8Array, capsuleId: string): string {
  return toHex(hmac(sha256, key, utf8(`sigil-capsule-check:v1:${capsuleId}`)));
}

/**
 * What a person shows the node when they open a capsule: a value only the
 * capsule key gives. The node keeps only its hash, so an opening is written to
 * the owner's read log only when the capsule was really opened.
 */
export function capsuleOpenProof(key: Uint8Array, capsuleId: string): string {
  return toHex(hmac(sha256, key, utf8(`sigil-capsule-open:v1:${capsuleId}`)));
}

export function capsuleOpenHash(proof: string): string {
  return toHex(sha256(utf8(proof)));
}

/** A share's commitment: the person who combines shares leaves out one that was changed on the way. */
export function capsuleShareCommitment(capsuleId: string, confirmerId: string, share: Uint8Array): string {
  return toHex(sha256(utf8(`sigil-capsule-share:v1:${capsuleId}:${confirmerId}:${toBase64Url(share)}`)));
}

// ---------------------------------------------------------------- what is inside

export interface CapsuleMemory {
  title: string;
  body: string;
  /** The folder it was copied from, by name. */
  folder: string;
  /** When the memory was last written, as the owner's vault had it. */
  writtenAt: string;
}

export interface CapsuleContent {
  v: 1;
  capsuleId: string;
  owner: string;
  title: string;
  message: string;
  memories: CapsuleMemory[];
  /** When the owner's device sealed it. */
  sealedAt: string;
}

async function contentKey(key: Uint8Array, capsuleId: string): Promise<CryptoKey> {
  return importKey(await hkdf(key, `sigil:capsule-content:${capsuleId}`));
}

function cleanContent(c: CapsuleContent, capsuleId: string): CapsuleContent {
  return {
    v: 1,
    capsuleId,
    owner: String(c.owner ?? "").slice(0, 80),
    title: String(c.title ?? "").slice(0, MAX_CAPSULE_TITLE),
    message: String(c.message ?? "").slice(0, MAX_CAPSULE_MESSAGE),
    memories: (Array.isArray(c.memories) ? c.memories : []).slice(0, MAX_CAPSULE_MEMORIES).map((m) => ({
      title: String(m?.title ?? "").slice(0, 300),
      body: String(m?.body ?? "").slice(0, MAX_CAPSULE_MEMORY_BODY + 40),
      folder: String(m?.folder ?? "").slice(0, 120),
      writtenAt: typeof m?.writtenAt === "string" && !Number.isNaN(Date.parse(m.writtenAt)) ? new Date(m.writtenAt).toISOString() : "",
    })),
    sealedAt: typeof c.sealedAt === "string" && !Number.isNaN(Date.parse(c.sealedAt)) ? new Date(c.sealedAt).toISOString() : "",
  };
}

export async function sealCapsuleContent(key: Uint8Array, content: CapsuleContent): Promise<string> {
  return encryptJson(await contentKey(key, content.capsuleId), content, AAD.capsuleContent(content.capsuleId));
}

export async function openCapsuleContent(key: Uint8Array, capsuleId: string, envelope: string): Promise<CapsuleContent> {
  const c = await decryptJson<CapsuleContent>(await contentKey(key, capsuleId), envelope, AAD.capsuleContent(capsuleId));
  if (c.capsuleId !== capsuleId) throw new DecryptError("This content belongs to another capsule.");
  return cleanContent(c, capsuleId);
}

// ---------------------------------------------------------------- the people

export interface CapsulePerson {
  id: string;
  /** What the owner calls them. */
  label: string;
  publicKey: string;
}

export interface CapsuleRecipient extends CapsulePerson {
  /** True for the owner's own vault: a capsule to yourself. */
  self: boolean;
}

/** Readable at once by a person the capsule is for: the outside of the capsule. */
export interface CapsuleNote {
  v: 1;
  capsuleId: string;
  owner: string;
  /** What the owner calls this person. */
  label: string;
  self: boolean;
  title: string;
  /** When it opens, as the owner set it. The birth date behind an age is left out. */
  opens:
    | { kind: "date"; opensAt: string }
    | { kind: "age"; who: string; age: number; opensAt: string }
    | { kind: "legacy" }
    | { kind: "people"; event: string; threshold: number; confirmers: { id: string; label: string; commitment: string }[] };
  message: boolean;
  memories: number;
  sealedAt: string;
}

function noteContext(capsuleId: string, recipientId: string): string {
  return `capsule-note:${capsuleId}:${recipientId}`;
}

export function sealCapsuleNote(publicKey: string, recipientId: string, note: CapsuleNote): string {
  return sealJson(decodeBoxPublicKey(publicKey), note, noteContext(note.capsuleId, recipientId));
}

export function openCapsuleNote(pair: BoxKeyPair, ref: { capsuleId: string; recipientId: string; sealed: string }): CapsuleNote {
  const n = openSealedJson<CapsuleNote>(pair, ref.sealed, noteContext(ref.capsuleId, ref.recipientId));
  if (n.capsuleId !== ref.capsuleId) throw new DecryptError("This note belongs to another capsule.");
  const o = (n.opens ?? {}) as CapsuleNote["opens"];
  const iso = (v: unknown) => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : "");
  let opens: CapsuleNote["opens"];
  if (o.kind === "date") opens = { kind: "date", opensAt: iso(o.opensAt) };
  else if (o.kind === "age") opens = { kind: "age", who: String(o.who ?? "").slice(0, 80), age: Number(o.age) || 0, opensAt: iso(o.opensAt) };
  else if (o.kind === "people") {
    opens = {
      kind: "people",
      event: String(o.event ?? "").slice(0, MAX_CAPSULE_EVENT),
      threshold: Number(o.threshold) || 1,
      confirmers: (Array.isArray(o.confirmers) ? o.confirmers : [])
        .filter((c) => c && typeof c.id === "string" && /^[0-9a-f]{64}$/.test(String(c.commitment)))
        .slice(0, MAX_CAPSULE_CONFIRMERS)
        .map((c) => ({ id: c.id, label: String(c.label ?? "").slice(0, 80), commitment: c.commitment })),
    };
  } else opens = { kind: "legacy" };
  return {
    v: 1,
    capsuleId: ref.capsuleId,
    owner: String(n.owner ?? "").slice(0, 80),
    label: String(n.label ?? "").slice(0, 80),
    self: n.self === true,
    title: String(n.title ?? "").slice(0, MAX_CAPSULE_TITLE),
    opens,
    message: n.message === true,
    memories: Math.max(0, Math.min(MAX_CAPSULE_MEMORIES, Number(n.memories) || 0)),
    sealedAt: iso(n.sealedAt),
  };
}

// ---------------------------------------------------------------- the key, kept back by the node

/** The capsule key for one person, for the locks the node keeps: a date, an age, the legacy plan. */
export interface CapsuleKeyBox {
  v: 1;
  capsuleId: string;
  recipientId: string;
  /** The capsule key, base64url. */
  key: string;
  check: string;
}

function keyContext(capsuleId: string, recipientId: string): string {
  return `capsule-key:${capsuleId}:${recipientId}`;
}

export function sealCapsuleKey(publicKey: string, capsuleId: string, recipientId: string, key: Uint8Array): string {
  const box: CapsuleKeyBox = { v: 1, capsuleId, recipientId, key: toBase64Url(key), check: capsuleCheck(key, capsuleId) };
  return sealJson(decodeBoxPublicKey(publicKey), box, keyContext(capsuleId, recipientId));
}

export function openCapsuleKey(pair: BoxKeyPair, ref: { capsuleId: string; recipientId: string; sealed: string }): Uint8Array {
  const box = openSealedJson<CapsuleKeyBox>(pair, ref.sealed, keyContext(ref.capsuleId, ref.recipientId));
  if (box.capsuleId !== ref.capsuleId || box.recipientId !== ref.recipientId) throw new DecryptError("This key belongs to another capsule.");
  const key = fromBase64Url(String(box.key ?? ""));
  if (key.length !== 32 || capsuleCheck(key, ref.capsuleId) !== box.check) throw new DecryptError("This capsule key is damaged.");
  return key;
}

// ---------------------------------------------------------------- the key, held by the people who confirm

/** Splits the capsule key into n shares, any k of which give it back. With k = 1 every share is the key itself. */
export async function splitCapsuleKey(key: Uint8Array, n: number, k: number): Promise<Uint8Array[]> {
  if (key.length !== 32) throw new Error("A capsule key is 32 bytes.");
  if (!Number.isInteger(n) || n < 1 || n > MAX_CAPSULE_CONFIRMERS) throw new CapsuleError(`An event is confirmed by 1 to ${MAX_CAPSULE_CONFIRMERS} people.`, "invalid");
  if (!Number.isInteger(k) || k < 1 || k > n) throw new CapsuleError(`The number of people needed must be between 1 and ${n}.`, "invalid");
  if (k === 1) return Array.from({ length: n }, () => key.slice());
  return split(key, n, k);
}

/** What a person asked to confirm holds: their share and who it goes to when they say yes. */
export interface CapsuleSharePayload {
  v: 1;
  capsuleId: string;
  confirmerId: string;
  /** What the owner calls this person. */
  label: string;
  owner: string;
  /** What has to have happened, in the owner's words. */
  event: string;
  /** The Shamir share, base64url. */
  share: string;
  threshold: number;
  total: number;
  /** Everyone the capsule is for, with the keys the owner sealed to. A share is sealed on only to these keys. */
  recipients: CapsulePerson[];
}

function shareContext(capsuleId: string, confirmerId: string): string {
  return `capsule-share:${capsuleId}:${confirmerId}`;
}

export function sealCapsuleShare(publicKey: string, p: CapsuleSharePayload): string {
  return sealJson(decodeBoxPublicKey(publicKey), p, shareContext(p.capsuleId, p.confirmerId));
}

export function openCapsuleShare(pair: BoxKeyPair, ref: { capsuleId: string; confirmerId: string; sealed: string }): { payload: CapsuleSharePayload; share: Uint8Array } {
  const p = openSealedJson<CapsuleSharePayload>(pair, ref.sealed, shareContext(ref.capsuleId, ref.confirmerId));
  if (p.capsuleId !== ref.capsuleId || p.confirmerId !== ref.confirmerId) throw new DecryptError("This share belongs to another capsule.");
  const recipients = (Array.isArray(p.recipients) ? p.recipients : [])
    .filter((r) => r && typeof r.id === "string" && isBoxPublicKey(r.publicKey))
    .slice(0, MAX_CAPSULE_PEOPLE)
    .map((r) => ({ id: r.id, label: String(r.label ?? "").slice(0, 80), publicKey: r.publicKey }));
  const total = Number(p.total);
  const threshold = Number(p.threshold);
  if (recipients.length === 0 || !Number.isInteger(threshold) || threshold < 1 || !Number.isInteger(total) || threshold > total) throw new DecryptError("This share is damaged.");
  const share = fromBase64Url(String(p.share ?? ""));
  return {
    payload: { v: 1, capsuleId: ref.capsuleId, confirmerId: ref.confirmerId, label: String(p.label ?? "").slice(0, 80), owner: String(p.owner ?? "").slice(0, 80), event: String(p.event ?? "").slice(0, MAX_CAPSULE_EVENT), share: toBase64Url(share), threshold, total, recipients },
    share,
  };
}

export interface CapsulePass {
  v: 1;
  capsuleId: string;
  from: string;
  to: string;
  share: string;
}

function passContext(capsuleId: string, from: string, to: string): string {
  return `capsule-pass:${capsuleId}:${from}:${to}`;
}

/**
 * A confirmer says the event happened: their share, sealed again to every
 * person the capsule is for, with the keys from the confirmer's own share
 * payload (set by the owner, never by the node).
 */
export function confirmCapsule(mine: CapsuleSharePayload, share: Uint8Array): { to: string; sealed: string }[] {
  return mine.recipients.map((r) => {
    const pass: CapsulePass = { v: 1, capsuleId: mine.capsuleId, from: mine.confirmerId, to: r.id, share: toBase64Url(share) };
    return { to: r.id, sealed: sealJson(decodeBoxPublicKey(r.publicKey), pass, passContext(mine.capsuleId, mine.confirmerId, r.id)) };
  });
}

/**
 * Opens a share a confirmer sealed on. It has to come from a confirmer the
 * owner named in this person's note and match the commitment there, so a share
 * made up or changed on the way is refused.
 */
export function openCapsulePass(pair: BoxKeyPair, note: CapsuleNote, recipientId: string, from: string, sealed: string): Uint8Array {
  if (note.opens.kind !== "people") throw new DecryptError("This capsule is not opened by people.");
  const named = note.opens.confirmers.find((c) => c.id === from);
  if (!named) throw new DecryptError("This share is from someone the owner did not ask.");
  const p = openSealedJson<CapsulePass>(pair, sealed, passContext(note.capsuleId, from, recipientId));
  if (p.capsuleId !== note.capsuleId || p.from !== from || p.to !== recipientId) throw new DecryptError("This share belongs to another capsule.");
  const share = fromBase64Url(String(p.share ?? ""));
  if (capsuleShareCommitment(note.capsuleId, from, share) !== named.commitment) throw new DecryptError("This share was changed on the way.");
  return share;
}

/** Combines confirmers' shares in this browser. The result is checked through the content: a wrong key opens nothing. */
export async function combineCapsuleShares(shares: Uint8Array[], threshold: number): Promise<Uint8Array> {
  const unique: Uint8Array[] = [];
  for (const s of shares) if (!unique.some((u) => equalBytes(u, s))) unique.push(s);
  if (threshold === 1) {
    if (unique.length < 1 || unique[0].length !== 32) throw new CapsuleError("Nobody has confirmed yet.", "too_few");
    return unique[0];
  }
  if (unique.length < threshold) throw new CapsuleError(`This capsule needs ${threshold} people to confirm; ${unique.length} did so far.`, "too_few");
  try {
    const key = await combine(unique);
    if (key.length !== 32) throw new Error("wrong length");
    return key;
  } catch {
    throw new CapsuleError("These shares do not fit together.", "mismatch");
  }
}

// ---------------------------------------------------------------- the owner's record

/** What the owner's vault keeps about a capsule, under the vault key: its outside. Not the key and not what is inside. */
export interface CapsuleOwnerRecord {
  v: 1;
  id: string;
  owner: string;
  title: string;
  trigger: CapsuleTrigger;
  recipients: CapsuleRecipient[];
  confirmers: CapsulePerson[];
  message: boolean;
  memories: number;
  sealedAt: string;
}

export async function sealCapsuleRecord(vaultKey: CryptoKey, r: CapsuleOwnerRecord): Promise<string> {
  return encryptJson(vaultKey, r, AAD.capsuleOwner(r.id));
}

export async function openCapsuleRecord(vaultKey: CryptoKey, capsuleId: string, envelope: string): Promise<CapsuleOwnerRecord> {
  const r = await decryptJson<CapsuleOwnerRecord>(vaultKey, envelope, AAD.capsuleOwner(capsuleId));
  if (r.id !== capsuleId) throw new DecryptError("This record belongs to another capsule.");
  const person = (p: CapsulePerson) => ({ id: String(p.id), label: String(p.label ?? "").slice(0, 80), publicKey: String(p.publicKey ?? "") });
  const t = (r.trigger ?? {}) as CapsuleTrigger;
  const trigger: CapsuleTrigger =
    t.kind === "date"
      ? { kind: "date", opensAt: String(t.opensAt) }
      : t.kind === "age"
        ? { kind: "age", who: String(t.who ?? "").slice(0, 80), born: String(t.born ?? ""), age: Number(t.age) || 0, opensAt: String(t.opensAt) }
        : t.kind === "people"
          ? { kind: "people", event: String(t.event ?? "").slice(0, MAX_CAPSULE_EVENT), threshold: Number(t.threshold) || 1 }
          : { kind: "legacy" };
  return {
    v: 1,
    id: capsuleId,
    owner: String(r.owner ?? "").slice(0, 80),
    title: String(r.title ?? "").slice(0, MAX_CAPSULE_TITLE),
    trigger,
    recipients: (Array.isArray(r.recipients) ? r.recipients : []).filter((p) => p && isBoxPublicKey(p.publicKey)).map((p) => ({ ...person(p), self: p.self === true })),
    confirmers: (Array.isArray(r.confirmers) ? r.confirmers : []).filter((p) => p && isBoxPublicKey(p.publicKey)).map(person),
    message: r.message === true,
    memories: Number(r.memories) || 0,
    sealedAt: String(r.sealedAt ?? ""),
  };
}

// ---------------------------------------------------------------- sealing a capsule

export interface CapsuleInput {
  /** Left out, a new id is made. */
  id?: string;
  owner: string;
  title: string;
  message: string;
  memories: CapsuleMemory[];
  trigger: CapsuleTrigger;
  recipients: CapsuleRecipient[];
  /** The people asked to confirm, for an event confirmed by people. */
  confirmers?: CapsulePerson[];
  /** The time on the owner's device, for tests. */
  now?: number;
}

export interface SealedCapsule {
  id: string;
  lock: CapsuleLock;
  /** The date the node waits for; null for the other locks. */
  opensAt: string | null;
  /** How many confirmers are needed; null for the other locks. */
  threshold: number | null;
  /** The hash of the open proof: the node checks a person's proof against it. */
  openHash: string;
  ownerBox: string;
  content: string;
  recipients: { id: string; publicKey: string; note: string; keyBox: string | null }[];
  confirmers: { id: string; publicKey: string; share: string }[];
}

/** A memory as it goes into a capsule: a copy, cut to the longest length a capsule carries. */
export function capsuleMemory(m: { title: string; body: string; editedAt?: string }, folder: string): CapsuleMemory {
  const body = String(m.body ?? "");
  return {
    title: String(m.title ?? "").slice(0, 300),
    body: body.length > MAX_CAPSULE_MEMORY_BODY ? `${body.slice(0, MAX_CAPSULE_MEMORY_BODY)}\n[cut here when the capsule was sealed]` : body,
    folder: String(folder ?? "").slice(0, 120),
    writtenAt: m.editedAt && !Number.isNaN(Date.parse(m.editedAt)) ? new Date(m.editedAt).toISOString() : "",
  };
}

/**
 * Makes a capsule key and everything sealed with it, then forgets the key.
 * What comes back is safe to hand to the node; the owner's record says what
 * was sealed and for whom, and holds nothing that opens it.
 */
export async function sealCapsule(vaultKey: CryptoKey, input: CapsuleInput): Promise<SealedCapsule> {
  const id = input.id ?? randomId();
  const owner = input.owner.trim().slice(0, 80);
  if (!owner) throw new CapsuleError("Say your name, as the people it is for will see it.", "invalid");
  const title = input.title.trim().slice(0, MAX_CAPSULE_TITLE);
  if (!title) throw new CapsuleError("Write something on the outside of the capsule.", "invalid");
  const message = input.message.trim();
  if (message.length > MAX_CAPSULE_MESSAGE) throw new CapsuleError(`The message is longer than ${MAX_CAPSULE_MESSAGE} characters.`, "too_long");
  if (input.memories.length > MAX_CAPSULE_MEMORIES) throw new CapsuleError(`A capsule carries up to ${MAX_CAPSULE_MEMORIES} memories.`, "too_many");
  if (!message && input.memories.length === 0) throw new CapsuleError("Write a message or choose at least one memory to put in.", "empty");
  if (input.recipients.length === 0) throw new CapsuleError("Choose who the capsule is for: yourself, or someone by their vault code.", "invalid");
  if (input.recipients.length > MAX_CAPSULE_PEOPLE) throw new CapsuleError(`A capsule is for up to ${MAX_CAPSULE_PEOPLE} people.`, "too_many");
  const confirmers = input.trigger.kind === "people" ? (input.confirmers ?? []) : [];
  if (confirmers.length > MAX_CAPSULE_CONFIRMERS) throw new CapsuleError(`An event is confirmed by up to ${MAX_CAPSULE_CONFIRMERS} people.`, "too_many");
  const trigger = cleanTrigger(input.trigger, { now: input.now, confirmers: confirmers.length });
  for (const list of [input.recipients, confirmers]) {
    if (list.some((p) => !isBoxPublicKey(p.publicKey))) throw new CapsuleError("A person in the list has no usable vault key.", "invalid");
    if (new Set(list.map((p) => p.id)).size !== list.length) throw new CapsuleError("A person is listed twice.", "invalid");
    if (new Set(list.map((p) => p.publicKey)).size !== list.length) throw new CapsuleError("The same vault is listed twice.", "invalid");
  }
  const selfKeys = input.recipients.filter((r) => r.self).map((r) => r.publicKey);
  if (confirmers.some((c) => selfKeys.includes(c.publicKey))) throw new CapsuleError("You cannot confirm your own event. Ask someone else.", "own_vault");

  const sealedAt = new Date(input.now ?? Date.now()).toISOString();
  const key = newCapsuleKey();
  const content = await sealCapsuleContent(key, { v: 1, capsuleId: id, owner, title, message, memories: input.memories, sealedAt });
  const lock = lockOf(trigger);

  // For an event confirmed by people the key is split among them, and no box of the whole key exists anywhere.
  const shares = trigger.kind === "people" ? await splitCapsuleKey(key, confirmers.length, trigger.threshold) : [];
  const people: CapsulePerson[] = input.recipients.map((r) => ({ id: r.id, label: r.label.trim().slice(0, 80), publicKey: r.publicKey }));
  const sealedConfirmers = confirmers.map((c, i) => ({
    id: c.id,
    publicKey: c.publicKey,
    share: sealCapsuleShare(c.publicKey, {
      v: 1,
      capsuleId: id,
      confirmerId: c.id,
      label: c.label.trim().slice(0, 80),
      owner,
      event: trigger.kind === "people" ? trigger.event : "",
      share: toBase64Url(shares[i]),
      threshold: trigger.kind === "people" ? trigger.threshold : 1,
      total: confirmers.length,
      recipients: people,
    }),
  }));

  const opens: CapsuleNote["opens"] =
    trigger.kind === "date"
      ? { kind: "date", opensAt: trigger.opensAt }
      : trigger.kind === "age"
        ? { kind: "age", who: trigger.who, age: trigger.age, opensAt: trigger.opensAt }
        : trigger.kind === "people"
          ? { kind: "people", event: trigger.event, threshold: trigger.threshold, confirmers: confirmers.map((c, i) => ({ id: c.id, label: c.label.trim().slice(0, 80), commitment: capsuleShareCommitment(id, c.id, shares[i]) })) }
          : { kind: "legacy" };

  const recipients = input.recipients.map((r) => ({
    id: r.id,
    publicKey: r.publicKey,
    note: sealCapsuleNote(r.publicKey, r.id, { v: 1, capsuleId: id, owner, label: r.label.trim().slice(0, 80), self: r.self, title, opens, message: message.length > 0, memories: input.memories.length, sealedAt }),
    keyBox: lock === "people" ? null : sealCapsuleKey(r.publicKey, id, r.id, key),
  }));

  const ownerBox = await sealCapsuleRecord(vaultKey, {
    v: 1,
    id,
    owner,
    title,
    trigger,
    recipients: input.recipients.map((r) => ({ id: r.id, label: r.label.trim().slice(0, 80), publicKey: r.publicKey, self: r.self })),
    confirmers: confirmers.map((c) => ({ id: c.id, label: c.label.trim().slice(0, 80), publicKey: c.publicKey })),
    message: message.length > 0,
    memories: input.memories.length,
    sealedAt,
  });
  const openHash = capsuleOpenHash(capsuleOpenProof(key, id));
  key.fill(0);
  for (const s of shares) s.fill(0);
  return {
    id,
    lock,
    opensAt: trigger.kind === "date" || trigger.kind === "age" ? trigger.opensAt : null,
    threshold: trigger.kind === "people" ? trigger.threshold : null,
    openHash,
    ownerBox,
    content,
    recipients,
    confirmers: sealedConfirmers,
  };
}

// ---------------------------------------------------------------- after it opened

/** What a person keeps in their own vault once they opened a capsule: its content, under their vault key. */
export interface CapsuleKept {
  v: 1;
  capsuleId: string;
  content: CapsuleContent;
  openedAt: string;
}

export async function sealCapsuleKept(vaultKey: CryptoKey, kept: CapsuleKept): Promise<string> {
  return encryptJson(vaultKey, kept, AAD.capsuleKept(kept.capsuleId));
}

export async function openCapsuleKept(vaultKey: CryptoKey, capsuleId: string, envelope: string): Promise<CapsuleKept> {
  const k = await decryptJson<CapsuleKept>(vaultKey, envelope, AAD.capsuleKept(capsuleId));
  if (k.capsuleId !== capsuleId) throw new DecryptError("This record belongs to another capsule.");
  return { v: 1, capsuleId, content: cleanContent(k.content, capsuleId), openedAt: typeof k.openedAt === "string" && !Number.isNaN(Date.parse(k.openedAt)) ? new Date(k.openedAt).toISOString() : "" };
}

export function newCapsulePersonId(): string {
  return randomId();
}
