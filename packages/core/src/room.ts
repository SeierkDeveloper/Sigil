// Encrypted rooms: many selves meet at once, and every owner holds the transcript.
//
// A room is a chain of signed entries. Each entry carries its number, the hash
// of the entry before it and the epoch it belongs to, and is signed by the
// vault key of the member who wrote it:
//
//   entry hash  hex32(SHA-256("sigil-room-entry-v1" \n canonical JSON of the entry))
//   entry sig   Ed25519 by the writer's vault key over "sigil-room-sign-v1" \n <hash>
//
// So nobody, the server included, can write an entry in a member's name, leave
// one out of the middle or change the order without every reader seeing it.
//
// There are three kinds of entry:
//
//   epoch  a new membership and a new room key. It names the host, the roster
//          (each member by its vault box key and vault signing key) and holds
//          the fresh 32-byte room key sealed once to each member's box key,
//          plus the room's name and the members' names under that room key.
//   say    one message, XChaCha20-Poly1305 under the room key of its epoch.
//   leave  a member goes. The host's leave closes the room.
//
// Every change of membership is a new epoch with a new key. Someone who joins
// gets the key of the epoch that admits them and no earlier one, so what was
// said before stays closed to them. When someone leaves or the host removes
// them, the next epoch's key is sealed only to those who stay, so what is said
// after stays closed to the one who went.
//
// A reader checks every epoch against the one before it: it is written by a
// member; the host never changes; a member is dropped only after their own
// signed leave, or by the host; and the reader's own key opens from its box.
//
// Invites go vault to vault. The invite and the answer are encrypted under a
// key only the two vaults can derive from their static X25519 keys (as a match
// step is). The answer carries the joiner's signing key and a proof signed with
// it, so the vault that invited binds that key to the vault code it was given.
//
// Sigil's server passes entries on and stores them. It sees who is in a room
// and how long a message is. It holds no room key and cannot read a word.

import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { decodeBoxPublicKey, encodeBoxPublicKey, isBoxPublicKey, isSealed, openSealedBytes, sealBytes, type BoxKeyPair } from "./box";
import { DecryptError, randomBytes } from "./crypto";
import { compareBytes, concatBytes, fromBase64Url, fromUtf8, toBase64Url, utf8 } from "./encoding";
import { canonicalJson, isSigningKey, type SigningKey } from "./life";
import { hex32 } from "./merkle";

export const ROOM_MAX_MEMBERS = 12;
export const ROOM_MESSAGE_CHARS = 4000;
export const ROOM_NAME_CHARS = 80;
export const ROOM_NOTE_CHARS = 300;
/** How many entries one room holds. After that it is closed and kept. */
export const ROOM_MAX_ENTRIES = 20_000;
export const ROOM_BODY_CHARS = 24_000;

export type RoomEntryKind = "epoch" | "say" | "leave";

export interface RoomEntry {
  room: string;
  /** The entry's number in the room, from 1. */
  seq: number;
  /** The hash of entry seq - 1, or null for the first. */
  prev: string | null;
  epoch: number;
  /** The vault signing key of the member who wrote it. */
  by: string;
  kind: RoomEntryKind;
  /** epoch: the canonical JSON of a RoomEpochBody. say: the message box. leave: empty. */
  body: string;
  at: string;
}

export interface SignedRoomEntry {
  entry: RoomEntry;
  signature: string;
}

export interface RoomMember {
  /** The member's vault box key (the key in its vault code). */
  box: string;
  /** The member's vault signing key. */
  sign: string;
}

export interface RoomEpochBody {
  /** The signing key of the vault that opened the room. It never changes. */
  host: string;
  roster: RoomMember[];
  /** The epoch's room key, sealed once to each member's box key. */
  wraps: Record<string, string>;
  /** The room's name and the members' names, under the room key. */
  info: string;
}

export interface RoomInfo {
  name: string;
  /** What each member is called, by signing key. */
  names: Record<string, string>;
}

export interface RoomHead {
  seq: number;
  hash: string | null;
}

const HASH = /^0x[0-9a-f]{64}$/;
const ROOM_ID = /^[A-Za-z0-9_-]{8,64}$/;
const BOX_PATTERN = /^m1\.[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{22,}$/;
const STEP_PATTERN = /^r1\.[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{22,}$/;

const cleanName = (v: unknown, fallback: string) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, ROOM_NAME_CHARS) : "") || fallback;

