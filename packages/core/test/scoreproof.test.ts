// A privacy score shared as a proof (version 4 of proofs of a fact): the score
// and its parts, signed by a key the vault made for that app alone, sealed
// with the hour, and checked with the site's word on whether it counts it.

import { describe, expect, it } from "vitest";
import {
  checkProofAnswer,
  describeDisclosure,
  disclosureHash,
  disclosureParts,
  entryLeaf,
  fromHex32,
  hex32,
  levelOf,
  makeScoreDisclosure,
  merkleProof,
  merkleRoot,
  newProofRequest,
  parseDisclosure,
  randomBytes,
  scoreAppFor,
  scoreAppProblem,
  scoreClaimFor,
  scoreClaimProblem,
  scoreFrom,
  scoreSigningKey,
  scoreStatementHash,
  shareableScore,
  signScoreStatement,
  toHex,
  vaultSigningKey,
  verifyDisclosure,
  type RootSource,
  type ScoreDisclosure,
  type ScoreEntry,
  type ScoreShareStatus,
  type ScoreStatement,
  type SealedEntry,
} from "../src";

const VAULT = Uint8Array.from({ length: 32 }, (_, i) => i + 7);
const OTHER = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);
const ORIGIN = "https://sigil.example";
const PERIOD = 3600;
const ISSUED = "2026-12-02T12:00:00.000Z";
const salt = () => toHex(randomBytes(32));
const CURSOR = scoreAppFor({ name: "Cursor at work", kind: "cursor" });

function seal(leaf: string) {
  const leaves = [hex32(randomBytes(32)), hex32(randomBytes(32)), leaf].map(fromHex32);
  return { index: 2, proof: merkleProof(leaves, 2).map(hex32), root: hex32(merkleRoot(leaves)) };
}

function anchorFor(s: ScoreStatement, at = new Date(Date.parse(s.issuedAt) + 2000)): SealedEntry {
  const hour = Math.floor(at.getTime() / 1000 / PERIOD);
  const base = { id: "anchor-0001", appId: "vault", kind: "disclose" as const, memoryId: scoreStatementHash(s), count: 1, at: at.toISOString(), salt: salt(), hour, index: 0, proof: [] as string[], root: "" };
  return { ...base, ...seal(entryLeaf(base)) };
}

const rootsOf =
  (d: ScoreDisclosure): RootSource =>
  async () =>
    new Map(d.anchor ? [[d.anchor.hour, d.anchor.root]] : []);

const status =
  (st: ScoreShareStatus | null) =>
  async (): Promise<ScoreShareStatus | null> =>
    st;

const COUNTED: ScoreShareStatus = { state: "counted", endedAt: null };

/** A month of reads: two of four memories in two folders, one protected read, five days active, six writes. */
function log(): { entries: ScoreEntry[]; memoryFolder: Map<string, string> } {
  const day = (n: number) => new Date(Date.parse(ISSUED) - n * 86_400_000 + 1000).toISOString();
  const entries: ScoreEntry[] = [
    { kind: "read", memoryId: "m1", count: 1, at: day(1) },
    { kind: "read", memoryId: "m1", count: 1, at: day(2) },
    { kind: "protected", memoryId: "m3", count: 1, at: day(3) },
    { kind: "index", memoryId: null, count: 4, at: day(4) },
    { kind: "remember", memoryId: "m9", count: 6, at: day(5) },
    // Outside the window: before it, and after the moment the score is made.
    { kind: "read", memoryId: "m2", count: 1, at: day(31) },
    { kind: "read", memoryId: "m4", count: 1, at: new Date(Date.parse(ISSUED) + 5000).toISOString() },
  ];
  return { entries, memoryFolder: new Map([["m1", "f1"], ["m2", "f1"], ["m3", "f2"], ["m4", "f2"]]) };
}

async function made(opts: { signer?: "app" | "vault"; at?: string } = {}): Promise<ScoreDisclosure> {
  const issuedAt = opts.at ?? ISSUED;
  const { entries, memoryFolder } = log();
  const s = shareableScore({ entries, memoryFolder, folders: [], readable: 4, issuedAt });
  const key = opts.signer === "vault" ? await vaultSigningKey(VAULT) : await scoreSigningKey(VAULT, CURSOR);
  const d = makeScoreDisclosure(key, { origin: ORIGIN, periodSeconds: PERIOD, issuedAt }, opts.signer ?? "app", scoreClaimFor(CURSOR, s, issuedAt));
  return { ...d, anchor: anchorFor(d.statement) };
}

