// Time capsules: sealed on the owner's device, kept back by the node until
// the date comes or the event happens, opened in the browser of a person they
// are for, and every step written to the owner's read log. The node never
// holds a capsule key, a share or the content in readable form.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ageOpensAt, capsuleOpenProof, encodeBoxPublicKey, newBoxKeyPair, confirmCapsule as sealConfirmation, newCapsuleKey, openCapsuleNote, randomBytes, sealCapsule, sealCapsuleKept, type CapsuleTrigger } from "@sigil/core";
import { count, dumpDb, harness, signedUp, type Harness } from "./helpers";
import * as ops from "../src/vault/ops";
import * as capsules from "../src/vault/capsuleOps";
import * as legacy from "../src/vault/legacyOps";
import { capsuleNow, capsuleTick, setCapsuleClockAhead } from "../src/server/capsules";
import type { Api } from "../src/vault/api";

const CANARY = "CANARY-capsule-plaintext-9e4";
const DAY = 86_400_000;

let h: Harness;
beforeEach(() => {
  h = harness();
  setCapsuleClockAhead(0);
});
afterEach(() => {
  setCapsuleClockAhead(0);
  delete process.env.SIGIL_DEV_TOOLS;
});

type Who = Awaited<ReturnType<typeof signedUp>>;
const load = (who: { b: { api: Api }; vault: ops.Unlocked }) => ops.loadVault(who.b.api, who.vault);
const person = (label: string, who: Who) => ({ label, publicKey: who.data.boxPublic! });
const inDays = (n: number): CapsuleTrigger => ({ kind: "date", opensAt: new Date(Date.now() + n * DAY).toISOString() });

async function seal(owner: Who, over: Partial<capsules.CapsuleDraft>) {
  const data = await load(owner);
  return capsules.createCapsule(owner.b.api, owner.vault, data, {
    owner: "Sam",
    title: "For your eighteenth birthday",
    message: `Dear Mia. ${CANARY}`,
    memoryIds: [],
    self: false,
    people: [],
    trigger: inDays(30),
    confirmers: [],
    ...over,
  });
}

function steps(): [string, string][] {
  return (h.db.prepare("SELECT app_id, memory_id FROM read_log WHERE kind = 'legacy' AND memory_id LIKE 'capsule-%' ORDER BY at, rowid").all() as { app_id: string; memory_id: string }[]).map((r) => [
    capsules.parseCapsuleStep(r.memory_id)?.step ?? r.memory_id,
    r.app_id,
  ]);
}

