// The promises of a verified token, and the hourly check of each against the
// chain (or GitHub, for a release). A periodic promise (a burn or a payment
// every day or week) is cut into periods: a period is kept once the chain shows
// enough matching transfers in it, broken once the chain has been read past its
// end without them, and pending until then. Logs are read through a read-only
// RPC in bounded block ranges, resuming from the last block read, so an hour
// only reads the blocks that are new since the last one.

import { z } from "zod";
import { decodeAbiParameters, encodeAbiParameters, encodePacked, formatUnits, keccak256, parseUnits } from "viem";
import type { Db } from "./db";
import { addRecord, getToken, keptConfig, KEPT_EXPLORER, v4PoolManager } from "./kept";

type Row = Record<string, unknown>;
type Fetch = typeof fetch;

// ---------------------------------------------------------------- what a team can promise

const addr = z
  .string()
  .trim()
  .regex(/^0x[0-9a-fA-F]{40}$/, "Expected an address (0x and 40 hex characters)")
  .transform((a) => a.toLowerCase());
const amount = z
  .string()
  .trim()
  .regex(/^\d{1,30}(\.\d{1,18})?$/, "Expected an amount such as 1000 or 0.5")
  .refine((v) => Number(v) > 0, "The amount must be more than zero");
const every = z.enum(["day", "week"]);
const day = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected a date (YYYY-MM-DD)")
  .refine((v) => Number.isFinite(Date.parse(`${v}T00:00:00Z`)), "Expected a real date");

export const promiseShape = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("burn"), wallet: addr, amount, every }),
  z.object({ kind: z.literal("send"), wallet: addr, amount, asset: addr, to: addr, every }),
  z.object({ kind: z.literal("hold"), wallet: addr, amount, until: day }),
  z.object({
    kind: z.literal("release"),
    repo: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/, "Expected owner/name of a GitHub repository"),
    by: day,
  }),
  z.object({ kind: z.literal("lock"), locker: addr }),
  z.object({ kind: z.literal("note"), text: z.string().trim().min(3, "Write the promise").max(280, "At most 280 characters") }),
]);

export type PromiseInput = z.infer<typeof promiseShape>;
export type PromiseKind = PromiseInput["kind"];
/** What the check adds to a promise's terms once it has read the chain. */
type Learned = { decimals?: number; symbol?: string } & Partial<LockerFacts>;
export type PromiseParams = PromiseInput & Learned;

export const CHECKED_KINDS: PromiseKind[] = ["burn", "send", "hold", "release", "lock"];
const DAY_MS = 86_400_000;
const MAX_YEARS = 5;

/** Dates must lie ahead, and not too far. */
export function checkDates(p: PromiseInput, nowMs = Date.now()): string | null {
  const date = p.kind === "hold" ? p.until : p.kind === "release" ? p.by : null;
  if (!date) return null;
  const end = Date.parse(`${date}T00:00:00Z`) + DAY_MS;
  if (end <= nowMs) return "The date has to be in the future.";
  if (end > nowMs + MAX_YEARS * 365 * DAY_MS) return `The date can be at most ${MAX_YEARS} years ahead.`;
  return null;
}

export interface KeptPromise {
  id: string;
  address: string;
  claimId: string;
  kind: PromiseKind;
  params: PromiseParams;
  state: "waiting" | "approved" | "rejected";
  reason: string | null;
  createdAt: string;
  decidedAt: string | null;
  startsAt: number | null;
  scanBlock: number | null;
  scanTime: number | null;
  status: PromiseStatus;
}

export interface PromiseStatus {
  error?: string;
  checkedAt?: number;
  balance?: string;
  release?: { tag: string; url: string; at: string };
  /** A lock: the position's liquidity at the last check, the highest seen since approval, and roughly what it holds. */
  liquidity?: string;
  floor?: string;
  /** A lock: the last check that found the liquidity at its highest. */
  goodAt?: number;
  holds?: { token: string; pair: string; pairSymbol: string };
}

