// Organisations on a member's device. The organisation key, every folder key,
// every tag and every memory are made and opened here; the Api carries sealed
// boxes, envelopes, public keys, roles and rules.
//
// Opening the vault brings the organisation's shape only: its name, its
// members, and the folders this member's role may read, each with its key
// sealed to this vault. No title and no memory comes with it. Those are asked
// for one folder or one memory at a time (folderIndex, readMemory), and the
// node writes each of those to the organisation's read log before it answers.

import {
  agentPublicKey,
  buildMemory,
  createOrg as sealNewOrg,
  decryptHead,
  decryptMemory,
  encryptMemory,
  fromHex32,
  isOrgAccess,
  encryptOrgFleetMeta,
  newOrgFolder,
  NO_ORG_BUDGET,
  openAppSecret,
  openOrgFleetMeta,
  openOrgFolder,
  openOrgFolderKey,
  openOrgKey,
  openOrgLabel,
  openOrgMeta,
  orgAccessIn,
  orgAccessTag,
  orgChangePlan,
  orgFleetsTag,
  orgKeyHolders,
  orgLogLeaf,
  orgManages,
  orgMemberTag,
  parseVaultCode,
  randomId,
  rotateOrg,
  rotateOrgFolder,
  sealForOrgMember,
  sealOrgFolderKey,
  sealOrgLabel,
  untrustedOrgMembers,
  verifyOrgAccessTag,
  verifyOrgFleetsTag,
  verifyProof,
  type BoxKeyPair,
  type Memory,
  type MemoryDraft,
  type MemoryHead,
  type OpenFolder,
  type OrgAccess,
  type OrgBudget,
  type OrgFleetShape,
  type OrgFolderAccess,
  type OrgLogStep,
  type OrgMember,
  type OrgRole,
  type OrgShape,
  type StoredMemory,
} from "@sigil/core";
import type { Api } from "./api";
import type { AppView, Unlocked, VaultData } from "./ops";

// ---------------------------------------------------------------- what the server sends

/** What was counted today, UTC. */
export interface OrgUsed {
  reads: number;
  writes: number;
}

/** An agent's own budget, its count of today and its pauses: for the owner and admins every agent, for a member their own. */
export interface OrgAgentState {
  memberId: string;
  /** Null: the budget every agent has. */
  budget: OrgBudget | null;
  used: OrgUsed;
  pausedByManager: string | null;
  pausedByOwner: string | null;
}

export interface ServerOrg {
  id: string;
  meta: string;
  epoch: number;
  createdAt: string;
  me: { id: string; role: OrgRole; sealedKey: string; acceptedAt: string | null };
  /** The tag made with the organisation key over every fleet at once. Null while there never was one. */
  fleetsTag: string | null;
  fleets: { id: string; meta: string; agents: string[]; folders: string[]; budget?: OrgBudget; used?: OrgUsed; pausedAt?: string | null }[];
  /** What an agent without a budget of its own may do in a day. */
  agentBudget: OrgBudget;
  agents: OrgAgentState[];
  members: { id: string; kind: "vault" | "agent"; appId: string | null; publicKey: string; role: OrgRole; owner: string | null; tag: string; label: string; acceptedAt: string | null; gone: boolean }[];
  former: { id: string; kind: "vault" | "agent"; label: string; owner: string | null; removedAt: string }[];
  folders: { id: string; meta: string; epoch: number; access: OrgFolderAccess; accessTag: string; mine: OrgAccess; sealedKey: string | null; count: number; rekeyDue: string | null; createdAt: string }[];
}

// ---------------------------------------------------------------- what the vault shows

export interface OrgMemberView extends OrgMember {
  /** For an agent of this vault: its app id. */
  appId: string | null;
  label: string;
  acceptedAt: string | null;
  /** The vault behind this member was deleted. */
  gone: boolean;
  /** False when the member's tag does not check out with the organisation key. */
  trusted: boolean;
}

export interface OrgFolderView {
  id: string;
  name: string;
  epoch: number;
  access: OrgFolderAccess;
  /** What this vault may do in the folder. */
  mine: OrgAccess;
  count: number;
  /** Set when someone who held this folder's key left on their own: it waits for a new key. Shown to owners and admins. */
  rekeyDue: string | null;
  /** The folder opened with its key. Null if the key would not open. */
  folder: OpenFolder | null;
  /** False when the folder's rule does not carry a tag made with the organisation key. */
  ruleTrusted: boolean;
}

