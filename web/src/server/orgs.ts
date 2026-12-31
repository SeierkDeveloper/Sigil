// Organisations on the server: members with roles, folders with a rule each,
// memories as ciphertext, and a read log of the organisation's own.
//
// The node holds sealed keys, envelopes, roles and rules. It enforces the
// roles and the rules, and it writes one entry to the organisation's read log
// every time it serves a folder's titles or a memory to a member or an agent.
// It never holds a key, so what it serves it cannot read.
//
// Who holds a folder's key is kept exact: a sealed key row exists for a member
// if and only if that member's role may read the folder. Every change of
// people, roles or rules is checked against the same plan the admin's device
// followed (orgChangePlan in @sigil/core), and a folder somebody lost must
// arrive with a new key and every memory encrypted again, or nothing changes.

import {
  isOrgAccess,
  MAX_ORG_FLEETS,
  MAX_ORG_FOLDER_MEMORIES,
  MAX_ORG_FOLDERS,
  MAX_ORG_MEMBERS,
  ORG_PERSON_ROLES,
  ORG_READ_STEPS,
  ORGS_PER_VAULT,
  orgAccessIn,
  orgChangePlan,
  orgKeyHolders,
  orgLogLeaf,
  orgManages,
  randomBytes,
  randomId,
  toHex,
  NO_ORG_BUDGET,
  type OrgAccess,
  type OrgFolderAccess,
  type OrgLogStep,
  type OrgMember,
  type OrgRole,
  type OrgShape,
  type StoredMemory,
} from "@sigil/core";
import { tx, type Db } from "./db";
import { HttpError, hourOf, logRead, type AppAuth } from "./store";
import { getBoxKey, userByBoxKey } from "./inbox";
import { agentOf } from "./agents";
import { getSeal, proofForLeaf } from "./seal";
import { asWriter, assertWakeWrites } from "./livewriter";
import { agentBudget, agentScope, controlsOf, fleetScope, fleetsOf, fleetWith, refusing, spend, stoppedBy, usedToday, type FleetRow, type Refused } from "./orgbudget";

type Row = Record<string, unknown>;
const now = () => new Date().toISOString();
const str = (v: unknown) => (v == null ? null : String(v));

export type OrgActor = { kind: "vault"; userId: string } | { kind: "agent"; auth: AppAuth };

export interface MemberRow extends OrgMember {
  orgId: string;
  userId: string | null;
  appId: string | null;
  sealedKey: string;
  tag: string;
  label: string;
  createdAt: string;
  acceptedAt: string | null;
  removedAt: string | null;
}

function toMember(r: Row): MemberRow {
  return {
    id: String(r.id),
    orgId: String(r.org_id),
    kind: r.kind === "agent" ? "agent" : "vault",
    userId: str(r.user_id),
    appId: str(r.app_id),
    publicKey: String(r.public_key),
    role: r.role as OrgRole,
    owner: str(r.owner),
    sealedKey: String(r.sealed_key),
    tag: String(r.tag),
    label: String(r.label),
    createdAt: String(r.created_at),
    acceptedAt: str(r.accepted_at),
    removedAt: str(r.removed_at),
  };
}

interface FolderRow {
  id: string;
  meta: string;
  epoch: number;
  access: OrgFolderAccess;
  accessTag: string;
  rekeyDue: string | null;
  createdAt: string;
}

function toFolder(r: Row): FolderRow {
  return {
    id: String(r.id),
    meta: String(r.meta),
    epoch: Number(r.epoch),
    access: JSON.parse(String(r.access)) as OrgFolderAccess,
    accessTag: String(r.access_tag),
    rekeyDue: str(r.rekey_due),
    createdAt: String(r.created_at),
  };
}

export function orgRow(db: Db, orgId: string): Row {
  const r = db.prepare("SELECT * FROM orgs WHERE id = ?").get(orgId) as Row | undefined;
  if (!r) throw new HttpError(404, "That organisation was not found.", "no_org");
  return r;
}

export const activeMembers = (db: Db, orgId: string) => (db.prepare("SELECT * FROM org_members WHERE org_id = ? AND removed_at IS NULL ORDER BY created_at, id").all(orgId) as Row[]).map(toMember);
const formerMembers = (db: Db, orgId: string) => (db.prepare("SELECT * FROM org_members WHERE org_id = ? AND removed_at IS NOT NULL ORDER BY removed_at, created_at, id").all(orgId) as Row[]).map(toMember);
export const folders = (db: Db, orgId: string) => (db.prepare("SELECT * FROM org_folders WHERE org_id = ? ORDER BY created_at, id").all(orgId) as Row[]).map(toFolder);

/** Members, folder rules and fleets as they decide who may open what. A folder or agent that is gone counts for nothing in a fleet that still names it. */
export function shapeOf(members: MemberRow[], list: FolderRow[], fleets: Pick<FleetRow, "id" | "agents" | "folders">[]): OrgShape {
  return {
    members: members.map((m) => ({ id: m.id, kind: m.kind, publicKey: m.publicKey, role: m.role, owner: m.owner })),
    folders: list.map((f) => ({ id: f.id, access: f.access })),
    fleets: fleets.map((f) => ({ id: f.id, agents: f.agents, folders: f.folders })),
  };
}

function memberFor(db: Db, orgId: string, actor: OrgActor): MemberRow | null {
  const r =
    actor.kind === "vault"
      ? (db.prepare("SELECT * FROM org_members WHERE org_id = ? AND kind = 'vault' AND user_id = ? AND removed_at IS NULL").get(orgId, actor.userId) as Row | undefined)
      : (db.prepare("SELECT * FROM org_members WHERE org_id = ? AND kind = 'agent' AND app_id = ? AND removed_at IS NULL").get(orgId, actor.auth.appId) as Row | undefined);
  return r ? toMember(r) : null;
}

/** The actor as an accepted member of the organisation, or a 403. */
export function need(db: Db, orgId: string, actor: OrgActor): MemberRow {
  orgRow(db, orgId);
  const m = memberFor(db, orgId, actor);
  if (!m) throw new HttpError(403, "You are not a member of this organisation.", "not_member");
  if (!m.acceptedAt) throw new HttpError(403, "Accept the invitation first.", "not_accepted");
  return m;
}

