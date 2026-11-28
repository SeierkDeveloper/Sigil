// Fixed claims, proved for real, for the tests of the Solidity verifiers and
// the open standard: a birth date over 18, a country in a list and a member of
// a team space. Each proof carries fresh randomness (zero knowledge), so these
// are written once and checked thereafter, never compared byte for byte.

import { ageBound, COMMIT_KIND, encodeDay, encodeText, spaceProofKey, zkPublicInputs, zkStatementHash, zkWitnessInputs, encodeSpace, type ZkClaim, type ZkStatement } from "../../src/zk";
import { hash, prove } from "./zk";

const BASE = { origin: "https://vault.example", periodSeconds: 3600, signingKey: "fqYvWiaG5mX8Rh-HsKbFwNIxeYogfY92MukNUW7NvBM", issuedAt: "2026-11-28T12:00:00.000Z" };
const SALT = 0x0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1fn;
const SPACE_KEY = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);

const hexOf = (b: Uint8Array) => "0x" + Buffer.from(b).toString("hex");

export async function fixtureStatements(): Promise<{ file: string; statement: ZkStatement; secret: { value: bigint; salt: bigint } | { key: bigint } }[]> {
  const born = encodeDay("1990-04-02");
  const date: ZkClaim = { kind: "range", type: "date", field: "Born", commitment: "", min: null, max: ageBound("2026-11-28", 18), years: 18, on: "2026-11-28" };
  date.commitment = "0x" + (await hash([COMMIT_KIND.date, born, SALT])).toString(16).padStart(64, "0");
  const country = encodeText("Sweden");
  const oneOf: ZkClaim = { kind: "oneOf", field: "Country", commitment: "0x" + (await hash([COMMIT_KIND.text, country, SALT])).toString(16).padStart(64, "0"), options: ["Norway", "Sweden", "Denmark"] };
  const key = await spaceProofKey(SPACE_KEY, "space-fixture-0001", 1);
  const tag = await hash([COMMIT_KIND.space, encodeSpace("space-fixture-0001"), key]);
  const member: ZkClaim = { kind: "spaceMember", space: "space-fixture-0001", label: "Research team", epoch: 1, tag: "0x" + tag.toString(16).padStart(64, "0") };
  return [
    { file: "range.json", statement: { ...BASE, claim: date }, secret: { value: born, salt: SALT } },
    { file: "one-of.json", statement: { ...BASE, claim: oneOf }, secret: { value: country, salt: SALT } },
    { file: "member.json", statement: { ...BASE, claim: member }, secret: { key } },
  ];
}

export async function fixtureProofs(): Promise<Record<string, { circuit: string; statementHash: string; proof: string; publicInputs: string[] }>> {
  const out: Record<string, { circuit: string; statementHash: string; proof: string; publicInputs: string[] }> = {};
  for (const f of await fixtureStatements()) {
    const circuit = f.statement.claim.kind === "range" ? "sigil-range-v1" : f.statement.claim.kind === "oneOf" ? "sigil-one-of-v1" : "sigil-member-v1";
    const made = await prove(circuit, zkWitnessInputs(f.statement, f.secret));
    const expected = zkPublicInputs(f.statement);
    if (made.publicInputs.join() !== expected.join()) throw new Error(`${f.file}: the proof's public inputs are not the statement's.`);
    out[f.file] = { circuit, statementHash: zkStatementHash(f.statement), proof: hexOf(made.proof), publicInputs: made.publicInputs };
  }
  return out;
}
