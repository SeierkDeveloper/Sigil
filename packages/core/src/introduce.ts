// Introductions: your self finds people worth meeting, ranks them by fit, and
// nothing that names you leaves your vault without your yes, and theirs.
//
// An owner who turns introductions on writes a card on their own device: what
// they are about (skills, interests, work, places) and what they look for. The
// card stays in their vault, encrypted under the vault key. Only vaults with a
// card take part: nobody else is ever compared, and nobody else can compare.
//
// Comparing two cards is a Diffie-Hellman private set intersection on
// ristretto255, as private matching is, with one difference: the vault that
// asks learns only how many items meet, never which, and the vault that
// answers learns nothing at all, not even who asked.
//
//   every item is hashed to a point          P(x) = hash_to_ristretto255("sigil-intro-v1", x)
//   the asking vault blinds both lists       A_i = a * P(about_i)   S_i = a * P(seeking_i)
//   the other vault blinds them again and    b * A, b * S           (each list shuffled)
//     blinds its own two lists               b * P(about_j), b * P(seeking_j)   (in order)
//   the asking vault finishes those          W = a * b * P(...)
//
// The asking vault then counts three things: items both are about, what it
// looks for that the other is about, and what the other looks for that it is
// about. Because the lists blinded twice come back shuffled, it cannot tell
// which of its own items met. The two lists stay blinded, the secrets a and b
// are thrown away (b is kept, encrypted under the other vault's key, only
// until an introduction is asked for or the comparison lapses).
//
// Neither vault learns who the other is while comparing. The asking vault
// writes to a key made for introductions alone (not its vault code), from a
// fresh key of its own, so neither side holds anything it could use to reach
// the other. The fit is shown as a number, ranked, with no name.
//
// Only when the owner says yes does an introduction go out: their name, a
// line, the counts and the finished points, so the other vault checks the
// counts itself and sees which of its own items fit. Only when that owner says
// yes too are the two connected: each learns the other's name and vault code,
// the things they share, and the two vaults open an encrypted room. A no is
// never shown as a no: on the asking side it reads exactly like a request
// nobody answered, until it runs out.
//
// Every step is encrypted under a key only the two vaults can derive, and the
// server, which passes the steps on, reads none of it.

import { ristretto255, ristretto255_hasher, x25519 } from "@noble/curves/ed25519.js";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf as hkdfSync } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { boxKeyPairFromSecret, decodeBoxPublicKey, type BoxKeyPair } from "./box";
import { DecryptError, hkdf, randomBytes } from "./crypto";
import { compareBytes, concatBytes, fromBase64Url, fromUtf8, toBase64Url, toHex, utf8 } from "./encoding";
import { MATCH_ITEM_CHARS, normalizeMatchItem } from "./match";

const Point = ristretto255.Point;
const ORDER = Point.Fn.ORDER;
const DST = "sigil-intro-v1";

/** How many items one list of a card holds: enough to say who you are, too few to probe the pool. */
export const INTRO_MAX_ITEMS = 30;
/** A card says at least this much about its owner before it is compared. */
export const INTRO_MIN_ABOUT = 3;
export const INTRO_NAME_CHARS = 80;
export const INTRO_NOTE_CHARS = 300;
/** A comparison below this many points is dropped on the asking device, and nothing of it is shown. */
export const INTRO_MIN_POINTS = 2;
/** How long an introduction waits for the other side's yes. */
export const INTRO_DAYS = 7;

// ---------------------------------------------------------------- the card

/** An owner's card, kept in their own vault. Nothing on it leaves the device as written. */
export interface IntroCard {
  v: 1;
  /** The name shown to the other side once this owner says yes. */
  name: string;
  /** A line about what this owner hopes for, shown with the name. */
  note: string;
  /** What this owner is about: skills, interests, work, places. */
  about: string[];
  /** What this owner looks for. */
  seeking: string[];
  /** Whether the node shows the count of kept and broken verdicts about this vault with its fit. */
  reputation: boolean;
}

/** A list of a card, cleaned: each item once by its normalized form, at most INTRO_MAX_ITEMS. */
export function cleanIntroItems(list: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const shown = String(raw ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MATCH_ITEM_CHARS);
    const key = normalizeMatchItem(shown);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(shown);
    if (out.length >= INTRO_MAX_ITEMS) break;
  }
  return out;
}

export function cleanIntroCard(value: unknown): IntroCard {
  const o = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return {
    v: 1,
    name: cleanText(o.name, INTRO_NAME_CHARS),
    note: cleanText(o.note, INTRO_NOTE_CHARS),
    about: cleanIntroItems(Array.isArray(o.about) ? o.about : []),
    seeking: cleanIntroItems(Array.isArray(o.seeking) ? o.seeking : []),
    reputation: o.reputation === true,
  };
}

