// Organisations through the real router, with five vaults and an agent: an
// owner makes one, invites people by vault code and gives each a role, a
// member adds an agent of her own, folders carry a rule per role, and the node
// serves each member only what the role opens. Every listing and every memory
// served is a line in the organisation's read log, sealed with the hour and
// checked on the reader's device. Removing someone, lowering a role or
// narrowing a rule gives the folders they lose a new key, or nothing changes.

import { beforeEach, describe, expect, it } from "vitest";
import {
  agentBoxPair,
  buildMemory,
  decryptHead,
  decryptMemory,
  encodeBoxPublicKey,
  encryptMemory,
  newBoxKeyPair,
  openOrgFolder,
  openOrgFolderKey,
  openOrgKey,
  openOrgMeta,
  orgLogLeaf,
  type OpenFolder,
  type OrgFolderAccess,
  type StoredMemory,
} from "@sigil/core";
import { count, dumpDb, harness, readerFor, signedUp, type Harness } from "./helpers";
import * as ops from "../src/vault/ops";
import * as agents from "../src/vault/agentOps";
import * as orgs from "../src/vault/orgOps";
import { sealPending } from "../src/server/seal";
import type { VaultReader } from "../../connector/src/reader";

const CANARY = "CANARY-org-plaintext-9e2b";

const STAFF: OrgFolderAccess = { member: "write", reader: "none", agent: "none" };
const OPEN: OrgFolderAccess = { member: "write", reader: "read", agent: "read" };
const BOARD: OrgFolderAccess = { member: "none", reader: "none", agent: "none" };

type Person = Awaited<ReturnType<typeof signedUp>>;

let h: Harness;
beforeEach(() => {
  h = harness();
});

const load = (p: Person) => ops.loadVault(p.b.api, p.vault);
const orgOf = async (p: Person) => (await load(p)).orgs[0];
const code = (p: Person) => ops.vaultCode(p.data)!.code;

/** What an agent does with its app key, as any client of the connector API would: open the keys sealed to it, list, read, write. */
function agentSide(reader: VaultReader) {
  const pair = agentBoxPair(reader.appSecret);
  const mine = async () => (await reader.request<{ orgs: orgs.ServerOrg[] }>("GET", "orgs")).orgs;
  const folder = async (o: orgs.ServerOrg, folderId: string): Promise<OpenFolder> => {
    const f = o.folders.find((x) => x.id === folderId)!;
    return openOrgFolder(f.id, f.meta, openOrgFolderKey(pair, o.id, f.id, o.me.id, f.sealedKey!).raw);
  };
  return {
    mine,
    async name(o: orgs.ServerOrg) {
      return (await openOrgMeta(openOrgKey(pair, o.id, o.me.id, o.me.sealedKey).raw, o.id, o.meta)).name;
    },
    async titles(o: orgs.ServerOrg, folderId: string) {
      const f = await folder(o, folderId);
      const r = await reader.request<{ memories: { id: string; head: string }[] }>("GET", `orgs/${o.id}/folders/${folderId}/index`);
      return Promise.all(r.memories.map(async (m) => ({ id: m.id, title: (await decryptHead(f, m)).title })));
    },
    async read(o: orgs.ServerOrg, folderId: string, id: string) {
      const f = await folder(o, folderId);
      const r = await reader.request<{ found: StoredMemory[] }>("POST", `orgs/${o.id}/folders/${folderId}/read`, { ids: [id] });
      return decryptMemory(f, r.found[0]);
    },
    async write(o: orgs.ServerOrg, folderId: string, title: string, body: string) {
      const f = await folder(o, folderId);
      const m = buildMemory({ title, body, source: { kind: "agent", ref: "cursor" } }, folderId);
      await reader.request("POST", `orgs/${o.id}/folders/${folderId}/memories`, { memories: [await encryptMemory(f, m)] });
      return m.id;
    },
  };
}

/**
 * Northwind: Sam owns it, Ada is an admin, Mia a member with an agent, Rob
 * read-only. Three folders: Staff (members write), Open (members write,
 * read-only members and agents read) and Board (owner and admins only).
 */
async function northwind() {
  const sam = await signedUp(h);
  const ada = await signedUp(h);
  const mia = await signedUp(h);
  const rob = await signedUp(h);
  const orgId = await orgs.createOrg(sam.b.api, sam.data, `Northwind ${CANARY}`, "Sam", "Paper and ink.");
  let org = await orgOf(sam);
  await orgs.invitePerson(sam.b.api, org, code(ada), "Ada", "admin");
  await orgs.invitePerson(sam.b.api, org, code(mia), `Mia ${CANARY}`, "member");
  await orgs.invitePerson(sam.b.api, org, code(rob), "Rob", "reader");
  for (const p of [ada, mia, rob]) await orgs.acceptOrg(p.b.api, orgId);
  org = await orgOf(sam);
  const staff = await orgs.createFolder(sam.b.api, org, `Staff ${CANARY}`, STAFF);
  org = await orgOf(sam);
  const open = await orgs.createFolder(sam.b.api, org, "Open", OPEN);
  org = await orgOf(sam);
  const board = await orgs.createFolder(sam.b.api, org, "Board", BOARD);
  org = await orgOf(sam);
  const handbook = await orgs.saveMemory(sam.b.api, org, open, { title: "Handbook", body: `Be kind. ${CANARY}` });
  const salaries = await orgs.saveMemory(sam.b.api, org, staff, { title: `Salaries ${CANARY}`, body: `Everyone the same. ${CANARY}` });
  const minutes = await orgs.saveMemory(sam.b.api, org, board, { title: "Minutes", body: `Sell the press. ${CANARY}` });
  // Mia's agent, made in her own vault and added by her.
  const made = await agents.createAgent(mia.b.api, mia.vault, { name: "Cursor", kind: "cursor", read: [], write: [], rules: { remember: true, recall: true, forget: false, handoff: true } });
  const miaData = await load(mia);
  await orgs.addAgent(mia.b.api, mia.vault, miaData.orgs[0], miaData.apps.find((a) => a.id === made.appId)!);
  const reader = readerFor(h, made.appKey);
  const id = async (p: Person) => (await orgOf(p)).me.id;
  return { sam, ada, mia, rob, orgId, staff, open, board, handbook, salaries, minutes, made, reader, agent: agentSide(reader), id };
}

const names = (o: orgs.OrgView) => o.folders.map((f) => f.name.replace(` ${CANARY}`, "")).sort();
const steps = (log: orgs.OrgLog) => log.entries.map((e) => e.step);