describe("sealing a capsule", () => {
  it("stores only sealed boxes and envelopes, and the owner keeps the outside and no key", async () => {
    const owner = await signedUp(h);
    const mia = await signedUp(h);
    const folder = owner.data.folders[0];
    const memory = await ops.createMemory(owner.b.api, folder, { title: "The day you were born", body: `It snowed all morning. ${CANARY}-memory` });
    const made = await seal(owner, { people: [person("Mia", mia)], self: true, memoryIds: [memory.id] });

    expect(made.mine).toHaveLength(1);
    const mine = made.mine[0];
    expect(mine.record).toMatchObject({ owner: "Sam", title: "For your eighteenth birthday", message: true, memories: 1, trigger: { kind: "date" } });
    expect(mine.record!.recipients.map((r) => [r.label, r.self])).toEqual([["Sam", true], ["Mia", false]]);
    expect(mine.server).toMatchObject({ lock: "time", threshold: null, unlockedAt: null });
    expect(mine.server.recipients.map((r) => [r.hasVault, r.openedAt])).toEqual([[true, null], [true, null]]);
    expect(capsules.ownStatus(mine)).toBe("locked");
    expect(JSON.stringify(mine.record)).not.toContain(CANARY);
    // A capsule for yourself shows up among the capsules for you, locked like any other.
    expect(made.forMe).toHaveLength(1);
    expect(made.forMe[0].note).toMatchObject({ self: true, title: "For your eighteenth birthday" });

    // Nothing readable reached the node or its database.
    const db = dumpDb(h.db);
    for (const text of [db, h.sent.join("\n")]) {
      expect(text).not.toContain(CANARY);
      expect(text).not.toContain("eighteenth");
      expect(text).not.toContain("snowed");
      for (const word of ["Mia", "Sam"]) expect(text).not.toContain(`"${word}"`);
    }
    expect(count(h.db, "SELECT COUNT(*) AS n FROM capsule_recipients WHERE key_box IS NOT NULL")).toBe(2);
    expect(steps()).toEqual([["sealed", "capsule"]]);

    // The export says what was sealed, for whom and when it opens.
    const exported = ops.buildExport(await load(owner), []);
    expect(exported.capsules).toMatchObject([{ title: "For your eighteenth birthday", for: ["yourself", "Mia"], opens: { kind: "date" }, unlockedAt: null, openedBy: [] }]);
    expect(JSON.stringify(exported.capsules)).not.toContain(CANARY);
    expect(ops.buildExport(await load(mia), []).capsulesForYou).toMatchObject([{ from: "Sam", title: "For your eighteenth birthday", state: "locked" }]);
  });

  it("refuses a date that has passed, on the device and on the node", async () => {
    const owner = await signedUp(h);
    const mia = await signedUp(h);
    await expect(seal(owner, { people: [person("Mia", mia)], trigger: inDays(-1) })).rejects.toMatchObject({ code: "past" });
    // A device with a wrong clock, or a request made by hand, is refused by the node's own clock.
    const data = await load(owner);
    const sealed = await sealCapsule(owner.vault.key, {
      owner: "Sam",
      title: "T",
      message: "m",
      memories: [],
      trigger: inDays(-1),
      recipients: [{ id: "rcp-late-0001", label: "Mia", publicKey: mia.data.boxPublic!, self: false }],
      now: Date.now() - 10 * DAY,
    });
    await expect(owner.b.api.post("capsules", sealed)).rejects.toMatchObject({ code: "past" });
    expect(data.capsules.mine).toEqual([]);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM capsules")).toBe(0);
  });

  it("refuses this vault's own code as another person, and as the one who confirms", async () => {
    const owner = await signedUp(h);
    const ana = await signedUp(h);
    await expect(seal(owner, { people: [person("Me", owner)] })).rejects.toMatchObject({ code: "own_vault" });
    await expect(seal(owner, { self: true, trigger: { kind: "people", event: "I moved", threshold: 1 }, confirmers: [person("Me", owner)] })).rejects.toMatchObject({ code: "own_vault" });
    // The node refuses it too when the request is made by hand.
    const sealed = await sealCapsule(owner.vault.key, {
      owner: "Sam",
      title: "T",
      message: "m",
      memories: [],
      trigger: { kind: "people", event: "I moved", threshold: 1 },
      recipients: [{ id: "rcp-hand-0001", label: "Ana", publicKey: ana.data.boxPublic!, self: false }],
      confirmers: [{ id: "cnf-hand-0001", label: "Me", publicKey: owner.data.boxPublic! }],
    });
    await expect(owner.b.api.post("capsules", sealed)).rejects.toMatchObject({ code: "own_vault" });
  });

  it("refuses a box of the whole key for a capsule opened by people, and a capsule without one for a date", async () => {
    const owner = await signedUp(h);
    const mia = await signedUp(h);
    const ana = await signedUp(h);
    const byPeople = await sealCapsule(owner.vault.key, {
      owner: "Sam",
      title: "T",
      message: "m",
      memories: [],
      trigger: { kind: "people", event: "It happened", threshold: 1 },
      recipients: [{ id: "rcp-shape-001", label: "Mia", publicKey: mia.data.boxPublic!, self: false }],
      confirmers: [{ id: "cnf-shape-001", label: "Ana", publicKey: ana.data.boxPublic! }],
    });
    const byDate = await sealCapsule(owner.vault.key, { owner: "Sam", title: "T", message: "m", memories: [], trigger: inDays(3), recipients: [{ id: "rcp-shape-002", label: "Mia", publicKey: mia.data.boxPublic!, self: false }] });
    await expect(owner.b.api.post("capsules", { ...byPeople, recipients: [{ ...byPeople.recipients[0], keyBox: byDate.recipients[0].keyBox }] })).rejects.toMatchObject({ status: 400 });
    await expect(owner.b.api.post("capsules", { ...byDate, recipients: [{ ...byDate.recipients[0], keyBox: null }] })).rejects.toMatchObject({ status: 400 });
    await expect(owner.b.api.post("capsules", { ...byDate, lock: "people", opensAt: null, threshold: 1 })).rejects.toMatchObject({ status: 400 });
    await expect(owner.b.api.post("capsules", { ...byDate, confirmers: byPeople.confirmers })).rejects.toMatchObject({ status: 400 });
    // The same capsule cannot be stored twice.
    await owner.b.api.post("capsules", byDate);
    await expect(owner.b.api.post("capsules", byDate)).rejects.toMatchObject({ code: "taken" });
  });

  it("needs a signed-in vault", async () => {
    expect((await h.raw("GET", "capsules")).status).toBe(401);
    expect((await h.raw("POST", "capsules", { body: {} })).status).toBe(401);
  });
});

