// Zero-knowledge proofs of a fact (version 2), made and checked for real with
// the WebAssembly prover the browser runs: a date before or after a day and an
// age, a number at least, at most or between, a text that is one of a list,
// and a member of a team space. Each valid proof checks; a wrong value cannot
// be proved; a changed bound, a tampered proof, a proof moved to another
// commitment or another vault, and a space key that had changed all fail.

import { afterAll, describe, expect, it } from "vitest";
import {
  ageBound,
  COMMIT_KIND,
  decodeDay,
  encodeDay,
  encodeNumber,
  encodeSpace,
  encodeText,
  entryLeaf,
  fieldNumber,
  fromHex32,
  hex32,
  makeZkDisclosure,
  merkleProof,
  merkleRoot,
  normalizeText,
  parseDay,
  parseDisclosure,
  randomBytes,
  signZkDisclosure,
  spaceProofKey,
  toBase64Url,
  fromBase64Url,
  vaultSigningKey,
  verifyDisclosure,
  zkPublicInputs,
  zkStatementHash,
  zkWitnessInputs,
  type RootSource,
  type SealedEntry,
  type SpaceTagRecord,
  type ZkDisclosure,
  type ZkEngine,
  type ZkStatement,
} from "../src";
import { closeBb, hash, nodeZk, prove } from "./fixtures/zk";

const VAULT = Uint8Array.from({ length: 32 }, (_, i) => i + 41);
const OTHER = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);
const ORIGIN = "https://sigil.example";
const PERIOD = 3600;
const engine: ZkEngine = { hash, prove };

afterAll(closeBb);

function anchorFor(s: ZkStatement): SealedEntry {
  const at = new Date(Date.parse(s.issuedAt) + 5000);
  const hour = Math.floor(at.getTime() / 1000 / PERIOD);
  const base = { id: "anchor-0001", appId: "vault", kind: "disclose" as const, memoryId: zkStatementHash(s), count: 1, at: at.toISOString(), salt: "ab".repeat(32), hour, index: 0, proof: [] as string[], root: "" };
  const leaves = [...Array.from({ length: 3 }, () => randomBytes(32)), fromHex32(entryLeaf(base))];
  return { ...base, index: 3, proof: merkleProof(leaves, 3).map(hex32), root: hex32(merkleRoot(leaves)) };
}

const rootsOf = (d: ZkDisclosure): RootSource => async () => new Map(d.anchor ? [[d.anchor.hour, d.anchor.root]] : []);

async function make(request: Parameters<typeof makeZkDisclosure>[3], vault = VAULT): Promise<ZkDisclosure> {
  const key = await vaultSigningKey(vault);
  const d = await makeZkDisclosure(engine, key, { origin: ORIGIN, periodSeconds: PERIOD, issuedAt: "2026-11-28T10:00:00.000Z" }, request);
  return { ...d, anchor: anchorFor(d.statement) };
}

const check = (d: ZkDisclosure, more: Parameters<typeof verifyDisclosure>[1] = {}) => verifyDisclosure(d, { published: rootsOf(d), zk: nodeZk, ...more });
const failed = (r: Awaited<ReturnType<typeof verifyDisclosure>>) => r.checks.filter((c) => !c.ok).map((c) => c.name);

/** The same statement with its claim changed, signed again by the same vault: only the proof can tell. */
async function resigned(d: ZkDisclosure, change: (s: ZkStatement) => void, vault = VAULT): Promise<ZkDisclosure> {
  const key = await vaultSigningKey(vault);
  const statement = JSON.parse(JSON.stringify({ ...d.statement, signingKey: key.publicKey })) as ZkStatement;
  change(statement);
  return { ...signZkDisclosure(key, statement, d.proof), anchor: anchorFor(statement) };
}

/** The text with every long run of hex or base64 (proofs, keys, hashes) taken out. */
const readable = (text: string) => text.replace(/[A-Za-z0-9+/=_-]{24,}/g, "");

