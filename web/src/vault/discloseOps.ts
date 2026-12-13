// Proofs of a fact, made on the owner's device: the claim and its evidence are
// put together here and signed with the vault's signing key; only the
// statement's hash goes to the server for the log. Once that hour is sealed,
// the proof is completed with the sealed entry and can be downloaded or shared
// by link. The proof itself is kept under the vault key.
//
// Version 2 proofs (zero knowledge) are made here too: the hidden value, its
// salt and the space key stay on this device; the proof worker computes the
// commitment and the proof, and only the statement's hash goes to the server.
//
// Version 3 proofs of sealed history are made here from the vault's sealed
// presence: this device picks the few hours a claim needs, never the first.

import {
  AAD,
  answerHistoryRequest,
  answerProofRequest,
  makeHistoryDisclosure,
  type AnswerDisclosure,
  type HistoryParams,
  type PresenceHistory,
  openAppSecret,
  openProofRequest,
  proofRequestExpired,
  proofRequestKey,
  sealProofAnswer,
  type ProofAnswerInput,
  type ProofRequest,
  type ZkEngine,
  beforeClaim,
  commitFields,
  decryptJson,
  disclosureHash,
  encryptJson,
  makeZkDisclosure,
  spaceProofKey,
  COMMIT_KIND,
  encodeSpace,
  fieldClaim,
  memoryFields,
  randomId,
  signDisclosure,
  vaultSigningKey,
  type CertificateHour,
  type AnyDisclosure,
  type Claim,
  type Disclosure,
  type ZkRequest,
  type Memory,
  type SealedEntry,
} from "@sigil/core";
import type { Api } from "./api";
import { zkEngine, type ZkProgress } from "@/zk/client";
import type { AppView, Unlocked } from "./ops";

export interface ServerDisclosure {
  id: string;
  box: string;
  published: boolean;
  createdAt: string;
}

export interface DisclosureView {
  id: string;
  published: boolean;
  createdAt: string;
  proof: AnyDisclosure | null;
  /** For a proof just made on this device: how long making it took, in milliseconds. */
  ms?: number;
}

export async function openDisclosures(vault: Unlocked, rows: ServerDisclosure[]): Promise<{ disclosures: DisclosureView[]; unreadable: number }> {
  let unreadable = 0;
  const disclosures: DisclosureView[] = [];
  for (const r of rows) {
    let proof: AnyDisclosure | null = null;
    try {
      proof = await decryptJson<AnyDisclosure>(vault.key, r.box, AAD.disclosure(r.id));
    } catch {
      unreadable++;
    }
    disclosures.push({ id: r.id, published: r.published, createdAt: r.createdAt, proof });
  }
  return { disclosures, unreadable };
}

interface PresenceProofs {
  origin: string;
  periodSeconds: number;
  hours: CertificateHour[];
  /** When each hour's seal was put on chain, where this site anchors its seals. */
  anchored?: Record<string, string>;
}

/** Writes a signed proof's hash into the log and keeps the proof under the vault key. */
export async function keep(api: Api, vault: Unlocked, d: AnyDisclosure): Promise<DisclosureView> {
  const id = randomId();
  const r = await api.post<{ disclosure: ServerDisclosure }>("disclosures", { id, hash: disclosureHash(d), box: await encryptJson(vault.key, d, AAD.disclosure(id)) });
  return { id, published: false, createdAt: r.disclosure.createdAt, proof: d };
}

/** Signs a claim and writes its hash into the log. */
async function make(api: Api, vault: Unlocked, claim: Claim, base: { origin: string; periodSeconds: number }): Promise<DisclosureView> {
  const key = await vaultSigningKey(vault.raw);
  const d: Disclosure = signDisclosure(key, { origin: base.origin, periodSeconds: base.periodSeconds, signingKey: key.publicKey, issuedAt: new Date().toISOString(), claim });
  return keep(api, vault, d);
}