describe("an organisation", () => {
  it("answers 401 to anyone signed out and 403 to a vault that is not a member, on every route", async () => {
    const t = await northwind();
    const routes: [string, string, unknown?][] = [
      ["GET", "orgs"],
      ["POST", "orgs", {}],
      ["POST", `orgs/${t.orgId}/members`, {}],
      ["POST", `orgs/${t.orgId}/accept`],
      ["POST", `orgs/${t.orgId}/leave`, {}],
      ["DELETE", `orgs/${t.orgId}`],
      ["POST", `orgs/${t.orgId}/folders`, {}],
      ["DELETE", `orgs/${t.orgId}/folders/${t.open}`],
      ["POST", `orgs/${t.orgId}/change`, {}],
      ["GET", `orgs/${t.orgId}/folders/${t.open}/index`],
      ["POST", `orgs/${t.orgId}/folders/${t.open}/read`, { ids: [t.handbook.id] }],
      ["PUT", `orgs/${t.orgId}/folders/${t.open}/memories`, {}],
      ["POST", `orgs/${t.orgId}/folders/${t.open}/memories/delete`, {}],
      ["GET", `orgs/${t.orgId}/log`],
      ["GET", `orgs/${t.orgId}/log/entry-0000000001/proof`],
    ];
    for (const [method, path, body] of routes) {
      const res = await h.raw(method, path, { body, headers: { origin: "http://localhost:3000", "content-type": "application/json" } });
      expect([method, path, res.status]).toEqual([method, path, 401]);
    }
    for (const path of ["orgs", `orgs/${t.orgId}/folders/${t.open}/index`]) {
      const res = await h.raw("GET", `connector/v1/${path}`);
      expect([path, res.status]).toEqual([path, 401]);
    }
    const before = count(h.db, "SELECT COUNT(*) AS n FROM org_log");
    const eve = await signedUp(h);
    await expect(eve.b.api.get(`orgs/${t.orgId}/folders/${t.open}/index`)).rejects.toMatchObject({ status: 403, code: "not_member" });
    await expect(eve.b.api.post(`orgs/${t.orgId}/folders/${t.open}/read`, { ids: [t.handbook.id] })).rejects.toMatchObject({ status: 403, code: "not_member" });
    await expect(eve.b.api.get(`orgs/${t.orgId}/log`)).rejects.toMatchObject({ status: 403, code: "not_member" });
    await expect(eve.b.api.del(`orgs/${t.orgId}`)).rejects.toMatchObject({ status: 403 });
    await expect(eve.b.api.get("orgs/org-nowhere-0001/log")).rejects.toMatchObject({ status: 404, code: "no_org" });
    expect((await load(eve)).orgs).toEqual([]);
    // Nothing was served, so nothing was logged.
    expect(count(h.db, "SELECT COUNT(*) AS n FROM org_log")).toBe(before);
  });

  it("is made in the browser: names, memories and keys reach the node only encrypted or sealed", async () => {
    const t = await northwind();
    const org = await orgOf(t.sam);
    expect(org).toMatchObject({ name: `Northwind ${CANARY}`, about: "Paper and ink.", epoch: 1, untrusted: [] });
    expect(org.members.map((m) => [m.label.replace(` ${CANARY}`, ""), m.kind, m.role, m.trusted])).toEqual([
      ["Sam", "vault", "owner", true],
      ["Ada", "vault", "admin", true],
      ["Mia", "vault", "member", true],
      ["Rob", "vault", "reader", true],
      ["Cursor", "agent", "agent", true],
    ]);
    expect(org.members[4].owner).toBe(org.members[2].id);
    expect(org.folders.every((f) => f.ruleTrusted && f.folder)).toBe(true);
    expect(dumpDb(h.db) + h.sent.join("\n")).not.toContain(CANARY);
    // The vault payload carries the shape and sealed keys only: no head and no body of any memory.
    const raw = JSON.stringify(await t.sam.b.api.get("orgs"));
    for (const row of h.db.prepare("SELECT head, body FROM org_memories").all() as { head: string; body: string }[]) {
      expect(raw).not.toContain(row.head);
      expect(raw).not.toContain(row.body);
    }
  });

  it("serves an invited person nothing until they accept, and lets them decline", async () => {
    const sam = await signedUp(h);
    const zoe = await signedUp(h);
    const orgId = await orgs.createOrg(sam.b.api, sam.data, "Northwind", "Sam");
    const folder = await orgs.createFolder(sam.b.api, await orgOf(sam), "Open", OPEN);
    await orgs.invitePerson(sam.b.api, await orgOf(sam), code(zoe), "Zoe", "member");
    let hers = await orgOf(zoe);
    expect(hers).toMatchObject({ name: "Northwind", folders: [] });
    expect(hers.me).toMatchObject({ role: "member", acceptedAt: null });
    await expect(zoe.b.api.get(`orgs/${orgId}/folders/${folder}/index`)).rejects.toMatchObject({ status: 403, code: "not_accepted" });
    await expect(zoe.b.api.get(`orgs/${orgId}/log`)).rejects.toMatchObject({ status: 403, code: "not_accepted" });
    await orgs.acceptOrg(zoe.b.api, orgId);
    hers = await orgOf(zoe);
    expect(names(hers)).toEqual(["Open"]);
    // She declines after all: she is out, and named in the log as someone who left.
    await orgs.leaveOrg(zoe.b.api, orgId);
    expect((await load(zoe)).orgs).toEqual([]);
    const org = await orgOf(sam);
    expect(org.former.map((f) => f.label)).toEqual(["Zoe"]);
    expect(org.folders[0].rekeyDue).not.toBeNull();
    // The same vault can be invited again, as a new member.
    await orgs.invitePerson(sam.b.api, org, code(zoe), "Zoe", "reader");
    expect((await orgOf(zoe)).me.role).toBe("reader");
    // A code no vault on this node has is refused.
    await expect(orgs.invitePerson(sam.b.api, await orgOf(sam), `sigil_vault.${encodeBoxPublicKey(newBoxKeyPair().publicKey)}.xxxxxx`, "Nobody", "member")).rejects.toThrow("damaged");
  });
});

