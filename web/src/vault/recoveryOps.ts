// Recovery through trusted people, on the device: the owner's deal, a trusted
// person's yes, and the new device's side of a request. The secret is made,
// split, sealed, rebuilt and thrown away here; the Api only carries sealed
// pieces, envelopes, public keys, tokens and times.

import {
  dealRecovery,
  decodeBoxPublicKey,
  defaultRecoveryThreshold,
  encodeBoxPublicKey,
  formatHolderLink,
  formatRequestCode,
  fromBase64Url,
  newHolderId,
  newRecoveryCode,
  newRecoveryRequest,
  openPieceWithCode,
  openPieceWithVault,
  openRecoveryRecord,
  parseHolderLink,
  parseRequestCode,
  rebuildFromReturns,
  recoveryCodeAuth,
  recoveryCodeKey,
  RecoveryError,
  recoveryKeys,
  requestFingerprint,
  returnPiece,
  toBase64Url,
  unwrapFromRecovery,
  boxKeyPairFromSecret,
  type BoxKeyPair,
  type RecoveryHolder,
  type RecoveryOwnerRecord,
  type RecoveryPiece,
} from "@sigil/core";
import type { Api } from "./api";
import * as ops from "./ops";
import type { Unlocked } from "./ops";

// ---------------------------------------------------------------- what the server sends

export interface ServerRequest {
  id: string;
  publicKey: string;
  createdAt: string;
  expiresAt: string;
  approved: string[];
}

export interface ServerRecoveryPlan {
  id: string;
  epoch: number;
  threshold: number;
  ownerBox: string;
  createdAt: string;
  updatedAt: string;
  lastOpenedAt: string | null;
  holders: { id: string; kind: "vault" | "code"; publicKey: string | null; hasVault: boolean }[];
  requests: ServerRequest[];
}

export interface ServerHeld {
  planId: string;
  holderId: string;
  epoch: number;
  sealed: string;
  requests: (ServerRequest & { mine: boolean })[];
}

export interface ServerRecovery {
  plan: ServerRecoveryPlan | null;
  held: ServerHeld[];
}

// ---------------------------------------------------------------- the open vault's view

export interface HeldPiece {
  planId: string;
  holderId: string;
  epoch: number;
  /** Null when the piece does not open with this vault: it was changed, or sealed to another key. */
  piece: RecoveryPiece | null;
  requests: (ServerRequest & { mine: boolean })[];
}

export interface RecoveryState {
  plan: ServerRecoveryPlan | null;
  record: RecoveryOwnerRecord | null;
  /** True when the plan's record does not open with this vault key. */
  unreadable: boolean;
  held: HeldPiece[];
}

export async function openRecoveryState(vault: Unlocked, box: BoxKeyPair | null, server: ServerRecovery): Promise<RecoveryState> {
  const out: RecoveryState = { plan: server.plan, record: null, unreadable: false, held: [] };
  if (server.plan) {
    try {
      out.record = await openRecoveryRecord(vault.key, server.plan.id, server.plan.ownerBox);
    } catch {
      out.unreadable = true;
    }
  }
  for (const h of server.held) {
    let piece: RecoveryPiece | null = null;
    try {
      if (box) piece = openPieceWithVault(box, h);
    } catch {
      piece = null;
    }
    out.held.push({ planId: h.planId, holderId: h.holderId, epoch: h.epoch, piece, requests: h.requests });
  }
  return out;
}

export async function loadRecovery(api: Api, vault: Unlocked, box: BoxKeyPair | null): Promise<RecoveryState> {
  return openRecoveryState(vault, box, await api.get<ServerRecovery>("recovery"));
}

// ---------------------------------------------------------------- the owner deals

/** A person in the editor. A new person without a vault has no code yet: it is made when the pieces are dealt. */
export interface DraftHolder {
  id: string;
  label: string;
  kind: "vault" | "code";
  publicKey: string | null;
  codeKey: string | null;
}

export interface RecoveryDraft {
  owner: string;
  threshold: number;
  holders: DraftHolder[];
}

/** A code made in this deal, to hand over once. It is not kept anywhere in readable form. */
export interface NewCode {
  holderId: string;
  label: string;
  code: string;
  link: string;
}

export function newVaultHolder(label: string, publicKey: string): DraftHolder {
  decodeBoxPublicKey(publicKey);
  return { id: newHolderId(), label: label.trim().slice(0, 80) || "Trusted person", kind: "vault", publicKey, codeKey: null };
}

export function newCodeHolder(label: string): DraftHolder {
  return { id: newHolderId(), label: label.trim().slice(0, 80) || "Trusted person", kind: "code", publicKey: null, codeKey: null };
}

export const thresholdFor = defaultRecoveryThreshold;

/**
 * Deals from scratch: a new recovery secret, a new slot, a new piece for every
 * person. Every deal is a new epoch, so pieces from before fit nothing. People
 * with a code from an earlier deal keep it; new ones get a code, returned here
 * to be shown once.
 */
