// The promises of a verified token, and the hourly check of each against the
// chain (or GitHub, for a release). A periodic promise (a burn or a payment
// every day or week) is cut into periods: a period is kept once the chain shows
// enough matching transfers in it, broken once the chain has been read past its
// end without them, and pending until then. Logs are read through a read-only
// RPC in bounded block ranges, resuming from the last block read, so an hour
// only reads the blocks that are new since the last one.

import { z } from "zod";
import { decodeAbiParameters, encodeAbiParameters, encodePacked, formatUnits, keccak256, parseUnits, stringToBytes } from "viem";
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
  z.object({
    kind: z.literal("lock"),
    /** A Uniswap v4 position by its number, wherever it is held (a locker of any kind, the team, a burn address). */
    position: z
      .string()
      .trim()
      .regex(/^\d{1,30}$/, "Expected the position's number")
      .optional()
      .transform((v) => (v ? BigInt(v).toString() : undefined)),
    /** Or a locker Kept knows how to read (Tidewell's), with the lock's number in a shared one. */
    locker: addr.optional(),
    /** In a shared locker (one contract holding many projects' locks, such as Tidewell's LP Locker): the project's lock. */
    lockId: z
      .string()
      .trim()
      .regex(/^\d{1,12}$/, "Expected the lock's number")
      .optional()
      .transform((v) => (v ? String(Number(v)) : undefined)),
  }),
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
  if (p.kind === "lock") {
    if (!p.position && !p.locker) return "Give the number of your Uniswap position, or a locker.";
    if (p.position && p.locker) return "Give either the number of your Uniswap position or a locker, not both.";
    if (p.lockId && !p.locker) return "A lock number goes with the locker that holds it.";
  }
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
  /** A numbered lock whose unlock time has passed: its days are all judged. */
  unlocked?: boolean;
  /** A Uniswap position: who held it at the last check (null once burned). */
  holder?: string | null;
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
    case "lock": {
      const where = q.position ? `Uniswap position #${q.position}` : q.lockId ? `lock #${q.lockId} of ${shortAddress(q.locker!)}` : shortAddress(q.locker!);
      const until = q.lockId && q.unlocksAt ? ` until it unlocks on ${fmtDay(q.unlocksAt)}` : q.lockId && q.unlocksAt === undefined ? " until it unlocks" : "";
      return `The ${symbol} liquidity locked in ${where} never goes down${until}.`;
    }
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
 * A locker owns Uniswap v4 positions and names their pool and ticks. Two kinds are read:
 *  - a locker of one position (such as Tidewell's own protocol locker): lpPoolKey(), tickLower(), tickUpper();
 *  - a shared locker of many numbered locks (such as Tidewell's LP Locker): lockOf(id) names the token, the quote
 *    token, the unlock time and the fee tier, poolKey(token, quote, tier) the pool and tickRange(tier) the ticks.
 * Nothing it reports is taken on trust: the pool id is worked out here from the pool key it names (which has to
 * hold this token), the position key from the locker's own address and the lock's number, and the liquidity is read
 * from the pool manager's storage, where the pool keeps it. Wrong ticks point at an empty position and fail.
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
  /** A numbered lock: when it unlocks (ms), or null for a permanent lock. */
  unlocksAt?: number | null;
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

const KEY_TYPES = [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }] as const;
type PoolKey = readonly [`0x${string}`, `0x${string}`, number, number, `0x${string}`];
const word = (n: number | bigint) => BigInt(n).toString(16).padStart(64, "0");
/** A shared locker writes this unlock time for a lock that never unlocks. */
const PERMANENT = (1n << 64n) - 1n;

function decodeKey(words: string, locker: string): PoolKey {
  try {
    return decodeAbiParameters(KEY_TYPES, words as `0x${string}`) as unknown as PoolKey;
  } catch {
    throw new LockerError(`${shortAddress(locker)} is not a locker Kept can read: its pool could not be read.`);
  }
}

const int24 = (out: string, at = 0) => Number(BigInt.asIntN(24, BigInt(`0x${out.replace(/^0x/, "").slice(at * 64, at * 64 + 64)}`)));

/** Reads what a locker holds for a token and checks it against the pool. Throws a LockerError a team can act on. */
export async function inspectLocker(rpc: Rpc, locker: string, token: string, lockId?: string): Promise<LockerFacts & { liquidity: bigint }> {
  const t = token.toLowerCase();
  let key: PoolKey;
  let tickLower: number;
  let tickUpper: number;
  let salt = `0x${"0".repeat(64)}` as `0x${string}`;
  let unlocksAt: number | null | undefined;
  if (lockId) {
    const id = BigInt(lockId);
    const lock = (await lockerCall(rpc, locker, `0x${LOCK_OF}${word(id)}`, "locks")).replace(/^0x/, "");
    if (lock.length < 8 * 64) throw new LockerError(`${shortAddress(locker)} is not a locker Kept can read: its locks could not be read.`);
    const w = (i: number) => BigInt(`0x${lock.slice(i * 64, i * 64 + 64)}`);
    const lockToken = `0x${lock.slice(2 * 64 + 24, 3 * 64)}`;
    const quote = `0x${lock.slice(3 * 64 + 24, 4 * 64)}`;
    if (w(0) === 0n && w(2) === 0n) throw new LockerError(`There is no lock #${lockId} in ${shortAddress(locker)}.`);
    if (lockToken !== t) throw new LockerError(`Lock #${lockId} in ${shortAddress(locker)} holds liquidity of another token, not this one.`);
    const tier = w(7);
    if (tier > 255n) throw new LockerError(`${shortAddress(locker)} is not a locker Kept can read: its locks could not be read.`);
    key = decodeKey(await lockerCall(rpc, locker, `0x${POOL_KEY}${word(BigInt(t))}${word(BigInt(quote))}${word(tier)}`, "pool"), locker);
    const range = await lockerCall(rpc, locker, `0x${TICK_RANGE}${word(tier)}`, "range");
    tickLower = int24(range, 0);
    tickUpper = int24(range, 1);
    salt = `0x${word(id)}`;
    unlocksAt = w(4) >= PERMANENT ? null : Number(w(4)) * 1000;
  } else {
    key = decodeKey(await lockerCall(rpc, locker, "0x0bfe8fcd", "pool"), locker); // lpPoolKey()
    const [lo, hi] = await Promise.all([lockerCall(rpc, locker, "0x59c4f905", "range"), lockerCall(rpc, locker, "0x55b812a8", "range")]); // tickLower(), tickUpper()
    tickLower = int24(lo);
    tickUpper = int24(hi);
  }
  const [c0, c1] = key;
  const tokenIs0 = c0.toLowerCase() === t;
  if (!tokenIs0 && c1.toLowerCase() !== t) throw new LockerError(`The locker ${shortAddress(locker)} holds liquidity of another token, not this one.`);
  const poolId = keccak256(encodeAbiParameters(KEY_TYPES, key));
  const stateSlot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [poolId, POOLS_SLOT]));
  const positionKey = keccak256(encodePacked(["address", "int24", "int24", "bytes32"], [locker as `0x${string}`, tickLower, tickUpper, salt]));
  const positionSlot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [positionKey, BigInt(stateSlot) + POSITIONS_OFFSET]));
  const poolManager = v4PoolManager();
  const liquidity = (await slotOf(rpc, poolManager, positionSlot)) & U128;
  if (liquidity === 0n) throw new LockerError(lockId ? `Lock #${lockId} in ${shortAddress(locker)} holds no liquidity in the pool.` : `The locker ${shortAddress(locker)} holds no liquidity in the pool.`);
  const pair = (tokenIs0 ? c1 : c0).toLowerCase();
  const native = pair === ZERO;
  const pairDecimals = native ? 18 : await readDecimals(rpc, pair);
  const pairSymbol = native ? "ETH" : ((await readSymbol(rpc, pair)) ?? shortAddress(pair));
  return { poolManager, poolId, stateSlot, positionSlot, pair, pairSymbol, pairDecimals, tickLower, tickUpper, tokenIs0, liquidity, ...(lockId ? { unlocksAt } : {}) };
}