export interface OrgFleetView extends OrgFleetShape {
  name: string;
  /** Known to the owner and admins, and to a member with an agent in the fleet. */
  budget: OrgBudget | null;
  used: OrgUsed | null;
  pausedAt: string | null;
}

export interface OrgView {
  id: string;
  epoch: number;
  name: string;
  about: string;
  createdAt: string;
  /** The organisation key. Null if it would not open with this vault's key. */
  raw: Uint8Array | null;
  me: ServerOrg["me"];
  members: OrgMemberView[];
  /** People and agents who were removed or left: named so the read log stays readable. */
  former: { id: string; kind: "vault" | "agent"; label: string; owner: string | null; removedAt: string }[];
  folders: OrgFolderView[];
  fleets: OrgFleetView[];
  fleetsTag: string | null;
  /** False when the fleets do not carry the tag made with the organisation key. */
  fleetsTrusted: boolean;
  agentBudget: OrgBudget;
  agents: OrgAgentState[];
  /** Members whose tag does not check out. */
  untrusted: string[];
}

export async function openOrgs(box: BoxKeyPair | null, server: ServerOrg[]): Promise<{ orgs: OrgView[]; unreadable: number }> {
  const orgs: OrgView[] = [];
  let unreadable = 0;
  for (const o of server) {
    let raw: Uint8Array | null = null;
    let meta = { name: "An organisation that would not open", about: "" };
    try {
      if (!box) throw new Error("no box key");
      raw = openOrgKey(box, o.id, o.me.id, o.me.sealedKey).raw;
      meta = await openOrgMeta(raw, o.id, o.meta);
    } catch {
      raw = null;
      unreadable++;
    }
    const members: OrgMemberView[] = [];
    for (const m of o.members) {
      let label = m.kind === "agent" ? "An agent" : "A vault";
      if (raw) label = await openOrgLabel(raw, o.id, m.id, m.label).catch(() => "Unreadable name");
      members.push({ id: m.id, kind: m.kind, publicKey: m.publicKey, role: m.role, owner: m.owner, appId: m.appId, label, acceptedAt: m.acceptedAt, gone: m.gone, trusted: false });
    }
    const untrusted = raw ? await untrustedOrgMembers(raw, o.id, o.members) : o.members.map((m) => m.id);
    for (const m of members) m.trusted = !untrusted.includes(m.id);
    const former: OrgView["former"] = [];
    for (const f of o.former) former.push({ ...f, label: raw ? await openOrgLabel(raw, o.id, f.id, f.label).catch(() => (f.kind === "agent" ? "A removed agent" : "A removed member")) : "A removed member" });
    const folders: OrgFolderView[] = [];
    for (const f of o.folders) {
      let folder: OpenFolder | null = null;
      try {
        if (!box || !f.sealedKey) throw new Error("no key");
        folder = await openOrgFolder(f.id, f.meta, openOrgFolderKey(box, o.id, f.id, o.me.id, f.sealedKey).raw);
      } catch {
        unreadable++;
      }
      const ruleTrusted = raw ? await verifyOrgAccessTag(raw, o.id, f.id, f.access, f.accessTag) : false;
      folders.push({ id: f.id, name: folder?.name ?? "A folder that would not open", epoch: f.epoch, access: f.access, mine: f.mine, count: f.count, rekeyDue: f.rekeyDue, folder, ruleTrusted });
    }
    const serverFleets = o.fleets ?? [];
    const fleets: OrgFleetView[] = [];
    for (const f of serverFleets) {
      const name = raw ? await openOrgFleetMeta(raw, f.id, f.meta).catch(() => "A fleet that would not open") : "A fleet that would not open";
      fleets.push({ id: f.id, name, agents: f.agents, folders: f.folders, budget: f.budget ?? null, used: f.used ?? null, pausedAt: f.pausedAt ?? null });
    }
    // An invitation shows no fleet yet, so there is nothing to check.
    const fleetsTrusted = !o.me.acceptedAt || (raw ? await verifyOrgFleetsTag(raw, o.id, serverFleets, o.fleetsTag ?? null) : false);
    orgs.push({ id: o.id, epoch: o.epoch, name: meta.name, about: meta.about, createdAt: o.createdAt, raw, me: o.me, members, former, folders, fleets, fleetsTag: o.fleetsTag ?? null, fleetsTrusted, agentBudget: o.agentBudget ?? NO_ORG_BUDGET, agents: o.agents ?? [], untrusted });
  }
  return { orgs, unreadable };
}

