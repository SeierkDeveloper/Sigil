// Direct sync: a vault's own devices exchange changes with each other.
//
// Two devices of one vault that are open on the same network connect over a
// WebRTC data channel and send each other the changes the other lacks. The
// node carries only the introduction (the two session descriptions), sealed
// with a key made from the vault key, so it cannot read or change it. When the
// node cannot be reached, the same two sealed texts travel as a code from one
// screen to the other.
//
// This file holds what can be checked without a browser:
//
//   the device list   each device that syncs directly has an Ed25519 key. Its
//                     entry is sealed with the vault key, so a node cannot add
//                     a device of its own.
//   the introduction  sealed with the vault key (proof of holding this vault),
//                     signed with the device key (proof of being that device),
//                     and carrying the DTLS fingerprints of the connection it
//                     describes. The browser refuses a connection whose
//                     certificate does not match those fingerprints, so
//                     whoever carries the introduction cannot sit in the
//                     middle.
//   the hello         once the channel is open, each side signs a hash of both
//                     introductions, so a recorded one cannot be played again.
//   the changes       one memory saved or deleted, as the ciphertext the node
//                     would store, with the versions it was built on.
//   the rules         what happens when two devices changed the same memory.
//   the limits        sizes, counts and times for everything a peer can send.
//
// A change carries the versions it was built on, so the rules follow what was
// built on what, and never the clocks alone: a device whose clock is wrong
// cannot take a newer version back to an older one.

import { ed25519 } from "@noble/curves/ed25519.js";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { deflateSync, inflateSync } from "fflate";
import { DecryptError, decryptJson, encryptJson, hkdf, isEnvelope, randomBytes, randomId } from "./crypto";
import { fromBase64Url, fromUtf8, toBase64Url, toHex, utf8 } from "./encoding";
import type { Memory, StoredMemory } from "./vault";

// ---------------------------------------------------------------- limits

export const DIRECT_LIMITS = {
  /** How long the node keeps an introduction, and how long a device waits for the answer to its own. */
  introSeconds: 120,
  /** One sealed introduction, as text. */
  introBytes: 12 * 1024,
  /** One session description inside it. */
  sdpBytes: 6 * 1024,
  /** A connection that is not open after this long is given up, quietly. */
  connectMs: 12_000,
  /** The hello has to arrive this soon after the channel opens. */
  helloMs: 10_000,
  /** A channel with nothing heard for this long is closed. */
  idleMs: 75_000,
  /** One message on the channel. Larger changes travel in parts. */
  frameBytes: 60 * 1024,
  /** One change (a memory with its picture): what the node takes for one memory. */
  opBytes: 3_100_000,
  /** Changes one device keeps while they have not reached the node. */
  waitingOps: 2000,
  waitingBytes: 64 * 1024 * 1024,
  /** Changes a peer may send in a minute. */
  opsPerMinute: 600,
  /** Messages a peer may send in a minute. */
  framesPerMinute: 6000,
  /** Change ids in one list. */
  listIds: 2000,
  /** Earlier versions a change names, newest first. */
  lineage: 16,
  /** Versions of one memory a device remembers having seen. */
  seen: 64,
  /** Versions that did not win, kept per memory. */
  keptPerMemory: 20,
  /** A device does not carry its own clock further ahead than this because of what another device sent. */
  clockAheadMs: 5 * 60_000,
  /** Devices of one vault that sync directly. */
  devices: 20,
  /** Connections one device holds at once. */
  peers: 8,
  /** Bad messages before a peer is left alone for a while. */
  strikes: 3,
  strikeMinutes: 10,
} as const;

export type DirectErrorCode =
  | "seal"
  | "form"
  | "too_large"
  | "unknown_device"
  | "removed"
  | "signature"
  | "not_for_me"
  | "self"
  | "wrong_kind"
  | "wrong_session"
  | "sdp"
  | "fingerprint"
  | "hello"
  | "frame"
  | "flood"
  | "op";

const ERROR_TEXT: Record<DirectErrorCode, string> = {
  seal: "This code was not made by a device of this vault.",
  form: "This is not a direct sync code.",
  too_large: "This is larger than direct sync allows.",
  unknown_device: "The other device is not known on this one yet. Both have to reach Sigil once after direct sync was turned on.",
  removed: "The other device was removed from this vault.",
  signature: "The other device could not prove which device it is.",
  not_for_me: "This code is for another device.",
  self: "This code was made on this same device.",
  wrong_kind: "This is the other half of the exchange. Scan it on the device that showed the first code.",
  wrong_session: "This answer belongs to another code. Start again on both devices.",
  sdp: "The connection this code describes is not one direct sync makes.",
  fingerprint: "The connection does not match the one that was introduced.",
  hello: "The other device did not prove itself on the open connection.",
  frame: "The other device sent something direct sync does not understand.",
  flood: "The other device sent more than direct sync allows.",
  op: "A change from the other device was not valid.",
};

export class DirectError extends Error {
  constructor(
    public code: DirectErrorCode,
    message?: string,
  ) {
    super(message ?? ERROR_TEXT[code]);
    this.name = "DirectError";
  }
}

const ID = /^[A-Za-z0-9_-]{8,64}$/;
const KEY = /^[A-Za-z0-9_-]{43}$/;
const SIG = /^[A-Za-z0-9_-]{86}$/;
const HASH = /^[0-9a-f]{64}$/;
const VERSION = /^(?:[0-9a-f]{64}|del:[A-Za-z0-9_-]{8,64})$/;

