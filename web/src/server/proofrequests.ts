// Apps ask, the owner answers with a proof, on the server. An app sends a
// request sealed under a key only it and the owner's vault hold: the server
// keeps the app's id, the request's id, when it expires and where it stands,
// and nothing of the question. The owner's vault answers with a proof of a
// fact: its statement's hash goes into the read log as for any proof (sealed
// with the hour), the proof is kept under the vault key with the owner's other
// proofs, and a copy goes to the app under the shared key. Asking, answering
// and saying no are each an entry in the read log.

import { PROOF_REQUEST_MAX_SECONDS, type SealedEntry } from "@sigil/core";
import { tx, type Db } from "./db";
import { HttpError, logEntry, logRead, type AppAuth } from "./store";
import { proofFor, sealPending } from "./seal";
import { insertDisclosure } from "./disclose";

type Row = Record<string, unknown>;

export const MAX_WAITING_PROOF_REQUESTS = 100;
export const MAX_PROOF_REQUESTS = 1000;

/** Stored states; a waiting request past its expiry reads as "expired". */
export type ProofRequestState = "waiting" | "answered" | "denied" | "expired";

export interface ProofRequestRow {
  id: string;
  appId: string;
  state: ProofRequestState;
  box: string;
  answer: string | null;
  disclosureId: string | null;
  expiresAt: string;
  createdAt: string;
  decidedAt: string | null;
}

function toRow(r: Row, nowMs: number): ProofRequestRow {
  const stored = String(r.state) as ProofRequestState;
  const expiresAt = String(r.expires_at);
  return {
    id: String(r.id),
    appId: String(r.app_id),
    state: stored === "waiting" && Date.parse(expiresAt) <= nowMs ? "expired" : stored,
    box: String(r.box),
    answer: r.answer == null ? null : String(r.answer),
    disclosureId: r.disclosure_id == null ? null : String(r.disclosure_id),
    expiresAt,
    createdAt: String(r.created_at),
    decidedAt: r.decided_at == null ? null : String(r.decided_at),
  };
}

export function listProofRequests(db: Db, userId: string, nowMs = Date.now()): ProofRequestRow[] {
  return (db.prepare("SELECT * FROM proof_requests WHERE user_id = ? ORDER BY created_at DESC LIMIT 300").all(userId) as Row[]).map((r) => toRow(r, nowMs));
}

function mine(db: Db, userId: string, id: string, nowMs: number): ProofRequestRow & { entryId: string | null } {
  const r = db.prepare("SELECT * FROM proof_requests WHERE id = ? AND user_id = ?").get(id, userId) as Row | undefined;
  if (!r) throw new HttpError(404, "That request was not found.", "not_found");
  return { ...toRow(r, nowMs), entryId: r.entry_id == null ? null : String(r.entry_id) };
}

/** An app asks. The question is in the sealed box; the server checks only the expiry and how many wait. */
export function createProofRequest(db: Db, auth: AppAuth, input: { id: string; box: string; expiresAt: string }, nowMs = Date.now()): ProofRequestRow {
  const end = Date.parse(input.expiresAt);
  if (!Number.isFinite(end) || new Date(end).toISOString() !== input.expiresAt) throw new HttpError(400, "The expiry is not a time.", "invalid");
  if (end <= nowMs + 30_000) throw new HttpError(400, "This request expires too soon for the owner to answer it.", "invalid");
  if (end > nowMs + PROOF_REQUEST_MAX_SECONDS * 1000 + 60_000) throw new HttpError(400, "A request may wait for the owner for up to seven days.", "invalid");
  return tx(db, () => {
    if (db.prepare("SELECT 1 FROM proof_requests WHERE id = ?").get(input.id)) throw new HttpError(409, "A request with this id already exists.", "exists");
    const at = new Date(nowMs).toISOString();
    const waiting = db.prepare("SELECT COUNT(*) AS n FROM proof_requests WHERE user_id = ? AND state = 'waiting' AND expires_at > ?").get(auth.userId, at) as Row;
    if (Number(waiting.n) >= MAX_WAITING_PROOF_REQUESTS) throw new HttpError(400, `Up to ${MAX_WAITING_PROOF_REQUESTS} requests can wait for the owner.`, "queue_full");
    const total = db.prepare("SELECT COUNT(*) AS n FROM proof_requests WHERE user_id = ?").get(auth.userId) as Row;
    if (Number(total.n) >= MAX_PROOF_REQUESTS) throw new HttpError(400, `Up to ${MAX_PROOF_REQUESTS} requests are kept. The owner can remove old ones under Proof.`, "queue_full");
    db.prepare("INSERT INTO proof_requests (id, user_id, app_id, box, state, expires_at, created_at) VALUES (?, ?, ?, ?, 'waiting', ?, ?)").run(input.id, auth.userId, auth.appId, input.box, input.expiresAt, at);
    logRead(db, auth, "disclose", `asked-${input.id}`, 1);
    return mine(db, auth.userId, input.id, nowMs);
  });
}

