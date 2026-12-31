// Team spaces on the server. A space holds its name and memories as envelopes
// under the space key, and one row per member with the key sealed to that
// member, its role and a tag only key holders can make. The server enforces
// roles; it never holds the space key.

import type { StoredMemory } from "@sigil/core";
import { MAX_SPACE_MEMBERS, type SpaceKind, type SpaceRole } from "@sigil/core";
import { tx, type Db } from "./db";
import { HttpError, logRead, type AppAuth } from "./store";
import { getBoxKey, userByBoxKey } from "./inbox";
import { agentOf } from "./agents";
import { asWriter, assertWakeWrites } from "./livewriter";

type Row = Record<string, unknown>;
const now = () => new Date().toISOString();
const str = (v: unknown) => (v == null ? null : String(v));

export const SPACES_PER_VAULT = 50;
export const SPACE_MEMORY_LIMIT = 5000;

export type Actor = { kind: "vault"; userId: string } | { kind: "agent"; auth: AppAuth };

export interface MemberRow {
  id: string;
  spaceId: string;
  kind: "vault" | "agent";
  userId: string;
  appId: string | null;
  publicKey: string;
  role: SpaceRole;
  sealedKey: string;
  tag: string;
  label: string;
  createdAt: string;
  acceptedAt: string | null;
}

function toMember(r: Row): MemberRow {
  return {
    id: String(r.id),
    spaceId: String(r.space_id),
    kind: r.kind === "agent" ? "agent" : "vault",
    userId: String(r.user_id),
    appId: str(r.app_id),
    publicKey: String(r.public_key),
    role: r.role as SpaceRole,
    sealedKey: String(r.sealed_key),
    tag: String(r.tag),
    label: String(r.label),
    createdAt: String(r.created_at),
    acceptedAt: str(r.accepted_at),
  };
}

function spaceRow(db: Db, spaceId: string): Row {
  const r = db.prepare("SELECT * FROM spaces WHERE id = ?").get(spaceId) as Row | undefined;
  if (!r) throw new HttpError(404, "That space was not found.", "no_space");
  return r;
}

export function memberFor(db: Db, spaceId: string, actor: Actor): MemberRow | null {
  const r =
    actor.kind === "vault"
      ? (db.prepare("SELECT * FROM space_members WHERE space_id = ? AND kind = 'vault' AND user_id = ?").get(spaceId, actor.userId) as Row | undefined)
      : (db.prepare("SELECT * FROM space_members WHERE space_id = ? AND kind = 'agent' AND app_id = ?").get(spaceId, actor.auth.appId) as Row | undefined);
  return r ? toMember(r) : null;
}

function need(db: Db, spaceId: string, actor: Actor, role: "read" | "write" | "admin"): MemberRow {
  spaceRow(db, spaceId);
  const m = memberFor(db, spaceId, actor);
  if (!m) throw new HttpError(403, "You are not a member of this space.", "not_member");
  if (!m.acceptedAt && actor.kind === "vault") throw new HttpError(403, "Accept the space first.", "not_accepted");
  const rank = { read: 0, write: 1, admin: 2 } as const;
  if (rank[m.role] < rank[role]) throw new HttpError(403, role === "admin" ? "Only an admin of this space may do that." : "Your role in this space is read only.", "role");
  return m;
}

function logAgent(db: Db, actor: Actor, spaceId: string, step: string, count = 1): void {
  if (actor.kind === "agent") logRead(db, actor.auth, "space", `${step}-${spaceId}`, count);
}

/** Runs a member's write under the name of the agent that makes it, and within the wake it works on. */
function written<T>(db: Db, actor: Actor, spaceId: string, fn: () => T): T {
  if (actor.kind !== "agent") return fn();
  assertWakeWrites(db, actor.auth.appId, [spaceId]);
  return asWriter(db, actor.auth.appId, fn);
}

export interface NewMember {
  id: string;
  kind: "vault" | "agent";
  publicKey: string;
  role: SpaceRole;
  sealedKey: string;
  tag: string;
  label: string;
  appId?: string | null;
}

/** A shared memory (family or history) keeps what its members wrote: rules a team space does not have. */
function isMemory(space: Row): boolean {
  return space.kind === "family" || space.kind === "history";
}

