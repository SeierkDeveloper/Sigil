// Live memory: an agent or app is told the moment something it may read
// changes, and an owner's rule can wake an agent to work on it.
//
// What the node sends is where and what kind, never what: ids, the folder, the
// kind of change, a version and a number. The agent then reads through the
// ordinary routes, so its folders, budgets, protected folders, pauses and the
// read log hold as they always do.
//
//   event   one change, for an app its owner lets be told of changes. Kept
//           until the app says it has it; numbered per app, so a gap never
//           tells of a folder the app cannot read.
//   rule    "when this changes, wake this agent", written by the owner. Its
//           name and instruction are encrypted under a key from the agent's
//           own secret, which the owner's device and the agent hold and the
//           node does not. What the node enforces (the source, the kinds of
//           change and the folders the agent may write while it works) is
//           bound to that text, so a rule changed on the way does not open.
//   wake    one run of a rule, with the changes that led to it.
//   chain   what an agent writes while it works on a wake belongs to the chain
//           the wake belongs to. The node counts, the agent does not. In one
//           chain a rule wakes once, an agent is never woken by its own write,
//           and the chain ends after MAX_CHAIN_DEPTH wakes in a row.

import { sha256 } from "@noble/hashes/sha2.js";
import { DecryptError, decryptJson, encryptJson, hkdf, importKey } from "./crypto";
import { toHex, utf8 } from "./encoding";
import { canonicalJson } from "./life";

/** What can happen to something an app may read. handoff: a note was left in a team space, or a task was handed to the agent in an organisation. */
export const LIVE_KINDS = ["created", "changed", "deleted", "handoff"] as const;
export type LiveKind = (typeof LIVE_KINDS)[number];

/** What a rule can wait for. finished: another agent finished the wake it was working on. */
export const WAKE_KINDS = [...LIVE_KINDS, "finished"] as const;
export type WakeKind = (typeof WAKE_KINDS)[number];

export const LIVE = {
  /** A line on an idle stream this often, so both ends notice a connection that died. */
  heartbeatSeconds: 20,
  /** A stream is ended and opened again after this long: hosts cut requests that stay open for long. */
  streamMinutes: 10,
  /** Events kept for one app until every subscriber has them. Past either bound the app is told to list again. */
  keepEvents: 5000,
  keepDays: 7,
  /** Names an app may keep its own place under. */
  subscribers: 10,
  /** Rules in one vault. */
  rules: 50,
  /** Changes listed in one wake. When there were more, the wake says so. */
  wakeChanges: 200,
  /** Wakes waiting for one agent. */
  wakesWaiting: 100,
  /** Times a wake is given out again when the agent never says how it ended. */
  attempts: 3,
  /** What an agent writes this long after a wake still belongs to its chain. */
  chainMinutes: 10,
  defaultDaily: 20,
  maxDaily: 500,
  defaultQuietSeconds: 10,
  maxQuietSeconds: 3600,
  /** The longest a run may be asked for. */
  maxRunSeconds: 3900,
} as const;

/** Wakes in a row, each caused by the one before, until the chain is stopped. */
export const MAX_CHAIN_DEPTH = 6;

const ID = /^[A-Za-z0-9_-]{8,64}$/;
/** An id is text: "undefined" would pass the pattern too. */
export const isLiveId = (v: unknown): v is string => typeof v === "string" && ID.test(v);

export type LivePlace = "vault" | "space" | "org";

/** One change, as an app is told of it. */
export interface LiveEvent {
  /** The same however often the event is sent. */
  id: string;
  /** Its number for this app: one more than the event before it. */
  seq: number;
  kind: LiveKind;
  /** Where it is: the vault, a team space or an organisation. */
  place: LivePlace;
  orgId: string | null;
  /** The folder; for a team space the space; null for a task handed over in an organisation. */
  folderId: string | null;
  /** The memory, or for a handoff the note or task. */
  memoryId: string;
  /** When the node stored this version. Of two events about one memory, the later version is the newer. Null when it was deleted. */
  version: string | null;
  at: string;
}

export interface WakeSource {
  /**
   * folder   a folder of the vault
   * space    a team space the agent is in
   * org      a folder of an organisation (orgId names the organisation)
   * tasks    tasks handed to the agent in an organisation (id is the organisation)
   * agent    another agent of the vault finishing a wake (id is that agent)
   */
  kind: "folder" | "space" | "org" | "tasks" | "agent";
  id: string;
  orgId?: string;
}

