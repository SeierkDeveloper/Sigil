// Sigil Kept v3: verified from block one. A team claims its token before it exists.
//
// Before launch the team gives its website, its X account and the wallet it will launch from. It puts a
// proof line on its site (as for any claim) and signs a message with that wallet, which proves the wallet is
// theirs. Kept checks both and writes a public record, sealed with the hour, before the token exists.
// Then Kept watches the wallet: the moment it sends a transaction that creates a token, Kept finds the
// token in that transaction's receipt and verifies it right away, with the earlier sealed record showing the
// team claimed it before block one. The team gets its claim key when it pre-claims, like any claim.

import { createHash, randomBytes } from "node:crypto";
import { verifyMessage } from "viem";
import { randomId, toBase64Url } from "@sigil/core";
import { tx, type Db } from "./db";
import { HttpError } from "./store";
import { addRecord, approvedClaim, getClaim, getToken, isAddress, keptConfig, upsertToken } from "./kept";
import { checkClaimSite, siteOf } from "./keptproof";
import { githubRepoOf, xHandleOf, approveClaim } from "./keptflow";
import { headBlock, readSymbol, rpcClient, TRANSFER, ZERO, type Rpc } from "./keptchain";

type Row = Record<string, unknown>;
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

/** A pre-claim waits this long for its launch. */
export const PRECLAIM_DAYS = 30;
/** At most this many blocks are read for one wallet in one round. */
const MAX_SCAN = 3_000;
const sha = (v: string) => createHash("sha256").update(v).digest("hex");

export function trackKeptPrelaunch(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS kept_preclaims (
      id TEXT PRIMARY KEY,
      wallet TEXT NOT NULL,
      website TEXT NOT NULL,
      x_handle TEXT NOT NULL,
      github TEXT,
      proof_token TEXT NOT NULL,
      key_hash TEXT NOT NULL,
      message TEXT NOT NULL,
      signature TEXT,
      state TEXT NOT NULL CHECK (state IN ('proving', 'waiting', 'matched', 'expired')),
      checks TEXT,
      record_id TEXT,
      token TEXT,
      claim_id TEXT,
      nonce INTEGER,
      watch_block INTEGER,
      created_at TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      matched_at TEXT
    );
    CREATE INDEX IF NOT EXISTS kept_preclaims_waiting ON kept_preclaims (state, wallet);
  `);
}

export interface Preclaim {
  id: string;
  wallet: string;
  website: string;
  xHandle: string;
  github: string | null;
  proofToken: string;
  message: string;
  state: "proving" | "waiting" | "matched" | "expired";
  checks: { file: { ok: boolean; detail: string }; signature: { ok: boolean; detail: string } } | null;
  recordId: string | null;
  token: string | null;
  createdAt: string;
  expiresAt: number;
  matchedAt: string | null;
}

const toPreclaim = (r: Row): Preclaim => ({
  id: String(r.id),
  wallet: String(r.wallet),
  website: String(r.website),
  xHandle: String(r.x_handle),
  github: r.github == null ? null : String(r.github),
  proofToken: String(r.proof_token),
  message: String(r.message),
  state: String(r.state) as Preclaim["state"],
  checks: r.checks ? JSON.parse(String(r.checks)) : null,
  recordId: r.record_id == null ? null : String(r.record_id),
  token: r.token == null ? null : String(r.token),
  createdAt: String(r.created_at),
  expiresAt: Number(r.expires_at),
  matchedAt: r.matched_at == null ? null : String(r.matched_at),
});

export function getPreclaim(db: Db, id: string): Preclaim | null {
  const r = db.prepare("SELECT * FROM kept_preclaims WHERE id = ?").get(id) as Row | undefined;
  return r ? toPreclaim(r) : null;
}

/** The pre-claim that verified a token, if it was claimed before launch. */
export function preclaimOf(db: Db, token: string): Preclaim | null {
  const r = db.prepare("SELECT * FROM kept_preclaims WHERE token = ? AND state = 'matched'").get(token.toLowerCase()) as Row | undefined;
  return r ? toPreclaim(r) : null;
}

/** The message the launch wallet signs. */
export function preclaimMessage(p: { website: string; xHandle: string; wallet: string; id: string }): string {
  return [`Sigil Kept pre-claim`, `Website: ${p.website}`, `X: @${p.xHandle}`, `Launch wallet: ${p.wallet}`, `Pre-claim: ${p.id}`].join("\n");
}

export function startPreclaim(db: Db, input: { website: unknown; x: unknown; wallet: unknown; github?: unknown }, nowMs = Date.now()): { preclaim: Preclaim; key: string } {
  const website = siteOf(String(input.website ?? ""));
  if (!website) throw new HttpError(400, "The website has to be an https address, such as https://example.com.", "invalid");
  const x = xHandleOf(String(input.x ?? ""));
  if (!x) throw new HttpError(400, "The X handle is the name after x.com/, such as SigilVault.", "invalid");
  const wallet = String(input.wallet ?? "").trim().toLowerCase();
  if (!isAddress(wallet)) throw new HttpError(400, "The launch wallet is an address (0x and 40 characters).", "invalid");
  const github = String(input.github ?? "").trim() ? githubRepoOf(String(input.github)) : null;
  const open = Number((db.prepare("SELECT COUNT(*) AS n FROM kept_preclaims WHERE wallet = ? AND state IN ('proving', 'waiting')").get(wallet) as Row).n);
  if (open >= 3) throw new HttpError(429, "This wallet has open pre-claims already.", "rate_limited");
  const id = randomId();
  const key = toBase64Url(randomBytes(32));
  const message = preclaimMessage({ website, xHandle: x, wallet, id });
  db.prepare(
    "INSERT INTO kept_preclaims (id, wallet, website, x_handle, github, proof_token, key_hash, message, state, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'proving', ?, ?)",
  ).run(id, wallet, website, x, github, `sigil-kept-${randomBytes(20).toString("hex")}`, sha(key), message, new Date(nowMs).toISOString(), nowMs + PRECLAIM_DAYS * 86_400_000);
  return { preclaim: getPreclaim(db, id)!, key };
}

/** Checks the site file and the wallet's signature; both passing seals the pre-claim and starts the watch. */
export async function confirmPreclaim(db: Db, id: string, signature: unknown, fetcher?: Fetcher, rpc?: Rpc, nowMs = Date.now()): Promise<Preclaim> {
  const p = getPreclaim(db, id);
  if (!p) throw new HttpError(404, "That pre-claim was not found.", "kept_no_claim");
  if (p.state !== "proving") return p;
  const sig = String(signature ?? "").trim();
  let sigOk = false;
  if (/^0x[0-9a-fA-F]{130}$/.test(sig)) {
    try {
      sigOk = await verifyMessage({ address: p.wallet as `0x${string}`, message: p.message, signature: sig as `0x${string}` });
    } catch {
      sigOk = false;
    }
  }
  const site = await checkClaimSite(p.website, p.wallet, p.proofToken, fetcher);
  const checks = {
    file: site.file,
    signature: { ok: sigOk, detail: sigOk ? "Signed by the launch wallet." : "The signature is not the launch wallet's signature of the message." },
  };
  db.prepare("UPDATE kept_preclaims SET checks = ?, signature = ? WHERE id = ?").run(JSON.stringify(checks), sigOk ? sig : null, id);
  if (!sigOk || !site.file.ok) return getPreclaim(db, id)!;
  const r = rpc ?? rpcClient(keptConfig.rpc, { fetch: fetcher as typeof fetch | undefined });
  const nonce = Number(BigInt(await r.call<string>("eth_getTransactionCount", [p.wallet, "latest"])));
  const head = await headBlock(r);
  tx(db, () => {
    const record = addRecord(db, p.wallet, "preclaim", id, { preclaim: id, launchWallet: p.wallet, website: p.website, x: `https://x.com/${p.xHandle}`, signature: sig }, nowMs);
    db.prepare("UPDATE kept_preclaims SET state = 'waiting', record_id = ?, nonce = ?, watch_block = ? WHERE id = ?").run(record.id, nonce, head, id);
  });
  return getPreclaim(db, id)!;
}

