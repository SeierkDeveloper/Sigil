// Apps ask, the owner answers with a proof (open standard 1.9): a request in
// one canonical form, sealed between the app and the vault; an answer made for
// real with the WebAssembly prover, bound to that request; and the checks an
// app runs on it. A proof replayed for another request, another app or another
// question fails; an expired request cannot be answered, and a proof made or
// sealed after the expiry does not count.

import { afterAll, describe, expect, it } from "vitest";
import {
  answerProofRequest,
  checkProofAnswer,
  claimAnswersQuestion,
  cleanProofQuestion,
  describeProofQuestion,
  entryLeaf,
  fromHex32,
  hex32,
  merkleProof,
  merkleRoot,
  newProofRequest,
  openProofAnswer,
  openProofRequest,
  parseDisclosure,
  proofRequestExpired,
  proofRequestKey,
  proofRequestProblem,
  randomBytes,
  sealProofAnswer,
  sealProofRequest,
  signZkDisclosure,
  spaceProofKey,
  vaultSigningKey,
  verifyDisclosure,
  zkStatementHash,
  type ProofRequest,
  type RootSource,
  type SealedEntry,
  type ZkDisclosure,
  type ZkEngine,
  type ZkStatement,
} from "../src";
import { closeBb, hash, nodeZk, prove } from "./fixtures/zk";

const VAULT = Uint8Array.from({ length: 32 }, (_, i) => i + 41);
const ORIGIN = "https://sigil.example";
const PERIOD = 3600;
const engine: ZkEngine = { hash, prove };
const ASKED = Date.parse("2026-11-30T09:00:00.000Z");
const NOW = ASKED + 10 * 60_000;

afterAll(closeBb);

function anchorFor(s: ZkStatement, delayMs = 5000): SealedEntry {
  const at = new Date(Date.parse(s.issuedAt) + delayMs);
  const hour = Math.floor(at.getTime() / 1000 / PERIOD);
  const base = { id: "anchor-0001", appId: "vault", kind: "disclose" as const, memoryId: zkStatementHash(s), count: 1, at: at.toISOString(), salt: "ab".repeat(32), hour, index: 0, proof: [] as string[], root: "" };
  const leaves = [...Array.from({ length: 3 }, () => randomBytes(32)), fromHex32(entryLeaf(base))];
  return { ...base, index: 3, proof: merkleProof(leaves, 3).map(hex32), root: hex32(merkleRoot(leaves)) };
}

const rootsOf = (d: ZkDisclosure): RootSource => async () => new Map(d.anchor ? [[d.anchor.hour, d.anchor.root]] : []);
const failed = (r: { checks: { name: string; ok: boolean }[] }) => r.checks.filter((c) => !c.ok).map((c) => c.name);

function ask(question: unknown, app = "app-0000001", seconds = 86_400): ProofRequest {
  return newProofRequest({ app, question, purpose: "To open an account for adults only", expiresInSeconds: seconds, now: ASKED });
}

async function answer(r: ProofRequest, input: Parameters<typeof answerProofRequest>[5], now = NOW): Promise<ZkDisclosure> {
  const key = await vaultSigningKey(VAULT);
  const d = await answerProofRequest(engine, key, { origin: ORIGIN, periodSeconds: PERIOD, now }, r, "Claude", input);
  return { ...d, anchor: anchorFor(d.statement) };
}

const check = (d: ZkDisclosure, r: Pick<ProofRequest, "id" | "app" | "nonce" | "question">) => checkProofAnswer(d, r, { published: rootsOf(d), zk: nodeZk });