describe("roles and folder rules", () => {
  it("shows each member only the folders their role opens, with a sealed key for exactly those", async () => {
    const t = await northwind();
    expect(names(await orgOf(t.sam))).toEqual(["Board", "Open", "Staff"]);
    expect(names(await orgOf(t.ada))).toEqual(["Board", "Open", "Staff"]);
    expect(names(await orgOf(t.mia))).toEqual(["Open", "Staff"]);
    expect(names(await orgOf(t.rob))).toEqual(["Open"]);
    const mine = await t.agent.mine();
    expect(mine).toHaveLength(1);
    expect(await t.agent.name(mine[0])).toBe(`Northwind ${CANARY}`);
    expect(mine[0].folders.map((f) => [f.id, f.mine])).toEqual([[t.open, "read"]]);
    // A key row exists for a member if and only if the role may read the folder.
    const held = (folder: string) => count(h.db, "SELECT COUNT(*) AS n FROM org_folder_keys WHERE folder_id = ?", folder);
    expect([held(t.staff), held(t.open), held(t.board)]).toEqual([3, 5, 2]);
    expect((await orgOf(t.mia)).folders.map((f) => [f.name.replace(` ${CANARY}`, ""), f.mine]).sort()).toEqual([
      ["Open", "write"],
      ["Staff", "write"],
    ]);
    expect((await orgOf(t.rob)).folders.map((f) => f.mine)).toEqual(["read"]);
  });

  it("refuses what a role forbids with a 403, for people and for the agent", async () => {
    const t = await northwind();
    const mia = await orgOf(t.mia);
    const rob = await orgOf(t.rob);
    const ada = await orgOf(t.ada);
    const role = { status: 403, code: "role" };
    // Read-only: reads the open folder, writes nowhere, and the staff and board folders are closed.
    expect((await orgs.folderIndex(t.rob.b.api, rob, t.open)).map((m) => m.title)).toEqual(["Handbook"]);
    await expect(orgs.saveMemory(t.rob.b.api, rob, t.open, { title: "x", body: "y" })).rejects.toThrow("does not write");
    const stored = await encryptMemory(rob.folders[0].folder!, buildMemory({ title: "x", body: "y" }, t.open));
    await expect(t.rob.b.api.put(`orgs/${t.orgId}/folders/${t.open}/memories`, { memories: [stored] })).rejects.toMatchObject(role);
    await expect(t.rob.b.api.post(`orgs/${t.orgId}/folders/${t.open}/memories/delete`, { ids: [t.handbook.id] })).rejects.toMatchObject(role);
    await expect(t.rob.b.api.get(`orgs/${t.orgId}/folders/${t.staff}/index`)).rejects.toMatchObject(role);
    await expect(t.rob.b.api.post(`orgs/${t.orgId}/folders/${t.staff}/read`, { ids: [t.salaries.id] })).rejects.toMatchObject(role);
    await expect(t.mia.b.api.post(`orgs/${t.orgId}/folders/${t.board}/read`, { ids: [t.minutes.id] })).rejects.toMatchObject(role);
    // A memory asked for through a folder it is not in is not served.
    expect(await t.rob.b.api.post(`orgs/${t.orgId}/folders/${t.open}/read`, { ids: [t.salaries.id] })).toEqual({ found: [], missing: [t.salaries.id] });
    // A member does not run the organisation.
    const zoe = await signedUp(h);
    await expect(orgs.invitePerson(t.mia.b.api, mia, code(zoe), "Zoe", "reader")).rejects.toMatchObject(role);
    await expect(orgs.createFolder(t.mia.b.api, mia, "Mine", OPEN)).rejects.toMatchObject(role);
    await expect(t.mia.b.api.del(`orgs/${t.orgId}/folders/${t.open}`)).rejects.toMatchObject(role);
    await expect(orgs.change(t.mia.b.api, mia, { roles: [{ id: rob.me.id, role: "member" }] })).rejects.toMatchObject(role);
    await expect(t.mia.b.api.post(`orgs/${t.orgId}/folders/${t.open}/read`, { purpose: "rekey" })).rejects.toMatchObject(role);
    // An admin runs people and folders, but only the owner names, unnames or removes an admin, and deletes the organisation.
    await expect(orgs.invitePerson(t.ada.b.api, ada, code(zoe), "Zoe", "admin")).rejects.toMatchObject(role);
    await expect(orgs.change(t.ada.b.api, ada, { roles: [{ id: mia.me.id, role: "admin" }] })).rejects.toMatchObject(role);
    await orgs.change(t.sam.b.api, await orgOf(t.sam), { roles: [{ id: mia.me.id, role: "admin" }] });
    await expect(orgs.change(t.ada.b.api, await orgOf(t.ada), { remove: [mia.me.id] })).rejects.toMatchObject(role);
    await expect(orgs.change(t.ada.b.api, await orgOf(t.ada), { roles: [{ id: mia.me.id, role: "member" }] })).rejects.toMatchObject(role);
    await expect(orgs.deleteOrg(t.ada.b.api, t.orgId)).rejects.toMatchObject(role);
    await expect(orgs.change(t.ada.b.api, await orgOf(t.ada), { remove: [(await orgOf(t.sam)).me.id] })).rejects.toMatchObject({ status: 400, code: "owner" });
    await expect(orgs.leaveOrg(t.sam.b.api, t.orgId)).rejects.toMatchObject({ status: 400, code: "owner" });
    await orgs.invitePerson(t.ada.b.api, await orgOf(t.ada), code(zoe), "Zoe", "reader");
    // The agent reads the open folder and nothing else, and does not write where agents only read.
    const [o] = await t.agent.mine();
    expect((await t.agent.titles(o, t.open)).map((m) => m.title)).toEqual(["Handbook"]);
    expect((await t.agent.read(o, t.open, t.handbook.id)).body).toBe(`Be kind. ${CANARY}`);
    await expect(t.reader.request("GET", `orgs/${t.orgId}/folders/${t.staff}/index`)).rejects.toMatchObject(role);
    await expect(t.reader.request("POST", `orgs/${t.orgId}/folders/${t.staff}/read`, { ids: [t.salaries.id] })).rejects.toMatchObject(role);
    await expect(t.agent.write(o, t.open, "x", "y")).rejects.toMatchObject(role);
    expect(dumpDb(h.db) + h.sent.join("\n")).not.toContain(CANARY);
  });

  it("lets an agent write where the folder allows agents to, and never more than its own vault may", async () => {
    const t = await northwind();
    // The open folder lets agents write: Mia's agent writes, because Mia writes there.
    await orgs.change(t.sam.b.api, await orgOf(t.sam), { access: [{ folderId: t.open, access: { member: "write", reader: "read", agent: "write" } }] });
    let [o] = await t.agent.mine();
    expect(o.folders.map((f) => f.mine)).toEqual(["write"]);
    const id = await t.agent.write(o, t.open, "Checklist", `Ship notes. ${CANARY}`);
    const sam = await orgOf(t.sam);
    expect((await orgs.readMemory(t.sam.b.api, sam, t.open, id)).source).toEqual({ kind: "agent", ref: "cursor" });
    // Members now only read it: her agent reads too, whatever the folder says about agents.
    await orgs.change(t.sam.b.api, sam, { access: [{ folderId: t.open, access: { member: "read", reader: "read", agent: "write" } }] });
    [o] = await t.agent.mine();
    expect(o.folders.map((f) => f.mine)).toEqual(["read"]);
    await expect(t.agent.write(o, t.open, "x", "y")).rejects.toMatchObject({ status: 403, code: "role" });
    // An agent with recall switched off in its vault does not read here either.
    const mia = await load(t.mia);
    const app = mia.apps.find((a) => a.id === t.made.appId)!;
    await agents.updateAgent(t.mia.b.api, t.mia.vault, app, mia.agents[0], mia.folders.filter((f) => f.id === mia.agents[0].homeFolderId), new Set(), { remember: true, recall: false, forget: false, handoff: true });
    await expect(t.reader.request("GET", "orgs")).rejects.toMatchObject({ status: 403, code: "recall_off" });
    // A revoked agent key opens nothing.
    await ops.revokeApp(t.mia.b.api, t.made.appId);
    await expect(t.reader.request("GET", `orgs/${t.orgId}/folders/${t.open}/index`)).rejects.toMatchObject({ status: 401 });
  });

  it("refuses an agent that is not the member's own, and a person added as an agent", async () => {
    const t = await northwind();
    const rob = await orgOf(t.rob);
    const mia = await load(t.mia);
    const app = mia.apps.find((a) => a.id === t.made.appId)!;
    // Rob cannot add Mia's agent: his vault key does not open its secret, and the node does not find it in his vault.
    await expect(orgs.addAgent(t.rob.b.api, t.rob.vault, rob, app)).rejects.toThrow();
    const body = { id: "member-planted-01", kind: "agent", publicKey: encodeBoxPublicKey(newBoxKeyPair().publicKey), role: "agent", sealedKey: rob.me.sealedKey, tag: "0".repeat(64), label: (h.db.prepare("SELECT label FROM org_members LIMIT 1").get() as { label: string }).label, appId: t.made.appId, folderKeys: [] };
    await expect(t.rob.b.api.post(`orgs/${t.orgId}/members`, body)).rejects.toMatchObject({ status: 404, code: "no_agent" });
    await expect(t.mia.b.api.post(`orgs/${t.orgId}/members`, { ...body, role: "admin" })).rejects.toMatchObject({ status: 400 });
    await expect(t.mia.b.api.post(`orgs/${t.orgId}/members`, { ...body, publicKey: body.publicKey })).rejects.toMatchObject({ status: 400 });
    // Adding the same agent twice is refused.
    await expect(orgs.addAgent(t.mia.b.api, t.mia.vault, mia.orgs[0], app)).rejects.toMatchObject({ status: 409, code: "already_member" });
  });
});