export function toPromise(r: Row): KeptPromise {
  return {
    id: String(r.id),
    address: String(r.address),
    claimId: String(r.claim_id),
    kind: String(r.kind) as PromiseKind,
    params: JSON.parse(String(r.params)) as PromiseParams,
    state: String(r.state) as KeptPromise["state"],
    reason: r.reason == null ? null : String(r.reason),
    createdAt: String(r.created_at),
    decidedAt: r.decided_at == null ? null : String(r.decided_at),
    startsAt: r.starts_at == null ? null : Number(r.starts_at),
    scanBlock: r.scan_block == null ? null : Number(r.scan_block),
    scanTime: r.scan_time == null ? null : Number(r.scan_time),
    status: r.status == null ? {} : (JSON.parse(String(r.status)) as PromiseStatus),
  };
}

export function getPromise(db: Db, id: string): KeptPromise | null {
  const r = db.prepare("SELECT * FROM kept_promises WHERE id = ?").get(id) as Row | undefined;
  return r ? toPromise(r) : null;
}

export function promisesFor(db: Db, address: string, state: KeptPromise["state"] = "approved"): KeptPromise[] {
  return (db.prepare("SELECT * FROM kept_promises WHERE address = ? AND state = ? ORDER BY decided_at, created_at, id").all(address.toLowerCase(), state) as Row[]).map(toPromise);
}

export const shortAddress = (a: string) => `${a.slice(0, 6)}...${a.slice(-4)}`;

const fmtDay = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const plainAmount = (v: string) => {
  const [i, f] = v.split(".");
  return `${BigInt(i).toLocaleString("en-US")}${f ? `.${f}` : ""}`;
};

/** The promise as one plain sentence. */
export function describePromise(p: { kind: PromiseKind; params: PromiseParams }, symbol: string): string {
  const q = p.params;
  switch (q.kind) {
    case "burn":
      return `Wallet ${shortAddress(q.wallet)} burns at least ${plainAmount(q.amount)} ${symbol} every ${q.every}.`;
    case "send":
      return `Wallet ${shortAddress(q.wallet)} sends at least ${plainAmount(q.amount)} ${q.symbol ?? shortAddress(q.asset)} to ${shortAddress(q.to)} every ${q.every}.`;
    case "hold":
      return `Wallet ${shortAddress(q.wallet)} keeps at least ${plainAmount(q.amount)} ${symbol} until ${fmtDay(Date.parse(`${q.until}T00:00:00Z`))}.`;
    case "release":
      return `The GitHub repository ${q.repo} publishes a release by ${fmtDay(Date.parse(`${q.by}T00:00:00Z`))}.`;
    case "lock":
      return `The ${symbol} liquidity locked in ${shortAddress(q.locker)} never goes down.`;
    case "note":
      return q.text;
  }
}

/** When a promise's first period starts, from the moment Sigil approves it. */
export function startOf(p: { kind: PromiseKind; createdAt: string }, approvedMs: number): number {
  // Days (and weeks) follow the UTC calendar from the day Sigil approved the promise: that day is the first period.
  if (p.kind === "burn" || p.kind === "send" || p.kind === "lock") return Math.floor(approvedMs / DAY_MS) * DAY_MS;
  if (p.kind === "release") return Date.parse(p.createdAt); // releases published after the promise was made
  return approvedMs;
}

// ---------------------------------------------------------------- periods

export interface Period {
  idx: number;
  startsAt: number;
  endsAt: number;
}

export interface PeriodResult extends Period {
  state: "pending" | "kept" | "broken";
  total: bigint;
  txs: string[];
}

export const periodMs = (e: "day" | "week") => (e === "day" ? DAY_MS : 7 * DAY_MS);

/** The periods that have started by now. */
export function periodsUpTo(startsAt: number, e: "day" | "week", nowMs: number, max = 2000): Period[] {
  const len = periodMs(e);
  const out: Period[] = [];
  for (let idx = 0; startsAt + idx * len <= nowMs && idx < max; idx++) out.push({ idx, startsAt: startsAt + idx * len, endsAt: startsAt + (idx + 1) * len });
  return out;
}

/**
 * Judges each period. Kept: the matching transfers in it reach the amount (it can
 * be kept before it ends). Broken: the chain was read past its end without that.
 * Pending: otherwise.
 */
export function judgePeriods(periods: Period[], transfers: { at: number; amount: bigint; tx: string }[], needed: bigint, readUntil: number | null): PeriodResult[] {
  return periods.map((p) => {
    const inside = transfers.filter((t) => t.at >= p.startsAt && t.at < p.endsAt);
    const total = inside.reduce((s, t) => s + t.amount, 0n);
    const state = total >= needed ? "kept" : readUntil != null && readUntil >= p.endsAt ? "broken" : "pending";
    return { ...p, state, total, txs: [...new Set(inside.map((t) => t.tx))] };
  });
}