describe("a capsule that opens on a date", () => {
  it("stays locked until the node's clock passes the date, then opens for the person it is for and is written to the owner's log", async () => {
    const owner = await signedUp(h);
    const mia = await signedUp(h);
    const folder = owner.data.folders[0];
    const memory = await ops.createMemory(owner.b.api, folder, { title: "The day you were born", body: "It snowed all morning." });
    const made = await seal(owner, { people: [person("Mia", mia)], memoryIds: [memory.id], trigger: inDays(30) });
    const id = made.made;

    // Mia sees the outside at once, and nothing else.
    let hers = (await load(mia)).capsules.forMe;
    expect(hers).toHaveLength(1);
    expect(hers[0].note).toMatchObject({ owner: "Sam", label: "Mia", title: "For your eighteenth birthday", message: true, memories: 1, opens: { kind: "date" } });
    expect(hers[0].server).toMatchObject({ state: "locked", openedAt: null, kept: false });
    await expect(mia.b.api.get(`capsules/${id}/content`)).rejects.toMatchObject({ status: 403, code: "locked" });
    await expect(capsules.openCapsule(mia.b.api, mia.vault, mia.data.box!, hers[0])).rejects.toMatchObject({ code: "locked" });
    await expect(mia.b.api.post(`capsules/${id}/opened`, { kept: await sealCapsuleKept(mia.vault.key, { v: 1, capsuleId: id, content: { v: 1, capsuleId: id, owner: "", title: "", message: "", memories: [], sealedAt: "" }, openedAt: "" }), proof: "0".repeat(64) })).rejects.toMatchObject({ code: "locked" });
    // Neither the vault payload nor the capsule list carries the key box or the content while it is locked.
    const raw = JSON.stringify(await mia.b.api.get("capsules")) + JSON.stringify(await mia.b.api.get("vault"));
    const stored = h.db.prepare("SELECT r.key_box, c.content FROM capsule_recipients r JOIN capsules c ON c.id = r.capsule_id").get() as { key_box: string; content: string };
    expect(raw).not.toContain(stored.key_box);
    expect(raw).not.toContain(stored.content);

    // A day before: still locked. The timer running changes nothing.
    setCapsuleClockAhead(29 * DAY);
    capsuleTick(h.db);
    expect((await load(mia)).capsules.forMe[0].server.state).toBe("locked");
    await expect(mia.b.api.get(`capsules/${id}/content`)).rejects.toMatchObject({ code: "locked" });

    // The date comes.
    setCapsuleClockAhead(30 * DAY + 60_000);
    hers = (await load(mia)).capsules.forMe;
    expect(hers[0].server.state).toBe("open");
    const kept = await capsules.openCapsule(mia.b.api, mia.vault, mia.data.box!, hers[0]);
    expect(kept.content).toMatchObject({ owner: "Sam", title: "For your eighteenth birthday", message: `Dear Mia. ${CANARY}` });
    expect(kept.content.memories).toMatchObject([{ title: "The day you were born", body: "It snowed all morning.", folder: folder.name }]);

    // Her own copy stays readable, under her own key.
    hers = (await load(mia)).capsules.forMe;
    expect(hers[0].server).toMatchObject({ state: "open", kept: true });
    expect(hers[0].server.openedAt).toBeTruthy();
    expect((await capsules.readKept(mia.b.api, mia.vault, id)).content.message).toContain(CANARY);
    expect(dumpDb(h.db)).not.toContain(CANARY);

    // The owner sees who opened it, and the log has every step, once.
    const mine = (await load(owner)).capsules.mine[0];
    expect(capsules.ownStatus(mine)).toBe("opened");
    const miaId = mine.record!.recipients[0].id;
    expect(steps()).toEqual([["sealed", "capsule"], ["date-came", id], ["opened", miaId]]);
    await capsules.openCapsule(mia.b.api, mia.vault, mia.data.box!, hers[0]);
    capsuleTick(h.db);
    expect(steps()).toHaveLength(3);
    const log = await ops.loadLog(owner.b.api);
    expect(log.entries.filter((e) => e.memoryId?.startsWith("capsule-")).map((e) => e.kind)).toEqual(["legacy", "legacy", "legacy"]);
  });

  it("is unlocked by the node's timer too, and stays unlocked", async () => {
    const owner = await signedUp(h);
    const made = await seal(owner, { self: true, trigger: inDays(2) });
    capsuleTick(h.db, Date.now() + DAY);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM capsules WHERE unlocked_at IS NOT NULL")).toBe(0);
    capsuleTick(h.db, Date.now() + 2 * DAY + 1000);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM capsules WHERE unlocked_at IS NOT NULL")).toBe(1);
    // The clock going back does not lock it again.
    const mine = (await load(owner)).capsules;
    expect(mine.forMe[0].server.state).toBe("open");
    const kept = await capsules.openCapsule(owner.b.api, owner.vault, owner.data.box!, mine.forMe[0]);
    expect(kept.content.message).toContain(CANARY);
    expect(steps().map((s) => s[0])).toEqual(["sealed", "date-came", "opened"]);
    expect(made.made).toBe(mine.mine[0].id);
  });

  it("does not open for anyone it is not for, and not without the capsule key", async () => {
    const owner = await signedUp(h);
    const mia = await signedUp(h);
    const eve = await signedUp(h);
    const made = await seal(owner, { people: [person("Mia", mia)], trigger: inDays(1) });
    setCapsuleClockAhead(2 * DAY);
    expect((await load(eve)).capsules.forMe).toEqual([]);
    await expect(eve.b.api.get(`capsules/${made.made}/content`)).rejects.toMatchObject({ code: "not_recipient" });
    await expect(owner.b.api.get(`capsules/${made.made}/content`)).rejects.toMatchObject({ code: "not_recipient" });
    await expect(eve.b.api.get(`capsules/${made.made}/kept`)).rejects.toMatchObject({ code: "not_recipient" });
    await expect(mia.b.api.get(`capsules/${made.made}/kept`)).rejects.toMatchObject({ code: "not_opened" });
    // Saying "opened" takes a value only the capsule key gives.
    const fake = await sealCapsuleKept(mia.vault.key, { v: 1, capsuleId: made.made, content: { v: 1, capsuleId: made.made, owner: "", title: "", message: "", memories: [], sealedAt: "" }, openedAt: "" });
    await expect(mia.b.api.post(`capsules/${made.made}/opened`, { kept: fake, proof: capsuleOpenProof(newCapsuleKey(), made.made) })).rejects.toMatchObject({ code: "not_opened" });
    expect(steps().map((s) => s[0])).toEqual(["sealed", "date-came"]);
  });

  it("tells the owner whether a vault with the code they gave is on this node", async () => {
    const owner = await signedUp(h);
    const mia = await signedUp(h);
    // A code that is well formed but belongs to no vault here: the capsule is kept, and the owner is told.
    const nobody = encodeBoxPublicKey(newBoxKeyPair().publicKey);
    const made = await seal(owner, { people: [person("Mia", mia), { label: "Noa", publicKey: nobody }] });
    expect(made.mine[0].server.recipients.map((r) => r.hasVault)).toEqual([true, false]);
  });
});

