// Last instructions: written and signed on the owner's device, kept by the
// node as a signed directive and sealed hand-overs, and carried out once, when
// the owner's legacy plan is released: what was to be deleted is deleted for
// real, what was kept is left as it is, what was passed on is handed over.
// Every step is written to the owner's read log.

import { beforeEach, describe, expect, it } from "vitest";
import { formatVaultCode, sealInstructions, vaultSigningKey, verifyInstructions, type InstructionOwnerRule, type OpenFolder } from "@sigil/core";
import { count, dumpDb, harness, signedUp, type Harness } from "./helpers";
import * as ops from "../src/vault/ops";
import * as legacy from "../src/vault/legacyOps";
import * as instructions from "../src/vault/instructionOps";
import { createAgent } from "../src/vault/agentOps";
import { carryOutInstructions } from "../src/server/instructions";
import type { Api } from "../src/vault/api";

const CANARY = "CANARY-instructions-plaintext-3b8";
const DAY = 86_400_000;

let h: Harness;
beforeEach(() => {
  h = harness();
});

type Who = Awaited<ReturnType<typeof signedUp>>;
const load = (who: { b: { api: Api }; vault: ops.Unlocked }) => ops.loadVault(who.b.api, who.vault);
const person = (label: string, who: Who) => ({ label, publicKey: who.data.boxPublic! });
const key = (who: Who) => who.data.boxPublic!;

function steps(): [string, string, number][] {
  return (h.db.prepare("SELECT app_id, memory_id, count FROM read_log WHERE kind = 'legacy' AND memory_id LIKE 'instructions-%' ORDER BY at, rowid").all() as { app_id: string; memory_id: string; count: number }[]).map((r) => [
    instructions.parseInstructionStep(r.memory_id)?.step ?? r.memory_id,
    r.app_id,
    r.count,
  ]);
}

/** Sam with three folders, a legacy plan that names Ana, and Mia and Ben to pass things on to. */
async function world() {
  const owner = await signedUp(h);
  const ana = await signedUp(h);
  const mia = await signedUp(h);
  const ben = await signedUp(h);
  const notes = owner.data.folders[0];
  const diary = await ops.addFolder(owner.b.api, owner.vault, "Diary");
  const recipes = await ops.addFolder(owner.b.api, owner.vault, "Recipes");
  const letter = await ops.createMemory(owner.b.api, diary, { title: "A letter to Mia", body: `Dear Mia. ${CANARY}-letter` });
  const march = await ops.createMemory(owner.b.api, diary, { title: "March", body: `It rained. ${CANARY}-march` });
  const bread = await ops.createMemory(owner.b.api, recipes, { title: "Bread", body: `Flour, water, salt. ${CANARY}-bread` });
  const todo = await ops.createMemory(owner.b.api, notes, { title: "Todo", body: `Call back. ${CANARY}-todo` });
  const data = await load(owner);
  await legacy.saveLegacy(owner.b.api, owner.vault, data, {
    owner: "Sam",
    periodDays: 90,
    threshold: 1,
    includeModel: false,
    people: [{ id: "person-ana-1", label: "Ana", publicKey: key(ana), invite: null, folderIds: [notes.id], self: false }],
  });
  return { owner, ana, mia, ben, notes, diary, recipes, letter, march, bread, todo };
}
type World = Awaited<ReturnType<typeof world>>;

async function sign(owner: Who, draft: Omit<instructions.InstructionDraft, "owner">) {
  return instructions.signInstructions(owner.b.api, owner.vault, await load(owner), { owner: "Sam", ...draft });
}

/** Diary is deleted, Recipes goes to Mia and Ben, the letter goes to Mia as a copy, Notes is kept. */
function standard(w: World): Omit<instructions.InstructionDraft, "owner"> {
  return {
    people: [person("Mia", w.mia), person("Ben", w.ben)],
    rules: [
      { kind: "folder", id: w.diary.id, action: "delete", to: [] },
      { kind: "folder", id: w.recipes.id, action: "pass", to: [key(w.mia), key(w.ben)] },
      { kind: "folder", id: w.notes.id, action: "keep", to: [] },
      { kind: "memory", id: w.letter.id, action: "pass", to: [key(w.mia)] },
    ],
  };
}

function ownerAway(days: number) {
  const id = String((h.db.prepare("SELECT user_id FROM legacy_plans").get() as { user_id: string }).user_id);
  h.db.prepare("UPDATE users SET last_active_at = ? WHERE id = ?").run(new Date(Date.now() - days * DAY).toISOString(), id);
}

