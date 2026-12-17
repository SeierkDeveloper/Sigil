// Last instructions: what the owner's device signs and seals, what a person
// something is passed on to can open, and what the set comes to against the
// vault. The directive the node reads holds ids, keys and hashes only.

import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  cleanInstructionRules,
  DecryptError,
  encodeBoxPublicKey,
  importKey,
  instructionCopy,
  InstructionError,
  instructionHandoverHash,
  instructionOpenHash,
  MAX_INSTRUCTION_COPIES,
  MAX_INSTRUCTION_COPY_BODY,
  newBoxKeyPair,
  openInstructionHandover,
  openInstructionKept,
  openInstructionRecord,
  previewInstructions,
  randomBytes,
  sealInstructionKept,
  sealInstructions,
  signInstructions,
  toBase64Url,
  vaultSigningKey,
  verifyInstructions,
  type BoxKeyPair,
  type InstructionHeir,
  type InstructionInput,
  type InstructionOwnerRule,
  type InstructionRule,
  type InstructionVault,
} from "../src/index";

const CANARY = "CANARY-last-instructions-71c";
const NOW = Date.parse("2026-12-17T10:00:00.000Z");

const pub = (pair: BoxKeyPair) => encodeBoxPublicKey(pair.publicKey);
const heir = (label: string, pair: BoxKeyPair): InstructionHeir => ({ id: `heir-${label.toLowerCase()}-01`, label, publicKey: pub(pair) });

const FOLDERS = {
  diary: { id: "folder-diary-01", name: "Diary", raw: randomBytes(32) },
  recipes: { id: "folder-recipes-01", name: "Recipes", raw: randomBytes(32) },
  work: { id: "folder-work-0001", name: "Work", raw: randomBytes(32) },
};
const MEMORIES = [
  { id: "mem-letter-0001", title: "A letter to Mia", body: `Dear Mia. ${CANARY}`, folderId: FOLDERS.diary.id, folder: "Diary", editedAt: "2026-11-01T08:00:00.000Z" },
  { id: "mem-diary-00002", title: "March", body: "It rained.", folderId: FOLDERS.diary.id, folder: "Diary", editedAt: "2026-03-01T08:00:00.000Z" },
  { id: "mem-bread-00001", title: "Bread", body: "Flour, water, salt.", folderId: FOLDERS.recipes.id, folder: "Recipes", editedAt: "2026-02-01T08:00:00.000Z" },
  { id: "mem-notes-00001", title: "Notes", body: "Call back.", folderId: FOLDERS.work.id, folder: "Work", editedAt: "2026-05-01T08:00:00.000Z" },
];
const VAULT: InstructionVault = { folders: Object.values(FOLDERS).map((f) => ({ id: f.id, name: f.name })), memories: MEMORIES.map((m) => ({ id: m.id, folderId: m.folderId, title: m.title })) };

const rule = (kind: "folder" | "memory", id: string, action: "delete" | "keep" | "pass", to: string[] = [], name = ""): InstructionOwnerRule => ({ kind, id, action, to, name });

async function keys() {
  const raw = randomBytes(32);
  return { vaultKey: await importKey(raw), signer: await vaultSigningKey(raw) };
}

async function sealed(over: Partial<InstructionInput> = {}, people: { mia: BoxKeyPair; ben: BoxKeyPair } = { mia: newBoxKeyPair(), ben: newBoxKeyPair() }) {
  const k = await keys();
  const mia = heir("Mia", people.mia);
  const ben = heir("Ben", people.ben);
  const input: InstructionInput = {
    epoch: 1,
    owner: "Sam",
    heirs: [mia, ben],
    rules: [
      rule("folder", FOLDERS.diary.id, "delete", [], "Diary"),
      rule("folder", FOLDERS.recipes.id, "pass", [mia.id, ben.id], "Recipes"),
      rule("folder", FOLDERS.work.id, "keep", [], "Work"),
      { ...rule("memory", "mem-letter-0001", "pass", [mia.id], "A letter to Mia"), folder: "Diary", editedAt: MEMORIES[0].editedAt },
    ],
    folders: [FOLDERS.recipes],
    memories: [MEMORIES[0]],
    now: NOW,
    ...over,
  };
  return { ...k, people, mia, ben, input, set: await sealInstructions(k.vaultKey, k.signer, input) };
}

