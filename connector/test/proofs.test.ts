// The request_proof tool: an app asks the owner one question and gets a proof
// as the answer, never the data. What the model is told at each step, and the
// checker the connector loads when Barretenberg is installed, run here on a
// real proof made by the same code the vault runs.

import { afterAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  answerHistoryRequest,
  answerProofRequest,
  checkProofAnswer,
  fromHex32,
  hex32,
  merkleProof,
  merkleRoot,
  newProofRequest,
  presenceLeaf,
  randomBytes,
  signPresence,
  toHex,
  vaultSigningKey,
  type CertificateHour,
  type ProofRequest,
  type ProofRequestStatus,
  type ZkDisclosure,
} from "@sigil/core";
import { closeBb, hash, prove } from "../../packages/core/test/fixtures/zk";
import { createServer, formatAsked, formatProofStatus, type Reader } from "../src/server";
import { bbChecker, ProofAsker, type ProofTools } from "../src/proofs";

afterAll(closeBb);

const reader: Reader = {
  listFolders: async () => [],
  search: async () => [],
  read: async (ids) => ({ memories: [], missing: ids }),
  profile: async () => null,
  propose: async () => ({ id: "prop12345678" }),
};

const SITE = "https://sigil.example";
const textOf = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? "");

const request = (question: unknown = { kind: "age", years: 18 }): ProofRequest => newProofRequest({ app: "app-0000001", question, purpose: "Adults only" });

async function proofFor(r: ProofRequest): Promise<ZkDisclosure> {
  const key = await vaultSigningKey(Uint8Array.from({ length: 32 }, (_, i) => i + 7));
  return answerProofRequest({ hash, prove }, key, { origin: SITE, periodSeconds: 3600 }, r, "Claude", { field: "Born", value: "1990-04-02" });
}

function stub(state: ProofRequestStatus["state"], opts: { proof?: ZkDisclosure; zkChecked?: boolean; ok?: boolean } = {}) {
  const asked: unknown[] = [];
  const r = request();
  const tools: ProofTools & { asked: unknown[] } = {
    asked,
    site: SITE,
    ask: async (input) => (asked.push(input), r),
    status: async () => ({ state, request: r, proof: opts.proof ?? null, decidedAt: null }),
    check: async (proof) => {
      const res = await checkProofAnswer(proof, r, { zk: { verify: async () => opts.ok !== false } });
      return { ...res, zkChecked: opts.zkChecked ?? true };
    },
  };
  return tools;
}

async function connect(proofs: ProofTools) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(reader, undefined, undefined, undefined, undefined, proofs).connect(a);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(b);
  return client;
}

describe("request_proof", () => {
  it("is offered, and the instructions say what it is for", async () => {
    const client = await connect(stub("waiting"));
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "request_proof");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(tool?.description).toContain("never the data");
    expect(client.getInstructions()).toContain("request_proof asks them in their Sigil vault");
  });

  it("asks with a question and a purpose, and says where it waits", async () => {
    const proofs = stub("waiting");
    const client = await connect(proofs);
    const out = textOf(await client.callTool({ name: "request_proof", arguments: { kind: "number", field: "Income", min: "50000", purpose: "A loan check", expires_in_minutes: 60 } }));
    expect(proofs.asked).toEqual([{ question: { kind: "number", field: "Income", min: "50000" }, purpose: "A loan check", expiresInSeconds: 3600 }]);
    expect(out).toMatch(/^Asked\. The question waits for the user in their Sigil vault, under Proof: "Is the owner at least 18 years old\?"/);
    expect(out).toContain("Call request_proof with this id later");
    const noPurpose = await client.callTool({ name: "request_proof", arguments: { kind: "age", years: 18 } });
    expect(noPurpose.isError).toBe(true);
    expect(textOf(noPurpose)).toContain("Say why you ask");
    expect((await client.callTool({ name: "request_proof", arguments: {} })).isError).toBe(true);
  });

  it("says plainly when the request waits, was refused or expired", () => {
    const r = request();
    expect(formatProofStatus({ state: "waiting", request: r, proof: null, decidedAt: null }, null, SITE)).toMatch(/^No answer yet: "Is the owner at least 18 years old\?" still waits/);
    expect(formatProofStatus({ state: "denied", request: r, proof: null, decidedAt: null }, null, SITE)).toBe('The user said no to "Is the owner at least 18 years old?". They did not answer it.');
    expect(formatProofStatus({ state: "expired", request: r, proof: null, decidedAt: null }, null, SITE)).toMatch(/expired at .* before the user answered it\. It can no longer be answered\./);
    expect(formatAsked(r)).toContain(`Request id: ${r.id}`);
  });

  it("returns the answer with how it checked: the claim, that the value was never shared, and the proof itself", async () => {
    const r = request();
    const proof = await proofFor(r);
    const client = await connect({ ...stub("answered", { proof }), status: async () => ({ state: "answered", request: r, proof, decidedAt: null }), check: async (p) => ({ ...(await checkProofAnswer(p, r, { zk: { verify: async () => true } })), zkChecked: true }) });
    const out = textOf(await client.callTool({ name: "request_proof", arguments: { id: r.id } }));
    expect(out).toContain('The user answered "Is the owner at least 18 years old?" with a proof: Born is on or before');
    expect(out).toContain("The value itself was never shared");
    expect(out).toContain("The zero-knowledge proof was checked here");
    // Made just now, so its hour is not sealed yet: the app is told to come back for the seal.
    expect(out).toContain("Its seal comes once the hour it was made in is over");
    expect(out).toContain(`${SITE}/verify`);
    expect(out).not.toContain("1990");
    expect(out).toContain(JSON.stringify(proof));
  });

  it("says when the zero-knowledge part could not be checked here, and refuses an answer that does not check", async () => {
    const r = request();
    const proof = await proofFor(r);
    const unchecked = formatProofStatus({ state: "answered", request: r, proof, decidedAt: null }, { ...(await checkProofAnswer(proof, r)), zkChecked: false }, SITE);
    expect(unchecked).toContain("was not checked on this machine, because Barretenberg (@aztec/bb.js) is not installed");
    // For another request: the proof does not answer it.
    const other = request();
    const wrong = formatProofStatus({ state: "answered", request: other, proof, decidedAt: null }, { ...(await checkProofAnswer(proof, other, { zk: { verify: async () => true } })), zkChecked: true }, SITE);
    expect(wrong).toMatch(/^The user's answer to .* does not check, so do not rely on it:\n- This proof answers another request, not this one\./);
    expect(wrong).not.toContain(JSON.stringify(proof));
  });
});

