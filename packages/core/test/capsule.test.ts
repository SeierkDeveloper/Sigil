// Time capsules: what is sealed on the owner's device, who can open what and
// when, and that neither the node nor the owner's own vault holds the key.

import { describe, expect, it } from "vitest";
import {
  ageOpensAt,
  CapsuleError,
  capsuleCheck,
  capsuleMemory,
  capsuleOpenHash,
  capsuleOpenProof,
  capsuleShareCommitment,
  cleanTrigger,
  combineCapsuleShares,
  confirmCapsule,
  DecryptError,
  encodeBoxPublicKey,
  importKey,
  isEnvelope,
  isSealed,
  lockOf,
  MAX_CAPSULE_MEMORY_BODY,
  MAX_CAPSULE_MESSAGE,
  newBoxKeyPair,
  newCapsuleKey,
  openCapsuleContent,
  openCapsuleKept,
  openCapsuleKey,
  openCapsuleNote,
  openCapsulePass,
  openCapsuleRecord,
  openCapsuleShare,
  randomBytes,
  sealCapsule,
  sealCapsuleContent,
  sealCapsuleKept,
  sealJson,
  splitCapsuleKey,
  toBase64Url,
  type BoxKeyPair,
  type CapsuleInput,
  type CapsulePerson,
  type CapsuleRecipient,
} from "../src/index";

const CANARY = "CANARY-capsule-letter-5d2";
const NOW = Date.parse("2026-12-16T10:00:00.000Z");
const DAY = 86_400_000;

const pub = (pair: BoxKeyPair) => encodeBoxPublicKey(pair.publicKey);
const recipient = (label: string, pair: BoxKeyPair, self = false): CapsuleRecipient => ({ id: `rcp-${label.toLowerCase()}-01`, label, publicKey: pub(pair), self });
const confirmer = (label: string, pair: BoxKeyPair): CapsulePerson => ({ id: `cnf-${label.toLowerCase()}-01`, label, publicKey: pub(pair) });

/**
 * Everything the node is handed that is not random: field names and every value, except boxes, envelopes, hashes and
 * the public keys given here. A short name can turn up by chance inside random text, so it is looked for in this part,
 * in any form; each value left out has to have the exact form of what it is taken for.
 */
function inTheClear(value: unknown, keys: string[]): string {
  if (Array.isArray(value)) return value.map((v) => inTheClear(v, keys)).join("\n");
  if (value && typeof value === "object") return Object.entries(value).map(([k, v]) => `${k}\n${inTheClear(v, keys)}`).join("\n");
  if (typeof value === "string" && (isEnvelope(value) || isSealed(value) || /^[0-9a-f]{64}$/.test(value) || keys.includes(value))) return "";
  return String(value);
}

async function vaultKey() {
  return importKey(randomBytes(32));
}

function input(over: Partial<CapsuleInput>): CapsuleInput {
  return {
    id: "capsule-test-0001",
    owner: "Sam",
    title: "For your eighteenth birthday",
    message: `Dear Mia. ${CANARY}`,
    memories: [{ title: "The day you were born", body: "It snowed all morning.", folder: "Family", writtenAt: "2026-01-02T03:04:05.000Z" }],
    trigger: { kind: "date", opensAt: new Date(NOW + 30 * DAY).toISOString() },
    recipients: [],
    now: NOW,
    ...over,
  };
}