/** The part of a rule the node reads and enforces. */
export interface WakeScope {
  source: WakeSource;
  kinds: WakeKind[];
  /**
   * What the agent may write while it works on this wake: ids of folders, team
   * spaces and folders of an organisation, or of an organisation itself, for
   * handing tasks on in it. Empty: it only reads. Never more than the agent may
   * do anyway.
   */
  write: string[];
}

/** The part of a rule the node cannot read. */
export interface WakeText {
  name: string;
  instruction: string;
}

export const MAX_WAKE_NAME = 80;
export const MAX_WAKE_INSTRUCTION = 4000;

/** Which kinds of change each source can have. */
export function kindsFor(source: WakeSource["kind"]): readonly WakeKind[] {
  if (source === "agent") return ["finished"];
  if (source === "tasks") return ["handoff"];
  if (source === "space") return LIVE_KINDS;
  return ["created", "changed", "deleted"];
}

/** Puts a scope in its one form, or throws. */
export function cleanWakeScope(value: unknown): WakeScope {
  const v = (value ?? {}) as { source?: Partial<WakeSource>; kinds?: unknown; write?: unknown };
  const s = v.source;
  if (!s || !["folder", "space", "org", "tasks", "agent"].includes(String(s.kind)) || !isLiveId(s.id)) throw new Error("A rule names what it waits for.");
  if (s.kind === "org" && !isLiveId(s.orgId)) throw new Error("A rule on an organisation's folder names the organisation.");
  const source: WakeSource = s.kind === "org" ? { kind: "org", id: String(s.id), orgId: String(s.orgId) } : { kind: s.kind!, id: String(s.id) };
  const may = kindsFor(source.kind);
  const asked = Array.isArray(v.kinds) ? v.kinds : [];
  if (asked.some((k) => !may.includes(k as WakeKind))) throw new Error("A rule cannot wait for that kind of change there.");
  const kinds = may.filter((k) => asked.includes(k));
  if (!kinds.length) throw new Error("A rule waits for at least one kind of change.");
  if (!Array.isArray(v.write) || v.write.length > 200 || v.write.some((id) => !isLiveId(id))) throw new Error("A rule names the folders the agent may write by id.");
  return { source, kinds, write: [...new Set(v.write.map(String))].sort() };
}

const wakeAad = (ruleId: string, scope: WakeScope) => `sigil:wake-rule:${ruleId}:${toHex(sha256(utf8(canonicalJson(cleanWakeScope(scope)))))}`;

async function wakeKey(secret: Uint8Array): Promise<CryptoKey> {
  if (secret.length !== 32) throw new Error("An app secret is 32 bytes.");
  return importKey(await hkdf(secret, "sigil:live:rule"));
}

/** Seals a rule's name and instruction on the owner's device, bound to the rule's id and to its scope. */
export async function sealWakeText(secret: Uint8Array, ruleId: string, scope: WakeScope, text: WakeText): Promise<string> {
  const name = text.name.replace(/\s+/g, " ").trim().slice(0, MAX_WAKE_NAME);
  const instruction = text.instruction.replace(/\r\n/g, "\n").trim();
  if (!instruction) throw new Error("Write what the agent should do.");
  if (instruction.length > MAX_WAKE_INSTRUCTION) throw new Error(`An instruction is up to ${MAX_WAKE_INSTRUCTION} characters. Put the rest in a memory the agent may read.`);
  return encryptJson(await wakeKey(secret), { v: 1, name: name || "A rule", instruction }, wakeAad(ruleId, scope));
}

/** Opens it, on the owner's device or where the agent runs. Fails when the rule or its scope is not the one the owner wrote. */
export async function openWakeText(secret: Uint8Array, ruleId: string, scope: WakeScope, sealed: string): Promise<WakeText> {
  const t = await decryptJson<{ v: number; name: string; instruction: string }>(await wakeKey(secret), sealed, wakeAad(ruleId, scope));
  if (t.v !== 1 || typeof t.name !== "string" || typeof t.instruction !== "string") throw new DecryptError("This rule is damaged.");
  return { name: t.name.slice(0, MAX_WAKE_NAME), instruction: t.instruction.slice(0, MAX_WAKE_INSTRUCTION) };
}