/** The whole period passes and Ana combines the shares and opens the plan: that is the release. */
async function release(w: World) {
  ownerAway(91);
  const ana = (await load(w.ana)).trusted[0];
  await legacy.requestRelease(w.ana.b.api, ana.planId);
  await legacy.openRelease(w.ana.b.api, w.ana.vault, w.ana.data.box!, (await load(w.ana)).trusted[0]);
}

describe("writing a set", () => {
  it("stores a signed directive of ids and sealed boxes, and the owner keeps the set with names", async () => {
    const w = await world();
    const state = await sign(w.owner, standard(w));
    const mine = state.mine!;
    expect(mine.server).toMatchObject({ epoch: 1, state: "waiting", carriedAt: null, result: null });
    expect(mine.server.heirs.map((x) => [x.hasVault, x.releasedAt, x.openedAt])).toEqual([[true, null, null], [true, null, null]]);
    expect(mine.record).toMatchObject({ owner: "Sam", epoch: 1 });
    expect(mine.record!.heirs.map((x) => x.label)).toEqual(["Mia", "Ben"]);
    expect(mine.record!.rules.map((r) => [r.kind, r.name, r.action]).sort()).toEqual(
      [
        ["folder", "Diary", "delete"],
        ["folder", "Recipes", "pass"],
        ["folder", w.notes.name, "keep"],
        ["memory", "A letter to Mia", "pass"],
      ].sort(),
    );
    // The device checked that the node holds the set this vault signed.
    expect(mine.directive).not.toBeNull();
    expect(mine.directive!.rules).toHaveLength(4);
    expect(mine.server.signingKey).toBe((await vaultSigningKey(w.owner.vault.raw)).publicKey);

    // Nothing readable reached the node or its database: no text, no name, no folder key.
    const db = dumpDb(h.db);
    for (const text of [db, h.sent.join("\n")]) {
      expect(text).not.toContain(CANARY);
      expect(text).not.toContain("Diary");
      expect(text).not.toContain("Recipes");
      for (const word of ["Mia", "Ben", "Sam"]) expect(text).not.toContain(`"${word}"`);
    }
    expect(count(h.db, "SELECT COUNT(*) AS n FROM instruction_heirs")).toBe(2);
    expect(steps()).toEqual([["written", "instructions", 4]]);

    // The people named are told nothing before the day, not even that they are named.
    expect((await load(w.mia)).instructions.forMe).toEqual([]);
    await expect(w.mia.b.api.get(`instructions/handovers/${mine.id}`)).rejects.toMatchObject({ status: 404, code: "not_heir" });
    await expect(w.mia.b.api.get(`instructions/handovers/${mine.id}/folders`)).rejects.toMatchObject({ status: 404 });

    // The export says what was decided and for whom.
    const exported = ops.buildExport(await load(w.owner), []);
    expect(exported.lastInstructions).toMatchObject({ state: "waiting" });
    const recipes = exported.lastInstructions!.decisions.find((x) => x.name === "Recipes")!;
    expect({ ...recipes, to: [...recipes.to].sort() }).toEqual({ what: "folder", name: "Recipes", action: "pass", to: ["Ben", "Mia"] });
    expect(ops.buildExport(await load(w.mia), []).lastInstructions).toBeNull();
  });

  it("needs a legacy plan to wait for, on the device and on the node", async () => {
    const owner = await signedUp(h);
    const draft = { people: [], rules: [{ kind: "folder" as const, id: owner.data.folders[0].id, action: "keep" as const, to: [] }] };
    await expect(sign(owner, draft)).rejects.toMatchObject({ code: "no_plan" });
    const sealed = await sealInstructions(owner.vault.key, await vaultSigningKey(owner.vault.raw), { epoch: 1, owner: "Sam", heirs: [], rules: [{ ...draft.rules[0], name: "Notes" }], folders: [], memories: [] });
    await expect(owner.b.api.put("instructions", sealed)).rejects.toMatchObject({ code: "no_plan" });
    expect(count(h.db, "SELECT COUNT(*) AS n FROM instruction_sets")).toBe(0);
  });

  it("is refused by the node unless this vault's signing key signed exactly what was sent", async () => {
    const w = await world();
    const signer = await vaultSigningKey(w.owner.vault.raw);
    const other = await vaultSigningKey(w.mia.vault.raw);
    const data = await load(w.owner);
    const heirs = [{ id: "heir-mia-00001", label: "Mia", publicKey: key(w.mia) }];
    const rules: InstructionOwnerRule[] = [{ kind: "folder", id: w.recipes.id, action: "pass", to: ["heir-mia-00001"], name: "Recipes" }];
    const input = { epoch: 1, owner: "Sam", heirs, rules, folders: [data.folders.find((f) => f.id === w.recipes.id)! as OpenFolder], memories: [] };
    // Signed by another vault's key.
    await expect(w.owner.b.api.put("instructions", await sealInstructions(w.owner.vault.key, other, input))).rejects.toMatchObject({ code: "bad_signature" });
    const good = await sealInstructions(w.owner.vault.key, signer, input);
    // One decision changed after signing.
    await expect(w.owner.b.api.put("instructions", { ...good, directive: good.directive.replace('"pass"', '"keep"') })).rejects.toMatchObject({ code: "bad_signature" });
    // Another box put in the place of the one that was signed for.
    const swapped = await sealInstructions(w.owner.vault.key, signer, { ...input, id: good.id });
    await expect(w.owner.b.api.put("instructions", { ...good, heirs: swapped.heirs })).rejects.toMatchObject({ code: "invalid" });
    await expect(w.owner.b.api.put("instructions", { ...good, heirs: [] })).rejects.toMatchObject({ code: "invalid" });
    // The epoch on the outside is the one that was signed.
    await expect(w.owner.b.api.put("instructions", { ...good, epoch: 2 })).rejects.toMatchObject({ code: "invalid" });
    expect(count(h.db, "SELECT COUNT(*) AS n FROM instruction_sets")).toBe(0);
    await w.owner.b.api.put("instructions", good);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM instruction_sets")).toBe(1);
  });

  it("refuses what is not in the vault, this vault's own code, and a kept memory inside a folder that is passed on", async () => {
    const w = await world();
    const signer = await vaultSigningKey(w.owner.vault.raw);
    const put = (rules: InstructionOwnerRule[], heirs = [{ id: "heir-mia-00001", label: "Mia", publicKey: key(w.mia) }]) =>
      sealInstructions(w.owner.vault.key, signer, { epoch: 1, owner: "Sam", heirs, rules, folders: [w.recipes, w.diary], memories: [{ id: w.letter.id, title: "t", body: "b", folder: "Diary" }] }).then((s) => w.owner.b.api.put("instructions", s));
    await expect(put([{ kind: "folder", id: "folder-nowhere-1", action: "delete", to: [], name: "" }])).rejects.toMatchObject({ code: "gone" });
    await expect(put([{ kind: "memory", id: "memory-nowhere-1", action: "delete", to: [], name: "" }])).rejects.toMatchObject({ code: "gone" });
    // Another vault's folder is not in this vault either.
    await expect(put([{ kind: "folder", id: w.mia.data.folders[0].id, action: "delete", to: [], name: "" }])).rejects.toMatchObject({ code: "gone" });
    await expect(put([{ kind: "folder", id: w.recipes.id, action: "pass", to: ["heir-own-00001"], name: "" }], [{ id: "heir-own-00001", label: "Me", publicKey: key(w.owner) }])).rejects.toMatchObject({ code: "own_vault" });
    await expect(
      put([
        { kind: "folder", id: w.diary.id, action: "pass", to: ["heir-mia-00001"], name: "" },
        { kind: "memory", id: w.letter.id, action: "keep", to: [], name: "" },
      ]),
    ).rejects.toMatchObject({ code: "kept_in_passed" });
    // The device says the same before anything is sent.
    await expect(sign(w.owner, { people: [person("Me", w.owner)], rules: [{ kind: "folder", id: w.recipes.id, action: "pass", to: [key(w.owner)] }] })).rejects.toMatchObject({ code: "own_vault" });
    await expect(
      sign(w.owner, {
        people: [person("Mia", w.mia)],
        rules: [
          { kind: "folder", id: w.diary.id, action: "pass", to: [key(w.mia)] },
          { kind: "memory", id: w.letter.id, action: "keep", to: [] },
        ],
      }),
    ).rejects.toMatchObject({ code: "invalid" });
    expect(count(h.db, "SELECT COUNT(*) AS n FROM instruction_sets")).toBe(0);
  });

  it("needs a signed-in vault", async () => {
    expect((await h.raw("GET", "instructions")).status).toBe(401);
    expect((await h.raw("PUT", "instructions", { body: {} })).status).toBe(401);
    expect((await h.raw("DELETE", "instructions")).status).toBe(401);
    expect((await h.raw("GET", "instructions/handovers/set-00000001")).status).toBe(401);
    expect((await h.raw("POST", "instructions/handovers/set-00000001/opened", { body: {} })).status).toBe(401);
    expect((await h.raw("GET", "instructions/handovers/set-00000001/kept")).status).toBe(401);
    expect((await h.raw("GET", "instructions/handovers/set-00000001/folders")).status).toBe(401);
  });
});

