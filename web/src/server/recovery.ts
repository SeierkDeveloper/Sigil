// Recovery through trusted people, on the server: the recovery slot, the
// sealed pieces, and the state of a request from a new device.
//
// Everything stored here is a sealed box or an envelope under a key the server
// never holds, plus public keys, hashes of tokens and times (see @sigil/core
// recovery.ts). The server does three things on its own: it hands a piece only
// to the vault or the code it was dealt to, it keeps a request's returned
// pieces for the device that holds the request's poll secret, and it gives the
// recovery slot only to whoever shows the token the rebuilt secret gives.
//
// A new deal replaces the last one whole: the slot, every piece, and any
// request still open. Every step goes into the owner's read log, and a trusted
// person's own steps into theirs, and so into the seals.

import { MAX_RECOVERY_PEOPLE, MIN_RECOVERY_PEOPLE, MIN_RECOVERY_THRESHOLD, RECOVERY_REQUEST_DAYS, tokenHash } from "@sigil/core";
import { tx, type Db } from "./db";
import { HttpError, logRead } from "./store";
import { getBoxKey, userByBoxKey } from "./inbox";

type Row = Record<string, unknown>;
const str = (v: unknown) => (v == null ? null : String(v));
const DAY = 86_400_000;

/** The read log's app id for the owner's own steps. A trusted person's steps carry the plan's id. */
export const RECOVERY_OWNER = "recovery";

function log(db: Db, userId: string, who: string, step: string, at: Date, count = 0): void {
  logRead(db, { appId: who, userId }, "legacy", `recovery-${step}`, count, at);
}

function planOf(db: Db, userId: string): Row | undefined {
  return db.prepare("SELECT * FROM recovery_plans WHERE user_id = ?").get(userId) as Row | undefined;
}

function planById(db: Db, planId: string): Row | undefined {
  return db.prepare("SELECT * FROM recovery_plans WHERE id = ?").get(planId) as Row | undefined;
}

function holdersOf(db: Db, planId: string): Row[] {
  return db.prepare("SELECT * FROM recovery_holders WHERE plan_id = ? ORDER BY rowid").all(planId) as Row[];
}

/** Requests past their time are closed for good, and what came back for them is deleted. */
function sweep(db: Db, at: Date): void {
  const t = at.toISOString();
  db.prepare("DELETE FROM recovery_returns WHERE request_id IN (SELECT id FROM recovery_requests WHERE state != 'open' OR expires_at <= ?)").run(t);
  db.prepare("DELETE FROM recovery_requests WHERE expires_at <= ?").run(new Date(at.getTime() - DAY).toISOString());
}

function isOpen(r: Row, at: Date): boolean {
  return r.state === "open" && String(r.expires_at) > at.toISOString();
}

// ---------------------------------------------------------------- what an open vault sees

export interface RequestView {
  id: string;
  publicKey: string;
  createdAt: string;
  expiresAt: string;
  /** The people who said yes so far, by holder id. */
  approved: string[];
}

export interface RecoveryPlanView {
  id: string;
  epoch: number;
  threshold: number;
  ownerBox: string;
  createdAt: string;
  updatedAt: string;
  lastOpenedAt: string | null;
  holders: { id: string; kind: "vault" | "code"; publicKey: string | null; hasVault: boolean }[];
  requests: RequestView[];
}

export interface HeldView {
  planId: string;
  holderId: string;
  epoch: number;
  sealed: string;
  /** Requests others of this plan's people already said yes to, and whether this vault did. */
  requests: (RequestView & { mine: boolean })[];
}

export interface RecoveryView {
  plan: RecoveryPlanView | null;
  held: HeldView[];
}

function requestsFor(db: Db, planId: string, epoch: number, at: Date): RequestView[] {
  const rows = db.prepare("SELECT * FROM recovery_requests WHERE plan_id = ? AND epoch = ? AND state = 'open' ORDER BY created_at").all(planId, epoch) as Row[];
  return rows
    .filter((r) => isOpen(r, at))
    .map((r) => ({
      id: String(r.id),
      publicKey: String(r.public_key),
      createdAt: String(r.created_at),
      expiresAt: String(r.expires_at),
      approved: (db.prepare("SELECT holder_id FROM recovery_returns WHERE request_id = ? ORDER BY created_at, rowid").all(String(r.id)) as Row[]).map((x) => String(x.holder_id)),
    }));
}

