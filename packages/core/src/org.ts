// Organisations: one memory for a company, with roles, folders and a read log
// of its own.
//
// An organisation has two layers of keys.
//
//   organisation key   32 random bytes. Encrypts the organisation's name and
//                      the names of its members, and makes the tags below.
//                      Sealed to every member.
//   folder key         32 random bytes per folder. Encrypts the folder's name
//                      and every memory in it. Sealed only to the members whose
//                      role may read that folder.
//
// Every key is sealed to a member's own public key: a vault's box key for a
// person, the agent's derived key for an agent (agent.ts). The node holds
// sealed boxes and ciphertext, never a key.
//
// Roles:
//
//   owner      the vault that made the organisation. Everything an admin does,
//              and it alone names admins and deletes the organisation.
//   admin      invites and removes people, makes folders and sets who may use
//              each one. Reads and writes every folder.
//   member     reads or writes a folder as that folder allows members to.
//   reader     read-only: reads a folder if the folder allows readers to.
//   agent      an agent of one member's vault. Reads or writes a folder as the
//              folder allows agents to, and never more than its own vault may.
//              An agent in a fleet (orgfleet.ts) keeps to the fleet's folders.
//
// Each member entry carries a tag, a MAC under a key derived from the
// organisation key over the member's id, kind, public key, role and (for an
// agent) the vault it belongs to. Each folder's access rule carries one too.
// Only holders of the organisation key can make them, so a node that slipped
// in a member, raised a role or widened a folder's rule would be caught by the
// next device before it seals a key to anyone.
//
// A member who loses a folder (removed, a lower role, a narrower rule) cannot be
// made to forget its key. So that folder gets a new key on an admin's device:
// every memory encrypted again, the key sealed again to those who keep the
// folder. A removal also gives the organisation key a new value.

import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { decodeBoxPublicKey, isBoxPublicKey, openSealedJson, sealJson, type BoxKeyPair } from "./box";
import { DecryptError, decryptJson, encryptJson, hkdf, importKey, randomBytes } from "./crypto";
import { equalBytes, fromBase64Url, toBase64Url, toHex, utf8 } from "./encoding";
import { AAD } from "./keys";
import { hex32, leafHash } from "./merkle";
import { encryptMemory, type Memory, type OpenFolder, type StoredMemory } from "./vault";

export type OrgRole = "owner" | "admin" | "member" | "reader" | "agent";
export type OrgMemberKind = "vault" | "agent";
export type OrgAccess = "none" | "read" | "write";

export const ORG_ROLES: readonly OrgRole[] = ["owner", "admin", "member", "reader", "agent"];
/** The roles an invited person can be given. */
export const ORG_PERSON_ROLES: readonly OrgRole[] = ["admin", "member", "reader"];
export const ORG_ROLE_LABELS: Record<OrgRole, string> = { owner: "Owner", admin: "Admin", member: "Member", reader: "Read-only", agent: "Agent" };

export const MAX_ORG_MEMBERS = 100;
export const MAX_ORG_FOLDERS = 40;
export const MAX_ORG_FOLDER_MEMORIES = 2000;
export const ORGS_PER_VAULT = 20;

export function isOrgRole(v: unknown): v is OrgRole {
  return typeof v === "string" && (ORG_ROLES as readonly string[]).includes(v);
}

/** Owners and admins run the organisation: people, folders and rules. */
export function orgManages(role: OrgRole): boolean {
  return role === "owner" || role === "admin";
}

/** What each role below admin may do in one folder. Owners and admins always read and write. */
export interface OrgFolderAccess {
  member: OrgAccess;
  reader: "none" | "read";
  agent: OrgAccess;
}

export const DEFAULT_ORG_ACCESS: OrgFolderAccess = { member: "write", reader: "read", agent: "none" };

const isAccess = (v: unknown): v is OrgAccess => v === "none" || v === "read" || v === "write";

export function cleanOrgAccess(value: unknown): OrgFolderAccess {
  const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return {
    member: isAccess(v.member) ? v.member : "none",
    reader: v.reader === "read" ? "read" : "none",
    agent: isAccess(v.agent) ? v.agent : "none",
  };
}