/** Uniswap v4's position manager on Robinhood Chain: every v4 position is its NFT, whoever holds it. SIGIL_KEPT_V4_POSITIONS replaces it. */
export function v4Positions(): string {
  const v = process.env.SIGIL_KEPT_V4_POSITIONS?.trim().toLowerCase() ?? "";
  return /^0x[0-9a-f]{40}$/.test(v) ? v : "0x58daec3116aae6d93017baaea7749052e8a04fa7";
}

const GET_POOL_AND_POSITION = keccak256(stringToBytes("getPoolAndPositionInfo(uint256)")).slice(2, 10);
const OWNER_OF = "6352211e";

/**
 * A Uniswap v4 position by its number. The position manager names its pool and range; the pool id is worked out
 * here and checked against the one the position records, the position key from the manager's address and the
 * number, and the liquidity is read from the pool manager's storage. It does not matter who holds the position.
 */
export async function inspectPosition(rpc: Rpc, position: string, token: string): Promise<LockerFacts & { liquidity: bigint }> {
  const posm = v4Positions();
  const id = BigInt(position);
  let out: string;
  try {
    out = await ethCall(rpc, posm, `0x${GET_POOL_AND_POSITION}${word(id)}`);
  } catch (err) {
    if (err instanceof RpcError) throw new LockerError(`Uniswap position #${position} could not be read.`);
    throw err;
  }
  const [key, info] = decodeAbiParameters([{ type: "tuple", components: KEY_TYPES.map((t, i) => ({ ...t, name: `k${i}` })) }, { type: "uint256" }], out as `0x${string}`) as unknown as [
    { k0: `0x${string}`; k1: `0x${string}`; k2: number; k3: number; k4: `0x${string}` },
    bigint,
  ];
  const poolKey: PoolKey = [key.k0, key.k1, key.k2, key.k3, key.k4];
  const t = token.toLowerCase();
  if (key.k0.toLowerCase() === ZERO && key.k1.toLowerCase() === ZERO) throw new LockerError(`There is no Uniswap position #${position}.`);
  const tokenIs0 = key.k0.toLowerCase() === t;
  if (!tokenIs0 && key.k1.toLowerCase() !== t) throw new LockerError(`Uniswap position #${position} holds liquidity of another token, not this one.`);
  const poolId = keccak256(encodeAbiParameters(KEY_TYPES, poolKey));
  if ((info >> 56n).toString(16).padStart(50, "0") !== poolId.slice(2, 52)) throw new LockerError(`Uniswap position #${position} could not be read.`);
  const tickLower = Number(BigInt.asIntN(24, (info >> 8n) & 0xffffffn));
  const tickUpper = Number(BigInt.asIntN(24, (info >> 32n) & 0xffffffn));
  const stateSlot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [poolId, POOLS_SLOT]));
  const positionKey = keccak256(encodePacked(["address", "int24", "int24", "bytes32"], [posm as `0x${string}`, tickLower, tickUpper, `0x${word(id)}`]));
  const positionSlot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [positionKey, BigInt(stateSlot) + POSITIONS_OFFSET]));
  const poolManager = v4PoolManager();
  const liquidity = (await slotOf(rpc, poolManager, positionSlot)) & U128;
  if (liquidity === 0n) throw new LockerError(`Uniswap position #${position} holds no liquidity.`);
  const pair = (tokenIs0 ? key.k1 : key.k0).toLowerCase();
  const native = pair === ZERO;
  const pairDecimals = native ? 18 : await readDecimals(rpc, pair);
  const pairSymbol = native ? "ETH" : ((await readSymbol(rpc, pair)) ?? shortAddress(pair));
  return { poolManager, poolId, stateSlot, positionSlot, pair, pairSymbol, pairDecimals, tickLower, tickUpper, tokenIs0, liquidity };
}