/** Why a card cannot be compared yet, or null when it can. */
export function introCardProblem(card: IntroCard): string | null {
  if (!card.name) return "Give the name the other side sees once you both say yes.";
  if (card.about.length < INTRO_MIN_ABOUT) return `Say at least ${INTRO_MIN_ABOUT} things you are about.`;
  if (!card.seeking.length) return "Say at least one thing you look for.";
  return null;
}

const cleanText = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

// ---------------------------------------------------------------- keys

/** The vault's key for introductions: made from the vault key, never its vault code, so the pool never learns how to reach a vault. */
export async function introKeyPair(vaultKey: Uint8Array): Promise<BoxKeyPair> {
  return boxKeyPairFromSecret(await hkdf(vaultKey, "sigil:intro:key:v1"));
}

/** The key only the two sides can make: X25519 of the asking side's fresh key and the other's introduction key, bound to the introduction. */
export function introPairKey(mine: BoxKeyPair, theirPublicKey: string, introId: string): Uint8Array {
  const theirs = decodeBoxPublicKey(theirPublicKey);
  let shared: Uint8Array;
  try {
    shared = x25519.getSharedSecret(mine.secretKey, theirs);
  } catch {
    throw new DecryptError("The other side's key is not usable.");
  }
  const [lo, hi] = compareBytes(mine.publicKey, theirs) <= 0 ? [mine.publicKey, theirs] : [theirs, mine.publicKey];
  return hkdfSync(sha256, shared, concatBytes(lo, hi), utf8(`sigil:intro:v1:${introId}`), 32);
}

// ---------------------------------------------------------------- blinding

/** A fresh secret scalar, uniform modulo the group order. */
export function newIntroSecret(): string {
  const n = BigInt(`0x${toHex(randomBytes(64))}`) % ORDER;
  return (n === 0n ? 1n : n).toString(16).padStart(64, "0");
}

const scalar = (secret: string) => {
  if (!/^[0-9a-f]{64}$/.test(secret)) throw new Error("That is not an introduction secret.");
  const n = BigInt(`0x${secret}`) % ORDER;
  if (n === 0n) throw new Error("That is not an introduction secret.");
  return n;
};

/** Items hashed to points and blinded with a secret, in the list's order. */
export function blindIntroItems(items: readonly string[], secret: string): Uint8Array[] {
  const s = scalar(secret);
  return items.map((x) => ristretto255_hasher.hashToCurve(utf8(normalizeMatchItem(x)), { DST }).multiply(s).toBytes());
}

/** The other side's points, blinded again, in the same order. A point that is not one is refused. */
export function reblindIntro(points: readonly Uint8Array[], secret: string): Uint8Array[] {
  const s = scalar(secret);
  return points.map((p) => {
    let point;
    try {
      point = Point.fromBytes(p);
    } catch {
      throw new DecryptError("The other side sent something that is not an introduction point.");
    }
    if (point.is0()) throw new DecryptError("The other side sent something that is not an introduction point.");
    return point.multiply(s).toBytes();
  });
}

/** A copy in random order, so the side that gets it back cannot tell which of its items met. */
export function shuffled<T>(list: readonly T[]): T[] {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    // Rejection keeps every order equally likely.
    const limit = Math.floor(0x1_0000_0000 / (i + 1)) * (i + 1);
    let r: number;
    do {
      const b = randomBytes(4);
      r = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
    } while (r >= limit);
    const j = r % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export function packIntroPoints(points: readonly Uint8Array[]): string {
  return toBase64Url(concatBytes(...points));
}

export function unpackIntroPoints(text: string, max = INTRO_MAX_ITEMS): Uint8Array[] {
  const bytes = fromBase64Url(text);
  if (bytes.length % 32 !== 0 || bytes.length / 32 > max) throw new DecryptError("An introduction step holds a damaged list.");
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += 32) out.push(bytes.slice(i, i + 32));
  return out;
}

// ---------------------------------------------------------------- the steps, between the two sides only

export type IntroStep = "query" | "answer" | "request" | "reply";

/** The asking side's two lists, blinded. Nothing in it names the asking vault. */
export interface IntroQuery {
  v: 1;
  about: string;
  seeking: string;
}

/** The other side's answer: the asking lists blinded again and shuffled, and its own two lists blinded, in order. */
export interface IntroAnswer {
  v: 1;
  aboutBack: string;
  seekingBack: string;
  about: string;
  seeking: string;
}