/** True for exactly the shape cleanOrgAccess gives: nothing extra, nothing a read-only role cannot have. */
export function isOrgAccess(value: unknown): value is OrgFolderAccess {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).length === 3 && isAccess(v.member) && (v.reader === "none" || v.reader === "read") && isAccess(v.agent);
}

/** The rule as one line of text: what its tag is made over. */
export function orgAccessText(a: OrgFolderAccess): string {
  return `member=${a.member};reader=${a.reader};agent=${a.agent}`;
}

export interface OrgMember {
  id: string;
  kind: OrgMemberKind;
  publicKey: string;
  role: OrgRole;
  /** For an agent: the member id of the vault it belongs to. Null for a person. */
  owner: string | null;
}

const RANK: Record<OrgAccess, number> = { none: 0, read: 1, write: 2 };
const lower = (a: OrgAccess, b: OrgAccess): OrgAccess => (RANK[a] <= RANK[b] ? a : b);

/**
 * What one member may do in a folder with this rule. An agent gets what the
 * folder allows agents, and never more than the vault it belongs to.
 */
export function orgAccessFor(access: OrgFolderAccess, member: OrgMember, members: readonly OrgMember[]): OrgAccess {
  if (member.kind === "vault") {
    if (member.role === "owner" || member.role === "admin") return "write";
    if (member.role === "member") return access.member;
    if (member.role === "reader") return access.reader;
    return "none";
  }
  if (member.role !== "agent") return "none";
  const owner = members.find((m) => m.id === member.owner && m.kind === "vault");
  if (!owner) return "none";
  return lower(access.agent, orgAccessFor(access, owner, members));
}

/** A fleet as it decides who holds which key: its agents by member id, and the folders they share. */
export interface OrgFleetShape {
  id: string;
  agents: string[];
  folders: string[];
}

export interface OrgShape {
  members: OrgMember[];
  folders: { id: string; access: OrgFolderAccess }[];
  /** An agent is in one fleet at most. Left out when there are none. */
  fleets?: readonly OrgFleetShape[];
}

/**
 * What one member may do in one folder of an organisation: the folder's rule,
 * and for an agent in a fleet only where the folder is one the fleet shares.
 * A fleet narrows what its agents may open and never widens it.
 */
export function orgAccessIn(shape: OrgShape, folderId: string, member: OrgMember): OrgAccess {
  const f = shape.folders.find((x) => x.id === folderId);
  if (!f) return "none";
  if (member.kind === "agent") {
    const fleet = shape.fleets?.find((x) => x.agents.includes(member.id));
    if (fleet && !fleet.folders.includes(folderId)) return "none";
  }
  return orgAccessFor(f.access, member, shape.members);
}

/** The members who hold a folder's key: everyone who may at least read it. */
export function orgKeyHolders(shape: OrgShape, folderId: string): string[] {
  return shape.members.filter((m) => orgAccessIn(shape, folderId, m) !== "none").map((m) => m.id);
}

export interface OrgChangePlan {
  /** Folders somebody lost: each needs a new key and every memory encrypted again. */
  rotate: string[];
  /** In folders that keep their key: the members who newly need it sealed to them. */
  seal: { folderId: string; memberId: string }[];
  /** A member left the organisation: the organisation key is made again too. */
  rekeyOrg: boolean;
}

/**
 * What a change of members, roles or folder rules asks for, from the shape
 * before and after. The admin's device follows it and the node checks the
 * result against the same plan, so neither can leave a key with someone who
 * lost the folder.
 */
export function orgChangePlan(before: OrgShape, after: OrgShape): OrgChangePlan {
  const rotate: string[] = [];
  const seal: OrgChangePlan["seal"] = [];
  for (const f of after.folders) {
    const was = before.folders.some((x) => x.id === f.id) ? orgKeyHolders(before, f.id) : [];
    const now = orgKeyHolders(after, f.id);
    if (was.some((id) => !now.includes(id))) {
      rotate.push(f.id);
      continue;
    }
    for (const id of now) if (!was.includes(id)) seal.push({ folderId: f.id, memberId: id });
  }
  const rekeyOrg = before.members.some((m) => !after.members.some((x) => x.id === m.id));
  return { rotate, seal, rekeyOrg };
}

// ---------------------------------------------------------------- the organisation key and its meta