describe("the rules", () => {
  it("are put in one order, so the same set always gives the same signed text", () => {
    const a = cleanInstructionRules([rule("memory", "mem-bread-00001", "delete"), rule("folder", "folder-work-0001", "keep"), rule("folder", "folder-diary-01", "pass", ["heir-b-000001", "heir-a-000001"])], ["heir-a-000001", "heir-b-000001"]);
    expect(a.map((r) => `${r.kind}:${r.id}`)).toEqual(["folder:folder-diary-01", "folder:folder-work-0001", "memory:mem-bread-00001"]);
    expect(a[0].to).toEqual(["heir-a-000001", "heir-b-000001"]);
    // The names the owner's record carries are not part of what is signed.
    expect(Object.keys(a[0]).sort()).toEqual(["action", "id", "kind", "to"]);
  });

  it("refuse an empty set, a target named twice, passing on to nobody or to someone not in the set, and people on a rule that passes nothing on", () => {
    const bad = (rules: InstructionRule[], heirs: string[] = []) => {
      try {
        cleanInstructionRules(rules, heirs);
        return null;
      } catch (err) {
        expect(err).toBeInstanceOf(InstructionError);
        return (err as InstructionError).code;
      }
    };
    expect(bad([])).toBe("empty");
    expect(bad([rule("folder", "folder-diary-01", "delete"), rule("folder", "folder-diary-01", "keep")])).toBe("invalid");
    expect(bad([rule("folder", "folder-diary-01", "pass")])).toBe("no_people");
    expect(bad([rule("folder", "folder-diary-01", "pass", ["heir-x-000001"])], ["heir-a-000001"])).toBe("invalid");
    expect(bad([rule("folder", "folder-diary-01", "delete", ["heir-a-000001"])], ["heir-a-000001"])).toBe("invalid");
    expect(bad([{ kind: "folder", id: "short", action: "delete", to: [] }])).toBe("invalid");
    expect(bad([{ kind: "folder", id: "folder-diary-01", action: "burn" as "delete", to: [] }])).toBe("invalid");
    // The same folder and memory id may each have a rule: they are different things.
    expect(bad([rule("folder", "same-id-00001", "delete"), rule("memory", "same-id-00001", "keep")])).toBeNull();
  });
});

