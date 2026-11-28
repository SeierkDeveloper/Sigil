// The page's side of the proof worker (zk-worker.ts). The worker, and the
// libraries and files it fetches, load only when a proof is made or checked.

import type { ZkChecker, ZkCircuitId, ZkEngine } from "@sigil/core";
import type { ZkWorkerIn, ZkWorkerOut } from "./zk-worker";

export type ZkStage = "load" | "witness" | "prove" | "verify";

export interface ZkProgress {
  stage: ZkStage;
  /** While loading: bytes so far and in all. */
  loaded?: number;
  total?: number;
}

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; progress?: (p: ZkProgress) => void };

let worker: Worker | null = null;
let next = 1;
const pending = new Map<number, Pending>();

function start(): Worker {
  if (worker) return worker;
  const w = new Worker("/vendor/zk-worker.js", { type: "module", name: "sigil-zk" });
  w.onmessage = (e: MessageEvent<ZkWorkerOut>) => {
    const m = e.data;
    const p = pending.get(m.id);
    if (!p) return;
    if (m.type === "progress") p.progress?.({ stage: m.stage, loaded: m.loaded, total: m.total });
    else {
      pending.delete(m.id);
      if (m.type === "done") p.resolve(m.result);
      else p.reject(new Error(m.error));
    }
  };
  w.onerror = (e) => {
    for (const p of pending.values()) p.reject(new Error(e.message || "The prover stopped."));
    pending.clear();
    worker = null;
  };
  worker = w;
  return w;
}

type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never;

function call<T>(msg: WithoutId<ZkWorkerIn>, progress?: (p: ZkProgress) => void, transfer: Transferable[] = []): Promise<T> {
  const id = next++;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject, progress });
    start().postMessage({ ...msg, id } as ZkWorkerIn, transfer);
  });
}

/** Proving in this browser, reporting each stage. */
export function zkEngine(progress?: (p: ZkProgress) => void): ZkEngine {
  return {
    hash: async (inputs) => BigInt(await call<string>({ type: "hash", inputs: inputs.map((x) => "0x" + x.toString(16)), prepare: true }, progress)),
    prove: (circuit, inputs) => call<{ proof: Uint8Array; publicInputs: string[] }>({ type: "prove", circuit, inputs }, progress),
  };
}

/** Checking in this browser, against the circuits' own verification keys. */
export function zkChecker(progress?: (p: ZkProgress) => void): ZkChecker {
  return {
    verify: (circuit: ZkCircuitId, proof: Uint8Array, publicInputs: string[]) => {
      const copy = proof.slice();
      return call<boolean>({ type: "verify", circuit, proof: copy, publicInputs }, progress, [copy.buffer]);
    },
  };
}

/** The stage in words, with how far loading has come. */
export function stageText(p: ZkProgress | null, verb: "make" | "check" = "make"): string {
  if (!p) return verb === "make" ? "Making the proof" : "Checking the proof";
  if (p.stage === "load") {
    const pct = p.total ? Math.min(100, Math.round(((p.loaded ?? 0) / p.total) * 100)) : 0;
    const what = verb === "make" ? "the prover" : "the checker";
    return p.total ? `Loading ${what}, ${pct} percent` : `Loading ${what}`;
  }
  if (p.stage === "witness") return "Working out the hidden inputs";
  if (p.stage === "prove") return "Making the proof on this device";
  return "Checking the proof";
}

/** How far along, from 0 to 1, for a progress bar: loading is most of the first run. */
export function stageShare(p: ZkProgress | null): number {
  if (!p) return 0.02;
  if (p.stage === "load") return 0.05 + 0.6 * (p.total ? Math.min(1, (p.loaded ?? 0) / p.total) : 0);
  if (p.stage === "witness") return 0.7;
  if (p.stage === "prove") return 0.8;
  return 0.9;
}
