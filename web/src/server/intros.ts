// Introductions on the server: each vault's card (its lists under its own vault
// key, which the server cannot open, and a key made for introductions alone),
// the comparisons between two cards, the request an owner sends with their yes
// and the other owner's yes or no. Only vaults with a card open take part, so
// nobody else is compared or can compare.
//
// The server passes on boxes it cannot open (see @sigil/core introduce.ts).
// It learns who is compared with whom, and never a list, a count, a fit or a
// name: every comparison is finished the same way whatever it found, and the
// asking side drops the weak ones on its own device. Neither side's vault code
// is shown to the other until both said yes.
//
// A no is never shown as a no. When the other owner declines, the asking side
// goes on seeing the request as it was, with the same time and the same end,
// and when it runs out it closes exactly as one nobody answered. Every step
// goes into the read log of the vault that took it, and every step both took
// part in into both, and so into the seals.

import type { IntroReputation } from "@sigil/core";
import { tx, type Db } from "./db";
import { HttpError, logRead } from "./store";
import { getSignKey } from "./life";

type Row = Record<string, unknown>;

/** How many comparisons one vault may start in an hour. */
export const INTRO_COMPARES_PER_HOUR = 24;
/** How many vaults one look at the pool brings back. */
export const INTRO_CANDIDATES = 6;
export const INTRO_REQUESTS_PER_DAY = 10;
/** A comparison nobody asked an introduction for lapses after this, and both sides' secrets go with it. */
export const INTRO_COMPARE_DAYS = 14;
/** Two vaults are not compared again sooner than this. */
export const INTRO_AGAIN_DAYS = 30;
export const INTRO_WAIT_DAYS = 7;

const DAY = 86_400_000;

export type IntroState = "compared" | "sent" | "connected" | "withdrawn" | "closed";