describe("signing a set", () => {
  it("gives a directive of ids, keys and hashes, signed by the vault's signing key, and nothing readable", async () => {
    const s = await sealed();
    const d = verifyInstructions(s.set);
    expect(d).not.toBeNull();
    expect(d).toMatchObject({ v: 1, setId: s.set.id, epoch: 1, signedAt: new Date(NOW).toISOString() });
    expect(s.set.signingKey).toBe(s.signer.publicKey);
    expect(d!.rules).toEqual([
      { kind: "folder", id: FOLDERS.diary.id, action: "delete", to: [] },
      { kind: "folder", id: FOLDERS.recipes.id, action: "pass", to: [s.ben.id, s.mia.id].sort() },
      { kind: "folder", id: FOLDERS.work.id, action: "keep", to: [] },
      { kind: "memory", id: "mem-letter-0001", action: "pass", to: [s.mia.id] },
    ]);
    expect(d!.heirs.map((h) => h.publicKey)).toEqual([s.mia.publicKey, s.ben.publicKey]);
    for (const h of d!.heirs) expect(h.handover).toBe(instructionHandoverHash(s.set.heirs.find((x) => x.id === h.id)!.handover));

    // What the node is handed says nothing a person could read.
    const wire = JSON.stringify(s.set);
    for (const word of [CANARY, "Diary", "Recipes", "A letter", "Sam", "Mia", "Ben", toBase64Url(FOLDERS.recipes.raw)]) expect(wire).not.toContain(word);
  });

  it("is refused once a byte of the directive, the signature or the key changes, and when the text is not the one form that is signed", async () => {
    const s = await sealed();
    expect(verifyInstructions({ ...s.set, directive: s.set.directive.replace('"delete"', '"keep"') })).toBeNull();
    expect(verifyInstructions({ ...s.set, directive: s.set.directive.replace('"epoch":1', '"epoch":2') })).toBeNull();
    const other = await keys();
    expect(verifyInstructions({ ...s.set, signingKey: other.signer.publicKey })).toBeNull();
    expect(verifyInstructions({ ...s.set, signature: s.set.signature.slice(0, -2) + (s.set.signature.endsWith("AA") ? "BB" : "AA") })).toBeNull();
    expect(verifyInstructions({ ...s.set, signature: "" })).toBeNull();
    // Signed by the right key, but spaced differently or with the rules out of order: not a directive.
    const d = JSON.parse(s.set.directive);
    const spaced = JSON.stringify(d, null, 1);
    const k = s.signer;
    const { ed25519 } = await import("@noble/curves/ed25519.js");
    const sign = (text: string) => ({ directive: text, signingKey: k.publicKey, signature: toBase64Url(ed25519.sign(new TextEncoder().encode(`sigil-last-instructions-v1\n${text}`), k.seed)) });
    expect(verifyInstructions(sign(spaced))).toBeNull();
    expect(verifyInstructions(sign(canonicalJson({ ...d, rules: [...d.rules].reverse() })))).toBeNull();
    expect(verifyInstructions(sign(canonicalJson({ ...d, heirs: [...d.heirs, { ...d.heirs[0], id: "heir-extra-001", publicKey: pub(newBoxKeyPair()) }] })))).toBeNull();
    expect(verifyInstructions(sign(canonicalJson(d)))).not.toBeNull();
  });

  it("signs the same directive to the same text whatever order the owner made the decisions in", async () => {
    const k = await keys();
    const d = { v: 1 as const, setId: "set-order-00001", epoch: 3, signedAt: new Date(NOW).toISOString(), rules: cleanInstructionRules([rule("memory", "mem-bread-00001", "delete"), rule("folder", "folder-work-0001", "keep")], []), heirs: [] };
    const again = { ...d, rules: cleanInstructionRules([rule("folder", "folder-work-0001", "keep"), rule("memory", "mem-bread-00001", "delete")], []) };
    expect(signInstructions(k.signer, d).directive).toBe(signInstructions(k.signer, again).directive);
    expect(signInstructions(k.signer, d).signature).toBe(signInstructions(k.signer, again).signature);
  });

  it("leaves out a person nothing is passed on to, and refuses a set that says nothing, has no name or names a vault twice", async () => {
    const s = await sealed({ rules: [rule("folder", FOLDERS.diary.id, "delete", [], "Diary")], folders: [], memories: [] });
    expect(s.set.heirs).toEqual([]);
    expect(verifyInstructions(s.set)!.heirs).toEqual([]);
    const k = await keys();
    const mia = heir("Mia", newBoxKeyPair());
    const base: InstructionInput = { epoch: 1, owner: "Sam", heirs: [mia], rules: [rule("folder", FOLDERS.recipes.id, "pass", [mia.id])], folders: [FOLDERS.recipes], memories: [] };
    await expect(sealInstructions(k.vaultKey, k.signer, { ...base, owner: "  " })).rejects.toMatchObject({ code: "invalid" });
    await expect(sealInstructions(k.vaultKey, k.signer, { ...base, rules: [] })).rejects.toMatchObject({ code: "empty" });
    await expect(sealInstructions(k.vaultKey, k.signer, { ...base, epoch: 0 })).rejects.toMatchObject({ code: "invalid" });
    await expect(sealInstructions(k.vaultKey, k.signer, { ...base, heirs: [mia, { ...mia, id: "heir-mia-00002" }] })).rejects.toMatchObject({ code: "invalid" });
    await expect(sealInstructions(k.vaultKey, k.signer, { ...base, folders: [] })).rejects.toMatchObject({ code: "no_folder" });
    await expect(sealInstructions(k.vaultKey, k.signer, { ...base, rules: [rule("memory", "mem-gone-00001", "pass", [mia.id])], folders: [] })).rejects.toMatchObject({ code: "no_memory" });
    const many = Array.from({ length: MAX_INSTRUCTION_COPIES + 1 }, (_, i) => ({ id: `mem-many-${String(i).padStart(5, "0")}`, title: `M${i}`, body: "b", folder: "Diary" }));
    await expect(sealInstructions(k.vaultKey, k.signer, { ...base, rules: many.map((m) => rule("memory", m.id, "pass", [mia.id])), folders: [], memories: many })).rejects.toMatchObject({ code: "too_many" });
  });
});

