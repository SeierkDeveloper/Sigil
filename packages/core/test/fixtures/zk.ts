// Barretenberg and Noir in the tests: the WebAssembly build, one thread, the
// setup read from packages/core/zk (never fetched), exactly as the browser runs
// it. Nothing here touches the network.

import { Barretenberg, BackendType } from "@aztec/bb.js";
import { Noir } from "@noir-lang/noir_js";
import { readFileSync } from "node:fs";
import path from "node:path";
import { initProverSrs, poseidon2, proveCircuit, verifyCircuit, type BbApi, type NoirClass } from "../../src/zkrun";
import type { ZkCircuitId } from "../../src/zkCircuits";

export const ZK_DIR = path.resolve(import.meta.dirname, "../../zk");
export const CRS_G1 = path.join(ZK_DIR, "crs-g1.dat");
export const CRS_G2 = path.join(ZK_DIR, "crs-g2.dat");

let instance: Promise<Barretenberg> | null = null;

/** One Barretenberg for the test file, with the setup for proving loaded. */
export function bb(): Promise<Barretenberg> {
  instance ??= (async () => {
    const api = await Barretenberg.new({ backend: BackendType.Wasm, threads: 1, skipSrsInit: true });
    await initProverSrs(api as unknown as BbApi, new Uint8Array(readFileSync(CRS_G1)));
    return api;
  })();
  return instance;
}

export async function closeBb(): Promise<void> {
  if (!instance) return;
  const api = await instance;
  instance = null;
  await api.destroy();
}

export async function hash(inputs: bigint[]): Promise<bigint> {
  return poseidon2((await bb()) as unknown as BbApi, inputs);
}

export async function prove(id: ZkCircuitId, inputs: Record<string, unknown>) {
  return proveCircuit((await bb()) as unknown as BbApi, Noir as unknown as NoirClass, id, inputs);
}

export async function verify(id: ZkCircuitId, proof: Uint8Array, publicInputs: string[]) {
  return verifyCircuit((await bb()) as unknown as BbApi, id, proof, publicInputs);
}

/** The checker a verifier passes to verifyDisclosure. */
export const nodeZk = { verify };