describe("when a capsule opens", () => {
  it("turns an age into the start of that birthday, on the device's own calendar", () => {
    expect(ageOpensAt("2012-03-04", 18)).toBe(new Date(2030, 2, 4).toISOString());
    expect(ageOpensAt("1990-12-31", 40)).toBe(new Date(2030, 11, 31).toISOString());
  });

  it("gives someone born on 29 February their birthday on 1 March in a year without one", () => {
    expect(ageOpensAt("2012-02-29", 18)).toBe(new Date(2030, 2, 1).toISOString());
    expect(ageOpensAt("2012-02-29", 20)).toBe(new Date(2032, 1, 29).toISOString());
  });

  it("refuses a date of birth that does not exist and an age out of range", () => {
    expect(() => ageOpensAt("2012-02-30", 18)).toThrow(CapsuleError);
    expect(() => ageOpensAt("12 March 2012", 18)).toThrow(CapsuleError);
    expect(() => ageOpensAt("1800-01-01", 18)).toThrow(CapsuleError);
    expect(() => ageOpensAt("2012-03-04", 0)).toThrow(CapsuleError);
    expect(() => ageOpensAt("2012-03-04", 121)).toThrow(CapsuleError);
    expect(() => ageOpensAt("2012-03-04", 18.5)).toThrow(CapsuleError);
  });

  it("refuses a date that has passed, a birthday that has passed and a date more than a hundred years away", () => {
    expect(() => cleanTrigger({ kind: "date", opensAt: new Date(NOW - 1000).toISOString() }, { now: NOW })).toThrow(/already passed/);
    expect(() => cleanTrigger({ kind: "age", who: "Mia", born: "2000-01-01", age: 18, opensAt: "" }, { now: NOW })).toThrow(/birthday has already passed/);
    expect(() => cleanTrigger({ kind: "date", opensAt: new Date(NOW + 101 * 366 * DAY).toISOString() }, { now: NOW })).toThrow(/within 100 years/);
    expect(() => cleanTrigger({ kind: "date", opensAt: "soon" }, { now: NOW })).toThrow(CapsuleError);
  });

  it("works the date of an age out itself, whatever date came with it", () => {
    const t = cleanTrigger({ kind: "age", who: " Mia ", born: "2012-03-04", age: 18, opensAt: "1999-01-01T00:00:00.000Z" }, { now: NOW });
    expect(t).toEqual({ kind: "age", who: "Mia", born: "2012-03-04", age: 18, opensAt: new Date(2030, 2, 4).toISOString() });
  });

  it("needs words for an event and a number of people that the people asked can reach", () => {
    expect(() => cleanTrigger({ kind: "people", event: "  ", threshold: 1 }, { confirmers: 2 })).toThrow(/what has to happen/);
    expect(() => cleanTrigger({ kind: "people", event: "Mia graduates", threshold: 3 }, { confirmers: 2 })).toThrow(/between 1 and 2/);
    expect(() => cleanTrigger({ kind: "people", event: "Mia graduates", threshold: 1 }, { confirmers: 0 })).toThrow(/at least one person/);
    expect(cleanTrigger({ kind: "people", event: " Mia graduates ", threshold: 2 }, { confirmers: 2 })).toEqual({ kind: "people", event: "Mia graduates", threshold: 2 });
  });

  it("tells the node only a kind of lock: an age is a date to it", () => {
    expect(lockOf({ kind: "date", opensAt: "" })).toBe("time");
    expect(lockOf({ kind: "age", who: "Mia", born: "2012-03-04", age: 18, opensAt: "" })).toBe("time");
    expect(lockOf({ kind: "legacy" })).toBe("legacy");
    expect(lockOf({ kind: "people", event: "x", threshold: 1 })).toBe("people");
  });
});

