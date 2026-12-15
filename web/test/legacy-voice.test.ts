// A legacy self that speaks in the owner's voice, through the real server and
// three vaults: the owner writes something for each person and lets the legacy
// self speak in their voice; after the release each person holds only their own
// words, the voice quotes only from the folders that person receives, every
// answer is sealed into the owner's log, and the server holds nothing readable.
// The model is played by the test: no call leaves the machine.

import { beforeEach, describe, expect, it } from "vitest";
import { cleanRules, MAX_LEGACY_WORDS, type ModelCaller, type ModelRequest } from "@sigil/core";
import { dumpDb, harness, signedUp, type Harness } from "./helpers";
import * as ops from "../src/vault/ops";
import * as legacy from "../src/vault/legacyOps";
import * as self from "../src/vault/selfOps";
import type { Api } from "../src/vault/api";

const FAMILY = "CANARY-voice-family-plaintext-41a";
const WORK = "CANARY-voice-work-plaintext-77c";
const FOR_ANA = "CANARY-words-ana-plaintext-0e2";
const FOR_BEN = "CANARY-words-ben-plaintext-b19";
const DAY = 86_400_000;

const notes = [
  "walked the dog. rain again. didn't mind it.",
  "bees are fine. the hive is loud. can't wait for june.",
  "called mum. she's well. we talked for an hour.",
  "fixed the gate. it's not pretty. it holds.",
  "read all night. didn't sleep. no regrets.",
  "we planted beans. they're up already. so quick.",
  "long day. short walk. early bed.",
  "the roof leaks. i'll fix it. not today.",
  "snow came early. the car won't start. i walked instead.",
  "made soup. too much salt. ate it anyway.",
  "the neighbour waved. i waved back. that's enough for one day.",
  "wrote a little. deleted most. kept one line.",
];

let h: Harness;
beforeEach(() => {
  h = harness();
});

function recorder(reply: string) {
  const seen: ModelRequest[] = [];
  const model: ModelCaller = {
    provider: "anthropic",
    model: "test-model",
    async complete(req) {
      seen.push(req);
      return reply;
    },
  };
  return { model, seen };
}

const load = (who: { b: { api: Api }; vault: ops.Unlocked }) => ops.loadVault(who.b.api, who.vault);

async function setup(voice: legacy.LegacyDraft["voice"] = { on: true, folderIds: null, lessons: false }) {
  const owner = await signedUp(h);
  const family = await ops.addFolder(owner.b.api, owner.vault, "Family");
  const work = await ops.addFolder(owner.b.api, owner.vault, "Work");
  for (const [i, body] of notes.entries()) await ops.createMemory(owner.b.api, family, { title: `Day ${i + 1}`, body });
  await ops.createMemory(owner.b.api, family, { title: "The bees", body: `The summer house is where we kept the bees, every year. ${FAMILY} I loved it there.` });
  await ops.createMemory(owner.b.api, work, { title: "Handover", body: `The handover notes for the office are in the grey folder. ${WORK} Ask the others.` });
  const ana = await signedUp(h);
  const ben = await signedUp(h);
  const data = await ops.loadVault(owner.b.api, owner.vault);
  const draft: legacy.LegacyDraft = {
    owner: "Sam",
    periodDays: 90,
    threshold: 2,
    includeModel: false,
    voice,
    people: [
      { id: "person-ana-1", label: "Ana", publicKey: ana.data.boxPublic, invite: null, folderIds: [family.id], self: true, words: `Dear Ana,\n\nThe hive is yours now. ${FOR_ANA} Look after it.\n\nWith love,\nSam` },
      { id: "person-ben-1", label: "Ben", publicKey: ben.data.boxPublic, invite: null, folderIds: [work.id], self: true, words: `Ben, the office keys are in the drawer. ${FOR_BEN} Thank you for everything.` },
    ],
  };
  const state = await legacy.saveLegacy(owner.b.api, owner.vault, data, draft);
  return { owner, ana, ben, family, work, draft, state };
}

function ownerAway() {
  h.db.prepare("UPDATE users SET last_active_at = ? WHERE id = (SELECT user_id FROM legacy_plans)").run(new Date(Date.now() - 91 * DAY).toISOString());
}

/** Both ask, both pass, both open: each ends with their own bundle. */
async function released(s: Awaited<ReturnType<typeof setup>>) {
  ownerAway();
  for (const who of [s.ana, s.ben]) await legacy.requestRelease(who.b.api, (await load(who)).trusted[0].planId);
  for (const who of [s.ana, s.ben]) await legacy.passToRequesters(who.b.api, (await load(who)).trusted[0]);
  const ana = await legacy.openRelease(s.ana.b.api, s.ana.vault, s.ana.data.box!, (await load(s.ana)).trusted[0]);
  const ben = await legacy.openRelease(s.ben.b.api, s.ben.vault, s.ben.data.box!, (await load(s.ben)).trusted[0]);
  return { ana, ben };
}

