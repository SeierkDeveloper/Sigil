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
// up or breaks a seal. Only seals already anchored on chain are signed, so no
// root is signed before it is in SigilSeal. Hours sealed before the key was set
// are signed the same way, newest first, a batch per round.
//
// The key is checked before it signs anything: its public key must follow from
// its seeds, and must be the expected one (SIGIL_SEAL_PQ_PUBLIC_KEY, or else the
// key of the newest signed seal). A key that fails signs nothing, says so loudly
// in the log, and sealing and anchoring go on as before.
//
// Each signed row keeps the public key and the exact 96-byte message, so an old
// signature stays checkable after the key changes or SigilSeal moves.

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

/** Checks signatures against one public key; one answer per item, in order. */
export type SealVerifier = (publicKey: Uint8Array, items: { signature: Uint8Array; message: Uint8Array }[]) => Promise<boolean[]>;

/** What a seal's signature row holds: the signature, the 96-byte message it signs and the public key it was made with. */
export interface SealSignature {
  signature: string;
  message: string | null;
  publicKey: string | null;
}

/** The result of the key check: the public key to sign with, or why nothing is signed. */
export type SealKeyCheck = { ok: true; publicKey: string } | { ok: false; reason: string };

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
  // A key that failed its check is not shown: it signs nothing.
  if (lastCheck && lastCheck.secret === serverConfig.sealSigningKey && !lastCheck.check.ok) return null;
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

/** The signature of each of these hours that has one, with the message it signs and the key it was made with. */
export function sealSignatures(db: Db, hours: number[]): Map<number, SealSignature> {
  const out = new Map<number, SealSignature>();
  if (hours.length === 0) return out;
  const info = sealSigningInfo();
  const rows = db
    .prepare(
      `SELECT hour, root, leaves, pq_signature, pq_public_key, pq_message FROM seals WHERE pq_signature IS NOT NULL AND hour IN (${hours.map(() => "?").join(",")})`,
    )
    .all(...hours) as { hour: number; root: string; leaves: number; pq_signature: string; pq_public_key: string | null; pq_message: string | null }[];
  for (const r of rows) {
    // Kept with the row since 13 December 2026; a row signed before then is given its key and message on the next signing round.
    if (r.pq_message && r.pq_public_key) {
      out.set(Number(r.hour), { signature: r.pq_signature, message: r.pq_message, publicKey: r.pq_public_key });
      continue;
    }
    const message =
      info && info.chainId != null ? "0x" + toHex(sealMessage({ chainId: info.chainId, contract: info.contract, hour: r.hour, root: r.root, leaves: r.leaves })) : null;
    out.set(Number(r.hour), { signature: r.pq_signature, message, publicKey: info?.publicKey ?? null });
  }
  return out;
}

/** Which of these hours are signed: one small read, for the list that leaves the signatures out. */
export function signedHours(db: Db, hours: number[]): Set<number> {
  if (hours.length === 0) return new Set();
  const rows = db
    .prepare(`SELECT hour FROM seals WHERE pq_signature IS NOT NULL AND hour IN (${hours.map(() => "?").join(",")})`)
    .all(...hours) as { hour: number }[];
  return new Set(rows.map((r) => Number(r.hour)));
}

// The work itself, on a worker thread so the server keeps answering. The worker
// loads @noble/post-quantum from the site's own folder. "sign" signs each message
// and checks its own signature; "derive" rebuilds the key from its seeds; "verify"
// checks signatures against a public key. The secret key lives only in its memory.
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
    const context = new TextEncoder().encode(workerData.context);
    if (workerData.task === "derive") {
      // FIPS 205: the secret key is SK.seed | SK.prf | PK.seed | PK.root, and the first 48 bytes are the seeds that make all of it.
      const sk = Uint8Array.from(workerData.secretKey);
      const again = slh.keygen(sk.slice(0, 48));
      const consistent = again.secretKey.length === sk.length && again.secretKey.every((b, i) => b === sk[i]);
      parentPort.postMessage({ out: { consistent, publicKey: again.publicKey } });
    } else if (workerData.task === "verify") {
      const pk = Uint8Array.from(workerData.publicKey);
      for (const it of workerData.items) {
        let ok = false;
        try {
          ok = slh.verify(Uint8Array.from(it.signature), Uint8Array.from(it.message), pk, { context });
        } catch {}
        parentPort.postMessage({ out: ok });
      }
    } else {
      const sk = Uint8Array.from(workerData.secretKey);
      const pk = sk.slice(32, 64);
      for (const m of workerData.messages) {
        const msg = Uint8Array.from(m);
        const sig = slh.sign(msg, sk, { context });
        if (!slh.verify(sig, msg, pk, { context })) throw new Error("A seal signature did not verify");
        parentPort.postMessage({ out: sig });
      }
    }
    parentPort.postMessage({ done: true });
  })
  .catch((err) => parentPort.postMessage({ error: String((err && err.message) || err) }));