// ---------------------------------------------------------------- the chain

export class RpcError extends Error {
  constructor(
    public code: number,
    message: string,
  ) {
    super(message);
  }
}

export interface Rpc {
  call<T = unknown>(method: string, params: unknown[]): Promise<T>;
}

/** JSON-RPC over HTTP, with retries for rate limits and network faults. Answers with an error are thrown at once. */
export function rpcClient(url: string, opts: { fetch?: Fetch; retries?: number; backoffMs?: number } = {}): Rpc {
  const f = opts.fetch ?? fetch;
  const retries = opts.retries ?? 4;
  const backoff = opts.backoffMs ?? 1_000;
  let id = 0;
  return {
    async call<T>(method: string, params: unknown[]): Promise<T> {
      let last: unknown;
      for (let attempt = 0; attempt <= retries; attempt++) {
        if (attempt > 0) await new Promise((r) => setTimeout(r, backoff * 2 ** (attempt - 1)));
        let body: { result?: T; error?: { code?: number; message?: string } };
        try {
          const res = await f(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
            signal: AbortSignal.timeout(30_000),
          });
          if (res.status === 429 || res.status >= 500) {
            last = new Error(`The chain node answered ${res.status}.`);
            continue;
          }
          body = await res.json();
        } catch (err) {
          last = err;
          continue;
        }
        if (body.error) {
          if (body.error.code === 429) {
            last = new RpcError(429, body.error.message ?? "Too many requests");
            continue;
          }
          throw new RpcError(body.error.code ?? -1, body.error.message ?? "The chain node refused the request.");
        }
        return body.result as T;
      }
      throw last instanceof Error ? last : new Error("The chain node could not be reached.");
    },
  };
}

const hex = (n: number | bigint) => `0x${BigInt(n).toString(16)}`;
const pad = (a: string) => `0x${a.toLowerCase().replace(/^0x/, "").padStart(64, "0")}`;
export const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const ZERO = "0x0000000000000000000000000000000000000000";
export const DEAD = "0x000000000000000000000000000000000000dead";

export interface RpcLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  transactionHash: string;
  logIndex: string;
}

export async function headBlock(rpc: Rpc): Promise<number> {
  return Number(BigInt(await rpc.call<string>("eth_blockNumber", [])));
}

export async function blockTime(rpc: Rpc, n: number, cache?: Map<number, number>): Promise<number> {
  const known = cache?.get(n);
  if (known !== undefined) return known;
  const b = await rpc.call<{ timestamp: string } | null>("eth_getBlockByNumber", [hex(n), false]);
  if (!b) throw new Error(`Block ${n} was not found.`);
  const ms = Number(BigInt(b.timestamp)) * 1000;
  cache?.set(n, ms);
  return ms;
}