export function needManager(db: Db, orgId: string, userId: string): MemberRow {
  const m = need(db, orgId, { kind: "vault", userId });
  if (!orgManages(m.role)) throw new HttpError(403, "Only the owner or an admin of this organisation may do that.", "role");
  return m;
}

export const stale = () => new HttpError(409, "The organisation changed while this was being sealed. Reload and try again.", "stale");
export const sameSet = (a: string[], b: string[]) => a.length === b.length && new Set(a).size === a.length && a.every((x) => b.includes(x));

// ---------------------------------------------------------------- the read log

/**
 * One entry in the organisation's read log. Its leaf goes into the hour's seal
 * with every vault's own read log (seal.ts), so it is anchored the same way.
 * What an agent does is written to its owner's own read log as well.
 */
export function log(
  db: Db,
  orgId: string,
  me: Pick<MemberRow, "id" | "kind">,
  step: OrgLogStep,
  more: { folderId?: string | null; subject?: string | null; count?: number; fleetId?: string | null } = {},
  actor?: OrgActor,
): OrgLogEntry {
  const at = new Date();
  // What an agent does is a line about its fleet too, as the fleet stood at that moment.
  const fleetId = more.fleetId ?? (me.kind === "agent" ? (fleetWith(db, orgId, me.id)?.id ?? null) : null);
  const entry = {
    id: randomId(),
    orgId,
    memberId: me.id,
    actor: me.kind,
    step,
    folderId: more.folderId ?? null,
    subject: more.subject ?? null,
    count: more.count ?? 1,
    at: at.toISOString(),
    salt: toHex(randomBytes(32)),
    fleetId,
  };
  const leaf = orgLogLeaf(entry);
  const hour = hourOf(at.getTime());
  db.prepare("INSERT INTO org_log (id, org_id, member_id, actor, step, folder_id, subject, count, at, salt, leaf, hour, fleet_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    entry.id,
    orgId,
    entry.memberId,
    entry.actor,
    step,
    entry.folderId,
    entry.subject,
    entry.count,
    entry.at,
    entry.salt,
    leaf,
    hour,
    fleetId,
  );
  if (actor?.kind === "agent") logRead(db, actor.auth, "space", `org-${step}-${orgId}`, entry.count, at);
  return { ...entry, leaf, hour, sealed: false };
}

/** The line for something a budget or a pause refused: whose it was, what for, and how much was asked. */
export function logRefused(db: Db, orgId: string, actor: OrgActor, folderId: string | null): (r: Refused) => void {
  return (r) => {
    const me = memberFor(db, orgId, actor);
    if (me) log(db, orgId, me, "refused", { folderId, subject: `${r.by}:${r.why}`, count: r.asked }, actor);
  };
}

// ---------------------------------------------------------------- making one, inviting, accepting, leaving

export interface NewOrgMember {
  id: string;
  kind: "vault" | "agent";
  publicKey: string;
  role: OrgRole;
  sealedKey: string;
  tag: string;
  label: string;
  appId?: string | null;
  /** The key of every folder the new member may read, sealed to them. */
  folderKeys: { folderId: string; sealedKey: string }[];
}