describe("changing and taking back a set", () => {
  it("replaces the set whole under a higher epoch, with new boxes, and an older signed set cannot be put back", async () => {
    const w = await world();
    const first = (await sign(w.owner, standard(w))).mine!;
    const before = h.db.prepare("SELECT id, handover FROM instruction_heirs ORDER BY id").all() as { id: string; handover: string }[];
    const firstWire = JSON.parse(h.sent[h.sent.length - 1]);

    // Ben is taken out and the diary is kept after all.
    const second = (
      await sign(w.owner, {
        people: [person("Mia", w.mia)],
        rules: [
          { kind: "folder", id: w.recipes.id, action: "pass", to: [key(w.mia)] },
          { kind: "memory", id: w.letter.id, action: "pass", to: [key(w.mia)] },
        ],
      })
    ).mine!;
    expect(second.id).toBe(first.id);
    expect(second.server.epoch).toBe(2);
    expect(second.record!.heirs.map((x) => x.label)).toEqual(["Mia"]);
    // Mia keeps her id across the change; Ben's box is gone from the node.
    expect(second.record!.heirs[0].id).toBe(first.record!.heirs[0].id);
    const after = h.db.prepare("SELECT id, handover FROM instruction_heirs ORDER BY id").all() as { id: string; handover: string }[];
    expect(after).toHaveLength(1);
    expect(before.map((b) => b.handover)).not.toContain(after[0].handover);
    expect(steps().map((s) => s[0])).toEqual(["written", "changed"]);

    // The first set, though validly signed, is older.
    expect(verifyInstructions(firstWire)).not.toBeNull();
    await expect(w.owner.b.api.put("instructions", firstWire)).rejects.toMatchObject({ status: 409, code: "stale" });
    expect((await load(w.owner)).instructions.mine!.server.epoch).toBe(2);
  });

  it("taken back before the release, nothing of it ever happens", async () => {
    const w = await world();
    await sign(w.owner, standard(w));
    const state = await instructions.revokeInstructions(w.owner.b.api, w.owner.vault);
    expect(state.mine).toBeNull();
    expect(count(h.db, "SELECT COUNT(*) AS n FROM instruction_sets")).toBe(0);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM instruction_heirs")).toBe(0);
    await expect(instructions.revokeInstructions(w.owner.b.api, w.owner.vault)).rejects.toMatchObject({ status: 404 });

    await release(w);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM memories WHERE folder_id = ?", w.diary.id)).toBe(2);
    expect((await load(w.mia)).instructions.forMe).toEqual([]);
    expect(steps().map((s) => s[0])).toEqual(["written", "revoked"]);
  });

  it("tells the owner when the vault moved on since they signed", async () => {
    const w = await world();
    await sign(w.owner, standard(w));
    let data = await load(w.owner);
    expect(instructions.staleness(data, data.instructions.mine!.record!)).toEqual({ gone: [], edited: [] });
    await new Promise((r) => setTimeout(r, 5));
    await ops.updateMemory(w.owner.b.api, data.folders, data.memories.find((m) => m.id === w.letter.id)!, { body: "Dear Mia, a new ending." });
    await ops.removeFolder(w.owner.b.api, w.recipes.id);
    data = await load(w.owner);
    const stale = instructions.staleness(data, data.instructions.mine!.record!);
    expect(stale.edited.map((r) => r.name)).toEqual(["A letter to Mia"]);
    expect(stale.gone.map((r) => r.name)).toEqual(["Recipes"]);
    // The draft to change leaves out what is gone.
    expect(instructions.draftOf(data, data.instructions.mine!.record!).rules.map((r) => r.id)).not.toContain(w.recipes.id);
    expect(instructions.previewDraft(data, instructions.draftOf(data, data.instructions.mine!.record!)).problems).toEqual([]);
  });

  it("goes with the vault when the vault is deleted", async () => {
    const w = await world();
    await sign(w.owner, standard(w));
    await w.owner.b.api.del("account");
    expect(count(h.db, "SELECT COUNT(*) AS n FROM instruction_sets")).toBe(0);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM instruction_heirs")).toBe(0);
  });
});