/** Who holds a position now (a locker, the team, a burn address), or null once it is burned. */
export async function positionHolder(rpc: Rpc, position: string): Promise<string | null> {
  try {
    const out = await ethCall(rpc, v4Positions(), `0x${OWNER_OF}${word(BigInt(position))}`);
    return `0x${out.replace(/^0x/, "").slice(24, 64)}`;
  } catch {
    return null;
  }
}

/** A lock's facts, whichever way it was named. */
export function inspectLock(rpc: Rpc, p: { position?: string; locker?: string; lockId?: string }, token: string): Promise<LockerFacts & { liquidity: bigint }> {
  return p.position ? inspectPosition(rpc, p.position, token) : inspectLocker(rpc, p.locker!, token, p.lockId);
}

async function readUnlock(rpc: Rpc, locker: string, lockId: string): Promise<number | null> {
  const lock = (await ethCall(rpc, locker, `0x${LOCK_OF}${word(BigInt(lockId))}`)).replace(/^0x/, "");
  const at = BigInt(`0x${lock.slice(4 * 64, 5 * 64) || "0"}`);
  return at >= PERMANENT ? null : Number(at) * 1000;
}

const LOCK_OF = keccak256(stringToBytes("lockOf(uint256)")).slice(2, 10);
const POOL_KEY = keccak256(stringToBytes("poolKey(address,address,uint8)")).slice(2, 10);
const TICK_RANGE = keccak256(stringToBytes("tickRange(uint8)")).slice(2, 10);