function insertMember(db: Db, orgId: string, userId: string, m: Omit<NewOrgMember, "folderKeys">, owner: string | null, addedBy: string | null, at: string, acceptedAt: string | null): void {
  if (db.prepare("SELECT 1 FROM org_members WHERE id = ?").get(m.id)) throw new HttpError(409, "A member with this id already exists.");
  if (db.prepare("SELECT 1 FROM org_members WHERE org_id = ? AND public_key = ? AND removed_at IS NULL").get(orgId, m.publicKey)) throw new HttpError(409, "That vault or agent is already in this organisation.", "already_member");
  db.prepare(
    "INSERT INTO org_members (id, org_id, kind, user_id, app_id, public_key, role, owner, sealed_key, tag, label, added_by, created_at, accepted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(m.id, orgId, m.kind, userId, m.kind === "agent" ? (m.appId ?? null) : null, m.publicKey, m.role, owner, m.sealedKey, m.tag, m.label, addedBy, at, acceptedAt);
}

export function createOrg(db: Db, userId: string, o: { id: string; meta: string; member: Omit<NewOrgMember, "folderKeys" | "appId"> }): void {
  tx(db, () => {
    if (db.prepare("SELECT 1 FROM orgs WHERE id = ?").get(o.id)) throw new HttpError(409, "An organisation with this id already exists.");
    const n = db.prepare("SELECT COUNT(*) AS n FROM org_members WHERE user_id = ? AND kind = 'vault' AND removed_at IS NULL").get(userId) as Row;
    if (Number(n.n) >= ORGS_PER_VAULT) throw new HttpError(400, `A vault can be in up to ${ORGS_PER_VAULT} organisations.`);
    if (o.member.kind !== "vault" || o.member.role !== "owner") throw new HttpError(400, "An organisation is made by a vault, as its owner.", "invalid");
    if (getBoxKey(db, userId)?.publicKey !== o.member.publicKey) throw new HttpError(400, "An organisation is sealed first to your own vault key.", "invalid");
    const at = now();
    db.prepare("INSERT INTO orgs (id, owner_id, meta, epoch, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)").run(o.id, userId, o.meta, at, at);
    insertMember(db, o.id, userId, o.member, null, null, at, at);
    log(db, o.id, { id: o.member.id, kind: "vault" }, "created");
  });
}

/**
 * Adds a member. An owner or admin invites a person by their vault's public
 * key, with a role (only the owner names an admin). Any member adds an agent
 * of their own vault, which then does what each folder allows agents and
 * never more than that member may. Either way the new member arrives with the
 * key of exactly the folders it may read, sealed on the inviting device.
 */
export function inviteOrgMember(db: Db, userId: string, orgId: string, m: NewOrgMember): void {
  tx(db, () => {
    const me = need(db, orgId, { kind: "vault", userId });
    const members = activeMembers(db, orgId);
    if (members.length >= MAX_ORG_MEMBERS) throw new HttpError(400, `An organisation has up to ${MAX_ORG_MEMBERS} members, people and agents together.`);
    const at = now();
    let owner: string | null = null;
    if (m.kind === "vault") {
      if (!orgManages(me.role)) throw new HttpError(403, "Only the owner or an admin of this organisation may invite people.", "role");
      if (!ORG_PERSON_ROLES.includes(m.role)) throw new HttpError(400, "A person is invited as an admin, a member or read-only.", "invalid");
      if (m.role === "admin" && me.role !== "owner") throw new HttpError(403, "Only the owner names an admin.", "role");
      const recipient = userByBoxKey(db, m.publicKey);
      if (!recipient) throw new HttpError(404, "No vault has this code. Ask for the code again.", "unknown_vault");
      insertMember(db, orgId, recipient, m, null, me.id, at, null);
    } else {
      if (m.role !== "agent") throw new HttpError(400, "An agent joins an organisation as an agent.", "invalid");
      const agent = m.appId ? agentOf(db, m.appId) : null;
      const app = m.appId ? (db.prepare("SELECT revoked_at FROM apps WHERE id = ? AND user_id = ?").get(m.appId, userId) as Row | undefined) : undefined;
      if (!agent || agent.userId !== userId || !app || app.revoked_at) throw new HttpError(404, "That agent was not found in your vault.", "no_agent");
      if (agent.publicKey !== m.publicKey) throw new HttpError(400, "That is not the agent's key.", "invalid");
      owner = me.id;
      insertMember(db, orgId, userId, m, owner, me.id, at, at);
    }
    // The keys that came with the invitation are exactly the folders the new member may read: no more, no fewer.
    const list = folders(db, orgId);
    const shape = shapeOf([...members, { ...me, id: m.id, kind: m.kind, publicKey: m.publicKey, role: m.role, owner }], list, fleetsOf(db, orgId));
    const may = list.filter((f) => orgKeyHolders(shape, f.id).includes(m.id)).map((f) => f.id);
    if (!sameSet(m.folderKeys.map((k) => k.folderId), may)) throw stale();
    const ins = db.prepare("INSERT INTO org_folder_keys (folder_id, member_id, sealed_key) VALUES (?, ?, ?)");
    for (const k of m.folderKeys) ins.run(k.folderId, m.id, k.sealedKey);
    log(db, orgId, me, "invited", { subject: m.id });
    if (m.kind === "agent" && m.appId) logRead(db, { appId: m.appId, userId }, "space", `org-joined-${orgId}`, 1);
  });
}

export function acceptOrg(db: Db, userId: string, orgId: string): void {
  tx(db, () => {
    orgRow(db, orgId);
    const me = memberFor(db, orgId, { kind: "vault", userId });
    if (!me) throw new HttpError(404, "That organisation was not found. You may have been removed from it.", "no_org");
    if (me.acceptedAt) return;
    db.prepare("UPDATE org_members SET accepted_at = ? WHERE id = ?").run(now(), me.id);
    log(db, orgId, me, "joined");
  });
}

/** Takes members out without a new key: they stay named in the read log, and every folder they could read is marked as needing one. */
function dropMembers(db: Db, ids: string[], at: string): void {
  for (const id of ids) {
    db.prepare("UPDATE org_folders SET rekey_due = ?, updated_at = ? WHERE id IN (SELECT folder_id FROM org_folder_keys WHERE member_id = ?)").run(at, at, id);
    db.prepare("DELETE FROM org_folder_keys WHERE member_id = ?").run(id);
    db.prepare("UPDATE org_members SET removed_at = ?, sealed_key = '' WHERE id = ?").run(at, id);
  }
}

/**
 * A member leaves on their own (or declines an invitation), or takes one of
 * their own agents out. The node stops serving them at once. The keys they
 * hold cannot be taken back, so every folder they could read is marked: an
 * owner or admin gives those folders a new key from their device.
 */
export function leaveOrg(db: Db, userId: string, orgId: string, agentMemberId: string | null = null): void {
  tx(db, () => {
    orgRow(db, orgId);
    const me = memberFor(db, orgId, { kind: "vault", userId });
    if (!me) throw new HttpError(404, "You are not a member of this organisation.", "not_member");
    const members = activeMembers(db, orgId);
    const at = now();
    if (agentMemberId) {
      const agent = members.find((m) => m.id === agentMemberId && m.kind === "agent" && m.owner === me.id);
      if (!agent) throw new HttpError(404, "That agent of yours was not found in this organisation.", "no_agent");
      // Taken out and added again it would be outside the fleet, with the folders and budget of an agent that never was in one.
      if (!orgManages(me.role) && fleetWith(db, orgId, agent.id)) {
        throw new HttpError(403, "This agent is in a fleet. The owner or an admin takes it out of the fleet first. You can pause it, or revoke its key under Agents, at any time.", "in_fleet");
      }
      dropMembers(db, [agent.id], at);
      log(db, orgId, me, "left", { subject: agent.id });
      return;
    }
    if (me.role === "owner") throw new HttpError(400, "The owner cannot leave. Delete the organisation instead.", "owner");
    dropMembers(db, [me.id, ...members.filter((m) => m.kind === "agent" && m.owner === me.id).map((m) => m.id)], at);
    log(db, orgId, me, "left", { subject: me.id });
  });
}

export function deleteOrg(db: Db, userId: string, orgId: string): void {
  tx(db, () => {
    const me = need(db, orgId, { kind: "vault", userId });
    if (me.role !== "owner") throw new HttpError(403, "Only the owner deletes an organisation.", "role");
    db.prepare("DELETE FROM orgs WHERE id = ?").run(orgId);
  });
}

// ---------------------------------------------------------------- folders

export interface NewOrgFolder {
  id: string;
  meta: string;
  access: OrgFolderAccess;
  accessTag: string;
  keys: { memberId: string; sealedKey: string }[];
}

export function createOrgFolder(db: Db, userId: string, orgId: string, f: NewOrgFolder): void {
  tx(db, () => {
    const me = needManager(db, orgId, userId);
    if (!isOrgAccess(f.access)) throw new HttpError(400, "That is not a folder rule.", "invalid");
    if (db.prepare("SELECT 1 FROM org_folders WHERE id = ?").get(f.id)) throw new HttpError(409, "A folder with this id already exists.");
    const list = folders(db, orgId);
    if (list.length >= MAX_ORG_FOLDERS) throw new HttpError(400, `An organisation has up to ${MAX_ORG_FOLDERS} folders.`);
    const at = now();
    const shape = shapeOf(activeMembers(db, orgId), [...list, { id: f.id, meta: f.meta, epoch: 1, access: f.access, accessTag: f.accessTag, rekeyDue: null, createdAt: at }], fleetsOf(db, orgId));
    if (!sameSet(f.keys.map((k) => k.memberId), orgKeyHolders(shape, f.id))) throw stale();
    db.prepare("INSERT INTO org_folders (id, org_id, meta, epoch, access, access_tag, created_by, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)").run(f.id, orgId, f.meta, JSON.stringify(f.access), f.accessTag, me.id, at, at);
    const ins = db.prepare("INSERT INTO org_folder_keys (folder_id, member_id, sealed_key) VALUES (?, ?, ?)");
    for (const k of f.keys) ins.run(f.id, k.memberId, k.sealedKey);
    log(db, orgId, me, "folder", { folderId: f.id });
  });
}

export function deleteOrgFolder(db: Db, userId: string, orgId: string, folderId: string): void {
  tx(db, () => {
    const me = needManager(db, orgId, userId);
    const n = db.prepare("SELECT COUNT(*) AS n FROM org_memories WHERE folder_id = ? AND org_id = ?").get(folderId, orgId) as Row;
    const r = db.prepare("DELETE FROM org_folders WHERE id = ? AND org_id = ?").run(folderId, orgId);
    if (r.changes === 0) throw new HttpError(404, "That folder was not found.", "no_folder");
    log(db, orgId, me, "folder-deleted", { folderId, count: Number(n.n) });
  });
}

// ---------------------------------------------------------------- changing people, roles and rules

export interface OrgChange {
  /** Members to remove. The agents of a removed vault go with it. */
  remove: string[];
  roles: { id: string; role: OrgRole; tag: string }[];
  access: { folderId: string; access: OrgFolderAccess; accessTag: string }[];
  /** Folders given a new key: every memory encrypted again, the key sealed to everyone who keeps the folder. */
  folders: { id: string; epoch: number; meta: string; memories: StoredMemory[]; keys: { memberId: string; sealedKey: string }[] }[];
  /** In folders that keep their key: that key sealed to the members who newly may read them. */
  keys: { folderId: string; memberId: string; sealedKey: string }[];
  /** The organisation key made again. Required when anyone is removed. */
  org: {
    epoch: number;
    meta: string;
    members: { id: string; sealedKey: string; tag: string; label: string }[];
    former: { id: string; label: string }[];
    access: { folderId: string; accessTag: string }[];
  } | null;
  /**
   * Every fleet as it is to be, under one new tag. Left out when the fleets stay
   * as they are; required with a new organisation key while there are any.
   */
  fleets?: {
    /** The tag of the fleets this was made from. If it is no longer theirs, someone else changed them. */
    was: string | null;
    tag: string;
    /** meta may be left out for a fleet whose name stays under the same organisation key. */
    list: { id: string; meta?: string; agents: string[]; folders: string[] }[];
  } | null;
}

/**
 * One change of members, roles and folder rules, with the keys that go with
 * it. The node works out who held each folder before and who holds it after.
 * Any folder somebody lost must come with a new key, every memory in it
 * encrypted again; a removal must come with a new organisation key. If one
 * part is missing or does not cover everything, nothing changes.
 */
export function changeOrg(db: Db, userId: string, orgId: string, c: OrgChange): void {
  tx(db, () => {
    const me = needManager(db, orgId, userId);
    const org = orgRow(db, orgId);
    const members = activeMembers(db, orgId);
    const list = folders(db, orgId);
    const byId = new Map(members.map((m) => [m.id, m] as const));

    if (new Set(c.remove).size !== c.remove.length || new Set(c.roles.map((r) => r.id)).size !== c.roles.length) throw new HttpError(400, "A member is named twice.", "invalid");
    for (const id of c.remove) {
      const m = byId.get(id);
      if (!m) throw new HttpError(404, "That member was not found.", "no_member");
      if (m.role === "owner") throw new HttpError(400, "The owner cannot be removed.", "owner");
      if (m.id === me.id) throw new HttpError(400, "Leave the organisation instead of removing yourself.", "invalid");
      if (m.role === "admin" && me.role !== "owner") throw new HttpError(403, "Only the owner removes an admin.", "role");
    }
    for (const m of members) {
      if (m.kind === "agent" && m.owner && c.remove.includes(m.owner) && !c.remove.includes(m.id)) throw new HttpError(400, "Remove the agents of a vault together with that vault.", "invalid");
    }
    for (const r of c.roles) {
      const m = byId.get(r.id);
      if (!m || c.remove.includes(r.id)) throw new HttpError(404, "That member was not found.", "no_member");
      if (m.kind !== "vault") throw new HttpError(400, "An agent stays an agent. What it may do is set per folder.", "invalid");
      if (m.role === "owner" || m.id === me.id) throw new HttpError(400, "The owner's role, and your own, cannot be changed here.", "invalid");
      if (!ORG_PERSON_ROLES.includes(r.role)) throw new HttpError(400, "A person is an admin, a member or read-only.", "invalid");
      if ((m.role === "admin" || r.role === "admin") && me.role !== "owner") throw new HttpError(403, "Only the owner names or unnames an admin.", "role");
    }
    for (const a of c.access) {
      if (!list.some((f) => f.id === a.folderId)) throw new HttpError(404, "That folder was not found.", "no_folder");
      if (!isOrgAccess(a.access)) throw new HttpError(400, "That is not a folder rule.", "invalid");
    }

    const fleetsNow = fleetsOf(db, orgId);
    const fleetIds = new Set(fleetsNow.map((f) => f.id));
    if (c.fleets) {
      const next = c.fleets.list;
      if (c.fleets.was !== str(org.fleets_tag)) throw stale();
      if (next.length > MAX_ORG_FLEETS) throw new HttpError(400, `An organisation has up to ${MAX_ORG_FLEETS} fleets.`, "invalid");
      const placed = next.flatMap((f) => f.agents);
      if (new Set(next.map((f) => f.id)).size !== next.length || next.some((f) => new Set(f.folders).size !== f.folders.length)) throw new HttpError(400, "A fleet or a folder is named twice.", "invalid");
      if (new Set(placed).size !== placed.length) throw new HttpError(400, "An agent is in one fleet at most.", "invalid");
      if (placed.some((id) => byId.get(id)?.kind !== "agent" || c.remove.includes(id))) throw new HttpError(400, "A fleet is made of agents of this organisation.", "invalid");
      if (next.some((f) => f.folders.some((id) => !list.some((x) => x.id === id)))) throw new HttpError(404, "That folder was not found.", "no_folder");
      for (const f of next) {
        if (!f.meta && (c.org || !fleetIds.has(f.id))) throw stale();
        if (!fleetIds.has(f.id) && db.prepare("SELECT 1 FROM org_fleets WHERE id = ?").get(f.id)) throw new HttpError(409, "A fleet with this id already exists.");
      }
    } else if (c.org && (fleetsNow.length || org.fleets_tag != null)) throw stale();

    const before = shapeOf(members, list, fleetsNow);
    const stay = members.filter((m) => !c.remove.includes(m.id)).map((m) => ({ ...m, role: c.roles.find((r) => r.id === m.id)?.role ?? m.role }));
    const nextFolders = list.map((f) => ({ ...f, access: c.access.find((a) => a.folderId === f.id)?.access ?? f.access }));
    const after = shapeOf(stay, nextFolders, c.fleets?.list ?? fleetsNow);
    const plan = orgChangePlan(before, after);

    // Folders somebody lost come with a new key. An owner or admin may give any other folder a new key too.
    const rotated = c.folders.map((f) => f.id);
    if (new Set(rotated).size !== rotated.length || rotated.some((id) => !list.some((f) => f.id === id))) throw stale();
    const missing = plan.rotate.filter((id) => !rotated.includes(id));
    if (missing.length) throw new HttpError(409, "Someone would keep the key of a folder they may no longer read. Reload and try again.", "needs_new_key");
    const memoryIds = db.prepare("SELECT id FROM org_memories WHERE folder_id = ?");
    for (const f of c.folders) {
      const was = list.find((x) => x.id === f.id)!;
      if (f.epoch !== was.epoch + 1) throw stale();
      if (!sameSet(f.memories.map((m) => m.id), (memoryIds.all(f.id) as Row[]).map((r) => String(r.id)))) throw stale();
      if (f.memories.some((m) => m.folderId !== f.id || !m.body)) throw new HttpError(400, "A memory points at another folder.", "invalid");
      if (!sameSet(f.keys.map((k) => k.memberId), orgKeyHolders(after, f.id))) throw stale();
    }
    const newKeys = plan.seal.filter((k) => !rotated.includes(k.folderId)).map((k) => `${k.folderId}:${k.memberId}`);
    if (!sameSet(c.keys.map((k) => `${k.folderId}:${k.memberId}`), newKeys)) throw stale();

    const former = formerMembers(db, orgId);
    if (plan.rekeyOrg && !c.org) throw new HttpError(409, "Removing someone gives the organisation a new key. Reload and try again.", "needs_new_key");
    if (c.org) {
      if (c.org.epoch !== Number(org.epoch) + 1) throw stale();
      if (!sameSet(c.org.members.map((m) => m.id), stay.map((m) => m.id))) throw stale();
      if (!sameSet(c.org.former.map((m) => m.id), [...former.map((m) => m.id), ...c.remove])) throw stale();
      if (!sameSet(c.org.access.map((a) => a.folderId), list.map((f) => f.id))) throw stale();
    }

    const at = now();
    const setRole = db.prepare("UPDATE org_members SET role = ?, tag = ? WHERE id = ? AND org_id = ?");
    for (const r of c.roles) setRole.run(r.role, r.tag, r.id, orgId);
    const setAccess = db.prepare("UPDATE org_folders SET access = ?, access_tag = ?, updated_at = ? WHERE id = ? AND org_id = ?");
    for (const a of c.access) setAccess.run(JSON.stringify(a.access), a.accessTag, at, a.folderId, orgId);
    for (const id of c.remove) {
      db.prepare("DELETE FROM org_folder_keys WHERE member_id = ?").run(id);
      db.prepare("UPDATE org_members SET removed_at = ?, sealed_key = '' WHERE id = ?").run(at, id);
    }
    const insKey = db.prepare("INSERT INTO org_folder_keys (folder_id, member_id, sealed_key) VALUES (?, ?, ?)");
    const setMemory = db.prepare("UPDATE org_memories SET head = ?, body = ?, size = ? WHERE id = ? AND folder_id = ?");
    for (const f of c.folders) {
      db.prepare("UPDATE org_folders SET meta = ?, epoch = ?, rekey_due = NULL, updated_at = ? WHERE id = ? AND org_id = ?").run(f.meta, f.epoch, at, f.id, orgId);
      for (const m of f.memories) setMemory.run(m.head, m.body!, m.head.length + m.body!.length, m.id, f.id);
      db.prepare("DELETE FROM org_folder_keys WHERE folder_id = ?").run(f.id);
      for (const k of f.keys) insKey.run(f.id, k.memberId, k.sealedKey);
    }
    for (const k of c.keys) insKey.run(k.folderId, k.memberId, k.sealedKey);
    if (c.org) {
      db.prepare("UPDATE orgs SET meta = ?, epoch = ?, updated_at = ? WHERE id = ?").run(c.org.meta, c.org.epoch, at, orgId);
      const upd = db.prepare("UPDATE org_members SET sealed_key = ?, tag = ?, label = ? WHERE id = ? AND org_id = ?");
      for (const m of c.org.members) upd.run(m.sealedKey, m.tag, m.label, m.id, orgId);
      const gone = db.prepare("UPDATE org_members SET label = ? WHERE id = ? AND org_id = ?");
      for (const m of c.org.former) gone.run(m.label, m.id, orgId);
      const tag = db.prepare("UPDATE org_folders SET access_tag = ? WHERE id = ? AND org_id = ?");
      for (const a of c.org.access) tag.run(a.accessTag, a.folderId, orgId);
    }

    const changedFleets: string[] = [];
    const goneFleets: string[] = [];
    if (c.fleets) {
      const next = c.fleets.list;
      for (const f of fleetsNow) {
        if (next.some((x) => x.id === f.id)) continue;
        db.prepare("DELETE FROM org_fleets WHERE id = ?").run(f.id);
        goneFleets.push(f.id);
      }
      for (const f of next) {
        const was = fleetsNow.find((x) => x.id === f.id);
        if (!was) {
          db.prepare("INSERT INTO org_fleets (id, org_id, meta, agents, folders, budget, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(f.id, orgId, f.meta!, JSON.stringify(f.agents), JSON.stringify(f.folders), JSON.stringify(NO_ORG_BUDGET), at, at);
          changedFleets.push(f.id);
          continue;
        }
        db.prepare("UPDATE org_fleets SET meta = ?, agents = ?, folders = ?, updated_at = ? WHERE id = ? AND org_id = ?").run(f.meta ?? was.meta, JSON.stringify(f.agents), JSON.stringify(f.folders), at, f.id, orgId);
        // A name encrypted again under a new organisation key is not a change of the fleet; a new name under the same key is.
        if (!sameSet(was.agents, f.agents) || !sameSet(was.folders, f.folders) || (f.meta && !c.org && f.meta !== was.meta)) changedFleets.push(f.id);
      }
      db.prepare("UPDATE orgs SET fleets_tag = ?, updated_at = ? WHERE id = ?").run(c.fleets.tag, at, orgId);
    }

    // The result is checked once more as it stands in the database: a key row for exactly the members who may read each folder.
    const held = db.prepare("SELECT member_id FROM org_folder_keys WHERE folder_id = ?");
    for (const f of nextFolders) {
      if (!sameSet((held.all(f.id) as Row[]).map((r) => String(r.member_id)), orgKeyHolders(after, f.id))) throw stale();
    }

    for (const id of c.remove) log(db, orgId, me, "removed", { subject: id });
    for (const r of c.roles) log(db, orgId, me, "role", { subject: r.id });
    for (const a of c.access) log(db, orgId, me, "access", { folderId: a.folderId });
    for (const id of goneFleets) log(db, orgId, me, "fleet-deleted", { fleetId: id });
    for (const id of changedFleets) log(db, orgId, me, "fleet", { fleetId: id, count: c.fleets!.list.find((f) => f.id === id)!.agents.length });
    for (const f of c.folders) log(db, orgId, me, "rekeyed", { folderId: f.id, count: f.memories.length });
  });
}

// ---------------------------------------------------------------- memories: writing, listing, reading

export function accessIn(db: Db, orgId: string, folderId: string, me: MemberRow): { folder: FolderRow; access: OrgAccess } {
  const r = db.prepare("SELECT * FROM org_folders WHERE id = ? AND org_id = ?").get(folderId, orgId) as Row | undefined;
  // A folder the member may not read looks the same as one that does not exist.
  const folder = r ? toFolder(r) : null;
  const access = folder ? orgAccessIn(shapeOf(activeMembers(db, orgId), [folder], fleetsOf(db, orgId)), folder.id, me) : "none";
  if (!folder || access === "none") throw new HttpError(403, "Your role does not open this folder.", "role");
  return { folder, access };
}

/** Runs a member's write under the name of the agent that makes it, and within the wake it works on. */
function written<T>(db: Db, actor: OrgActor, folderId: string, fn: () => T): T {
  if (actor.kind !== "agent") return fn();
  assertWakeWrites(db, actor.auth.appId, [folderId]);
  return asWriter(db, actor.auth.appId, fn);
}

/** A member whose role may write adds or changes memories, encrypted on their device with the folder key. */
export function putOrgMemories(db: Db, actor: OrgActor, orgId: string, folderId: string, memories: StoredMemory[]): number {
  return refusing(db, () => {
    const me = need(db, orgId, actor);
    if (accessIn(db, orgId, folderId, me).access !== "write") throw new HttpError(403, "Your role reads this folder but does not write to it.", "role");
    spend(db, orgId, me, "writes", memories.length);
    const n = db.prepare("SELECT COUNT(*) AS n FROM org_memories WHERE folder_id = ?").get(folderId) as Row;
    const elsewhere = db.prepare("SELECT folder_id FROM org_memories WHERE id = ?");
    const upsert = db.prepare(`INSERT INTO org_memories (id, org_id, folder_id, head, body, size, author, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET head = excluded.head, body = excluded.body, size = excluded.size, updated_at = excluded.updated_at`);
    let added = 0;
    const at = now();
    written(db, actor, folderId, () => {
      for (const m of memories) {
        if (m.folderId !== folderId || !m.body) throw new HttpError(400, "A memory points at another folder.", "invalid");
        const e = elsewhere.get(m.id) as Row | undefined;
        if (e && String(e.folder_id) !== folderId) throw new HttpError(409, "A memory with this id already exists elsewhere.");
        if (!e) added++;
        upsert.run(m.id, orgId, folderId, m.head, m.body, m.head.length + m.body.length, me.id, at, at);
      }
    });
    if (Number(n.n) + added > MAX_ORG_FOLDER_MEMORIES) throw new HttpError(400, `A folder of an organisation holds up to ${MAX_ORG_FOLDER_MEMORIES} memories.`);
    log(db, orgId, me, "wrote", { folderId, count: memories.length, subject: memories.length === 1 ? memories[0].id : null }, actor);
    return memories.length;
  }, logRefused(db, orgId, actor, folderId));
}

export function deleteOrgMemories(db: Db, actor: OrgActor, orgId: string, folderId: string, ids: string[]): number {
  return refusing(db, () => {
    const me = need(db, orgId, actor);
    if (accessIn(db, orgId, folderId, me).access !== "write") throw new HttpError(403, "Your role reads this folder but does not write to it.", "role");
    const del = db.prepare("DELETE FROM org_memories WHERE id = ? AND folder_id = ?");
    let n = 0;
    written(db, actor, folderId, () => {
      for (const id of ids) n += Number(del.run(id, folderId).changes);
    });
    // Counted by what was really there. Past the budget, the whole deletion is rolled back.
    spend(db, orgId, me, "writes", n);
    if (n) log(db, orgId, me, "deleted", { folderId, count: n, subject: ids.length === 1 ? ids[0] : null }, actor);
    return n;
  }, logRefused(db, orgId, actor, folderId));
}

/**
 * The titles of a folder: the head of every memory, as ciphertext under the
 * folder key. Serving them is a read, and is written to the organisation's
 * read log before they leave. For an agent a listing is one read of its
 * budget, however many titles it holds.
 */
export function orgFolderIndex(db: Db, actor: OrgActor, orgId: string, folderId: string) {
  return refusing(db, () => {
    const me = need(db, orgId, actor);
    accessIn(db, orgId, folderId, me);
    spend(db, orgId, me, "reads", 1);
    const rows = db.prepare("SELECT id, head, author, updated_at FROM org_memories WHERE folder_id = ? ORDER BY updated_at DESC, id").all(folderId) as Row[];
    log(db, orgId, me, "index", { folderId, count: rows.length }, actor);
    return rows.map((r) => ({ id: String(r.id), folderId, head: String(r.head), author: str(r.author), updatedAt: String(r.updated_at) }));
  }, logRefused(db, orgId, actor, folderId));
}

/**
 * Memories in full, as ciphertext. Each one served is one entry in the
 * organisation's read log, naming the member and the memory. An owner or
 * admin fetching a whole folder to give it a new key is one entry of its own.
 */
export function orgRead(db: Db, actor: OrgActor, orgId: string, folderId: string, ids: string[] | null, purpose: "read" | "rekey" = "read") {
  return refusing(db, () => {
    const me = need(db, orgId, actor);
    accessIn(db, orgId, folderId, me);
    if (purpose === "rekey") {
      if (!orgManages(me.role)) throw new HttpError(403, "Only the owner or an admin gives a folder a new key.", "role");
      const all = db.prepare("SELECT id, head, body FROM org_memories WHERE folder_id = ? ORDER BY id").all(folderId) as Row[];
      log(db, orgId, me, "rekey", { folderId, count: all.length }, actor);
      return { found: all.map((r) => ({ id: String(r.id), folderId, head: String(r.head), body: String(r.body) })), missing: [] as string[] };
    }
    const q = db.prepare("SELECT id, head, body FROM org_memories WHERE id = ? AND folder_id = ?");
    const found: StoredMemory[] = [];
    const missing: string[] = [];
    for (const id of ids ?? []) {
      const r = q.get(id, folderId) as Row | undefined;
      if (!r) {
        missing.push(id);
        continue;
      }
      found.push({ id: String(r.id), folderId, head: String(r.head), body: String(r.body) });
      log(db, orgId, me, "read", { folderId, subject: id }, actor);
    }
    // One read for each memory about to be served, all of them or none. A paused agent is refused even when nothing was found.
    spend(db, orgId, me, "reads", found.length);
    return { found, missing };
  }, logRefused(db, orgId, actor, folderId));
}

// ---------------------------------------------------------------- what a member sees

function orgView(db: Db, orgId: string, me: MemberRow) {
  const o = orgRow(db, orgId);
  const members = activeMembers(db, orgId);
  const accepted = me.acceptedAt != null;
  const manages = accepted && me.kind === "vault" && orgManages(me.role);
  const fleets = accepted ? fleetsOf(db, orgId) : [];
  // A paused agent is told that it is, and given no folder and no key of one.
  const stopped = me.kind === "agent" ? stoppedBy(db, orgId, me) : null;
  const list = accepted && !stopped ? folders(db, orgId) : [];
  const shape = shapeOf(members, list, fleets);
  // Budgets, counts and pauses are shown to the owner and admins, and to a member or an agent for their own agents and the fleets those are in.
  const mine = (m: MemberRow) => manages || m.id === me.id || (me.kind === "vault" && m.owner === me.id);
  const myKey = db.prepare("SELECT sealed_key FROM org_folder_keys WHERE folder_id = ? AND member_id = ?");
  const count = db.prepare("SELECT COUNT(*) AS n FROM org_memories WHERE folder_id = ?");
  return {
    id: orgId,
    meta: String(o.meta),
    epoch: Number(o.epoch),
    createdAt: String(o.created_at),
    me: { id: me.id, role: me.role, sealedKey: me.sealedKey, acceptedAt: me.acceptedAt, stopped },
    fleetsTag: accepted ? str(o.fleets_tag) : null,
    fleets: fleets.map((f) => ({
      id: f.id,
      meta: f.meta,
      agents: f.agents,
      folders: f.folders,
      ...(members.some((m) => m.kind === "agent" && f.agents.includes(m.id) && mine(m)) || manages ? { budget: f.budget, used: usedToday(db, orgId, fleetScope(f.id)), pausedAt: f.pausedAt } : {}),
    })),
    agentBudget: accepted ? agentBudget(db, orgId) : NO_ORG_BUDGET,
    agents: accepted
      ? members
          .filter((m) => m.kind === "agent" && mine(m))
          .map((m) => {
            const c = controlsOf(db, orgId, m.appId);
            return { memberId: m.id, budget: c.budget, used: usedToday(db, orgId, agentScope(m.appId ?? m.id)), pausedByManager: c.pausedByManager, pausedByOwner: c.pausedByOwner };
          })
      : [],
    members: members.map((m) => ({
      id: m.id,
      kind: m.kind,
      // The app behind an agent is named only to the vault it belongs to.
      appId: m.userId === me.userId ? m.appId : null,
      publicKey: m.publicKey,
      role: m.role,
      owner: m.owner,
      tag: m.tag,
      label: m.label,
      acceptedAt: m.acceptedAt,
      // The vault behind this member was deleted: it can no longer sign in, and waits to be removed.
      gone: m.userId == null,
    })),
    former: accepted ? formerMembers(db, orgId).map((m) => ({ id: m.id, kind: m.kind, label: m.label, owner: m.owner, removedAt: m.removedAt! })) : [],
    // A member is shown only the folders its role may read. An owner or admin sees them all.
    folders: list.flatMap((f) => {
      const access = orgAccessIn(shape, f.id, me);
      if (access === "none") return [];
      const key = myKey.get(f.id, me.id) as Row | undefined;
      return [
        {
          id: f.id,
          meta: f.meta,
          epoch: f.epoch,
          access: f.access,
          accessTag: f.accessTag,
          mine: access,
          sealedKey: key ? String(key.sealed_key) : null,
          count: Number((count.get(f.id) as Row).n),
          rekeyDue: manages ? f.rekeyDue : null,
          createdAt: f.createdAt,
        },
      ];
    }),
  };
}

/** Every organisation this vault is in or was invited to. Nothing here is a read: no title and no memory is in it. */
export function vaultOrgs(db: Db, userId: string) {
  const mine = (db.prepare("SELECT * FROM org_members WHERE kind = 'vault' AND user_id = ? AND removed_at IS NULL ORDER BY created_at").all(userId) as Row[]).map(toMember);
  return mine.map((m) => orgView(db, m.orgId, m));
}

/** The organisations an agent is in, through its app key: the keys sealed to it and the folders it may read. */
export function agentOrgs(db: Db, auth: AppAuth) {
  const mine = (db.prepare("SELECT * FROM org_members WHERE kind = 'agent' AND app_id = ? AND removed_at IS NULL ORDER BY created_at").all(auth.appId) as Row[]).map(toMember);
  return mine.map((m) => orgView(db, m.orgId, m));
}

// ---------------------------------------------------------------- reading the read log

export interface OrgLogEntry {
  id: string;
  memberId: string;
  actor: "vault" | "agent";
  step: OrgLogStep;
  folderId: string | null;
  subject: string | null;
  count: number;
  at: string;
  salt: string;
  leaf: string;
  hour: number;
  sealed: boolean;
  /** The fleet the agent was in, or the one the step is about. */
  fleetId: string | null;
}

export function toEntry(r: Row): OrgLogEntry {
  return {
    id: String(r.id),
    memberId: String(r.member_id),
    actor: r.actor === "agent" ? "agent" : "vault",
    step: r.step as OrgLogStep,
    folderId: str(r.folder_id),
    subject: str(r.subject),
    count: Number(r.count),
    at: String(r.at),
    salt: String(r.salt),
    leaf: String(r.leaf),
    hour: Number(r.hour),
    sealed: Number(r.sealed) === 1,
    fleetId: str(r.fleet_id),
  };
}

/** Whose entries a member may see: an owner or admin all of them, anyone else their own and their agents'. Null means all. */
function visibleTo(db: Db, orgId: string, me: MemberRow): string[] | null {
  if (orgManages(me.role)) return null;
  const agents = db.prepare("SELECT id FROM org_members WHERE org_id = ? AND kind = 'agent' AND owner = ?").all(orgId, me.id) as Row[];
  return [me.id, ...agents.map((a) => String(a.id))];
}

/**
 * The organisation's read log, newest first. An owner or admin sees every
 * entry and may narrow it to one member or one fleet; anyone else sees what they and their
 * own agents did.
 */
export function orgLogList(db: Db, userId: string, orgId: string, q: { member?: string | null; fleet?: string | null; reads?: boolean; before?: string | null; limit?: number } = {}): { entries: OrgLogEntry[]; all: boolean } {
  const me = need(db, orgId, { kind: "vault", userId });
  const mine = visibleTo(db, orgId, me);
  if (q.member && mine && !mine.includes(q.member)) throw new HttpError(403, "Only the owner or an admin sees what other members read.", "role");
  const where = ["org_id = ?"];
  const params: (string | number)[] = [orgId];
  if (q.member) {
    // For an agent, the budgets and pauses that were set on it belong to its trail as well.
    const about = `agent:${q.member}`;
    where.push(mine ? "member_id = ?" : "(member_id = ? OR substr(subject, 1, ?) = ?)");
    params.push(q.member, ...(mine ? [] : [about.length, about]));
  } else if (mine) {
    where.push(`member_id IN (${mine.map(() => "?").join(", ")})`);
    params.push(...mine);
  }
  if (q.fleet) {
    where.push("fleet_id = ?");
    params.push(q.fleet);
  }
  if (q.reads) where.push(`step IN (${ORG_READ_STEPS.map((s) => `'${s}'`).join(", ")})`);
  if (q.before) {
    where.push("at < ?");
    params.push(q.before);
  }
  const rows = db.prepare(`SELECT * FROM org_log WHERE ${where.join(" AND ")} ORDER BY at DESC, rowid DESC LIMIT ?`).all(...params, Math.min(Math.max(q.limit ?? 200, 1), 500)) as Row[];
  return { entries: rows.map(toEntry), all: mine === null };
}

/** One entry with the proof that its leaf is in its hour's seal, and where that seal was anchored. Null proof while the hour is still open. */
export function orgLogProof(db: Db, userId: string, orgId: string, entryId: string) {
  const me = need(db, orgId, { kind: "vault", userId });
  const mine = visibleTo(db, orgId, me);
  const r = db.prepare("SELECT * FROM org_log WHERE id = ? AND org_id = ?").get(entryId, orgId) as Row | undefined;
  if (!r || (mine && !mine.includes(String(r.member_id)))) throw new HttpError(404, "That entry was not found.", "no_entry");
  const entry = toEntry(r);
  const proof = entry.sealed ? proofForLeaf(db, entry.hour, entry.leaf) : null;
  const seal = proof ? getSeal(db, entry.hour) : null;
  return { entry, proof, seal: seal ? { hour: seal.hour, root: seal.root, sealedAt: seal.sealedAt, anchorTx: seal.anchorTx, anchoredAt: seal.anchoredAt } : null };
}