export interface OrgMeta {
  name: string;
  /** A line about the organisation. */
  about?: string;
}

export async function encryptOrgMeta(raw: Uint8Array, orgId: string, meta: OrgMeta): Promise<string> {
  const about = meta.about?.trim().slice(0, 400);
  return encryptJson(await importKey(raw), { name: meta.name.trim().slice(0, 120) || "Organisation", ...(about ? { about } : {}) }, AAD.orgMeta(orgId));
}

export async function openOrgMeta(raw: Uint8Array, orgId: string, envelope: string): Promise<Required<OrgMeta>> {
  const meta = await decryptJson<OrgMeta>(await importKey(raw), envelope, AAD.orgMeta(orgId));
  return { name: String(meta.name ?? "Organisation").slice(0, 120), about: String(meta.about ?? "").slice(0, 400) };
}

/** A member's name as the organisation shows it, under the organisation key. */
export async function sealOrgLabel(raw: Uint8Array, orgId: string, memberId: string, label: string): Promise<string> {
  return encryptJson(await importKey(raw), { label: label.trim().slice(0, 80) || "Member" }, AAD.orgNote(`${orgId}:${memberId}`));
}

export async function openOrgLabel(raw: Uint8Array, orgId: string, memberId: string, envelope: string): Promise<string> {
  const v = await decryptJson<{ label: string }>(await importKey(raw), envelope, AAD.orgNote(`${orgId}:${memberId}`));
  return String(v.label ?? "Member").slice(0, 80);
}

interface OrgKeyPayload {
  v: 1;
  orgId: string;
  epoch: number;
  key: string;
}

const orgKeyContext = (orgId: string, memberId: string) => `org-key:${orgId}:${memberId}`;

export function sealOrgKey(member: Pick<OrgMember, "id" | "publicKey">, orgId: string, epoch: number, raw: Uint8Array): string {
  const p: OrgKeyPayload = { v: 1, orgId, epoch, key: toBase64Url(raw) };
  return sealJson(decodeBoxPublicKey(member.publicKey), p, orgKeyContext(orgId, member.id));
}

export function openOrgKey(pair: BoxKeyPair, orgId: string, memberId: string, sealed: string): { raw: Uint8Array; epoch: number } {
  const p = openSealedJson<OrgKeyPayload>(pair, sealed, orgKeyContext(orgId, memberId));
  const raw = fromBase64Url(String(p.key ?? ""));
  if (p.orgId !== orgId || raw.length !== 32) throw new DecryptError("This organisation key is damaged.");
  return { raw, epoch: Number(p.epoch) || 0 };
}

// ---------------------------------------------------------------- tags

const HEX_TAG = /^[0-9a-f]{64}$/;

export async function orgMemberTag(raw: Uint8Array, orgId: string, m: OrgMember): Promise<string> {
  const key = await hkdf(raw, "sigil:org:member-tag");
  return toHex(hmac(sha256, key, utf8(`sigil-org-member:v1:${orgId}:${m.id}:${m.kind}:${m.publicKey}:${m.role}:${m.owner ?? ""}`)));
}

export async function verifyOrgMemberTag(raw: Uint8Array, orgId: string, m: OrgMember, tag: string): Promise<boolean> {
  if (!HEX_TAG.test(tag) || !isBoxPublicKey(m.publicKey) || !isOrgRole(m.role)) return false;
  return equalBytes(utf8(await orgMemberTag(raw, orgId, m)), utf8(tag));
}

/** Members whose tag does not check out. A device seals nothing while this list is not empty. */
export async function untrustedOrgMembers(raw: Uint8Array, orgId: string, members: (OrgMember & { tag: string })[]): Promise<string[]> {
  const bad: string[] = [];
  for (const m of members) if (!(await verifyOrgMemberTag(raw, orgId, m, m.tag))) bad.push(m.id);
  return bad;
}

export async function orgAccessTag(raw: Uint8Array, orgId: string, folderId: string, access: OrgFolderAccess): Promise<string> {
  const key = await hkdf(raw, "sigil:org:access-tag");
  return toHex(hmac(sha256, key, utf8(`sigil-org-access:v1:${orgId}:${folderId}:${orgAccessText(access)}`)));
}