describe("a question", () => {
  it("has one canonical form, from what an app writes", () => {
    expect(cleanProofQuestion({ kind: "age", years: 18 })).toEqual({ kind: "age", field: null, years: 18 });
    expect(cleanProofQuestion({ kind: "number", field: "  Income ", min: "50,000" })).toEqual({ kind: "number", field: "Income", min: "50000", max: null });
    expect(cleanProofQuestion({ kind: "number", min: 1.50, max: "+2.000" })).toEqual({ kind: "number", field: null, min: "1.5", max: "2" });
    expect(cleanProofQuestion({ kind: "date", field: "Born", before: "2000-01-01" })).toEqual({ kind: "date", field: "Born", before: "2000-01-01", after: null });
    expect(cleanProofQuestion({ kind: "oneOf", field: "Country", options: [" Sweden", "Norway  "] })).toEqual({ kind: "oneOf", field: "Country", options: ["Sweden", "Norway"] });
    expect(cleanProofQuestion({ kind: "member", space: "space-fixture-0001", field: "ignored" })).toEqual({ kind: "member", space: "space-fixture-0001" });
  });

  it("is refused in plain words when no proof could answer it", () => {
    expect(() => cleanProofQuestion({ kind: "age", years: 0 })).toThrow(/from 1 to 150/);
    expect(() => cleanProofQuestion({ kind: "date" })).toThrow(/needs a day/);
    expect(() => cleanProofQuestion({ kind: "date", before: "2000-01-02", after: "2000-01-01" })).toThrow(/No day is both/);
    expect(() => cleanProofQuestion({ kind: "number", min: "10", max: "9" })).toThrow(/more than the most/);
    expect(() => cleanProofQuestion({ kind: "number", min: "ten" })).toThrow(/not a plain number/);
    expect(() => cleanProofQuestion({ kind: "oneOf", options: ["A", "a"] })).toThrow(/twice/);
    expect(() => cleanProofQuestion({ kind: "oneOf", options: Array.from({ length: 33 }, (_, i) => `x${i}`) })).toThrow(/from 1 to 32/);
    expect(() => cleanProofQuestion({ kind: "member", space: "short" })).toThrow(/id of the team space/);
    expect(() => cleanProofQuestion({ kind: "income" })).toThrow(/age, date, number, oneOf, member, history or continuity/);
  });

  it("reads in plain words", () => {
    expect(describeProofQuestion(cleanProofQuestion({ kind: "age", years: 18 }))).toBe("Is the owner at least 18 years old?");
    expect(describeProofQuestion(cleanProofQuestion({ kind: "number", field: "Income", min: "50000" }))).toBe("Is Income at least 50,000?");
    expect(describeProofQuestion(cleanProofQuestion({ kind: "oneOf", field: "Country", options: ["Sweden", "Norway", "Denmark"] }))).toBe("Is Country one of Sweden, Norway or Denmark?");
    expect(describeProofQuestion(cleanProofQuestion({ kind: "date", before: "2000-01-01" }))).toBe("Is the date before 1 January 2000?");
  });
});

describe("a request", () => {
  it("is well formed, expires from a minute to seven days on, with a fresh id and nonce", () => {
    const r = ask({ kind: "age", years: 18 });
    expect(proofRequestProblem(r)).toBeNull();
    expect(r.nonce).toMatch(/^[0-9a-f]{64}$/);
    expect(r.expiresAt).toBe("2026-12-01T09:00:00.000Z");
    expect(ask({ kind: "age", years: 18 }).id).not.toBe(r.id);
    expect(() => ask({ kind: "age", years: 18 }, "app-0000001", 30)).toThrow(/one minute to seven days/);
    expect(() => ask({ kind: "age", years: 18 }, "app-0000001", 8 * 86_400)).toThrow(/one minute to seven days/);
    expect(() => newProofRequest({ app: "app-0000001", question: { kind: "age", years: 18 }, purpose: "  " })).toThrow(/Say why/);
    expect(proofRequestExpired(r, Date.parse(r.expiresAt) - 1)).toBe(false);
    expect(proofRequestExpired(r, Date.parse(r.expiresAt))).toBe(true);
    expect(proofRequestProblem({ ...r, question: { kind: "age", years: "18" } })).toMatch(/question/);
  });

  it("is sealed between the app and the vault, and cannot be moved to another id or app", async () => {
    const secret = randomBytes(32);
    const key = await proofRequestKey(secret);
    const r = ask({ kind: "age", years: 18 });
    const box = await sealProofRequest(key, r);
    expect(box).not.toContain("adults");
    expect(await openProofRequest(key, r.app, r.id, box)).toEqual(r);
    await expect(openProofRequest(key, r.app, "another-id-0001", box)).rejects.toThrow();
    await expect(openProofRequest(key, "app-0000002", r.id, box)).rejects.toThrow();
    await expect(openProofRequest(await proofRequestKey(randomBytes(32)), r.app, r.id, box)).rejects.toThrow();
    const answerBox = await sealProofAnswer(key, r.app, r.id, { hello: 1 });
    expect(await openProofAnswer(key, r.app, r.id, answerBox)).toEqual({ hello: 1 });
    await expect(openProofAnswer(key, r.app, "another-id-0001", answerBox)).rejects.toThrow();
  });
});

