// Post-quantum signatures on the hourly seals. Every seal is signed with one
// SLH-DSA-SHA2-128s key (FIPS 205): a hash-based signature that a quantum
// computer cannot forge. The message binds the chain, the SigilSeal contract,
// the hour, the root and the leaf count (sealMessage in packages/core/src/sealsig.ts),
// so anyone can check a signature against sealOf(hour) on chain with Mortise's
// SLH-DSA verifier, for free, with an eth_call.
//
// OFF unless SIGIL_SEAL_PQ_KEY is set and anchoring is on. Signing takes a few
// seconds of CPU per seal, so it runs on a worker thread, behind the seal job:
// the seal is written first, and a signature that fails or is slow never holds
// up or breaks a seal. Hours sealed before the key was set are signed the same
// way, newest first, a batch per round.

import { Worker } from "node:worker_threads";
import path from "node:path";
import { createPublicClient, http } from "viem";
import {
  SEAL_SIGNATURE_CONTEXT,
  SEAL_SIGNATURE_SCHEME,
  SEAL_SIGNATURE_VERIFIER,
  fromHex,
  sealMessage,
  toHex,
  utf8,
} from "@sigil/core";
import type { Db } from "./db";
import { serverConfig } from "./config";
import { anchorStatus } from "./anchor";

/** What /api/seals shows next to the seals: how to check a signature. */
export interface SealSigningInfo {
  scheme: string;
  /** The 32-byte public key, 0x and 64 hex characters. */
  publicKey: string;
  context: string;
  contextHex: string;
  /** Mortise's on-chain verifier: verify(bytes pk, bytes ctx, bytes message, bytes signature) returns (bool). */
  verifier: string;
  chainId: number | null;
  contract: string;
  message: string;
}

/** Signs 96-byte messages with the secret key; one signature per message, in order. */
export type SealSigner = (secretKey: Uint8Array, messages: Uint8Array[]) => Promise<Uint8Array[]>;

const MESSAGE_FORMAT = "chainId uint256 | contract address | hour uint64 | root bytes32 | leaves uint32, packed big-endian, 96 bytes";

function secretKey(): Uint8Array | null {
  const k = serverConfig.sealSigningKey;
  return k ? fromHex(k) : null;
}

/** The public key is the last 32 bytes of an SLH-DSA-SHA2-128s secret key (FIPS 205: SK.seed, SK.prf, PK.seed, PK.root). */
export function sealPublicKey(): string | null {
  const sk = secretKey();
  return sk ? "0x" + toHex(sk.slice(32, 64)) : null;
}

let knownChainId: number | null = null;

async function chainId(): Promise<number> {
  if (knownChainId == null) {
    knownChainId = await createPublicClient({ transport: http(serverConfig.anchor.rpcUrl) }).getChainId();
  }
  return knownChainId;
}

/** How seals are signed on this node, or null when they are not. */
export function sealSigningInfo(): SealSigningInfo | null {
  const publicKey = sealPublicKey();
  const anchor = anchorStatus();
  if (!publicKey || anchor.mode !== "anchored") return null;
  // Read once in the background when not known yet (the first signing round reads it too).
  if (knownChainId == null) void chainId().catch(() => {});
  return {
    scheme: SEAL_SIGNATURE_SCHEME,
    publicKey,
    context: SEAL_SIGNATURE_CONTEXT,
    contextHex: "0x" + toHex(utf8(SEAL_SIGNATURE_CONTEXT)),
    verifier: SEAL_SIGNATURE_VERIFIER,
    chainId: knownChainId,
    contract: anchor.contract,
    message: MESSAGE_FORMAT,
  };
}

/** The signature of each of these hours that has one, and the message it signs. */
export function sealSignatures(db: Db, hours: number[]): Map<number, { signature: string; message: string | null }> {
  const out = new Map<number, { signature: string; message: string | null }>();
  if (hours.length === 0) return out;
  const info = sealSigningInfo();
  const rows = db
    .prepare(`SELECT hour, root, leaves, pq_signature FROM seals WHERE pq_signature IS NOT NULL AND hour IN (${hours.map(() => "?").join(",")})`)
    .all(...hours) as { hour: number; root: string; leaves: number; pq_signature: string }[];
  for (const r of rows) {
    const message =
      info && info.chainId != null ? "0x" + toHex(sealMessage({ chainId: info.chainId, contract: info.contract, hour: r.hour, root: r.root, leaves: r.leaves })) : null;
    out.set(Number(r.hour), { signature: r.pq_signature, message });
  }
  return out;
}