// ---------------------------------------------------------------- devices

/** A device's own key for direct sync. The seed stays on the device, kept under the vault key. */
export interface DirectIdentity {
  id: string;
  seed: Uint8Array;
  publicKey: string;
}

/** A device as the node lists it. The seal is made with the vault key and names the id and the key. */
export interface DirectDevice {
  id: string;
  publicKey: string;
  seal: string;
}

export function newDirectIdentity(): DirectIdentity {
  const seed = randomBytes(32);
  return { id: randomId(), seed, publicKey: toBase64Url(ed25519.getPublicKey(seed)) };
}

export function directIdentityFromSeed(id: string, seed: Uint8Array): DirectIdentity {
  if (seed.length !== 32 || !ID.test(id)) throw new Error("A device key for direct sync is 32 bytes.");
  return { id, seed, publicKey: toBase64Url(ed25519.getPublicKey(seed)) };
}

export function isDirectDeviceId(value: unknown): value is string {
  return typeof value === "string" && ID.test(value);
}

export function isDirectPublicKey(value: unknown): value is string {
  return typeof value === "string" && KEY.test(value);
}

const deviceAad = (id: string, publicKey: string) => `sigil:direct:device:${id}:${publicKey}`;

/** The entry a device puts on the node's list: only a holder of the vault key can make one that opens. */
export async function sealDirectDevice(vaultKey: CryptoKey, identity: Pick<DirectIdentity, "id" | "publicKey">, name: string): Promise<DirectDevice> {
  const clean = name.trim().slice(0, 80) || "A device";
  return { id: identity.id, publicKey: identity.publicKey, seal: await encryptJson(vaultKey, { name: clean }, deviceAad(identity.id, identity.publicKey)) };
}

/** Opens an entry of the list. Throws when it was not sealed with this vault's key for this id and key. */
export async function openDirectDevice(vaultKey: CryptoKey, device: DirectDevice): Promise<{ name: string }> {
  if (!ID.test(device.id) || !KEY.test(device.publicKey)) throw new DecryptError("This device entry is not valid.");
  const v = await decryptJson<{ name?: unknown }>(vaultKey, device.seal, deviceAad(device.id, device.publicKey));
  return { name: String(v.name ?? "A device").slice(0, 80) };
}

/** What a device knows about the vault's devices: the keys of those that may sync, and the ids of those removed. */
export interface DirectRoster {
  devices: Map<string, string>;
  removed: Set<string>;
}

/**
 * Takes the node's list into what the device already knows. A removal is
 * never taken back: an id that was once removed stays removed on this device,
 * whatever a later list says.
 */
export function mergeRoster(known: DirectRoster, fromNode: { id: string; publicKey: string; removed: boolean }[]): DirectRoster {
  const removed = new Set(known.removed);
  const devices = new Map<string, string>();
  for (const d of fromNode) {
    if (!ID.test(d.id) || !KEY.test(d.publicKey)) continue;
    if (d.removed) removed.add(d.id);
  }
  for (const d of fromNode) {
    if (!ID.test(d.id) || !KEY.test(d.publicKey) || removed.has(d.id)) continue;
    // A key never changes under an id: a list that says otherwise is not believed for that device.
    const before = known.devices.get(d.id);
    devices.set(d.id, before ?? d.publicKey);
  }
  return { devices, removed };
}

// ---------------------------------------------------------------- the introduction

export type IntroKind = "offer" | "answer";

export interface DirectIntro {
  v: 1;
  kind: IntroKind;
  /** The device that made it. */
  from: string;
  /** The device it is for. Null only for a code shown on a screen, which the next device to scan it answers. */
  to: string | null;
  /** One number per connection, chosen by the device that starts it. */
  session: string;
  /** For an answer: the hash of the sealed offer it answers. */
  re: string | null;
  /** The DTLS fingerprints in the session description, as "sha-256 AB:CD:...". */
  fingerprints: string[];
  sdp: string;
}

/** The key introductions are sealed with: made from the vault key, used for nothing else. */
export async function directIntroKey(vaultRaw: Uint8Array): Promise<Uint8Array> {
  return hkdf(vaultRaw, "sigil:direct:intro:v1");
}

/** The key that tells whether two versions hold the same text, without showing the text. */
export async function directTextKey(vaultRaw: Uint8Array): Promise<Uint8Array> {
  return hkdf(vaultRaw, "sigil:direct:text:v1");
}

/** The fingerprints a session description commits to. */
export function sdpFingerprints(sdp: string): string[] {
  const out: string[] = [];
  for (const line of sdp.split(/\r?\n/)) {
    const m = /^a=fingerprint:([A-Za-z0-9-]{3,12}) ([0-9A-Fa-f:]{20,200})$/.exec(line.trim());
    if (m) out.push(`${m[1].toLowerCase()} ${m[2].toUpperCase()}`);
  }
  return [...new Set(out)].sort();
}

/**
 * A session description direct sync accepts: one data channel, a fingerprint,
 * and only addresses of the device itself. A relay or an address learned from a
 * server outside is refused, so the connection stays between the two devices.
 */
