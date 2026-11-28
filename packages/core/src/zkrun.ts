// Running the circuits: the witness from Noir's executor, the proof and its
// check from Barretenberg (UltraHonk). The same code runs in the vault's proof
// worker, on the verify page and in the tests; each passes in the libraries it
// loaded (@aztec/bb.js and @noir-lang/noir_js), so this file holds no copy of
// them and nothing here loads unless a proof is made or checked.
//
// Every proof is made for the EVM target: keccak transcript with zero
// knowledge on, so the same bytes are checked in a browser and by the Solidity
// verifiers in contracts/src/zk.

import { ZK_ARTIFACTS, ZK_CRS, type ZkCircuitId } from "./zkCircuits";
import { fromBase64Url } from "./encoding";

/** The part of Barretenberg's API the circuits need. */
export interface BbApi {
  srsInitSrs(c: { pointsBuf: Uint8Array; numPoints: number; g2Point: Uint8Array }): Promise<unknown>;
  poseidon2Hash(c: { inputs: Uint8Array[] }): Promise<{ hash: Uint8Array }>;
  circuitProve(c: {
    circuit: { name: string; bytecode: Uint8Array; verificationKey: Uint8Array };
    witness: Uint8Array;
    settings: ProofSettings;
  }): Promise<{ publicInputs: Uint8Array[]; proof: Uint8Array[] }>;
  circuitVerify(c: { verificationKey: Uint8Array; publicInputs: Uint8Array[]; proof: Uint8Array[]; settings: ProofSettings }): Promise<{ verified: boolean }>;
}

export interface ProofSettings {
  ipaAccumulation: boolean;
  oracleHashType: string;
  disableZk: boolean;
  optimizedSolidityVerifier: boolean;
}

/** UltraHonk for the EVM: keccak transcript, zero knowledge on. */
export const EVM_ZK_SETTINGS: ProofSettings = { ipaAccumulation: false, oracleHashType: "keccak", disableZk: false, optimizedSolidityVerifier: false };

/** Noir's executor, as noir_js exports it. */
export interface NoirLike {
  execute(inputs: Record<string, unknown>): Promise<{ witness: Uint8Array }>;
}
export type NoirClass = new (circuit: { bytecode: string; abi: unknown }) => NoirLike;

export function fieldBytes(v: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let x = v;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}

export function bytesField(b: Uint8Array): bigint {
  let v = 0n;
  for (const x of b) v = (v << 8n) | BigInt(x);
  return v;
}

const hex = (b: Uint8Array) => "0x" + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

export async function gunzip(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function fromBase64(text: string): Uint8Array {
  return fromBase64Url(text.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""));
}

/** The G2 point of the setup, and the first G1 point (the generator): all a check needs. */
export async function initVerifierSrs(bb: BbApi): Promise<void> {
  const g1 = new Uint8Array(64);
  g1[31] = 1;
  g1[63] = 2;
  await bb.srsInitSrs({ pointsBuf: g1, numPoints: 1, g2Point: fromHexBytes(ZK_CRS.g2) });
}

/** The setup's points for proving: uncompressed, 64 bytes each, as packages/core/zk/crs-g1.dat holds them. */
export async function initProverSrs(bb: BbApi, g1: Uint8Array): Promise<void> {
  const n = Math.floor(g1.length / 64);
  if (n < ZK_CRS.points) throw new Error("The setup file is too short.");
  await bb.srsInitSrs({ pointsBuf: g1.subarray(0, ZK_CRS.points * 64), numPoints: ZK_CRS.points, g2Point: fromHexBytes(ZK_CRS.g2) });
}

function fromHexBytes(h: string): Uint8Array {
  const s = h.replace(/^0x/, "");
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Poseidon2 as the circuits compute it (a sponge of rate 3). */
export async function poseidon2(bb: BbApi, inputs: bigint[]): Promise<bigint> {
  return bytesField((await bb.poseidon2Hash({ inputs: inputs.map(fieldBytes) })).hash);
}

export interface MadeProof {
  proof: Uint8Array;
  publicInputs: string[];
}

/** The witness from Noir, then the proof. The hidden inputs stay in this process. */
export async function proveCircuit(bb: BbApi, Noir: NoirClass, id: ZkCircuitId, inputs: Record<string, unknown>, onStage?: (stage: "witness" | "prove") => void): Promise<MadeProof> {
  const a = ZK_ARTIFACTS[id];
  if (!a) throw new Error("This circuit is not known.");
  onStage?.("witness");
  const { witness } = await new Noir({ bytecode: a.bytecode, abi: a.abi }).execute(inputs);
  onStage?.("prove");
  const r = await bb.circuitProve({
    circuit: { name: id, bytecode: await gunzip(fromBase64(a.bytecode)), verificationKey: fromBase64(a.vk) },
    witness: await gunzip(witness),
    settings: EVM_ZK_SETTINGS,
  });
  const proof = new Uint8Array(r.proof.length * 32);
  r.proof.forEach((f, i) => proof.set(f, i * 32));
  return { proof, publicInputs: r.publicInputs.map(hex) };
}

/** Checks a proof against the circuit's own verification key, never one that came with the proof. */
export async function verifyCircuit(bb: BbApi, id: ZkCircuitId, proof: Uint8Array, publicInputs: string[]): Promise<boolean> {
  const a = ZK_ARTIFACTS[id];
  if (!a || proof.length === 0 || proof.length % 32 !== 0 || publicInputs.length !== a.publicInputs) return false;
  const frs: Uint8Array[] = [];
  for (let i = 0; i < proof.length; i += 32) frs.push(proof.subarray(i, i + 32));
  try {
    const r = await bb.circuitVerify({ verificationKey: fromBase64(a.vk), publicInputs: publicInputs.map((p) => fieldBytes(BigInt(p))), proof: frs, settings: EVM_ZK_SETTINGS });
    return r.verified === true;
  } catch {
    return false;
  }
}