// ---------------------------------------------------------------- entries

export function cleanRoomEntry(value: Partial<RoomEntry>): RoomEntry {
  const room = String(value.room ?? "");
  if (!ROOM_ID.test(room)) throw new Error("A room entry names its room.");
  const seq = Number(value.seq);
  if (!Number.isInteger(seq) || seq < 1 || seq > ROOM_MAX_ENTRIES) throw new Error("A room entry's number is a whole number from 1.");
  const prev = value.prev ?? null;
  if (prev !== null && !HASH.test(prev)) throw new Error("The earlier entry's hash is not valid.");
  if ((prev === null) !== (seq === 1)) throw new Error("Only the first entry of a room has no earlier one.");
  const epoch = Number(value.epoch);
  if (!Number.isInteger(epoch) || epoch < 1 || epoch > ROOM_MAX_ENTRIES) throw new Error("A room entry names its epoch.");
  const by = String(value.by ?? "");
  if (!isSigningKey(by)) throw new Error("A room entry names its writer by a signing key.");
  if (value.kind !== "epoch" && value.kind !== "say" && value.kind !== "leave") throw new Error("A room entry is an epoch, a message or a leave.");
  const body = typeof value.body === "string" ? value.body : "";
  if (body.length > ROOM_BODY_CHARS) throw new Error("That room entry is too long.");
  if (value.kind === "leave" && body) throw new Error("A leave carries nothing.");
  if (value.kind === "say" && !isRoomBox(body)) throw new Error("A message is a box under the room key.");
  if (typeof value.at !== "string" || !Number.isFinite(Date.parse(value.at))) throw new Error("A room entry carries its time.");
  return { room, seq, prev, epoch, by, kind: value.kind, body, at: new Date(value.at).toISOString() };
}

export function roomEntryHash(entry: RoomEntry): string {
  return hex32(sha256(utf8(`sigil-room-entry-v1\n${canonicalJson(entry)}`)));
}

const entryMessage = (hash: string) => utf8(`sigil-room-sign-v1\n${hash}`);

export function signRoomEntry(key: SigningKey, entry: RoomEntry): SignedRoomEntry {
  if (entry.by !== key.publicKey) throw new Error("A room entry is signed by the key it names.");
  return { entry, signature: toBase64Url(ed25519.sign(entryMessage(roomEntryHash(entry)), key.seed)) };
}