describe("a capsule that opens at an age", () => {
  it("is a date to the node, worked out on the device from a date of birth the node never sees", async () => {
    const owner = await signedUp(h);
    const mia = await signedUp(h);
    const born = `${new Date().getFullYear() - 10}-01-15`;
    const opensAt = ageOpensAt(born, 18);
    const made = await seal(owner, { people: [person("Mia", mia)], trigger: { kind: "age", who: "Mia", born, age: 18, opensAt: "" } });
    expect(made.mine[0].server).toMatchObject({ lock: "time", opensAt });
    expect(made.mine[0].record!.trigger).toEqual({ kind: "age", who: "Mia", born, age: 18, opensAt });
    expect(dumpDb(h.db)).not.toContain(born);
    expect(h.sent.join("\n")).not.toContain(born);

    const hers = (await load(mia)).capsules.forMe[0];
    expect(hers.note!.opens).toEqual({ kind: "age", who: "Mia", age: 18, opensAt });
    expect(hers.server.state).toBe("locked");
    // The day before the birthday it is locked; on the birthday it opens.
    setCapsuleClockAhead(Date.parse(opensAt) - Date.now() - DAY);
    await expect(capsules.openCapsule(mia.b.api, mia.vault, mia.data.box!, hers)).rejects.toMatchObject({ code: "locked" });
    setCapsuleClockAhead(Date.parse(opensAt) - Date.now() + 1000);
    const kept = await capsules.openCapsule(mia.b.api, mia.vault, mia.data.box!, (await load(mia)).capsules.forMe[0]);
    expect(kept.content.message).toContain(CANARY);
  });
});