describe("carrying a set out", () => {
  it("waits while the owner is around and through the period ending, until a trusted person really opens the plan", async () => {
    const w = await world();
    await sign(w.owner, standard(w));
    ownerAway(91);
    // The period is over and Ana asked, but nobody combined the shares yet.
    await legacy.requestRelease(w.ana.b.api, (await load(w.ana)).trusted[0].planId);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM memories WHERE folder_id = ?", w.diary.id)).toBe(2);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM instruction_sets WHERE state = 'waiting'")).toBe(1);
    expect((await load(w.mia)).instructions.forMe).toEqual([]);
    expect(steps().map((s) => s[0])).toEqual(["written"]);
  });

  it("deletes for real what was to be deleted, leaves what was kept, and hands over what was passed on", async () => {
    const w = await world();
    // Another vault and an app hold copies of the diary's key, and Ana's legacy bundle names the notes folder.
    const app = await ops.connectApp(w.owner.b.api, w.owner.vault, { name: "Editor", kind: "other" }, [w.diary, w.recipes]);
    await ops.shareFolder(w.owner.b.api, w.owner.vault, w.diary, formatVaultCode(key(w.ben)), "Ben", "Sam");
    expect(count(h.db, "SELECT COUNT(*) AS n FROM grants WHERE folder_id = ?", w.diary.id)).toBe(1);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM shares WHERE folder_id = ?", w.diary.id)).toBe(1);
    const diaryCipher = h.db.prepare("SELECT head, body FROM memories WHERE id = ?").get(w.march.id) as { head: string; body: string };
    const diaryKey = (h.db.prepare("SELECT wrapped_key FROM folders WHERE id = ?").get(w.diary.id) as { wrapped_key: string }).wrapped_key;
    const keptBefore = h.db.prepare("SELECT id, head, body, updated_at FROM memories WHERE folder_id = ?").all(w.notes.id);

    const set = (await sign(w.owner, standard(w))).mine!;
    await release(w);

    // Deleted: the diary's memories, the folder with its wrapped key, and every copy of that key the node held.
    expect(count(h.db, "SELECT COUNT(*) AS n FROM memories WHERE folder_id = ?", w.diary.id)).toBe(0);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM folders WHERE id = ?", w.diary.id)).toBe(0);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM grants WHERE folder_id = ?", w.diary.id)).toBe(0);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM shares WHERE folder_id = ?", w.diary.id)).toBe(0);
    const db = dumpDb(h.db);
    expect(db).not.toContain(diaryCipher.head);
    expect(db).not.toContain(diaryCipher.body);
    expect(db).not.toContain(diaryKey);
    // The app's grant for the folder that stays is untouched.
    expect(count(h.db, "SELECT COUNT(*) AS n FROM grants WHERE app_id = ? AND folder_id = ?", app.appId, w.recipes.id)).toBe(1);

    // Kept: the notes folder, byte for byte. Passed on: still in the owner's vault.
    expect(h.db.prepare("SELECT id, head, body, updated_at FROM memories WHERE folder_id = ?").all(w.notes.id)).toEqual(keptBefore);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM memories WHERE folder_id = ?", w.recipes.id)).toBe(1);

    // The node recorded what it did, rule by rule.
    const mine = (await instructions.loadInstructions(w.owner.b.api, w.owner.vault)).mine!;
    expect(mine.server.state).toBe("carried");
    expect(mine.server.carriedAt).not.toBeNull();
    const outcome = new Map(mine.server.result!.rules.map((r) => [`${r.kind}:${r.id}`, [r.outcome, r.count]]));
    expect(outcome.get(`folder:${w.diary.id}`)).toEqual(["destroyed", 2]);
    expect(outcome.get(`folder:${w.recipes.id}`)).toEqual(["passed", 2]);
    expect(outcome.get(`folder:${w.notes.id}`)).toEqual(["kept", 0]);
    expect(outcome.get(`memory:${w.letter.id}`)).toEqual(["passed", 1]);

    // Mia opens her hand-over in her own browser: the folder as it stands, and the letter as a copy though its folder is gone.
    const hers = (await load(w.mia)).instructions.forMe;
    expect(hers).toMatchObject([{ setId: set.id, openedAt: null, kept: false }]);
    const kept = await instructions.openHandover(w.mia.b.api, w.mia.vault, w.mia.data.box!, hers[0]);
    expect(kept.handover).toMatchObject({ owner: "Sam", label: "Mia" });
    const passed = await instructions.loadPassedOn(w.mia.b.api, kept.handover);
    expect(passed.folders.map((f) => f.name)).toEqual(["Recipes"]);
    expect(passed.memories.map((m) => [m.title, m.body])).toEqual([["Bread", `Flour, water, salt. ${CANARY}-bread`]]);
    expect(passed.copies.map((m) => [m.title, m.body, m.folder])).toEqual([["A letter to Mia", `Dear Mia. ${CANARY}-letter`, "Diary"]]);
    // Her copy stays in her vault under her own key.
    expect((await instructions.readKeptHandover(w.mia.b.api, w.mia.vault, set.id)).handover.memories[0].body).toContain(CANARY);
    expect((await load(w.mia)).instructions.forMe[0]).toMatchObject({ kept: true });

    // Ben was passed the folder and not the letter. Ana, a trusted person in the legacy plan, was passed nothing here.
    const his = await instructions.openHandover(w.ben.b.api, w.ben.vault, w.ben.data.box!, (await load(w.ben)).instructions.forMe[0]);
    expect(his.handover.memories).toEqual([]);
    expect((await instructions.loadPassedOn(w.ben.b.api, his.handover)).memories.map((m) => m.title)).toEqual(["Bread"]);
    expect((await load(w.ana)).instructions.forMe).toEqual([]);
    await expect(w.ana.b.api.get(`instructions/handovers/${set.id}`)).rejects.toMatchObject({ status: 404, code: "not_heir" });

    // Still nothing readable on the node.
    expect(dumpDb(h.db)).not.toContain(CANARY);
    expect(h.sent.join("\n")).not.toContain(CANARY);

    // Every step is in the owner's read log, under the kind the legacy plan uses.
    const heirId = (label: string) => set.record!.heirs.find((x) => x.label === label)!.id;
    expect(steps()).toEqual([
      ["written", "instructions", 4],
      ["deleted", set.id, 2],
      ["passed", set.id, 2],
      ["passed", set.id, 1],
      ["kept", set.id, 1],
      ["carried-out", set.id, 4],
      ["opened", heirId("Mia"), 1],
      ["read", heirId("Mia"), 1],
      ["opened", heirId("Ben"), 1],
      ["read", heirId("Ben"), 1],
    ]);
    const log = await ops.loadLog(w.owner.b.api);
    const lines = log.entries.filter((e) => e.memoryId?.startsWith("instructions-"));
    expect(new Set(lines.map((e) => e.kind))).toEqual(new Set(["legacy"]));
    const deleted = lines.map((e) => instructions.parseInstructionStep(e.memoryId)).find((l) => l?.step === "deleted");
    expect(deleted).toEqual({ step: "deleted", setId: set.id, ref: w.diary.id });
  });

  it("lets a rule on a memory win over the rule on its folder", async () => {
    const w = await world();
    const set = (
      await sign(w.owner, {
        people: [person("Mia", w.mia)],
        rules: [
          // The diary goes, except the letter. In the recipes, which are passed on, one memory is deleted. One note is deleted on its own.
          { kind: "folder", id: w.diary.id, action: "delete", to: [] },
          { kind: "memory", id: w.letter.id, action: "keep", to: [] },
          { kind: "folder", id: w.recipes.id, action: "pass", to: [key(w.mia)] },
          { kind: "memory", id: w.bread.id, action: "delete", to: [] },
          { kind: "memory", id: w.todo.id, action: "delete", to: [] },
        ],
      })
    ).mine!;
    const soup = await ops.createMemory(w.owner.b.api, w.recipes, { title: "Soup", body: "Written after signing." });
    await release(w);

    // The letter stays, so the diary is emptied of the rest and keeps its key.
    expect((h.db.prepare("SELECT id FROM memories WHERE folder_id = ?").all(w.diary.id) as { id: string }[]).map((m) => m.id)).toEqual([w.letter.id]);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM folders WHERE id = ?", w.diary.id)).toBe(1);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM memories WHERE id IN (?, ?)", w.bread.id, w.todo.id)).toBe(0);
    const outcome = new Map((await instructions.loadInstructions(w.owner.b.api, w.owner.vault)).mine!.server.result!.rules.map((r) => [`${r.kind}:${r.id}`, [r.outcome, r.count]]));
    expect(outcome.get(`folder:${w.diary.id}`)).toEqual(["emptied", 1]);
    expect(outcome.get(`memory:${w.letter.id}`)).toEqual(["kept", 0]);
    expect(outcome.get(`memory:${w.bread.id}`)).toEqual(["deleted", 1]);
    expect(steps().map((s) => s[0])).toEqual(["written", "deleted", "deleted", "emptied", "passed", "kept", "carried-out"]);

    // A folder is passed on as it stands on the day: without what was deleted, with what was written after signing.
    const kept = await instructions.openHandover(w.mia.b.api, w.mia.vault, w.mia.data.box!, (await load(w.mia)).instructions.forMe[0]);
    expect((await instructions.loadPassedOn(w.mia.b.api, kept.handover)).memories.map((m) => m.id)).toEqual([soup.id]);
    expect(set.record!.rules).toHaveLength(5);
  });

  it("holds a kept memory back from the people a folder was passed on to, even if it was moved in after signing", async () => {
    const w = await world();
    await sign(w.owner, {
      people: [person("Mia", w.mia)],
      rules: [
        { kind: "folder", id: w.recipes.id, action: "pass", to: [key(w.mia)] },
        { kind: "memory", id: w.todo.id, action: "keep", to: [] },
      ],
    });
    const data = await load(w.owner);
    await ops.updateMemory(w.owner.b.api, data.folders, data.memories.find((m) => m.id === w.todo.id)!, { folderId: w.recipes.id });
    await release(w);
    const kept = await instructions.openHandover(w.mia.b.api, w.mia.vault, w.mia.data.box!, (await load(w.mia)).instructions.forMe[0]);
    const sent = await w.mia.b.api.get<{ memories: { id: string }[] }>(`instructions/handovers/${kept.setId}/folders`);
    expect(sent.memories.map((m) => m.id)).toEqual([w.bread.id]);
  });

  it("empties the last folder and leaves it, so the vault still opens", async () => {
    const w = await world();
    await sign(w.owner, { people: [], rules: [w.notes, w.diary, w.recipes].map((f) => ({ kind: "folder" as const, id: f.id, action: "delete" as const, to: [] })) });
    await release(w);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM memories")).toBe(0);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM folders WHERE user_id = (SELECT user_id FROM legacy_plans)")).toBe(1);
    expect(steps().map((s) => s[0]).sort()).toEqual(["carried-out", "deleted", "deleted", "emptied", "written"]);
    const back = await load(w.owner);
    expect(back.folders).toHaveLength(1);
    expect(back.memories).toEqual([]);
  });

  it("deletes the earlier versions an agent's folder keeps, along with the memories", async () => {
    const w = await world();
    const agent = await createAgent(w.owner.b.api, w.owner.vault, { name: "Scribe", kind: "other", read: [], write: [], rules: { remember: true, recall: true, forget: false, handoff: true } });
    const first = await ops.createMemory(w.owner.b.api, agent.folder, { title: "Draft", body: `First version. ${CANARY}-v1` });
    const data = await load(w.owner);
    await ops.updateMemory(w.owner.b.api, data.folders, data.memories.find((m) => m.id === first.id)!, { body: "Second version." });
    const other = await ops.createMemory(w.owner.b.api, agent.folder, { title: "Other", body: "Stays." });
    expect(count(h.db, "SELECT COUNT(*) AS n FROM memory_history WHERE memory_id = ? AND deleted = 0", first.id)).toBe(2);

    await sign(w.owner, { people: [], rules: [{ kind: "memory", id: first.id, action: "delete", to: [] }] });
    await release(w);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM memory_history WHERE memory_id = ? AND body IS NOT NULL", first.id)).toBe(0);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM memory_history WHERE memory_id = ? AND body IS NOT NULL", other.id)).toBe(1);
  });

  it("skips what is no longer there, and happens once", async () => {
    const w = await world();
    await sign(w.owner, standard(w));
    await ops.removeFolder(w.owner.b.api, w.diary.id);
    await release(w);
    const mine = (await instructions.loadInstructions(w.owner.b.api, w.owner.vault)).mine!;
    expect(mine.server.result!.rules.find((r) => r.id === w.diary.id)).toMatchObject({ outcome: "gone", count: 0 });
    const before = steps();
    expect(before.map((s) => s[0])).toEqual(["written", "passed", "passed", "kept", "carried-out"]);
    // A second run, whatever starts it, does nothing.
    carryOutInstructions(h.db, String((h.db.prepare("SELECT user_id FROM instruction_sets").get() as { user_id: string }).user_id));
    expect(steps()).toEqual(before);
  });

  it("carries out nothing of a set that is no longer what the owner signed", async () => {
    const w = await world();
    const set = (await sign(w.owner, standard(w))).mine!;
    // Someone with the database turns "keep" into "delete" for the notes folder.
    const row = h.db.prepare("SELECT directive FROM instruction_sets").get() as { directive: string };
    h.db.prepare("UPDATE instruction_sets SET directive = ?").run(row.directive.replace('"action":"keep"', '"action":"delete"'));
    await release(w);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM memories")).toBe(4);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM folders WHERE id = ?", w.diary.id)).toBe(1);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM instruction_heirs WHERE released_at IS NOT NULL")).toBe(0);
    expect(steps().map((s) => s[0])).toEqual(["written", "refused"]);
    const mine = (await instructions.loadInstructions(w.owner.b.api, w.owner.vault)).mine!;
    expect(mine.server.state).toBe("refused");
    // The owner's device sees it too: what the node holds is not what this vault signed.
    expect(mine.directive).toBeNull();
    expect(mine.id).toBe(set.id);
    expect((await load(w.mia)).instructions.forMe).toEqual([]);
  });
});

