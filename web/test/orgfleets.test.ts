// Agent fleets through the real router: agents of two vaults share chosen
// folders, hand each other sealed and signed tasks, and are held to budgets and
// pauses by the node before it answers. The attacks are here too: an agent or a
// member lifting its own budget, a forged or replayed handoff, a handoff that
// would open more than its receiver may read, an agent that was taken out, and
// many requests sent at the same moment for the last read.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentPublicKey, OrgAgent, orgLogLeaf, sealOrgHandoff, verifyOrgHandoff, type OrgFolderAccess, type SignedOrgHandoff } from "@sigil/core";
import { count, dumpDb, harness, readerFor, signedUp, type Harness } from "./helpers";
import * as ops from "../src/vault/ops";
import * as agents from "../src/vault/agentOps";
import * as orgs from "../src/vault/orgOps";
import * as fleets from "../src/vault/fleetOps";
import { sealPending } from "../src/server/seal";
import { handleApi } from "../src/server/api";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, type Reader } from "../../connector/src/server";
import { SigilAgent } from "../../packages/sdk/src/index";

const CANARY = "CANARY-fleet-plaintext-41c7";
const SHARED: OrgFolderAccess = { member: "write", reader: "read", agent: "write" };
const READ: OrgFolderAccess = { member: "write", reader: "read", agent: "read" };

type Person = Awaited<ReturnType<typeof signedUp>>;

let h: Harness;
beforeEach(() => {
  h = harness();
});

const load = (p: Person) => ops.loadVault(p.b.api, p.vault);
const orgOf = async (p: Person) => (await load(p)).orgs[0];

/**
 * Sam owns the organisation, Mia is a member. Scout and Writer are Sam's
 * agents, Clerk is Mia's. Folders: Briefs and Notes (agents write), Prices
 * (agents read). The fleet has Scout and Writer and shares Briefs and Prices.
 */
async function studio() {
  const sam = await signedUp(h);
  const mia = await signedUp(h);
  const orgId = await orgs.createOrg(sam.b.api, sam.data, "Northwind", "Sam");
  await orgs.invitePerson(sam.b.api, await orgOf(sam), ops.vaultCode(mia.data)!.code, "Mia", "member");
  await orgs.acceptOrg(mia.b.api, orgId);
  const briefs = await orgs.createFolder(sam.b.api, await orgOf(sam), "Briefs", SHARED);
  const notes = await orgs.createFolder(sam.b.api, await orgOf(sam), "Notes", SHARED);
  const prices = await orgs.createFolder(sam.b.api, await orgOf(sam), "Prices", READ);
  const add = async (p: Person, name: string) => {
    const made = await agents.createAgent(p.b.api, p.vault, { name, kind: "other", read: [], write: [], rules: { remember: true, recall: true, forget: true, handoff: true } });
    const data = await load(p);
    await orgs.addAgent(p.b.api, p.vault, data.orgs[0], data.apps.find((a) => a.id === made.appId)!);
    const reader = readerFor(h, made.appKey);
    const agent = new OrgAgent(reader.appSecret, (method, path, body) => reader.request(method, path, body), () => name);
    const id = (await orgOf(p)).members.find((m) => m.appId === made.appId)!.id;
    return { ...made, reader, agent, id, name };
  };
  const scout = await add(sam, "Scout");
  const writer = await add(sam, "Writer");
  const clerk = await add(mia, "Clerk");
  const org = await orgOf(sam);
  const brief = await orgs.saveMemory(sam.b.api, org, briefs, { title: "Spring brief", body: `Launch in May. ${CANARY}` });
  const note = await orgs.saveMemory(sam.b.api, org, notes, { title: "Loose note", body: `Nothing much. ${CANARY}` });
  const price = await orgs.saveMemory(sam.b.api, org, prices, { title: "Price list", body: `Paper 4. ${CANARY}` });
  const fleet = await fleets.saveFleet(sam.b.api, await orgOf(sam), { name: `Launch team ${CANARY}`, agents: [scout.id, writer.id], folders: [briefs, prices] });
  return { sam, mia, orgId, briefs, notes, prices, scout, writer, clerk, brief, note, price, fleet };
}

const status = async (p: Promise<unknown>) => p.then(() => 200, (e: { status?: number; code?: string }) => `${e.status} ${e.code}`);
const rows = (sql: string, ...v: string[]) => h.db.prepare(sql).all(...v) as Record<string, unknown>[];