/** Signs a changed statement again with a key given: what someone without the vault's key could make. */
async function resign(d: ScoreDisclosure, change: (s: ScoreStatement) => ScoreStatement, seed = OTHER): Promise<ScoreDisclosure> {
  const key = await scoreSigningKey(seed, CURSOR);
  const statement = change({ ...d.statement, signingKey: key.publicKey });
  const out: ScoreDisclosure = { ...d, statement, signature: signScoreStatement(key, statement) };
  return { ...out, anchor: anchorFor(statement) };
}

describe("an app's public id", () => {
  it("names known clients by their kind, web apps by their host, and others by their name", () => {
    expect(scoreAppFor({ name: "Cursor at work", kind: "cursor" })).toEqual({ id: "cursor", name: "Cursor" });
    expect(scoreAppFor({ name: "My editor", kind: "claude-code" })).toEqual({ id: "claude-code", name: "Claude Code" });
    expect(scoreAppFor({ name: "Notes", kind: "extension" })).toEqual({ id: "browser-extension", name: "Sigil browser extension" });
    expect(scoreAppFor({ name: "Example Notes (Notes.Example.com)", kind: "web" })).toEqual({ id: "web:notes.example.com", name: "Example Notes (Notes.Example.com)" });
    expect(scoreAppFor({ name: "Local app (localhost:4173)", kind: "web" })).toEqual({ id: "web:localhost:4173", name: "Local app (localhost:4173)" });
    expect(scoreAppFor({ name: "  Réunion   Helper ", kind: "other" })).toEqual({ id: "app:reunion-helper", name: "Réunion Helper" });
    expect(() => scoreAppFor({ name: "!!!", kind: "other" })).toThrow(/name first/);
  });

  it("refuses an id that does not follow from its name", () => {
    expect(scoreAppProblem({ id: "cursor", name: "Cursor" })).toBeNull();
    expect(scoreAppProblem({ id: "cursor", name: "Not Cursor" })).toMatch(/own name/);
    expect(scoreAppProblem({ id: "web:evil.example", name: "Notes (notes.example.com)" })).toMatch(/ends with its host/);
    expect(scoreAppProblem({ id: "app:other", name: "Helper" })).toMatch(/not the one its name gives/);
    expect(scoreAppProblem({ id: "anything", name: "Helper" })).toMatch(/not known/);
  });
});

describe("the score that is shared", () => {
  it("counts only the 30 days up to the moment it is made, and refuses an app that did nothing", () => {
    const { entries, memoryFolder } = log();
    const s = shareableScore({ entries, memoryFolder, folders: [], readable: 4, issuedAt: ISSUED });
    // One of four memories read in full plus one protected: 2 of 4 (15), two folders (10), one protected read (10), 5 days (3), 6 writes (2).
    expect(s.parts.map((p) => [p.key, p.points])).toEqual([
      ["reads", 15],
      ["folders", 10],
      ["protected", 10],
      ["often", 3],
      ["writes", 2],
    ]);
    expect(s.score).toBe(60);
    const c = scoreClaimFor(CURSOR, s, ISSUED);
    expect(c).toEqual({ kind: "score", app: CURSOR, windowDays: 30, from: scoreFrom(ISSUED), score: 60, level: "regular", parts: { reads: 15, folders: 10, protected: 10, often: 3, writes: 2 } });
    expect(scoreClaimProblem(c, ISSUED)).toBeNull();
    const quiet = shareableScore({ entries: [], memoryFolder, folders: [], readable: 4, issuedAt: ISSUED });
    expect(() => scoreClaimFor(CURSOR, quiet, ISSUED)).toThrow(/no score to share/);
  });

  it("refuses a claim whose parts do not add up, are out of bounds, or name another window", () => {
    const { entries, memoryFolder } = log();
    const c = scoreClaimFor(CURSOR, shareableScore({ entries, memoryFolder, folders: [], readable: 4, issuedAt: ISSUED }), ISSUED);
    expect(scoreClaimProblem({ ...c, score: 90, level: "light" }, ISSUED)).toMatch(/do not add up/);
    expect(scoreClaimProblem({ ...c, level: "light" }, ISSUED)).toMatch(/level/);
    expect(scoreClaimProblem({ ...c, parts: { ...c.parts, protected: 40 }, score: 30 }, ISSUED)).toMatch(/from 0 to 25/);
    expect(scoreClaimProblem({ ...c, parts: { reads: 15, folders: 10, protected: 10, often: 3 } }, ISSUED)).toMatch(/five/);
    expect(scoreClaimProblem({ ...c, from: scoreFrom(ISSUED, 7) }, ISSUED)).toMatch(/window/);
    expect(scoreClaimProblem({ ...c, windowDays: 7 }, ISSUED)).toMatch(/30 days/);
    expect(levelOf(80)).toBe("light");
    expect(levelOf(79)).toBe("regular");
    expect(levelOf(49)).toBe("heavy");
  });
});