describe("a capsule that opens when the legacy plan is released", () => {
  async function withPlan() {
    const owner = await signedUp(h);
    const ana = await signedUp(h);
    const mia = await signedUp(h);
    const data = await load(owner);
    await legacy.saveLegacy(owner.b.api, owner.vault, data, {
      owner: "Sam",
      periodDays: 90,
      threshold: 1,
      includeModel: false,
      people: [{ id: "person-ana-1", label: "Ana", publicKey: ana.data.boxPublic, invite: null, folderIds: [data.folders[0].id], self: false }],
    });
    return { owner, ana, mia };
  }

  function ownerAway(days: number) {
    const id = String((h.db.prepare("SELECT user_id FROM legacy_plans").get() as { user_id: string }).user_id);
    h.db.prepare("UPDATE users SET last_active_at = ? WHERE id = ?").run(new Date(Date.now() - days * DAY).toISOString(), id);
  }

  it("needs a legacy plan to wait for", async () => {
    const owner = await signedUp(h);
    const mia = await signedUp(h);
    await expect(seal(owner, { people: [person("Mia", mia)], trigger: { kind: "legacy" } })).rejects.toMatchObject({ code: "no_plan" });
    const sealed = await sealCapsule(owner.vault.key, { owner: "Sam", title: "T", message: "m", memories: [], trigger: { kind: "legacy" }, recipients: [{ id: "rcp-noplan-01", label: "Mia", publicKey: mia.data.boxPublic!, self: false }] });
    await expect(owner.b.api.post("capsules", sealed)).rejects.toMatchObject({ code: "no_plan" });
  });

  it("stays locked while the owner is around, and through the period ending, until a trusted person really opens the plan", async () => {
    const s = await withPlan();
    const made = await seal(s.owner, { people: [person("Mia", s.mia)], trigger: { kind: "legacy" } });
    expect(made.mine[0].server).toMatchObject({ lock: "legacy", opensAt: null });
    let hers = (await load(s.mia)).capsules.forMe[0];
    expect(hers.note!.opens).toEqual({ kind: "legacy" });
    await expect(capsules.openCapsule(s.mia.b.api, s.mia.vault, s.mia.data.box!, hers)).rejects.toMatchObject({ code: "locked" });
    // No date opens it.
    setCapsuleClockAhead(50 * 365 * DAY);
    capsuleTick(h.db);
    await expect(s.mia.b.api.get(`capsules/${made.made}/content`)).rejects.toMatchObject({ code: "locked" });
    setCapsuleClockAhead(0);

    // The whole period passes: the plan may be released, but nobody has opened it yet.
    ownerAway(91);
    capsuleTick(h.db);
    expect((await load(s.mia)).capsules.forMe[0].server.state).toBe("locked");

    // Ana combines the shares and opens the plan. That is the release.
    const ana = (await load(s.ana)).trusted[0];
    await legacy.requestRelease(s.ana.b.api, ana.planId);
    const fresh = (await load(s.ana)).trusted[0];
    await legacy.openRelease(s.ana.b.api, s.ana.vault, s.ana.data.box!, fresh);

    hers = (await load(s.mia)).capsules.forMe[0];
    expect(hers.server.state).toBe("open");
    const kept = await capsules.openCapsule(s.mia.b.api, s.mia.vault, s.mia.data.box!, hers);
    expect(kept.content.message).toContain(CANARY);
    expect(steps().map((x) => x[0])).toEqual(["sealed", "legacy-released", "opened"]);
  });

  it("stays unlocked when the owner comes back and seals the plan again", async () => {
    const s = await withPlan();
    const made = await seal(s.owner, { people: [person("Mia", s.mia)], trigger: { kind: "legacy" } });
    ownerAway(91);
    const ana = (await load(s.ana)).trusted[0];
    await legacy.requestRelease(s.ana.b.api, ana.planId);
    await legacy.openRelease(s.ana.b.api, s.ana.vault, s.ana.data.box!, (await load(s.ana)).trusted[0]);
    // The owner is back: the plan is sealed again and is no longer released.
    const data = await load(s.owner);
    await legacy.resealLegacy(s.owner.b.api, s.owner.vault, data);
    expect((await load(s.owner)).legacy.plan?.releasedAt).toBeNull();
    const hers = (await load(s.mia)).capsules.forMe[0];
    expect(hers.server.state).toBe("open");
    expect((await capsules.openCapsule(s.mia.b.api, s.mia.vault, s.mia.data.box!, hers)).capsuleId).toBe(made.made);
  });
});