describe("a hand-over", () => {
  it("opens only with the vault key of the person it is for, and holds exactly what was passed on to them", async () => {
    const s = await sealed();
    const d = verifyInstructions(s.set)!;
    const box = (h: InstructionHeir) => s.set.heirs.find((x) => x.id === h.id)!.handover;
    const hers = openInstructionHandover(s.people.mia, { setId: s.set.id, epoch: 1, heirId: s.mia.id, sealed: box(s.mia) });
    expect(hers).toMatchObject({ owner: "Sam", label: "Mia", setId: s.set.id, heirId: s.mia.id, signedAt: new Date(NOW).toISOString() });
    expect(hers.folders).toEqual([{ id: FOLDERS.recipes.id, name: "Recipes", key: toBase64Url(FOLDERS.recipes.raw) }]);
    expect(hers.memories).toEqual([{ id: "mem-letter-0001", title: "A letter to Mia", body: `Dear Mia. ${CANARY}`, folder: "Diary", writtenAt: MEMORIES[0].editedAt }]);
    // The value she shows the node is the one whose hash the owner signed.
    expect(instructionOpenHash(hers.proof)).toBe(d.heirs.find((h) => h.id === s.mia.id)!.opened);

    // Ben was passed the folder, not the letter.
    const his = openInstructionHandover(s.people.ben, { setId: s.set.id, epoch: 1, heirId: s.ben.id, sealed: box(s.ben) });
    expect(his.folders.map((f) => f.id)).toEqual([FOLDERS.recipes.id]);
    expect(his.memories).toEqual([]);
    expect(his.proof).not.toBe(hers.proof);

    // Not for anyone else, and not as another person's or another version's box.
    expect(() => openInstructionHandover(s.people.ben, { setId: s.set.id, epoch: 1, heirId: s.mia.id, sealed: box(s.mia) })).toThrow();
    expect(() => openInstructionHandover(newBoxKeyPair(), { setId: s.set.id, epoch: 1, heirId: s.mia.id, sealed: box(s.mia) })).toThrow();
    expect(() => openInstructionHandover(s.people.mia, { setId: s.set.id, epoch: 2, heirId: s.mia.id, sealed: box(s.mia) })).toThrow();
    expect(() => openInstructionHandover(s.people.mia, { setId: "set-other-0001", epoch: 1, heirId: s.mia.id, sealed: box(s.mia) })).toThrow();
  });

  it("carries a long memory cut and marked", () => {
    const long = instructionCopy({ id: "mem-long-00001", title: "Long", body: "x".repeat(MAX_INSTRUCTION_COPY_BODY + 500), editedAt: "2026-01-01T00:00:00.000Z" }, "Diary");
    expect(long.body.length).toBeLessThan(MAX_INSTRUCTION_COPY_BODY + 60);
    expect(long.body.endsWith("[cut here when the instructions were signed]")).toBe(true);
    expect(instructionCopy({ id: "mem-short-0001", title: "Short", body: "as it is" }, "Diary")).toMatchObject({ body: "as it is", writtenAt: "" });
  });

  it("is kept by the person under their own vault key once opened", async () => {
    const s = await sealed();
    const hers = openInstructionHandover(s.people.mia, { setId: s.set.id, epoch: 1, heirId: s.mia.id, sealed: s.set.heirs[0].handover });
    const mine = await importKey(randomBytes(32));
    const envelope = await sealInstructionKept(mine, { v: 1, setId: s.set.id, handover: hers, openedAt: new Date(NOW).toISOString() });
    expect(envelope).not.toContain(CANARY);
    const kept = await openInstructionKept(mine, s.set.id, envelope);
    expect(kept.handover.memories[0].body).toContain(CANARY);
    expect(kept.handover.folders[0].key).toBe(toBase64Url(FOLDERS.recipes.raw));
    await expect(openInstructionKept(await importKey(randomBytes(32)), s.set.id, envelope)).rejects.toBeInstanceOf(DecryptError);
    await expect(openInstructionKept(mine, "set-other-0001", envelope)).rejects.toBeInstanceOf(DecryptError);
  });
});

describe("the owner's record", () => {
  it("keeps the set with names under the vault key, and neither a folder key nor a copy of a memory", async () => {
    const s = await sealed();
    expect(s.set.ownerBox).not.toContain("Diary");
    const r = await openInstructionRecord(s.vaultKey, s.set.id, s.set.ownerBox);
    expect(r).toMatchObject({ id: s.set.id, epoch: 1, owner: "Sam", signedAt: new Date(NOW).toISOString() });
    expect(r.heirs).toEqual([s.mia, s.ben]);
    expect(r.rules.map((x) => [x.kind, x.name, x.action])).toEqual([
      ["folder", "Diary", "delete"],
      ["folder", "Recipes", "pass"],
      ["folder", "Work", "keep"],
      ["memory", "A letter to Mia", "pass"],
    ]);
    expect(r.rules[3]).toMatchObject({ folder: "Diary", editedAt: MEMORIES[0].editedAt, to: [s.mia.id] });
    const text = JSON.stringify(r);
    expect(text).not.toContain(CANARY);
    expect(text).not.toContain(toBase64Url(FOLDERS.recipes.raw));
    await expect(openInstructionRecord(await importKey(randomBytes(32)), s.set.id, s.set.ownerBox)).rejects.toBeInstanceOf(DecryptError);
    await expect(openInstructionRecord(s.vaultKey, "set-other-0001", s.set.ownerBox)).rejects.toBeInstanceOf(DecryptError);
  });
});