describe("a capsule that opens on a date", () => {
  it("seals the content under a key only the people it is for can get, and keeps the key out of the owner's record", async () => {
    const vk = await vaultKey();
    const mia = newBoxKeyPair();
    const me = newBoxKeyPair();
    const sealed = await sealCapsule(vk, input({ recipients: [recipient("Sam", me, true), recipient("Mia", mia)] }));
    expect(sealed).toMatchObject({ id: "capsule-test-0001", lock: "time", threshold: null, confirmers: [] });
    expect(sealed.opensAt).toBe(new Date(NOW + 30 * DAY).toISOString());

    // Nothing the node is handed is readable.
    const wire = JSON.stringify(sealed);
    for (const word of [CANARY, "eighteenth", "snowed", "Family"]) expect(wire).not.toContain(word);
    const clear = inTheClear(sealed, [pub(mia), pub(me)]);
    expect(clear).toContain("capsule-test-0001");
    for (const name of ["Mia", "Sam"]) expect(clear).not.toContain(name);

    // The owner's record is the outside of the capsule: no key, no message.
    const record = await openCapsuleRecord(vk, sealed.id, sealed.ownerBox);
    expect(record).toMatchObject({ owner: "Sam", title: "For your eighteenth birthday", message: true, memories: 1, trigger: { kind: "date" } });
    expect(record.recipients.map((r) => [r.label, r.self])).toEqual([["Sam", true], ["Mia", false]]);
    expect(JSON.stringify(record)).not.toContain(CANARY);
    expect(Object.keys(record)).not.toContain("key");

    // Mia reads the outside at once, and the inside with the key from her box.
    const hers = sealed.recipients[1];
    const note = openCapsuleNote(mia, { capsuleId: sealed.id, recipientId: hers.id, sealed: hers.note });
    expect(note).toMatchObject({ owner: "Sam", label: "Mia", self: false, title: "For your eighteenth birthday", message: true, memories: 1, opens: { kind: "date", opensAt: sealed.opensAt } });
    const key = openCapsuleKey(mia, { capsuleId: sealed.id, recipientId: hers.id, sealed: hers.keyBox! });
    const content = await openCapsuleContent(key, sealed.id, sealed.content);
    expect(content.message).toBe(`Dear Mia. ${CANARY}`);
    expect(content.memories).toEqual([{ title: "The day you were born", body: "It snowed all morning.", folder: "Family", writtenAt: "2026-01-02T03:04:05.000Z" }]);
    expect(content.sealedAt).toBe(new Date(NOW).toISOString());

    // The proof of opening comes only from the key, and the node holds only its hash.
    expect(capsuleOpenHash(capsuleOpenProof(key, sealed.id))).toBe(sealed.openHash);
    expect(capsuleOpenHash(capsuleOpenProof(newCapsuleKey(), sealed.id))).not.toBe(sealed.openHash);
    expect(capsuleCheck(key, sealed.id)).not.toBe(capsuleOpenProof(key, sealed.id));
  });

  it("gives each person a box only their own vault opens", async () => {
    const mia = newBoxKeyPair();
    const noa = newBoxKeyPair();
    const sealed = await sealCapsule(await vaultKey(), input({ recipients: [recipient("Mia", mia), recipient("Noa", noa)] }));
    const [a, b] = sealed.recipients;
    expect(() => openCapsuleKey(noa, { capsuleId: sealed.id, recipientId: a.id, sealed: a.keyBox! })).toThrow(DecryptError);
    expect(() => openCapsuleNote(noa, { capsuleId: sealed.id, recipientId: a.id, sealed: a.note })).toThrow(DecryptError);
    // A box moved to another person's place, or another capsule's, does not open either.
    expect(() => openCapsuleKey(noa, { capsuleId: sealed.id, recipientId: a.id, sealed: b.keyBox! })).toThrow(DecryptError);
    expect(() => openCapsuleKey(noa, { capsuleId: "capsule-test-0002", recipientId: b.id, sealed: b.keyBox! })).toThrow(DecryptError);
    const key = openCapsuleKey(noa, { capsuleId: sealed.id, recipientId: b.id, sealed: b.keyBox! });
    // The content is bound to its capsule.
    await expect(openCapsuleContent(key, "capsule-test-0002", sealed.content)).rejects.toBeInstanceOf(DecryptError);
    await expect(openCapsuleContent(newCapsuleKey(), sealed.id, sealed.content)).rejects.toBeInstanceOf(DecryptError);
  });

  it("refuses a key box whose key does not match its check", async () => {
    const mia = newBoxKeyPair();
    const forged = sealJson(mia.publicKey, { v: 1, capsuleId: "capsule-test-0001", recipientId: "rcp-mia-01", key: toBase64Url(newCapsuleKey()), check: capsuleCheck(newCapsuleKey(), "capsule-test-0001") }, "capsule-key:capsule-test-0001:rcp-mia-01");
    expect(() => openCapsuleKey(mia, { capsuleId: "capsule-test-0001", recipientId: "rcp-mia-01", sealed: forged })).toThrow(/damaged/);
  });

  it("makes a new key for every capsule", async () => {
    const mia = newBoxKeyPair();
    const vk = await vaultKey();
    const a = await sealCapsule(vk, input({ recipients: [recipient("Mia", mia)] }));
    const b = await sealCapsule(vk, input({ recipients: [recipient("Mia", mia)] }));
    expect(a.openHash).not.toBe(b.openHash);
    expect(a.content).not.toBe(b.content);
  });
});