export function recoveryView(db: Db, userId: string, at = new Date()): RecoveryView {
  const p = planOf(db, userId);
  const plan: RecoveryPlanView | null = p
    ? {
        id: String(p.id),
        epoch: Number(p.epoch),
        threshold: Number(p.threshold),
        ownerBox: String(p.owner_box),
        createdAt: String(p.created_at),
        updatedAt: String(p.updated_at),
        lastOpenedAt: str(p.last_opened_at),
        holders: holdersOf(db, String(p.id)).map((h) => ({
          id: String(h.id),
          kind: h.kind as "vault" | "code",
          publicKey: str(h.public_key),
          hasVault: h.public_key ? !!userByBoxKey(db, String(h.public_key)) : false,
        })),
        requests: requestsFor(db, String(p.id), Number(p.epoch), at),
      }
    : null;
  const mine = getBoxKey(db, userId)?.publicKey;
  const held: HeldView[] = mine
    ? (db.prepare("SELECT h.id, h.plan_id, h.sealed, p.epoch FROM recovery_holders h JOIN recovery_plans p ON p.id = h.plan_id WHERE h.kind = 'vault' AND h.public_key = ? ORDER BY h.created_at, h.rowid").all(mine) as Row[]).map((h) => ({
        planId: String(h.plan_id),
        holderId: String(h.id),
        epoch: Number(h.epoch),
        sealed: String(h.sealed),
        requests: requestsFor(db, String(h.plan_id), Number(h.epoch), at).map((r) => ({ ...r, mine: r.approved.includes(String(h.id)) })),
      }))
    : [];
  return { plan, held };
}

// ---------------------------------------------------------------- the owner deals

export interface HolderInput {
  id: string;
  kind: "vault" | "code";
  publicKey: string | null;
  auth: string | null;
  sealed: string;
}

export interface DealInput {
  id: string;
  epoch: number;
  threshold: number;
  check: string;
  lookupId: string;
  authToken: string;
  wrappedKey: string;
  ownerBox: string;
  holders: HolderInput[];
}

/**
 * Saves a deal made on the owner's device, replacing the last one whole: the
 * slot's lookup id, token hash and wrapped key, and every piece. Requests
 * still open are closed, so nothing returned for the old deal waits anywhere.
 */