/** The site's address and seal period, for a statement. */
export async function siteBase(): Promise<{ origin: string; periodSeconds: number }> {
  const r = await fetch("/api/seals?limit=1&signatures=off", { cache: "no-store", credentials: "same-origin" });
  const body = r.ok ? ((await r.json()) as { periodSeconds?: number }) : {};
  return { origin: window.location.origin, periodSeconds: body.periodSeconds ?? 3600 };
}

/**
 * A zero-knowledge proof of a claim about a hidden value, made in this browser.
 * The value is read from the memory here and never sent; the claim is refused if
 * the value does not meet it.
 */
export async function proveHidden(api: Api, vault: Unlocked, request: ZkRequest, progress?: (p: ZkProgress) => void): Promise<DisclosureView> {
  const t0 = performance.now();
  const key = await vaultSigningKey(vault.raw);
  const d = await makeZkDisclosure(zkEngine(progress), key, await siteBase(), request);
  const ms = Math.round(performance.now() - t0);
  return { ...(await keep(api, vault, d)), ms };
}

/** The secret a member proves it holds, with the space's tag for it set on the site first when the site has none. */
async function spaceSecret(api: Api, engine: ZkEngine, space: { id: string; epoch: number; raw: Uint8Array }): Promise<bigint> {
  const secret = await spaceProofKey(space.raw, space.id, space.epoch);
  const tag = "0x" + (await engine.hash([COMMIT_KIND.space, encodeSpace(space.id), secret])).toString(16).padStart(64, "0");
  let site: string | null = null;
  try {
    site = (await api.get<{ tag: { tag: string } }>(`spaces/${encodeURIComponent(space.id)}/proof-tag/${space.epoch}`)).tag.tag;
  } catch {
    site = null;
  }
  if (site !== tag) {
    try {
      await api.put(`spaces/${space.id}/proof-tag`, { epoch: space.epoch, tag });
    } catch (err) {
      throw new Error(site ? `This site holds another tag for the space's key, so a proof would not check. ${(err as Error).message}` : (err as Error).message);
    }
  }
  return secret;
}

/**
 * A zero-knowledge proof that this vault holds a team space's key as it is now,
 * without showing which member it is. The space's tag for this key is set first
 * when the site has none; the proof is refused when the site's tag is not this key's.
 */
export async function proveSpaceMember(api: Api, vault: Unlocked, space: { id: string; name: string; epoch: number; raw: Uint8Array }, progress?: (p: ZkProgress) => void): Promise<DisclosureView> {
  const t0 = performance.now();
  const key = await vaultSigningKey(vault.raw);
  const engine = zkEngine(progress);
  const secret = await spaceSecret(api, engine, space);
  const d = await makeZkDisclosure(engine, key, await siteBase(), { kind: "spaceMember", space: space.id, label: space.name, epoch: space.epoch, key: secret });
  const ms = Math.round(performance.now() - t0);
  return { ...(await keep(api, vault, d)), ms };
}

async function site(api: Api): Promise<PresenceProofs> {
  return api.get<PresenceProofs>("proof/presence");
}

export type FieldMode = { kind: "field" } | { kind: "before"; date: string; years: number | null };

/** A claim about one field of one memory: the field revealed, or a date in it compared with a day. */
export async function proveField(api: Api, vault: Unlocked, memory: Memory, fieldIndex: number, mode: FieldMode): Promise<DisclosureView> {
  const commitment = commitFields(memoryFields(memory));
  const claim = mode.kind === "field" ? fieldClaim(commitment, fieldIndex) : beforeClaim(commitment, fieldIndex, mode.date, mode.years);
  const s = await site(api);
  return make(api, vault, claim, s);
}

/** The vault's sealed presence as this device reads it: every hour with its proof, and when each was put on chain. */
async function presence(api: Api): Promise<{ origin: string; periodSeconds: number; history: PresenceHistory }> {
  const s = await site(api);
  const anchored = new Map(Object.entries(s.anchored ?? {}).map(([h, at]) => [Number(h), Date.parse(at)] as const));
  return { origin: s.origin, periodSeconds: s.periodSeconds, history: { hours: s.hours, anchored } };
}