export async function verifyOrgAccessTag(raw: Uint8Array, orgId: string, folderId: string, access: OrgFolderAccess, tag: string): Promise<boolean> {
  if (!HEX_TAG.test(tag) || !isOrgAccess(access)) return false;
  return equalBytes(utf8(await orgAccessTag(raw, orgId, folderId, access)), utf8(tag));
}

/** All fleets of an organisation as one line of text: what their tag is made over. Ids are sorted, so the order they are kept in says nothing. */
export function orgFleetsText(fleets: readonly OrgFleetShape[]): string {
  return [...fleets]
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .map((f) => `${f.id}=${[...f.agents].sort().join(",")}/${[...f.folders].sort().join(",")}`)
    .join(";");
}

/** One tag over every fleet at once, so a fleet left out is noticed like one that was changed. */
export async function orgFleetsTag(raw: Uint8Array, orgId: string, fleets: readonly OrgFleetShape[]): Promise<string> {
  const key = await hkdf(raw, "sigil:org:fleets-tag");
  return toHex(hmac(sha256, key, utf8(`sigil-org-fleets:v1:${orgId}:${orgFleetsText(fleets)}`)));
}

/** An organisation that never had a fleet has no tag. One that has fleets, or had them, does. */
export async function verifyOrgFleetsTag(raw: Uint8Array, orgId: string, fleets: readonly OrgFleetShape[], tag: string | null): Promise<boolean> {
  if (tag === null) return fleets.length === 0;
  if (!HEX_TAG.test(tag)) return false;
  return equalBytes(utf8(await orgFleetsTag(raw, orgId, fleets)), utf8(tag));
}

/** A fleet's name under the organisation key, like the members' names. */
export async function encryptOrgFleetMeta(raw: Uint8Array, fleetId: string, name: string): Promise<string> {
  return encryptJson(await importKey(raw), { name: name.trim().slice(0, 80) || "Fleet" }, AAD.orgFleetMeta(fleetId));
}

export async function openOrgFleetMeta(raw: Uint8Array, fleetId: string, envelope: string): Promise<string> {
  const v = await decryptJson<{ name: string }>(await importKey(raw), envelope, AAD.orgFleetMeta(fleetId));
  return String(v.name ?? "Fleet").slice(0, 80);
}

export interface SealedOrgMember {
  id: string;
  sealedKey: string;
  tag: string;
}

export async function sealForOrgMember(raw: Uint8Array, orgId: string, epoch: number, m: OrgMember): Promise<SealedOrgMember> {
  return { id: m.id, sealedKey: sealOrgKey(m, orgId, epoch, raw), tag: await orgMemberTag(raw, orgId, m) };
}

export interface NewOrg {
  raw: Uint8Array;
  meta: string;
  owner: SealedOrgMember;
}

export async function createOrg(orgId: string, meta: OrgMeta, owner: OrgMember): Promise<NewOrg> {
  if (owner.role !== "owner" || owner.kind !== "vault" || owner.owner !== null) throw new Error("An organisation is made by a vault, as its owner.");
  const raw = randomBytes(32);
  return { raw, meta: await encryptOrgMeta(raw, orgId, meta), owner: await sealForOrgMember(raw, orgId, 1, owner) };
}

// ---------------------------------------------------------------- folders

interface OrgFolderKeyPayload {
  v: 1;
  orgId: string;
  folderId: string;
  epoch: number;
  key: string;
}

const folderKeyContext = (orgId: string, folderId: string, memberId: string) => `org-folder-key:${orgId}:${folderId}:${memberId}`;

export function sealOrgFolderKey(member: Pick<OrgMember, "id" | "publicKey">, orgId: string, folderId: string, epoch: number, raw: Uint8Array): string {
  const p: OrgFolderKeyPayload = { v: 1, orgId, folderId, epoch, key: toBase64Url(raw) };
  return sealJson(decodeBoxPublicKey(member.publicKey), p, folderKeyContext(orgId, folderId, member.id));
}

export function openOrgFolderKey(pair: BoxKeyPair, orgId: string, folderId: string, memberId: string, sealed: string): { raw: Uint8Array; epoch: number } {
  const p = openSealedJson<OrgFolderKeyPayload>(pair, sealed, folderKeyContext(orgId, folderId, memberId));
  const raw = fromBase64Url(String(p.key ?? ""));
  if (p.orgId !== orgId || p.folderId !== folderId || raw.length !== 32) throw new DecryptError("This folder key is damaged.");
  return { raw, epoch: Number(p.epoch) || 0 };
}