describe("sealing words and a voice into a plan", () => {
  it("keeps every word sealed: the server and the wire hold nothing readable", async () => {
    const s = await setup();
    expect(s.state.record?.voice).toEqual({ on: true, folderIds: null, lessons: false });
    expect(s.state.record?.people.map((p) => (p.words ?? "").includes("CANARY"))).toEqual([true, true]);
    const everything = dumpDb(h.db) + h.sent.join("\n");
    for (const canary of [FAMILY, WORK, FOR_ANA, FOR_BEN]) expect(everything).not.toContain(canary);
    // Not a habit either: how the owner writes stays on the owner's device and in the sealed bundles.
    expect(everything).not.toContain("Writes short sentences");
  });

  it("tells each person before any release that there are words and a voice, and nothing can be opened yet", async () => {
    const s = await setup();
    const ana = (await load(s.ana)).trusted[0];
    expect(ana.note).toMatchObject({ owner: "Sam", label: "Ana", self: true, words: true, voice: true });
    expect(ana.state).toBe("waiting");
    expect(ana.mine).toBeNull();
    await expect(s.ana.b.api.get(`legacy/plans/${ana.planId}/bundle`)).rejects.toMatchObject({ status: 403 });
    await expect(legacy.askLegacySelf(s.ana.b.api, { v: 1, planId: ana.planId, epoch: 1, trusteeId: ana.personId, owner: "Sam", ownerKey: null, folders: [], self: null, words: "", voice: null, sealedAt: "" }, { folders: [], memories: [] }, recorder("x").model, "Are you there?")).rejects.toThrow(
      "did not leave you",
    );
  });

  it("refuses words that are too long, and takes a record with twelve full letters", async () => {
    const s = await setup();
    const data = await load(s.owner);
    const long = { ...s.draft, people: [{ ...s.draft.people[0], words: "x".repeat(MAX_LEGACY_WORDS + 1) }, s.draft.people[1]] };
    await expect(legacy.saveLegacy(s.owner.b.api, s.owner.vault, data, long)).rejects.toThrow(/longer than 6000 characters/);
    const full = { ...s.draft, people: s.draft.people.map((p) => ({ ...p, words: "å".repeat(MAX_LEGACY_WORDS) })) };
    const next = await legacy.saveLegacy(s.owner.b.api, s.owner.vault, data, full);
    expect(next.plan?.epoch).toBe(2);
    expect(next.record?.people[0].words).toHaveLength(MAX_LEGACY_WORDS);
  });

  it("waits while the vault is still opening, unless a new folder key cannot wait", async () => {
    const s = await setup();
    const data = { ...(await load(s.owner)), opening: { left: 3, total: 14 } };
    await expect(legacy.resealLegacy(s.owner.b.api, s.owner.vault, data)).rejects.toThrow(/still opening/);
    const next = await legacy.resealLegacy(s.owner.b.api, s.owner.vault, data, { partial: true });
    expect(next?.plan?.epoch).toBe(2);
  });
});