export function createSpace(db: Db, userId: string, s: { id: string; meta: string; member: NewMember; kind?: SpaceKind }): void {
  tx(db, () => {
    if (db.prepare("SELECT 1 FROM spaces WHERE id = ?").get(s.id)) throw new HttpError(409, "A space with this id already exists.");
    const n = db.prepare("SELECT COUNT(*) AS n FROM space_members WHERE user_id = ? AND kind = 'vault'").get(userId) as Row;
    if (Number(n.n) >= SPACES_PER_VAULT) throw new HttpError(400, `A vault can be in up to ${SPACES_PER_VAULT} spaces.`);
    if (s.member.kind !== "vault" || s.member.role !== "admin") throw new HttpError(400, "A space is made by a vault, as its first admin.", "invalid");
    if (getBoxKey(db, userId)?.publicKey !== s.member.publicKey) throw new HttpError(400, "A space is sealed first to your own vault key.", "invalid");
    const at = now();
    db.prepare("INSERT INTO spaces (id, created_by, meta, epoch, created_at, updated_at, kind) VALUES (?, ?, ?, 1, ?, ?, ?)").run(s.id, userId, s.meta, at, at, s.kind ?? "team");
    insertMember(db, s.id, userId, null, s.member, null, at, at);
    // The vault's own sealed record of joining: a proof of membership can rest on it.
    logRead(db, { appId: "vault", userId }, "space", `joined-${s.id}`, 1);
  });
}