/** The first block at or after a moment (binary search; about 30 reads on a long chain). */
export async function blockAtTime(rpc: Rpc, ms: number, head: number, cache?: Map<number, number>): Promise<number> {
  if ((await blockTime(rpc, head, cache)) < ms) return head + 1;
  let lo = 0;
  let hi = head;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if ((await blockTime(rpc, mid, cache)) < ms) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export const DEFAULT_SPAN = 2_000_000;
const MIN_SPAN = 1_000;

/**
 * Reads logs for each filter from block `from` to `to`, in windows of at most
 * `span` blocks. A window the node refuses is halved and tried again; after a
 * success the window grows back. Each finished window is handed to onWindow,
 * so the caller keeps its place: a fault halfway resumes from there next time.
 * Every topic position holds one value (the public RPC allows long ranges only then).
 */
export async function readLogs(
  rpc: Rpc,
  address: string,
  filters: (string | null)[][],
  from: number,
  to: number,
  onWindow: (logs: RpcLog[], windowEnd: number) => void | Promise<void>,
  span = DEFAULT_SPAN,
): Promise<void> {
  let size = span;
  let at = from;
  while (at <= to) {
    const end = Math.min(at + size - 1, to);
    let logs: RpcLog[] = [];
    try {
      for (const topics of filters) {
        logs = logs.concat(await rpc.call<RpcLog[]>("eth_getLogs", [{ address, topics, fromBlock: hex(at), toBlock: hex(end) }]));
      }
    } catch (err) {
      if (err instanceof RpcError && size > MIN_SPAN) {
        size = Math.max(MIN_SPAN, Math.floor(size / 2));
        continue;
      }
      throw err;
    }
    await onWindow(logs, end);
    at = end + 1;
    size = Math.min(span, size * 2);
  }
}

async function ethCall(rpc: Rpc, to: string, data: string): Promise<string> {
  return rpc.call<string>("eth_call", [{ to, data }, "latest"]);
}

export async function readDecimals(rpc: Rpc, token: string): Promise<number> {
  const out = await ethCall(rpc, token, "0x313ce567");
  const n = Number(BigInt(out));
  if (!Number.isInteger(n) || n < 0 || n > 36) throw new Error("The token's decimals could not be read.");
  return n;
}

export async function readSymbol(rpc: Rpc, token: string): Promise<string | null> {
  try {
    const out = (await ethCall(rpc, token, "0x95d89b41")).replace(/^0x/, "");
    if (out.length < 128) return null;
    const len = Number(BigInt(`0x${out.slice(64, 128)}`));
    const bytes = Buffer.from(out.slice(128, 128 + len * 2), "hex");
    const s = bytes.toString("utf8").replace(/[^\x20-\x7e]/g, "").trim();
    return s ? s.slice(0, 16) : null;
  } catch {
    return null;
  }
}

export async function readBalance(rpc: Rpc, token: string, wallet: string): Promise<bigint> {
  return BigInt(await ethCall(rpc, token, `0x70a08231${pad(wallet).slice(2)}`));
}

// ---------------------------------------------------------------- liquidity locked in a locker

/**
 * A locker (Tidewell's, or any contract built like it) owns one Uniswap v4 position and names its pool and ticks.
 * Nothing it reports is taken on trust: the pool id is worked out here from the pool key it names, the position
 * key from the locker's own address, and the liquidity is read from the pool manager's storage, where the pool
 * keeps it. Only the ticks come from the locker; wrong ticks point at an empty position and the check fails.
 */
export interface LockerFacts {
  poolManager: string;
  poolId: string;
  stateSlot: string;
  positionSlot: string;
  pair: string;
  pairSymbol: string;
  pairDecimals: number;
  tickLower: number;
  tickUpper: number;
  tokenIs0: boolean;
}

const POOLS_SLOT = 6n; // Uniswap v4 PoolManager: mapping(PoolId => Pool.State) _pools
const POSITIONS_OFFSET = 6n; // Pool.State.positions
const U128 = (1n << 128n) - 1n;
const U160 = (1n << 160n) - 1n;

export class LockerError extends Error {}

async function lockerCall(rpc: Rpc, locker: string, selector: string, what: string): Promise<string> {
  try {
    const out = await ethCall(rpc, locker, selector);
    if (!out || out === "0x") throw new Error("empty");
    return out;
  } catch (err) {
    if (err instanceof RpcError || (err as Error).message === "empty") throw new LockerError(`${shortAddress(locker)} is not a locker Kept can read: it does not name its ${what}.`);
    throw err;
  }
}

async function slotOf(rpc: Rpc, poolManager: string, slot: string): Promise<bigint> {
  return BigInt(await ethCall(rpc, poolManager, `0x1e2eaeaf${slot.slice(2)}`)); // extsload(bytes32)
}

/** Reads what a locker holds for a token and checks it against the pool. Throws a LockerError a team can act on. */
export async function inspectLocker(rpc: Rpc, locker: string, token: string): Promise<LockerFacts & { liquidity: bigint }> {
  const words = await lockerCall(rpc, locker, "0x0bfe8fcd", "pool"); // lpPoolKey()
  let key: readonly [string, string, number, number, string];
  try {
    key = decodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }], words as `0x${string}`) as unknown as typeof key;
  } catch {
    throw new LockerError(`${shortAddress(locker)} is not a locker Kept can read: its pool could not be read.`);
  }
  const [c0, c1, fee, spacing, hooks] = key;
  const t = token.toLowerCase();
  const tokenIs0 = c0.toLowerCase() === t;
  if (!tokenIs0 && c1.toLowerCase() !== t) throw new LockerError(`The locker ${shortAddress(locker)} holds liquidity of another token, not this one.`);
  const [lo, hi] = await Promise.all([lockerCall(rpc, locker, "0x59c4f905", "range"), lockerCall(rpc, locker, "0x55b812a8", "range")]); // tickLower(), tickUpper()
  const tickLower = Number(decodeAbiParameters([{ type: "int24" }], lo as `0x${string}`)[0]);
  const tickUpper = Number(decodeAbiParameters([{ type: "int24" }], hi as `0x${string}`)[0]);
  const poolId = keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }], [c0 as `0x${string}`, c1 as `0x${string}`, fee, spacing, hooks as `0x${string}`]));
  const stateSlot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [poolId, POOLS_SLOT]));
  const positionKey = keccak256(encodePacked(["address", "int24", "int24", "bytes32"], [locker as `0x${string}`, tickLower, tickUpper, `0x${"0".repeat(64)}`]));
  const positionSlot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [positionKey, BigInt(stateSlot) + POSITIONS_OFFSET]));
  const poolManager = v4PoolManager();
  const liquidity = (await slotOf(rpc, poolManager, positionSlot)) & U128;
  if (liquidity === 0n) throw new LockerError(`The locker ${shortAddress(locker)} holds no liquidity in the pool.`);
  const pair = (tokenIs0 ? c1 : c0).toLowerCase();
  const native = pair === ZERO;
  const pairDecimals = native ? 18 : await readDecimals(rpc, pair);
  const pairSymbol = native ? "ETH" : ((await readSymbol(rpc, pair)) ?? shortAddress(pair));
  return { poolManager, poolId, stateSlot, positionSlot, pair, pairSymbol, pairDecimals, tickLower, tickUpper, tokenIs0, liquidity };
}