describe("a shared score as a proof", () => {
  it("is made, sealed and checked, showing the score and hiding the log, the folders and the vault", async () => {
    const d = await made();
    const again = parseDisclosure(JSON.stringify(d)) as ScoreDisclosure;
    expect(again.version).toBe(4);
    const r = await verifyDisclosure(again, { published: rootsOf(d), scoreStatus: status(COUNTED) });
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.zeroKnowledge).toBe(false);
    expect(r.claim).toBe("One owner's privacy score for Cursor: 60 of 100, regular reader");
    expect(describeDisclosure(d)).toBe(r.claim);
    expect(r.attestedBy).toMatch(/not a zero-knowledge proof/);
    expect(r.hidden.join("\n")).toMatch(/read log/);
    expect(r.hidden.join("\n")).toMatch(/key their vault made for this app alone/);
    expect(disclosureParts(d)).toEqual({ shown: r.shown, hidden: r.hidden });
    expect(disclosureHash(d)).toBe(scoreStatementHash(d.statement));

    // Nothing of the log is in the document: no memory, no folder, no time of a read.
    const text = JSON.stringify(d);
    for (const secret of ["m1", "m3", "f1", "f2", "remember"]) expect(text).not.toContain(`"${secret}"`);
  });

  it("is signed by a key made for that app alone, the same for every score of the app, unlinked to the vault's own key", async () => {
    const vault = await vaultSigningKey(VAULT);
    const cursor = await scoreSigningKey(VAULT, CURSOR);
    const claude = await scoreSigningKey(VAULT, scoreAppFor({ name: "Claude", kind: "claude-desktop" }));
    expect((await scoreSigningKey(VAULT, CURSOR)).publicKey).toBe(cursor.publicKey);
    expect(new Set([vault.publicKey, cursor.publicKey, claude.publicKey]).size).toBe(3);
    expect((await scoreSigningKey(OTHER, CURSOR)).publicKey).not.toBe(cursor.publicKey);

    const d = await made({ signer: "vault" });
    expect(d.statement.signingKey).toBe(vault.publicKey);
    const r = await verifyDisclosure(d, { published: rootsOf(d), scoreStatus: status(COUNTED) });
    expect(r.ok).toBe(true);
    expect(r.shown.join("\n")).toMatch(/vault's own signing key/);
  });

  it("fails when a number is changed after signing", async () => {
    const d = await made();
    const changed: ScoreDisclosure = { ...d, statement: { ...d.statement, claim: { ...d.statement.claim, score: 85, level: "light", parts: { ...d.statement.claim.parts, reads: 0 } } } };
    const r = await verifyDisclosure(changed, { published: rootsOf(d), scoreStatus: status(COUNTED) });
    expect(r.ok).toBe(false);
    expect(r.checks.find((c) => c.name === "signature")?.ok).toBe(false);
    // The anchor carries the hash of the statement that was signed, not of the changed one.
    expect(r.checks.find((c) => c.name === "anchor")?.ok).toBe(false);
    expect(r.claim).toBeNull();
  });

  it("fails when forged: signed by another key, with parts that do not add up, or under a made-up root", async () => {
    const d = await made();
    // Another key signs a better score: the signature holds, but no site counts it.
    const forged = await resign(d, (s) => ({ ...s, claim: { ...s.claim, score: 100, level: "light", parts: { reads: 0, folders: 0, protected: 0, often: 0, writes: 0 } } }));
    const r1 = await verifyDisclosure(forged, { published: rootsOf(d), scoreStatus: status(null) });
    expect(r1.ok).toBe(false);
    expect(r1.checks.find((c) => c.name === "signature")?.ok).toBe(true);
    expect(r1.checks.find((c) => c.name === "shared")?.detail).toMatch(/does not count this score/);
    expect(r1.checks.find((c) => c.name === "published")?.ok).toBe(false);

    const bad = await resign(d, (s) => ({ ...s, claim: { ...s.claim, score: 95, level: "light" } }));
    const r2 = await verifyDisclosure(bad, { published: rootsOf(bad), scoreStatus: status(COUNTED) });
    expect(r2.ok).toBe(false);
    expect(r2.checks.find((c) => c.name === "claim")?.detail).toMatch(/do not add up/);

    const noSigner = await resign(d, (s) => ({ ...s, signer: "nobody" as "app" }));
    expect((await verifyDisclosure(noSigner, { published: rootsOf(noSigner), scoreStatus: status(COUNTED) })).checks.find((c) => c.name === "claim")?.ok).toBe(false);

    // With no published or on-chain roots to compare, the document only agrees with itself.
    const r3 = await verifyDisclosure(d, { scoreStatus: status(COUNTED) });
    expect(r3.ok).toBe(false);
    expect(r3.checks.find((c) => c.name === "roots")?.ok).toBe(false);
  });

  it("fails once its owner withdrew it, or when no site was asked, and holds when replaced by a newer one", async () => {
    const d = await made();
    const withdrawn = await verifyDisclosure(d, { published: rootsOf(d), scoreStatus: status({ state: "withdrawn", endedAt: "2026-12-02T13:00:00.000Z" }) });
    expect(withdrawn.ok).toBe(false);
    expect(withdrawn.checks.find((c) => c.name === "shared")?.detail).toMatch(/withdrew it on 2026-12-02 13:00 UTC/);

    const asked = await verifyDisclosure(d, { published: rootsOf(d) });
    expect(asked.ok).toBe(false);
    expect(asked.checks.find((c) => c.name === "shared")?.detail).toMatch(/No site was asked/);

    const unreadable = await verifyDisclosure(d, {
      published: rootsOf(d),
      scoreStatus: async () => {
        throw new Error("the site answered 500");
      },
    });
    expect(unreadable.ok).toBe(false);

    const replaced = await verifyDisclosure(d, { published: rootsOf(d), scoreStatus: status({ state: "replaced", endedAt: "2026-12-03T09:00:00.000Z" }) });
    expect(replaced.ok).toBe(true);
    expect(replaced.checks.find((c) => c.name === "shared")?.detail).toMatch(/newer score/);
    const expired = await verifyDisclosure(d, { published: rootsOf(d), scoreStatus: status({ state: "expired", endedAt: "2027-03-02T12:00:00.000Z" }) });
    expect(expired.ok).toBe(true);
  });

  it("must be sealed within the hour it says it was made, and answers no app's request", async () => {
    const d = await made();
    const unsealed = await verifyDisclosure({ ...d, anchor: null }, { published: rootsOf(d), scoreStatus: status(COUNTED) });
    expect(unsealed.checks.find((c) => c.name === "anchor")?.detail).toMatch(/not sealed yet/);
    const late = { ...d, anchor: anchorFor(d.statement, new Date(Date.parse(ISSUED) + 2 * 3600_000)) };
    const r = await verifyDisclosure(late, { published: rootsOf(late), scoreStatus: status(COUNTED) });
    expect(r.checks.find((c) => c.name === "anchor")?.detail).toMatch(/more than an hour after/);

    const request = newProofRequest({ app: "app-0000000001", question: { kind: "age", years: 18 }, purpose: "To check." });
    const answer = await checkProofAnswer(d, request, { published: rootsOf(d), scoreStatus: status(COUNTED) });
    expect(answer.ok).toBe(false);
    expect(answer.checks.find((c) => c.name === "for")?.ok).toBe(false);
  });

  it("refuses to make a statement whose claim does not hold", async () => {
    const key = await scoreSigningKey(VAULT, CURSOR);
    const { entries, memoryFolder } = log();
    const c = scoreClaimFor(CURSOR, shareableScore({ entries, memoryFolder, folders: [], readable: 4, issuedAt: ISSUED }), ISSUED);
    expect(() => makeScoreDisclosure(key, { origin: ORIGIN, periodSeconds: PERIOD, issuedAt: ISSUED }, "app", { ...c, score: 99 })).toThrow(/add up/);
    expect(() => makeScoreDisclosure(key, { origin: ORIGIN, periodSeconds: PERIOD, issuedAt: "2026-12-03T12:00:00.000Z" }, "app", c)).toThrow(/window/);
  });
});
