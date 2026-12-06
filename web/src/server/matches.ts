// Private matching on the server: an invite from one vault to another (by the
// public key in the other's vault code), the answer, and the inviter's last
// step. The server sees whose step is next and passes on boxes it cannot open:
// every step is encrypted under a key only the two vaults can derive, and the
// lists inside are blinded besides (see @sigil/core match.ts). Either side can
// stop a match that is not done. Every step goes into both owners' read logs,
// and so into both seals.

import { tx, type Db } from "./db";
import { HttpError, logRead } from "./store";
import { userByBoxKey } from "./inbox";

type Row = Record<string, unknown>;

export const MATCH_INVITES_PER_HOUR = 10;
export type MatchState = "invited" | "answered" | "done" | "declined" | "stopped";

export interface MatchView {
  id: string;
  role: "inviter" | "invitee";
  myKey: string;
  peerKey: string;
  invite: string;
  answer: string | null;
  finish: string | null;
  /** This side's own record, under its vault key. */
  box: string | null;
  state: MatchState;
  createdAt: string;
  updatedAt: string;
}

function view(r: Row, userId: string): MatchView {
  const role = String(r.inviter_id) === userId ? "inviter" : "invitee";
  const box = role === "inviter" ? r.inviter_box : r.invitee_box;
  return {
    id: String(r.id),
    role,
    myKey: String(role === "inviter" ? r.inviter_key : r.invitee_key),
    peerKey: String(role === "inviter" ? r.invitee_key : r.inviter_key),
    invite: String(r.invite),
    answer: r.answer == null ? null : String(r.answer),
    finish: r.finish == null ? null : String(r.finish),
    box: box == null ? null : String(box),
    state: r.state as MatchState,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function mine(db: Db, userId: string, matchId: string): Row {
  const r = db.prepare("SELECT * FROM matches WHERE id = ? AND (inviter_id = ? OR invitee_id = ?)").get(matchId, userId, userId) as Row | undefined;
  if (!r) throw new HttpError(404, "That match was not found.", "no_match");
  return r;
}

function logBoth(db: Db, r: Row, step: string, at = new Date()): void {
  for (const userId of [String(r.inviter_id), String(r.invitee_id)]) logRead(db, { appId: String(r.id), userId }, "meet", `match-${step}`, 0, at);
}

export function listMatches(db: Db, userId: string): MatchView[] {
  return (
    db
      .prepare("SELECT * FROM matches WHERE (inviter_id = ? AND inviter_removed = 0) OR (invitee_id = ? AND invitee_removed = 0) ORDER BY created_at DESC LIMIT 100")
      .all(userId, userId) as Row[]
  ).map((r) => view(r, userId));
}

/** The matches waiting for this vault's last step: it invited, the other side answered. */
export function matchesToFinish(db: Db, userId: string): MatchView[] {
  return (db.prepare("SELECT * FROM matches WHERE inviter_id = ? AND state = 'answered'").all(userId) as Row[]).map((r) => view(r, userId));
}

export interface MatchInviteInput {
  id: string;
  toKey: string;
  invite: string;
  box: string;
}

export function inviteMatch(db: Db, userId: string, input: MatchInviteInput, at = new Date()): MatchView {
  return tx(db, () => {
    const me = db.prepare("SELECT public_key FROM box_keys WHERE user_id = ?").get(userId) as Row | undefined;
    if (!me) throw new HttpError(409, "Your vault has no public key yet. Reload it and try again.", "no_box");
    const peer = userByBoxKey(db, input.toKey);
    if (!peer) throw new HttpError(404, "No vault on this site has that vault code.", "no_vault");
    if (peer === userId) throw new HttpError(400, "That is your own vault code.", "self");
    if (db.prepare("SELECT 1 FROM matches WHERE id = ?").get(input.id)) throw new HttpError(409, "A match with this id already exists.");
    const recent = db.prepare("SELECT COUNT(*) AS n FROM matches WHERE inviter_id = ? AND created_at > ?").get(userId, new Date(at.getTime() - 3600_000).toISOString()) as Row;
    if (Number(recent.n) >= MATCH_INVITES_PER_HOUR) throw new HttpError(429, `A vault may start ${MATCH_INVITES_PER_HOUR} matches an hour.`, "match_limit");
    const open = db.prepare("SELECT 1 FROM matches WHERE inviter_id = ? AND invitee_id = ? AND state IN ('invited', 'answered')").get(userId, peer);
    if (open) throw new HttpError(409, "There is already an open match with that vault. Stop it first.", "open_match");
    const t = at.toISOString();
    db.prepare(
      `INSERT INTO matches (id, inviter_id, invitee_id, inviter_key, invitee_key, invite, inviter_box, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'invited', ?, ?)`,
    ).run(input.id, userId, peer, String(me.public_key), input.toKey, input.invite, input.box, t, t);
    const r = mine(db, userId, input.id);
    logBoth(db, r, "invited", at);
    return view(r, userId);
  });
}

/** The invitee says yes with its own blinded list. */
export function answerMatch(db: Db, userId: string, matchId: string, input: { answer: string; box: string }, at = new Date()): MatchView {
  return tx(db, () => {
    const r = mine(db, userId, matchId);
    if (String(r.invitee_id) !== userId) throw new HttpError(403, "Only the vault that was invited can answer.", "not_invitee");
    if (r.state !== "invited") throw new HttpError(409, "This match was already answered.", "answered");
    db.prepare("UPDATE matches SET answer = ?, invitee_box = ?, state = 'answered', updated_at = ? WHERE id = ?").run(input.answer, input.box, at.toISOString(), matchId);
    logBoth(db, r, "answered", at);
    return view(mine(db, userId, matchId), userId);
  });
}

/** The inviter's last step; its own record is replaced too (the secret it no longer needs is gone from it). */
export function finishMatch(db: Db, userId: string, matchId: string, input: { finish: string; box: string }, at = new Date()): MatchView {
  return tx(db, () => {
    const r = mine(db, userId, matchId);
    if (String(r.inviter_id) !== userId) throw new HttpError(403, "Only the vault that started the match can finish it.", "not_inviter");
    if (r.state !== "answered") throw new HttpError(409, r.state === "invited" ? "The other vault has not answered yet." : "This match is over.", "not_answered");
    db.prepare("UPDATE matches SET finish = ?, inviter_box = ?, state = 'done', updated_at = ? WHERE id = ?").run(input.finish, input.box, at.toISOString(), matchId);
    logBoth(db, r, "done", at);
    return view(mine(db, userId, matchId), userId);
  });
}

export function declineMatch(db: Db, userId: string, matchId: string, at = new Date()): void {
  tx(db, () => {
    const r = mine(db, userId, matchId);
    if (String(r.invitee_id) !== userId) throw new HttpError(403, "Only the vault that was invited can decline.", "not_invitee");
    if (r.state !== "invited") throw new HttpError(409, "This match was already answered.", "answered");
    db.prepare("UPDATE matches SET state = 'declined', updated_at = ? WHERE id = ?").run(at.toISOString(), matchId);
    logBoth(db, r, "declined", at);
  });
}

/** Either side stops a match that is not done; the steps already sent are deleted with it. */
export function stopMatch(db: Db, userId: string, matchId: string, at = new Date()): void {
  tx(db, () => {
    const r = mine(db, userId, matchId);
    if (r.state !== "invited" && r.state !== "answered") throw new HttpError(409, "This match is already over.", "over");
    db.prepare("UPDATE matches SET state = 'stopped', answer = NULL, updated_at = ? WHERE id = ?").run(at.toISOString(), matchId);
    logBoth(db, r, "stopped", at);
  });
}

/** The owner removes a match from their list. The other side keeps theirs until they remove it too; then it is deleted. */
export function removeMatch(db: Db, userId: string, matchId: string, at = new Date()): void {
  tx(db, () => {
    const r = mine(db, userId, matchId);
    if (r.state === "invited" || r.state === "answered") throw new HttpError(409, "Stop the match before removing it.", "open_match");
    const role = String(r.inviter_id) === userId ? "inviter" : "invitee";
    db.prepare(`UPDATE matches SET ${role}_removed = 1, updated_at = ? WHERE id = ?`).run(at.toISOString(), matchId);
    db.prepare("DELETE FROM matches WHERE id = ? AND inviter_removed = 1 AND invitee_removed = 1").run(matchId);
  });
}