/**
 * A proof of sealed history (version 3): how far back it goes, or that it was
 * kept through months with no long gap. This device picks the fewest sealed
 * hours that show it, never the first; the claim is refused when the history
 * does not hold it.
 */
export async function proveSealedHistory(api: Api, vault: Unlocked, params: HistoryParams): Promise<DisclosureView> {
  const p = await presence(api);
  const d = makeHistoryDisclosure(await vaultSigningKey(vault.raw), { origin: p.origin, periodSeconds: p.periodSeconds }, params, p.history);
  return keep(api, vault, d);
}

/** A claim of membership in a team space since the vault joined it. */
export async function proveMember(api: Api, vault: Unlocked, space: { id: string; name: string }): Promise<DisclosureView> {
  const { entry } = await api.get<{ entry: SealedEntry | null }>(`proof/space/${space.id}`);
  if (!entry) throw new Error("The record of joining this space is not sealed yet, or was made before this kind of proof existed. Try again once the hour is over.");
  const s = await site(api);
  return make(api, vault, { kind: "member", space: space.id, label: space.name, entry }, s);
}

/** Adds the sealed entry once its hour is over. Returns the same view while it is not sealed yet. */
export async function complete(api: Api, vault: Unlocked, view: DisclosureView): Promise<DisclosureView> {
  if (!view.proof || view.proof.anchor) return view;
  const { anchor } = await api.get<{ anchor: SealedEntry | null }>(`disclosures/${view.id}/anchor`);
  if (!anchor) return view;
  const proof = { ...view.proof, anchor };
  await api.put(`disclosures/${view.id}`, { box: await encryptJson(vault.key, proof, AAD.disclosure(view.id)) });
  return { ...view, proof };
}

export async function publish(api: Api, view: DisclosureView): Promise<void> {
  if (!view.proof?.anchor) throw new Error("The proof is not sealed yet.");
  await api.put(`disclosures/${view.id}/publish`, { proof: JSON.stringify(view.proof) });
}

export async function unpublish(api: Api, id: string): Promise<void> {
  await api.del(`disclosures/${id}/publish`);
}

export async function remove(api: Api, id: string): Promise<void> {
  await api.del(`disclosures/${id}`);
}

export function proofLink(origin: string, id: string): string {
  return `${origin.replace(/\/$/, "")}/verify?proof=${id}`;
}

// ---------------------------------------------------------------- proof requests: apps ask, the owner answers with a proof

export type ProofRequestState = "waiting" | "answered" | "denied" | "expired";