/** Every lock in a list of promises has to point at a locker that holds this token's liquidity. */
export async function checkLockers(promises: PromiseInput[], token: string, rpc: Rpc = rpcClient(keptConfig.rpc)): Promise<void> {
  for (const [i, p] of promises.entries()) {
    if (p.kind !== "lock") continue;
    try {
      await inspectLock(rpc, p, token);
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
      const { liquidity: _first, ...facts } = await inspectLock(rpc, q, p.address);
      Object.assign(q, facts, { decimals: await readDecimals(rpc, p.address) });
      db.prepare("UPDATE kept_promises SET params = ? WHERE id = ?").run(JSON.stringify(q), p.id);
    } else if (q.lockId && q.unlocksAt != null && now < q.unlocksAt) {
      // A lock can be extended: its unlock time is read again until it has passed.
      const later = await readUnlock(rpc, q.locker!, q.lockId);
      if (later !== q.unlocksAt && (later === null || later > q.unlocksAt)) {
        q.unlocksAt = later;
        db.prepare("UPDATE kept_promises SET params = ? WHERE id = ?").run(JSON.stringify(q), p.id);
      }
    }
    const head = await headBlock(rpc);
    // A numbered lock that has unlocked may be withdrawn: the promise covers the days up to the unlock.
    const end = q.unlocksAt ?? null;
    if (end !== null && now >= end) {
      // Days already broken stay broken; the rest are kept unless the last check before the unlock found the liquidity lower.
      const lastDropped = BigInt(p.status.liquidity ?? "0") < BigInt(p.status.floor ?? "0");
      for (const r of periodsUpTo(p.startsAt, "day", end - 1)) {
        const state = lastDropped ? "broken" : "kept";
        savePeriod(db, p, { ...r, endsAt: Math.min(r.endsAt, end), state, total: BigInt(p.status.liquidity ?? "0"), txs: [] }, (v) => `${v} liquidity`, now);
      }
      saveStatus(db, p.id, { ...p.status, checkedAt: now, unlocked: true });
      return;
    }
    const liquidity = (await slotOf(rpc, q.poolManager!, q.positionSlot!)) & U128;
    const sqrtPrice = (await slotOf(rpc, q.poolManager!, q.stateSlot!)) & U160;
    const highest = p.status.floor ? BigInt(p.status.floor) : 0n;
    const dropped = liquidity < highest;
    const { amount0, amount1 } = positionAmounts(liquidity, sqrtPrice, q.tickLower!, q.tickUpper!);
    const [own, other] = q.tokenIs0 ? [amount0, amount1] : [amount1, amount0];
    const holder = q.position ? await positionHolder(rpc, q.position) : undefined;
    saveStatus(db, p.id, {
      checkedAt: now,
      ...(holder !== undefined ? { holder } : {}),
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