export function verifyRoomEntry(signed: SignedRoomEntry): boolean {
  try {
    const sig = fromBase64Url(String(signed.signature ?? ""));
    const by = signed.entry?.by;
    return sig.length === 64 && isSigningKey(by) && ed25519.verify(sig, entryMessage(roomEntryHash(signed.entry)), fromBase64Url(by));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- boxes under the room key

export function isRoomBox(value: unknown): value is string {
  return typeof value === "string" && value.length <= ROOM_BODY_CHARS && BOX_PATTERN.test(value);
}

function sealUnder(key: Uint8Array, aad: string, text: string): string {
  const nonce = randomBytes(24);
  return `m1.${toBase64Url(nonce)}.${toBase64Url(xchacha20poly1305(key, nonce, utf8(aad)).encrypt(utf8(text)))}`;
}

function openUnder(key: Uint8Array, aad: string, box: string): string {
  if (!isRoomBox(box)) throw new DecryptError("That is not a room box.");
  const [, n, b] = box.split(".");
  try {
    return fromUtf8(xchacha20poly1305(key, fromBase64Url(n), utf8(aad)).decrypt(fromBase64Url(b)));
  } catch {
    throw new DecryptError("This was not written under the room key of its epoch.");
  }
}

const sayAad = (room: string, epoch: number, by: string) => `sigil:room:v1:${room}:${epoch}:say:${by}`;
const infoAad = (room: string, epoch: number) => `sigil:room:v1:${room}:${epoch}:info`;
const wrapContext = (room: string, epoch: number) => `sigil:room:v1:${room}:${epoch}:key`;

export function newRoomKey(): Uint8Array {
  return randomBytes(32);
}

/** The room key of one epoch, as this member's box key opens it from the epoch entry. */
export function openRoomKey(me: BoxKeyPair, room: string, epoch: number, body: RoomEpochBody): Uint8Array {
  const wrap = body.wraps[encodeBoxPublicKey(me.publicKey)];
  if (!wrap) throw new DecryptError("This epoch holds no key for this vault.");
  const key = openSealedBytes(me, wrap, wrapContext(room, epoch));
  if (key.length !== 32) throw new DecryptError("The room key is not a room key.");
  return key;
}

export function parseEpochBody(body: string): RoomEpochBody {
  let v: RoomEpochBody;
  try {
    v = JSON.parse(body) as RoomEpochBody;
  } catch {
    throw new Error("An epoch entry does not hold a roster.");
  }
  if (!v || typeof v !== "object" || !isSigningKey(v.host) || !Array.isArray(v.roster) || !v.wraps || typeof v.wraps !== "object" || !isRoomBox(v.info)) throw new Error("An epoch entry does not hold a roster.");
  if (v.roster.length < 1 || v.roster.length > ROOM_MAX_MEMBERS) throw new Error(`A room holds 1 to ${ROOM_MAX_MEMBERS} members.`);
  const roster = v.roster.map((m) => {
    if (!m || !isBoxPublicKey(m.box) || !isSigningKey(m.sign)) throw new Error("A roster names each member by its two vault keys.");
    return { box: m.box, sign: m.sign };
  });
  if (new Set(roster.map((m) => m.box)).size !== roster.length || new Set(roster.map((m) => m.sign)).size !== roster.length) throw new Error("A roster names each member once.");
  const boxes = Object.keys(v.wraps);
  if (boxes.length !== roster.length || !roster.every((m) => isSealed(v.wraps[m.box]))) throw new Error("An epoch seals its key once to each member.");
  const out: RoomEpochBody = { host: v.host, roster, wraps: Object.fromEntries(roster.map((m) => [m.box, v.wraps[m.box]])), info: v.info };
  if (canonicalJson(out) !== body) throw new Error("An epoch entry is not in its signed form.");
  return out;
}

interface Place {
  room: string;
  seq: number;
  prev: string | null;
  epoch: number;
  at?: string;
}

/** A new epoch: a fresh room key sealed to each member of the roster, and the names under it. Returns the key too, for the writer. */
export function makeEpoch(signer: SigningKey, place: Place, input: { host: string; roster: RoomMember[]; info: RoomInfo }): { signed: SignedRoomEntry; key: Uint8Array } {
  const key = newRoomKey();
  const info: RoomInfo = {
    name: cleanName(input.info.name, "A room"),
    names: Object.fromEntries(input.roster.map((m) => [m.sign, cleanName(input.info.names[m.sign], "A member")])),
  };
  const body: RoomEpochBody = {
    host: input.host,
    roster: input.roster.map((m) => ({ box: m.box, sign: m.sign })),
    wraps: Object.fromEntries(input.roster.map((m) => [m.box, sealBytes(decodeBoxPublicKey(m.box), key, wrapContext(place.room, place.epoch))])),
    info: sealUnder(key, infoAad(place.room, place.epoch), JSON.stringify(info)),
  };
  const text = canonicalJson(body);
  parseEpochBody(text);
  const entry = cleanRoomEntry({ room: place.room, seq: place.seq, prev: place.prev, epoch: place.epoch, by: signer.publicKey, kind: "epoch", body: text, at: place.at ?? new Date().toISOString() });
  return { signed: signRoomEntry(signer, entry), key };
}

export function makeSay(signer: SigningKey, place: Place, key: Uint8Array, text: string): SignedRoomEntry {
  const clean = text.replace(/\r\n?/g, "\n").trim().slice(0, ROOM_MESSAGE_CHARS);
  if (!clean) throw new Error("Write something to say.");
  const body = sealUnder(key, sayAad(place.room, place.epoch, signer.publicKey), clean);
  return signRoomEntry(signer, cleanRoomEntry({ room: place.room, seq: place.seq, prev: place.prev, epoch: place.epoch, by: signer.publicKey, kind: "say", body, at: place.at ?? new Date().toISOString() }));
}

export function makeLeave(signer: SigningKey, place: Place): SignedRoomEntry {
  return signRoomEntry(signer, cleanRoomEntry({ room: place.room, seq: place.seq, prev: place.prev, epoch: place.epoch, by: signer.publicKey, kind: "leave", body: "", at: place.at ?? new Date().toISOString() }));
}

// ---------------------------------------------------------------- invites, between two vaults only

/** The key only the two vaults can make: X25519 of their static keys, HKDF'd with both public keys and the room id. */
export function roomPairKey(mine: BoxKeyPair, theirPublicKey: string, roomId: string): Uint8Array {
  const theirs = decodeBoxPublicKey(theirPublicKey);
  let shared: Uint8Array;
  try {
    shared = x25519.getSharedSecret(mine.secretKey, theirs);
  } catch {
    throw new DecryptError("The other vault's key is not usable.");
  }
  const [lo, hi] = compareBytes(mine.publicKey, theirs) <= 0 ? [mine.publicKey, theirs] : [theirs, mine.publicKey];
  return hkdf(sha256, shared, concatBytes(lo, hi), utf8(`sigil:room:v1:${roomId}`), 32);
}

export type RoomStep = "invite" | "answer";

/** What the invited vault sees before it says yes. */
export interface RoomInvite {
  v: 1;
  /** The room's name. */
  room: string;
  /** The inviter's name in the room, and its signing key: the key that must sign the epoch that admits the joiner. */
  from: string;
  sign: string;
  note: string;
  /** How many are in the room now. */
  size: number;
}

/** The joiner's yes: its name, its signing key, and a proof signed with that key over the room and its own box key. */
export interface RoomAnswer {
  v: 1;
  name: string;
  sign: string;
  proof: string;
}

export function isRoomStep(value: unknown): value is string {
  return typeof value === "string" && value.length <= 4000 && STEP_PATTERN.test(value);
}

const stepAad = (roomId: string, step: RoomStep) => utf8(`sigil:room:v1:${roomId}:${step}`);

export function sealRoomStep(key: Uint8Array, roomId: string, step: RoomStep, value: RoomInvite | RoomAnswer): string {
  const nonce = randomBytes(24);
  return `r1.${toBase64Url(nonce)}.${toBase64Url(xchacha20poly1305(key, nonce, stepAad(roomId, step)).encrypt(utf8(JSON.stringify(value))))}`;
}

export function openRoomStep<T extends RoomInvite | RoomAnswer>(key: Uint8Array, roomId: string, step: RoomStep, sealed: string): T {
  if (!isRoomStep(sealed)) throw new DecryptError("That is not a room invite.");
  const [, n, b] = sealed.split(".");
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(fromUtf8(xchacha20poly1305(key, fromBase64Url(n), stepAad(roomId, step)).decrypt(fromBase64Url(b)))) as Record<string, unknown>;
  } catch {
    throw new DecryptError("This invite was not written by either vault.");
  }
  if (!isSigningKey(v.sign)) throw new DecryptError("This invite names no signing key.");
  if (step === "invite") {
    return { v: 1, room: cleanName(v.room, "A room"), from: cleanName(v.from, "Another vault"), sign: v.sign, note: typeof v.note === "string" ? v.note.trim().slice(0, ROOM_NOTE_CHARS) : "", size: Math.max(1, Math.min(ROOM_MAX_MEMBERS, Number(v.size) || 1)) } as T;
  }
  return { v: 1, name: cleanName(v.name, "A member"), sign: v.sign, proof: String(v.proof ?? "") } as T;
}

const joinMessage = (roomId: string, box: string) => utf8(`sigil-room-join-v1\n${roomId}\n${box}`);

/** The joiner signs the room and its own box key, so its signing key cannot be handed over by anyone else. */
export function signRoomJoin(key: SigningKey, roomId: string, box: string): string {
  return toBase64Url(ed25519.sign(joinMessage(roomId, box), key.seed));
}

export function verifyRoomJoin(sign: string, roomId: string, box: string, proof: string): boolean {
  try {
    const sig = fromBase64Url(proof);
    return sig.length === 64 && isSigningKey(sign) && ed25519.verify(sig, joinMessage(roomId, box), fromBase64Url(sign));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- reading a room

export type RoomLineKind = "opened" | "joined" | "left" | "removed" | "closed" | "say";

export interface RoomLine {
  seq: number;
  kind: RoomLineKind;
  /** Who wrote the entry. */
  by: string;
  /** Who it is about: the one who joined, left or was removed; the writer of a message. */
  who: string;
  text: string;
  at: string;
}

export interface RoomState {
  /** Why reading stopped, when an entry did not hold. Everything before it stands. */
  problem: string | null;
  /** Whether this vault is in the room after the last entry read. */
  member: boolean;
  /** The host left: nothing more is written. */
  closed: boolean;
  epoch: number;
  /** The room key of the newest epoch this vault is in. */
  key: Uint8Array | null;
  host: string;
  roster: RoomMember[];
  name: string;
  /** Every name seen, by signing key, those who went included. */
  names: Record<string, string>;
  /** Members who left since the newest epoch: the next epoch drops them. */
  leavers: string[];
  lines: RoomLine[];
  head: RoomHead;
}

/**
 * Reads the entries this vault may see, in order, and checks each one: the
 * chain, the signature, the writer's place in the roster, and every change of
 * membership against the rules. `anchor` is the signing key that must have
 * written the first entry read: this vault's own for the room it opened, the
 * inviter's (from the invite) for a room it joined.
 */
export function readRoom(roomId: string, entries: readonly SignedRoomEntry[], me: { box: BoxKeyPair; sign: string }, anchor: string): RoomState {
  const myBox = encodeBoxPublicKey(me.box.publicKey);
  const s: RoomState = { problem: null, member: false, closed: false, epoch: 0, key: null, host: "", roster: [], name: "A room", names: {}, leavers: [], lines: [], head: { seq: 0, hash: null } };
  let started = false;
  const line = (e: RoomEntry, kind: RoomLineKind, who: string, text = "") => s.lines.push({ seq: e.seq, kind, by: e.by, who, text, at: e.at });

  for (const signed of entries) {
    let e: RoomEntry;
    try {
      e = cleanRoomEntry(signed.entry);
      if (canonicalJson(e) !== canonicalJson(signed.entry)) throw new Error("it is not in its signed form.");
    } catch (err) {
      s.problem = `An entry could not be read: ${(err as Error).message}`;
      break;
    }
    const at = `Entry ${e.seq}`;
    if (e.room !== roomId) {
      s.problem = `${at} belongs to another room.`;
      break;
    }
    if (started && (e.seq !== s.head.seq + 1 || e.prev !== s.head.hash)) {
      s.problem = `${at} does not follow the one before it, so an entry is missing or out of order.`;
      break;
    }
    if (!verifyRoomEntry(signed)) {
      s.problem = `${at} is not signed by the member it names.`;
      break;
    }
    if (s.closed) {
      s.problem = `${at} was written after the room closed.`;
      break;
    }
    const inRoster = s.roster.some((m) => m.sign === e.by);

    if (e.kind === "epoch") {
      let body: RoomEpochBody;
      try {
        body = parseEpochBody(e.body);
      } catch (err) {
        s.problem = `${at}: ${(err as Error).message}`;
        break;
      }
      const mine = body.roster.find((m) => m.sign === me.sign);
      if (!started) {
        if (e.by !== anchor) {
          s.problem = `${at} was not written by the vault that ${anchor === me.sign ? "opened the room" : "invited this one"}.`;
          break;
        }
        if (e.seq === 1 && (e.epoch !== 1 || body.host !== e.by || body.roster.length !== 1 || body.roster[0].sign !== e.by)) {
          s.problem = "A room opens with its host alone.";
          break;
        }
        if (!body.roster.some((m) => m.sign === e.by) || !mine || mine.box !== myBox) {
          s.problem = `${at} does not admit this vault.`;
          break;
        }
      } else {
        if (e.epoch !== s.epoch + 1 || !inRoster || s.leavers.includes(e.by) || body.host !== s.host) {
          s.problem = `${at} is not a new epoch written by a member.`;
          break;
        }
        const dropped = s.roster.filter((m) => !body.roster.some((n) => n.sign === m.sign));
        const moved = s.roster.some((m) => body.roster.some((n) => (n.sign === m.sign) !== (n.box === m.box)));
        if (moved || body.roster.some((m) => s.leavers.includes(m.sign))) {
          s.problem = `${at} changes a member's keys or keeps one who left.`;
          break;
        }
        if (e.by !== s.host && dropped.some((m) => !s.leavers.includes(m.sign))) {
          s.problem = `${at} drops a member who did not leave, and only the host may.`;
          break;
        }
        if (!body.roster.some((m) => m.sign === e.by) || !body.roster.some((m) => m.sign === s.host)) {
          s.problem = `${at} drops its own writer or the host.`;
          break;
        }
        for (const m of dropped) if (!s.leavers.includes(m.sign)) line(e, "removed", m.sign);
        if (!mine) {
          // This vault is out: the new key is not sealed to it, and nothing after is its to read.
          s.member = false;
          s.key = null;
          s.head = { seq: e.seq, hash: roomEntryHash(e) };
          return s;
        }
      }
      let key: Uint8Array;
      let info: RoomInfo;
      try {
        key = openRoomKey(me.box, roomId, e.epoch, body);
        info = JSON.parse(openUnder(key, infoAad(roomId, e.epoch), body.info)) as RoomInfo;
      } catch {
        s.problem = `${at} holds no room key this vault can open.`;
        break;
      }
      const added = body.roster.filter((m) => !s.roster.some((n) => n.sign === m.sign));
      // A name is taken when its member first appears; nobody renames another later.
      for (const m of added) s.names[m.sign] = cleanName(info?.names?.[m.sign], "A member");
      if (!started) {
        s.name = cleanName(info?.name, "A room");
        s.host = body.host;
        line(e, e.seq === 1 ? "opened" : "joined", e.seq === 1 ? e.by : me.sign);
      } else for (const m of added) line(e, "joined", m.sign);
      s.roster = body.roster;
      s.epoch = e.epoch;
      s.key = key;
      s.leavers = [];
      s.member = true;
      started = true;
    } else {
      if (!started) {
        s.problem = `${at} comes before the epoch that admits this vault.`;
        break;
      }
      if (e.epoch !== s.epoch || !inRoster || s.leavers.includes(e.by)) {
        s.problem = `${at} was not written by a member of its epoch.`;
        break;
      }
      if (e.kind === "leave") {
        s.leavers.push(e.by);
        if (e.by === s.host) {
          s.closed = true;
          line(e, "closed", e.by);
        } else line(e, "left", e.by);
        if (e.by === me.sign) s.member = false;
      } else {
        let text: string;
        try {
          text = openUnder(s.key!, sayAad(roomId, e.epoch, e.by), e.body);
        } catch {
          s.problem = `${at} does not open under the room key of its epoch.`;
          break;
        }
        line(e, "say", e.by, text.slice(0, ROOM_MESSAGE_CHARS));
      }
    }
    s.head = { seq: e.seq, hash: roomEntryHash(e) };
    if (e.kind === "leave" && e.by === me.sign) return s;
  }
  return s;
}

/** One line of a room in words, for the transcript and the page. */
export function roomLineText(state: Pick<RoomState, "names">, l: RoomLine, me?: string): string {
  const name = (k: string) => (k === me ? "You" : (state.names[k] ?? "A member"));
  if (l.kind === "say") return `${name(l.who)}: ${l.text}`;
  if (l.kind === "opened") return `${name(l.who)} opened the room`;
  if (l.kind === "joined") return l.who === l.by ? `${name(l.who)} joined` : `${name(l.who)} joined, let in by ${name(l.by) === "You" ? "you" : name(l.by)}`;
  if (l.kind === "left") return `${name(l.who)} left`;
  if (l.kind === "removed") return `${name(l.who)} ${l.who === me ? "were" : "was"} removed by the host`;
  return `${name(l.who)} closed the room`;
}

/** The transcript one member keeps in its own vault: every line it could read, in order, by name, and the chain's head. */
export function roomTranscript(state: RoomState, me: string): { title: string; body: string } {
  const who = Object.entries(state.names)
    .map(([k, n]) => (k === me ? `${n} (you)` : n))
    .join(", ");
  const lines = state.lines.map((l) => `${l.at.slice(0, 16).replace("T", " ")}  ${roomLineText(state, l)}`);
  const head = state.head.hash ? `Signed chain: up to entry ${state.head.seq}, head ${state.head.hash}` : "";
  return {
    title: `Room: ${state.name}`,
    body: [`Members: ${who}`, "", ...lines, "", head, "Every line was signed by its writer's vault key and encrypted between the members' devices."].filter((x, i, a) => x !== "" || a[i - 1] !== "").join("\n"),
  };
}