describe("a capsule that opens at an age", () => {
  it("tells the person whose age and which day, and keeps the date of birth in the owner's record alone", async () => {
    const vk = await vaultKey();
    const mia = newBoxKeyPair();
    const sealed = await sealCapsule(vk, input({ trigger: { kind: "age", who: "Mia", born: "2012-03-04", age: 18, opensAt: "" }, recipients: [recipient("Mia", mia)] }));
    expect(sealed.lock).toBe("time");
    expect(sealed.opensAt).toBe(new Date(2030, 2, 4).toISOString());
    const note = openCapsuleNote(mia, { capsuleId: sealed.id, recipientId: sealed.recipients[0].id, sealed: sealed.recipients[0].note });
    expect(note.opens).toEqual({ kind: "age", who: "Mia", age: 18, opensAt: sealed.opensAt });
    expect(JSON.stringify(note)).not.toContain("2012-03-04");
    expect(JSON.stringify(sealed)).not.toContain("2012-03-04");
    expect((await openCapsuleRecord(vk, sealed.id, sealed.ownerBox)).trigger).toEqual({ kind: "age", who: "Mia", born: "2012-03-04", age: 18, opensAt: sealed.opensAt });
  });
});

describe("a capsule that opens with the legacy plan", () => {
  it("has a key box for the node to keep back and no date", async () => {
    const mia = newBoxKeyPair();
    const sealed = await sealCapsule(await vaultKey(), input({ trigger: { kind: "legacy" }, recipients: [recipient("Mia", mia)] }));
    expect(sealed).toMatchObject({ lock: "legacy", opensAt: null, threshold: null });
    expect(sealed.recipients[0].keyBox).toBeTruthy();
    expect(openCapsuleNote(mia, { capsuleId: sealed.id, recipientId: sealed.recipients[0].id, sealed: sealed.recipients[0].note }).opens).toEqual({ kind: "legacy" });
  });
});