`;

/** Runs one task on a worker thread and collects what it sends back. Rejects on any fault, or after the time given. */
function runWorker<T>(data: Record<string, unknown>, count: number, timeoutMs: number): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER, {
      eval: true,
      workerData: { ...data, context: SEAL_SIGNATURE_CONTEXT, from: [process.cwd(), path.join(process.cwd(), "web")] },
    });
    worker.unref();
    const outs: T[] = [];
    let settled = false;
    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      if (err) reject(err);
      else resolve(outs);
    };
    const timer = setTimeout(() => finish(new Error("Seal signing timed out")), timeoutMs);
    timer.unref?.();
    worker.on("message", (m: { out?: T; done?: boolean; error?: string }) => {
      if (m.error) finish(new Error(m.error));
      else if (m.done) finish(outs.length === count ? null : new Error("Seal signing stopped early"));
      else if ("out" in m) outs.push(m.out as T);
    });
    worker.on("error", (err: Error) => finish(err));
    worker.on("exit", (code) => finish(code === 0 && outs.length === count ? null : new Error(`Seal signer stopped (${code})`)));
  });
}

/** Signs on a worker thread. Rejects on any fault, and after 30 seconds per message. */
export const workerSigner: SealSigner = async (sk, messages) =>
  (await runWorker<Uint8Array>({ task: "sign", secretKey: sk, messages }, messages.length, 30_000 * Math.max(1, messages.length))).map((s) => new Uint8Array(s));

/** Checks signatures on a worker thread. */
export const workerVerifier: SealVerifier = (publicKey, items) => runWorker<boolean>({ task: "verify", publicKey, items }, items.length, 30_000 + 5_000 * items.length);

/** Rebuilds the key from its seeds on a worker thread: whether the secret key is whole, and its public key. */
function deriveKey(sk: Uint8Array): Promise<{ consistent: boolean; publicKey: string }> {
  return runWorker<{ consistent: boolean; publicKey: Uint8Array }>({ task: "derive", secretKey: sk }, 1, 60_000).then(([d]) => ({
    consistent: d.consistent,
    publicKey: "0x" + toHex(new Uint8Array(d.publicKey)),
  }));
}

// The key is rebuilt once per secret key (a fraction of a second on the worker); the
// comparison with the expected public key is made again every round.
let derived: { secret: string; result: Promise<{ consistent: boolean; publicKey: string }> } | null = null;
let lastCheck: { secret: string; check: SealKeyCheck } | null = null;
let lastLogged = "";

/** The public key the signing key must have: the one set in SIGIL_SEAL_PQ_PUBLIC_KEY, or else the key of the newest signed seal. */
function expectedPublicKey(db: Db): { key: string; from: string } | null {
  const pinned = serverConfig.sealSigningPublicKey;
  if (pinned) return { key: pinned, from: "SIGIL_SEAL_PQ_PUBLIC_KEY" };
  const row = db.prepare("SELECT hour, pq_public_key FROM seals WHERE pq_public_key IS NOT NULL ORDER BY hour DESC LIMIT 1").get() as
    | { hour: number; pq_public_key: string }
    | undefined;
  return row ? { key: row.pq_public_key.toLowerCase(), from: `the newest signed seal (${row.hour})` } : null;
}

/**
 * Checks the signing key before it signs anything: rebuilt from its seeds, its public key must
 * be the one in the secret key, and the expected one. Says loudly in the log when it fails.
 */
export async function checkSealKey(db: Db): Promise<SealKeyCheck> {
  const secret = serverConfig.sealSigningKey;
  if (!secret) return { ok: false, reason: "no seal signing key is set" };
  if (derived?.secret !== secret) derived = { secret, result: deriveKey(fromHex(secret)) };
  const mine = derived;
  let d: { consistent: boolean; publicKey: string };
  try {
    d = await mine.result;
  } catch (err) {
    if (derived === mine) derived = null; // tried again next round
    throw err;
  }
  const expected = expectedPublicKey(db);
  let check: SealKeyCheck;
  if (!d.consistent || d.publicKey !== sealPublicKey()) {
    check = { ok: false, reason: "SIGIL_SEAL_PQ_KEY is not a whole SLH-DSA-SHA2-128s key: the public key in it does not follow from its seeds" };
  } else if (expected && expected.key !== d.publicKey) {
    check = { ok: false, reason: `the public key of SIGIL_SEAL_PQ_KEY is ${d.publicKey}, not ${expected.key} as expected from ${expected.from}` };
  } else {
    check = { ok: true, publicKey: d.publicKey };
  }
  lastCheck = { secret, check };
  const line = check.ok ? `ok:${check.publicKey}` : check.reason;
  if (line !== lastLogged) {
    lastLogged = line;
    if (check.ok) console.log(`[sigil] seal signing key checked, public key ${check.publicKey}`);
    else console.error(`[sigil] SEAL SIGNING IS OFF: ${check.reason}. No seal is signed until this is fixed; sealing and anchoring go on.`);
  }
  return check;
}

let running = false;
const CHUNK = 6;

/**
 * Rows signed before the key and message were kept with each row get them now, when their
 * signature checks out against the current key and message. Nothing is signed again.
 */
async function keepKeyAndMessage(db: Db, id: number, contract: string, publicKey: string, verifier: SealVerifier): Promise<number> {
  const rows = db
    .prepare("SELECT hour, root, leaves, pq_signature FROM seals WHERE pq_signature IS NOT NULL AND (pq_public_key IS NULL OR pq_message IS NULL) ORDER BY hour DESC LIMIT 200")
    .all() as { hour: number; root: string; leaves: number; pq_signature: string }[];
  if (rows.length === 0) return 0;
  const messages = rows.map((r) => sealMessage({ chainId: id, contract, hour: r.hour, root: r.root, leaves: r.leaves }));
  const good = await verifier(
    fromHex(publicKey),
    rows.map((r, i) => ({ signature: fromHex(r.pq_signature), message: messages[i] })),
  );
  const save = db.prepare("UPDATE seals SET pq_public_key = ?, pq_message = ? WHERE hour = ? AND pq_signature = ? AND pq_public_key IS NULL");
  let n = 0;
  rows.forEach((r, i) => {
    if (good[i]) n += Number(save.run(publicKey, "0x" + toHex(messages[i]), r.hour, r.pq_signature).changes);
  });
  if (n < rows.length) console.error(`[sigil] ${rows.length - n} older seal signatures do not check out against the current key; they are left without a key`);
  return n;
}

/**
 * Signs anchored seals that have no signature yet, newest first, up to `limit` per call.
 * Never throws: a fault is logged and the seals stay as they are, to be signed next round.
 * Returns how many were signed.
 */
export async function signPendingSeals(
  db: Db,
  opts: { limit?: number; chainId?: number; signer?: SealSigner; verifier?: SealVerifier } = {},
): Promise<number> {
  const sk = secretKey();
  const anchor = anchorStatus();
  if (!sk || anchor.mode !== "anchored" || running) return 0;
  running = true;
  let n = 0;
  try {
    // A key that is not whole, or not the expected one, signs nothing.
    const key = await checkSealKey(db);
    if (!key.ok) return 0;
    if (opts.chainId != null) knownChainId = opts.chainId;
    // Read first, so /api/seals can show the chain even when nothing is left to sign.
    const id = await chainId();
    const kept = await keepKeyAndMessage(db, id, anchor.contract, key.publicKey, opts.verifier ?? workerVerifier);
    if (kept) console.log(`[sigil] seal signatures given their key and message: ${kept}`);
    // Only seals already published on chain: a root is never signed before it is in SigilSeal.
    const rows = db
      .prepare("SELECT hour, root, leaves FROM seals WHERE pq_signature IS NULL AND anchor_tx IS NOT NULL ORDER BY hour DESC LIMIT ?")
      .all(opts.limit ?? 24) as { hour: number; root: string; leaves: number }[];
    // A seal never changes, but the row is matched on its root and count too, so a signature is only kept for what it signed.
    const save = db.prepare(
      "UPDATE seals SET pq_signature = ?, pq_public_key = ?, pq_message = ? WHERE hour = ? AND root = ? AND leaves = ? AND pq_signature IS NULL AND anchor_tx IS NOT NULL",
    );
    // A few at a time, each saved as it is done, so a restart in the middle loses little.
    for (let at = 0; at < rows.length; at += CHUNK) {
      const chunk = rows.slice(at, at + CHUNK);
      const messages = chunk.map((r) => sealMessage({ chainId: id, contract: anchor.contract, hour: r.hour, root: r.root, leaves: r.leaves }));
      const sigs = await (opts.signer ?? workerSigner)(sk, messages);
      chunk.forEach((r, i) => {
        const sig = sigs[i];
        if (sig && sig.length > 0) n += Number(save.run("0x" + toHex(sig), key.publicKey, "0x" + toHex(messages[i]), r.hour, r.root, r.leaves).changes);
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