export interface IntroCardView {
  open: boolean;
  introKey: string;
  box: string;
  reputation: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface IntroView {
  id: string;
  role: "seeker" | "candidate";
  state: IntroState;
  /** The asking side's fresh key for this introduction. */
  eph: string;
  /** The other side's introduction key, for the side that asked. */
  peerIntroKey: string | null;
  /** The asking side's blinded lists, for the side that answered, to count for itself. */
  query: string | null;
  request: string | null;
  reply: string | null;
  /** This side's own record, under its vault key. */
  box: string | null;
  /** The other side's sealed reputation, as this node counts it, when its owner shows it. */
  reputation: IntroReputation | null;
  /** The other side's vault code, once both said yes. */
  peerKey: string | null;
  roomId: string | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}

const iso = (t: number) => new Date(t).toISOString();

function card(db: Db, userId: string): Row | undefined {
  return db.prepare("SELECT * FROM intro_cards WHERE user_id = ?").get(userId) as Row | undefined;
}

function openCard(db: Db, userId: string): Row {
  const c = card(db, userId);
  if (!c || Number(c.open) !== 1) throw new HttpError(409, "Turn introductions on first.", "no_card");
  return c;
}

function logOne(db: Db, userId: string, appId: string, step: string, at: Date): void {
  logRead(db, { appId, userId }, "meet", `intro-${step}`, 0, at);
}

function logBoth(db: Db, r: Row, step: string, at: Date): void {
  for (const u of [String(r.seeker_id), String(r.candidate_id)]) logOne(db, u, String(r.id), step, at);
}

export function getIntroCard(db: Db, userId: string): IntroCardView | null {
  const c = card(db, userId);
  return c
    ? { open: Number(c.open) === 1, introKey: String(c.intro_key), box: String(c.box), reputation: Number(c.reputation) === 1, createdAt: String(c.created_at), updatedAt: String(c.updated_at) }
    : null;
}

/** Comparisons not finished into an introduction, where this vault is either side: deleted with both secrets. */
function dropOpenCompares(db: Db, userId: string): void {
  db.prepare("DELETE FROM intros WHERE (seeker_id = ? OR candidate_id = ?) AND state IN ('asked', 'answered', 'compared')").run(userId, userId);
}

/** Writes the card (a box the server cannot open), and turns introductions on or off. */
export function putIntroCard(db: Db, userId: string, input: { introKey: string; box: string; reputation: boolean; open: boolean }, at = new Date()): IntroCardView {
  return tx(db, () => {
    const have = card(db, userId);
    const other = db.prepare("SELECT user_id FROM intro_cards WHERE intro_key = ?").get(input.introKey) as Row | undefined;
    if (other && String(other.user_id) !== userId) throw new HttpError(409, "That introduction key belongs to another vault.", "taken");
    if (have && String(have.intro_key) !== input.introKey) throw new HttpError(400, "A vault's introduction key is made from its vault key and does not change.", "key_changed");
    const t = at.toISOString();
    if (have) {
      db.prepare("UPDATE intro_cards SET box = ?, reputation = ?, open = ?, updated_at = ? WHERE user_id = ?").run(input.box, input.reputation ? 1 : 0, input.open ? 1 : 0, t, userId);
    } else {
      db.prepare("INSERT INTO intro_cards (user_id, intro_key, box, reputation, open, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        userId,
        input.introKey,
        input.box,
        input.reputation ? 1 : 0,
        input.open ? 1 : 0,
        t,
        t,
      );
    }
    const was = have ? Number(have.open) === 1 : false;
    if (input.open && !was) logOne(db, userId, "introductions", "on", at);
    else if (!input.open && was) {
      dropOpenCompares(db, userId);
      logOne(db, userId, "introductions", "off", at);
    } else if (input.open) {
      // A new card makes earlier comparisons stale: what was counted is not what the card says now.
      dropOpenCompares(db, userId);
      logOne(db, userId, "introductions", "card", at);
    }
    return getIntroCard(db, userId)!;
  });
}

/** The count of kept and broken verdicts about a vault, for its fit, only when its owner shows it. */
function reputationOf(db: Db, userId: string): IntroReputation | null {
  const c = card(db, userId);
  if (!c || Number(c.reputation) !== 1) return null;
  const key = getSignKey(db, userId);
  if (!key) return { kept: 0, broken: 0, vaults: 0 };
  const r = db
    .prepare("SELECT SUM(outcome = 'kept') AS kept, SUM(outcome = 'broken') AS broken, COUNT(DISTINCT by_key) AS vaults FROM verdicts WHERE about_key = ?")
    .get(key) as Row;
  return { kept: Number(r.kept ?? 0), broken: Number(r.broken ?? 0), vaults: Number(r.vaults ?? 0) };
}

/** Two vaults already in touch through introductions, or compared lately, in either direction. */
const PAIR_BUSY = `(
  (i.seeker_id = ? AND i.candidate_id = ?) OR (i.seeker_id = ? AND i.candidate_id = ?)
) AND (i.created_at > ? OR i.state IN ('asked', 'answered', 'compared', 'sent', 'declined', 'connected'))`;

function pairBusy(db: Db, a: string, b: string, at: Date): boolean {
  return !!db.prepare(`SELECT 1 FROM intros i WHERE ${PAIR_BUSY}`).get(a, b, b, a, iso(at.getTime() - INTRO_AGAIN_DAYS * DAY));
}

/** Some vaults from the pool to compare with: by introduction key only, in no order, never ones this vault is already in touch with. */
export function introCandidates(db: Db, userId: string, at = new Date()): { introKey: string; reputation: IntroReputation | null }[] {
  openCard(db, userId);
  expireIntros(db, at);
  const since = iso(at.getTime() - INTRO_AGAIN_DAYS * DAY);
  const pool = db
    .prepare(
      `SELECT c.user_id, c.intro_key FROM intro_cards c
       WHERE c.open = 1 AND c.user_id != ?
         AND NOT EXISTS (
           SELECT 1 FROM intros i
           WHERE ((i.seeker_id = ? AND i.candidate_id = c.user_id) OR (i.seeker_id = c.user_id AND i.candidate_id = ?))
             AND (i.created_at > ? OR i.state IN ('asked', 'answered', 'compared', 'sent', 'declined', 'connected'))
         )
       ORDER BY random() LIMIT ?`,
    )
    .all(userId, userId, userId, since, INTRO_CANDIDATES) as Row[];
  return pool.map((r) => ({ introKey: String(r.intro_key), reputation: reputationOf(db, String(r.user_id)) }));
}

export interface CompareInput {
  id: string;
  toKey: string;
  eph: string;
  query: string;
  box: string;
}

/** The asking vault's blinded lists, to one vault from the pool. Nothing in it names the asking vault. */
export function askCompare(db: Db, userId: string, input: CompareInput, at = new Date()): { id: string } {
  return tx(db, () => {
    openCard(db, userId);
    const other = db.prepare("SELECT user_id FROM intro_cards WHERE intro_key = ? AND open = 1").get(input.toKey) as Row | undefined;
    if (!other) throw new HttpError(404, "That vault is not open to introductions.", "not_open");
    const peer = String(other.user_id);
    if (peer === userId) throw new HttpError(400, "That is your own card.", "self");
    if (db.prepare("SELECT 1 FROM intros WHERE id = ?").get(input.id)) throw new HttpError(409, "An introduction with this id already exists.");
    if (pairBusy(db, userId, peer, at)) throw new HttpError(409, "These two vaults were compared lately.", "compared");
    const recent = db.prepare("SELECT COUNT(*) AS n FROM intros WHERE seeker_id = ? AND created_at > ?").get(userId, iso(at.getTime() - 3600_000)) as Row;
    if (Number(recent.n) >= INTRO_COMPARES_PER_HOUR) throw new HttpError(429, `A vault may start ${INTRO_COMPARES_PER_HOUR} comparisons an hour.`, "compare_limit");
    const t = at.toISOString();
    db.prepare(
      `INSERT INTO intros (id, seeker_id, candidate_id, eph, cand_key, query, seeker_box, state, seen_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'asked', ?, ?, ?)`,
    ).run(input.id, userId, peer, input.eph, input.toKey, input.query, input.box, t, t, t);
    logOne(db, userId, input.id, "asked", at);
    return { id: input.id };
  });
}

/** Comparisons waiting for this vault's answer: the asking side's fresh key and its blinded lists, and nothing that names it. */
export function comparesToAnswer(db: Db, userId: string): { id: string; eph: string; query: string }[] {
  const c = card(db, userId);
  if (!c || Number(c.open) !== 1) return [];
  return (db.prepare("SELECT id, eph, query FROM intros WHERE candidate_id = ? AND state = 'asked' ORDER BY created_at LIMIT 50").all(userId) as Row[]).map((r) => ({
    id: String(r.id),
    eph: String(r.eph),
    query: String(r.query),
  }));
}

function row(db: Db, userId: string, id: string): Row {
  const r = db.prepare("SELECT * FROM intros WHERE id = ? AND (seeker_id = ? OR candidate_id = ?)").get(id, userId, userId) as Row | undefined;
  if (!r) throw new HttpError(404, "That introduction was not found.", "no_intro");
  return r;
}

/** This vault answers a comparison: the asking lists blinded again and shuffled, its own blinded, and its secret kept under its own vault key. */
export function answerCompare(db: Db, userId: string, id: string, input: { answer: string; box: string }, at = new Date()): void {
  tx(db, () => {
    const r = row(db, userId, id);
    if (String(r.candidate_id) !== userId) throw new HttpError(403, "Only the vault that was asked answers.", "not_candidate");
    if (r.state !== "asked") throw new HttpError(409, "This comparison was already answered.", "answered");
    openCard(db, userId);
    db.prepare("UPDATE intros SET answer = ?, candidate_box = ?, state = 'answered', updated_at = ? WHERE id = ?").run(input.answer, input.box, at.toISOString(), id);
    logOne(db, userId, id, "answered", at);
  });
}

/** Comparisons this vault asked for that were answered: it counts them on its own device. */
export function comparesToFinish(db: Db, userId: string): { id: string; eph: string; peerIntroKey: string; answer: string; box: string }[] {
  return (db.prepare("SELECT id, eph, cand_key, answer, seeker_box FROM intros WHERE seeker_id = ? AND state = 'answered' ORDER BY created_at LIMIT 50").all(userId) as Row[]).map((r) => ({
    id: String(r.id),
    eph: String(r.eph),
    peerIntroKey: String(r.cand_key),
    answer: String(r.answer),
    box: String(r.seeker_box),
  }));
}

/** The asking vault finished counting. Every comparison is finished the same way, whatever it found, so the server learns no fit. */
export function finishCompare(db: Db, userId: string, id: string, input: { box: string }, at = new Date()): void {
  tx(db, () => {
    const r = row(db, userId, id);
    if (String(r.seeker_id) !== userId) throw new HttpError(403, "Only the vault that asked finishes a comparison.", "not_seeker");
    if (r.state !== "answered") throw new HttpError(409, r.state === "asked" ? "The other vault has not answered yet." : "This comparison is finished.", "not_answered");
    // The answer has done its work: only the asking side's own record of the counts stays.
    db.prepare("UPDATE intros SET seeker_box = ?, answer = NULL, state = 'compared', seen_at = ?, updated_at = ? WHERE id = ?").run(input.box, at.toISOString(), at.toISOString(), id);
    logOne(db, userId, id, "compared", at);
  });
}

/** The owner says not now to a suggestion. The other side is never told; both secrets are deleted. */
export function dismissIntro(db: Db, userId: string, id: string, at = new Date()): void {
  tx(db, () => {
    const r = row(db, userId, id);
    if (String(r.seeker_id) !== userId) throw new HttpError(404, "That introduction was not found.", "no_intro");
    if (r.state !== "compared") throw new HttpError(409, "Only a suggestion that was not sent can be put aside.", "not_compared");
    db.prepare("UPDATE intros SET state = 'dismissed', query = NULL, answer = NULL, seeker_box = NULL, candidate_box = NULL, seen_at = ?, updated_at = ? WHERE id = ?").run(at.toISOString(), at.toISOString(), id);
    logOne(db, userId, id, "dismissed", at);
  });
}

/** The owner's yes: the introduction goes to the other vault, which sees the name and line and counts the fit itself. */
export function sendIntro(db: Db, userId: string, id: string, input: { request: string; box: string }, at = new Date()): IntroView {
  return tx(db, () => {
    expireIntros(db, at);
    const r = row(db, userId, id);
    if (String(r.seeker_id) !== userId) throw new HttpError(403, "Only the vault that asked sends the introduction.", "not_seeker");
    if (r.state !== "compared") throw new HttpError(409, "This introduction was already sent, or is over.", "not_compared");
    const sent = db.prepare("SELECT COUNT(*) AS n FROM intros WHERE seeker_id = ? AND sent_at > ?").get(userId, iso(at.getTime() - DAY)) as Row;
    if (Number(sent.n) >= INTRO_REQUESTS_PER_DAY) throw new HttpError(429, `A vault may send ${INTRO_REQUESTS_PER_DAY} introductions a day.`, "request_limit");
    const t = at.toISOString();
    db.prepare("UPDATE intros SET request = ?, seeker_box = ?, state = 'sent', sent_at = ?, expires_at = ?, seen_at = ?, updated_at = ? WHERE id = ?").run(
      input.request,
      input.box,
      t,
      iso(at.getTime() + INTRO_WAIT_DAYS * DAY),
      t,
      t,
      id,
    );
    logBoth(db, r, "sent", at);
    return view(db, row(db, userId, id), userId);
  });
}

/** The other owner's yes: both said yes, so the two are connected and each may see the other's vault code. */
export function acceptIntro(db: Db, userId: string, id: string, input: { reply: string; box: string }, at = new Date()): IntroView {
  return tx(db, () => {
    expireIntros(db, at);
    const r = row(db, userId, id);
    if (String(r.candidate_id) !== userId) throw new HttpError(403, "Only the vault the introduction went to says yes to it.", "not_candidate");
    if (r.state !== "sent") throw new HttpError(409, "This introduction is no longer waiting.", "not_waiting");
    const t = at.toISOString();
    db.prepare("UPDATE intros SET reply = ?, candidate_box = ?, state = 'connected', seen_at = ?, updated_at = ? WHERE id = ?").run(input.reply, input.box, t, t, id);
    logBoth(db, r, "connected", at);
    return view(db, row(db, userId, id), userId);
  });
}

/** The other owner's no. It ends the introduction for them at once; the asking side is told nothing, now or later. */
export function declineIntro(db: Db, userId: string, id: string, at = new Date()): void {
  tx(db, () => {
    expireIntros(db, at);
    const r = row(db, userId, id);
    if (String(r.candidate_id) !== userId) throw new HttpError(403, "Only the vault the introduction went to says no to it.", "not_candidate");
    if (r.state !== "sent") throw new HttpError(409, "This introduction is no longer waiting.", "not_waiting");
    // seen_at stays as it was: what the asking side sees does not move.
    db.prepare("UPDATE intros SET state = 'declined', candidate_box = NULL, updated_at = ? WHERE id = ?").run(at.toISOString(), id);
    logOne(db, userId, id, "declined", at);
  });
}

/** The asking owner takes an introduction back before it is answered. */
export function withdrawIntro(db: Db, userId: string, id: string, at = new Date()): void {
  tx(db, () => {
    expireIntros(db, at);
    const r = row(db, userId, id);
    if (String(r.seeker_id) !== userId) throw new HttpError(403, "Only the vault that sent an introduction takes it back.", "not_seeker");
    // A declined one is taken back just like one still waiting: the asking side cannot tell them apart.
    if (r.state !== "sent" && r.state !== "declined") throw new HttpError(409, "This introduction is not waiting.", "not_waiting");
    const t = at.toISOString();
    db.prepare("UPDATE intros SET state = 'withdrawn', candidate_box = NULL, seen_at = ?, updated_at = ? WHERE id = ?").run(t, t, id);
    logOne(db, userId, id, "withdrawn", at);
    if (r.state === "sent") logOne(db, String(r.candidate_id), id, "withdrawn", at);
  });
}

/** This side's own record, under its vault key. */
export function setIntroBox(db: Db, userId: string, id: string, box: string, at = new Date()): void {
  tx(db, () => {
    const r = row(db, userId, id);
    const seeker = String(r.seeker_id) === userId;
    if (seeker ? r.state === "dismissed" : !["answered", "sent", "connected"].includes(String(r.state))) throw new HttpError(409, "This introduction keeps no record.", "over");
    db.prepare(`UPDATE intros SET ${seeker ? "seeker_box" : "candidate_box"} = ?, updated_at = ? WHERE id = ?`).run(box, at.toISOString(), id);
  });
}

/** The room the two meet in, opened by the asking vault once both said yes. */
export function linkIntroRoom(db: Db, userId: string, id: string, roomId: string, at = new Date()): IntroView {
  return tx(db, () => {
    const r = row(db, userId, id);
    if (String(r.seeker_id) !== userId) throw new HttpError(403, "The vault that asked opens the room.", "not_seeker");
    if (r.state !== "connected") throw new HttpError(409, "A room follows a yes from both.", "not_connected");
    if (r.room_id != null) throw new HttpError(409, "This introduction has its room.", "has_room");
    const room = db.prepare("SELECT host_id FROM rooms WHERE id = ?").get(roomId) as Row | undefined;
    if (!room || String(room.host_id) !== userId) throw new HttpError(404, "That room was not found.", "no_room");
    db.prepare("UPDATE intros SET room_id = ?, updated_at = ? WHERE id = ?").run(roomId, at.toISOString(), id);
    logBoth(db, r, "room", at);
    return view(db, row(db, userId, id), userId);
  });
}

/** The owner takes an introduction that is over off their list. It is deleted once neither side keeps it. */
export function removeIntro(db: Db, userId: string, id: string, at = new Date()): void {
  tx(db, () => {
    expireIntros(db, at);
    const r = row(db, userId, id);
    const seeker = String(r.seeker_id) === userId;
    const state = String(r.state);
    if (seeker && (state === "sent" || state === "declined")) throw new HttpError(409, "Take the introduction back before removing it.", "waiting");
    if (!seeker && state === "sent") throw new HttpError(409, "Say yes or no before removing it.", "waiting");
    if (seeker && (state === "asked" || state === "answered" || state === "compared")) throw new HttpError(409, "Put the suggestion aside instead.", "suggestion");
    db.prepare(`UPDATE intros SET ${seeker ? "seeker_hidden" : "candidate_hidden"} = 1, updated_at = ? WHERE id = ?`).run(at.toISOString(), id);
    db.prepare("DELETE FROM intros WHERE id = ? AND seeker_hidden = 1 AND (candidate_hidden = 1 OR state IN ('declined', 'withdrawn', 'expired'))").run(id);
  });
}

/**
 * Runs out what is due: an introduction nobody said yes to closes after its
 * days, a declined one at the very same time, and a comparison nobody asked an
 * introduction for lapses with both secrets.
 */
export function expireIntros(db: Db, at = new Date()): void {
  const now = at.toISOString();
  const due = db.prepare("SELECT * FROM intros WHERE state IN ('sent', 'declined') AND expires_at <= ?").all(now) as Row[];
  for (const r of due) {
    db.prepare("UPDATE intros SET state = 'expired', candidate_box = NULL, seen_at = expires_at, updated_at = ? WHERE id = ?").run(now, String(r.id));
    logOne(db, String(r.seeker_id), String(r.id), "closed", at);
    if (r.state === "sent") logOne(db, String(r.candidate_id), String(r.id), "expired", at);
  }
  db.prepare("DELETE FROM intros WHERE state IN ('asked', 'answered', 'compared') AND created_at < ?").run(iso(at.getTime() - INTRO_COMPARE_DAYS * DAY));
  db.prepare("DELETE FROM intros WHERE state = 'dismissed' AND created_at < ?").run(iso(at.getTime() - INTRO_AGAIN_DAYS * DAY));
}

const SEEKER_STATE: Record<string, IntroState> = { compared: "compared", sent: "sent", declined: "sent", connected: "connected", withdrawn: "withdrawn", expired: "closed" };

function view(db: Db, r: Row, userId: string): IntroView {
  const seeker = String(r.seeker_id) === userId;
  const peer = seeker ? String(r.candidate_id) : String(r.seeker_id);
  const connected = r.state === "connected";
  const peerBox = connected ? (db.prepare("SELECT public_key FROM box_keys WHERE user_id = ?").get(peer) as Row | undefined) : undefined;
  const str = (v: unknown) => (v == null ? null : String(v));
  return {
    id: String(r.id),
    role: seeker ? "seeker" : "candidate",
    state: seeker ? SEEKER_STATE[String(r.state)] : connected ? "connected" : "sent",
    eph: String(r.eph),
    peerIntroKey: seeker ? String(r.cand_key) : null,
    query: seeker ? null : str(r.query),
    request: str(r.request),
    reply: str(r.reply),
    box: str(seeker ? r.seeker_box : r.candidate_box),
    reputation: reputationOf(db, peer),
    peerKey: peerBox ? String(peerBox.public_key) : null,
    roomId: str(r.room_id),
    expiresAt: str(r.expires_at),
    createdAt: String(r.created_at),
    updatedAt: String(seeker ? r.seen_at : r.updated_at),
  };
}

/** Everything this vault sees: its ranked suggestions, the introductions it sent, and those sent to it that wait for its yes. */
export function listIntros(db: Db, userId: string, at = new Date()): { intros: IntroView[]; comparing: number } {
  expireIntros(db, at);
  const rows = db
    .prepare(
      `SELECT * FROM intros WHERE
         (seeker_id = ? AND seeker_hidden = 0 AND state IN ('compared', 'sent', 'declined', 'connected', 'withdrawn', 'expired'))
         OR (candidate_id = ? AND candidate_hidden = 0 AND state IN ('sent', 'connected'))
       ORDER BY created_at DESC LIMIT 200`,
    )
    .all(userId, userId) as Row[];
  const comparing = db.prepare("SELECT COUNT(*) AS n FROM intros WHERE seeker_id = ? AND state IN ('asked', 'answered')").get(userId) as Row;
  return { intros: rows.map((r) => view(db, r, userId)), comparing: Number(comparing.n) };
}