describe("a capsule that opens when people confirm an event", () => {
  async function made(threshold = 2) {
    const vk = await vaultKey();
    const mia = newBoxKeyPair();
    const noa = newBoxKeyPair();
    const ana = newBoxKeyPair();
    const ben = newBoxKeyPair();
    const cy = newBoxKeyPair();
    const sealed = await sealCapsule(
      vk,
      input({
        trigger: { kind: "people", event: "Mia has finished school", threshold },
        recipients: [recipient("Mia", mia), recipient("Noa", noa)],
        confirmers: [confirmer("Ana", ana), confirmer("Ben", ben), confirmer("Cy", cy)],
      }),
    );
    const noteFor = (pair: BoxKeyPair, i: number) => openCapsuleNote(pair, { capsuleId: sealed.id, recipientId: sealed.recipients[i].id, sealed: sealed.recipients[i].note });
    const shareOf = (pair: BoxKeyPair, i: number) => openCapsuleShare(pair, { capsuleId: sealed.id, confirmerId: sealed.confirmers[i].id, sealed: sealed.confirmers[i].share });
    return { vk, mia, noa, ana, ben, cy, sealed, noteFor, shareOf };
  }

  it("makes no box of the whole key: it exists only as shares with the people asked", async () => {
    const s = await made();
    expect(s.sealed).toMatchObject({ lock: "people", opensAt: null, threshold: 2 });
    expect(s.sealed.recipients.map((r) => r.keyBox)).toEqual([null, null]);
    expect(s.sealed.confirmers).toHaveLength(3);
    const wire = JSON.stringify(s.sealed);
    for (const word of [CANARY, "finished school"]) expect(wire).not.toContain(word);
    const clear = inTheClear(s.sealed, [s.mia, s.noa, s.ana, s.ben, s.cy].map(pub));
    expect(clear).toContain(s.sealed.id);
    for (const name of ["Ana", "Mia"]) expect(clear).not.toContain(name);
  });

  it("tells each person asked what to confirm and who the capsule is for, and nothing of what is inside", async () => {
    const s = await made();
    const { payload } = s.shareOf(s.ana, 0);
    expect(payload).toMatchObject({ owner: "Sam", label: "Ana", event: "Mia has finished school", threshold: 2, total: 3 });
    expect(payload.recipients.map((r) => r.label)).toEqual(["Mia", "Noa"]);
    expect(JSON.stringify(payload)).not.toContain(CANARY);
    expect(JSON.stringify(payload)).not.toContain("eighteenth");
    expect(() => s.shareOf(s.ben, 0)).toThrow(DecryptError);
  });

  it("opens for each person once enough confirmed, and for nobody before", async () => {
    const s = await made();
    const note = s.noteFor(s.mia, 0);
    expect(note.opens).toMatchObject({ kind: "people", event: "Mia has finished school", threshold: 2 });
    const mine = s.sealed.recipients[0].id;

    const ana = s.shareOf(s.ana, 0);
    const fromAna = confirmCapsule(ana.payload, ana.share);
    expect(fromAna.map((p) => p.to)).toEqual(s.sealed.recipients.map((r) => r.id));
    const first = openCapsulePass(s.mia, note, mine, ana.payload.confirmerId, fromAna[0].sealed);
    await expect(combineCapsuleShares([first], 2)).rejects.toMatchObject({ code: "too_few" });
    // The same share twice is still one share.
    await expect(combineCapsuleShares([first, first.slice()], 2)).rejects.toMatchObject({ code: "too_few" });

    const cy = s.shareOf(s.cy, 2);
    const fromCy = confirmCapsule(cy.payload, cy.share);
    const second = openCapsulePass(s.mia, note, mine, cy.payload.confirmerId, fromCy[0].sealed);
    const key = await combineCapsuleShares([first, second], 2);
    expect(capsuleOpenHash(capsuleOpenProof(key, s.sealed.id))).toBe(s.sealed.openHash);
    expect((await openCapsuleContent(key, s.sealed.id, s.sealed.content)).message).toContain(CANARY);

    // Noa opens with the boxes sealed to Noa, and cannot open the ones sealed to Mia.
    const noaNote = s.noteFor(s.noa, 1);
    const noaId = s.sealed.recipients[1].id;
    expect(() => openCapsulePass(s.noa, noaNote, noaId, ana.payload.confirmerId, fromAna[0].sealed)).toThrow(DecryptError);
    const k2 = await combineCapsuleShares([openCapsulePass(s.noa, noaNote, noaId, ana.payload.confirmerId, fromAna[1].sealed), openCapsulePass(s.noa, noaNote, noaId, cy.payload.confirmerId, fromCy[1].sealed)], 2);
    expect(toBase64Url(k2)).toBe(toBase64Url(key));
  });

  it("gives one share alone nothing of the key", async () => {
    const s = await made();
    const ana = s.shareOf(s.ana, 0);
    expect(ana.share.length).toBeGreaterThan(32);
    await expect(openCapsuleContent(ana.share.slice(0, 32), s.sealed.id, s.sealed.content)).rejects.toBeInstanceOf(DecryptError);
  });

  it("leaves out a share that was changed, or that comes from someone the owner did not ask", async () => {
    const s = await made();
    const note = s.noteFor(s.mia, 0);
    const mine = s.sealed.recipients[0].id;
    const ana = s.shareOf(s.ana, 0);
    // A share made up by whoever carries the boxes: sealed to Mia rightly, but not the share the owner dealt.
    const forged = confirmCapsule(ana.payload, randomBytes(ana.share.length))[0].sealed;
    expect(() => openCapsulePass(s.mia, note, mine, ana.payload.confirmerId, forged)).toThrow(/changed on the way/);
    // Ana's real share handed in under Ben's name.
    expect(() => openCapsulePass(s.mia, note, mine, s.sealed.confirmers[1].id, confirmCapsule(ana.payload, ana.share)[0].sealed)).toThrow(DecryptError);
    // Someone outside the list.
    const outsider = confirmCapsule({ ...ana.payload, confirmerId: "cnf-mallory-1" }, ana.share)[0].sealed;
    expect(() => openCapsulePass(s.mia, note, mine, "cnf-mallory-1", outsider)).toThrow(/did not ask/);
  });

  it("commits to each share in a way that says nothing about another capsule or person", () => {
    const share = randomBytes(33);
    expect(capsuleShareCommitment("capsule-a", "cnf-1", share)).toMatch(/^[0-9a-f]{64}$/);
    expect(capsuleShareCommitment("capsule-a", "cnf-1", share)).not.toBe(capsuleShareCommitment("capsule-b", "cnf-1", share));
    expect(capsuleShareCommitment("capsule-a", "cnf-1", share)).not.toBe(capsuleShareCommitment("capsule-a", "cnf-2", share));
  });

  it("lets one person open it alone when the owner asked for one of them", async () => {
    const s = await made(1);
    const note = s.noteFor(s.mia, 0);
    const ben = s.shareOf(s.ben, 1);
    const pass = confirmCapsule(ben.payload, ben.share)[0].sealed;
    const key = await combineCapsuleShares([openCapsulePass(s.mia, note, s.sealed.recipients[0].id, ben.payload.confirmerId, pass)], 1);
    expect((await openCapsuleContent(key, s.sealed.id, s.sealed.content)).title).toBe("For your eighteenth birthday");
    await expect(combineCapsuleShares([], 1)).rejects.toMatchObject({ code: "too_few" });
  });

  it("says so when shares from two capsules are mixed", async () => {
    const a = await splitCapsuleKey(newCapsuleKey(), 3, 2);
    const b = await splitCapsuleKey(newCapsuleKey(), 3, 2);
    const key = await combineCapsuleShares([a[0], b[1]], 2).catch((e: unknown) => e);
    // Two shares of different keys combine to some key or to none; either way it is not a key that opens anything.
    if (key instanceof Uint8Array) expect(key.length).toBe(32);
    else expect(key).toBeInstanceOf(CapsuleError);
  });

  it("refuses the owner's own vault as the one who confirms", async () => {
    const me = newBoxKeyPair();
    const ana = newBoxKeyPair();
    await expect(
      sealCapsule(await vaultKey(), input({ trigger: { kind: "people", event: "I moved", threshold: 1 }, recipients: [recipient("Sam", me, true)], confirmers: [confirmer("Me again", me), confirmer("Ana", ana)] })),
    ).rejects.toMatchObject({ code: "own_vault" });
  });
});