export async function deal(api: Api, vault: Unlocked, box: BoxKeyPair | null, state: RecoveryState, draft: RecoveryDraft, origin: string): Promise<{ state: RecoveryState; codes: NewCode[] }> {
  const planId = state.plan?.id ?? newHolderId();
  const epoch = (state.plan?.epoch ?? 0) + 1;
  const codes: NewCode[] = [];
  const holders: RecoveryHolder[] = [];
  for (const h of draft.holders) {
    if (h.kind === "code" && !h.codeKey) {
      const code = newRecoveryCode();
      holders.push({ ...h, codeKey: toBase64Url(await recoveryCodeKey(code, h.id)) });
      codes.push({ holderId: h.id, label: h.label, code, link: formatHolderLink(origin, h.id) });
    } else holders.push({ ...h });
  }
  const dealt = await dealRecovery({ planId, epoch, owner: draft.owner, threshold: draft.threshold, holders, vaultKey: vault.raw });
  const server = await api.put<ServerRecovery>("recovery", dealt);
  return { state: await openRecoveryState(vault, box, server), codes };
}

/** Deals again as it stands: the same people, the same threshold, a new secret. */
export async function dealAgain(api: Api, vault: Unlocked, box: BoxKeyPair | null, state: RecoveryState, origin: string): Promise<RecoveryState | null> {
  const r = state.record;
  if (!r) return null;
  return (await deal(api, vault, box, state, { owner: r.owner, threshold: r.threshold, holders: r.holders }, origin)).state;
}

export async function endRecovery(api: Api, vault: Unlocked, box: BoxKeyPair | null): Promise<RecoveryState> {
  return openRecoveryState(vault, box, await api.del<ServerRecovery>("recovery"));
}

export async function cancelRequest(api: Api, vault: Unlocked, box: BoxKeyPair | null, requestId: string): Promise<RecoveryState> {
  return openRecoveryState(vault, box, await api.post<ServerRecovery>(`recovery/requests/${requestId}/cancel`));
}

// ---------------------------------------------------------------- a trusted person says yes

export interface ReadRequest {
  requestId: string;
  publicKey: string;
  fingerprint: string;
}

/** Reads a request code as it was handed over. The fingerprint is what the two people compare before a piece is sent. */
export function readRequestCode(code: string): ReadRequest {
  const { requestId, publicKey } = parseRequestCode(code);
  return { requestId, publicKey, fingerprint: requestFingerprint(publicKey) };
}

/** From an open vault: this vault's piece, sealed again to the new device's key and to that request alone. */
export async function sayYes(api: Api, held: HeldPiece, request: ReadRequest): Promise<{ approved: number; threshold: number }> {
  if (!held.piece) throw new RecoveryError("Your piece does not open with this vault.", "invalid");
  return api.post("recovery/yes", { planId: held.planId, holderId: held.holderId, requestId: request.requestId, publicKey: request.publicKey, sealed: returnPiece(held.piece, request.requestId, request.publicKey) });
}

export interface CodeHeld {
  holderId: string;
  auth: string;
  piece: RecoveryPiece;
}

/** For a person without a vault: opens their piece on this device with the link and the code they were given. */
export async function openWithCode(api: Api, link: string, code: string): Promise<CodeHeld> {
  const holderId = parseHolderLink(link);
  const codeKey = await recoveryCodeKey(code, holderId);
  const auth = await recoveryCodeAuth(codeKey);
  const ref = await api.post<{ planId: string; epoch: number; holderId: string; sealed: string }>("recovery/code/held", { holderId, auth });
  return { holderId, auth, piece: await openPieceWithCode(codeKey, ref) };
}

export async function sayYesWithCode(api: Api, held: CodeHeld, request: ReadRequest): Promise<{ approved: number; threshold: number }> {
  return api.post("recovery/code/yes", { holderId: held.holderId, auth: held.auth, requestId: request.requestId, publicKey: request.publicKey, sealed: returnPiece(held.piece, request.requestId, request.publicKey) });
}

// ---------------------------------------------------------------- the new device

/** What a new device keeps while it waits: its one-time key and the secret that reads what came back. */
export interface PendingRequest {
  id: string;
  publicKey: string;
  secretKey: string;
  pollSecret: string;
  createdAt: string;
}

const PENDING_KEY = "sigil.recovery.request";

export function pendingRequest(): PendingRequest | null {
  try {
    const raw = window.localStorage.getItem(PENDING_KEY);
    const p = raw ? (JSON.parse(raw) as PendingRequest) : null;
    return p && typeof p.id === "string" && typeof p.secretKey === "string" && typeof p.pollSecret === "string" ? p : null;
  } catch {
    return null;
  }
}

function keepPending(p: PendingRequest | null): void {
  try {
    if (p) window.localStorage.setItem(PENDING_KEY, JSON.stringify(p));
    else window.localStorage.removeItem(PENDING_KEY);
  } catch {
    // Without storage the request lives as long as this page does.
  }
}