describe("a capsule that opens when people confirm an event", () => {
  async function setup(threshold = 2) {
    const owner = await signedUp(h);
    const mia = await signedUp(h);
    const ana = await signedUp(h);
    const ben = await signedUp(h);
    const cy = await signedUp(h);
    const made = await seal(owner, {
      people: [person("Mia", mia)],
      self: true,
      trigger: { kind: "people", event: "Mia has finished school", threshold },
      confirmers: [person("Ana", ana), person("Ben", ben), person("Cy", cy)],
    });
    return { owner, mia, ana, ben, cy, id: made.made, made };
  }
  const asked = async (who: Who) => (await load(who)).capsules.toConfirm[0];

  it("keeps no box of the whole key on the node, and tells each person asked what to confirm", async () => {
    const s = await setup();
    expect(s.made.mine[0].server).toMatchObject({ lock: "people", threshold: 2, opensAt: null });
    expect(count(h.db, "SELECT COUNT(*) AS n FROM capsule_recipients WHERE key_box IS NOT NULL")).toBe(0);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM capsule_confirmers")).toBe(3);
    const ana = await asked(s.ana);
    expect(ana.mine?.payload).toMatchObject({ owner: "Sam", label: "Ana", event: "Mia has finished school", threshold: 2, total: 3 });
    expect(ana.mine?.payload.recipients.map((r) => r.label)).toEqual(["Sam", "Mia"]);
    expect(ana.server).toMatchObject({ confirmedAt: null, confirmed: 0, threshold: 2 });
    // Someone who was not asked sees nothing to confirm, and the event's words are nowhere readable.
    expect((await load(s.mia)).capsules.toConfirm).toEqual([]);
    expect(dumpDb(h.db)).not.toContain("finished school");
    expect(h.sent.join("\n")).not.toContain("finished school");
  });

  it("opens once enough of them confirmed, and not one confirmation earlier", async () => {
    const s = await setup();
    await capsules.confirmEvent(s.ana.b.api, await asked(s.ana));
    let hers = (await load(s.mia)).capsules.forMe[0];
    expect(hers.server).toMatchObject({ state: "locked", confirmed: 1, threshold: 2 });
    await expect(capsules.openCapsule(s.mia.b.api, s.mia.vault, s.mia.data.box!, hers)).rejects.toMatchObject({ code: "locked" });
    // Time does not open it either.
    setCapsuleClockAhead(80 * 365 * DAY);
    capsuleTick(h.db);
    await expect(s.mia.b.api.get(`capsules/${s.id}/content`)).rejects.toMatchObject({ code: "locked" });
    setCapsuleClockAhead(0);

    await capsules.confirmEvent(s.cy.b.api, await asked(s.cy));
    hers = (await load(s.mia)).capsules.forMe[0];
    expect(hers.server).toMatchObject({ state: "open", confirmed: 2 });
    const kept = await capsules.openCapsule(s.mia.b.api, s.mia.vault, s.mia.data.box!, hers);
    expect(kept.content.message).toBe(`Dear Mia. ${CANARY}`);

    // The owner, who sealed it for themselves too, opens their own.
    const mine = (await load(s.owner)).capsules;
    expect((await capsules.openCapsule(s.owner.b.api, s.owner.vault, s.owner.data.box!, mine.forMe[0])).content.message).toContain(CANARY);
    const record = mine.mine[0].record!;
    const id = (label: string) => record.confirmers.find((c) => c.label === label)!.id;
    expect(steps()).toEqual([
      ["sealed", "capsule"],
      ["confirmed", id("Ana")],
      ["confirmed", id("Cy")],
      ["confirmed-enough", s.id],
      ["opened", record.recipients[1].id],
      ["opened", record.recipients[0].id],
    ]);
    expect((await load(s.owner)).capsules.mine[0].server.confirmers.map((c) => !!c.confirmedAt)).toEqual([true, false, true]);
    expect(dumpDb(h.db)).not.toContain(CANARY);
  });

  it("cannot be opened by the node handing out what it holds early: one share is not the key", async () => {
    const s = await setup();
    await capsules.confirmEvent(s.ana.b.api, await asked(s.ana));
    // Everything the node holds for Mia after one confirmation, handed to her as if the capsule were unlocked.
    const hers = (await load(s.mia)).capsules.forMe[0];
    const passes = h.db.prepare("SELECT from_id AS \"from\", sealed FROM capsule_passes WHERE to_id = ?").all(hers.recipientId) as { from: string; sealed: string }[];
    expect(passes).toHaveLength(1);
    h.db.prepare("UPDATE capsules SET unlocked_at = ? WHERE id = ?").run(new Date().toISOString(), s.id);
    await expect(capsules.openCapsule(s.mia.b.api, s.mia.vault, s.mia.data.box!, hers)).rejects.toMatchObject({ code: "too_few" });
    expect(count(h.db, "SELECT COUNT(*) AS n FROM capsule_recipients WHERE opened_at IS NOT NULL")).toBe(0);
  });

  it("takes each confirmation once, only from a person who was asked, and with a share for everyone the capsule is for", async () => {
    const s = await setup();
    const ana = await asked(s.ana);
    const passes = sealConfirmation(ana.mine!.payload, ana.mine!.share);
    await expect(s.mia.b.api.post(`capsules/${s.id}/confirm`, { passes })).rejects.toMatchObject({ code: "not_confirmer" });
    await expect(s.owner.b.api.post(`capsules/${s.id}/confirm`, { passes })).rejects.toMatchObject({ code: "not_confirmer" });
    await expect(s.ana.b.api.post(`capsules/${s.id}/confirm`, { passes: passes.slice(0, 1) })).rejects.toMatchObject({ status: 400 });
    await expect(s.ana.b.api.post(`capsules/${s.id}/confirm`, { passes: [passes[0], { ...passes[0] }] })).rejects.toMatchObject({ status: 400 });
    await capsules.confirmEvent(s.ana.b.api, ana);
    await expect(capsules.confirmEvent(s.ana.b.api, ana)).rejects.toMatchObject({ code: "confirmed" });
    expect((await asked(s.ana)).server).toMatchObject({ confirmed: 1 });
    expect((await asked(s.ana)).server.confirmedAt).toBeTruthy();
    expect(steps().filter((x) => x[0] === "confirmed")).toHaveLength(1);
  });

  it("leaves out a share that was swapped on the way, and opens with the rest", async () => {
    const s = await setup();
    await capsules.confirmEvent(s.ana.b.api, await asked(s.ana));
    await capsules.confirmEvent(s.ben.b.api, await asked(s.ben));
    await capsules.confirmEvent(s.cy.b.api, await asked(s.cy));
    const hers = (await load(s.mia)).capsules.forMe[0];
    // The node swaps Ben's box for one it made itself, sealed to Mia's public key.
    const ben = await asked(s.ben);
    const forged = sealConfirmation(ben.mine!.payload, randomBytes(ben.mine!.share.length)).find((p) => p.to === hers.recipientId)!;
    h.db.prepare("UPDATE capsule_passes SET sealed = ? WHERE from_id = ? AND to_id = ?").run(forged.sealed, ben.confirmerId, hers.recipientId);
    const kept = await capsules.openCapsule(s.mia.b.api, s.mia.vault, s.mia.data.box!, hers);
    expect(kept.content.message).toContain(CANARY);
  });

  it("opens with one confirmation when the owner asked for one", async () => {
    const s = await setup(1);
    await capsules.confirmEvent(s.ben.b.api, await asked(s.ben));
    const hers = (await load(s.mia)).capsules.forMe[0];
    expect(hers.server.state).toBe("open");
    expect((await capsules.openCapsule(s.mia.b.api, s.mia.vault, s.mia.data.box!, hers)).content.title).toBe("For your eighteenth birthday");
  });
});