/** Every string and number in a value, deep. */
function values(v: unknown): string[] {
  if (typeof v === "string") return [v];
  if (typeof v === "number" || typeof v === "bigint") return [String(v)];
  if (Array.isArray(v)) return v.flatMap(values);
  if (v && typeof v === "object") return Object.values(v).flatMap(values);
  return [];
}

describe("encodings", () => {
  it("read days, numbers and texts the same way every time", () => {
    expect(encodeDay("1970-01-01")).toBe(1n << 63n);
    expect(encodeDay("1969-12-31")).toBe((1n << 63n) - 1n);
    expect(decodeDay(encodeDay("1990-04-02"))).toBe("1990-04-02");
    expect(encodeNumber("1.5") - encodeNumber("0")).toBe(1_500_000n);
    expect(encodeNumber("-2") < encodeNumber("-1.999999")).toBe(true);
    expect(() => encodeNumber("1.0000001")).toThrow();
    expect(fieldNumber("85,000")).toEqual({ number: "85000", unit: null });
    expect(fieldNumber("1.82 m")).toEqual({ number: "1.82", unit: "m" });
    expect(fieldNumber("$4,200.50")).toEqual({ number: "4200.5", unit: "$" });
    expect(fieldNumber("about ten")).toBeNull();
    expect(normalizeText("  Sweden ")).toBe("sweden");
    expect(encodeText("SWEDEN")).toBe(encodeText("sweden"));
    expect(parseDay("2 April 1990")).toBe("1990-04-02");
    expect(ageBound("2026-11-28", 18)).toBe("2008-11-28");
    expect(ageBound("2028-02-29", 1)).toBe("2027-02-28");
  });

  it("commit with Poseidon2 as the circuits do", async () => {
    // The circuit recomputes the commitment, so a proof is the check: here, that the hash is not trivial.
    const a = await hash([COMMIT_KIND.date, encodeDay("1990-04-02"), 7n]);
    const b = await hash([COMMIT_KIND.date, encodeDay("1990-04-03"), 7n]);
    expect(a).not.toBe(b);
    expect(a < 21888242871839275222246405745257275088548364400416034343698204186575808495617n).toBe(true);
  });
});