describe("a hand-over", () => {
  it("is marked opened only with the value inside the box, and folders are read only after opening", async () => {
    const w = await world();
    const set = (await sign(w.owner, standard(w))).mine!;
    await release(w);
    await expect(w.mia.b.api.get(`instructions/handovers/${set.id}/folders`)).rejects.toMatchObject({ status: 403, code: "not_opened" });
    await expect(w.mia.b.api.get(`instructions/handovers/${set.id}/kept`)).rejects.toMatchObject({ status: 404, code: "not_opened" });
    const kept = await instructions.openHandover(w.ben.b.api, w.ben.vault, w.ben.data.box!, (await load(w.ben)).instructions.forMe[0]);
    // Ben's proof does not open Mia's box for the log.
    const envelope = (h.db.prepare("SELECT kept FROM instruction_heirs WHERE kept IS NOT NULL").get() as { kept: string }).kept;
    await expect(w.mia.b.api.post(`instructions/handovers/${set.id}/opened`, { kept: envelope, proof: kept.handover.proof })).rejects.toMatchObject({ status: 403, code: "not_opened" });
    expect(steps().filter((s) => s[0] === "opened")).toHaveLength(1);
    // Opening twice is logged once.
    await w.ben.b.api.post(`instructions/handovers/${set.id}/opened`, { kept: envelope, proof: kept.handover.proof });
    expect(steps().filter((s) => s[0] === "opened")).toHaveLength(1);
  });

  it("ends when the owner comes back and clears the set: what was deleted stays deleted, the folders are no longer read", async () => {
    const w = await world();
    const set = (await sign(w.owner, standard(w))).mine!;
    await release(w);
    const kept = await instructions.openHandover(w.mia.b.api, w.mia.vault, w.mia.data.box!, (await load(w.mia)).instructions.forMe[0]);

    // Sam is back. A new set cannot be signed over the one that was carried out, or while the plan still counts as released.
    await expect(sign(w.owner, { people: [], rules: [{ kind: "folder", id: w.notes.id, action: "keep", to: [] }] })).rejects.toMatchObject({ status: 409, code: "plan_released" });
    await legacy.resealLegacy(w.owner.b.api, w.owner.vault, await load(w.owner));
    await expect(sign(w.owner, { people: [], rules: [{ kind: "folder", id: w.notes.id, action: "keep", to: [] }] })).rejects.toMatchObject({ status: 409, code: "carried" });

    const state = await instructions.revokeInstructions(w.owner.b.api, w.owner.vault);
    expect(state.mine).toBeNull();
    expect(steps()[steps().length - 1][0]).toBe("cleared");
    expect(count(h.db, "SELECT COUNT(*) AS n FROM folders WHERE id = ?", w.diary.id)).toBe(0);
    await expect(instructions.loadPassedOn(w.mia.b.api, kept.handover)).rejects.toMatchObject({ status: 404 });
    expect((await load(w.mia)).instructions.forMe).toEqual([]);

    // A new set waits for a new release.
    const again = (await sign(w.owner, { people: [], rules: [{ kind: "folder", id: w.notes.id, action: "keep", to: [] }] })).mine!;
    expect(again.id).not.toBe(set.id);
    expect(again.server).toMatchObject({ epoch: 1, state: "waiting" });
  });
});

describe("what the read log says", () => {
  it("names the step, the set and the folder, memory or person, and nothing of what they hold", async () => {
    expect(instructions.parseInstructionStep("instructions-written.set-00000001")).toEqual({ step: "written", setId: "set-00000001", ref: null });
    expect(instructions.parseInstructionStep("instructions-carried-out.set-00000001")).toEqual({ step: "carried-out", setId: "set-00000001", ref: null });
    expect(instructions.parseInstructionStep("instructions-deleted.set-00000001.folder-0001")).toEqual({ step: "deleted", setId: "set-00000001", ref: "folder-0001" });
    expect(instructions.parseInstructionStep("capsule-sealed.set-00000001")).toBeNull();
    expect(instructions.parseInstructionStep("released")).toBeNull();
    expect(instructions.parseInstructionStep(null)).toBeNull();
  });
});