describe("the organisation's read log", () => {
  it("has a line for every listing and every memory served, to a person or an agent, with who it was", async () => {
    const t = await northwind();
    const [mia, rob, bot] = [await t.id(t.mia), await t.id(t.rob), (await t.agent.mine())[0].me.id];
    const reads = () => (h.db.prepare("SELECT member_id, actor, step, folder_id, subject, count FROM org_log WHERE step IN ('index', 'read') ORDER BY rowid").all() as Record<string, unknown>[]).map((r) => Object.values(r));
    expect(reads()).toEqual([]);
    // Opening the vault is not a read: nothing of a folder comes with it.
    await load(t.mia);
    await t.agent.mine();
    expect(reads()).toEqual([]);
    const miaOrg = await orgOf(t.mia);
    await orgs.folderIndex(t.mia.b.api, miaOrg, t.staff);
    await orgs.readMemory(t.mia.b.api, miaOrg, t.staff, t.salaries.id);
    await orgs.folderIndex(t.rob.b.api, await orgOf(t.rob), t.open);
    const [o] = await t.agent.mine();
    await t.agent.titles(o, t.open);
    await t.agent.read(o, t.open, t.handbook.id);
    expect(reads()).toEqual([
      [mia, "vault", "index", t.staff, null, 1],
      [mia, "vault", "read", t.staff, t.salaries.id, 1],
      [rob, "vault", "index", t.open, null, 1],
      [bot, "agent", "index", t.open, null, 1],
      [bot, "agent", "read", t.open, t.handbook.id, 1],
    ]);
    // A read that was refused is not a read: nothing was served.
    await expect(t.rob.b.api.post(`orgs/${t.orgId}/folders/${t.staff}/read`, { ids: [t.salaries.id] })).rejects.toMatchObject({ status: 403 });
    expect(reads()).toHaveLength(5);
    // What the agent did is in its owner's own read log too.
    const own = (await ops.loadLog(t.mia.b.api)).entries.filter((e) => e.appId === t.made.appId && e.kind === "space").map((e) => e.memoryId);
    expect(own.sort()).toEqual([`org-index-${t.orgId}`, `org-joined-${t.orgId}`, `org-read-${t.orgId}`].sort());
  });

  it("is shown whole to the owner and admins, filtered by member, and to anyone else only for themselves and their agents", async () => {
    const t = await northwind();
    const [mia, rob, bot] = [await t.id(t.mia), await t.id(t.rob), (await t.agent.mine())[0].me.id];
    await orgs.folderIndex(t.mia.b.api, await orgOf(t.mia), t.staff);
    await orgs.readMemory(t.mia.b.api, await orgOf(t.mia), t.staff, t.salaries.id);
    await orgs.folderIndex(t.rob.b.api, await orgOf(t.rob), t.open);
    const [o] = await t.agent.mine();
    await t.agent.read(o, t.open, t.handbook.id);

    const all = await orgs.loadLog(t.ada.b.api, t.orgId, { reads: true });
    expect(all.all).toBe(true);
    expect(all.entries.map((e) => [e.memberId, e.step])).toEqual([
      [bot, "read"],
      [rob, "index"],
      [mia, "read"],
      [mia, "index"],
    ]);
    expect(steps(await orgs.loadLog(t.sam.b.api, t.orgId, { member: mia, reads: true }))).toEqual(["read", "index"]);
    expect((await orgs.loadLog(t.sam.b.api, t.orgId, { member: bot, reads: true })).entries.map((e) => [e.actor, e.step, e.subject])).toEqual([["agent", "read", t.handbook.id]]);
    // Everything, changes included: making it, invitations, folders, writes.
    const whole = steps(await orgs.loadLog(t.sam.b.api, t.orgId));
    for (const s of ["created", "invited", "joined", "folder", "wrote", "index", "read"]) expect(whole).toContain(s);
    // Mia sees her own lines and her agent's. Rob sees his, and may not ask for anyone else's.
    const hers = await orgs.loadLog(t.mia.b.api, t.orgId, { reads: true });
    expect(hers.all).toBe(false);
    expect(hers.entries.map((e) => e.memberId).sort()).toEqual([bot, mia, mia].sort());
    expect((await orgs.loadLog(t.rob.b.api, t.orgId, { reads: true })).entries.map((e) => e.memberId)).toEqual([rob]);
    await expect(orgs.loadLog(t.rob.b.api, t.orgId, { member: mia })).rejects.toMatchObject({ status: 403, code: "role" });
    const miaEntry = all.entries.find((e) => e.memberId === mia)!;
    await expect(t.rob.b.api.get(`orgs/${t.orgId}/log/${miaEntry.id}/proof`)).rejects.toMatchObject({ status: 404 });
    await expect(t.sam.b.api.get(`orgs/${t.orgId}/log?member=x`)).rejects.toMatchObject({ status: 400 });
  });

  it("is sealed with the hour, next to every other read on the node, and each line checks out in the browser", async () => {
    const t = await northwind();
    await orgs.readMemory(t.mia.b.api, await orgOf(t.mia), t.staff, t.salaries.id);
    const [o] = await t.agent.mine();
    await t.agent.read(o, t.open, t.handbook.id);
    let log = await orgs.loadLog(t.sam.b.api, t.orgId, { reads: true });
    expect(log.entries.map((e) => e.sealed)).toEqual([false, false]);
    expect(await orgs.checkEntry(t.sam.b.api, t.orgId, log.entries[0])).toEqual({ leafMatches: true, inSeal: null, root: null, sealedAt: null, anchorTx: null });

    const made = sealPending(h.db, Date.now() + 2 * 3600_000);
    expect(made).toHaveLength(1);
    // One seal holds the organisation's lines and the vaults' own read logs of the same hour.
    const leaves = (h.db.prepare("SELECT leaf FROM seal_leaves WHERE hour = ?").all(made[0].hour) as { leaf: string }[]).map((r) => r.leaf);
    const orgLeaves = (h.db.prepare("SELECT leaf FROM org_log").all() as { leaf: string }[]).map((r) => r.leaf);
    const ownLeaves = (h.db.prepare("SELECT leaf FROM read_log").all() as { leaf: string }[]).map((r) => r.leaf);
    expect(orgLeaves.length).toBeGreaterThan(10);
    expect(ownLeaves.length).toBeGreaterThan(0);
    expect([...leaves].sort()).toEqual([...ownLeaves, ...orgLeaves].sort());
    expect(count(h.db, "SELECT COUNT(*) AS n FROM org_log WHERE sealed = 0")).toBe(0);

    log = await orgs.loadLog(t.sam.b.api, t.orgId, { reads: true });
    expect(log.entries.map((e) => e.sealed)).toEqual([true, true]);
    for (const e of log.entries) {
      expect(e.leaf).toBe(orgLogLeaf({ ...e, orgId: t.orgId }));
      expect(await orgs.checkEntry(t.sam.b.api, t.orgId, e)).toEqual({ leafMatches: true, inSeal: true, root: made[0].root, sealedAt: made[0].sealedAt, anchorTx: null });
    }
    // Mia checks her own line the same way.
    const hers = (await orgs.loadLog(t.mia.b.api, t.orgId, { reads: true })).entries.find((e) => e.step === "read" && e.actor === "vault")!;
    expect((await orgs.checkEntry(t.mia.b.api, t.orgId, hers)).inSeal).toBe(true);

    // A node that rewrote who read it after the seal is caught: the line no longer gives the sealed leaf.
    h.db.prepare("UPDATE org_log SET member_id = ? WHERE id = ?").run(await t.id(t.rob), hers.id);
    const forged = (await orgs.loadLog(t.sam.b.api, t.orgId, { reads: true })).entries.find((e) => e.id === hers.id)!;
    expect(await orgs.checkEntry(t.sam.b.api, t.orgId, forged)).toMatchObject({ leafMatches: false, inSeal: false });
    // And one that rewrote the leaf as well has a leaf the seal does not hold.
    h.db.prepare("UPDATE org_log SET leaf = ? WHERE id = ?").run(orgLogLeaf({ ...forged, orgId: t.orgId }), hers.id);
    const again = (await orgs.loadLog(t.sam.b.api, t.orgId, { reads: true })).entries.find((e) => e.id === hers.id)!;
    expect(await orgs.checkEntry(t.sam.b.api, t.orgId, again)).toMatchObject({ leafMatches: true, inSeal: null });
    // Lines written after the seal wait for the next hour.
    await orgs.folderIndex(t.sam.b.api, await orgOf(t.sam), t.board);
    expect((await orgs.loadLog(t.sam.b.api, t.orgId, { reads: true })).entries[0]).toMatchObject({ step: "index", sealed: false });
  });
});