function insertMember(db: Db, spaceId: string, userId: string, appId: string | null, m: NewMember, addedBy: string | null, at: string, acceptedAt: string | null): void {
  if (db.prepare("SELECT 1 FROM space_members WHERE id = ?").get(m.id)) throw new HttpError(409, "A member with this id already exists.");
  if (db.prepare("SELECT 1 FROM space_members WHERE space_id = ? AND public_key = ?").get(spaceId, m.publicKey)) throw new HttpError(409, "That vault or agent is already in this space.", "already_member");
  db.prepare(
    "INSERT INTO space_members (id, space_id, kind, user_id, app_id, public_key, role, sealed_key, tag, label, added_by, created_at, accepted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(m.id, spaceId, m.kind, userId, appId, m.publicKey, m.role, m.sealedKey, m.tag, m.label, addedBy, at, acceptedAt);
}

/**
 * Adds a member. An admin may add anyone with any role. A member who may write
 * may add an agent of their own, to read or write, so their agents can work
 * alongside them.
 */
export function addMember(db: Db, userId: string, spaceId: string, m: NewMember): void {
  tx(db, () => {
    const me = need(db, spaceId, { kind: "vault", userId }, "write");
    const n = db.prepare("SELECT COUNT(*) AS n FROM space_members WHERE space_id = ?").get(spaceId) as Row;
    if (Number(n.n) >= MAX_SPACE_MEMBERS) throw new HttpError(400, `A space has up to ${MAX_SPACE_MEMBERS} members.`);
    const at = now();
    if (m.kind === "vault") {
      if (me.role !== "admin") throw new HttpError(403, "Only an admin of this space may add people.", "role");
      const recipient = userByBoxKey(db, m.publicKey);
      if (!recipient) throw new HttpError(404, "No vault has this code. Ask for the code again.", "unknown_vault");
      insertMember(db, spaceId, recipient, null, m, me.id, at, null);
      return;
    }
    const agent = m.appId ? agentOf(db, m.appId) : null;
    const app = m.appId ? (db.prepare("SELECT revoked_at FROM apps WHERE id = ? AND user_id = ?").get(m.appId, userId) as Row | undefined) : undefined;
    if (!agent || agent.userId !== userId || !app || app.revoked_at) throw new HttpError(404, "That agent was not found in your vault.", "no_agent");
    if (agent.publicKey !== m.publicKey) throw new HttpError(400, "That is not the agent's key.", "invalid");
    // An agent reads and writes; only people are admins of a space (as setRole says too).
    if (m.role === "admin") throw new HttpError(400, "An agent can read or write in a space, but not be its admin.", "role");
    insertMember(db, spaceId, userId, agent.appId, m, me.id, at, at);
    logRead(db, { appId: agent.appId, userId }, "space", `joined-${spaceId}`, 1);
  });
}

export function acceptSpace(db: Db, userId: string, spaceId: string): void {
  tx(db, () => {
    const was = db.prepare("SELECT accepted_at FROM space_members WHERE space_id = ? AND kind = 'vault' AND user_id = ?").get(spaceId, userId) as Row | undefined;
    if (!was) throw new HttpError(404, "That space was not found. You may have been removed from it.", "no_space");
    if (was.accepted_at) return;
    db.prepare("UPDATE space_members SET accepted_at = ? WHERE space_id = ? AND kind = 'vault' AND user_id = ?").run(now(), spaceId, userId);
    // The vault's own sealed record of joining: a proof of membership can rest on it.
    logRead(db, { appId: "vault", userId }, "space", `joined-${spaceId}`, 1);
  });
}

export function setRole(db: Db, userId: string, spaceId: string, memberId: string, role: SpaceRole, tag: string): void {
  tx(db, () => {
    need(db, spaceId, { kind: "vault", userId }, "admin");
    const m = db.prepare("SELECT kind, role FROM space_members WHERE id = ? AND space_id = ?").get(memberId, spaceId) as Row | undefined;
    if (!m) throw new HttpError(404, "That member was not found.");
    if (m.kind === "agent" && role === "admin") throw new HttpError(400, "An agent can read or write, not be an admin.", "invalid");
    if (m.role === "admin" && role !== "admin") {
      const admins = db.prepare("SELECT COUNT(*) AS n FROM space_members WHERE space_id = ? AND role = 'admin'").get(spaceId) as Row;
      if (Number(admins.n) <= 1) throw new HttpError(400, "A space keeps at least one admin.", "last_admin");
    }
    db.prepare("UPDATE space_members SET role = ?, tag = ? WHERE id = ?").run(role, tag, memberId);
  });
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && new Set(a).size === a.length && a.every((x) => b.includes(x));

/**
 * Removes members by giving the space a new key, made on an admin's device. It
 * must cover every memory and every member who stays, or nothing changes.
 */
export function rotateSpace(
  db: Db,
  userId: string,
  spaceId: string,
  r: {
    epoch: number;
    meta: string;
    memories: StoredMemory[];
    members: { id: string; sealedKey: string; tag: string; label: string }[];
    remove: string[];
    heirs?: { id: string; sealedKey: string; tag: string; label: string }[];
  },
): void {
  tx(db, () => {
    const me = need(db, spaceId, { kind: "vault", userId }, "admin");
    const s = spaceRow(db, spaceId);
    const stale = () => new HttpError(409, "The space changed while its new key was being made. Reload and try again.", "stale");
    if (r.epoch !== Number(s.epoch) + 1) throw stale();
    const memIds = (db.prepare("SELECT id FROM space_memories WHERE space_id = ?").all(spaceId) as Row[]).map((x) => String(x.id));
    if (!sameSet(r.memories.map((m) => m.id), memIds)) throw stale();
    const memberIds = (db.prepare("SELECT id FROM space_members WHERE space_id = ?").all(spaceId) as Row[]).map((x) => String(x.id));
    if (!sameSet([...r.members.map((m) => m.id), ...r.remove], memberIds)) throw stale();
    if (r.remove.includes(me.id)) throw new HttpError(400, "Hand the space to another admin before you leave it.", "invalid");
    // Heirs hold the key too: every one is sealed again with the new key, or nothing changes.
    const heirIds = (db.prepare("SELECT id FROM space_heirs WHERE space_id = ?").all(spaceId) as Row[]).map((x) => String(x.id));
    if (!sameSet((r.heirs ?? []).map((h) => h.id), heirIds)) throw stale();
    const at = now();
    db.prepare("UPDATE spaces SET meta = ?, epoch = ?, updated_at = ? WHERE id = ?").run(r.meta, r.epoch, at, spaceId);
    // When the new key began: a membership proof made with an older key after this time does not hold.
    db.prepare("INSERT INTO space_epochs (space_id, epoch, started_at) VALUES (?, ?, ?) ON CONFLICT (space_id, epoch) DO UPDATE SET started_at = excluded.started_at").run(spaceId, r.epoch, at);
    const mem = db.prepare("UPDATE space_memories SET head = ?, body = ?, size = ? WHERE id = ? AND space_id = ?");
    for (const m of r.memories) mem.run(m.head, m.body!, m.head.length + m.body!.length, m.id, spaceId);
    const upd = db.prepare("UPDATE space_members SET sealed_key = ?, tag = ?, label = ? WHERE id = ? AND space_id = ?");
    for (const m of r.members) upd.run(m.sealedKey, m.tag, m.label, m.id, spaceId);
    const heirUpd = db.prepare("UPDATE space_heirs SET sealed_key = ?, tag = ?, label = ? WHERE id = ? AND space_id = ?");
    for (const h of r.heirs ?? []) heirUpd.run(h.sealedKey, h.tag, h.label, h.id, spaceId);
    const agents = db.prepare("SELECT app_id, user_id FROM space_members WHERE id = ? AND kind = 'agent'");
    const del = db.prepare("DELETE FROM space_members WHERE id = ? AND space_id = ?");
    for (const id of r.remove) {
      const a = agents.get(id) as Row | undefined;
      if (a?.app_id) logRead(db, { appId: String(a.app_id), userId: String(a.user_id) }, "space", `removed-${spaceId}`, 1);
      del.run(id, spaceId);
    }
    if (!db.prepare("SELECT 1 FROM space_members WHERE space_id = ? AND role = 'admin'").get(spaceId)) throw new HttpError(400, "A space keeps at least one admin.", "last_admin");
    const orphan = db
      .prepare("SELECT 1 FROM space_members a WHERE a.space_id = ? AND a.kind = 'agent' AND NOT EXISTS (SELECT 1 FROM space_members v WHERE v.space_id = a.space_id AND v.kind = 'vault' AND v.user_id = a.user_id)")
      .get(spaceId);
    if (orphan) throw new HttpError(400, "Remove the agents of a vault together with that vault.", "invalid");
  });
}

export function deleteSpace(db: Db, userId: string, spaceId: string): void {
  tx(db, () => {
    need(db, spaceId, { kind: "vault", userId }, "admin");
    const space = spaceRow(db, spaceId);
    if (isMemory(space)) {
      const others = db.prepare("SELECT COUNT(*) AS n FROM space_members WHERE space_id = ? AND kind = 'vault' AND user_id != ?").get(spaceId, userId) as Row;
      if (Number(others.n) > 0) throw new HttpError(400, "A shared memory is deleted only by its last member: what others wrote stays theirs. Leave it instead.", "others_wrote");
    }
    db.prepare("DELETE FROM handoffs WHERE space_id = ?").run(spaceId);
    db.prepare("DELETE FROM spaces WHERE id = ?").run(spaceId);
  });
}

/** A member who may write adds or changes memories, encrypted on their device with the space key. */
export function putSpaceMemories(db: Db, actor: Actor, spaceId: string, memories: StoredMemory[]): number {
  return tx(db, () => {
    const me = need(db, spaceId, actor, "write");
    const n = db.prepare("SELECT COUNT(*) AS n FROM space_memories WHERE space_id = ?").get(spaceId) as Row;
    const elsewhere = db.prepare("SELECT space_id FROM space_memories WHERE id = ?");
    const upsert = db.prepare(`INSERT INTO space_memories (id, space_id, head, body, size, author, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET head = excluded.head, body = excluded.body, size = excluded.size, author = excluded.author, updated_at = excluded.updated_at`);
    let added = 0;
    const at = now();
    const memory = isMemory(spaceRow(db, spaceId));
    written(db, actor, spaceId, () => {
      for (const m of memories) {
        if (m.folderId !== spaceId || !m.body) throw new HttpError(400, "A memory points at another space.", "invalid");
        const e = elsewhere.get(m.id) as Row | undefined;
        if (e && String(e.space_id) !== spaceId) throw new HttpError(409, "A memory with this id already exists elsewhere.");
        if (!e) added++;
        let author = me.id;
        if (e && memory) {
          // In a shared memory an entry keeps the member who added it; only they or an admin change it.
          const was = db.prepare("SELECT author FROM space_memories WHERE id = ?").get(m.id) as Row;
          if (was.author != null && String(was.author) !== me.id && me.role !== "admin") throw new HttpError(403, "Someone else added this. Only they or an admin may change it.", "not_author");
          author = was.author == null ? me.id : String(was.author);
        }
        upsert.run(m.id, spaceId, m.head, m.body, m.head.length + m.body.length, author, at, at);
      }
    });
    if (Number(n.n) + added > SPACE_MEMORY_LIMIT) throw new HttpError(400, `A space holds up to ${SPACE_MEMORY_LIMIT} memories.`);
    db.prepare("UPDATE spaces SET updated_at = ? WHERE id = ?").run(at, spaceId);
    logAgent(db, actor, spaceId, "wrote", memories.length);
    return memories.length;
  });
}

export function deleteSpaceMemories(db: Db, actor: Actor, spaceId: string, ids: string[]): number {
  return tx(db, () => {
    const me = need(db, spaceId, actor, "write");
    const memory = isMemory(spaceRow(db, spaceId));
    const del = db.prepare("DELETE FROM space_memories WHERE id = ? AND space_id = ?");
    const authorOf = db.prepare("SELECT author FROM space_memories WHERE id = ? AND space_id = ?");
    let n = 0;
    written(db, actor, spaceId, () => {
      for (const id of ids) {
        if (memory && me.role !== "admin") {
          const a = authorOf.get(id, spaceId) as Row | undefined;
          if (a && a.author != null && String(a.author) !== me.id) throw new HttpError(403, "Someone else added this. Only they or an admin may delete it.", "not_author");
        }
        n += Number(del.run(id, spaceId).changes);
      }
    });
    logAgent(db, actor, spaceId, "forgot", n);
    return n;
  });
}

function spaceView(db: Db, spaceId: string, me: MemberRow) {
  const s = spaceRow(db, spaceId);
  const members = (db.prepare("SELECT * FROM space_members WHERE space_id = ? ORDER BY created_at, id").all(spaceId) as Row[]).map(toMember);
  const readable = me.acceptedAt != null;
  const memories = readable
    ? (db.prepare("SELECT id, head, body, author, updated_at FROM space_memories WHERE space_id = ? ORDER BY updated_at DESC, id").all(spaceId) as Row[]).map((m) => ({
        id: String(m.id),
        folderId: spaceId,
        head: String(m.head),
        body: String(m.body),
        author: str(m.author),
        updatedAt: String(m.updated_at),
      }))
    : [];
  const heirs = (db.prepare("SELECT * FROM space_heirs WHERE space_id = ? ORDER BY created_at, id").all(spaceId) as Row[]).map((h) => ({
    id: String(h.id),
    publicKey: String(h.public_key),
    role: h.role as SpaceRole,
    tag: String(h.tag),
    label: String(h.label),
    forMember: str(h.for_member),
    createdAt: String(h.created_at),
  }));
  return {
    id: spaceId,
    kind: (isMemory(s) ? String(s.kind) : "team") as SpaceKind,
    meta: String(s.meta),
    epoch: Number(s.epoch),
    heirs,
    me: { id: me.id, role: me.role, sealedKey: me.sealedKey, acceptedAt: me.acceptedAt },
    members: members.map((m) => ({
      id: m.id,
      kind: m.kind,
      appId: m.userId === me.userId ? m.appId : null,
      publicKey: m.publicKey,
      role: m.role,
      tag: m.tag,
      label: m.label,
      acceptedAt: m.acceptedAt,
      // For an agent, the member id of the vault it belongs to.
      owner: m.kind === "agent" ? (members.find((v) => v.kind === "vault" && v.userId === m.userId)?.id ?? null) : null,
    })),
    memories,
  };
}

/** Every space this vault is a member of, with its members and, once accepted, its memories. */
export function vaultSpaces(db: Db, userId: string) {
  const mine = (db.prepare("SELECT * FROM space_members WHERE kind = 'vault' AND user_id = ? ORDER BY created_at").all(userId) as Row[]).map(toMember);
  return mine.map((m) => spaceView(db, m.spaceId, m));
}

/** The spaces an agent is in, read through the connector. Each read is in its owner's log. */
export function agentSpaces(db: Db, auth: AppAuth) {
  const mine = (db.prepare("SELECT * FROM space_members WHERE kind = 'agent' AND app_id = ? ORDER BY created_at").all(auth.appId) as Row[]).map(toMember);
  const out = mine.map((m) => spaceView(db, m.spaceId, m));
  for (const s of out) logRead(db, auth, "space", `read-${s.id}`, s.memories.length);
  return out;
}

export function agentSpaceIds(db: Db, appId: string): string[] {
  return (db.prepare("SELECT space_id FROM space_members WHERE kind = 'agent' AND app_id = ?").all(appId) as Row[]).map((r) => String(r.space_id));
}

// ---------------------------------------------------------------- leaving, and heirs of a shared memory

/** A vault leaves a space on its own. What it wrote stays; its agents leave with it. The last admin hands the space on first. */
export function leaveSpace(db: Db, userId: string, spaceId: string): void {
  tx(db, () => {
    spaceRow(db, spaceId);
    const me = memberFor(db, spaceId, { kind: "vault", userId });
    if (!me) throw new HttpError(404, "You are not a member of this space.", "not_member");
    const others = db.prepare("SELECT COUNT(*) AS n FROM space_members WHERE space_id = ? AND kind = 'vault' AND user_id != ?").get(spaceId, userId) as Row;
    if (Number(others.n) === 0) throw new HttpError(400, "You are its last member. Delete the space instead.", "last_member");
    if (me.role === "admin") {
      const admins = db.prepare("SELECT COUNT(*) AS n FROM space_members WHERE space_id = ? AND role = 'admin' AND kind = 'vault' AND user_id != ?").get(spaceId, userId) as Row;
      if (Number(admins.n) === 0) throw new HttpError(400, "Make another member an admin before you leave.", "last_admin");
    }
    db.prepare("DELETE FROM space_members WHERE space_id = ? AND user_id = ?").run(spaceId, userId);
    logRead(db, { appId: "vault", userId }, "space", `left-${spaceId}`, 1);
  });
}

export interface HeirInput {
  id: string;
  publicKey: string;
  role: SpaceRole;
  sealedKey: string;
  tag: string;
  label: string;
  forMember: string | null;
}

/** An admin names an heir: a vault that becomes a member when a member's legacy plan releases. */
export function addHeir(db: Db, userId: string, spaceId: string, h: HeirInput): void {
  tx(db, () => {
    const me = need(db, spaceId, { kind: "vault", userId }, "admin");
    if (!isMemory(spaceRow(db, spaceId))) throw new HttpError(400, "Heirs are named for a shared memory, not a team space.", "invalid");
    if (h.forMember && !db.prepare("SELECT 1 FROM space_members WHERE id = ? AND space_id = ? AND kind = 'vault'").get(h.forMember, spaceId)) throw new HttpError(404, "That member was not found.");
    if (db.prepare("SELECT 1 FROM space_members WHERE space_id = ? AND public_key = ?").get(spaceId, h.publicKey)) throw new HttpError(409, "That vault is already a member.", "already_member");
    if (db.prepare("SELECT 1 FROM space_heirs WHERE id = ? OR (space_id = ? AND public_key = ?)").get(h.id, spaceId, h.publicKey)) throw new HttpError(409, "That vault is already named as an heir.", "already_heir");
    const n = db.prepare("SELECT COUNT(*) AS n FROM space_heirs WHERE space_id = ?").get(spaceId) as Row;
    if (Number(n.n) >= 20) throw new HttpError(400, "A shared memory names up to 20 heirs.");
    db.prepare("INSERT INTO space_heirs (id, space_id, public_key, role, sealed_key, tag, label, for_member, added_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      h.id,
      spaceId,
      h.publicKey,
      h.role,
      h.sealedKey,
      h.tag,
      h.label,
      h.forMember,
      me.id,
      now(),
    );
  });
}

export function removeHeir(db: Db, userId: string, spaceId: string, heirId: string): void {
  tx(db, () => {
    need(db, spaceId, { kind: "vault", userId }, "admin");
    const r = db.prepare("DELETE FROM space_heirs WHERE id = ? AND space_id = ?").run(heirId, spaceId);
    if (r.changes === 0) throw new HttpError(404, "That heir was not found.");
  });
}

/**
 * A member's legacy plan released: in every shared memory they are in, the
 * heirs named for them (or for the whole space) become members. An heir whose
 * vault is not on this node stays named, and is made a member when it is.
 * Runs inside the caller's transaction.
 */
export function releaseHeirs(db: Db, ownerUserId: string): number {
  let made = 0;
  const mine = db.prepare("SELECT m.id, m.space_id FROM space_members m JOIN spaces s ON s.id = m.space_id WHERE m.kind = 'vault' AND m.user_id = ? AND s.kind IN ('family', 'history')").all(ownerUserId) as Row[];
  for (const m of mine) {
    const heirs = db.prepare("SELECT * FROM space_heirs WHERE space_id = ? AND (for_member IS NULL OR for_member = ?)").all(String(m.space_id), String(m.id)) as Row[];
    for (const h of heirs) {
      const heirUser = userByBoxKey(db, String(h.public_key));
      if (!heirUser) continue;
      const at = now();
      if (db.prepare("SELECT 1 FROM space_members WHERE space_id = ? AND public_key = ?").get(String(m.space_id), String(h.public_key))) {
        db.prepare("DELETE FROM space_heirs WHERE id = ?").run(String(h.id));
        continue;
      }
      insertMember(
        db,
        String(m.space_id),
        heirUser,
        null,
        { id: String(h.id), kind: "vault", publicKey: String(h.public_key), role: h.role as SpaceRole, sealedKey: String(h.sealed_key), tag: String(h.tag), label: String(h.label) },
        str(h.added_by),
        at,
        null,
      );
      db.prepare("DELETE FROM space_heirs WHERE id = ?").run(String(h.id));
      logRead(db, { appId: "vault", userId: heirUser }, "space", `heir-${String(m.space_id)}`, 1);
      made++;
    }
  }
  return made;
}

/** Heirs of members whose plans released before the heir's vault was on this node. Runs on the server's timer. */
export function heirsTick(db: Db): number {
  const released = db.prepare("SELECT DISTINCT p.user_id FROM legacy_plans p WHERE p.released_at IS NOT NULL AND EXISTS (SELECT 1 FROM space_members m JOIN space_heirs h ON h.space_id = m.space_id WHERE m.user_id = p.user_id)").all() as Row[];
  let n = 0;
  for (const r of released) n += tx(db, () => releaseHeirs(db, String(r.user_id)));
  return n;
}

// ---------------------------------------------------------------- tags for membership proofs

export interface SpaceProofTag {
  space: string;
  epoch: number;
  tag: string;
  current: boolean;
  /** When the next epoch's key replaced this one, if it was replaced since the site keeps these times. */
  endedAt: string | null;
}

/** Sets the tag of the space's current epoch. A member sets it when it is missing; an admin may set it again. */
export function setSpaceProofTag(db: Db, userId: string, spaceId: string, epoch: number, tag: string): void {
  tx(db, () => {
    const me = need(db, spaceId, { kind: "vault", userId }, "read");
    const s = spaceRow(db, spaceId);
    if (epoch !== Number(s.epoch)) throw new HttpError(409, "The space has a newer key. Reload and try again.", "stale");
    const row = db.prepare("SELECT tag FROM space_epochs WHERE space_id = ? AND epoch = ?").get(spaceId, epoch) as Row | undefined;
    if (row?.tag && String(row.tag) !== tag && me.role !== "admin") throw new HttpError(409, "This space's tag is already set. Ask an admin of the space to set it again.", "tag_set");
    db.prepare(
      "INSERT INTO space_epochs (space_id, epoch, tag, tag_by, tag_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (space_id, epoch) DO UPDATE SET tag = excluded.tag, tag_by = excluded.tag_by, tag_at = excluded.tag_at",
    ).run(spaceId, epoch, tag, me.id, now());
  });
}

/** The public record of a space's tag for one epoch, for anyone checking a membership proof. Null when there is none. */
export function spaceProofTag(db: Db, spaceId: string, epoch: number): SpaceProofTag | null {
  const s = db.prepare("SELECT epoch FROM spaces WHERE id = ?").get(spaceId) as Row | undefined;
  if (!s) return null;
  const row = db.prepare("SELECT tag FROM space_epochs WHERE space_id = ? AND epoch = ?").get(spaceId, epoch) as Row | undefined;
  if (!row?.tag) return null;
  const nextStart = db.prepare("SELECT started_at FROM space_epochs WHERE space_id = ? AND epoch = ?").get(spaceId, epoch + 1) as Row | undefined;
  return { space: spaceId, epoch, tag: String(row.tag), current: Number(s.epoch) === epoch, endedAt: nextStart?.started_at ? String(nextStart.started_at) : null };
}
