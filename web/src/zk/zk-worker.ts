// Makes and checks zero-knowledge proofs off the page's thread, inside the
// site's own origin. Built into public/vendor by scripts/vendor.mjs and started
// only when a proof is made or checked: no other page loads it.
//
// It fetches Barretenberg's WebAssembly, Noir's executor and the setup's points
// from this site (/vendor/zk/...), never from anywhere else. To make a proof it
// receives the claim's inputs, hidden ones included, and returns the proof and
// its public inputs; the hidden inputs stay in this worker and the page.

import { Barretenberg, BackendType } from "@aztec/bb.js";
import initACVM from "@noir-lang/acvm_js";
import initNoirC from "@noir-lang/noirc_abi";
import { Noir } from "@noir-lang/noir_js";
import { initProverSrs, initVerifierSrs, poseidon2, proveCircuit, verifyCircuit, type BbApi, type NoirClass } from "@sigil/core";
import type { ZkCircuitId } from "@sigil/core";

export type ZkWorkerIn =
  | { id: number; type: "hash"; inputs: string[]; /** Load the prover too, so one bar covers everything a proof needs. */ prepare?: boolean }
  | { id: number; type: "prove"; circuit: ZkCircuitId; inputs: Record<string, unknown> }
  | { id: number; type: "verify"; circuit: ZkCircuitId; proof: Uint8Array; publicInputs: string[] };

export type ZkWorkerOut =
  | { id: number; type: "progress"; stage: "load" | "witness" | "prove" | "verify"; loaded?: number; total?: number }
  | { id: number; type: "done"; result: unknown }
  | { id: number; type: "error"; error: string };

const BASE = "/vendor/zk/";
const scope = self as unknown as { postMessage(m: ZkWorkerOut, transfer?: Transferable[]): void; onmessage: ((e: MessageEvent<ZkWorkerIn>) => void) | null };

let api: Promise<Barretenberg> | null = null;
let srs: "none" | "verify" | "prove" = "none";
let noir: Promise<void> | null = null;

/** Fetches a file of this site, reporting how much has arrived. Same origin, no credentials sent anywhere else. */
async function fetchWithProgress(url: string, onBytes: (n: number) => void): Promise<Uint8Array> {
  const res = await fetch(url, { credentials: "same-origin" });
  if (!res.ok || !res.body) throw new Error(`A file of the prover is not available (${res.status}).`);
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    size += value.length;
    onBytes(value.length);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

interface Load {
  file: string;
  size: number;
}

/** The files each step needs, with their sizes for the progress bar (written by scripts/vendor.mjs). */
let manifest: Promise<Record<string, Load>> | null = null;
function files(): Promise<Record<string, Load>> {
  manifest ??= fetch("/vendor/zk-manifest.json", { credentials: "same-origin", cache: "no-cache" }).then((r) => {
    if (!r.ok) throw new Error("The prover is not available on this site.");
    return r.json() as Promise<Record<string, Load>>;
  });
  return manifest;
}

async function backend(id: number, need: "verify" | "prove"): Promise<Barretenberg> {
  const m = await files();
  const wanted = [...(api ? [] : ["bb"]), ...(need === "prove" && srs !== "prove" ? ["crs"] : []), ...(need === "prove" && !noir ? ["acvm", "noirc"] : [])];
  const total = wanted.reduce((n, k) => n + (m[k]?.size ?? 0), 0);
  let loaded = 0;
  const tick = (n: number) => {
    loaded += n;
    scope.postMessage({ id, type: "progress", stage: "load", loaded, total });
  };
  if (total) scope.postMessage({ id, type: "progress", stage: "load", loaded: 0, total });
  if (need === "prove" && !noir) {
    noir = Promise.all([fetchWithProgress(BASE + m.acvm.file, tick), fetchWithProgress(BASE + m.noirc.file, tick)]).then(async ([acvm, noirc]) => {
      await Promise.all([initACVM({ module_or_path: acvm }), initNoirC({ module_or_path: noirc })]);
    });
    noir.catch(() => (noir = null));
  }
  if (!api) {
    // Fetched here first so the bar can move; Barretenberg then reads it from the browser's cache.
    const pre = fetchWithProgress(BASE + m.bb.file, tick);
    api = pre.then(() => Barretenberg.new({ backend: BackendType.Wasm, threads: 1, skipSrsInit: true, wasmPath: BASE + m.bb.file }));
    api.catch(() => (api = null));
  }
  const b = await api;
  if (need === "prove" && srs !== "prove") {
    const g1 = await fetchWithProgress(BASE + m.crs.file, tick);
    await initProverSrs(b as unknown as BbApi, g1);
    srs = "prove";
  } else if (srs === "none") {
    await initVerifierSrs(b as unknown as BbApi);
    srs = "verify";
  }
  if (need === "prove") await noir;
  return b;
}

scope.onmessage = async (e) => {
  const msg = e.data;
  try {
    if (msg.type === "hash") {
      const b = await backend(msg.id, msg.prepare ? "prove" : "verify");
      const h = await poseidon2(b as unknown as BbApi, msg.inputs.map((x) => BigInt(x)));
      scope.postMessage({ id: msg.id, type: "done", result: "0x" + h.toString(16).padStart(64, "0") });
    } else if (msg.type === "prove") {
      const b = await backend(msg.id, "prove");
      const made = await proveCircuit(b as unknown as BbApi, Noir as unknown as NoirClass, msg.circuit, msg.inputs, (stage) => scope.postMessage({ id: msg.id, type: "progress", stage }));
      scope.postMessage({ id: msg.id, type: "done", result: made }, [made.proof.buffer as ArrayBuffer]);
    } else if (msg.type === "verify") {
      const b = await backend(msg.id, "verify");
      scope.postMessage({ id: msg.id, type: "progress", stage: "verify" });
      scope.postMessage({ id: msg.id, type: "done", result: await verifyCircuit(b as unknown as BbApi, msg.circuit, msg.proof, msg.publicInputs) });
    }
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    scope.postMessage({ id: msg.id, type: "error", error: text });
  }
};