/** Every lock in a list of promises has to point at a locker that holds this token's liquidity. */
export async function checkLockers(promises: PromiseInput[], token: string, rpc: Rpc = rpcClient(keptConfig.rpc)): Promise<void> {
  for (const [i, p] of promises.entries()) {
    if (p.kind !== "lock") continue;
    try {
      await inspectLocker(rpc, p.locker, token);
    } catch (err) {
      if (err instanceof LockerError) throw new LockerError(`Promise ${i + 1}: ${err.message}`);
      throw new Error(`Promise ${i + 1}: the locker could not be read from the chain just now. Please try again.`);
    }
  }
}

/** Roughly how much of each token a position holds at the pool's current price (for the page; the check uses liquidity). */
export function positionAmounts(liquidity: bigint, sqrtPriceX96: bigint, tickLower: number, tickUpper: number): { amount0: number; amount1: number } {
  const L = Number(liquidity);
  const sa = Math.pow(1.0001, tickLower / 2);
  const sb = Math.pow(1.0001, tickUpper / 2);
  const p = Math.min(Math.max(Number(sqrtPriceX96) / 2 ** 96, sa), sb);
  return { amount0: (L * (sb - p)) / (p * sb), amount1: L * (p - sa) };
}

// ---------------------------------------------------------------- GitHub releases

const releaseCache = new Map<string, { at: number; list: { tag: string; url: string; at: string; draft: boolean }[] }>();

export function clearReleaseCache(): void {
  releaseCache.clear();
}

/** The repository's latest releases, unauthenticated, kept for 50 minutes (GitHub allows 60 calls an hour without a key). */
export async function releasesOf(repo: string, f: Fetch = fetch, nowMs = Date.now()): Promise<{ tag: string; url: string; at: string; draft: boolean }[]> {
  const cached = releaseCache.get(repo);
  if (cached && nowMs - cached.at < 50 * 60_000) return cached.list;
  const res = await f(`${keptConfig.githubUrl}/repos/${repo}/releases?per_page=30`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "SigilKept/1" },
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 404) throw new Error("The repository was not found on GitHub.");
  if (!res.ok) throw new Error(`GitHub answered ${res.status}.`);
  const body = (await res.json()) as { tag_name?: string; html_url?: string; published_at?: string | null; draft?: boolean }[];
  const list = (Array.isArray(body) ? body : [])
    .filter((r) => typeof r.published_at === "string" && typeof r.html_url === "string")
    .map((r) => ({ tag: String(r.tag_name ?? ""), url: String(r.html_url), at: String(r.published_at), draft: !!r.draft }));
  releaseCache.set(repo, { at: nowMs, list });
  return list;
}

// ---------------------------------------------------------------- the hourly check