export function checkDirectSdp(sdp: string): string[] {
  if (typeof sdp !== "string" || sdp.length === 0 || utf8(sdp).length > DIRECT_LIMITS.sdpBytes) throw new DirectError("sdp");
  // Printable text and line ends only.
  if (/[^\x20-\x7e\r\n]/.test(sdp)) throw new DirectError("sdp");
  const lines = sdp.split(/\r?\n/).map((l) => l.trim());
  const media = lines.filter((l) => l.startsWith("m="));
  if (media.length !== 1 || !media[0].startsWith("m=application ")) throw new DirectError("sdp");
  for (const l of lines) {
    if (!l.startsWith("a=candidate:")) continue;
    if (!/ typ host(?: |$)/.test(l)) throw new DirectError("sdp", "Direct sync connects two devices on the same network only. This code names an address outside it.");
  }
  const prints = sdpFingerprints(sdp);
  if (prints.length === 0 || !prints.every((p) => p.startsWith("sha-256 "))) throw new DirectError("sdp");
  return prints;
}

const INTRO_AAD = utf8("sigil:direct:intro:v1");
const introMessage = (body: string) => utf8(`sigil-direct-intro-v1\n${body}`);

export function isDirectIntro(value: unknown): value is string {
  return typeof value === "string" && value.length <= DIRECT_LIMITS.introBytes && /^d1\.[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{40,}$/.test(value);
}

/** Seals an introduction with the vault's introduction key and signs it with the device key. */
export function sealDirectIntro(introKey: Uint8Array, identity: DirectIdentity, intro: Omit<DirectIntro, "v" | "from" | "fingerprints">): string {
  const fingerprints = checkDirectSdp(intro.sdp);
  const full: DirectIntro = { v: 1, kind: intro.kind, from: identity.id, to: intro.to, session: intro.session, re: intro.re, fingerprints, sdp: intro.sdp };
  const body = JSON.stringify(full);
  const signature = toBase64Url(ed25519.sign(introMessage(body), identity.seed));
  const plain = deflateSync(utf8(JSON.stringify({ b: body, s: signature })));
  const nonce = randomBytes(24);
  const sealed = `d1.${toBase64Url(nonce)}.${toBase64Url(xchacha20poly1305(introKey, nonce, INTRO_AAD).encrypt(plain))}`;
  if (sealed.length > DIRECT_LIMITS.introBytes) throw new DirectError("too_large");
  return sealed;
}

export function introHash(sealed: string): string {
  return toHex(sha256(utf8(`sigil-direct-intro-hash-v1\n${sealed}`)));
}

export interface OpenIntroOptions {
  roster: DirectRoster;
  /** This device's id. */
  me: string;
  expect: IntroKind;
  /** For an answer: the offer this device made. */
  offer?: { sealed: string; session: string; to: string | null };
}

/**
 * Opens an introduction and checks everything that can be checked before a
 * connection is tried: that it was sealed with this vault's key, that the
 * device that signed it is on the list and not removed, that it is for this
 * device, and that the fingerprints it signs are the ones in its session
 * description. Throws a DirectError that says which check failed.
 */
export function openDirectIntro(introKey: Uint8Array, sealed: string, opts: OpenIntroOptions): DirectIntro {
  if (typeof sealed !== "string" || sealed.length > DIRECT_LIMITS.introBytes) throw new DirectError("too_large");
  if (!isDirectIntro(sealed)) throw new DirectError("form");
  const [, nonceText, ctText] = sealed.split(".");
  let outer: { b?: unknown; s?: unknown };
  try {
    const plain = xchacha20poly1305(introKey, fromBase64Url(nonceText), INTRO_AAD).decrypt(fromBase64Url(ctText));
    outer = JSON.parse(fromUtf8(inflateSync(plain, { out: new Uint8Array(DIRECT_LIMITS.introBytes * 2) }))) as { b?: unknown; s?: unknown };
  } catch {
    throw new DirectError("seal");
  }
  if (typeof outer.b !== "string" || typeof outer.s !== "string" || !SIG.test(outer.s)) throw new DirectError("form");
  let intro: DirectIntro;
  try {
    intro = JSON.parse(outer.b) as DirectIntro;
  } catch {
    throw new DirectError("form");
  }
  if (
    !intro ||
    intro.v !== 1 ||
    (intro.kind !== "offer" && intro.kind !== "answer") ||
    !ID.test(String(intro.from)) ||
    !(intro.to === null || ID.test(String(intro.to))) ||
    !ID.test(String(intro.session)) ||
    !(intro.re === null || HASH.test(String(intro.re))) ||
    !Array.isArray(intro.fingerprints) ||
    typeof intro.sdp !== "string"
  ) {
    throw new DirectError("form");
  }
  if (intro.from === opts.me) throw new DirectError("self");
  if (opts.roster.removed.has(intro.from)) throw new DirectError("removed");
  const key = opts.roster.devices.get(intro.from);
  if (!key) throw new DirectError("unknown_device");
  let signed = false;
  try {
    signed = ed25519.verify(fromBase64Url(outer.s), introMessage(outer.b), fromBase64Url(key));
  } catch {
    signed = false;
  }
  if (!signed) throw new DirectError("signature");
  if (intro.kind !== opts.expect) throw new DirectError("wrong_kind");
  if (intro.to !== null && intro.to !== opts.me) throw new DirectError("not_for_me");
  if (intro.kind === "offer") {
    if (intro.re !== null) throw new DirectError("form");
  } else {
    // An answer names this device, the session this device started and the exact offer it made.
    if (!opts.offer || intro.to !== opts.me) throw new DirectError("not_for_me");
    if (intro.session !== opts.offer.session || intro.re !== introHash(opts.offer.sealed)) throw new DirectError("wrong_session");
    if (opts.offer.to !== null && opts.offer.to !== intro.from) throw new DirectError("not_for_me");
  }
  const prints = checkDirectSdp(intro.sdp);
  if (prints.length !== intro.fingerprints.length || prints.some((p, i) => p !== intro.fingerprints[i])) throw new DirectError("fingerprint");
  return intro;
}

/** True when the connection the browser made carries the certificate the introduction signed. */
export function fingerprintsMatch(intro: Pick<DirectIntro, "fingerprints">, liveSdp: string): boolean {
  const live = sdpFingerprints(liveSdp);
  return live.length > 0 && live.every((p) => intro.fingerprints.includes(p));
}

/** What both sides sign once the channel is open: both introductions, exactly as they travelled. */
export function directTranscript(sealedOffer: string, sealedAnswer: string): string {
  return toHex(sha256(utf8(`sigil-direct-transcript-v1\n${sealedOffer}\n${sealedAnswer}`)));
}

const helloMessage = (transcript: string, role: IntroKind, device: string) => utf8(`sigil-direct-hello-v1\n${transcript}\n${role}\n${device}`);

/** The offering side signs as "offer", the answering side as "answer", so one hello cannot be sent back as the other. */
export function signHello(identity: DirectIdentity, transcript: string, role: IntroKind): string {
  if (!HASH.test(transcript)) throw new DirectError("hello");
  return toBase64Url(ed25519.sign(helloMessage(transcript, role, identity.id), identity.seed));
}

export function verifyHello(roster: DirectRoster, device: string, transcript: string, role: IntroKind, signature: string): boolean {
  if (roster.removed.has(device)) return false;
  const key = roster.devices.get(device);
  if (!key || !HASH.test(transcript) || typeof signature !== "string" || !SIG.test(signature)) return false;
  try {
    return ed25519.verify(fromBase64Url(signature), helloMessage(transcript, role, device), fromBase64Url(key));
  } catch {
    return false;
  }
}

// ---- the code shown on a screen when the node cannot be reached

const CODE_PATH = "/vault/direct";

/** The code as a link, for a QR code a phone's camera can open, and as the text to copy. */
export function directCodeUrl(origin: string, kind: IntroKind, sealed: string): string {
  return `${origin.replace(/\/$/, "")}${CODE_PATH}#${kind === "offer" ? "o" : "a"}.${sealed}`;
}

/** Reads a code from a scanned link or pasted text. */
export function parseDirectCode(text: string): { kind: IntroKind; sealed: string } {
  const t = String(text ?? "").trim();
  if (t.length > DIRECT_LIMITS.introBytes + 400) throw new DirectError("too_large");
  const m = /(?:^|#)([oa])\.(d1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(t);
  if (!m || !isDirectIntro(m[2])) throw new DirectError("form");
  return { kind: m[1] === "o" ? "offer" : "answer", sealed: m[2] };
}

// ---------------------------------------------------------------- clocks

/** A device's clock for ordering changes: the time in milliseconds and a counter for changes in the same millisecond. */
export interface DirectClock {
  t: number;
  c: number;
}

function validClock(c: unknown): c is DirectClock {
  const k = c as DirectClock | null;
  return !!k && Number.isSafeInteger(k.t) && k.t >= 0 && k.t < 8.64e15 && Number.isSafeInteger(k.c) && k.c >= 0 && k.c < 1e9;
}

/** The clock for a new change on this device: never earlier than the last one it gave or accepted. */
export function tickClock(last: DirectClock | null, now: number): DirectClock {
  if (!last || now > last.t) return { t: now, c: 0 };
  return { t: last.t, c: last.c + 1 };
}

/**
 * Takes another device's clock into this one's, so a change made here after
 * seeing theirs is ordered after it. A clock that is far ahead of this
 * device's own time is not followed past a few minutes: one device with a
 * wrong clock does not pull the others along.
 */
export function witnessClock(mine: DirectClock | null, theirs: DirectClock, now: number): DirectClock {
  const cap = now + DIRECT_LIMITS.clockAheadMs;
  const seen: DirectClock = theirs.t > cap ? { t: cap, c: 0 } : theirs;
  if (!mine) return seen;
  return compareClock(mine, "", seen, "") >= 0 ? mine : seen;
}

/** Later time first, then the higher counter, then the device id, so every device picks the same one. */
export function compareClock(a: DirectClock, aDevice: string, b: DirectClock, bDevice: string): number {
  if (a.t !== b.t) return a.t < b.t ? -1 : 1;
  if (a.c !== b.c) return a.c < b.c ? -1 : 1;
  return aDevice < bDevice ? -1 : aDevice > bDevice ? 1 : 0;
}

// ---------------------------------------------------------------- changes

/** The fingerprint of one stored version: its id, folder and ciphertext. The node computes the same. */
export function memoryVersionHash(m: Pick<StoredMemory, "id" | "folderId" | "head" | "body">): string {
  return toHex(sha256(utf8(`sigil-memory-version-v1\n${m.id}\n${m.folderId}\n${m.head}\n${m.body ?? ""}`)));
}

/** Tells whether two versions hold the same words, pictures and tags, whatever folder they are in. Keyed, so it shows nothing. */
export function directTextHash(textKey: Uint8Array, m: Pick<Memory, "title" | "body" | "tags"> & Partial<Pick<Memory, "expiresAt" | "image" | "when" | "people" | "source">>): string {
  const canon = JSON.stringify([m.title, m.body, m.tags, m.expiresAt ?? null, m.image ? [m.image.type, m.image.data] : null, m.when ?? null, m.people ?? null, m.source ?? null]);
  return toHex(hmac(sha256, textKey, utf8(canon))).slice(0, 32);
}

export type StoredChange = StoredMemory & { body: string; deleteAfter?: string | null };

export interface DirectOp {
  v: 1;
  id: string;
  /** The memory it changes. */
  memory: string;
  kind: "put" | "delete";
  /** The device that made it, or "node" for a version found on the node. */
  device: string;
  clock: DirectClock;
  /** The version this change makes. */
  vh: string;
  /** The versions it was built on, newest first. Empty for a new memory. */
  base: string[];
  /** For a saved memory: its folder and the keyed hash of its text. */
  folder: string | null;
  text: string | null;
  /** What the device held before the change: tells a move from an edit. */
  from: { folder: string; text: string | null } | null;
  stored: StoredChange | null;
}

export function newDeleteVersion(opId: string): string {
  return `del:${opId}`;
}

/** Checks a change that came from another device before anything is done with it. Throws a DirectError. */
export function checkDirectOp(value: unknown): DirectOp {
  const o = value as DirectOp | null;
  const bad = (why: string): never => {
    throw new DirectError("op", `A change from the other device was not valid: ${why}.`);
  };
  if (!o || typeof o !== "object" || o.v !== 1) return bad("its form");
  if (!ID.test(String(o.id)) || !ID.test(String(o.memory)) || !ID.test(String(o.device))) bad("its ids");
  if (o.kind !== "put" && o.kind !== "delete") bad("its kind");
  if (!validClock(o.clock)) bad("its clock");
  if (typeof o.vh !== "string" || !VERSION.test(o.vh)) bad("its version");
  if (!Array.isArray(o.base) || o.base.length > DIRECT_LIMITS.lineage || o.base.some((b) => typeof b !== "string" || !VERSION.test(b))) bad("the versions it names");
  if (o.base.includes(o.vh)) bad("it names itself");
  if (!(o.from === null || (typeof o.from === "object" && ID.test(String(o.from.folder)) && (o.from.text === null || /^[0-9a-f]{32}$/.test(String(o.from.text)))))) bad("what it was made from");
  if (o.kind === "delete") {
    if (o.stored !== null || o.folder !== null || o.text !== null || o.vh !== newDeleteVersion(o.id)) bad("a deletion carries nothing");
    return { v: 1, id: o.id, memory: o.memory, kind: "delete", device: o.device, clock: { t: o.clock.t, c: o.clock.c }, vh: o.vh, base: [...o.base], folder: null, text: null, from: o.from ? { folder: o.from.folder, text: o.from.text } : null, stored: null };
  }
  const s = o.stored;
  if (!s || typeof s !== "object") return bad("it carries no memory");
  if (s.id !== o.memory || !ID.test(String(s.folderId)) || s.folderId !== o.folder) bad("its memory and folder do not match");
  if (!isEnvelope(s.head) || !isEnvelope(s.body)) bad("its ciphertext");
  if (s.head.length + s.body.length > DIRECT_LIMITS.opBytes) throw new DirectError("too_large");
  if (!(s.deleteAfter === undefined || s.deleteAfter === null || (typeof s.deleteAfter === "string" && s.deleteAfter.length <= 40 && Number.isFinite(Date.parse(s.deleteAfter))))) bad("its expiry");
  if (!(o.text === null || /^[0-9a-f]{32}$/.test(String(o.text)))) bad("its text hash");
  const stored: StoredChange = { id: s.id, folderId: s.folderId, head: s.head, body: s.body, ...(s.deleteAfter ? { deleteAfter: s.deleteAfter } : {}) };
  // The version is the hash of what is carried, so a change cannot name one version and bring another.
  if (memoryVersionHash(stored) !== o.vh) bad("its version is not the hash of what it carries");
  return { v: 1, id: o.id, memory: o.memory, kind: "put", device: o.device, clock: { t: o.clock.t, c: o.clock.c }, vh: o.vh, base: [...o.base], folder: stored.folderId, text: o.text, from: o.from ? { folder: o.from.folder, text: o.from.text } : null, stored };
}

// ---------------------------------------------------------------- the rules

/** What one device knows about one memory. */
export interface DirectMemoryState {
  /** The version this device holds now: a stored version, or a deletion. Null when it never held the memory. */
  vh: string | null;
  deleted: boolean;
  clock: DirectClock | null;
  device: string | null;
  folder: string | null;
  text: string | null;
  from: { folder: string; text: string | null } | null;
  /** Versions this device held before or saw replaced, newest first. A version in here is never taken as new again. */
  seen: string[];
  /** The version the node held when this device last heard from it. Null when the node had none. */
  onNode: string | null;
}

export const NO_STATE: DirectMemoryState = { vh: null, deleted: false, clock: null, device: null, folder: null, text: null, from: null, seen: [], onNode: null };

export type ConflictRule =
  /** Two devices changed the text: the later clock is shown, the other is kept as a version. */
  | "edit-edit"
  /** One changed it and one deleted it: the change stays. */
  | "edit-delete"
  /** Both deleted it. */
  | "delete-delete"
  /** One moved it and one changed its text: the changed text, in the folder it was moved to. */
  | "move-edit"
  /** Both moved it: the later clock decides the folder. */
  | "move-move"
  /** Both hold the same text in the same folder. */
  | "same";

export type MergeResult =
  /** Already held, or an older version sent again: nothing changes. */
  | { action: "ignore"; reason: "held" | "old"; state: DirectMemoryState }
  /** The change was built on what this device holds, or the device held nothing: it is taken. */
  | { action: "take"; state: DirectMemoryState }
  /**
   * Both changed the same memory without knowing of the other. `winner` is the
   * version that stays; `keep` is the one to keep as a version that did not win
   * (null when nothing readable is lost); `moveTo` is set when this device's
   * text has to be saved again in the folder the other device moved it to.
   */
  | { action: "conflict"; rule: ConflictRule; winner: "ours" | "theirs"; keep: "ours" | "theirs" | null; moveTo: string | null; state: DirectMemoryState };

function remember(seen: string[], ...more: (string | null)[]): string[] {
  const out: string[] = [];
  for (const v of [...more, ...seen]) if (v && !out.includes(v)) out.push(v);
  return out.slice(0, DIRECT_LIMITS.seen);
}

function stateFrom(op: DirectOp, prev: DirectMemoryState, extraSeen: (string | null)[] = []): DirectMemoryState {
  return {
    vh: op.vh,
    deleted: op.kind === "delete",
    clock: op.clock,
    device: op.device,
    folder: op.folder,
    text: op.text,
    from: op.from,
    seen: remember(prev.seen, prev.vh, ...op.base, ...extraSeen).filter((v) => v !== op.vh),
    onNode: prev.onNode,
  };
}

const pureMove = (x: { folder: string | null; text: string | null; from: { folder: string; text: string | null } | null }) =>
  !!x.from && !!x.text && x.from.text === x.text && x.from.folder !== x.folder;

/** The versions a new change on this device names: what it holds now, then what it held before. */
function lineageOf(s: DirectMemoryState): string[] {
  return (s.vh ? [s.vh, ...s.seen] : s.seen).slice(0, DIRECT_LIMITS.lineage);
}

/** A memory saved on this device, as a change for the others, and what this device holds after it. */
export function localPut(prev: DirectMemoryState | undefined, a: { device: string; clock: DirectClock; stored: StoredChange; text: string | null; id?: string }): { op: DirectOp; state: DirectMemoryState } {
  const s = prev ?? NO_STATE;
  const vh = memoryVersionHash(a.stored);
  const op: DirectOp = {
    v: 1,
    id: a.id ?? randomId(),
    memory: a.stored.id,
    kind: "put",
    device: a.device,
    clock: a.clock,
    vh,
    base: lineageOf(s).filter((v) => v !== vh),
    folder: a.stored.folderId,
    text: a.text,
    from: s.vh && !s.deleted && s.folder ? { folder: s.folder, text: s.text } : null,
    stored: a.stored,
  };
  return { op, state: vh === s.vh ? s : stateFrom(op, s) };
}

/** A memory deleted on this device. */
export function localDelete(prev: DirectMemoryState | undefined, a: { device: string; clock: DirectClock; memory: string; id?: string }): { op: DirectOp; state: DirectMemoryState } {
  const s = prev ?? NO_STATE;
  const id = a.id ?? randomId();
  const op: DirectOp = { v: 1, id, memory: a.memory, kind: "delete", device: a.device, clock: a.clock, vh: newDeleteVersion(id), base: lineageOf(s), folder: null, text: null, from: s.vh && !s.deleted && s.folder ? { folder: s.folder, text: s.text } : null, stored: null };
  return { op, state: stateFrom(op, s) };
}

/**
 * Decides what a change from another device does to what this device holds.
 * Pure: the same two inputs give the same answer on every device, so two
 * devices that have seen the same changes hold the same thing.
 */
export function mergeOp(prev: DirectMemoryState | undefined, op: DirectOp): MergeResult {
  const s = prev ?? NO_STATE;
  if (op.vh === s.vh) return { action: "ignore", reason: "held", state: s };
  // A version this device already held or saw replaced is not new, however it is dressed.
  if (s.seen.includes(op.vh)) return { action: "ignore", reason: "old", state: s };
  // Nothing held: a new memory, or one this device never had.
  if (s.vh === null) return { action: "take", state: stateFrom(op, s) };
  // Built on what this device holds: the plain case, whatever the clocks say.
  if (op.base.includes(s.vh)) return { action: "take", state: stateFrom(op, s) };

  // From here on, neither was built on the other.
  if (op.kind === "delete") {
    if (s.deleted) return { action: "conflict", rule: "delete-delete", winner: "ours", keep: null, moveTo: null, state: { ...s, seen: remember(s.seen, op.vh, ...op.base) } };
    // A deletion made without knowing of this change does not remove it.
    return { action: "conflict", rule: "edit-delete", winner: "ours", keep: null, moveTo: null, state: { ...s, seen: remember(s.seen, op.vh, ...op.base) } };
  }
  if (s.deleted) {
    // This device deleted it while another changed it: the change stays.
    return { action: "conflict", rule: "edit-delete", winner: "theirs", keep: null, moveTo: null, state: stateFrom(op, s) };
  }

  const theirsLater = compareClock(op.clock, op.device, s.clock ?? { t: 0, c: 0 }, s.device ?? "") > 0;
  const sameText = !!op.text && !!s.text && op.text === s.text;
  if (sameText) {
    const rule: ConflictRule = op.folder === s.folder ? "same" : "move-move";
    return theirsLater
      ? { action: "conflict", rule, winner: "theirs", keep: null, moveTo: null, state: stateFrom(op, s) }
      : { action: "conflict", rule, winner: "ours", keep: null, moveTo: null, state: { ...s, seen: remember(s.seen, op.vh, ...op.base) } };
  }
  const theirMove = pureMove(op);
  const ourMove = pureMove(s);
  if (theirMove && !ourMove && op.folder && op.folder !== s.folder) {
    // They only moved it; this device changed the text. The text stays and follows the move.
    return { action: "conflict", rule: "move-edit", winner: "ours", keep: null, moveTo: op.folder, state: { ...s, seen: remember(s.seen, op.vh, ...op.base) } };
  }
  if (ourMove && !theirMove && s.folder && s.folder !== op.folder) {
    // This device only moved it; they changed the text. Their text is taken and saved again in this device's folder.
    return { action: "conflict", rule: "move-edit", winner: "theirs", keep: null, moveTo: s.folder, state: stateFrom(op, s) };
  }
  return theirsLater
    ? { action: "conflict", rule: "edit-edit", winner: "theirs", keep: "ours", moveTo: null, state: stateFrom(op, s) }
    : { action: "conflict", rule: "edit-edit", winner: "ours", keep: "theirs", moveTo: null, state: { ...s, seen: remember(s.seen, op.vh, ...op.base) } };
}

/** What the node holds for one memory, as a device sees it. */
export interface NodeVersion {
  vh: string;
  folder: string;
  /** The keyed text hash, when this device could open the node's version. */
  text: string | null;
  /** When the node last wrote it, by the node's clock. */
  at: number;
  /** The clock and the device of the change, when the device that handed it to the node said so. */
  clock?: DirectClock;
  device?: string;
}

export type NodeStep =
  /** The node holds what this device holds. */
  | { action: "settled"; state: DirectMemoryState }
  /** The node holds something this device has no change against: it is taken. */
  | { action: "adopt"; state: DirectMemoryState }
  /** The node deleted it and this device did not change it: it is deleted here too. */
  | { action: "drop"; state: DirectMemoryState }
  /** This device's version goes to the node, which is expected to hold `expect`. */
  | { action: "push"; expect: string | null; state: DirectMemoryState }
  /** This device's deletion goes to the node. */
  | { action: "push-delete"; expect: string; state: DirectMemoryState }
  /** Both changed it: the rules decide, as between two devices. */
  | { action: "conflict"; result: Extract<MergeResult, { action: "conflict" }>; op: DirectOp };

/**
 * Decides what to do when a device meets the node. The node keeps no history,
 * so its version is treated as a change built on nothing this device knows:
 * by the device and with the clock the node was told when it was handed over,
 * or, for a memory written any other way, by a device named "node" at the
 * time the node wrote it. Three things keep it safe:
 *
 *   a version this device already saw replaced is never taken back from the
 *   node: the device sends its newer one again;
 *   a version on the node this device has never seen is only taken silently
 *   when the device has no change of its own waiting;
 *   otherwise the same rules as between two devices apply, and the one that
 *   does not win is kept.
 */
export function mergeNode(prev: DirectMemoryState | undefined, node: NodeVersion | null, memory: string): NodeStep {
  const s = prev ?? NO_STATE;
  const live = s.vh !== null && !s.deleted;
  if (!node) {
    if (s.vh === null || s.deleted) return { action: "settled", state: { ...s, onNode: null } };
    // The node has none. Either this device made it and it never arrived, or it was deleted there.
    if (s.onNode !== null && s.onNode === s.vh) return { action: "drop", state: { ...NO_STATE, seen: remember(s.seen, s.vh) } };
    return { action: "push", expect: null, state: s };
  }
  if (node.vh === s.vh) return { action: "settled", state: { ...s, onNode: node.vh } };
  // The clock of the change itself and its device when the node was told both; otherwise the time the node took it.
  const told = !!node.clock && validClock(node.clock) && isDirectDeviceId(node.device);
  const asOp: DirectOp = {
    v: 1,
    id: `node-${node.vh.slice(0, 24)}`,
    memory,
    kind: "put",
    device: told ? node.device! : "node",
    clock: told ? node.clock! : { t: node.at, c: 0 },
    vh: node.vh,
    base: [],
    folder: node.folder,
    text: node.text,
    from: null,
    stored: null,
  };
  if (s.vh === null) return { action: "adopt", state: { ...stateFrom(asOp, s), onNode: node.vh } };
  // An older version of this device's own line: the node is behind, or was taken back. Not taken as new.
  if (s.seen.includes(node.vh)) return live ? { action: "push", expect: node.vh, state: s } : { action: "push-delete", expect: node.vh, state: s };
  // No change of this device waits: whatever the node holds now came from somewhere this device trusts as before.
  if (s.onNode === s.vh) return { action: "adopt", state: { ...stateFrom(asOp, s), onNode: node.vh } };
  const result = mergeOp(s, asOp);
  if (result.action !== "conflict") return { action: "adopt", state: { ...stateFrom(asOp, s), onNode: node.vh } };
  return { action: "conflict", result, op: asOp };
}

/** True while a device holds something for this memory that the node, as far as the device knows, does not. */
export function waitsForNode(s: DirectMemoryState): boolean {
  if (s.vh === null) return false;
  if (s.deleted) return s.onNode !== null;
  return s.onNode !== s.vh;
}

// ---------------------------------------------------------------- messages on the channel

export type DirectFrame =
  | { t: "hello"; device: string; sig: string; removed: string[] }
  /** The changes this device holds that have not reached the node, by id. */
  | { t: "have"; ops: { id: string; memory: string; vh: string }[] }
  | { t: "want"; ids: string[] }
  /** A small change, whole. */
  | { t: "op"; op: DirectOp }
  /** One part of a larger change. */
  | { t: "part"; id: string; i: number; n: number; d: string }
  | { t: "ping" }
  | { t: "bye"; why: string };

/** Reads one message from a peer. Anything that is not exactly one of the known messages throws. */
export function parseDirectFrame(raw: unknown): DirectFrame {
  if (typeof raw !== "string" || raw.length > DIRECT_LIMITS.frameBytes + 4096) throw new DirectError("frame");
  let f: Record<string, unknown>;
  try {
    f = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new DirectError("frame");
  }
  if (!f || typeof f !== "object" || Array.isArray(f)) throw new DirectError("frame");
  switch (f.t) {
    case "hello": {
      const removed = f.removed;
      if (!ID.test(String(f.device)) || typeof f.sig !== "string" || !SIG.test(f.sig) || !Array.isArray(removed) || removed.length > 200 || removed.some((r) => !ID.test(String(r)))) throw new DirectError("frame");
      return { t: "hello", device: String(f.device), sig: f.sig, removed: removed.map(String) };
    }
    case "have": {
      const ops = f.ops;
      if (!Array.isArray(ops) || ops.length > DIRECT_LIMITS.listIds) throw new DirectError("frame");
      return {
        t: "have",
        ops: ops.map((o) => {
          const x = o as { id?: unknown; memory?: unknown; vh?: unknown };
          if (!x || !ID.test(String(x.id)) || !ID.test(String(x.memory)) || typeof x.vh !== "string" || !VERSION.test(x.vh)) throw new DirectError("frame");
          return { id: String(x.id), memory: String(x.memory), vh: x.vh };
        }),
      };
    }
    case "want": {
      const ids = f.ids;
      if (!Array.isArray(ids) || ids.length > DIRECT_LIMITS.listIds || ids.some((i) => !ID.test(String(i)))) throw new DirectError("frame");
      return { t: "want", ids: ids.map(String) };
    }
    case "op":
      return { t: "op", op: checkDirectOp(f.op) };
    case "part": {
      const n = Number(f.n);
      const i = Number(f.i);
      const maxParts = Math.ceil((DIRECT_LIMITS.opBytes * 1.1) / PART_CHARS) + 2;
      if (!ID.test(String(f.id)) || !Number.isInteger(n) || !Number.isInteger(i) || n < 1 || n > maxParts || i < 0 || i >= n || typeof f.d !== "string" || f.d.length > PART_CHARS) throw new DirectError("frame");
      return { t: "part", id: String(f.id), i, n, d: f.d };
    }
    case "ping":
      return { t: "ping" };
    case "bye":
      return { t: "bye", why: String(f.why ?? "").slice(0, 40) };
    default:
      throw new DirectError("frame");
  }
}

const PART_CHARS = 48 * 1024;

/** A change as the messages that carry it: one when it is small, parts when it is not. */
export function framesForOp(op: DirectOp): string[] {
  const whole = JSON.stringify({ t: "op", op } satisfies DirectFrame);
  if (whole.length <= DIRECT_LIMITS.frameBytes) return [whole];
  const text = JSON.stringify(op);
  if (text.length > DIRECT_LIMITS.opBytes * 1.1) throw new DirectError("too_large");
  const n = Math.ceil(text.length / PART_CHARS);
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(JSON.stringify({ t: "part", id: op.id, i, n, d: text.slice(i * PART_CHARS, (i + 1) * PART_CHARS) } satisfies DirectFrame));
  return out;
}

/** Puts the parts of larger changes back together, a few at a time and never past the size of one change. */
export class PartBuffer {
  private open = new Map<string, { n: number; next: number; parts: string[]; size: number; at: number }>();

  constructor(private now: () => number = Date.now) {}

  /** Returns the change once its last part is in, otherwise null. Parts come in order; anything else throws. */
  add(f: Extract<DirectFrame, { t: "part" }>): DirectOp | null {
    const at = this.now();
    for (const [id, b] of this.open) if (at - b.at > 60_000) this.open.delete(id);
    let b = this.open.get(f.id);
    if (!b) {
      if (f.i !== 0) throw new DirectError("frame");
      if (this.open.size >= 4) throw new DirectError("flood");
      b = { n: f.n, next: 0, parts: [], size: 0, at };
      this.open.set(f.id, b);
    }
    if (f.n !== b.n || f.i !== b.next) {
      this.open.delete(f.id);
      throw new DirectError("frame");
    }
    b.parts.push(f.d);
    b.size += f.d.length;
    b.next++;
    b.at = at;
    if (b.size > DIRECT_LIMITS.opBytes * 1.1) {
      this.open.delete(f.id);
      throw new DirectError("too_large");
    }
    if (b.next < b.n) return null;
    this.open.delete(f.id);
    let parsed: unknown;
    try {
      parsed = JSON.parse(b.parts.join(""));
    } catch {
      throw new DirectError("frame");
    }
    const op = checkDirectOp(parsed);
    if (op.id !== f.id) throw new DirectError("frame");
    return op;
  }
}

/** Counts what one peer sends, a minute at a time. */
export class DirectMeter {
  private start = 0;
  private frames = 0;
  private ops = 0;

  constructor(private now: () => number = Date.now) {}

  private roll(): void {
    const at = this.now();
    if (at - this.start >= 60_000) {
      this.start = at;
      this.frames = 0;
      this.ops = 0;
    }
  }

  frame(): void {
    this.roll();
    if (++this.frames > DIRECT_LIMITS.framesPerMinute) throw new DirectError("flood");
  }

  op(): void {
    this.roll();
    if (++this.ops > DIRECT_LIMITS.opsPerMinute) throw new DirectError("flood");
  }
}