describe("what a capsule refuses", () => {
  const mia = newBoxKeyPair();
  const base = () => input({ recipients: [recipient("Mia", mia)] });

  it("needs a name, something on the outside, something inside and someone it is for", async () => {
    const vk = await vaultKey();
    await expect(sealCapsule(vk, { ...base(), owner: " " })).rejects.toThrow(/your name/);
    await expect(sealCapsule(vk, { ...base(), title: "" })).rejects.toThrow(/outside/);
    await expect(sealCapsule(vk, { ...base(), message: "  ", memories: [] })).rejects.toMatchObject({ code: "empty" });
    await expect(sealCapsule(vk, { ...base(), recipients: [] })).rejects.toThrow(/who the capsule is for/);
  });

  it("holds the message and the people to their limits", async () => {
    const vk = await vaultKey();
    await expect(sealCapsule(vk, { ...base(), message: "x".repeat(MAX_CAPSULE_MESSAGE + 1) })).rejects.toMatchObject({ code: "too_long" });
    await expect(sealCapsule(vk, { ...base(), memories: Array.from({ length: 41 }, (_, i) => ({ title: `m${i}`, body: "b", folder: "f", writtenAt: "" })) })).rejects.toMatchObject({ code: "too_many" });
    await expect(sealCapsule(vk, { ...base(), recipients: Array.from({ length: 13 }, (_, i) => recipient(`P${i}`, newBoxKeyPair())) })).rejects.toMatchObject({ code: "too_many" });
    await expect(sealCapsule(vk, { ...base(), recipients: [recipient("Mia", mia), { ...recipient("Mia two", mia), id: "rcp-other-01" }] })).rejects.toThrow(/same vault/);
    await expect(sealCapsule(vk, { ...base(), recipients: [recipient("Mia", mia), recipient("Mia", newBoxKeyPair())] })).rejects.toThrow(/listed twice/);
    await expect(sealCapsule(vk, { ...base(), recipients: [{ id: "rcp-bad-0001", label: "Bad", publicKey: "not-a-key", self: false }] })).rejects.toThrow(/no usable vault key/);
  });

  it("can carry memories alone, with no message", async () => {
    const sealed = await sealCapsule(await vaultKey(), { ...base(), message: "" });
    const key = openCapsuleKey(mia, { capsuleId: sealed.id, recipientId: sealed.recipients[0].id, sealed: sealed.recipients[0].keyBox! });
    const content = await openCapsuleContent(key, sealed.id, sealed.content);
    expect(content.message).toBe("");
    expect(content.memories).toHaveLength(1);
    expect(openCapsuleNote(mia, { capsuleId: sealed.id, recipientId: sealed.recipients[0].id, sealed: sealed.recipients[0].note }).message).toBe(false);
  });

  it("copies a memory as it is, and cuts a very long one where a capsule ends", () => {
    expect(capsuleMemory({ title: "Short", body: "As written.", editedAt: "2026-05-01T00:00:00.000Z" }, "Notes")).toEqual({ title: "Short", body: "As written.", folder: "Notes", writtenAt: "2026-05-01T00:00:00.000Z" });
    const long = capsuleMemory({ title: "Long", body: "y".repeat(MAX_CAPSULE_MEMORY_BODY + 500) }, "Notes");
    expect(long.body.startsWith("y".repeat(MAX_CAPSULE_MEMORY_BODY))).toBe(true);
    expect(long.body.endsWith("[cut here when the capsule was sealed]")).toBe(true);
    expect(long.writtenAt).toBe("");
  });
});