export function shapeOf(org: Pick<OrgView, "members" | "folders" | "fleets">): OrgShape {
  return {
    members: org.members.map((m) => ({ id: m.id, kind: m.kind, publicKey: m.publicKey, role: m.role, owner: m.owner })),
    folders: org.folders.map((f) => ({ id: f.id, access: f.access })),
    fleets: org.fleets.map((f) => ({ id: f.id, agents: f.agents, folders: f.folders })),
  };
}

/** The organisation key, once every member, every folder rule and the fleets check out against it. Nothing is sealed otherwise. */
export function needTrusted(org: OrgView): Uint8Array {
  if (!org.raw) throw new Error("This organisation did not open with your vault key.");
  if (org.untrusted.length) throw new Error("Some members of this organisation do not carry a tag made with its key. Nothing is sealed until the owner or an admin removes them.");
  if (org.folders.some((f) => !f.ruleTrusted)) throw new Error("A folder's rule does not carry a tag made with the organisation's key. Nothing is sealed until an owner or admin sets that rule again.");
  if (!org.fleetsTrusted) throw new Error("The fleets of this organisation do not carry a tag made with its key. Nothing is sealed while that is so.");
  return org.raw;
}

function openFolderOf(org: OrgView, folderId: string): OrgFolderView & { folder: OpenFolder } {
  const f = org.folders.find((x) => x.id === folderId);
  if (!f?.folder) throw new Error("Your role does not open this folder.");
  return f as OrgFolderView & { folder: OpenFolder };
}

// ---------------------------------------------------------------- making one, inviting, accepting, leaving

export async function createOrg(api: Api, data: Pick<VaultData, "boxPublic">, name: string, myName: string, about = ""): Promise<string> {
  if (!data.boxPublic) throw new Error("This vault has no public key yet. Reload the vault and try again.");
  const id = randomId();
  const me: OrgMember = { id: randomId(), kind: "vault", publicKey: data.boxPublic, role: "owner", owner: null };
  const made = await sealNewOrg(id, { name, about }, me);
  await api.post("orgs", {
    id,
    meta: made.meta,
    member: { id: me.id, kind: me.kind, publicKey: me.publicKey, role: me.role, sealedKey: made.owner.sealedKey, tag: made.owner.tag, label: await sealOrgLabel(made.raw, id, me.id, myName || "Owner") },
  });
  return id;
}

/** The key of every folder the new member may read, sealed to them on this device. */
function keysFor(org: OrgView, m: OrgMember): { folderId: string; sealedKey: string }[] {
  const shape = shapeOf(org);
  shape.members.push(m);
  const out: { folderId: string; sealedKey: string }[] = [];
  for (const f of org.folders) {
    if (!orgKeyHolders(shape, f.id).includes(m.id)) continue;
    if (!f.folder) throw new Error(`The folder "${f.name}" did not open with your key, so it cannot be sealed to anyone.`);
    out.push({ folderId: f.id, sealedKey: sealOrgFolderKey(m, org.id, f.id, f.epoch, f.folder.raw) });
  }
  return out;
}

/** Invites a person by their vault code. Their role decides which folder keys are sealed to them. */
export async function invitePerson(api: Api, org: OrgView, code: string, label: string, role: OrgRole): Promise<void> {
  const raw = needTrusted(org);
  const m: OrgMember = { id: randomId(), kind: "vault", publicKey: parseVaultCode(code), role, owner: null };
  const sealed = await sealForOrgMember(raw, org.id, org.epoch, m);
  await api.post(`orgs/${org.id}/members`, { ...m, sealedKey: sealed.sealedKey, tag: sealed.tag, label: await sealOrgLabel(raw, org.id, m.id, label), folderKeys: keysFor(org, m) });
}

/** Adds one of this vault's agents. Its key comes from its secret, on this device; it gets the folders agents may read and this vault reads. */
export async function addAgent(api: Api, vault: Unlocked, org: OrgView, app: Pick<AppView, "id" | "secret" | "name">): Promise<void> {
  const raw = needTrusted(org);
  const secret = await openAppSecret(vault.key, app);
  const m: OrgMember = { id: randomId(), kind: "agent", publicKey: agentPublicKey(secret), role: "agent", owner: org.me.id };
  const sealed = await sealForOrgMember(raw, org.id, org.epoch, m);
  await api.post(`orgs/${org.id}/members`, { ...m, appId: app.id, sealedKey: sealed.sealedKey, tag: sealed.tag, label: await sealOrgLabel(raw, org.id, m.id, app.name), folderKeys: keysFor(org, m) });
}