export interface CheckDeps {
  rpc?: Rpc;
  fetch?: Fetch;
  now?: number;
  /** Blocks one check of one promise reads at most (it resumes the next hour). */
  maxBlocks?: number;
  span?: number;
}

const MAX_BLOCKS_PER_CHECK = 40_000_000;

function savePeriod(db: Db, p: KeptPromise, r: PeriodResult, symbolOrUnits: (v: bigint) => string, nowMs: number, extra: Record<string, unknown> = {}): void {
  const was = db.prepare("SELECT state FROM kept_periods WHERE promise_id = ? AND idx = ?").get(p.id, r.idx) as Row | undefined;
  if (was && was.state !== "pending") return; // kept and broken are final
  let recordId: string | null = null;
  if (r.state !== "pending") {
    recordId = addRecord(
      db,
      p.address,
      "period",
      `${p.id}:${r.idx}`,
      {
        promise: p.id,
        kind: p.kind,
        period: r.idx,
        from: new Date(r.startsAt).toISOString(),
        to: new Date(r.endsAt).toISOString(),
        result: r.state,
        total: symbolOrUnits(r.total),
        txs: r.txs,
        ...extra,
      },
      nowMs,
    ).id;
  }
  db.prepare(
    `INSERT INTO kept_periods (promise_id, idx, starts_at, ends_at, state, total, record_id) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (promise_id, idx) DO UPDATE SET state = excluded.state, total = excluded.total, record_id = excluded.record_id`,
  ).run(p.id, r.idx, r.startsAt, r.endsAt, r.state, r.total.toString(), recordId);
}

function saveStatus(db: Db, id: string, status: PromiseStatus): void {
  db.prepare("UPDATE kept_promises SET status = ? WHERE id = ?").run(JSON.stringify(status), id);
}