/**
 * Tokens created in a transaction: a contract it deployed, or a contract that minted at least half of its
 * whole supply from nothing in it. A pool's own share token (one that answers token0()) is never one.
 */
export async function tokensCreatedBy(rpc: Rpc, txHash: string): Promise<string[]> {
  const receipt = await rpc.call<{ contractAddress?: string | null; logs?: { address: string; topics: string[]; data: string }[]; status?: string } | null>("eth_getTransactionReceipt", [txHash]);
  if (!receipt || receipt.status === "0x0") return [];
  const minted = new Map<string, bigint>();
  for (const l of receipt.logs ?? []) {
    // A fungible mint: Transfer from zero with the amount in data (an NFT mint carries a third indexed topic).
    if (l.topics[0] !== TRANSFER || l.topics.length !== 3 || `0x${l.topics[1].slice(-40)}` !== ZERO) continue;
    const a = l.address.toLowerCase();
    minted.set(a, (minted.get(a) ?? 0n) + BigInt(l.data === "0x" ? 0 : l.data));
  }
  if (receipt.contractAddress) minted.set(receipt.contractAddress.toLowerCase(), minted.get(receipt.contractAddress.toLowerCase()) ?? -1n);
  const out: string[] = [];
  for (const [a, amount] of minted) {
    const isPool = await rpc.call<string>("eth_call", [{ to: a, data: "0x0dfe1681" }, "latest"]).then((v) => typeof v === "string" && v.length >= 66, () => false);
    if (isPool) continue;
    if (amount === -1n) {
      out.push(a);
      continue;
    }
    const supply = await rpc.call<string>("eth_call", [{ to: a, data: "0x18160ddd" }, "latest"]).then((v) => BigInt(v), () => 0n);
    if (supply > 0n && amount * 2n >= supply) out.push(a);
  }
  return out;
}