/** What meets, as counts, from the point of view of the side that holds them. */
export interface IntroCounts {
  /** Items both are about. */
  common: number;
  /** What this side looks for that the other is about. */
  found: number;
  /** What the other looks for that this side is about. */
  wanted: number;
}

/** What meets, in this side's own words: its items that the other holds. */
export interface IntroOverlap {
  /** This side's about items that the other is about too. */
  common: string[];
  /** This side's seeking items that the other is about. */
  found: string[];
  /** This side's about items that the other looks for. */
  wanted: string[];
}

/** The owner's yes: an introduction, with the counts and the finished points the other vault checks them by. */
export interface IntroRequest {
  v: 1;
  from: string;
  note: string;
  /** The counts as the asking side saw them. */
  fit: IntroCounts;
  /** The other side's own lists, blinded by both, in its order. */
  about: string;
  seeking: string;
}

/** The other owner's yes: their name, a line, and what the two share in their own words. */
export interface IntroReply {
  v: 1;
  from: string;
  note: string;
  shared: IntroOverlap;
}

const STEP_PATTERN = /^n1\.[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{22,}$/;

export function isIntroStep(value: unknown): value is string {
  return typeof value === "string" && value.length <= 16_000 && STEP_PATTERN.test(value);
}

const stepAad = (introId: string, step: IntroStep) => utf8(`sigil:intro:v1:${introId}:${step}`);

export function sealIntroStep(key: Uint8Array, introId: string, step: IntroStep, value: IntroQuery | IntroAnswer | IntroRequest | IntroReply): string {
  const nonce = randomBytes(24);
  return `n1.${toBase64Url(nonce)}.${toBase64Url(xchacha20poly1305(key, nonce, stepAad(introId, step)).encrypt(utf8(JSON.stringify(value))))}`;
}

const count = (v: unknown) => Math.max(0, Math.min(INTRO_MAX_ITEMS * 2, Math.floor(Number(v) || 0)));
const words = (v: unknown) => (Array.isArray(v) ? cleanIntroItems(v) : []);

export function openIntroStep<T extends IntroQuery | IntroAnswer | IntroRequest | IntroReply>(key: Uint8Array, introId: string, step: IntroStep, sealed: string): T {
  if (!isIntroStep(sealed)) throw new DecryptError("That is not an introduction step.");
  const [, n, b] = sealed.split(".");
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(fromUtf8(xchacha20poly1305(key, fromBase64Url(n), stepAad(introId, step)).decrypt(fromBase64Url(b)))) as Record<string, unknown>;
  } catch {
    throw new DecryptError("This introduction step was not written by either side.");
  }
  const str = (k: string) => (typeof v[k] === "string" ? (v[k] as string) : "");
  if (step === "query") return { v: 1, about: str("about"), seeking: str("seeking") } as T;
  if (step === "answer") return { v: 1, aboutBack: str("aboutBack"), seekingBack: str("seekingBack"), about: str("about"), seeking: str("seeking") } as T;
  const from = cleanText(v.from, INTRO_NAME_CHARS) || "Another vault";
  const note = cleanText(v.note, INTRO_NOTE_CHARS);
  if (step === "request") {
    const f = (v.fit ?? {}) as Record<string, unknown>;
    return { v: 1, from, note, fit: { common: count(f.common), found: count(f.found), wanted: count(f.wanted) }, about: str("about"), seeking: str("seeking") } as T;
  }
  const s = (v.shared ?? {}) as Record<string, unknown>;
  return { v: 1, from, note, shared: { common: words(s.common), found: words(s.found), wanted: words(s.wanted) } } as T;
}

// ---------------------------------------------------------------- each side's part

/** The asking side's opening: both lists blinded with its secret. */
export function makeIntroQuery(card: Pick<IntroCard, "about" | "seeking">, secret: string): IntroQuery {
  return { v: 1, about: packIntroPoints(blindIntroItems(card.about, secret)), seeking: packIntroPoints(blindIntroItems(card.seeking, secret)) };
}

/** The other side's answer, made with a fresh secret: the asking lists blinded again and shuffled, its own blinded in order. */
export function makeIntroAnswer(query: IntroQuery, card: Pick<IntroCard, "about" | "seeking">, secret: string): IntroAnswer {
  return {
    v: 1,
    aboutBack: packIntroPoints(shuffled(reblindIntro(unpackIntroPoints(query.about), secret))),
    seekingBack: packIntroPoints(shuffled(reblindIntro(unpackIntroPoints(query.seeking), secret))),
    about: packIntroPoints(blindIntroItems(card.about, secret)),
    seeking: packIntroPoints(blindIntroItems(card.seeking, secret)),
  };
}

