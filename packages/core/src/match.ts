// Private matching: two selves find what they have in common, and nothing else.
//
// Each owner lists what they would match on (interests, skills, what they look
// for, places, tools). The lists are compared with a Diffie-Hellman private set
// intersection on ristretto255, the prime-order group over Curve25519:
//
//   every item is hashed to a point          P(x) = hash_to_ristretto255("sigil-match-v1", x)
//   the inviter blinds its list              X_i = a * P(x_i)            (a: a fresh secret scalar)
//   the invitee blinds it again, in order,   Z_i = b * X_i = ab * P(x_i)
//     and blinds its own list                Y_j = b * P(y_j)            (b: its own fresh secret)
//   the inviter finishes the invitee's       W_j = a * Y_j = ab * P(y_j)
//
// An item both hold is the same point ab * P(x) on both sides; every other
// point is unrelated to any item without the other side's secret. So the
// inviter learns which of its own items match (Z_i among W), the invitee which
// of its own (W_j among Z), and neither learns anything about the rest of the
// other's list beyond its length. Neither can test guesses afterwards: the
// secrets are thrown away once the match is done.
//
// Sigil's server passes the steps on and cannot read them: every step is
// encrypted under a key only the two vaults can derive from their static X25519
// keys (as a meet is), bound to the match and the step.

import { ristretto255, ristretto255_hasher, x25519 } from "@noble/curves/ed25519.js";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { decodeBoxPublicKey, type BoxKeyPair } from "./box";
import { DecryptError, randomBytes } from "./crypto";
import { compareBytes, concatBytes, fromBase64Url, fromUtf8, toBase64Url, toHex, utf8 } from "./encoding";

const Point = ristretto255.Point;
const ORDER = Point.Fn.ORDER;
const DST = "sigil-match-v1";

/** How many items one side may bring to a match: enough to say who you are, too few to probe the other's list. */
export const MATCH_MAX_ITEMS = 50;
export const MATCH_ITEM_CHARS = 60;
export const MATCH_NOTE_CHARS = 300;

/** The same item on both sides has to read the same: case, accents' forms, spacing and end punctuation do not count. */
export function normalizeMatchItem(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^[\s.,;:!?'"#-]+|[\s.,;:!?'"-]+$/g, "")
    .trim();
}

/** The owner's list, cleaned: each item once (by its normalized form), at most MATCH_MAX_ITEMS, each within MATCH_ITEM_CHARS. */
export function cleanMatchItems(list: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const shown = String(raw).replace(/\s+/g, " ").trim().slice(0, MATCH_ITEM_CHARS);
    const key = normalizeMatchItem(shown);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(shown);
    if (out.length >= MATCH_MAX_ITEMS) break;
  }
  return out;
}

/** A fresh secret scalar, uniform modulo the group order (64 random bytes reduced). */
export function newMatchSecret(): string {
  const n = BigInt(`0x${toHex(randomBytes(64))}`) % ORDER;
  return (n === 0n ? 1n : n).toString(16).padStart(64, "0");
}

const scalar = (secret: string) => {
  if (!/^[0-9a-f]{64}$/.test(secret)) throw new Error("That is not a match secret.");
  const n = BigInt(`0x${secret}`) % ORDER;
  if (n === 0n) throw new Error("That is not a match secret.");
  return n;
};

/** The owner's own items, blinded with its secret, in the list's order. */
export function blindItems(items: readonly string[], secret: string): Uint8Array[] {
  const s = scalar(secret);
  return items.map((x) => ristretto255_hasher.hashToCurve(utf8(normalizeMatchItem(x)), { DST }).multiply(s).toBytes());
}

/** The other side's points, blinded again with this side's secret, in the same order. A point that is not one is refused. */
export function reblind(points: readonly Uint8Array[], secret: string): Uint8Array[] {
  const s = scalar(secret);
  return points.map((p) => {
    let point;
    try {
      point = Point.fromBytes(p);
    } catch {
      throw new DecryptError("The other side sent something that is not a match point.");
    }
    if (point.is0()) throw new DecryptError("The other side sent something that is not a match point.");
    return point.multiply(s).toBytes();
  });
}