/** A change as a wake lists it. For "finished", folderId is null and memoryId is the id of the wake the other agent finished. */
export type WakeChange = Pick<LiveEvent, "place" | "orgId" | "folderId" | "memoryId" | "version" | "at"> & { kind: WakeKind };

/**
 * Adds a change to a wake's list. Of several changes to one memory the last
 * one counts, at its place in the order; a memory written and then edited
 * before the agent woke is still a new one.
 */
export function addWakeChange(list: WakeChange[], c: WakeChange): { list: WakeChange[]; dropped: boolean } {
  const same = (x: WakeChange) => x.memoryId === c.memoryId && x.folderId === c.folderId && (x.kind === "handoff") === (c.kind === "handoff");
  const before = list.find(same);
  const kind = before && before.kind === "created" && c.kind === "changed" ? "created" : before && before.kind === "deleted" && c.kind === "created" ? "changed" : c.kind;
  const next = [...list.filter((x) => !same(x)), { ...c, kind }];
  return next.length > LIVE.wakeChanges ? { list: next.slice(-LIVE.wakeChanges), dropped: true } : { list: next, dropped: false };
}

// ---------------------------------------------------------------- the lines in the read log

/** Why a chain did not go on. */
export type ChainStop = "own" | "twice" | "depth";
/** Why a wake that waited was let go. */
export type WakeDrop = "old" | "many" | "paused" | "off" | "nothing" | "tries";

/** The steps of live memory in the read log. They are entries of the kind "handoff": work passed to an agent. */
export type LiveStep =
  | { step: "woke"; depth: number; ref: string }
  | { step: "done" | "failed" | "held"; ref: string }
  | { step: "stopped"; why: ChainStop; ref: string }
  | { step: "dropped"; why: WakeDrop; ref: string }
  | { step: "told"; seq: number }
  | { step: "paused" | "resumed" };

export function liveStep(s: LiveStep): string {
  if (s.step === "woke") return `live-woke-${s.depth}-${s.ref}`;
  if (s.step === "stopped" || s.step === "dropped") return `live-${s.step}-${s.why}-${s.ref}`;
  if (s.step === "told") return `live-told-${s.seq}`;
  return "ref" in s ? `live-${s.step}-${s.ref}` : `live-${s.step}`;
}

export function parseLiveStep(value: string | null): LiveStep | null {
  const m = /^live-(woke|done|failed|held|stopped|dropped|told|paused|resumed)(?:-(.+))?$/.exec(value ?? "");
  if (!m) return null;
  const rest = m[2] ?? "";
  const step = m[1] as LiveStep["step"];
  if (step === "paused" || step === "resumed") return rest ? null : ({ step } as LiveStep);
  if (step === "told") return /^\d{1,15}$/.test(rest) ? { step, seq: Number(rest) } : null;
  if (step === "woke") {
    const w = /^(\d{1,3})-([A-Za-z0-9_-]{8,64})$/.exec(rest);
    return w ? { step, depth: Number(w[1]), ref: w[2] } : null;
  }
  if (step === "stopped") {
    const w = /^(own|twice|depth)-([A-Za-z0-9_-]{8,64})$/.exec(rest);
    return w ? { step, why: w[1] as ChainStop, ref: w[2] } : null;
  }
  if (step !== "dropped") return ID.test(rest) ? { step, ref: rest } : null;
  const w = /^(old|many|paused|off|nothing|tries)-([A-Za-z0-9_-]{8,64})$/.exec(rest);
  return w ? { step, why: w[1] as WakeDrop, ref: w[2] } : null;
}

export const CHAIN_STOP_TEXT: Record<ChainStop, string> = {
  own: "the agent does not wake from its own writing",
  twice: "this rule already woke its agent in this chain",
  depth: `a chain ends after ${MAX_CHAIN_DEPTH} wakes in a row`,
};

export const WAKE_DROP_TEXT: Record<WakeDrop, string> = {
  old: `it waited longer than ${LIVE.keepDays} days for the agent`,
  many: `more than ${LIVE.wakesWaiting} wakes waited for the agent`,
  paused: "the agent was paused",
  off: "the rule was turned off or deleted",
  nothing: "nothing that led to it is still there for the agent to read",
  tries: `the agent took it ${LIVE.attempts} times and never said how it ended`,
};