describe("a date, proved with the date hidden", () => {
  it("over 18: checks in full, and the date is nowhere in the proof", async () => {
    const d = await make({ kind: "date", field: "Born", value: "1990-04-02", years: 18, on: "2026-11-28" });
    const text = JSON.stringify(d);
    // The proof and its keys are long runs of random digits, where "1990" can turn up by chance; the date must
    // be nowhere else: not in any readable text, and no value may be the encoded day itself.
    expect(readable(text)).not.toContain("1990");
    const day = encodeDay("1990-04-02");
    expect(values(d).some((v) => /^(0x)?0*[0-9a-f]+$/i.test(v) && BigInt(v.startsWith("0x") ? v : `0x${v}`) === day)).toBe(false);
    const r = await check(parseDisclosure(text) as ZkDisclosure);
    expect(failed(r)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.zeroKnowledge).toBe(true);
    expect(r.claim).toBe("Born is on or before 28 November 2008: at least 18 years on 28 November 2026");
    expect(r.hidden).toContain("The date itself");
    expect(r.attestedBy).toMatch(/owner's own statement/);
    expect(r.checks.map((c) => c.name)).toEqual(["signature", "proof", "anchor", "published"]);
  }, 60_000);

  it("before and after a day", async () => {
    const before = await make({ kind: "date", field: "Born", value: "1990-04-02", before: "2000-01-01" });
    expect((await check(before)).claim).toBe("Born is before 1 January 2000");
    expect((await check(before)).ok).toBe(true);
    const after = await make({ kind: "date", field: "Joined", value: "2024-06-01", after: "2023-12-31" });
    expect((await check(after)).claim).toBe("Joined is after 31 December 2023");
    expect((await check(after)).ok).toBe(true);
  }, 60_000);

  it("refuses to prove what the date does not meet, and the circuit refuses it too", async () => {
    await expect(make({ kind: "date", field: "Born", value: "2010-05-05", years: 18, on: "2026-11-28" })).rejects.toThrow(/not be true/);
    // Past the device's own check: the circuit itself will not give a proof for a value above the bound.
    const key = await vaultSigningKey(VAULT);
    const value = encodeDay("2010-05-05");
    const salt = 9n;
    const commitment = "0x" + (await hash([COMMIT_KIND.date, value, salt])).toString(16).padStart(64, "0");
    const statement: ZkStatement = { origin: ORIGIN, periodSeconds: PERIOD, signingKey: key.publicKey, issuedAt: "2026-11-28T10:00:00.000Z", claim: { kind: "range", type: "date", field: "Born", commitment, min: null, max: "2008-11-28", years: 18, on: "2026-11-28" } };
    await expect(prove("sigil-range-v1", zkWitnessInputs(statement, { value, salt }))).rejects.toThrow();
  }, 60_000);

  it("fails with a changed cutoff, even signed again", async () => {
    const d = await make({ kind: "date", field: "Born", value: "1990-04-02", years: 18, on: "2026-11-28" });
    const forged = JSON.parse(JSON.stringify(d)) as ZkDisclosure;
    if (forged.statement.claim.kind !== "range") throw new Error();
    forged.statement.claim.max = "2020-01-01";
    expect(failed(await check(forged))).toContain("signature");
    const r = await check(
      await resigned(d, (s) => {
        if (s.claim.kind === "range") Object.assign(s.claim, { years: undefined, on: undefined, max: "1980-01-01" });
      }),
    );
    expect(failed(r)).toEqual(["proof"]);
  }, 60_000);

  it("fails when the proof is changed", async () => {
    const d = await make({ kind: "date", field: "Born", value: "1990-04-02", years: 21, on: "2026-11-28" });
    const bytes = fromBase64Url(d.proof.bytes);
    for (const at of [0, 200, bytes.length - 1]) {
      const bad = bytes.slice();
      bad[at] ^= 1;
      expect(failed(await check({ ...d, proof: { ...d.proof, bytes: toBase64Url(bad) } }))).toEqual(["proof"]);
    }
    expect(failed(await check({ ...d, proof: { ...d.proof, bytes: toBase64Url(bytes.slice(0, bytes.length - 32)) } }))).toEqual(["proof"]);
  }, 60_000);

  it("fails when moved to another commitment, or to another vault's statement", async () => {
    const d = await make({ kind: "date", field: "Born", value: "1990-04-02", years: 18, on: "2026-11-28" });
    const other = await make({ kind: "date", field: "Born", value: "1990-04-02", years: 18, on: "2026-11-28" });
    // The same value under another salt: a commitment the proof was not made for.
    const moved = await resigned(d, (s) => {
      if (s.claim.kind === "range" && other.statement.claim.kind === "range") s.claim.commitment = other.statement.claim.commitment;
    });
    expect(failed(await check(moved))).toEqual(["proof"]);
    // Copied whole into a statement another vault signs: the proof is bound to the first statement.
    const stolen = await resigned(d, () => {}, OTHER);
    expect(stolen.statement.signingKey).not.toBe(d.statement.signingKey);
    expect(failed(await check(stolen))).toEqual(["proof"]);
  }, 60_000);

  it("is not counted as checked without a prover, or without the seals", async () => {
    const d = await make({ kind: "date", field: "Born", value: "1990-04-02", years: 18, on: "2026-11-28" });
    const none = await verifyDisclosure(d, { published: rootsOf(d) });
    expect(none.ok).toBe(false);
    expect(failed(none)).toEqual(["proof"]);
    expect(failed(await verifyDisclosure(d, { zk: nodeZk }))).toEqual(["roots"]);
    expect(failed(await check({ ...d, anchor: null }))).toEqual(["anchor"]);
    // A proof of the wrong circuit for its claim.
    expect(failed(await check({ ...d, proof: { ...d.proof, circuit: "sigil-member-v1" } }))).toEqual(["claim"]);
  }, 60_000);
});

describe("a number, proved with the number hidden", () => {
  it("at least, at most and between, with its unit", async () => {
    const atLeast = await make({ kind: "number", field: "Income", value: "85,000", min: "50000" });
    expect(JSON.stringify(atLeast)).not.toMatch(/85,?000/);
    const r = await check(atLeast);
    expect(r.ok).toBe(true);
    expect(r.claim).toBe("Income is at least 50,000");
    const atMost = await make({ kind: "number", field: "Height", value: "1.82 m", max: "2" });
    expect((await check(atMost)).claim).toBe("Height is at most 2 m");
    expect((await check(atMost)).ok).toBe(true);
    const between = await make({ kind: "number", field: "Score", value: "-3.25", min: "-10", max: "0" });
    expect((await check(between)).claim).toBe("Score is between -10 and 0");
    expect((await check(between)).ok).toBe(true);
  }, 90_000);

  it("refuses a wrong value, and fails with a changed threshold or proof", async () => {
    await expect(make({ kind: "number", field: "Income", value: "45,000", min: "50000" })).rejects.toThrow(/less than 50000/);
    const d = await make({ kind: "number", field: "Income", value: "85,000", min: "50000" });
    expect(
      failed(
        await check(
          await resigned(d, (s) => {
            if (s.claim.kind === "range") s.claim.min = "90000";
          }),
        ),
      ),
    ).toEqual(["proof"]);
    const bytes = fromBase64Url(d.proof.bytes);
    bytes[64] ^= 4;
    expect(failed(await check({ ...d, proof: { ...d.proof, bytes: toBase64Url(bytes) } }))).toEqual(["proof"]);
  }, 60_000);
});

describe("one of a list, proved without showing which", () => {
  it("checks, and the value is nowhere in the proof beyond the list itself", async () => {
    const d = await make({ kind: "oneOf", field: "Country", value: "Sweden", options: ["Norway", "Sweden", "Denmark", "Finland"] });
    const r = await check(d);
    expect(r.ok).toBe(true);
    expect(r.claim).toBe("Country is one of Norway, Sweden, Denmark or Finland");
    expect(r.hidden[0]).toBe("Which of the 4 it is");
    const one = await make({ kind: "oneOf", field: "Country", value: "sweden ", options: ["Sweden"] });
    expect((await check(one)).claim).toBe("Country is Sweden");
    expect((await check(one)).ok).toBe(true);
  }, 60_000);

  it("refuses a value not in the list, and fails with a changed list, proof or commitment", async () => {
    await expect(make({ kind: "oneOf", field: "Country", value: "Iceland", options: ["Norway", "Sweden"] })).rejects.toThrow(/not in the list/);
    const d = await make({ kind: "oneOf", field: "Country", value: "Sweden", options: ["Norway", "Sweden"] });
    const swapped = await resigned(d, (s) => {
      if (s.claim.kind === "oneOf") s.claim.options = ["Norway", "Iceland"];
    });
    expect(failed(await check(swapped))).toEqual(["proof"]);
    const otherValue = await make({ kind: "oneOf", field: "Country", value: "Norway", options: ["Norway", "Sweden"] });
    const moved = await resigned(d, (s) => {
      if (s.claim.kind === "oneOf" && otherValue.statement.claim.kind === "oneOf") s.claim.commitment = otherValue.statement.claim.commitment;
    });
    expect(failed(await check(moved))).toEqual(["proof"]);
    const bytes = fromBase64Url(d.proof.bytes);
    bytes[1000] ^= 1;
    expect(failed(await check({ ...d, proof: { ...d.proof, bytes: toBase64Url(bytes) } }))).toEqual(["proof"]);
    expect(() => zkPublicInputs({ ...d.statement, claim: { ...d.statement.claim, options: ["Norway", "norway"] } as typeof d.statement.claim })).toThrow(/twice/);
  }, 60_000);
});

describe("a member of a team space, proved without showing which member", () => {
  const SPACE = "space-research-0001";
  const spaceKey = Uint8Array.from({ length: 32 }, (_, i) => i * 3);

  async function member(epoch = 2) {
    const key = await spaceProofKey(spaceKey, SPACE, epoch);
    return make({ kind: "spaceMember", space: SPACE, label: "Research", epoch, key });
  }

  const site = (rec: SpaceTagRecord | null) => async () => rec;

  it("checks against the site's tag for the space's current key", async () => {
    const d = await member();
    if (d.statement.claim.kind !== "spaceMember") throw new Error();
    const tag = d.statement.claim.tag;
    expect(tag).toBe("0x" + (await hash([COMMIT_KIND.space, encodeSpace(SPACE), await spaceProofKey(spaceKey, SPACE, 2)])).toString(16).padStart(64, "0"));
    const r = await check(d, { spaceTag: site({ tag, current: true, endedAt: null }) });
    expect(failed(r)).toEqual([]);
    expect(r.claim).toBe("Member of the team space Research");
    expect(r.hidden).toContain("Which member of the space this vault is");
    expect(r.checks.map((c) => c.name)).toEqual(["signature", "proof", "space", "anchor", "published"]);
    // Still holds after a later key, when the site knows the key changed after the proof was sealed.
    const later = new Date(Date.parse(d.anchor!.at) + 60_000).toISOString();
    expect((await check(d, { spaceTag: site({ tag, current: false, endedAt: later }) })).ok).toBe(true);
  }, 60_000);

  it("fails for a key that had changed before the proof, a tag the site does not hold, or without the site", async () => {
    const d = await member();
    if (d.statement.claim.kind !== "spaceMember") throw new Error();
    const tag = d.statement.claim.tag;
    const earlier = new Date(Date.parse(d.anchor!.at) - 60_000).toISOString();
    expect(failed(await check(d, { spaceTag: site({ tag, current: false, endedAt: earlier }) }))).toEqual(["space"]);
    expect(failed(await check(d, { spaceTag: site({ tag, current: false, endedAt: null }) }))).toEqual(["space"]);
    expect(failed(await check(d, { spaceTag: site({ tag: "0x" + "11".repeat(32), current: true, endedAt: null }) }))).toEqual(["space"]);
    expect(failed(await check(d, { spaceTag: site(null) }))).toEqual(["space"]);
    expect(failed(await check(d))).toEqual(["space"]);
  }, 60_000);

  it("cannot be made without the key, and fails moved to another space or tag", async () => {
    const d = await member();
    if (d.statement.claim.kind !== "spaceMember") throw new Error();
    // A former member's key of an older epoch gives another tag.
    const old = await member(1);
    if (old.statement.claim.kind !== "spaceMember") throw new Error();
    expect(old.statement.claim.tag).not.toBe(d.statement.claim.tag);
    // A guessed key does not satisfy the circuit for the real tag.
    const key = await vaultSigningKey(VAULT);
    const statement: ZkStatement = { ...d.statement, signingKey: key.publicKey };
    await expect(prove("sigil-member-v1", zkWitnessInputs(statement, { key: 12345n }))).rejects.toThrow();
    const tag = d.statement.claim.tag;
    const otherSpace = await resigned(d, (s) => {
      if (s.claim.kind === "spaceMember") s.claim.space = "space-elsewhere-0002";
    });
    expect(failed(await check(otherSpace, { spaceTag: site({ tag, current: true, endedAt: null }) }))).toEqual(["proof"]);
    const stolen = await resigned(d, () => {}, OTHER);
    expect(failed(await check(stolen, { spaceTag: site({ tag, current: true, endedAt: null }) }))).toEqual(["proof"]);
  }, 60_000);
});