describe("throwing a capsule away", () => {
  it("deletes everything sealed for it, for the owner alone, and not once it was opened", async () => {
    const owner = await signedUp(h);
    const mia = await signedUp(h);
    const ana = await signedUp(h);
    const a = await seal(owner, { people: [person("Mia", mia)], trigger: { kind: "people", event: "It happened", threshold: 1 }, confirmers: [person("Ana", ana)] });
    await expect(capsules.discardCapsule(mia.b.api, a.made)).rejects.toMatchObject({ status: 404 });
    await capsules.discardCapsule(owner.b.api, a.made);
    for (const table of ["capsules", "capsule_recipients", "capsule_confirmers", "capsule_passes"]) expect(count(h.db, `SELECT COUNT(*) AS n FROM ${table}`)).toBe(0);
    expect((await load(mia)).capsules.forMe).toEqual([]);
    expect((await load(ana)).capsules.toConfirm).toEqual([]);
    await expect(capsules.discardCapsule(owner.b.api, a.made)).rejects.toMatchObject({ status: 404 });

    const b = await seal(owner, { people: [person("Mia", mia)], trigger: inDays(1) });
    setCapsuleClockAhead(2 * DAY);
    await capsules.openCapsule(mia.b.api, mia.vault, mia.data.box!, (await load(mia)).capsules.forMe[0]);
    await expect(capsules.discardCapsule(owner.b.api, b.made)).rejects.toMatchObject({ code: "opened" });
    expect((await capsules.readKept(mia.b.api, mia.vault, b.made)).content.message).toContain(CANARY);
    expect(steps().map((x) => x[0])).toEqual(["sealed", "thrown-away", "sealed", "date-came", "opened"]);
  });

  it("goes with the vault when the vault is deleted", async () => {
    const owner = await signedUp(h);
    const mia = await signedUp(h);
    await seal(owner, { people: [person("Mia", mia)] });
    const id = String((h.db.prepare("SELECT user_id FROM capsules").get() as { user_id: string }).user_id);
    h.db.prepare("DELETE FROM users WHERE id = ?").run(id);
    for (const table of ["capsules", "capsule_recipients"]) expect(count(h.db, `SELECT COUNT(*) AS n FROM ${table}`)).toBe(0);
  });
});