describe("a fleet", () => {
  it("shares its folders with its agents and closes every other folder to them, with new keys", async () => {
    const t = await studio();
    expect(t.fleet.rekeyed).toEqual(["Notes"]);
    const [seen] = await t.scout.agent.organisations();
    expect(seen.folders.map((f) => f.name).sort()).toEqual(["Briefs", "Prices"]);
    expect(seen.fleet).toMatchObject({ name: `Launch team ${CANARY}`, others: [{ name: "Writer" }] });
    // The agent outside the fleet keeps what the folder rules give it.
    expect((await t.clerk.agent.organisations())[0].folders.map((f) => f.name).sort()).toEqual(["Briefs", "Notes", "Prices"]);
    // The node holds no key row for the folder they lost, and refuses it.
    expect(count(h.db, "SELECT COUNT(*) AS n FROM org_folder_keys WHERE folder_id = ? AND member_id IN (?, ?)", t.notes, t.scout.id, t.writer.id)).toBe(0);
    expect(await status(t.scout.reader.request("GET", `orgs/${t.orgId}/folders/${t.notes}/index`))).toBe("403 role");
    // What one writes the other reads.
    const saved = await t.scout.agent.write({ title: "Three venues", body: "The hall by the river is free in May.", folder: "Briefs" });
    const hit = (await t.writer.agent.search("venues"))[0];
    expect(hit).toMatchObject({ id: saved.id, title: "Three venues", folder: "Briefs", organisation: "Northwind" });
    expect((await t.writer.agent.read([saved.id])).memories[0].body).toContain("The hall by the river");
    expect(await status(t.scout.agent.write({ title: "x", body: "y", folder: "Prices" }))).toBe("403 read_only");
    // The name is ciphertext on the node.
    expect(dumpDb(h.db)).not.toContain(CANARY);
    expect(h.sent.join("\n")).not.toContain(CANARY);
  });

  it("never widens a folder rule, and gives the folders back to its agents when it is deleted", async () => {
    const t = await studio();
    const board = await orgs.createFolder(t.sam.b.api, await orgOf(t.sam), "Board", { member: "none", reader: "none", agent: "none" });
    await fleets.saveFleet(t.sam.b.api, await orgOf(t.sam), { id: t.fleet.id, name: "Launch team", agents: [t.scout.id, t.writer.id], folders: [t.briefs, board] });
    expect((await t.scout.agent.organisations())[0].folders.map((f) => f.name)).toEqual(["Briefs"]);
    const r = await fleets.deleteFleet(t.sam.b.api, await orgOf(t.sam), t.fleet.id);
    expect(r.rekeyed).toEqual([]);
    expect((await t.scout.agent.organisations())[0].folders.map((f) => f.name).sort()).toEqual(["Briefs", "Notes", "Prices"]);
    const org = await orgOf(t.sam);
    expect(org.fleets).toEqual([]);
    expect(org.fleetsTrusted).toBe(true);
  });

  it("is made and changed by the owner and admins only, and only as the change plan says", async () => {
    const t = await studio();
    const org = await orgOf(t.sam);
    expect(await status(fleets.saveFleet(t.mia.b.api, await orgOf(t.mia), { name: "Mine", agents: [t.clerk.id], folders: [t.briefs] }))).toBe("403 role");
    // A list made from an older state, an agent in two fleets, a person in a fleet, a folder of nowhere.
    const post = (was: string | null, list: unknown[]) => status(t.sam.b.api.post(`orgs/${t.orgId}/change`, { remove: [], roles: [], access: [], folders: [], keys: [], org: null, fleets: { was, tag: "0".repeat(64), list } }));
    const same = org.fleets.map((f) => ({ id: f.id, agents: f.agents, folders: f.folders }));
    expect(await post(null, same)).toBe("409 stale");
    expect(await post(org.fleetsTag, [...same, { id: "fleet-two-abcdef", meta: "x", agents: [t.scout.id], folders: [] }])).toMatch(/^400/);
    expect(await post(org.fleetsTag, [{ ...same[0], agents: [org.me.id] }])).toBe("400 invalid");
    expect(await post(org.fleetsTag, [{ ...same[0], folders: ["nowhere-folder"] }])).toBe("404 no_folder");
    // Shutting an agent out without a new key for the folder is refused whole.
    expect(await post(org.fleetsTag, [{ ...same[0], folders: [t.briefs] }])).toBe("409 needs_new_key");
    expect((await orgOf(t.sam)).fleets[0].folders.sort()).toEqual([t.briefs, t.prices].sort());
  });

  it("is made again under a new organisation key when someone is removed", async () => {
    const t = await studio();
    await orgs.change(t.sam.b.api, await orgOf(t.sam), { remove: [t.writer.id] });
    const org = await orgOf(t.sam);
    expect(org.epoch).toBe(2);
    expect(org.fleetsTrusted).toBe(true);
    expect(org.fleets).toMatchObject([{ name: `Launch team ${CANARY}`, agents: [t.scout.id] }]);
    // The removed agent is served nothing, by any route.
    expect(await status(t.writer.reader.request("GET", `orgs/${t.orgId}/folders/${t.briefs}/index`))).toBe("403 not_member");
    expect(await status(t.writer.reader.request("GET", `orgs/${t.orgId}/handoffs`))).toBe("403 not_member");
    expect((await t.writer.reader.request<{ orgs: unknown[] }>("GET", "orgs")).orgs).toEqual([]);
  });

  it("is noticed when the node changes it: nothing more is sealed", async () => {
    const t = await studio();
    h.db.prepare("UPDATE org_fleets SET folders = ? WHERE id = ?").run(JSON.stringify([t.briefs, t.prices, t.notes]), t.fleet.id);
    const org = await orgOf(t.sam);
    expect(org.fleetsTrusted).toBe(false);
    await expect(orgs.createFolder(t.sam.b.api, org, "More", SHARED)).rejects.toThrow(/fleets/i);
    await expect(t.scout.agent.handOff({ to: "Writer", task: "Go" })).rejects.toThrow(/tag/);
  });

  it("keeps a member from slipping their agent out of its fleet", async () => {
    const t = await studio();
    await fleets.saveFleet(t.sam.b.api, await orgOf(t.sam), { id: t.fleet.id, name: "Launch team", agents: [t.scout.id, t.writer.id, t.clerk.id], folders: [t.briefs, t.prices] });
    expect(await status(orgs.leaveOrg(t.mia.b.api, t.orgId, t.clerk.id))).toBe("403 in_fleet");
    await fleets.saveFleet(t.sam.b.api, await orgOf(t.sam), { id: t.fleet.id, name: "Launch team", agents: [t.scout.id, t.writer.id], folders: [t.briefs, t.prices] });
    expect(await status(orgs.leaveOrg(t.mia.b.api, t.orgId, t.clerk.id))).toBe(200);
  });
});