/** The places in `mine` (this side's items, blinded by both) whose point is also among `theirs`. */
export function matchedPlaces(mine: readonly Uint8Array[], theirs: readonly Uint8Array[]): number[] {
  const set = new Set(theirs.map((p) => toBase64Url(p)));
  return mine.flatMap((p, i) => (set.has(toBase64Url(p)) ? [i] : []));
}

export function packPoints(points: readonly Uint8Array[]): string {
  return toBase64Url(concatBytes(...points));
}

export function unpackPoints(text: string, max = MATCH_MAX_ITEMS): Uint8Array[] {
  const bytes = fromBase64Url(text);
  if (bytes.length % 32 !== 0 || bytes.length / 32 > max) throw new DecryptError("A match step holds a damaged list.");
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += 32) out.push(bytes.slice(i, i + 32));
  return out;
}

// ---------------------------------------------------------------- the steps, between the two vaults only

/** The key only the two vaults can make: X25519 of their static keys, HKDF'd with both public keys and the match id. */
export function matchKey(mine: BoxKeyPair, theirPublicKey: string, matchId: string): Uint8Array {
  const theirs = decodeBoxPublicKey(theirPublicKey);
  let shared: Uint8Array;
  try {
    shared = x25519.getSharedSecret(mine.secretKey, theirs);
  } catch {
    throw new DecryptError("The other vault's key is not usable.");
  }
  const [lo, hi] = compareBytes(mine.publicKey, theirs) <= 0 ? [mine.publicKey, theirs] : [theirs, mine.publicKey];
  return hkdf(sha256, shared, concatBytes(lo, hi), utf8(`sigil:match:v1:${matchId}`), 32);
}

export type MatchStep = "invite" | "answer" | "finish";

/** The inviter's opening: its name, a note, and its blinded list. */
export interface MatchInvite {
  v: 1;
  from: string;
  note: string;
  points: string;
}

/** The invitee's answer: its name, the inviter's list blinded again (in order), and its own blinded list. */
export interface MatchAnswer {
  v: 1;
  from: string;
  back: string;
  points: string;
}

/** The inviter's last step: the invitee's list blinded again (in order). */
export interface MatchFinish {
  v: 1;
  back: string;
}

const STEP_PATTERN = /^p1\.[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{22,}$/;

export function isMatchStep(value: unknown): value is string {
  return typeof value === "string" && value.length <= 16_000 && STEP_PATTERN.test(value);
}

const stepAad = (matchId: string, step: MatchStep) => utf8(`sigil:match:v1:${matchId}:${step}`);

export function sealMatchStep(key: Uint8Array, matchId: string, step: MatchStep, value: MatchInvite | MatchAnswer | MatchFinish): string {
  const nonce = randomBytes(24);
  const box = xchacha20poly1305(key, nonce, stepAad(matchId, step)).encrypt(utf8(JSON.stringify(value)));
  return `p1.${toBase64Url(nonce)}.${toBase64Url(box)}`;
}

export function openMatchStep<T extends MatchInvite | MatchAnswer | MatchFinish>(key: Uint8Array, matchId: string, step: MatchStep, sealed: string): T {
  if (!isMatchStep(sealed)) throw new DecryptError("That is not a match step.");
  const [, n, b] = sealed.split(".");
  let bytes: Uint8Array;
  try {
    bytes = xchacha20poly1305(key, fromBase64Url(n), stepAad(matchId, step)).decrypt(fromBase64Url(b));
  } catch {
    throw new DecryptError("This match step was not written by either vault.");
  }
  const v = JSON.parse(fromUtf8(bytes)) as Record<string, unknown>;
  return {
    ...v,
    v: 1,
    ...(typeof v.from === "string" ? { from: v.from.trim().slice(0, 80) || "Another vault" } : {}),
    ...(typeof v.note === "string" ? { note: v.note.trim().slice(0, MATCH_NOTE_CHARS) } : {}),
  } as T;
}

/** What one side sees at the end: its own items that the other side holds too, in its own words. */
export function sharedItems(items: readonly string[], places: readonly number[]): string[] {
  return places.filter((i) => i >= 0 && i < items.length).map((i) => items[i]);
}