export interface ServerProofRequest {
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

export interface ProofRequestView {
  id: string;
  appId: string;
  /** The app's name as this vault knows it; null when the app is no longer connected. */
  appName: string | null;
  /** Whether the app can still be answered: connected and not revoked. */
  appActive: boolean;
  state: ProofRequestState;
  expiresAt: string;
  createdAt: string;
  decidedAt: string | null;
  disclosureId: string | null;
  /** The request, opened on this device. Null when it could not be opened. */
  request: ProofRequest | null;
  /** Why it could not be opened, in words. */
  problem: string | null;
}

/** Opens each request with the key this vault shares with the app that sent it. */
export async function openProofRequests(vault: Unlocked, rows: ServerProofRequest[], apps: AppView[]): Promise<{ requests: ProofRequestView[]; unreadable: number }> {
  let unreadable = 0;
  const requests: ProofRequestView[] = [];
  for (const r of rows) {
    const app = apps.find((a) => a.id === r.appId) ?? null;
    let request: ProofRequest | null = null;
    let problem: string | null = null;
    try {
      if (!app) throw new Error("The app that asked is no longer connected.");
      request = await openProofRequest(await proofRequestKey(await openAppSecret(vault.key, app)), app.id, r.id, r.box);
      // The expiry the site enforces is the one the app sealed.
      if (request.expiresAt !== r.expiresAt) {
        request = null;
        throw new Error("The expiry this site holds is not the one the app sealed, so it cannot be answered.");
      }
    } catch (err) {
      problem = (err as Error).message || "This request could not be opened.";
      if (app) unreadable++;
    }
    requests.push({
      id: r.id,
      appId: r.appId,
      appName: app?.name ?? null,
      appActive: !!app && !app.revokedAt,
      state: r.state,
      expiresAt: r.expiresAt,
      createdAt: r.createdAt,
      decidedAt: r.decidedAt,
      disclosureId: r.disclosureId,
      request,
      problem,
    });
  }
  return { requests, unreadable };
}

/** What answers a request, as the owner picked it: a line of a memory, the team space asked about, or the vault's sealed history. */
export type RequestAnswer = { field: string; value: string } | { space: { id: string; name: string; epoch: number; raw: Uint8Array } } | { history: true };

/**
 * Answers an app's request with a proof made in this browser. The line's value
 * stays here; the proof names the request, goes to the app under the key only
 * the app and this vault hold, and is kept under Proof like any other.
 */
export async function answerRequest(
  api: Api,
  vault: Unlocked,
  apps: AppView[],
  view: ProofRequestView,
  answer: RequestAnswer,
  progress?: (p: ZkProgress) => void,
  /** The prover and the site's address and seal period: this browser's, unless given (the tests run the prover in Node). */
  deps: { engine?: ZkEngine; base?: { origin: string; periodSeconds: number }; now?: number } = {},
): Promise<{ request: ProofRequestView; disclosure: DisclosureView }> {
  const r = view.request;
  if (!r || view.state !== "waiting") throw new Error("This request is not waiting for an answer.");
  if (proofRequestExpired(r)) throw new Error("This request has expired. It can no longer be answered.");
  const app = apps.find((a) => a.id === view.appId);
  if (!app || app.revokedAt) throw new Error("The app that asked was disconnected. Its request can no longer be answered.");
  const t0 = performance.now();
  const key = await vaultSigningKey(vault.raw);
  let d: AnswerDisclosure;
  if ("history" in answer) {
    if (r.question.kind !== "history" && r.question.kind !== "continuity") throw new Error("This question is not about sealed history.");
    const p = await presence(api);
    d = answerHistoryRequest(key, { origin: p.origin, periodSeconds: p.periodSeconds, now: deps.now }, r, app.name, p.history);
  } else {
    const engine = deps.engine ?? zkEngine(progress);
    let input: ProofAnswerInput;
    if ("space" in answer) {
      if (r.question.kind !== "member" || answer.space.id !== r.question.space) throw new Error("That is not the space the app asked about.");
      input = { space: { label: answer.space.name, epoch: answer.space.epoch, key: await spaceSecret(api, engine, answer.space) } };
    } else input = answer;
    d = await answerProofRequest(engine, key, deps.base ?? (await siteBase()), r, app.name, input);
  }
  const ms = Math.round(performance.now() - t0);
  const id = randomId();
  const box = await encryptJson(vault.key, d, AAD.disclosure(id));
  const sealedForApp = await sealProofAnswer(await proofRequestKey(await openAppSecret(vault.key, app)), app.id, view.id, d);
  const out = await api.post<{ request: ServerProofRequest }>(`proof-requests/${view.id}/answer`, { disclosure: { id, hash: disclosureHash(d), box }, answer: sealedForApp });
  return {
    request: { ...view, state: out.request.state, decidedAt: out.request.decidedAt, disclosureId: id },
    disclosure: { id, published: false, createdAt: out.request.decidedAt ?? new Date().toISOString(), proof: d, ms },
  };
}

export async function denyRequest(api: Api, view: ProofRequestView): Promise<ProofRequestView> {
  const out = await api.post<{ request: ServerProofRequest }>(`proof-requests/${view.id}/deny`, {});
  return { ...view, state: out.request.state, decidedAt: out.request.decidedAt };
}

export async function removeRequest(api: Api, id: string): Promise<void> {
  await api.del(`proof-requests/${id}`);
}