export async function acceptOrg(api: Api, orgId: string): Promise<void> {
  await api.post(`orgs/${orgId}/accept`);
}

/** Leaves the organisation, or takes one of this vault's own agents out of it. */
export async function leaveOrg(api: Api, orgId: string, agentMemberId: string | null = null): Promise<void> {
  await api.post(`orgs/${orgId}/leave`, { agent: agentMemberId });
}

export async function deleteOrg(api: Api, orgId: string): Promise<void> {
  await api.del(`orgs/${orgId}`);
}

// ---------------------------------------------------------------- folders

export async function createFolder(api: Api, org: OrgView, name: string, access: OrgFolderAccess): Promise<string> {
  const raw = needTrusted(org);
  if (!isOrgAccess(access)) throw new Error("That is not a folder rule.");
  const id = randomId();
  const shape = shapeOf(org);
  shape.folders.push({ id, access });
  const holders = orgKeyHolders(shape, id).map((mid) => org.members.find((m) => m.id === mid)!);
  const made = await newOrgFolder(org.id, id, name, holders);
  await api.post(`orgs/${org.id}/folders`, { id, meta: made.meta, access, accessTag: await orgAccessTag(raw, org.id, id, access), keys: made.keys });
  return id;
}

export async function deleteFolder(api: Api, orgId: string, folderId: string): Promise<void> {
  await api.del(`orgs/${orgId}/folders/${folderId}`);
}

// ---------------------------------------------------------------- changing people, roles and rules

export interface OrgChangeInput {
  /** Members to remove. The agents of a removed vault go with it. */
  remove?: string[];
  roles?: { id: string; role: OrgRole }[];
  access?: { folderId: string; access: OrgFolderAccess }[];
  /** Folders to give a new key although nobody lost them here (after someone left on their own). */
  rekey?: string[];
  /** Every fleet as it is to be. Left out when no fleet changes. */
  fleets?: { id: string; name: string; agents: string[]; folders: string[] }[];
}

/** The organisation after a change, on paper: who would be in it, with which rules and fleets. */
function shapeAfter(org: OrgView, input: OrgChangeInput, remove: Set<string>): OrgShape {
  const now = shapeOf(org);
  return {
    members: now.members.filter((m) => !remove.has(m.id)).map((m) => ({ ...m, role: input.roles?.find((r) => r.id === m.id)?.role ?? m.role })),
    folders: now.folders.map((f) => ({ ...f, access: input.access?.find((a) => a.folderId === f.id)?.access ?? f.access })),
    fleets: input.fleets?.map((f) => ({ id: f.id, agents: f.agents, folders: f.folders })) ?? now.fleets,
  };
}

/** The fleets without the agents and folders that are gone or are about to go. */
function liveFleets(org: OrgView, list: { id: string; name: string; agents: string[]; folders: string[] }[], remove: Set<string>) {
  const agents = new Set(org.members.filter((m) => m.kind === "agent" && !remove.has(m.id)).map((m) => m.id));
  const folders = new Set(org.folders.map((f) => f.id));
  return list.map((f) => ({ id: f.id, name: f.name, agents: f.agents.filter((id) => agents.has(id)), folders: f.folders.filter((id) => folders.has(id)) }));
}

export interface OrgChangeResult {
  /** The folders that got a new key, by name. */
  rekeyed: string[];
  /** How many memories were encrypted again. */
  memories: number;
}

/**
 * Applies one change on this device and sends it whole. For every folder
 * somebody loses, it fetches the folder (written to the read log as a re-key),
 * makes a new key, encrypts every memory again and seals the key to those who
 * keep the folder. A removal gives the organisation key a new value too.
 */