describe("request_proof about sealed history", () => {
  it("asks how far back the vault's history goes, or whether it was kept without a long gap", async () => {
    const proofs = stub("waiting");
    const client = await connect(proofs);
    await client.callTool({ name: "request_proof", arguments: { kind: "history", amount: 2, unit: "years", purpose: "Long-standing members only" } });
    await client.callTool({ name: "request_proof", arguments: { kind: "continuity", months: 24, active_months: 20, max_gap_days: 45, purpose: "One account per person" } });
    expect(proofs.asked).toEqual([
      { question: { kind: "history", amount: 2, unit: "years" }, purpose: "Long-standing members only", expiresInSeconds: 86_400 },
      { question: { kind: "continuity", months: 24, activeMonths: 20, maxGapDays: 45 }, purpose: "One account per person", expiresInSeconds: 86_400 },
    ]);
    const { tools } = await client.listTools();
    expect(tools.find((t) => t.name === "request_proof")?.description).toContain("never the first");
    expect(client.getInstructions()).toContain("a long or continuous sealed history");
  });

  it("returns the answer checked in full: the hours it shows, never the first, and no circuit to check", async () => {
    const r = newProofRequest({ app: "app-0000001", question: { kind: "history", amount: 1, unit: "years" }, purpose: "Long-standing members only" });
    const key = await vaultSigningKey(Uint8Array.from({ length: 32 }, (_, i) => i + 7));
    const now = Math.floor(Date.now() / 3_600_000);
    const hours: CertificateHour[] = [];
    for (let h = now - 600 * 24; h < now - 24; h += 30 * 24) {
      const entry = { id: `presence-${h}`, at: new Date(h * 3_600_000 + 1000).toISOString(), salt: toHex(randomBytes(32)), sig: signPresence(key, SITE, h, 3600) };
      const leaves = [hex32(randomBytes(32)), presenceLeaf(entry)].map(fromHex32);
      hours.push({ hour: h, entry, index: 1, proof: merkleProof(leaves, 1).map(hex32), root: hex32(merkleRoot(leaves)) });
    }
    const proof = answerHistoryRequest(key, { origin: SITE, periodSeconds: 3600 }, r, "Claude", { hours });
    const published = async (asked: number[]) => new Map(hours.filter((h) => asked.includes(h.hour)).map((h) => [h.hour, h.root]));
    const check = { ...(await checkProofAnswer(proof, r, { published })), zkChecked: false };
    const out = formatProofStatus({ state: "answered", request: r, proof, decidedAt: null }, check, SITE);
    expect(out).toContain(`The user answered "Does the owner's vault have sealed history going back at least 1 year?" with a proof: Sealed history going back at least 1 year.`);
    expect(out).toContain("It shows one sealed hour from on or before the day 1 year back");
    expect(out).toContain("It does not show the first sealed hour, the other hours, or anything in the vault.");
    expect(out).toContain("This is not a zero-knowledge proof");
    expect(out).not.toContain("Barretenberg");
    expect(out).toContain("Its seal comes once the hour it was made in is over");
    expect(out).not.toContain(hours[0].entry.sig);
    // The connector's own check needs no Barretenberg for it.
    let loaded = false;
    const asker = new ProofAsker({ proofs: { check: async (p: unknown, req: unknown) => checkProofAnswer(p as typeof proof, req as ProofRequest, { published }) } } as never, async () => ((loaded = true), null));
    expect((await asker.check(proof, r)).zkChecked).toBe(false);
    expect(loaded).toBe(false);
  });
});

describe("the connector's own checker", () => {
  it("checks a real proof with Barretenberg when it is installed, and refuses a changed one", async () => {
    const zk = await bbChecker(() => import("@aztec/bb.js"));
    expect(zk).not.toBeNull();
    const r = request();
    const proof = await proofFor(r);
    const ok = await checkProofAnswer(proof, r, { zk: zk! });
    expect(ok.checks.find((c) => c.name === "proof")?.ok).toBe(true);
    const bytes = proof.proof.bytes;
    const changed = { ...proof, proof: { ...proof.proof, bytes: bytes.slice(0, 400) + (bytes[400] === "A" ? "B" : "A") + bytes.slice(401) } };
    expect((await checkProofAnswer(changed, r, { zk: zk! })).checks.find((c) => c.name === "proof")?.ok).toBe(false);
  }, 60_000);

  it("is none when Barretenberg is not there", async () => {
    expect(await bbChecker(() => Promise.reject(new Error("Cannot find module")))).toBeNull();
  });
});