export async function encryptOrgFolderMeta(raw: Uint8Array, folderId: string, name: string): Promise<string> {
  return encryptJson(await importKey(raw), { name: name.trim().slice(0, 120) || "Untitled" }, AAD.orgFolderMeta(folderId));
}

/** A folder of an organisation opened with its key: shaped like a folder, so memories in it use the same encryption. */
export async function openOrgFolder(folderId: string, metaEnvelope: string, raw: Uint8Array): Promise<OpenFolder> {
  const key = await importKey(raw);
  const meta = await decryptJson<{ name: string }>(key, metaEnvelope, AAD.orgFolderMeta(folderId));
  return { id: folderId, name: String(meta.name ?? "Untitled").slice(0, 120), key, raw };
}

export interface OrgFolderKeys {
  raw: Uint8Array;
  meta: string;
  keys: { memberId: string; sealedKey: string }[];
}

/** A new folder: its key, its name under that key, and the key sealed to each member who may read it. */
export function newOrgFolder(orgId: string, folderId: string, name: string, holders: Pick<OrgMember, "id" | "publicKey">[]): Promise<OrgFolderKeys> {
  return sealOrgFolder(orgId, folderId, name, 1, randomBytes(32), holders);
}

async function sealOrgFolder(orgId: string, folderId: string, name: string, epoch: number, raw: Uint8Array, holders: Pick<OrgMember, "id" | "publicKey">[]): Promise<OrgFolderKeys> {
  return {
    raw,
    meta: await encryptOrgFolderMeta(raw, folderId, name),
    keys: holders.map((m) => ({ memberId: m.id, sealedKey: sealOrgFolderKey(m, orgId, folderId, epoch, raw) })),
  };
}

export interface OrgFolderRotation extends OrgFolderKeys {
  id: string;
  epoch: number;
  memories: StoredMemory[];
}

/**
 * Gives a folder a new key on an admin's device: its name and every memory
 * encrypted again, and the key sealed to each member who keeps the folder.
 */
export async function rotateOrgFolder(orgId: string, folder: Pick<OpenFolder, "id" | "name">, epoch: number, memories: Memory[], holders: Pick<OrgMember, "id" | "publicKey">[]): Promise<OrgFolderRotation> {
  const raw = randomBytes(32);
  const next = { id: folder.id, key: await importKey(raw) };
  const stored: StoredMemory[] = [];
  for (const m of memories) {
    if (m.folderId !== folder.id) throw new Error("A memory from elsewhere was passed to the new key.");
    stored.push(await encryptMemory(next, m));
  }
  return { id: folder.id, epoch, memories: stored, ...(await sealOrgFolder(orgId, folder.id, folder.name, epoch, raw, holders)) };
}

export interface OrgRotation {
  raw: Uint8Array;
  epoch: number;
  meta: string;
  members: (SealedOrgMember & { label: string })[];
  /** People and agents who were removed: their names stay readable in the read log, under the new key. */
  former: { id: string; label: string }[];
  access: { folderId: string; accessTag: string }[];
}

/**
 * Gives the organisation a new key after someone was removed: its name, every
 * member's name and tag, every folder rule's tag, all made again, and the key
 * sealed to each member who stays. The fleets' names and tag are made under the
 * new key too, with what changes about them (encryptOrgFleetMeta, orgFleetsTag).
 */
export async function rotateOrg(
  orgId: string,
  epoch: number,
  meta: OrgMeta,
  stay: (OrgMember & { label: string })[],
  former: { id: string; label: string }[],
  folders: { id: string; access: OrgFolderAccess }[],
): Promise<OrgRotation> {
  const raw = randomBytes(32);
  const members: OrgRotation["members"] = [];
  for (const m of stay) members.push({ ...(await sealForOrgMember(raw, orgId, epoch, m)), label: await sealOrgLabel(raw, orgId, m.id, m.label) });
  const gone: OrgRotation["former"] = [];
  for (const f of former) gone.push({ id: f.id, label: await sealOrgLabel(raw, orgId, f.id, f.label) });
  const access: OrgRotation["access"] = [];
  for (const f of folders) access.push({ folderId: f.id, accessTag: await orgAccessTag(raw, orgId, f.id, f.access) });
  return { raw, epoch, meta: await encryptOrgMeta(raw, orgId, meta), members, former: gone, access };
}