describe("removing a member", () => {
  it("gives every folder they could read a new key, encrypts its memories again, and leaves them with a key that opens nothing new", async () => {
    const t = await northwind();
    const miaBefore = await orgOf(t.mia);
    const oldStaff = miaBefore.folders.find((f) => f.id === t.staff)!.folder!;
    const [agentBefore] = await t.agent.mine();
    const before = Object.fromEntries((h.db.prepare("SELECT id, head, body FROM org_memories").all() as { id: string; head: string; body: string }[]).map((m) => [m.id, m]));
    let sam = await orgOf(t.sam);
    const mia = sam.members.find((m) => m.label.startsWith("Mia"))!;
    expect(orgs.changePreview(sam, { remove: [mia.id] }).map((n) => n.replace(` ${CANARY}`, "")).sort()).toEqual(["Open", "Staff"]);
    const r = await orgs.change(t.sam.b.api, sam, { remove: [mia.id] });
    expect(r.rekeyed.map((n) => n.replace(` ${CANARY}`, "")).sort()).toEqual(["Open", "Staff"]);
    expect(r.memories).toBe(2);

    sam = await orgOf(t.sam);
    expect(sam.epoch).toBe(2);
    expect(sam.untrusted).toEqual([]);
    expect(sam.members.map((m) => m.label)).toEqual(["Sam", "Ada", "Rob"]);
    // Mia and her agent stay named, for the read log.
    expect(sam.former.map((f) => [f.label.replace(` ${CANARY}`, ""), f.kind])).toEqual([
      ["Mia", "vault"],
      ["Cursor", "agent"],
    ]);
    expect(sam.folders.map((f) => [f.name.replace(` ${CANARY}`, ""), f.epoch, f.ruleTrusted]).sort()).toEqual([
      ["Board", 1, true],
      ["Open", 2, true],
      ["Staff", 2, true],
    ]);
    // Every memory of the two folders was encrypted again; the board folder, which she never held, was not touched.
    const after = Object.fromEntries((h.db.prepare("SELECT id, head, body FROM org_memories").all() as { id: string; head: string; body: string }[]).map((m) => [m.id, m]));
    for (const id of [t.salaries.id, t.handbook.id]) {
      expect(after[id].head).not.toBe(before[id].head);
      expect(after[id].body).not.toBe(before[id].body);
    }
    expect(after[t.minutes.id]).toEqual(before[t.minutes.id]);
    // Those who stay read on, under the new keys.
    expect((await orgs.readMemory(t.sam.b.api, sam, t.staff, t.salaries.id)).body).toBe(`Everyone the same. ${CANARY}`);
    expect((await orgs.readMemory(t.rob.b.api, await orgOf(t.rob), t.open, t.handbook.id)).body).toBe(`Be kind. ${CANARY}`);

    // Mia is out: the node serves her nothing, and the key she kept opens neither the old memories as they stand now nor a new one.
    expect((await load(t.mia)).orgs).toEqual([]);
    await expect(t.mia.b.api.get(`orgs/${t.orgId}/folders/${t.staff}/index`)).rejects.toMatchObject({ status: 403, code: "not_member" });
    expect((await decryptMemory(oldStaff, { ...before[t.salaries.id], folderId: t.staff })).body).toContain("Everyone the same");
    await expect(decryptMemory(oldStaff, { ...after[t.salaries.id], folderId: t.staff })).rejects.toThrow();
    const fresh = await orgs.saveMemory(t.sam.b.api, sam, t.staff, { title: "Bonus", body: `After she left. ${CANARY}` });
    const stored = h.db.prepare("SELECT head, body FROM org_memories WHERE id = ?").get(fresh.id) as { head: string; body: string };
    await expect(decryptMemory(oldStaff, { id: fresh.id, folderId: t.staff, ...stored })).rejects.toThrow();
    // The old organisation key does not open its name any more either.
    await expect(openOrgMeta(miaBefore.raw!, t.orgId, (h.db.prepare("SELECT meta FROM orgs").get() as { meta: string }).meta)).rejects.toThrow();
    // Her agent went with her.
    expect(await t.agent.mine()).toEqual([]);
    await expect(t.reader.request("GET", `orgs/${t.orgId}/folders/${t.open}/index`)).rejects.toMatchObject({ status: 403, code: "not_member" });
    expect(agentBefore.folders).toHaveLength(1);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM org_folder_keys k JOIN org_members m ON m.id = k.member_id WHERE m.removed_at IS NOT NULL")).toBe(0);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM org_members WHERE removed_at IS NOT NULL AND sealed_key != ''")).toBe(0);

    // The log says what happened, and still names her on her earlier lines.
    const log = await orgs.loadLog(t.sam.b.api, t.orgId);
    expect(steps(log).filter((s) => ["removed", "rekey", "rekeyed"].includes(s)).sort()).toEqual(["rekey", "rekey", "rekeyed", "rekeyed", "removed", "removed"]);
    expect((await orgs.loadLog(t.sam.b.api, t.orgId, { member: mia.id })).entries.length).toBeGreaterThan(0);
    expect(dumpDb(h.db) + h.sent.join("\n")).not.toContain(CANARY);
  });

  it("is refused by the node when it does not come with the new keys, whole", async () => {
    const t = await northwind();
    const sam = await orgOf(t.sam);
    const mia = sam.members.find((m) => m.label.startsWith("Mia"))!;
    const bot = sam.members.find((m) => m.kind === "agent")!;
    const empty = { remove: [] as string[], roles: [], access: [], folders: [], keys: [], org: null };
    const post = (body: unknown) => t.sam.b.api.post(`orgs/${t.orgId}/change`, body);
    // The agents of a removed vault go with it.
    await expect(post({ ...empty, remove: [mia.id] })).rejects.toMatchObject({ status: 400, code: "invalid" });
    // No new folder keys, no new organisation key: nothing changes.
    await expect(post({ ...empty, remove: [mia.id, bot.id] })).rejects.toMatchObject({ status: 409, code: "needs_new_key" });
    // Capture what the browser would send, then send it with a part missing.
    const sent = h.sent.length;
    await expect(orgs.change({ ...t.sam.b.api, post: async (path: string, body?: unknown) => (path.endsWith("/change") ? (h.sent.push(JSON.stringify(body)), undefined as never) : t.sam.b.api.post(path, body)) }, sam, { remove: [mia.id] })).resolves.toBeDefined();
    const full = JSON.parse(h.sent[h.sent.length - 1]) as Record<string, unknown> & { folders: { id: string; memories: unknown[]; keys: { memberId: string }[] }[]; org: { members: unknown[]; former: unknown[] } };
    expect(h.sent.length).toBeGreaterThan(sent);
    expect(full.folders.map((f) => f.id).sort()).toEqual([t.open, t.staff].sort());
    await expect(post({ ...full, folders: full.folders.slice(0, 1) })).rejects.toMatchObject({ status: 409, code: "needs_new_key" });
    await expect(post({ ...full, org: null })).rejects.toMatchObject({ status: 409, code: "needs_new_key" });
    await expect(post({ ...full, folders: full.folders.map((f) => ({ ...f, memories: [] })) })).rejects.toMatchObject({ status: 409, code: "stale" });
    // A new key sealed to the one being removed is refused too.
    const miaKey = h.db.prepare("SELECT sealed_key FROM org_folder_keys WHERE member_id = ? LIMIT 1").get(mia.id) as { sealed_key: string };
    await expect(post({ ...full, folders: full.folders.map((f) => ({ ...f, keys: [...f.keys, { memberId: mia.id, sealedKey: miaKey.sealed_key }] })) })).rejects.toMatchObject({ status: 409, code: "stale" });
    await expect(post({ ...full, org: { ...full.org, members: full.org.members.slice(1) } })).rejects.toMatchObject({ status: 409, code: "stale" });
    await expect(post({ ...full, org: { ...full.org, former: [] } })).rejects.toMatchObject({ status: 409, code: "stale" });
    // Nothing changed through any of it.
    expect((await orgOf(t.sam)).members).toHaveLength(5);
    expect((await orgOf(t.sam)).epoch).toBe(1);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM org_folders WHERE epoch != 1")).toBe(0);
    // Sent whole, it goes through.
    await post(full);
    expect((await orgOf(t.sam)).members.map((m) => m.label)).toEqual(["Sam", "Ada", "Rob"]);
  });

  it("gives a folder a new key when a lower role or a narrower rule takes it away, and only seals when someone gains one", async () => {
    const t = await northwind();
    let sam = await orgOf(t.sam);
    const rob = sam.members.find((m) => m.label === "Rob")!;
    const epochs = async () => Object.fromEntries((await orgOf(t.sam)).folders.map((f) => [f.name.replace(` ${CANARY}`, ""), f.epoch]));
    // Rob becomes a member: the staff folder's key is sealed to him, and nothing is re-keyed.
    expect(orgs.changePreview(sam, { roles: [{ id: rob.id, role: "member" }] })).toEqual([]);
    expect(await orgs.change(t.sam.b.api, sam, { roles: [{ id: rob.id, role: "member" }] })).toEqual({ rekeyed: [], memories: 0 });
    expect(await epochs()).toEqual({ Staff: 1, Open: 1, Board: 1 });
    let his = await orgOf(t.rob);
    expect(names(his)).toEqual(["Open", "Staff"]);
    expect((await orgs.readMemory(t.rob.b.api, his, t.staff, t.salaries.id)).body).toContain("Everyone the same");
    const kept = his.folders.find((f) => f.id === t.staff)!.folder!;
    // Back to read-only: he loses the staff folder, which gets a new key. The organisation key stays, as nobody left.
    sam = await orgOf(t.sam);
    const r = await orgs.change(t.sam.b.api, sam, { roles: [{ id: rob.id, role: "reader" }] });
    expect(r.rekeyed.map((n) => n.replace(` ${CANARY}`, ""))).toEqual(["Staff"]);
    expect(await epochs()).toEqual({ Staff: 2, Open: 1, Board: 1 });
    expect((await orgOf(t.sam)).epoch).toBe(1);
    his = await orgOf(t.rob);
    expect(names(his)).toEqual(["Open"]);
    expect(his.untrusted).toEqual([]);
    const now = h.db.prepare("SELECT head, body FROM org_memories WHERE id = ?").get(t.salaries.id) as { head: string; body: string };
    await expect(decryptMemory(kept, { id: t.salaries.id, folderId: t.staff, ...now })).rejects.toThrow();
    await expect(t.rob.b.api.get(`orgs/${t.orgId}/folders/${t.staff}/index`)).rejects.toMatchObject({ status: 403, code: "role" });
    // The open folder closes to agents: Mia's agent loses it, and it gets a new key.
    sam = await orgOf(t.sam);
    expect(orgs.changePreview(sam, { access: [{ folderId: t.open, access: { ...OPEN, agent: "none" } }] })).toEqual(["Open"]);
    await orgs.change(t.sam.b.api, sam, { access: [{ folderId: t.open, access: { ...OPEN, agent: "none" } }] });
    expect(await epochs()).toEqual({ Staff: 2, Open: 2, Board: 1 });
    expect((await t.agent.mine())[0].folders).toEqual([]);
    // The board opens to members: sealed to Mia, no new key, and she reads it.
    sam = await orgOf(t.sam);
    await orgs.change(t.sam.b.api, sam, { access: [{ folderId: t.board, access: { member: "read", reader: "none", agent: "none" } }] });
    expect(await epochs()).toEqual({ Staff: 2, Open: 2, Board: 1 });
    const mia = await orgOf(t.mia);
    expect(mia.folders.find((f) => f.id === t.board)).toMatchObject({ mine: "read", ruleTrusted: true });
    expect((await orgs.readMemory(t.mia.b.api, mia, t.board, t.minutes.id)).body).toBe(`Sell the press. ${CANARY}`);
    // The node refuses a narrower rule sent without the new key.
    await expect(t.sam.b.api.post(`orgs/${t.orgId}/change`, { remove: [], roles: [], access: [{ folderId: t.board, access: BOARD, accessTag: "0".repeat(64) }], folders: [], keys: [], org: null })).rejects.toMatchObject({ status: 409, code: "needs_new_key" });
  });

  it("marks the folders of someone who left on their own, until an owner or admin gives them new keys", async () => {
    const t = await northwind();
    await orgs.leaveOrg(t.mia.b.api, t.orgId);
    expect((await load(t.mia)).orgs).toEqual([]);
    expect(await t.agent.mine()).toEqual([]);
    let sam = await orgOf(t.sam);
    expect(sam.members.map((m) => m.label)).toEqual(["Sam", "Ada", "Rob"]);
    expect(sam.folders.filter((f) => f.rekeyDue).map((f) => f.name.replace(` ${CANARY}`, "")).sort()).toEqual(["Open", "Staff"]);
    // Rob, who runs nothing, is not told.
    expect((await orgOf(t.rob)).folders.map((f) => f.rekeyDue)).toEqual([null]);
    const r = await orgs.change(t.ada.b.api, await orgOf(t.ada), { rekey: sam.folders.filter((f) => f.rekeyDue).map((f) => f.id) });
    expect(r.rekeyed).toHaveLength(2);
    sam = await orgOf(t.sam);
    expect(sam.folders.map((f) => f.rekeyDue)).toEqual([null, null, null]);
    expect(sam.epoch).toBe(2);
    expect(sam.untrusted).toEqual([]);
    expect((await orgs.readMemory(t.rob.b.api, await orgOf(t.rob), t.open, t.handbook.id)).title).toBe("Handbook");
    // A member takes her own agent out the same way.
    const zoe = await signedUp(h);
    await orgs.invitePerson(t.sam.b.api, sam, code(zoe), "Zoe", "member");
    await orgs.acceptOrg(zoe.b.api, t.orgId);
    const made = await agents.createAgent(zoe.b.api, zoe.vault, { name: "Helper", kind: "other", read: [], write: [], rules: { remember: true, recall: true, forget: false, handoff: true } });
    let hers = await load(zoe);
    await orgs.addAgent(zoe.b.api, zoe.vault, hers.orgs[0], hers.apps.find((a) => a.id === made.appId)!);
    hers = await load(zoe);
    const helper = hers.orgs[0].members.find((m) => m.kind === "agent")!;
    await expect(orgs.leaveOrg(t.rob.b.api, t.orgId, helper.id)).rejects.toMatchObject({ status: 404, code: "no_agent" });
    await orgs.leaveOrg(zoe.b.api, t.orgId, helper.id);
    expect((await orgOf(zoe)).members.some((m) => m.kind === "agent")).toBe(false);
    expect((await orgOf(t.sam)).folders.filter((f) => f.rekeyDue).map((f) => f.name)).toEqual(["Open"]);
  });

  it("seals nothing while a member or a rule does not carry a tag made with the organisation's key", async () => {
    const t = await northwind();
    const zoe = await signedUp(h);
    // A node slips a member of its own in as an admin.
    h.db
      .prepare("INSERT INTO org_members (id, org_id, kind, user_id, public_key, role, sealed_key, tag, label, created_at, accepted_at) SELECT 'planted-member-01', org_id, 'vault', ?, ?, 'admin', sealed_key, ?, label, created_at, created_at FROM org_members WHERE role = 'owner'")
      .run(zoe.vault ? (h.db.prepare("SELECT user_id FROM box_keys WHERE public_key = ?").get(zoe.data.boxPublic!) as { user_id: string }).user_id : "", zoe.data.boxPublic!, "0".repeat(64));
    let sam = await orgOf(t.sam);
    expect(sam.untrusted).toEqual(["planted-member-01"]);
    await expect(orgs.createFolder(t.sam.b.api, sam, "New", OPEN)).rejects.toThrow("do not carry a tag");
    await expect(orgs.invitePerson(t.sam.b.api, sam, code(zoe), "Zoe", "member")).rejects.toThrow("do not carry a tag");
    h.db.prepare("DELETE FROM org_members WHERE id = 'planted-member-01'").run();
    // A node widens a folder's rule on its own.
    h.db.prepare("UPDATE org_folders SET access = ? WHERE id = ?").run(JSON.stringify({ member: "write", reader: "read", agent: "read" }), t.board);
    sam = await orgOf(t.sam);
    expect(sam.folders.find((f) => f.id === t.board)!.ruleTrusted).toBe(false);
    await expect(orgs.invitePerson(t.sam.b.api, sam, code(zoe), "Zoe", "member")).rejects.toThrow("rule does not carry a tag");
  });

  it("drops a deleted vault from its organisations, and deletes an organisation with its owner's vault", async () => {
    const t = await northwind();
    await ops.deleteAccount(t.mia.b.api);
    let sam = await orgOf(t.sam);
    expect(sam.members.map((m) => m.label)).toEqual(["Sam", "Ada", "Rob"]);
    expect(sam.former).toHaveLength(2);
    expect(sam.folders.filter((f) => f.rekeyDue)).toHaveLength(2);
    await orgs.change(t.sam.b.api, sam, { rekey: sam.folders.filter((f) => f.rekeyDue).map((f) => f.id) });
    sam = await orgOf(t.sam);
    expect(sam.folders.filter((f) => f.rekeyDue)).toHaveLength(0);
    sealPending(h.db, Date.now() + 2 * 3600_000);
    const sealed = count(h.db, "SELECT COUNT(*) AS n FROM seal_leaves");
    // Only the owner deletes it; then its folders, memories and log are gone from the node, and the seals keep their leaves.
    await orgs.deleteOrg(t.sam.b.api, t.orgId);
    for (const table of ["orgs", "org_members", "org_folders", "org_folder_keys", "org_memories", "org_log"]) expect([table, count(h.db, `SELECT COUNT(*) AS n FROM ${table}`)]).toEqual([table, 0]);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM seal_leaves")).toBe(sealed);
    expect((await load(t.ada)).orgs).toEqual([]);
    // An organisation goes with its owner's vault.
    const again = await orgs.createOrg(t.ada.b.api, t.ada.data, "Second", "Ada");
    expect(again).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    await ops.deleteAccount(t.ada.b.api);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM orgs")).toBe(0);
  });
});