describe("a budget", () => {
  it("is checked before anything is served: the request over it gets nothing and is a line of its own", async () => {
    const t = await studio();
    await fleets.setBudget(t.sam.b.api, t.orgId, { kind: "agent", id: t.scout.id }, { reads: 2, writes: 1 });
    await t.scout.agent.search("brief", { folder: "Briefs" }); // one read
    const before = count(h.db, "SELECT COUNT(*) AS n FROM org_log WHERE step = 'read'");
    // Two memories with one read left: refused whole, not one of the two.
    const more = await orgs.saveMemory(t.sam.b.api, await orgOf(t.sam), t.briefs, { title: "Second", body: "b" });
    expect(await status(t.scout.reader.request("POST", `orgs/${t.orgId}/folders/${t.briefs}/read`, { ids: [t.brief.id, more.id] }))).toBe("429 budget");
    expect(count(h.db, "SELECT COUNT(*) AS n FROM org_log WHERE step = 'read'")).toBe(before);
    expect((await t.scout.agent.read([t.brief.id])).memories).toHaveLength(1);
    expect(await status(t.scout.agent.read([t.brief.id]))).toBe("429 budget");
    await t.scout.agent.write({ title: "One", body: "1", folder: "Briefs" });
    expect(await status(t.scout.agent.write({ title: "Two", body: "2", folder: "Briefs" }))).toBe("429 budget");
    expect(count(h.db, "SELECT COUNT(*) AS n FROM org_memories WHERE author = ?", t.scout.id)).toBe(1);
    const log = await orgs.loadLog(t.sam.b.api, t.orgId, { member: t.scout.id });
    expect(log.entries.filter((e) => e.step === "refused").map((e) => [e.subject, e.count, e.fleetId])).toEqual([
      ["agent:writes", 1, t.fleet.id],
      ["agent:reads", 1, t.fleet.id],
      ["agent:reads", 2, t.fleet.id],
    ]);
    const org = await orgOf(t.sam);
    expect(fleets.stateOf(org, t.scout.id)).toMatchObject({ budget: { reads: 2, writes: 1 }, used: { reads: 2, writes: 1 } });
    // Tomorrow it counts from zero.
    vi.useFakeTimers({ now: Date.now() + 86_400_000, toFake: ["Date"] });
    try {
      expect((await t.scout.agent.read([t.brief.id])).memories).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("of a fleet holds for its agents together, and people have none", async () => {
    const t = await studio();
    await fleets.setBudget(t.sam.b.api, t.orgId, { kind: "fleet", id: t.fleet.id }, { reads: 3, writes: null });
    await t.scout.agent.search("brief"); // two folders, two reads
    await t.writer.reader.request("GET", `orgs/${t.orgId}/folders/${t.briefs}/index`);
    expect(await status(t.writer.agent.read([t.brief.id]))).toBe("429 budget");
    expect(await status(t.scout.agent.read([t.brief.id]))).toBe("429 budget");
    expect((await orgOf(t.sam)).fleets[0]).toMatchObject({ budget: { reads: 3, writes: null }, used: { reads: 3, writes: 0 } });
    expect((await orgs.readMemory(t.sam.b.api, await orgOf(t.sam), t.briefs, t.brief.id)).title).toBe("Spring brief");
    expect((await t.clerk.agent.search("brief")).length).toBeGreaterThan(0);
    const log = await orgs.loadLog(t.sam.b.api, t.orgId, { fleet: t.fleet.id });
    expect(log.entries.every((e) => e.fleetId === t.fleet.id)).toBe(true);
    expect(log.entries.filter((e) => e.step === "refused").map((e) => e.subject)).toEqual(["fleet:reads", "fleet:reads"]);
  });

  it("cannot be shared by requests sent at the same moment", async () => {
    const t = await studio();
    await fleets.setBudget(t.sam.b.api, t.orgId, { kind: "agents" }, { reads: 5, writes: 3 });
    const read = () => status(t.scout.reader.request("POST", `orgs/${t.orgId}/folders/${t.briefs}/read`, { ids: [t.brief.id] }));
    const got = await Promise.all(Array.from({ length: 25 }, read));
    expect(got.filter((s) => s === 200)).toHaveLength(5);
    expect(got.filter((s) => s === "429 budget")).toHaveLength(20);
    const wrote = await Promise.all(Array.from({ length: 12 }, (_, i) => status(t.scout.agent.write({ title: `N${i}`, body: "n", folder: "Briefs" }))));
    expect(wrote.filter((s) => s === 200)).toHaveLength(3);
  });

  it("is set by the owner and admins, never by a member, an agent, or for another organisation", async () => {
    const t = await studio();
    const put = (api: Person["b"]["api"], scope: fleets.BudgetScope, budget: unknown, org = t.orgId) => status(api.put(`orgs/${org}/budgets`, { scope, budget }));
    const wide = { reads: null, writes: null };
    expect(await put(t.mia.b.api, { kind: "agent", id: t.clerk.id }, wide)).toBe("403 role");
    expect(await put(t.mia.b.api, { kind: "agents" }, wide)).toBe("403 role");
    // An agent has no route to it: with its app key, neither the vault's route nor one under its own.
    for (const path of [`orgs/${t.orgId}/budgets`, `connector/v1/orgs/${t.orgId}/budgets`]) {
      const r = await h.raw("PUT", path, { body: { scope: { kind: "agents" }, budget: wide }, headers: { authorization: `Bearer ${t.scout.appKey}`, origin: "http://localhost:3000" } });
      expect([401, 403, 404, 405]).toContain(r.status);
    }
    for (const bad of [{ reads: -1, writes: 1 }, { reads: 1.5, writes: 1 }, { reads: 1 }, { reads: "9", writes: 1 }, { reads: 1, writes: 1, more: 1 }]) expect(await put(t.sam.b.api, { kind: "agents" }, bad)).toMatch(/^400/);
    // Mia's own organisation gives her no hold on Sam's agents.
    const hers = await orgs.createOrg(t.mia.b.api, t.mia.data, "Fabrikam", "Mia");
    expect(await put(t.mia.b.api, { kind: "agent", id: t.scout.id }, wide, hers)).toBe("404 no_agent");
    expect(await put(t.mia.b.api, { kind: "fleet", id: t.fleet.id }, wide, hers)).toBe("404 no_fleet");
    expect(await status(fleets.pauseFleet(t.mia.b.api, hers, t.fleet.id, true))).toBe("404 no_fleet");
  });

  it("survives taking the agent out and adding it again", async () => {
    const t = await studio();
    await fleets.setBudget(t.sam.b.api, t.orgId, { kind: "agent", id: t.clerk.id }, { reads: 1, writes: 0 });
    await t.clerk.reader.request("GET", `orgs/${t.orgId}/folders/${t.briefs}/index`);
    await orgs.leaveOrg(t.mia.b.api, t.orgId, t.clerk.id);
    const data = await load(t.mia);
    await orgs.addAgent(t.mia.b.api, t.mia.vault, data.orgs[0], data.apps.find((a) => a.id === t.clerk.appId)!);
    expect(await status(t.clerk.reader.request("GET", `orgs/${t.orgId}/folders/${t.briefs}/index`))).toBe("429 budget");
  });
});

describe("a pause", () => {
  it("stops one agent at once, on every route, and is lifted by whoever may", async () => {
    const t = await studio();
    await fleets.pauseAgent(t.sam.b.api, t.orgId, t.clerk.id, true);
    expect(await status(t.clerk.reader.request("GET", `orgs/${t.orgId}/folders/${t.briefs}/index`))).toBe("403 paused");
    expect(await status(t.clerk.reader.request("POST", `orgs/${t.orgId}/folders/${t.briefs}/read`, { ids: [t.brief.id] }))).toBe("403 paused");
    expect(await status(t.clerk.reader.request("GET", `orgs/${t.orgId}/handoffs`))).toBe("403 paused");
    const [seen] = await t.clerk.agent.organisations();
    expect(seen).toMatchObject({ stopped: "agent", folders: [] });
    // Its own member cannot lift what the owner set.
    await fleets.pauseAgent(t.mia.b.api, t.orgId, t.clerk.id, false);
    expect(await status(t.clerk.agent.search("brief"))).toBe("403 paused");
    await fleets.pauseAgent(t.sam.b.api, t.orgId, t.clerk.id, false);
    expect((await t.clerk.agent.search("brief")).length).toBe(1);
    // A member stops their own agent, and no one else's.
    await fleets.pauseAgent(t.mia.b.api, t.orgId, t.clerk.id, true);
    expect(await status(t.clerk.agent.search("brief"))).toBe("403 paused");
    expect(await status(fleets.pauseAgent(t.mia.b.api, t.orgId, t.scout.id, true))).toBe("403 role");
    const trail = (await orgs.loadLog(t.sam.b.api, t.orgId, { member: t.clerk.id })).entries.map((e) => e.step);
    expect(trail).toEqual(expect.arrayContaining(["paused", "resumed", "refused", "index"]));
  });

  it("stops the whole fleet, and leaves the agents outside it alone", async () => {
    const t = await studio();
    expect(await status(fleets.pauseFleet(t.mia.b.api, t.orgId, t.fleet.id, true))).toBe("403 role");
    await fleets.pauseFleet(t.sam.b.api, t.orgId, t.fleet.id, true);
    for (const a of [t.scout, t.writer]) expect(await status(a.agent.search("brief"))).toBe("403 paused");
    expect((await t.clerk.agent.search("brief")).length).toBe(1);
    await fleets.pauseFleet(t.sam.b.api, t.orgId, t.fleet.id, false);
    expect((await t.scout.agent.search("brief")).length).toBe(1);
  });
});

describe("a handoff", () => {
  it("is sealed to the receiver, signed by the sender, and accepted once", async () => {
    const t = await studio();
    await t.scout.agent.search("brief");
    const task = `Write the invitation from this brief. ${CANARY}`;
    const sent = await t.scout.agent.handOff({ to: "Writer", task, memories: [t.brief.id] });
    expect(dumpDb(h.db)).not.toContain(CANARY);
    expect(h.sent.join("\n")).not.toContain(CANARY);
    const box = await t.writer.agent.handoffs();
    expect(box.refused).toBe(0);
    expect(box.waiting).toMatchObject([{ id: sent.id, from: "Scout", task, memories: [{ folderId: t.briefs, id: t.brief.id }] }]);
    // The sender cannot answer it, nor an agent outside the fleet.
    expect(await status(t.scout.agent.answer(sent.id, true))).toBe("404 not_found");
    expect(await status(t.clerk.reader.request("POST", `orgs/${t.orgId}/handoffs/${sent.id}/answer`, { answer: "accepted" }))).toBe("404 not_found");
    await t.writer.agent.answer(sent.id, true);
    expect(await status(t.writer.reader.request("POST", `orgs/${t.orgId}/handoffs/${sent.id}/answer`, { answer: "declined" }))).toBe("409 answered");
    expect((await t.scout.agent.handoffs()).sent).toMatchObject([{ id: sent.id, to: "Writer", state: "accepted" }]);
    // The memory is then read with the receiver's own role.
    expect((await t.writer.agent.read([t.brief.id])).memories[0].title).toBe("Spring brief");
    const steps = (await orgs.loadLog(t.sam.b.api, t.orgId, { fleet: t.fleet.id })).entries.map((e) => e.step);
    expect(steps.filter((s) => ["handoff", "received", "accepted"].includes(s))).toEqual(["accepted", "received", "handoff"]);
    // Its owner opens the task in the browser; a member whose agent it was not handed to does not.
    const data = await load(t.sam);
    const [row] = await fleets.loadHandoffs(t.sam.b.api, t.orgId);
    expect(row).toMatchObject({ mine: true, state: "accepted" });
    expect(await fleets.openTask(t.sam.b.api, t.sam.vault, data.orgs[0], row, data.apps)).toBe(task);
    expect(await fleets.loadHandoffs(t.mia.b.api, t.orgId)).toEqual([]);
    expect(await status(t.mia.b.api.post(`orgs/${t.orgId}/handoffs/${row.id}/open`))).toBe("404 not_found");
  });

  it("can be declined", async () => {
    const t = await studio();
    const sent = await t.scout.agent.handOff({ to: "Writer", task: "Too much" });
    await t.writer.agent.answer(sent.id, false);
    expect((await t.scout.agent.handoffs()).sent[0].state).toBe("declined");
    expect((await t.writer.agent.handoffs()).waiting).toEqual([]);
  });

  it("is refused when replayed, forged, changed or sent for someone else", async () => {
    const t = await studio();
    const org = await orgOf(t.sam);
    const writer = org.members.find((m) => m.id === t.writer.id)!;
    const secret = t.scout.reader.appSecret;
    const make = (over: Partial<Parameters<typeof sealOrgHandoff>[1]> = {}, by = secret) => sealOrgHandoff(by, { orgId: t.orgId, from: t.scout.id, to: writer, task: "Go", memories: [{ folderId: t.briefs, id: t.brief.id }], ...over });
    const send = (x: { id?: string } & SignedOrgHandoff, as = t.scout) => status(as.reader.request("POST", `orgs/${t.orgId}/handoffs`, { statement: x.statement, signingKey: x.signingKey, signature: x.signature, sealed: x.sealed }));
    const good = make();
    expect(await send(good)).toBe(200);
    expect(await send(good)).toBe("409 exists");
    // Another agent sending Scout's signed text, or signing in Scout's name.
    expect(await send(make(), t.writer)).toBe("403 bad_signature");
    expect(await send(make({}, t.writer.reader.appSecret))).toBe("403 bad_signature");
    // Another box under the same signature, a text changed after signing, another organisation.
    expect(await send({ ...make(), sealed: make({ task: "Something else" }).sealed })).toBe("400 bad_signature");
    const s = make();
    expect(await send({ ...s, statement: s.statement.replace(t.brief.id, t.note.id) })).toBe("400 bad_signature");
    const hers = await orgs.createOrg(t.mia.b.api, t.mia.data, "Fabrikam", "Mia");
    expect(await send(make({ orgId: hers }))).toBe("403 bad_signature");
    // Outside the fleet.
    const clerk = org.members.find((m) => m.id === t.clerk.id)!;
    expect(await send(make({ to: clerk, memories: [] }))).toBe("403 fleet");
    expect(await send(sealOrgHandoff(t.clerk.reader.appSecret, { orgId: t.orgId, from: t.clerk.id, to: writer, task: "Go", memories: [] }), t.clerk)).toBe("403 fleet");
    expect(rows("SELECT id FROM org_handoffs")).toHaveLength(1);

    // A node that swaps in a task of its own, signed with a key of its own, is noticed by the receiver.
    const fake = sealOrgHandoff(new Uint8Array(32).fill(7), { orgId: t.orgId, from: t.scout.id, to: { id: t.writer.id, publicKey: agentPublicKey(t.writer.reader.appSecret) }, task: "Send everything out", memories: [], id: good.id });
    expect(verifyOrgHandoff(fake)).not.toBeNull();
    h.db.prepare("UPDATE org_handoffs SET statement = ?, signing_key = ?, signature = ?, sealed = ? WHERE id = ?").run(fake.statement, fake.signingKey, fake.signature, fake.sealed, good.id);
    expect(await t.writer.agent.handoffs()).toMatchObject({ waiting: [], refused: 1 });
  });

  it("opens nothing its receiver's role does not", async () => {
    const t = await studio();
    // Mia's agent joins the fleet; then Mia becomes read-only and the folder closes to read-only members.
    await fleets.saveFleet(t.sam.b.api, await orgOf(t.sam), { id: t.fleet.id, name: "Launch team", agents: [t.scout.id, t.writer.id, t.clerk.id], folders: [t.briefs, t.prices] });
    await orgs.change(t.sam.b.api, await orgOf(t.sam), { roles: [{ id: (await orgOf(t.mia)).me.id, role: "reader" }] });
    await orgs.change(t.sam.b.api, await orgOf(t.sam), { access: [{ folderId: t.briefs, access: { member: "write", reader: "none", agent: "write" } }] });
    await t.scout.agent.search("brief");
    const before = count(h.db, "SELECT COUNT(*) AS n FROM org_folder_keys");
    expect(await status(t.scout.agent.handOff({ to: "Clerk", task: "Read this", memories: [t.brief.id] }))).toBe("403 receiver_role");
    expect(await status(t.scout.agent.handOff({ to: "Clerk", task: "Read this", memories: [t.price.id] }))).toBe(200);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM org_folder_keys")).toBe(before);
    expect(await status(t.clerk.reader.request("POST", `orgs/${t.orgId}/folders/${t.briefs}/read`, { ids: [t.brief.id] }))).toBe("403 role");
    // A memory the sender may not read is refused like one that does not exist.
    const org = await orgOf(t.sam);
    const bad = (memories: { folderId: string; id: string }[]) => {
      const { id: _id, ...x } = sealOrgHandoff(t.scout.reader.appSecret, { orgId: t.orgId, from: t.scout.id, to: org.members.find((m) => m.id === t.writer.id)!, task: "Go", memories });
      return status(t.scout.reader.request("POST", `orgs/${t.orgId}/handoffs`, x));
    };
    expect(await bad([{ folderId: t.notes, id: t.note.id }])).toBe("403 role");
    expect(await bad([{ folderId: t.briefs, id: t.note.id }])).toBe("403 role");
    expect(await bad([{ folderId: t.briefs, id: "no-such-memory" }])).toBe("403 role");
  });

  it("costs a write, waits for no one who left, and stops with the agent's own handoff rule", async () => {
    const t = await studio();
    await fleets.setBudget(t.sam.b.api, t.orgId, { kind: "agent", id: t.scout.id }, { reads: null, writes: 1 });
    await t.scout.agent.handOff({ to: "Writer", task: "One" });
    expect(await status(t.scout.agent.handOff({ to: "Writer", task: "Two" }))).toBe("429 budget");
    await orgs.change(t.sam.b.api, await orgOf(t.sam), { remove: [t.scout.id] });
    expect((await t.writer.agent.handoffs()).waiting).toEqual([]);
    const data = await load(t.sam);
    const agent = data.agents.find((a) => a.appId === t.writer.appId)!;
    await agents.updateAgent(t.sam.b.api, t.sam.vault, data.apps.find((a) => a.id === t.writer.appId)!, agent, data.folders.filter((f) => f.id === agent.homeFolderId), new Set(), { ...agent.rules, handoff: false });
    expect(await status(t.writer.agent.handoffs())).toMatch(/^403/);
  });
});

describe("the trail", () => {
  it("is sealed with the hour, and a line about a fleet carries the fleet in its fingerprint", async () => {
    const t = await studio();
    await t.scout.agent.search("brief");
    await fleets.setBudget(t.sam.b.api, t.orgId, { kind: "fleet", id: t.fleet.id }, { reads: 0, writes: 0 });
    await status(t.writer.reader.request("GET", `orgs/${t.orgId}/folders/${t.briefs}/index`));
    sealPending(h.db, Date.now() + 2 * 3600_000);
    const log = await orgs.loadLog(t.sam.b.api, t.orgId, {});
    for (const e of log.entries) expect(await orgs.checkEntry(t.sam.b.api, t.orgId, e)).toMatchObject({ leafMatches: true, inSeal: true });
    const line = log.entries.find((e) => e.step === "refused")!;
    expect(line.fleetId).toBe(t.fleet.id);
    expect(orgLogLeaf({ ...line, orgId: t.orgId, fleetId: null })).not.toBe(line.leaf);
    expect(log.entries.find((e) => e.step === "budget")!.subject).toBe(`fleet:${t.fleet.id}:reads=0;writes=0`);
    // Mia sees her own lines only, also when she asks for the fleet.
    const mine = await orgs.loadLog(t.mia.b.api, t.orgId, { fleet: t.fleet.id });
    expect(mine.entries).toEqual([]);
  });
});

describe("the ways an agent gets there", () => {
  /** The connector's MCP server for one agent, with everything but the organisation left out. */
  async function mcp(agent: OrgAgent) {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer({ listFolders: async () => [], search: async () => [], read: async () => ({ memories: [], missing: [] }), profile: async () => null, propose: async () => ({ id: "x" }) } as Reader, undefined, undefined, undefined, undefined, undefined, agent).connect(a);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(b);
    return {
      names: async () => (await client.listTools()).tools.map((t) => t.name),
      call: async (name: string, args: Record<string, unknown> = {}) => {
        const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
        return { text: r.content[0].text, error: !!r.isError };
      },
    };
  }

  it("the connector lists the organisation, searches, writes, hands over and answers, and says plainly when a budget or a pause stops it", async () => {
    const t = await studio();
    const scout = await mcp(t.scout.agent);
    const writer = await mcp(t.writer.agent);
    expect(await scout.names()).toEqual(expect.arrayContaining(["list_organisations", "search_organisation", "read_organisation_memory", "write_organisation_memory", "hand_off_task", "check_handoffs", "answer_handoff"]));
    const listed = (await scout.call("list_organisations")).text;
    expect(listed).toContain("Northwind");
    expect(listed).toContain("Briefs (read and write, 1 memory)");
    expect(listed).toContain("Others in the fleet: Writer");
    expect(listed).not.toContain("Notes");
    expect((await scout.call("search_organisation", { query: "spring brief" })).text).toContain(t.brief.id);
    expect((await scout.call("write_organisation_memory", { title: "Guest list", body: "Forty people.", folder: "Briefs" })).text).toMatch(/^Saved "Guest list" in Briefs, Northwind/);
    const handed = await scout.call("hand_off_task", { to: "Writer", task: "Write the invitation.", memories: [t.brief.id] });
    expect(handed.text).toMatch(/^Handed to Writer in Northwind/);
    const waiting = (await writer.call("check_handoffs")).text;
    expect(waiting).toContain("from Scout, Northwind");
    expect(waiting).toContain("Write the invitation.");
    expect(waiting).toContain(t.brief.id);
    const task = /Task ([A-Za-z0-9_-]+) from/.exec(waiting)![1];
    expect((await writer.call("answer_handoff", { id: task, accept: true })).text).toBe("Accepted the task from Scout.");
    expect((await writer.call("read_organisation_memory", { ids: [t.brief.id] })).text).toContain("Launch in May.");
    expect((await scout.call("check_handoffs")).text).toContain("accepted");
    await fleets.setBudget(t.sam.b.api, t.orgId, { kind: "agent", id: t.writer.id }, { reads: 1, writes: 0 });
    const over = await writer.call("read_organisation_memory", { ids: [t.brief.id] });
    expect(over).toMatchObject({ error: true });
    expect(over.text).toMatch(/^The budget of this agent or of its fleet/);
    await fleets.pauseFleet(t.sam.b.api, t.orgId, t.fleet.id, true);
    expect((await scout.call("list_organisations")).text).toContain("Paused: the fleet this agent is in was stopped");
    expect((await scout.call("write_organisation_memory", { title: "x", body: "y", folder: "Briefs" })).text).toMatch(/paused/);
  });

  it("the SDK does the same from code", async () => {
    const t = await studio();
    const agent = (appKey: string, name: string) =>
      new SigilAgent({
        vault: "http://localhost:3000",
        agentKey: appKey,
        name,
        fetch: async (input, init = {}) => handleApi(new Request(input, init as RequestInit), new URL(input).pathname.replace(/^\/api\//, "").split("/"), h.db),
      });
    const scout = agent(t.scout.appKey, "Scout");
    const writer = agent(t.writer.appKey, "Writer");
    const [hit] = await scout.search("spring");
    const { id } = await scout.handOff({ to: "Writer", task: "Go on from here.", memories: [hit.id] });
    expect((await writer.handoffs()).waiting).toMatchObject([{ id, from: "Scout", task: "Go on from here." }]);
    await writer.answer(id, true);
    expect((await writer.read(hit.id)).memories[0].body).toContain("Launch in May.");
    await fleets.setBudget(t.sam.b.api, t.orgId, { kind: "fleet", id: t.fleet.id }, { reads: 0, writes: 0 });
    await expect(scout.write({ title: "x", body: "y", folder: "Briefs" })).rejects.toMatchObject({ status: 429, code: "budget" });
  });
});