describe("after the release", () => {
  it("gives each person their own words, and a voice that quotes only what they receive", async () => {
    const s = await setup();
    const { ana, ben } = await released(s);
    expect(ana.bundle.words).toContain(FOR_ANA);
    expect(ben.bundle.words).toContain(FOR_BEN);
    expect(JSON.stringify(ana.bundle)).not.toContain(FOR_BEN);
    expect(JSON.stringify(ben.bundle)).not.toContain(FOR_ANA);
    // The same counted habits for both; the quoted passages differ.
    expect(ana.bundle.voice!.habits).toEqual(ben.bundle.voice!.habits);
    expect(ana.bundle.voice!.habits).toContain("Starts sentences without a capital letter.");
    expect(ana.bundle.voice!.texts).toBe(15);
    expect(JSON.stringify(ana.bundle.voice)).not.toContain(WORK);
    expect(JSON.stringify(ben.bundle.voice)).not.toContain(FAMILY);
    expect(ana.bundle.voice!.phrases).toContain('Opens with "Dear Ana,"');
    // Ben cannot open Ana's bundle with the same shares: the server gives each only their own.
    const anaAgain = (await load(s.ana)).trusted[0];
    expect(anaAgain.kept?.bundle.words).toContain(FOR_ANA);
  });

  it("answers in the owner's voice from the folders and the words, and seals the question and answer into the owner's log", async () => {
    const s = await setup();
    const { ana } = await released(s);
    const vault = await legacy.loadReleased(s.ana.b.api, ana.bundle);
    const { model, seen } = recorder("the hive is yours now [1]. we kept bees every year [2].");
    const answer = await legacy.askLegacySelf(s.ana.b.api, ana.bundle, vault, model, "What about the bees and the hive?");
    expect(answer.text).toBe("the hive is yours now [1]. we kept bees every year [2].");
    expect(answer.citations[0]).toMatchObject({ id: `words-${ana.planId}`, title: "What Sam wrote for you" });
    expect(answer.citations[1].title).toBe("The bees");

    const system = seen[0].system;
    expect(system).toContain("legacy mode");
    expect(system).toContain("<voice>");
    expect(system).toContain("- Starts sentences without a capital letter.");
    expect(system).toContain("Write in the owner's own voice");
    expect(system).toContain(FOR_ANA);
    // Nothing of what Ben was left, and nothing from the folder Ana does not receive.
    expect(system).not.toContain(FOR_BEN);
    expect(system).not.toContain(WORK);

    const back = await load(s.owner);
    const log = await ops.loadLog(s.owner.b.api);
    const entry = log.entries.find((e) => e.memoryId?.startsWith("ask-"))!;
    expect(entry).toMatchObject({ kind: "legacy", appId: "person-ana-1", count: 2 });
    const note = legacy.openLegacyAskNote(back.box!, back.legacy.plan!.id, entry);
    expect(note).toMatchObject({ via: "legacy", voice: true, question: "What about the bees and the hive?", answer: "the hive is yours now [1]. we kept bees every year [2]." });
    // The server kept the note sealed: not the question, not the answer, not the words.
    const everything = dumpDb(h.db) + h.sent.join("\n");
    for (const text of ["What about the bees", "the hive is yours now", FOR_ANA, FOR_BEN, FAMILY, WORK]) expect(everything).not.toContain(text);
  });

  it("keeps the owner's rules above the voice", async () => {
    const owner = await signedUp(h);
    const ana = await signedUp(h);
    let data = await load(owner);
    await ops.createMemory(owner.b.api, data.folders[0], { title: "Savings", body: "The money is in the blue account." });
    await self.saveRules(owner.b.api, owner.vault, cleanRules({ ...data.self, name: "Sam's AI self", folderIds: [data.folders[0].id], denyTopics: ["money"], neverSay: ["blue account"] }));
    data = await load(owner);
    await legacy.saveLegacy(owner.b.api, owner.vault, data, {
      owner: "Sam",
      periodDays: 90,
      threshold: 1,
      includeModel: false,
      voice: { on: true, folderIds: null, lessons: false },
      people: [{ id: "person-ana-1", label: "Ana", publicKey: ana.data.boxPublic, invite: null, folderIds: [data.folders[0].id], self: true, words: "Ana, be kind to yourself. That is all I ask of you." }],
    });
    ownerAway();
    const t = (await load(ana)).trusted[0];
    await legacy.requestRelease(ana.b.api, t.planId);
    const kept = await legacy.openRelease(ana.b.api, ana.vault, ana.data.box!, (await load(ana)).trusted[0]);
    const vault = await legacy.loadReleased(ana.b.api, kept.bundle);
    const quiet = recorder("never called");
    expect(await legacy.askLegacySelf(ana.b.api, kept.bundle, vault, quiet.model, "Where is the money?")).toMatchObject({ refused: "denied_topic", usedModel: false });
    expect(quiet.seen).toHaveLength(0);
    const slips = recorder("it is in the blue account [2].");
    expect(await legacy.askLegacySelf(ana.b.api, kept.bundle, vault, slips.model, "What did you save?")).toMatchObject({ refused: "never_say", text: "I can't answer that one here." });
  });

  it("speaks without a voice when the owner left it off, and still has the words at hand", async () => {
    const s = await setup({ on: false, folderIds: null, lessons: false });
    const { ana } = await released(s);
    expect(ana.bundle.voice).toBeNull();
    const vault = await legacy.loadReleased(s.ana.b.api, ana.bundle);
    const { model, seen } = recorder("The hive is yours now [1].");
    await legacy.askLegacySelf(s.ana.b.api, ana.bundle, vault, model, "What about the hive?");
    expect(seen[0].system).not.toContain("<voice>");
    expect(seen[0].system).toContain(FOR_ANA);
    const back = await load(s.owner);
    const entry = (await ops.loadLog(s.owner.b.api)).entries.find((e) => e.memoryId?.startsWith("ask-"))!;
    expect(legacy.openLegacyAskNote(back.box!, back.legacy.plan!.id, entry)?.voice).toBeUndefined();
  });

  it("learns only from the folders the owner chose", async () => {
    const s = await setup();
    const data = await load(s.owner);
    // Only Work: one short text, too little to count habits from.
    const next = await legacy.saveLegacy(s.owner.b.api, s.owner.vault, data, { ...s.draft, voice: { on: true, folderIds: [s.work.id], lessons: false } });
    expect(next.record?.voice.folderIds).toEqual([s.work.id]);
    const { ana } = await released(s);
    expect(ana.bundle.voice?.habits ?? []).toEqual([]);
    // What is quoted to Ana still comes from her own folder and her words.
    expect(JSON.stringify(ana.bundle.voice)).not.toContain(WORK);
    expect(ana.bundle.voice?.samples[0]).toContain(FOR_ANA);
  });

  it("puts the words and the choices in the owner's export", async () => {
    const s = await setup();
    const data = await load(s.owner);
    const out = ops.buildExport(data, []);
    expect(out.legacy?.voice).toEqual({ on: true, lessons: false, learnFrom: null });
    expect(out.legacy?.people[0].words).toContain(FOR_ANA);
  });
});