export async function change(api: Api, org: OrgView, input: OrgChangeInput): Promise<OrgChangeResult> {
  const raw = needTrusted(org);
  const remove = new Set(input.remove ?? []);
  for (const m of org.members) if (m.kind === "agent" && m.owner && remove.has(m.owner)) remove.add(m.id);
  const roles = input.roles ?? [];
  const access = input.access ?? [];
  const before = shapeOf(org);
  const after = shapeAfter(org, input, remove);
  const stay = org.members.filter((m) => !remove.has(m.id)).map((m) => ({ ...m, role: roles.find((r) => r.id === m.id)?.role ?? m.role }));
  const nextFolders = org.folders.map((f) => ({ ...f, access: access.find((a) => a.folderId === f.id)?.access ?? f.access }));
  const plan = orgChangePlan(before, after);
  const rotate = [...new Set([...plan.rotate, ...(input.rekey ?? [])])];
  const member = (id: string) => stay.find((m) => m.id === id)!;

  const folders = [];
  let memories = 0;
  for (const id of rotate) {
    const f = openFolderOf(org, id);
    const got = await api.post<{ found: StoredMemory[] }>(`orgs/${org.id}/folders/${id}/read`, { purpose: "rekey" });
    const opened: Memory[] = [];
    for (const m of got.found) opened.push(await decryptMemory(f.folder, m));
    const r = await rotateOrgFolder(org.id, f.folder, f.epoch + 1, opened, orgKeyHolders(after, id).map(member));
    folders.push({ id, epoch: r.epoch, meta: r.meta, memories: r.memories, keys: r.keys });
    memories += opened.length;
  }
  const keys = plan.seal
    .filter((k) => !rotate.includes(k.folderId))
    .map((k) => {
      const f = openFolderOf(org, k.folderId);
      return { folderId: k.folderId, memberId: k.memberId, sealedKey: sealOrgFolderKey(member(k.memberId), org.id, k.folderId, f.epoch, f.folder.raw) };
    });

  // A removal, or a re-key after someone left, gives the organisation key a new value: names, tags and rules are made again under it.
  const rekeyOrg = plan.rekeyOrg || (input.rekey ?? []).length > 0;
  const fleets = liveFleets(org, input.fleets ?? org.fleets, remove);
  const orgKey = rekeyOrg
    ? await rotateOrg(
        org.id,
        org.epoch + 1,
        { name: org.name, about: org.about },
        stay.map((m) => ({ id: m.id, kind: m.kind, publicKey: m.publicKey, role: m.role, owner: m.owner, label: m.label })),
        [...org.former.map((f) => ({ id: f.id, label: f.label })), ...org.members.filter((m) => remove.has(m.id)).map((m) => ({ id: m.id, label: m.label }))],
        nextFolders.map((f) => ({ id: f.id, access: f.access })),
      )
    : null;
  const tagKey = orgKey?.raw ?? raw;
  // The fleets go along when one changes, and whenever the organisation key does: their names and their tag are made under it.
  const sendFleets = input.fleets || (orgKey && org.fleetsTag !== null);
  const fleetList = [];
  if (sendFleets) for (const f of fleets) {
    // Under the same key a name that stays is not sent again, so the read log names only the fleets that changed.
    const same = !orgKey && org.fleets.some((x) => x.id === f.id && x.name === f.name);
    fleetList.push({ id: f.id, ...(same ? {} : { meta: await encryptOrgFleetMeta(tagKey, f.id, f.name) }), agents: f.agents, folders: f.folders });
  }
  await api.post(`orgs/${org.id}/change`, {
    remove: [...remove],
    roles: await Promise.all(roles.map(async (r) => ({ id: r.id, role: r.role, tag: await orgMemberTag(tagKey, org.id, { ...member(r.id), role: r.role }) }))),
    access: await Promise.all(access.map(async (a) => ({ folderId: a.folderId, access: a.access, accessTag: await orgAccessTag(tagKey, org.id, a.folderId, a.access) }))),
    folders,
    keys,
    org: orgKey ? { epoch: orgKey.epoch, meta: orgKey.meta, members: orgKey.members, former: orgKey.former, access: orgKey.access } : null,
    fleets: sendFleets ? { was: org.fleetsTag, tag: await orgFleetsTag(tagKey, org.id, fleets), list: fleetList } : null,
  });
  return { rekeyed: rotate.map((id) => org.folders.find((f) => f.id === id)!.name), memories };
}

/** What a change would re-key, before anything is sent: the folders somebody would lose. */
export function changePreview(org: OrgView, input: OrgChangeInput): string[] {
  const remove = new Set(input.remove ?? []);
  for (const m of org.members) if (m.kind === "agent" && m.owner && remove.has(m.owner)) remove.add(m.id);
  return orgChangePlan(shapeOf(org), shapeAfter(org, input, remove)).rotate.map((id) => org.folders.find((f) => f.id === id)!.name);
}

// ---------------------------------------------------------------- memories: every listing and every opening is a logged read

export type OrgMemoryHead = MemoryHead & { id: string; folderId: string; author: string | null; updatedAt: string };