// The signing itself, on a worker thread so the server keeps answering. The worker
// loads @noble/post-quantum from the site's own folder, signs each message, checks
// its own signature, and sends it back. The secret key lives only in its memory.
const WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
const { createRequire } = require("node:module");
const { pathToFileURL } = require("node:url");
const path = require("node:path");
function resolve() {
  for (const dir of workerData.from) {
    try {
      return createRequire(path.join(dir, "package.json")).resolve("@noble/post-quantum/slh-dsa.js");
    } catch {}
  }
  throw new Error("@noble/post-quantum is not installed");
}
import(pathToFileURL(resolve()).href)
  .then(({ slh_dsa_sha2_128s: slh }) => {
    const sk = Uint8Array.from(workerData.secretKey);
    const pk = sk.slice(32, 64);
    const context = new TextEncoder().encode(workerData.context);
    for (const m of workerData.messages) {
      const msg = Uint8Array.from(m);
      const sig = slh.sign(msg, sk, { context });
      if (!slh.verify(sig, msg, pk, { context })) throw new Error("A seal signature did not verify");
      parentPort.postMessage({ sig });
    }
    parentPort.postMessage({ done: true });
  })
  .catch((err) => parentPort.postMessage({ error: String((err && err.message) || err) }));
`;

/** Signs on a worker thread. Rejects on any fault, and after 30 seconds per message. */
export const workerSigner: SealSigner = (sk, messages) =>
  new Promise((resolve, reject) => {
    const worker = new Worker(WORKER, {
      eval: true,
      workerData: { secretKey: sk, messages, context: SEAL_SIGNATURE_CONTEXT, from: [process.cwd(), path.join(process.cwd(), "web")] },
    });
    worker.unref();
    const sigs: Uint8Array[] = [];
    let settled = false;
    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      if (err) reject(err);
      else resolve(sigs);
    };
    const timer = setTimeout(() => finish(new Error("Seal signing timed out")), 30_000 * Math.max(1, messages.length));
    timer.unref?.();
    worker.on("message", (m: { sig?: Uint8Array; done?: boolean; error?: string }) => {
      if (m.error) finish(new Error(m.error));
      else if (m.sig) sigs.push(new Uint8Array(m.sig));
      else if (m.done) finish(sigs.length === messages.length ? null : new Error("Seal signing stopped early"));
    });
    worker.on("error", (err: Error) => finish(err));
    worker.on("exit", (code) => finish(code === 0 && sigs.length === messages.length ? null : new Error(`Seal signer stopped (${code})`)));
  });

let running = false;
const CHUNK = 6;

/**
 * Signs seals that have no signature yet, newest first, up to `limit` per call. Never
 * throws: a fault is logged and the seals stay as they are, to be signed next round.
 * Returns how many were signed.
 */
export async function signPendingSeals(db: Db, opts: { limit?: number; chainId?: number; signer?: SealSigner } = {}): Promise<number> {
  const sk = secretKey();
  const anchor = anchorStatus();
  if (!sk || anchor.mode !== "anchored" || running) return 0;
  running = true;
  let n = 0;
  try {
    if (opts.chainId != null) knownChainId = opts.chainId;
    // Read first, so /api/seals can show the chain even when nothing is left to sign.
    const id = await chainId();
    const rows = db
      .prepare("SELECT hour, root, leaves FROM seals WHERE pq_signature IS NULL ORDER BY hour DESC LIMIT ?")
      .all(opts.limit ?? 24) as { hour: number; root: string; leaves: number }[];
    // A seal never changes, but the row is matched on its root and count too, so a signature is only kept for what it signed.
    const save = db.prepare("UPDATE seals SET pq_signature = ? WHERE hour = ? AND root = ? AND leaves = ? AND pq_signature IS NULL");
    // A few at a time, each saved as it is done, so a restart in the middle loses little.
    for (let at = 0; at < rows.length; at += CHUNK) {
      const chunk = rows.slice(at, at + CHUNK);
      const messages = chunk.map((r) => sealMessage({ chainId: id, contract: anchor.contract, hour: r.hour, root: r.root, leaves: r.leaves }));
      const sigs = await (opts.signer ?? workerSigner)(sk, messages);
      chunk.forEach((r, i) => {
        const sig = sigs[i];
        if (sig && sig.length > 0) n += Number(save.run("0x" + toHex(sig), r.hour, r.root, r.leaves).changes);
      });
    }
    return n;
  } catch (err) {
    console.error("[sigil] seal signing failed; the seals are unchanged and are signed next round", err);
    return n;
  } finally {
    running = false;
  }
}
