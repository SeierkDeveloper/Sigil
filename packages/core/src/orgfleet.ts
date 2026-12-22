// Agent fleets: an organisation's agents grouped to share chosen folders, with
// budgets and signed handoffs.
//
// A fleet names its agents and its folders. An agent in a fleet opens those
// folders and nothing else of the organisation, and still never more than each
// folder's rule and the vault it belongs to allow (orgAccessIn, org.ts). Making
// or changing a fleet goes through the same plan as any change of people or
// rules: a folder an agent loses gets a new key.
//
// A budget is a number of reads and a number of writes per day (UTC). The node
// counts them, because it is the one that answers:
//
//   one read    a folder's titles listed, or one memory opened in full
//   one write   one memory added, changed or deleted, or one task handed over
//
// The node cannot count what an agent does with a memory after it was served,
// how many tokens a model spends on it, or what it costs. No budget says so.
//
// A handoff is a task from one agent of a fleet to another, with the memories
// that go with it:
//
//   statement   ids only: the organisation, both agents, the memories, the time
//               and the hash of the sealed task. The node reads this part.
//   task        sealed to the receiving agent's own key (box.ts). The node
//               cannot read it.
//   signature   Ed25519 by a key derived from the sending agent's secret, over
//               the statement. The statement holds the hash of the box, so
//               neither part can be exchanged.
//   bind        inside the box: a MAC over the signing key under a key both
//               agents' own key pairs agree on (X25519). The receiver knows
//               the sender's public key from the member entry, which carries a
//               tag under the organisation key, so a signing key the node made
//               up is noticed.
//
// A handoff names memories and carries none, and no key. The receiver opens
// them with its own key and its own role, or not at all.

import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { hkdf as hkdfSync } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { agentBoxPair } from "./agent";
import { decodeBoxPublicKey, openSealedJson, sealJson } from "./box";
import { DecryptError, randomId } from "./crypto";
import { equalBytes, fromBase64Url, toBase64Url, toHex, utf8 } from "./encoding";
import { canonicalJson, isSigningKey, type SigningKey } from "./life";

export const MAX_ORG_FLEETS = 20;
export const MAX_ORG_BUDGET = 1_000_000;
export const MAX_ORG_HANDOFF_MEMORIES = 50;
/** The longest task text, in characters. */
export const MAX_ORG_TASK = 20_000;
/** How many tasks may wait for one agent. */
export const MAX_ORG_HANDOFFS_WAITING = 50;

const ID = /^[A-Za-z0-9_-]{8,64}$/;
const HEX = /^[0-9a-f]{64}$/;

// ---------------------------------------------------------------- budgets

export type OrgBudgetUnit = "reads" | "writes";

/** The most an agent or a fleet may do in one day, UTC. Null is no limit; 0 is nothing. */
export interface OrgBudget {
  reads: number | null;
  writes: number | null;
}

export const NO_ORG_BUDGET: OrgBudget = { reads: null, writes: null };

export function isOrgBudget(value: unknown): value is OrgBudget {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const ok = (n: unknown) => n === null || (typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= MAX_ORG_BUDGET);
  return Object.keys(v).length === 2 && ok(v.reads) && ok(v.writes);
}

export function orgBudgetText(b: OrgBudget): string {
  return `reads=${b.reads ?? "none"};writes=${b.writes ?? "none"}`;
}