/** The titles of one folder. The node writes this listing to the organisation's read log. */
export async function folderIndex(api: Api, org: OrgView, folderId: string): Promise<OrgMemoryHead[]> {
  const f = openFolderOf(org, folderId);
  const r = await api.get<{ memories: { id: string; folderId: string; head: string; author: string | null; updatedAt: string }[] }>(`orgs/${org.id}/folders/${folderId}/index`);
  const out: OrgMemoryHead[] = [];
  for (const m of r.memories) out.push({ ...(await decryptHead(f.folder, m)), id: m.id, folderId, author: m.author, updatedAt: m.updatedAt });
  return out;
}

/** One memory in full. The node writes this read, with the memory's id, to the organisation's read log. */
export async function readMemory(api: Api, org: OrgView, folderId: string, id: string): Promise<Memory> {
  const f = openFolderOf(org, folderId);
  const r = await api.post<{ found: StoredMemory[] }>(`orgs/${org.id}/folders/${folderId}/read`, { ids: [id] });
  if (!r.found.length) throw new Error("That memory is no longer in the folder.");
  return decryptMemory(f.folder, r.found[0]);
}

export async function saveMemory(api: Api, org: OrgView, folderId: string, draft: MemoryDraft, id?: string): Promise<Memory> {
  const f = openFolderOf(org, folderId);
  if (f.mine !== "write") throw new Error("Your role reads this folder but does not write to it.");
  const memory = buildMemory(draft, folderId, id);
  await api.put(`orgs/${org.id}/folders/${folderId}/memories`, { memories: [await encryptMemory(f.folder, memory)] });
  return memory;
}

export async function deleteMemory(api: Api, orgId: string, folderId: string, id: string): Promise<void> {
  await api.post(`orgs/${orgId}/folders/${folderId}/memories/delete`, { ids: [id] });
}

// ---------------------------------------------------------------- the organisation's read log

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
  /** The fleet the agent was in, or the one the line is about. */
  fleetId: string | null;
}

export interface OrgLog {
  periodSeconds: number;
  mode: string;
  entries: OrgLogEntry[];
  /** True for an owner or admin, who sees every member's entries. */
  all: boolean;
}

export async function loadLog(api: Api, orgId: string, q: { member?: string | null; fleet?: string | null; reads?: boolean } = {}): Promise<OrgLog> {
  const params = new URLSearchParams();
  if (q.member) params.set("member", q.member);
  if (q.fleet) params.set("fleet", q.fleet);
  if (q.reads) params.set("reads", "1");
  const qs = params.toString();
  return api.get<OrgLog>(`orgs/${orgId}/log${qs ? `?${qs}` : ""}`);
}

export interface OrgEntryCheck {
  /** The leaf recomputed on this device from the entry is the one the node sealed. */
  leafMatches: boolean;
  /** The leaf is in the hour's seal: the Merkle proof leads to the seal's root. Null while the hour is not sealed yet. */
  inSeal: boolean | null;
  root: string | null;
  sealedAt: string | null;
  anchorTx: string | null;
}

/** Checks one entry on this device: its leaf from its own fields and salt, and the proof that the leaf is in its hour's seal. */
export async function checkEntry(api: Api, orgId: string, entry: OrgLogEntry): Promise<OrgEntryCheck> {
  const leaf = orgLogLeaf({ ...entry, orgId });
  const leafMatches = leaf === entry.leaf;
  const r = await api.get<{ proof: { root: string; leaf: string; proof: string[] } | null; seal: { root: string; sealedAt: string; anchorTx: string | null } | null }>(`orgs/${orgId}/log/${entry.id}/proof`);
  if (!r.proof || !r.seal) return { leafMatches, inSeal: null, root: null, sealedAt: null, anchorTx: null };
  const inSeal = r.proof.root === r.seal.root && verifyProof(fromHex32(r.proof.root), fromHex32(leaf), r.proof.proof.map(fromHex32));
  return { leafMatches, inSeal, root: r.seal.root, sealedAt: r.seal.sealedAt, anchorTx: r.seal.anchorTx };
}

/** Whether this vault runs the organisation: its owner or an admin. */
export function manages(org: OrgView): boolean {
  return !!org.me.acceptedAt && orgManages(org.me.role);
}

/** What a member may do in a folder, as the organisation stands on this device. */
export function accessOf(org: OrgView, folder: OrgFolderView, member: OrgMemberView): OrgAccess {
  return orgAccessIn(shapeOf(org), folder.id, member);
}