describe("limits the node keeps", () => {
  it("refuses a folder whose keys do not match its rule, a second owner, and a memory pointed at another folder", async () => {
    const t = await northwind();
    const sam = await orgOf(t.sam);
    const key = h.db.prepare("SELECT member_id, sealed_key FROM org_folder_keys WHERE folder_id = ? LIMIT 1").get(t.board) as { member_id: string; sealed_key: string };
    const meta = (h.db.prepare("SELECT meta FROM org_folders WHERE id = ?").get(t.board) as { meta: string }).meta;
    // A folder for owner and admins only, with one key missing.
    await expect(t.sam.b.api.post(`orgs/${t.orgId}/folders`, { id: "folder-short-0001", meta, access: BOARD, accessTag: "0".repeat(64), keys: [{ memberId: key.member_id, sealedKey: key.sealed_key }] })).rejects.toMatchObject({ status: 409, code: "stale" });
    await expect(t.sam.b.api.post(`orgs/${t.orgId}/folders`, { id: "folder-short-0001", meta, access: { member: "write", reader: "write", agent: "none" }, accessTag: "0".repeat(64), keys: [{ memberId: key.member_id, sealedKey: key.sealed_key }] })).rejects.toMatchObject({ status: 400 });
    const zoe = await signedUp(h);
    const owner = h.db.prepare("SELECT sealed_key, tag, label FROM org_members WHERE role = 'owner'").get() as { sealed_key: string; tag: string; label: string };
    await expect(t.sam.b.api.post(`orgs/${t.orgId}/members`, { id: "member-second-01", kind: "vault", publicKey: zoe.data.boxPublic, role: "owner", sealedKey: owner.sealed_key, tag: owner.tag, label: owner.label, folderKeys: [] })).rejects.toMatchObject({ status: 400, code: "invalid" });
    // An invitation that leaves out a folder key the role opens, or brings one it does not, is refused.
    await expect(t.sam.b.api.post(`orgs/${t.orgId}/members`, { id: "member-second-01", kind: "vault", publicKey: zoe.data.boxPublic, role: "reader", sealedKey: owner.sealed_key, tag: owner.tag, label: owner.label, folderKeys: [] })).rejects.toMatchObject({ status: 409, code: "stale" });
    const stored = await encryptMemory(sam.folders.find((f) => f.id === t.open)!.folder!, buildMemory({ title: "x", body: "y" }, t.open));
    await expect(t.sam.b.api.put(`orgs/${t.orgId}/folders/${t.staff}/memories`, { memories: [stored] })).rejects.toMatchObject({ status: 400, code: "invalid" });
    await expect(t.sam.b.api.put(`orgs/${t.orgId}/folders/${t.staff}/memories`, { memories: [{ ...stored, id: t.handbook.id, folderId: t.staff }] })).rejects.toMatchObject({ status: 409 });
    await expect(t.sam.b.api.post(`orgs/${t.orgId}/folders/${t.open}/read`, {})).rejects.toMatchObject({ status: 400 });
    // Deleting a folder takes its memories and keys with it, and is in the log.
    await orgs.deleteFolder(t.ada.b.api, t.orgId, t.staff);
    expect(names(await orgOf(t.sam))).toEqual(["Board", "Open"]);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM org_memories WHERE folder_id = ?", t.staff)).toBe(0);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM org_folder_keys WHERE folder_id = ?", t.staff)).toBe(0);
    expect(steps(await orgs.loadLog(t.sam.b.api, t.orgId))[0]).toBe("folder-deleted");
    await expect(orgs.deleteFolder(t.ada.b.api, t.orgId, t.staff)).rejects.toMatchObject({ status: 404, code: "no_folder" });
  });
});