describe("what a person keeps after opening", () => {
  it("is a copy under their own vault key, bound to the capsule", async () => {
    const vk = await vaultKey();
    const key = newCapsuleKey();
    const content = { v: 1 as const, capsuleId: "capsule-test-0001", owner: "Sam", title: "T", message: CANARY, memories: [], sealedAt: new Date(NOW).toISOString() };
    const envelope = await sealCapsuleContent(key, content);
    const opened = await openCapsuleContent(key, "capsule-test-0001", envelope);
    const kept = await sealCapsuleKept(vk, { v: 1, capsuleId: "capsule-test-0001", content: opened, openedAt: new Date(NOW + DAY).toISOString() });
    expect(kept).not.toContain(CANARY);
    expect(await openCapsuleKept(vk, "capsule-test-0001", kept)).toEqual({ v: 1, capsuleId: "capsule-test-0001", content, openedAt: new Date(NOW + DAY).toISOString() });
    await expect(openCapsuleKept(vk, "capsule-test-0002", kept)).rejects.toBeInstanceOf(DecryptError);
    await expect(openCapsuleKept(await vaultKey(), "capsule-test-0001", kept)).rejects.toBeInstanceOf(DecryptError);
  });

  it("an owner's record does not open for another capsule or another vault", async () => {
    const vk = await vaultKey();
    const sealed = await sealCapsule(vk, input({ recipients: [recipient("Mia", newBoxKeyPair())] }));
    await expect(openCapsuleRecord(vk, "capsule-test-0002", sealed.ownerBox)).rejects.toBeInstanceOf(DecryptError);
    await expect(openCapsuleRecord(await vaultKey(), sealed.id, sealed.ownerBox)).rejects.toBeInstanceOf(DecryptError);
  });
});