describe("an answer", () => {
  it("over 18: the proof answers exactly this request, and the birth date is nowhere in it", async () => {
    const r = ask({ kind: "age", field: "Date of birth", years: 18 });
    const d = await answer(r, { field: "Born", value: "1990-04-02" });
    const text = JSON.stringify(d);
    expect(text).not.toContain("1990");
    expect(d.statement.request).toMatchObject({ id: r.id, app: r.app, appName: "Claude", nonce: r.nonce, question: r.question, purpose: r.purpose, askedAt: r.askedAt, expiresAt: r.expiresAt });
    const res = await check(parseDisclosure(text) as ZkDisclosure, r);
    expect(failed(res)).toEqual([]);
    expect(res.ok).toBe(true);
    expect(res.pendingSeal).toBe(false);
    expect(res.claim).toBe("Born is on or before 30 November 2008: at least 18 years on 30 November 2026");
    expect(res.request).toMatchObject({ appName: "Claude", question: "Is the owner at least 18 years old?", purpose: "To open an account for adults only", askedAt: r.askedAt });
    expect(res.checks.find((c) => c.name === "request")?.detail).toContain("The value was never shared");
  });

  it("income at least 50,000, one of a list, and a team space: each answers its request", async () => {
    const income = ask({ kind: "number", field: "Income", min: "50,000" });
    const a = await answer(income, { field: "Income", value: "87,350" });
    expect(JSON.stringify(a)).not.toMatch(/87,?350/);
    expect((await check(a, income)).ok).toBe(true);

    const country = ask({ kind: "oneOf", field: "Country", options: ["Norway", "Sweden", "Denmark"] });
    const b = await answer(country, { field: "Country", value: "Sweden" });
    expect((await check(b, country)).ok).toBe(true);

    const space = "space-fixture-0001";
    const member = ask({ kind: "member", space });
    const key = await spaceProofKey(randomBytes(32), space, 1);
    const c = await answer(member, { space: { label: "Research", epoch: 1, key } });
    const tag = (c.statement.claim as { tag: string }).tag;
    const res = await checkProofAnswer(c, member, { published: rootsOf(c), zk: nodeZk, spaceTag: async () => ({ tag, current: true, endedAt: null }) });
    expect(failed(res)).toEqual([]);
  });

  it("is refused when the line does not meet the question, or the request has expired", async () => {
    await expect(answer(ask({ kind: "number", field: "Income", min: "90000" }), { field: "Income", value: "87,350" })).rejects.toThrow(/would not be true/);
    const r = ask({ kind: "age", years: 18 }, "app-0000001", 120);
    await expect(answer(r, { field: "Born", value: "1990-04-02" }, Date.parse(r.expiresAt))).rejects.toThrow(/expired/);
    await expect(answer(ask({ kind: "age", years: 18 }), { space: { label: "x", epoch: 1, key: 1n } })).rejects.toThrow(/line of a memory/);
  });

  it("does not check for another request, another app or another question", async () => {
    const r = ask({ kind: "age", years: 18 });
    const d = await answer(r, { field: "Born", value: "1990-04-02" });
    const other = ask({ kind: "age", years: 18 });
    const res = await check(d, other);
    expect(res.ok).toBe(false);
    expect(failed(res)).toEqual(["for"]);
    expect(res.checks.find((c) => c.name === "for")?.detail).toBe("This proof answers another request, not this one.");

    const forApp = await check(d, { ...r, app: "app-0000002" });
    expect(failed(forApp)).toEqual(["for"]);
    expect(forApp.checks.find((c) => c.name === "for")?.detail).toBe("This proof was made for another app.");

    expect(failed(await check(d, { ...r, nonce: "00".repeat(32) }))).toEqual(["for"]);
    expect(failed(await check(d, { ...r, question: { kind: "age", field: null, years: 21 } }))).toEqual(["for"]);
  });

  it("cannot be moved onto another request: changing the request breaks the signature or the proof", async () => {
    const r = ask({ kind: "age", years: 18 });
    const d = await answer(r, { field: "Born", value: "1990-04-02" });
    const other = ask({ kind: "age", years: 18 }, "app-0000002");
    // The statement edited to name the other request, without signing again: the signature fails.
    const edited = { ...d, statement: { ...d.statement, request: { ...d.statement.request!, id: other.id, app: other.app, nonce: other.nonce } } };
    const a = await check(edited, other);
    expect(failed(a)).toContain("signature");
    expect(failed(a)).toContain("proof");
    // Signed again by the same vault for the other request: the proof was made for the first statement and no longer holds.
    const key = await vaultSigningKey(VAULT);
    const statement = { ...d.statement, request: { ...d.statement.request!, id: other.id, app: other.app, nonce: other.nonce } };
    const resigned = { ...signZkDisclosure(key, statement, d.proof), anchor: anchorFor(statement) };
    expect(failed(await check(resigned, other))).toEqual(["proof"]);
  });

  it("made or sealed after the request expired does not count", async () => {
    const r = ask({ kind: "age", years: 18 }, "app-0000001", 15 * 60);
    const d = await answer(r, { field: "Born", value: "1990-04-02" });
    const late = { ...d, anchor: anchorFor(d.statement, 20 * 60_000) };
    const res = await checkProofAnswer(late, r, { published: rootsOf(late), zk: nodeZk });
    expect(failed(res)).toEqual(["request"]);
    expect(res.checks.find((c) => c.name === "request")?.detail).toMatch(/sealed after the request expired/);
    // A statement signed after the expiry, as a vault with a wrong clock might: refused by the check too.
    const key = await vaultSigningKey(VAULT);
    const statement = { ...d.statement, issuedAt: new Date(Date.parse(r.expiresAt) + 1000).toISOString() };
    const after = { ...signZkDisclosure(key, statement, d.proof), anchor: anchorFor(statement) };
    expect(failed(await verifyDisclosure(after, { published: rootsOf(after), zk: nodeZk }))).toEqual(expect.arrayContaining(["request"]));
  });

  it("waits for its seal: everything else holds before the hour is over", async () => {
    const r = ask({ kind: "age", years: 18 });
    const d = { ...(await answer(r, { field: "Born", value: "1990-04-02" })), anchor: null };
    const res = await check(d, r);
    expect(res.ok).toBe(false);
    expect(res.pendingSeal).toBe(true);
    expect(failed(res)).toEqual(["anchor"]);
  });

  it("is told apart from a proof that answers no request, and a claim that does not answer the question", async () => {
    const key = await vaultSigningKey(VAULT);
    const r = ask({ kind: "age", years: 18 });
    const d = await answer(r, { field: "Born", value: "1990-04-02" });
    const { request: _r, ...bare } = d.statement;
    const plain = { ...signZkDisclosure(key, bare, d.proof), anchor: anchorFor(bare) };
    const res = await check(plain, r);
    expect(failed(res)).toEqual(expect.arrayContaining(["for"]));
    expect(res.request).toBeNull();
    expect(claimAnswersQuestion({ kind: "age", field: null, years: 21 }, d.statement.claim, d.statement.issuedAt)).toMatch(/age/);
    expect(claimAnswersQuestion({ kind: "number", field: null, min: "1", max: null }, d.statement.claim, d.statement.issuedAt)).toMatch(/another kind/);
  });
});