describe("the capsule clock", () => {
  it("is the machine's clock, and can be moved only on a node run for tests", async () => {
    const owner = await signedUp(h);
    expect(Math.abs(capsuleNow() - Date.now())).toBeLessThan(50);
    await expect(owner.b.api.post("dev/capsule-clock", { aheadMs: 5 * DAY })).rejects.toMatchObject({ status: 404 });
    expect(Math.abs(capsuleNow() - Date.now())).toBeLessThan(50);
    process.env.SIGIL_DEV_TOOLS = "on";
    await owner.b.api.post("dev/capsule-clock", { aheadMs: 5 * DAY });
    expect(capsuleNow() - Date.now()).toBeGreaterThan(5 * DAY - 50);
    expect(Date.parse((await load(owner)).capsules.now) - Date.now()).toBeGreaterThan(5 * DAY - 5000);
    expect((await h.raw("POST", "dev/capsule-clock", { body: { aheadMs: 0 } })).status).toBe(401);
  });
});

describe("what the read log says", () => {
  it("names the step and the capsule, and nothing of what is inside", async () => {
    const owner = await signedUp(h);
    const made = await seal(owner, { self: true, trigger: inDays(1) });
    setCapsuleClockAhead(2 * DAY);
    const mine = (await load(owner)).capsules;
    await capsules.openCapsule(owner.b.api, owner.vault, owner.data.box!, mine.forMe[0]);
    const log = await ops.loadLog(owner.b.api);
    const lines = log.entries.filter((e) => e.memoryId?.startsWith("capsule-")).map((e) => capsules.parseCapsuleStep(e.memoryId));
    expect(lines.map((l) => l?.step).sort()).toEqual(["date-came", "opened", "sealed"]);
    expect(new Set(lines.map((l) => l?.capsuleId))).toEqual(new Set([made.made]));
    expect(capsules.parseCapsuleStep("recovery-dealt")).toBeNull();
    expect(capsules.parseCapsuleStep(null)).toBeNull();
    // The note of a capsule opens only for the vault it was sealed to.
    const other = await signedUp(h);
    expect(() => openCapsuleNote(other.data.box!, { capsuleId: made.made, recipientId: mine.forMe[0].recipientId, sealed: mine.forMe[0].server.note })).toThrow();
  });
});