export function requestCodeOf(p: PendingRequest): { code: string; fingerprint: string } {
  return { code: formatRequestCode(p.id, p.publicKey), fingerprint: requestFingerprint(p.publicKey) };
}

/** Starts a request: a one-time key pair made here, of which the server gets the public half. */
export async function startRequest(api: Api, keep = true): Promise<PendingRequest> {
  const r = newRecoveryRequest();
  await api.post("recovery/requests", { id: r.id, publicKey: r.publicKey, pollSecret: r.pollSecret });
  const p: PendingRequest = { id: r.id, publicKey: r.publicKey, secretKey: toBase64Url(r.pair.secretKey), pollSecret: r.pollSecret, createdAt: new Date().toISOString() };
  if (keep) keepPending(p);
  return p;
}

export async function withdrawRequest(api: Api, p: PendingRequest): Promise<void> {
  try {
    await api.post(`recovery/requests/${p.id}/withdraw`, { pollSecret: p.pollSecret });
  } finally {
    keepPending(null);
  }
}

export function forgetRequest(): void {
  keepPending(null);
}

export interface RequestProgress {
  state: "open" | "cancelled" | "done" | "expired";
  expiresAt: string;
  /** Pieces that opened on this device and agree with each other. */
  have: number;
  /** How many it takes, known once a first piece has come. */
  need: number | null;
  /** Whose vault this is, as the owner wrote their name, once a first piece has come. */
  owner: string | null;
  /** People whose piece was changed or did not open: left out. */
  rejected: number;
  ready: boolean;
}

interface Returns {
  state: RequestProgress["state"];
  expiresAt: string;
  returns: { planId: string; epoch: number; holderId: string; sealed: string }[];
}

function pairOf(p: PendingRequest): BoxKeyPair {
  const pair = boxKeyPairFromSecret(fromBase64Url(p.secretKey));
  if (encodeBoxPublicKey(pair.publicKey) !== p.publicKey) throw new RecoveryError("This device's request is damaged. Start a new one.", "invalid");
  return pair;
}

/** Looks at what came back so far, opening it on this device. Nothing is sent but the request's own secret. */
export async function checkRequest(api: Api, p: PendingRequest): Promise<RequestProgress> {
  const s = await api.post<Returns>(`recovery/requests/${p.id}/status`, { pollSecret: p.pollSecret });
  const base = { state: s.state, expiresAt: s.expiresAt };
  if (s.state !== "open") return { ...base, have: 0, need: null, owner: null, rejected: 0, ready: false };
  try {
    const r = await rebuildFromReturns(pairOf(p), p.id, s.returns);
    r.secret.fill(0);
    return { ...base, have: r.used.length, need: r.threshold, owner: r.owner, rejected: r.rejected.length, ready: true };
  } catch (err) {
    if (err instanceof RecoveryError && err.code === "too_few") return { ...base, have: err.have, need: err.need, owner: null, rejected: Math.max(0, s.returns.length - err.have), ready: false };
    throw err;
  }
}

export interface Recovered {
  vault: Unlocked;
  /** The new recovery phrase: the old one stopped working. */
  phrase: string;
  /** False when the new pieces could not be dealt right away: the owner deals again in the vault. */
  dealtAgain: boolean;
}

/**
 * With enough pieces back: rebuilds the secret, signs in with the token it
 * gives, opens the vault key from the recovery slot, and rotates. A new
 * recovery phrase replaces the old one, and the pieces are dealt again with a
 * new secret, so the pieces just used fit nothing any more.
 */
export async function finishRecovery(api: Api, p: PendingRequest, origin: string): Promise<Recovered> {
  const s = await api.post<Returns>(`recovery/requests/${p.id}/status`, { pollSecret: p.pollSecret });
  if (s.state !== "open") throw new RecoveryError("This request is closed. Start a new one.", "invalid");
  const r = await rebuildFromReturns(pairOf(p), p.id, s.returns);
  const keys = await recoveryKeys(r.secret, r.planId, r.epoch);
  r.secret.fill(0);
  const opened = await api.post<{ recovery: { planId: string; epoch: number; wrappedKey: string } }>("recovery/open", { lookupId: keys.lookupId, authToken: keys.authToken, requestId: p.id, pollSecret: p.pollSecret });
  const vault = await ops.unlockedFrom(await unwrapFromRecovery(keys.kek, opened.recovery.wrappedKey, r.planId, r.epoch));
  keys.kek.fill(0);
  keepPending(null);
  // A way in that does not depend on anyone else comes first; then the pieces are dealt again.
  const phrase = await ops.replaceRecoveryPhrase(api, vault);
  let dealtAgain = false;
  try {
    const state = await loadRecovery(api, vault, null);
    dealtAgain = !!(await dealAgain(api, vault, null, state, origin));
  } catch {
    dealtAgain = false;
  }
  return { vault, phrase, dealtAgain };
}