/**
 * The owner answers with a proof: its statement's hash goes into the log by
 * the vault, exactly as for any proof, the proof is kept with the owner's
 * proofs, and the copy sealed for the app is stored for it to fetch.
 */
export function answerProofRequest(
  db: Db,
  userId: string,
  id: string,
  input: { disclosure: { id: string; hash: string; box: string }; answer: string },
  nowMs = Date.now(),
): ProofRequestRow {
  return tx(db, () => {
    const r = mine(db, userId, id, nowMs);
    if (r.state === "expired") throw new HttpError(409, "This request has expired. It can no longer be answered.", "expired");
    if (r.state !== "waiting") throw new HttpError(409, "This request was already answered or refused.", "decided");
    const app = db.prepare("SELECT revoked_at FROM apps WHERE id = ? AND user_id = ?").get(r.appId, userId) as Row | undefined;
    if (!app || app.revoked_at) throw new HttpError(400, "The app that asked was disconnected. Its request can no longer be answered.", "app_revoked");
    const kept = insertDisclosure(db, userId, input.disclosure);
    db.prepare("UPDATE proof_requests SET state = 'answered', answer = ?, disclosure_id = ?, entry_id = ?, decided_at = ? WHERE id = ?").run(input.answer, kept.id, kept.entryId, new Date(nowMs).toISOString(), id);
    logRead(db, { appId: r.appId, userId }, "disclose", `answered-${id}`, 1);
    return mine(db, userId, id, nowMs);
  });
}

/** The owner says no. The app learns only that. */
export function denyProofRequest(db: Db, userId: string, id: string, nowMs = Date.now()): ProofRequestRow {
  return tx(db, () => {
    const r = mine(db, userId, id, nowMs);
    if (r.state === "expired") throw new HttpError(409, "This request has expired already.", "expired");
    if (r.state !== "waiting") throw new HttpError(409, "This request was already answered or refused.", "decided");
    db.prepare("UPDATE proof_requests SET state = 'denied', decided_at = ? WHERE id = ?").run(new Date(nowMs).toISOString(), id);
    logRead(db, { appId: r.appId, userId }, "disclose", `denied-${id}`, 1);
    return mine(db, userId, id, nowMs);
  });
}

/** Removes a request the owner is done with. One still waiting needs a yes or a no first. The proof given stays under Proof. */
export function deleteProofRequest(db: Db, userId: string, id: string, nowMs = Date.now()): void {
  const r = mine(db, userId, id, nowMs);
  if (r.state === "waiting") throw new HttpError(409, "Answer the request or say no first.", "waiting");
  db.prepare("DELETE FROM proof_requests WHERE id = ? AND user_id = ?").run(id, userId);
}

/** An app reads its own request: where it stands, the answer sealed for it, and the answer's sealed entry once its hour is over. */
export function proofRequestForApp(db: Db, auth: AppAuth, id: string, nowMs = Date.now()) {
  const r = db.prepare("SELECT * FROM proof_requests WHERE id = ? AND user_id = ? AND app_id = ?").get(id, auth.userId, auth.appId) as Row | undefined;
  if (!r) throw new HttpError(404, "That request was not found.", "not_found");
  const row = toRow(r, nowMs);
  let anchor: SealedEntry | null = null;
  if (row.state === "answered" && r.entry_id != null) {
    sealPending(db);
    const entry = logEntry(db, auth.userId, String(r.entry_id));
    const p = entry ? proofFor(db, entry) : null;
    if (entry && p) anchor = { id: entry.id, appId: entry.appId, kind: entry.kind, memoryId: entry.memoryId, count: entry.count, at: entry.at, salt: entry.salt, hour: p.hour, index: p.index, proof: p.proof, root: p.root };
  }
  return { id: row.id, state: row.state, box: row.box, answer: row.answer, anchor, expiresAt: row.expiresAt, createdAt: row.createdAt, decidedAt: row.decidedAt };
}