/** Verifies a token created by a waiting pre-claim's wallet. */
export async function matchLaunch(db: Db, p: Preclaim, token: string, rpc: Rpc, nowMs = Date.now()): Promise<boolean> {
  if (approvedClaim(db, token)) return false;
  if (!getToken(db, token)) {
    const symbol = (await readSymbol(rpc, token)) ?? "TOKEN";
    upsertToken(db, { address: token, name: symbol, symbol, liquidityUsd: 0, volumeUsd: 0, pools: 0, links: [{ kind: "website", url: p.website, label: new URL(p.website).hostname }, { kind: "x", url: `https://x.com/${p.xHandle}`, label: `@${p.xHandle}` }] }, new Date(nowMs).toISOString());
  }
  const claimId = randomId();
  const keyHash = String((db.prepare("SELECT key_hash FROM kept_preclaims WHERE id = ?").get(p.id) as Row).key_hash);
  // approveClaim runs its own transaction; the steps around it are each one write.
  db.prepare(
    "INSERT INTO kept_claims (id, address, website, x_handle, github, proof_token, key_hash, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting', ?)",
  ).run(claimId, token, p.website, p.xHandle, p.github, p.proofToken, keyHash, new Date(nowMs).toISOString());
  approveClaim(db, claimId, nowMs);
  db.prepare("UPDATE kept_preclaims SET state = 'matched', token = ?, claim_id = ?, matched_at = ? WHERE id = ?").run(token, claimId, new Date(nowMs).toISOString(), p.id);
  addRecord(db, token, "launch", p.id, { preclaim: p.id, preclaimRecord: p.recordId, launchWallet: p.wallet, result: "verified from block one" }, nowMs);
  return !!getClaim(db, claimId);
}

export interface PrelaunchDeps {
  rpc?: Rpc;
  fetch?: typeof fetch;
  now?: number;
  /** The transactions a wallet sent in a range of blocks (tests stand in for full-block reads). */
  sentBy?: (wallet: string, from: number, to: number) => Promise<string[]>;
}

function fullBlockSender(url: string, f: typeof fetch = fetch) {
  return async (wallet: string, from: number, to: number): Promise<string[]> => {
    const out: string[] = [];
    for (let at = from; at <= to; at += 25) {
      const end = Math.min(to, at + 24);
      const body = [];
      for (let n = at; n <= end; n++) body.push({ jsonrpc: "2.0", id: n, method: "eth_getBlockByNumber", params: [`0x${n.toString(16)}`, true] });
      const res = await f(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`The chain node answered ${res.status}.`);
      for (const row of (await res.json()) as { result?: { transactions?: { hash: string; from: string }[] } }[]) {
        for (const t of row.result?.transactions ?? []) if (String(t.from).toLowerCase() === wallet) out.push(t.hash);
      }
    }
    return out;
  };
}

/** Every few seconds: a waiting wallet whose nonce moved has its new transactions read for a token it created. */
export async function prelaunchTick(db: Db, deps: PrelaunchDeps = {}): Promise<string | null> {
  if (!keptConfig.on) return null;
  const now = deps.now ?? Date.now();
  db.prepare("UPDATE kept_preclaims SET state = 'expired' WHERE state IN ('proving', 'waiting') AND expires_at < ?").run(now);
  const waiting = (db.prepare("SELECT * FROM kept_preclaims WHERE state = 'waiting'").all() as Row[]).map(toPreclaim);
  if (!waiting.length) return null;
  const rpc = deps.rpc ?? rpcClient(keptConfig.rpc, { fetch: deps.fetch, retries: 1 });
  const sentBy = deps.sentBy ?? fullBlockSender(keptConfig.rpc, deps.fetch);
  const head = await headBlock(rpc);
  let matched = 0;
  for (const p of waiting) {
    const row = db.prepare("SELECT nonce, watch_block FROM kept_preclaims WHERE id = ?").get(p.id) as Row;
    const nonce = Number(BigInt(await rpc.call<string>("eth_getTransactionCount", [p.wallet, "latest"])));
    const from = Number(row.watch_block) + 1;
    if (nonce === Number(row.nonce)) {
      db.prepare("UPDATE kept_preclaims SET watch_block = ? WHERE id = ?").run(head, p.id);
      continue;
    }
    const to = Math.min(head, from + MAX_SCAN - 1);
    for (const hash of await sentBy(p.wallet, from, to)) {
      for (const token of await tokensCreatedBy(rpc, hash)) {
        if (await matchLaunch(db, p, token, rpc, now)) {
          matched++;
          break;
        }
      }
      if (getPreclaim(db, p.id)?.state === "matched") break;
    }
    db.prepare("UPDATE kept_preclaims SET nonce = ?, watch_block = ? WHERE id = ? AND state = 'waiting'").run(nonce, to, p.id);
  }
  return `preclaims: ${waiting.length} watched, ${matched} verified at launch`;
}