/** Checks one approved promise once. Throws on a fault; what was read before the fault is kept. */
export async function checkPromise(db: Db, p: KeptPromise, deps: CheckDeps = {}): Promise<void> {
  const now = deps.now ?? Date.now();
  if (p.state !== "approved" || p.startsAt == null || p.kind === "note") return;
  if (p.startsAt > now) return;
  const rpc = deps.rpc ?? rpcClient(keptConfig.rpc, { fetch: deps.fetch });
  const q = p.params;
  if (q.kind === "note") return;

  if (q.kind === "release") {
    const by = Date.parse(`${q.by}T00:00:00Z`) + DAY_MS;
    const list = await releasesOf(q.repo, deps.fetch, now);
    const hit = list
      .filter((r) => !r.draft && Date.parse(r.at) >= p.startsAt! && Date.parse(r.at) < by)
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))[0];
    const state = hit ? "kept" : now >= by ? "broken" : "pending";
    saveStatus(db, p.id, { checkedAt: now, ...(hit ? { release: { tag: hit.tag, url: hit.url, at: hit.at } } : {}) });
    savePeriod(db, p, { idx: 0, startsAt: p.startsAt, endsAt: by, state, total: hit ? 1n : 0n, txs: [] }, (v) => `${v} release`, now, hit ? { release: hit.url, tag: hit.tag } : {});
    return;
  }

  if (q.kind === "lock") {
    if (q.positionSlot === undefined || q.decimals === undefined) {
      const { liquidity: _first, ...facts } = await inspectLocker(rpc, q.locker, p.address);
      Object.assign(q, facts, { decimals: await readDecimals(rpc, p.address) });
      db.prepare("UPDATE kept_promises SET params = ? WHERE id = ?").run(JSON.stringify(q), p.id);
    }
    const head = await headBlock(rpc);
    const liquidity = (await slotOf(rpc, q.poolManager!, q.positionSlot!)) & U128;
    const sqrtPrice = (await slotOf(rpc, q.poolManager!, q.stateSlot!)) & U160;
    const highest = p.status.floor ? BigInt(p.status.floor) : 0n;
    const dropped = liquidity < highest;
    const { amount0, amount1 } = positionAmounts(liquidity, sqrtPrice, q.tickLower!, q.tickUpper!);
    const [own, other] = q.tokenIs0 ? [amount0, amount1] : [amount1, amount0];
    saveStatus(db, p.id, {
      checkedAt: now,
      liquidity: liquidity.toString(),
      floor: (dropped ? highest : liquidity).toString(),
      goodAt: dropped ? p.status.goodAt : now,
      holds: { token: (own / 10 ** q.decimals!).toPrecision(6), pair: (other / 10 ** q.pairDecimals!).toPrecision(6), pairSymbol: q.pairSymbol! },
    });
    // A day is kept once it has ended with the liquidity still at its highest. When the liquidity is found lower, the
    // days that ended before the last check that found it whole stay kept, and every other day up to now is broken.
    const lastGood = p.status.goodAt ?? 0;
    for (const r of periodsUpTo(p.startsAt, "day", now)) {
      const state = dropped ? (r.endsAt <= lastGood ? "kept" : "broken") : r.endsAt <= now ? "kept" : "pending";
      savePeriod(db, p, { ...r, state, total: liquidity, txs: [] }, (v) => `${v} liquidity`, now, state === "broken" ? { block: head, liquidity: liquidity.toString(), highest: highest.toString() } : {});
    }
    return;
  }

  // Burn, send and hold read the token (or the asset paid out); its decimals are read once and kept.
  const asset = q.kind === "send" ? q.asset : p.address;
  if (q.decimals === undefined) {
    const decimals = await readDecimals(rpc, asset);
    const symbol = q.kind === "send" ? ((await readSymbol(rpc, asset)) ?? undefined) : undefined;
    Object.assign(q, { decimals, ...(symbol ? { symbol } : {}) });
    db.prepare("UPDATE kept_promises SET params = ? WHERE id = ?").run(JSON.stringify(q), p.id);
  }
  const decimals = q.decimals!;
  const needed = parseUnits(q.amount, decimals);
  const units = (v: bigint) => formatUnits(v, decimals);

  if (q.kind === "hold") {
    const until = Date.parse(`${q.until}T00:00:00Z`) + DAY_MS;
    const was = db.prepare("SELECT state FROM kept_periods WHERE promise_id = ? AND idx = 0").get(p.id) as Row | undefined;
    if (was && was.state !== "pending") return;
    if (now >= until) {
      savePeriod(db, p, { idx: 0, startsAt: p.startsAt, endsAt: until, state: "kept", total: needed, txs: [] }, units, now);
      return;
    }
    const head = await headBlock(rpc);
    const balance = await readBalance(rpc, p.address, q.wallet);
    saveStatus(db, p.id, { checkedAt: now, balance: units(balance) });
    const state = balance < needed ? "broken" : "pending";
    savePeriod(db, p, { idx: 0, startsAt: p.startsAt, endsAt: until, state, total: balance, txs: [] }, units, now, state === "broken" ? { block: head, balance: units(balance) } : {});
    return;
  }

  // Burn or send: read the transfers since the last block read.
  const times = new Map<number, number>();
  const head = await headBlock(rpc);
  let scan = p.scanBlock;
  if (scan == null) {
    scan = (await blockAtTime(rpc, p.startsAt, head, times)) - 1;
    db.prepare("UPDATE kept_promises SET scan_block = ? WHERE id = ?").run(scan, p.id);
  }
  const target = Math.min(head, scan + (deps.maxBlocks ?? MAX_BLOCKS_PER_CHECK));
  const filters = q.kind === "burn" ? [[TRANSFER, pad(q.wallet), pad(ZERO)], [TRANSFER, pad(q.wallet), pad(DEAD)]] : [[TRANSFER, pad(q.wallet), pad(q.to)]];
  const insert = db.prepare("INSERT OR IGNORE INTO kept_txs (promise_id, tx, log_index, block, at, amount) VALUES (?, ?, ?, ?, ?, ?)");
  if (target > scan) {
    await readLogs(
      rpc,
      asset,
      filters,
      scan + 1,
      target,
      async (logs, end) => {
        for (const log of logs) {
          if (log.address.toLowerCase() !== asset.toLowerCase()) continue;
          const block = Number(BigInt(log.blockNumber));
          const at = await blockTime(rpc, block, times);
          insert.run(p.id, log.transactionHash.toLowerCase(), Number(BigInt(log.logIndex)), block, at, BigInt(log.data === "0x" ? 0 : log.data).toString());
        }
        const endTime = await blockTime(rpc, end, times);
        db.prepare("UPDATE kept_promises SET scan_block = ?, scan_time = ? WHERE id = ?").run(end, endTime, p.id);
        p.scanBlock = end;
        p.scanTime = endTime;
      },
      deps.span,
    );
  }
  const transfers = (db.prepare("SELECT tx, at, amount FROM kept_txs WHERE promise_id = ?").all(p.id) as Row[]).map((r) => ({ tx: String(r.tx), at: Number(r.at), amount: BigInt(String(r.amount)) }));
  const results = judgePeriods(periodsUpTo(p.startsAt, q.every, now), transfers, needed, p.scanTime);
  for (const r of results) savePeriod(db, p, r, units, now);
  saveStatus(db, p.id, { checkedAt: now });
}

