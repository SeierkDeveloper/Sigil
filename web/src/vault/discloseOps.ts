// Proofs of a fact, made on the owner's device: the claim and its evidence are
// put together here and signed with the vault's signing key; only the
// statement's hash goes to the server for the log. Once that hour is sealed,
// the proof is completed with the sealed entry and can be downloaded or shared
// by link. The proof itself is kept under the vault key.
//
// Version 2 proofs (zero knowledge) are made here too: the hidden value, its
// salt and the space key stay on this device; the proof worker computes the
// commitment and the proof, and only the statement's hash goes to the server.

import {
  AAD,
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
  historyClaim,
  memoryFields,
  randomId,
  signDisclosure,
  statementHash,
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
import type { Unlocked } from "./ops";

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
}

/** Writes a signed proof's hash into the log and keeps the proof under the vault key. */
export async function keep(api: Api, vault: Unlocked, d: AnyDisclosure): Promise<DisclosureView> {
  const id = randomId();
  const r = await api.post<{ disclosure: ServerDisclosure }>("disclosures", { id, hash: d.version === 2 ? disclosureHash(d) : statementHash(d.statement), box: await encryptJson(vault.key, d, AAD.disclosure(id)) });
  return { id, published: false, createdAt: r.disclosure.createdAt, proof: d };
}

/** Signs a claim and writes its hash into the log. */
async function make(api: Api, vault: Unlocked, claim: Claim, base: { origin: string; periodSeconds: number }): Promise<DisclosureView> {
  const key = await vaultSigningKey(vault.raw);
  const d: Disclosure = signDisclosure(key, { origin: base.origin, periodSeconds: base.periodSeconds, signingKey: key.publicKey, issuedAt: new Date().toISOString(), claim });
  return keep(api, vault, d);
}

/** The site's address and seal period, for a statement. */
async function siteBase(): Promise<{ origin: string; periodSeconds: number }> {
  const r = await fetch("/api/seals?limit=1", { cache: "no-store", credentials: "same-origin" });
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

/**
 * A zero-knowledge proof that this vault holds a team space's key as it is now,
 * without showing which member it is. The space's tag for this key is set first
 * when the site has none; the proof is refused when the site's tag is not this key's.
 */
export async function proveSpaceMember(api: Api, vault: Unlocked, space: { id: string; name: string; epoch: number; raw: Uint8Array }, progress?: (p: ZkProgress) => void): Promise<DisclosureView> {
  const t0 = performance.now();
  const key = await vaultSigningKey(vault.raw);
  const engine = zkEngine(progress);
  const secret = await spaceProofKey(space.raw, space.id, space.epoch);
  const tag = "0x" + (await engine.hash([COMMIT_KIND.space, encodeSpace(space.id), secret])).toString(16).padStart(64, "0");
  const res = await fetch(`/api/spaces/${encodeURIComponent(space.id)}/proof-tag/${space.epoch}`, { cache: "no-store", credentials: "same-origin" });
  const site = res.ok ? ((await res.json()) as { tag: { tag: string } }).tag.tag : null;
  if (site !== tag) {
    try {
      await api.put(`spaces/${space.id}/proof-tag`, { epoch: space.epoch, tag });
    } catch (err) {
      throw new Error(site ? `This site holds another tag for the space's key, so a proof would not check. ${(err as Error).message}` : (err as Error).message);
    }
  }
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

/** A claim of months of sealed history, from the first and the latest sealed presence. */
export async function proveHistory(api: Api, vault: Unlocked): Promise<DisclosureView> {
  const s = await site(api);
  if (s.hours.length < 2) throw new Error("There is not enough sealed presence yet: keep using the vault, and come back after the first month.");
  return make(api, vault, historyClaim(s.hours[0], s.hours[s.hours.length - 1], s.periodSeconds), s);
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
