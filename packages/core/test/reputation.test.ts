// Sealed reputation: verdicts on signed agreements, chained per vault, carried
// as one file signed by the vault it is about, and checked on the device: the
// chain cannot lose a verdict from the middle, the live head shows one left off
// the end, every signature holds, and each verdict is in a seal.

import { describe, expect, it } from "vitest";
import {
  agreementHash,
  boxKeyPairFromSecret,
  cleanAgreementDoc,
  cleanVerdict,
  encodeBoxPublicKey,
  entryLeaf,
  fromHex32,
  hex32,
  merkleProof,
  merkleRoot,
  parseReputation,
  randomBytes,
  signAgreement,
  signReputation,
  signVerdict,
  summarizeReputation,
  toHex,
  vaultSigningKey,
  verdictHash,
  verdictStep,
  verifyReputation,
  verifyVerdictSignature,
  type AgreementVerdict,
  type ReputationEntry,
  type ReputationFile,
  type SigningKey,
} from "../src";

const seed = (n: number) => Uint8Array.from({ length: 32 }, (_, i) => (n * 37 + i) % 256);

async function keys(n: number) {
  return Promise.all(Array.from({ length: n }, (_, i) => vaultSigningKey(seed(i + 1))));
}

function agreement(a: SigningKey, b: SigningKey, title: string) {
  const doc = cleanAgreementDoc({
    title,
    text: `CANARY ${title}`,
    parties: [
      { name: "A", boxKey: encodeBoxPublicKey(boxKeyPairFromSecret(a.seed).publicKey), signingKey: a.publicKey },
      { name: "B", boxKey: encodeBoxPublicKey(boxKeyPairFromSecret(b.seed).publicKey), signingKey: b.publicKey },
    ],
  });
  const hash = agreementHash(doc);
  return { hash, parties: [a.publicKey, b.publicKey] as [string, string], signatures: [signAgreement(a, hash), signAgreement(b, hash)] as [string, string] };
}

const HOUR = 3600;

/** A sealed entry for a verdict, alone in its hour's tree with two other leaves. */
function seal(hash: string, i: number) {
  const at = new Date(Date.parse("2026-12-08T10:00:05.000Z") + i * HOUR * 1000).toISOString();
  const base = { id: `entry-${i}`, appId: `agreement-${i}`, kind: "agreement" as const, memoryId: verdictStep(hash), count: 3, at, salt: toHex(randomBytes(32)), hour: Math.floor(Date.parse(at) / 1000 / HOUR), index: 0, proof: [] as string[], root: "" };
  const leaves = [hex32(randomBytes(32)), entryLeaf(base), hex32(randomBytes(32))].map(fromHex32);
  return { ...base, index: 1, proof: merkleProof(leaves, 1).map(hex32), root: hex32(merkleRoot(leaves)) };
}

/** A subject with verdicts from several vaults, chained in order, each sealed. */
async function built(outcomes: ("kept" | "broken")[]) {
  const [subject, ...others] = await keys(outcomes.length + 1);
  const entries: ReputationEntry[] = [];
  let prev: string | null = null;
  outcomes.forEach((outcome, i) => {
    const giver = others[i];
    const a = agreement(i % 2 ? subject : giver, i % 2 ? giver : subject, `deal ${i}`);
    const verdict = cleanVerdict({ agreement: a.hash, by: giver.publicKey, about: subject.publicKey, outcome, seq: i + 1, prev, at: "2026-12-08T10:00:00.000Z" });
    const hash = verdictHash(verdict);
    entries.push({ verdict, signature: signVerdict(giver, hash), agreement: a, seal: seal(hash, i) });
    prev = hash;
  });
  const head = { seq: entries.length, hash: prev };
  const file = signReputation(subject, { format: "sigil-reputation", version: 1, subject: subject.publicKey, name: "Sam", node: "https://sigilvault.fun", head, entries, issuedAt: "2026-12-08T12:00:00.000Z" });
  const roots = new Map(entries.map((e) => [e.seal!.hour, e.seal!.root] as const));
  return { subject, others, file, head, roots };
}

const source = (roots: Map<number, string>) => async (hours: number[]) => new Map(hours.filter((h) => roots.has(h)).map((h) => [h, roots.get(h)!] as const));
const resign = (subject: SigningKey, f: ReputationFile): ReputationFile => {
  const { signature: _s, ...rest } = f;
  return signReputation(subject, rest);
};

describe("a verdict", () => {
  it("is signed by the giver over its hash, and names both vaults and the agreement", async () => {
    const [a, b] = await keys(2);
    const ag = agreement(a, b, "the camera");
    const v = cleanVerdict({ agreement: ag.hash, by: b.publicKey, about: a.publicKey, outcome: "kept", seq: 1, prev: null });
    const h = verdictHash(v);
    const sig = signVerdict(b, h);
    expect(verifyVerdictSignature(b.publicKey, h, sig)).toBe(true);
    expect(verifyVerdictSignature(a.publicKey, h, sig)).toBe(false);
    expect(verdictHash({ ...v, outcome: "broken" })).not.toBe(h);
  });

  it("refuses a verdict on itself, a first one with an earlier link, and a later one without", async () => {
    const [a, b] = await keys(2);
    const base = { agreement: agreement(a, b, "x").hash, by: b.publicKey, about: a.publicKey, outcome: "kept" as const };
    expect(() => cleanVerdict({ ...base, about: b.publicKey, seq: 1, prev: null })).toThrow(/itself/);
    expect(() => cleanVerdict({ ...base, seq: 1, prev: "0x" + "ab".repeat(32) })).toThrow(/first verdict/);
    expect(() => cleanVerdict({ ...base, seq: 2, prev: null })).toThrow(/first verdict/);
    expect(() => cleanVerdict({ ...base, outcome: "maybe" as never, seq: 1, prev: null })).toThrow(/kept or broken/);
  });
});