/** Checks every approved promise of every verified token. One fault is noted on its promise and does not stop the others. */
export async function checkPromises(db: Db, deps: CheckDeps = {}): Promise<{ checked: number; failed: number }> {
  const rows = db
    .prepare(
      `SELECT p.* FROM kept_promises p JOIN kept_tokens t ON t.address = p.address
       WHERE p.state = 'approved' AND p.kind <> 'note' AND t.verified = 1
       AND EXISTS (SELECT 1 FROM kept_claims c WHERE c.id = p.claim_id AND c.state = 'approved')`,
    )
    .all() as Row[];
  let checked = 0;
  let failed = 0;
  for (const r of rows) {
    const p = toPromise(r);
    try {
      await checkPromise(db, p, deps);
      checked++;
    } catch (err) {
      failed++;
      saveStatus(db, p.id, { ...p.status, error: (err as Error).message.slice(0, 200), checkedAt: deps.now ?? Date.now() });
    }
  }
  return { checked, failed };
}

// ---------------------------------------------------------------- what the pages show

export interface PeriodView {
  idx: number;
  startsAt: number;
  endsAt: number;
  state: "pending" | "kept" | "broken";
  total: string;
  txs: string[];
  recordId: string | null;
}

export interface PromiseView {
  promise: KeptPromise;
  text: string;
  checked: boolean;
  periods: PeriodView[];
  kept: number;
  decided: number;
  unit: string;
}

const UNIT: Record<PromiseKind, string> = { burn: "day", send: "day", hold: "promise", release: "promise", lock: "day", note: "" };

export function promiseView(db: Db, p: KeptPromise): PromiseView {
  const token = getToken(db, p.address);
  const symbol = token?.symbol ?? "tokens";
  const decimals = (p.params as Learned).decimals;
  const periods = (db.prepare("SELECT * FROM kept_periods WHERE promise_id = ? ORDER BY idx DESC").all(p.id) as Row[]).map((r) => {
    const startsAt = Number(r.starts_at);
    const endsAt = Number(r.ends_at);
    const txs = (db.prepare("SELECT tx FROM kept_txs WHERE promise_id = ? AND at >= ? AND at < ? ORDER BY at").all(p.id, startsAt, endsAt) as Row[]).map((x) => String(x.tx));
    const total = String(r.total);
    return {
      idx: Number(r.idx),
      startsAt,
      endsAt,
      state: String(r.state) as PeriodView["state"],
      total: decimals !== undefined && /^\d+$/.test(total) ? formatUnits(BigInt(total), decimals) : total,
      txs: [...new Set(txs)],
      recordId: r.record_id == null ? null : String(r.record_id),
    };
  });
  const decided = periods.filter((x) => x.state !== "pending");
  const q = p.params;
  return {
    promise: p,
    text: describePromise(p, symbol),
    checked: p.kind !== "note",
    periods,
    kept: decided.filter((x) => x.state === "kept").length,
    decided: decided.length,
    unit: q.kind === "burn" || q.kind === "send" ? q.every : UNIT[p.kind],
  };
}

/** Kept periods over decided ones, across every checked promise of a token: the badge's numbers. */
export function tokenScore(db: Db, address: string): { kept: number; decided: number } {
  const r = db
    .prepare(
      `SELECT COALESCE(SUM(pe.state = 'kept'), 0) AS kept, COALESCE(SUM(pe.state <> 'pending'), 0) AS decided
       FROM kept_periods pe JOIN kept_promises p ON p.id = pe.promise_id
       WHERE p.address = ? AND p.state = 'approved'`,
    )
    .get(address.toLowerCase()) as Row;
  return { kept: Number(r.kept), decided: Number(r.decided) };
}

export const txUrl = (tx: string) => `${KEPT_EXPLORER}/tx/${tx}`;
export const addressUrl = (a: string) => `${KEPT_EXPLORER}/address/${a}`;