const keyOf = (p: Uint8Array) => toBase64Url(p);
const hits = (points: readonly Uint8Array[], among: readonly Uint8Array[]) => {
  const set = new Set(among.map(keyOf));
  return points.map((p) => set.has(keyOf(p)));
};

/**
 * The asking side finishes: the other's lists blinded by both, and the counts.
 * The shuffled lists say how many of its items met and never which.
 */
export function finishIntro(answer: IntroAnswer, secret: string): { counts: IntroCounts; about: string; seeking: string } {
  const aboutBack = unpackIntroPoints(answer.aboutBack);
  const seekingBack = unpackIntroPoints(answer.seekingBack);
  const theirAbout = reblindIntro(unpackIntroPoints(answer.about), secret);
  const theirSeeking = reblindIntro(unpackIntroPoints(answer.seeking), secret);
  const n = (xs: boolean[]) => xs.filter(Boolean).length;
  return {
    counts: { common: n(hits(theirAbout, aboutBack)), found: n(hits(theirAbout, seekingBack)), wanted: n(hits(theirSeeking, aboutBack)) },
    about: packIntroPoints(theirAbout),
    seeking: packIntroPoints(theirSeeking),
  };
}

/**
 * The side that answered reads a request: from the query it kept, its secret
 * and its own lists, it counts for itself and sees which of its own items fit.
 */
export function readIntroRequest(query: IntroQuery, request: Pick<IntroRequest, "about" | "seeking">, card: Pick<IntroCard, "about" | "seeking">, secret: string): IntroOverlap {
  const askAbout = reblindIntro(unpackIntroPoints(query.about), secret);
  const askSeeking = reblindIntro(unpackIntroPoints(query.seeking), secret);
  const mineAbout = unpackIntroPoints(request.about);
  const mineSeeking = unpackIntroPoints(request.seeking);
  if (mineAbout.length !== card.about.length || mineSeeking.length !== card.seeking.length) throw new DecryptError("The introduction does not carry this vault's lists.");
  const pick = (items: readonly string[], marks: boolean[]) => items.filter((_, i) => marks[i]);
  return {
    common: pick(card.about, hits(mineAbout, askAbout)),
    wanted: pick(card.about, hits(mineAbout, askSeeking)),
    found: pick(card.seeking, hits(mineSeeking, askAbout)),
  };
}

export function overlapCounts(o: IntroOverlap): IntroCounts {
  return { common: o.common.length, found: o.found.length, wanted: o.wanted.length };
}

/** The same counts seen from the other side. */
export function flipCounts(c: IntroCounts): IntroCounts {
  return { common: c.common, found: c.wanted, wanted: c.found };
}

export function sameCounts(a: IntroCounts, b: IntroCounts): boolean {
  return a.common === b.common && a.found === b.found && a.wanted === b.wanted;
}

// ---------------------------------------------------------------- ranking

export interface IntroReputation {
  kept: number;
  broken: number;
  /** Distinct vaults that gave a verdict. */
  vaults: number;
}

/** Points of overlap: a match between what one looks for and what the other is, counts twice; both ways, two more. */
export function introPoints(c: IntroCounts): number {
  return c.common + 2 * c.found + 2 * c.wanted + (c.found > 0 && c.wanted > 0 ? 2 : 0);
}

/**
 * The fit, from 0 to 100: the overlap, rising quickly at first and then
 * slowly, weighed by reputation when the other side shows it. With no
 * reputation shown, or none yet, it counts as halfway: (kept + 1) / (all + 2).
 */
export function introFit(c: IntroCounts, reputation?: IntroReputation | null): number {
  const overlap = 1 - Math.exp(-introPoints(c) / 5);
  const trust = reputation ? (reputation.kept + 1) / (reputation.kept + reputation.broken + 2) : 0.5;
  return Math.round(100 * overlap * (0.6 + 0.4 * trust));
}

/** Best first: by fit, then by points, then the newer. */
export function rankIntros<T extends { fit: number; counts: IntroCounts; at: string }>(list: readonly T[]): T[] {
  return [...list].sort((x, y) => y.fit - x.fit || introPoints(y.counts) - introPoints(x.counts) || y.at.localeCompare(x.at));
}

/** The fit in words, for a line under a ranked suggestion. */
export function introFitText(c: IntroCounts): string {
  const parts: string[] = [];
  const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  if (c.found) parts.push(`${n(c.found, "thing", "things")} you look for`);
  if (c.wanted) parts.push(`${n(c.wanted, "thing", "things")} they look for in you`);
  if (c.common) parts.push(`${n(c.common, "thing", "things")} in common`);
  return parts.length ? parts.join(", ") : "Nothing in common yet";
}