describe("a reputation file", () => {
  it("checks in full: the subject, the chain, every verdict and agreement, the seals and the live head", async () => {
    const { file, head, roots } = await built(["kept", "kept", "broken", "kept"]);
    const r = await verifyReputation(parseReputation(JSON.stringify(file)), { published: source(roots), periodSeconds: HOUR, liveHead: async () => head });
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.summary).toEqual({ kept: 3, broken: 1, vaults: 4 });
    expect(r.checks.map((c) => c.name)).toEqual(["subject", "chain", "verdicts", "seals", "published", "live"]);
    expect(JSON.stringify(file)).not.toContain("CANARY");
  });

  it("fails when a verdict is dropped from the middle, even re-signed by the subject", async () => {
    const { subject, file, roots } = await built(["kept", "broken", "kept"]);
    const cut = resign(subject, { ...file, entries: [file.entries[0], file.entries[2]], head: file.head });
    const r = await verifyReputation(cut, { published: source(roots) });
    expect(r.ok).toBe(false);
    expect(r.checks.find((c) => c.name === "chain")).toMatchObject({ ok: false });
  });

  it("fails the live check when the newest verdicts are left off the end", async () => {
    const { subject, file, head } = await built(["kept", "broken", "broken"]);
    const short = resign(subject, { ...file, entries: file.entries.slice(0, 1), head: { seq: 1, hash: verdictHash(file.entries[0].verdict) } });
    const r = await verifyReputation(short, { liveHead: async () => head });
    expect(r.checks.find((c) => c.name === "chain")).toMatchObject({ ok: true });
    expect(r.checks.find((c) => c.name === "live")).toMatchObject({ ok: false, detail: expect.stringContaining("left out") });
  });

  it("fails when a broken verdict is turned into kept", async () => {
    const { subject, file } = await built(["broken"]);
    const v: AgreementVerdict = { ...file.entries[0].verdict, outcome: "kept" };
    const r = await verifyReputation(resign(subject, { ...file, entries: [{ ...file.entries[0], verdict: v }], head: { seq: 1, hash: verdictHash(v) } }));
    expect(r.checks.find((c) => c.name === "verdicts")).toMatchObject({ ok: false, detail: expect.stringContaining("signature") });
  });

  it("fails when the subject did not sign it, or it changed after", async () => {
    const { others, file } = await built(["kept"]);
    expect((await verifyReputation({ ...file, name: "Someone else" })).checks[0]).toMatchObject({ name: "subject", ok: false });
    const stolen = signReputation(others[0], { ...file, subject: file.subject });
    expect((await verifyReputation(stolen)).checks[0]).toMatchObject({ name: "subject", ok: false });
  });

  it("fails a verdict whose agreement the giver was not part of", async () => {
    const { subject, others, file } = await built(["kept"]);
    const stranger = (await keys(9))[8];
    const other = agreement(subject, stranger, "another deal");
    const r = await verifyReputation(resign(subject, { ...file, entries: [{ ...file.entries[0], agreement: { ...other, hash: file.entries[0].agreement.hash } }] }));
    expect(r.checks.find((c) => c.name === "verdicts")).toMatchObject({ ok: false });
    expect(others.length).toBe(1);
  });

  it("says when verdicts are not sealed yet, and when a root differs from the published one", async () => {
    const { subject, file, roots } = await built(["kept", "kept"]);
    const fresh = resign(subject, { ...file, entries: file.entries.map((e, i) => (i === 1 ? { ...e, seal: null } : e)) });
    expect((await verifyReputation(fresh)).checks.find((c) => c.name === "seals")).toMatchObject({ ok: false, detail: expect.stringContaining("not sealed yet") });
    const other = new Map([...roots].map(([h]) => [h, hex32(randomBytes(32))] as const));
    expect((await verifyReputation(file, { published: source(other) })).checks.find((c) => c.name === "published")).toMatchObject({ ok: false });
  });

  it("fails, and never throws, on a file whose entries are not entries", async () => {
    const { subject, file, head } = await built(["kept", "kept"]);
    for (const entries of [[null], ["x", 7], [{}], [{ ...file.entries[0], seal: "sealed" }, file.entries[1]], [{ ...file.entries[0], agreement: null }, file.entries[1]]]) {
      const bad = resign(subject, { ...file, entries: entries as unknown as ReputationEntry[] });
      const r = await verifyReputation(bad, { liveHead: async () => head });
      expect(r.ok).toBe(false);
      expect(r.checks.find((c) => c.name === "subject")).toMatchObject({ ok: true });
    }
    const r = await verifyReputation({ ...file, head: null as never, entries: "none" as never });
    expect(r.ok).toBe(false);
    // What a reader sees names the verdict plainly.
    const dropped = resign(subject, { ...file, entries: [file.entries[1]] });
    expect((await verifyReputation(dropped)).checks.find((c) => c.name === "chain")!.detail).toMatch(/^Verdict 1 /);
  });

  it("counts kept and broken, and each vault once", async () => {
    const { file } = await built(["kept", "broken"]);
    expect(summarizeReputation(file.entries)).toEqual({ kept: 1, broken: 1, vaults: 2 });
    expect(summarizeReputation([])).toEqual({ kept: 0, broken: 0, vaults: 0 });
  });
});