describe("what a set will do", () => {
  const mia = heir("Mia", newBoxKeyPair());
  const ben = heir("Ben", newBoxKeyPair());

  it("counts what is deleted, kept and passed on, and what has no rule stays untouched", () => {
    const p = previewInstructions([rule("folder", FOLDERS.diary.id, "delete"), rule("folder", FOLDERS.recipes.id, "pass", [mia.id, ben.id]), rule("memory", "mem-notes-00001", "delete")], [mia, ben], VAULT);
    expect(p.deletedFolders).toEqual([{ id: FOLDERS.diary.id, name: "Diary", memories: 2, spared: 0, destroyed: true }]);
    expect(p.deletedMemories).toEqual([{ id: "mem-notes-00001", title: "Notes", folder: "Work" }]);
    expect(p.memoriesDeleted).toBe(3);
    expect(p.passed.map((x) => [x.heir.label, x.folders.map((f) => `${f.name}:${f.memories}`), x.memories.length])).toEqual([
      ["Mia", ["Recipes:1"], 0],
      ["Ben", ["Recipes:1"], 0],
    ]);
    expect(p.untouched).toBe(1);
    expect(p.problems).toEqual([]);
    expect(p.notes).toEqual([]);
  });

  it("lets a rule on a memory win over the rule on its folder", () => {
    const p = previewInstructions([rule("folder", FOLDERS.diary.id, "delete"), rule("memory", "mem-letter-0001", "keep"), rule("memory", "mem-diary-00002", "pass", [mia.id])], [mia], VAULT);
    // The kept letter stays, so the folder is emptied of the rest and its key stays.
    expect(p.deletedFolders).toEqual([{ id: FOLDERS.diary.id, name: "Diary", memories: 1, spared: 1, destroyed: false }]);
    expect(p.keptMemories).toEqual([{ id: "mem-letter-0001", title: "A letter to Mia", folder: "Diary" }]);
    expect(p.passed[0].memories).toEqual([{ id: "mem-diary-00002", title: "March" }]);
    expect(p.notes.join(" ")).toContain("emptied but not destroyed");
    expect(p.notes.join(" ")).toContain('"March" is passed on as a copy; the original is deleted with its folder "Diary".');
    expect(p.problems).toEqual([]);
    // A memory deleted on its own inside a folder that is passed on is not counted among what the person reads.
    const q = previewInstructions([rule("folder", FOLDERS.diary.id, "pass", [mia.id]), rule("memory", "mem-diary-00002", "delete")], [mia], VAULT);
    expect(q.passed[0].folders).toEqual([{ id: FOLDERS.diary.id, name: "Diary", memories: 1 }]);
    expect(q.deletedMemories.map((m) => m.title)).toEqual(["March"]);
  });

  it("stops a memory that is kept inside a folder that is passed on, and a rule about something that is gone", () => {
    const p = previewInstructions([rule("folder", FOLDERS.diary.id, "pass", [mia.id]), rule("memory", "mem-letter-0001", "keep")], [mia], VAULT);
    expect(p.problems).toHaveLength(1);
    expect(p.problems[0]).toContain("the folder's key opens everything in it");
    const gone = previewInstructions([rule("folder", "folder-gone-001", "delete"), rule("memory", "mem-gone-00001", "keep")], [], VAULT);
    expect(gone.missing).toHaveLength(2);
    expect(gone.problems[0]).toContain("2 decisions are about something that is no longer in your vault");
    expect(previewInstructions([], [], VAULT).problems).toEqual(["Decide about at least one folder or memory."]);
  });

  it("never leaves a vault without a folder, and says when the legacy plan gives away a folder that is deleted", () => {
    const all = previewInstructions(VAULT.folders.map((f) => rule("folder", f.id, "delete")), [], VAULT, [{ label: "Ana", folderIds: [FOLDERS.recipes.id] }]);
    expect(all.deletedFolders.map((f) => f.destroyed)).toEqual([true, true, false]);
    expect(all.memoriesDeleted).toBe(4);
    expect(all.notes.join(" ")).toContain("a vault always keeps one folder");
    expect(all.notes.join(" ")).toContain('Your legacy plan gives "Recipes" to Ana. It will be deleted here, so Ana will find nothing in it.');
  });
});