/** The day a budget counts in: UTC, as YYYY-MM-DD. */
export function orgBudgetDay(at = Date.now()): string {
  return new Date(at).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------- handoffs

/** The agent's own Ed25519 key, derived from its secret like its box key: the same on the owner's device and in the connector. */
export function agentSigningKey(secret: Uint8Array): SigningKey {
  if (secret.length !== 32) throw new Error("An app secret is 32 bytes.");
  const seed = hkdfSync(sha256, secret, utf8("sigil/agent-sign/v1"), utf8("sigil:agent-sign"), 32);
  return { seed, publicKey: toBase64Url(ed25519.getPublicKey(seed)) };
}

export interface OrgHandoffMemory {
  folderId: string;
  id: string;
}

/** What the node reads of a handoff. Ids and a hash, nothing about the task. */
export interface OrgHandoffStatement {
  v: 1;
  id: string;
  orgId: string;
  /** Member ids of the two agents. */
  from: string;
  to: string;
  memories: OrgHandoffMemory[];
  createdAt: string;
  /** SHA-256 of the sealed task. */
  box: string;
}

export interface SignedOrgHandoff {
  /** The statement as the exact text that was signed. */
  statement: string;
  signingKey: string;
  signature: string;
  sealed: string;
}

interface TaskPayload {
  v: 1;
  task: string;
  bind: string;
}

const handoffContext = (s: Pick<OrgHandoffStatement, "orgId" | "id" | "from" | "to">) => `org-handoff:${s.orgId}:${s.id}:${s.from}:${s.to}`;
const handoffMessage = (statement: string) => utf8(`sigil-org-handoff-v1\n${statement}`);
const boxHash = (sealed: string) => toHex(sha256(utf8(`sigil-org-handoff-box:v1:${sealed}`)));

function bindKey(secretKey: Uint8Array, otherPublicKey: string): Uint8Array {
  return hkdfSync(sha256, x25519.getSharedSecret(secretKey, decodeBoxPublicKey(otherPublicKey)), utf8("sigil/org-handoff-bind/v1"), utf8("sigil:org-handoff-bind"), 32);
}

const bindOf = (key: Uint8Array, context: string, signingKey: string) => toHex(hmac(sha256, key, utf8(`${context}:${signingKey}`)));

/** Checks the memories a handoff names and puts them in the one order that is signed. */
export function cleanOrgHandoffMemories(value: readonly OrgHandoffMemory[]): OrgHandoffMemory[] {
  if (!Array.isArray(value) || value.length > MAX_ORG_HANDOFF_MEMORIES) throw new Error(`A handoff names up to ${MAX_ORG_HANDOFF_MEMORIES} memories.`);
  const seen = new Map<string, OrgHandoffMemory>();
  for (const m of value) {
    if (!m || !ID.test(String(m.folderId)) || !ID.test(String(m.id))) throw new Error("A handoff names a memory by its id and its folder's.");
    seen.set(m.id, { folderId: m.folderId, id: m.id });
  }
  return [...seen.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** Writes, seals and signs a handoff on the sending agent's machine. */
export function sealOrgHandoff(
  secret: Uint8Array,
  input: { orgId: string; from: string; to: { id: string; publicKey: string }; task: string; memories: readonly OrgHandoffMemory[]; id?: string; createdAt?: string },
): SignedOrgHandoff & { id: string } {
  const task = input.task.replace(/\r\n/g, "\n").trim();
  if (!task) throw new Error("A handoff says what the task is.");
  if (task.length > MAX_ORG_TASK) throw new Error(`A task is up to ${MAX_ORG_TASK} characters. Write the rest as a memory and name it in the handoff.`);
  if (input.to.id === input.from) throw new Error("A handoff goes to another agent.");
  const id = input.id ?? randomId();
  const key = agentSigningKey(secret);
  const ref = { orgId: input.orgId, id, from: input.from, to: input.to.id };
  const payload: TaskPayload = { v: 1, task, bind: bindOf(bindKey(agentBoxPair(secret).secretKey, input.to.publicKey), handoffContext(ref), key.publicKey) };
  const sealed = sealJson(decodeBoxPublicKey(input.to.publicKey), payload, handoffContext(ref));
  const body: OrgHandoffStatement = { v: 1, ...ref, memories: cleanOrgHandoffMemories(input.memories), createdAt: input.createdAt ?? new Date().toISOString(), box: boxHash(sealed) };
  const statement = canonicalJson(body);
  return { id, statement, signingKey: key.publicKey, signature: toBase64Url(ed25519.sign(handoffMessage(statement), key.seed)), sealed };
}

/**
 * The signature, the form of the statement and that the box is the one it
 * names. The node checks this much, and so does the receiver. Whether the
 * signing key is the sender's is for openOrgHandoff. Null when anything is off.
 */
export function verifyOrgHandoff(h: SignedOrgHandoff): OrgHandoffStatement | null {
  try {
    if (!isSigningKey(h.signingKey)) return null;
    const sig = fromBase64Url(h.signature);
    if (sig.length !== 64 || !ed25519.verify(sig, handoffMessage(h.statement), fromBase64Url(h.signingKey))) return null;
    const s = JSON.parse(h.statement) as OrgHandoffStatement;
    // One text per statement: a padded or reordered copy is not the signed one, and nothing extra rides along.
    if (canonicalJson(s) !== h.statement || Object.keys(s).length !== 8 || s.v !== 1) return null;
    if (![s.id, s.orgId, s.from, s.to].every((x) => typeof x === "string" && ID.test(x)) || s.from === s.to) return null;
    if (typeof s.createdAt !== "string" || Number.isNaN(Date.parse(s.createdAt)) || !HEX.test(String(s.box)) || s.box !== boxHash(h.sealed)) return null;
    if (canonicalJson(cleanOrgHandoffMemories(s.memories)) !== canonicalJson(s.memories)) return null;
    return s;
  } catch {
    return null;
  }
}

/** Opens a handoff with the receiving agent's secret and checks that it comes from the agent whose public key is given. */
export function openOrgHandoff(secret: Uint8Array, senderPublicKey: string, h: SignedOrgHandoff): { statement: OrgHandoffStatement; task: string } {
  const s = verifyOrgHandoff(h);
  if (!s) throw new DecryptError("This handoff is not signed the way a handoff is.");
  const pair = agentBoxPair(secret);
  const p = openSealedJson<TaskPayload>(pair, h.sealed, handoffContext(s));
  const bind = bindOf(bindKey(pair.secretKey, senderPublicKey), handoffContext(s), h.signingKey);
  if (typeof p.task !== "string" || !equalBytes(utf8(bind), utf8(String(p.bind ?? "")))) throw new DecryptError("This handoff does not come from the agent it names.");
  return { statement: s, task: p.task.slice(0, MAX_ORG_TASK) };
}