export function saveDeal(db: Db, userId: string, d: DealInput, at = new Date()): void {
  tx(db, () => {
    sweep(db, at);
    const old = planOf(db, userId);
    if (old && String(old.id) !== d.id) throw new HttpError(409, "This vault already has trusted people for recovery. Reload the vault and change those.", "stale");
    if (old && d.epoch !== Number(old.epoch) + 1) throw new HttpError(409, "The pieces were dealt again on another device. Reload the vault and try again.", "stale");
    if (!old && planById(db, d.id)) throw new HttpError(409, "A recovery plan with this id already exists.", "taken");
    if (!old && d.epoch !== 1) throw new HttpError(400, "A first deal has epoch 1.", "invalid");
    const n = d.holders.length;
    if (n < MIN_RECOVERY_PEOPLE || n > MAX_RECOVERY_PEOPLE) throw new HttpError(400, `Recovery takes ${MIN_RECOVERY_PEOPLE} to ${MAX_RECOVERY_PEOPLE} people.`, "invalid");
    if (d.threshold < MIN_RECOVERY_THRESHOLD || d.threshold > n) throw new HttpError(400, `The number of people needed is ${MIN_RECOVERY_THRESHOLD} to ${n}.`, "invalid");
    if (new Set(d.holders.map((h) => h.id)).size !== n) throw new HttpError(400, "A person is listed twice.", "invalid");
    const ownKey = getBoxKey(db, userId)?.publicKey;
    const keys = new Set<string>();
    for (const h of d.holders) {
      if (h.kind === "vault") {
        if (!h.publicKey || h.auth) throw new HttpError(400, "A person with a vault is named by their vault code.", "invalid");
        if (!h.sealed.startsWith("s1.")) throw new HttpError(400, "A piece for a vault is a sealed box.", "invalid");
        if (h.publicKey === ownKey) throw new HttpError(400, "You cannot hold a piece of your own vault's recovery.", "invalid");
        if (keys.has(h.publicKey)) throw new HttpError(400, "Two people have the same vault.", "invalid");
        keys.add(h.publicKey);
      } else {
        if (h.publicKey || !h.auth) throw new HttpError(400, "A person without a vault is named by a code.", "invalid");
        if (!h.sealed.startsWith("v1.")) throw new HttpError(400, "A piece for a code is an envelope.", "invalid");
      }
      const taken = db.prepare("SELECT plan_id FROM recovery_holders WHERE id = ?").get(h.id) as Row | undefined;
      if (taken && String(taken.plan_id) !== d.id) throw new HttpError(409, "A person's id is already used elsewhere.", "taken");
    }
    const slot = db.prepare("SELECT id FROM recovery_plans WHERE lookup_id = ?").get(d.lookupId) as Row | undefined;
    if (slot) throw new HttpError(409, "This deal was already saved. Deal again.", "taken");

    const t = at.toISOString();
    const before = old ? holdersOf(db, d.id) : [];
    if (old) {
      // Whatever was asked or returned for the old pieces ends with them.
      db.prepare("DELETE FROM recovery_returns WHERE plan_id = ?").run(d.id);
      db.prepare("UPDATE recovery_requests SET state = 'cancelled', closed_at = ? WHERE plan_id = ? AND state = 'open'").run(t, d.id);
      db.prepare("DELETE FROM recovery_holders WHERE plan_id = ?").run(d.id);
      db.prepare("UPDATE recovery_plans SET epoch = ?, threshold = ?, check_value = ?, lookup_id = ?, auth_hash = ?, wrapped_key = ?, owner_box = ?, updated_at = ? WHERE id = ?").run(
        d.epoch,
        d.threshold,
        d.check,
        d.lookupId,
        tokenHash(d.authToken),
        d.wrappedKey,
        d.ownerBox,
        t,
        d.id,
      );
    } else {
      db.prepare(
        "INSERT INTO recovery_plans (id, user_id, epoch, threshold, check_value, lookup_id, auth_hash, wrapped_key, owner_box, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(d.id, userId, d.epoch, d.threshold, d.check, d.lookupId, tokenHash(d.authToken), d.wrappedKey, d.ownerBox, t, t);
    }
    const insert = db.prepare("INSERT INTO recovery_holders (id, plan_id, kind, public_key, auth_hash, sealed, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
    for (const h of d.holders) insert.run(h.id, d.id, h.kind, h.publicKey, h.auth ? tokenHash(h.auth) : null, h.sealed, t);

    log(db, userId, RECOVERY_OWNER, old ? "dealt-again" : "dealt", at, n);
    // A trusted person with a vault on this node reads in their own log that they hold a piece, or no longer do.
    const was = new Map(before.filter((h) => h.public_key).map((h) => [String(h.public_key), String(h.id)]));
    for (const key of keys) {
      const u = userByBoxKey(db, key);
      if (u && !was.has(key)) log(db, u, d.id, "named", at);
    }
    for (const [key, holderId] of was) {
      if (keys.has(key)) continue;
      log(db, userId, holderId, "removed", at);
      const u = userByBoxKey(db, key);
      if (u) log(db, u, d.id, "released", at);
    }
    for (const h of before) if (h.kind === "code" && !d.holders.some((x) => x.id === String(h.id))) log(db, userId, String(h.id), "removed", at);
  });
}

/** Ends recovery through people: the slot, every piece and every request are deleted. */
export function removeDeal(db: Db, userId: string, at = new Date()): void {
  tx(db, () => {
    const p = planOf(db, userId);
    if (!p) return;
    const planId = String(p.id);
    for (const h of holdersOf(db, planId)) {
      const u = h.public_key ? userByBoxKey(db, String(h.public_key)) : null;
      if (u) log(db, u, planId, "released", at);
    }
    db.prepare("DELETE FROM recovery_returns WHERE plan_id = ?").run(planId);
    db.prepare("DELETE FROM recovery_requests WHERE plan_id = ?").run(planId);
    db.prepare("DELETE FROM recovery_plans WHERE id = ?").run(planId);
    log(db, userId, RECOVERY_OWNER, "ended", at);
  });
}

// ---------------------------------------------------------------- a request from a new device

/** How many requests may wait for a first yes at once on a node. */
const MAX_UNBOUND = 2000;

export function openRequest(db: Db, input: { id: string; publicKey: string; pollSecret: string }, at = new Date()): { id: string; expiresAt: string } {
  return tx(db, () => {
    sweep(db, at);
    if (db.prepare("SELECT 1 FROM recovery_requests WHERE id = ?").get(input.id)) throw new HttpError(409, "This request already exists.", "taken");
    const waiting = db.prepare("SELECT COUNT(*) AS n FROM recovery_requests WHERE plan_id IS NULL AND state = 'open'").get() as Row;
    if (Number(waiting.n) >= MAX_UNBOUND) throw new HttpError(429, "Too many recovery requests are waiting right now. Try again in a while.", "rate_limited");
    const expiresAt = new Date(at.getTime() + RECOVERY_REQUEST_DAYS * DAY).toISOString();
    db.prepare("INSERT INTO recovery_requests (id, public_key, poll_hash, state, created_at, expires_at) VALUES (?, ?, ?, 'open', ?, ?)").run(input.id, input.publicKey, tokenHash(input.pollSecret), at.toISOString(), expiresAt);
    return { id: input.id, expiresAt };
  });
}

function requestFor(db: Db, requestId: string, pollSecret: string): Row {
  const r = db.prepare("SELECT * FROM recovery_requests WHERE id = ?").get(requestId) as Row | undefined;
  // The same answer for a request that is not there and for a wrong secret.
  if (!r || r.poll_hash !== tokenHash(pollSecret)) throw new HttpError(404, "This recovery request was not found. It may have run out; start a new one.", "no_request");
  return r;
}

export interface RequestStatus {
  state: "open" | "cancelled" | "done" | "expired";
  expiresAt: string;
  returns: { planId: string; epoch: number; holderId: string; sealed: string }[];
}

/** For the new device alone, by its poll secret: where the request stands and what came back. */
export function requestStatus(db: Db, requestId: string, pollSecret: string, at = new Date()): RequestStatus {
  const r = requestFor(db, requestId, pollSecret);
  const open = isOpen(r, at);
  const state = open ? "open" : r.state === "open" ? "expired" : (r.state as "cancelled" | "done");
  const returns = open
    ? (db.prepare("SELECT plan_id, epoch, holder_id, sealed FROM recovery_returns WHERE request_id = ? ORDER BY created_at, rowid").all(requestId) as Row[]).map((x) => ({
        planId: String(x.plan_id),
        epoch: Number(x.epoch),
        holderId: String(x.holder_id),
        sealed: String(x.sealed),
      }))
    : [];
  return { state, expiresAt: String(r.expires_at), returns };
}

/** The new device takes its request back. */
export function withdrawRequest(db: Db, requestId: string, pollSecret: string, at = new Date()): void {
  tx(db, () => {
    const r = requestFor(db, requestId, pollSecret);
    if (r.state !== "open") return;
    db.prepare("DELETE FROM recovery_returns WHERE request_id = ?").run(requestId);
    db.prepare("UPDATE recovery_requests SET state = 'cancelled', closed_at = ? WHERE id = ?").run(at.toISOString(), requestId);
    const p = r.plan_id ? planById(db, String(r.plan_id)) : null;
    if (p) log(db, String(p.user_id), requestId, "withdrawn", at);
  });
}

interface YesInput {
  requestId: string;
  /** The new device's key as the trusted person was handed it: it must be the one this request was opened with. */
  publicKey: string;
  sealed: string;
}

/** A trusted person's yes: their piece, sealed again to the request's key. The first yes ties the request to the vault it is for. */
function addReturn(db: Db, h: Row, input: YesInput, at: Date): { approved: number; threshold: number } {
  sweep(db, at);
  const p = planById(db, String(h.plan_id))!;
  const planId = String(p.id);
  const epoch = Number(p.epoch);
  const r = db.prepare("SELECT * FROM recovery_requests WHERE id = ?").get(input.requestId) as Row | undefined;
  if (!r || !isOpen(r, at)) throw new HttpError(404, "This recovery request is closed or has run out. Ask for a new one.", "no_request");
  if (String(r.public_key) !== input.publicKey) throw new HttpError(409, "The request code does not match this request. Ask for it again and copy all of it.", "key_mismatch");
  if (r.plan_id && (String(r.plan_id) !== planId || Number(r.epoch) !== epoch)) throw new HttpError(409, "This request is for another vault than the one you hold a piece of.", "other_plan");
  const t = at.toISOString();
  if (!r.plan_id) {
    db.prepare("UPDATE recovery_requests SET plan_id = ?, epoch = ? WHERE id = ?").run(planId, epoch, input.requestId);
    log(db, String(p.user_id), input.requestId, "asked", at);
  }
  const had = db.prepare("SELECT 1 FROM recovery_returns WHERE request_id = ? AND holder_id = ?").get(input.requestId, String(h.id));
  db.prepare("INSERT INTO recovery_returns (request_id, holder_id, plan_id, epoch, sealed, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (request_id, holder_id) DO UPDATE SET sealed = excluded.sealed").run(
    input.requestId,
    String(h.id),
    planId,
    epoch,
    input.sealed,
    t,
  );
  const approved = Number((db.prepare("SELECT COUNT(*) AS n FROM recovery_returns WHERE request_id = ?").get(input.requestId) as Row).n);
  if (!had) log(db, String(p.user_id), String(h.id), "yes", at, approved);
  return { approved, threshold: Number(p.threshold) };
}

/** A yes from a trusted person with a vault: the piece must be the one dealt to this vault's key. */
export function approveWithVault(db: Db, userId: string, input: YesInput & { planId: string; holderId: string }, at = new Date()): { approved: number; threshold: number } {
  return tx(db, () => {
    const mine = getBoxKey(db, userId)?.publicKey;
    const h = db.prepare("SELECT * FROM recovery_holders WHERE id = ? AND plan_id = ? AND kind = 'vault'").get(input.holderId, input.planId) as Row | undefined;
    if (!h || !mine || String(h.public_key) !== mine) throw new HttpError(404, "You hold no piece of that vault's recovery. It may have been dealt again without you.", "not_holder");
    const had = db.prepare("SELECT 1 FROM recovery_returns WHERE request_id = ? AND holder_id = ?").get(input.requestId, input.holderId);
    const out = addReturn(db, h, input, at);
    if (!had) log(db, userId, input.planId, "gave", at);
    return out;
  });
}

function codeHolder(db: Db, holderId: string, auth: string): Row {
  const h = db.prepare("SELECT * FROM recovery_holders WHERE id = ? AND kind = 'code'").get(holderId) as Row | undefined;
  // The same answer for a link that names nothing and for a wrong code.
  if (!h || h.auth_hash !== tokenHash(auth)) throw new HttpError(404, "This link and code open nothing. Check the code, or ask whoever gave it to you whether they dealt the pieces again without you.", "not_holder");
  return h;
}

/** For a person without a vault: their sealed piece, handed out only against the token their code gives. */
export function heldByCode(db: Db, holderId: string, auth: string): { planId: string; epoch: number; holderId: string; sealed: string } {
  const h = codeHolder(db, holderId, auth);
  const p = planById(db, String(h.plan_id))!;
  return { planId: String(p.id), epoch: Number(p.epoch), holderId, sealed: String(h.sealed) };
}

export function approveWithCode(db: Db, input: YesInput & { holderId: string; auth: string }, at = new Date()): { approved: number; threshold: number } {
  return tx(db, () => addReturn(db, codeHolder(db, input.holderId, input.auth), input, at));
}

/** The owner, still in their vault, closes a request made for it. */
export function cancelRequest(db: Db, userId: string, requestId: string, at = new Date()): void {
  tx(db, () => {
    const p = planOf(db, userId);
    const r = db.prepare("SELECT * FROM recovery_requests WHERE id = ?").get(requestId) as Row | undefined;
    if (!p || !r || String(r.plan_id) !== String(p.id)) throw new HttpError(404, "That recovery request was not found.", "no_request");
    if (r.state !== "open") return;
    db.prepare("DELETE FROM recovery_returns WHERE request_id = ?").run(requestId);
    db.prepare("UPDATE recovery_requests SET state = 'cancelled', closed_at = ? WHERE id = ?").run(at.toISOString(), requestId);
    log(db, userId, requestId, "cancelled", at);
  });
}

// ---------------------------------------------------------------- the rebuilt secret signs in

export interface OpenedSlot {
  userId: string;
  planId: string;
  epoch: number;
  wrappedKey: string;
}

/**
 * The recovery slot, for whoever shows the token the rebuilt secret gives. The
 * request it came through is closed and what was returned for it deleted.
 */
export function openSlot(db: Db, input: { lookupId: string; authToken: string; requestId?: string; pollSecret?: string }, at = new Date()): OpenedSlot {
  return tx(db, () => {
    const p = db.prepare("SELECT * FROM recovery_plans WHERE lookup_id = ?").get(input.lookupId) as Row | undefined;
    if (!p || p.auth_hash !== tokenHash(input.authToken)) throw new HttpError(404, "No vault opens with these pieces. They may be from before the pieces were dealt again.", "unknown_recovery");
    const t = at.toISOString();
    if (input.requestId && input.pollSecret) {
      const r = db.prepare("SELECT * FROM recovery_requests WHERE id = ?").get(input.requestId) as Row | undefined;
      if (r && r.poll_hash === tokenHash(input.pollSecret) && String(r.plan_id) === String(p.id)) {
        db.prepare("DELETE FROM recovery_returns WHERE request_id = ?").run(input.requestId);
        db.prepare("UPDATE recovery_requests SET state = 'done', closed_at = ? WHERE id = ?").run(t, input.requestId);
      }
    }
    db.prepare("UPDATE recovery_plans SET last_opened_at = ? WHERE id = ?").run(t, String(p.id));
    log(db, String(p.user_id), RECOVERY_OWNER, "opened", at);
    return { userId: String(p.user_id), planId: String(p.id), epoch: Number(p.epoch), wrappedKey: String(p.wrapped_key) };
  });
}