// ---------------------------------------------------------------- the organisation's read log

/**
 * What an entry of an organisation's read log records.
 *
 *   index     a member listed a folder: the titles of its memories were served
 *   read      a member opened one memory: its full text was served
 *   rekey     an admin's device fetched a folder to encrypt it again under a new key
 *   rekeyed   a folder was given its new key
 *   wrote     memories were added or changed
 *   deleted   memories were deleted
 *   created, invited, joined, left, removed, role, folder, access, folder-deleted
 *             the organisation itself changed
 *   fleet, fleet-deleted, budget, paused, resumed
 *             a fleet was made, changed or deleted, a budget set, an agent or a
 *             fleet stopped or let go on
 *   handoff   an agent handed a task to another agent of its fleet
 *   received  the node gave the sealed task to the receiving agent, or to its owner
 *   accepted, declined
 *             the receiving agent's answer
 *   refused   an agent asked for something its budget or a pause does not allow,
 *             and was served nothing
 *   request   an owner or admin opened a request about a person's data
 *   searched  they fetched a whole folder to search it in their browser
 *   exported, erased
 *             the request was answered, with its receipt
 *   cleared   sealed tasks that named erased memories were deleted
 *   withdrawn, forgot
 *             the request was closed unanswered; the name kept with it was deleted
 *   told      live memory: an agent was told that something changed in a folder, without its content
 *   woken     live memory: a change here, or a task, woke an agent; the subject is the wake
 */
export const ORG_LOG_STEPS = [
  "index", "read", "rekey", "rekeyed", "wrote", "deleted", "created", "invited", "joined", "left", "removed", "role", "folder", "access", "folder-deleted",
  "fleet", "fleet-deleted", "budget", "paused", "resumed", "handoff", "received", "accepted", "declined", "refused",
  "request", "searched", "exported", "erased", "cleared", "withdrawn", "forgot",
  "told", "woken",
] as const;
export type OrgLogStep = (typeof ORG_LOG_STEPS)[number];
/** The steps in which the node served content to someone. */
export const ORG_READ_STEPS: readonly OrgLogStep[] = ["index", "read", "rekey", "received", "searched"];

export interface OrgLogFields {
  id: string;
  orgId: string;
  /** The member who did it. */
  memberId: string;
  /** Whether that member is a person's vault or an agent. */
  actor: OrgMemberKind;
  step: OrgLogStep;
  folderId: string | null;
  /**
   * For a read of one memory, that memory. For a change of people, the member
   * it is about. For a handoff, its id and the other agent, joined by a dot.
   * For a refusal, whose budget or pause it was. For an answered request, its
   * id and the hash of its receipt, joined by a dot.
   */
  subject: string | null;
  count: number;
  at: string;
  /** 32 random bytes as hex. Without it the leaf cannot be linked to the entry. */
  salt: string;
  /** The fleet the agent was in when it did this, or the fleet the step is about. */
  fleetId?: string | null;
}

/** The exact bytes that go into the leaf of an entry. Anyone holding the entry and its salt can recompute it. */
export function orgLogLeafData(e: OrgLogFields): string {
  // Lines about a fleet carry it in the leaf. Lines without one keep the first form, so every leaf sealed before fleets still checks.
  if (e.fleetId) return ["sigil-org-read-v2", e.orgId, e.id, e.memberId, e.actor, e.step, e.folderId ?? "", e.subject ?? "", String(e.count), e.at, e.fleetId, e.salt].join("\n");
  return ["sigil-org-read-v1", e.orgId, e.id, e.memberId, e.actor, e.step, e.folderId ?? "", e.subject ?? "", String(e.count), e.at, e.salt].join("\n");
}

/** The leaf as it stands in the hour's seal, next to the leaves of every vault's own read log. */
export function orgLogLeaf(e: OrgLogFields): string {
  return hex32(leafHash(orgLogLeafData(e)));
}
