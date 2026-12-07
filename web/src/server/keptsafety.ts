// Sigil Kept v3: the checks anyone can run on any listed token, verified or not.
//
// Sell test: Kept places KeptProbe's code at an unused address inside a read-only eth_call, gives it a little
// ETH there, and has it buy the token on its own pool, pass half to another wallet and sell the rest back.
// Nothing is sent on chain. The answer: whether a holder can sell, what the token keeps on a buy, a transfer
// and a sell, and what a round trip costs in all (the pool's fee included).
// Contract X-ray: the token's code itself, read from the chain. Whether it can be swapped for other code (a
// proxy), which owner powers it has (minting, changing taxes, blocking wallets, pausing trading, limits),
// whether its owner gave them up, and how many other tokens on the chain run the very same code.

import { decodeAbiParameters, decodeFunctionResult, encodeFunctionData, keccak256, toFunctionSelector } from "viem";
import type { Db } from "./db";
import { getMeta, isAddress, keptConfig, setMeta, v4PoolManager } from "./kept";
import { blockAtTime, headBlock, readLogs, rpcClient, type Rpc } from "./keptchain";
import { cloneTarget } from "./keptqhooks";
import { PROBE_ABI, PROBE_CODE } from "./keptcontracts";

type Row = Record<string, unknown>;
type Fetch = typeof fetch;

export const WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73";
export const NATIVE = "0x0000000000000000000000000000000000000000";
/** Where the probe's code is placed in the simulation: an address nobody holds a key for. */
export const PROBE_AT = "0x4b6570745072006f62650000000000000000beef";
/** The simulated holder that sends the test (tx.origin). */
export const PROBE_FROM = "0x00000000000000000000000000000000000a11ce";
/** What the probe buys with: a thousandth of an ETH, small enough not to move a small pool much. */
export const PROBE_ETH = 10n ** 15n;
/** How long a check's answer is shown before it is read again. */
export const SCAN_TTL_MS = 6 * 3_600_000;
const INITIALIZE = "0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438";

export function trackKeptSafety(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS kept_scans (
      address TEXT NOT NULL,
      kind TEXT NOT NULL,
      result TEXT NOT NULL,
      ok INTEGER NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (address, kind)
    );
    CREATE TABLE IF NOT EXISTS kept_codes (
      address TEXT PRIMARY KEY,
      code_hash TEXT NOT NULL,
      size INTEGER NOT NULL,
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS kept_codes_hash ON kept_codes (code_hash);
  `);
}

export type ScanKind = "sell" | "xray" | "insiders";

export function saveScan(db: Db, address: string, kind: ScanKind, result: object, ok: boolean, at = Date.now()): void {
  db.prepare("INSERT OR REPLACE INTO kept_scans (address, kind, result, ok, at) VALUES (?, ?, ?, ?, ?)").run(address.toLowerCase(), kind, JSON.stringify(result), ok ? 1 : 0, at);
}

export function scanOf<T>(db: Db, address: string, kind: ScanKind): { result: T; ok: boolean; at: number } | null {
  const r = db.prepare("SELECT * FROM kept_scans WHERE address = ? AND kind = ?").get(address.toLowerCase(), kind) as Row | undefined;
  if (!r) return null;
  try {
    return { result: JSON.parse(String(r.result)) as T, ok: Number(r.ok) === 1, at: Number(r.at) };
  } catch {
    return null;
  }
}

export interface SafetyDeps {
  rpc?: Rpc;
  fetch?: Fetch;
  now?: number;
}

const rpcOf = (deps: SafetyDeps) => deps.rpc ?? rpcClient(keptConfig.rpc, { fetch: deps.fetch });

// ---------------------------------------------------------------- the pool a sell test runs on

export interface Venue {
  kind: 2 | 3 | 4;
  /** The v2 pair, the v3 pool, or the v4 PoolManager. */
  pool: string;
  /** The v4 pool's id; the pool's address otherwise. */
  pair: string;
  quote: "ETH" | "WETH";
  liquidityUsd: number;
  key?: { c0: string; c1: string; fee: number; tickSpacing: number; hooks: string };
}

/** The token's deepest Uniswap pool against ETH or WETH, from DexScreener. */
export async function findVenue(address: string, f: Fetch = fetch): Promise<(Venue & { createdAt: number | null }) | null> {
  const res = await f(`${keptConfig.dexUrl}/tokens/v1/robinhood/${address}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`DexScreener answered ${res.status}`);
  const pairs = (await res.json()) as Row[];
  let best: (Venue & { createdAt: number | null }) | null = null;
  for (const p of Array.isArray(pairs) ? pairs : []) {
    const base = String((p.baseToken as Row | undefined)?.address ?? "").toLowerCase();
    const quote = String((p.quoteToken as Row | undefined)?.address ?? "").toLowerCase();
    if (base !== address.toLowerCase() || String(p.dexId) !== "uniswap") continue;
    if (quote !== WETH && quote !== NATIVE) continue;
    const labels = Array.isArray(p.labels) ? p.labels.map(String) : [];
    const kind = labels.includes("v4") ? 4 : labels.includes("v3") ? 3 : labels.includes("v2") ? 2 : null;
    if (!kind) continue;
    const pair = String(p.pairAddress ?? "").toLowerCase();
    if (kind === 4 ? !/^0x[0-9a-f]{64}$/.test(pair) : !isAddress(pair)) continue;
    const liquidityUsd = Number((p.liquidity as Row | undefined)?.usd) || 0;
    if (best && best.liquidityUsd >= liquidityUsd) continue;
    const created = Number(p.pairCreatedAt);
    best = { kind, pool: kind === 4 ? v4PoolManager() : pair, pair, quote: quote === NATIVE ? "ETH" : "WETH", liquidityUsd, createdAt: Number.isFinite(created) && created > 0 ? created : null };
  }
  return best;
}

/** A v4 pool's key, from the PoolManager's Initialize event for its id (kept once found). */
export async function v4KeyOf(db: Db, rpc: Rpc, poolId: string, createdAt: number | null): Promise<Venue["key"] | null> {
  const cached = getMeta(db, `v4key:${poolId}`);
  if (cached) return JSON.parse(cached);
  const head = await headBlock(rpc);
  const times = new Map<number, number>();
  const around = createdAt ? await blockAtTime(rpc, createdAt, head, times) : head;
  let key: Venue["key"] | null = null;
  for (const [from, to] of [
    [around - 50_000, around + 50_000],
    [around - 2_000_000, around + 2_000_000],
    [0, head],
  ]) {
    await readLogs(rpc, v4PoolManager(), [[INITIALIZE, poolId]], Math.max(0, from), Math.min(head, to), (logs) => {
      const l = logs[0];
      if (!l || key) return;
      const [fee, tickSpacing, hooks] = decodeAbiParameters([{ type: "uint24" }, { type: "int24" }, { type: "address" }], l.data as `0x${string}`);
      key = { c0: `0x${l.topics[2].slice(-40)}`.toLowerCase(), c1: `0x${l.topics[3].slice(-40)}`.toLowerCase(), fee: Number(fee), tickSpacing: Number(tickSpacing), hooks: String(hooks).toLowerCase() };
    });
    if (key) break;
  }
  if (key) setMeta(db, `v4key:${poolId}`, JSON.stringify(key));
  return key;
}

// ---------------------------------------------------------------- the sell test

export interface SellTest {
  /** "sold": every step went through; otherwise the step that failed. */
  outcome: "sold" | "buy_failed" | "nothing_bought" | "transfer_failed" | "sell_failed" | "no_pool";
  venue: Pick<Venue, "kind" | "pair" | "quote" | "liquidityUsd"> | null;
  /** Shares from 0 to 1 the token kept for itself; null when that step did not run. */
  buyTax: number | null;
  transferTax: number | null;
  sellTax: number | null;
  /** What a buy and a sell of the same tokens cost in all: taxes, the pool's fee and price impact. */
  roundTripLoss: number | null;
  reason: string | null;
  at: number;
}

const ratio = (part: bigint, whole: bigint) => (whole > 0n ? Number((part * 1_000_000n) / whole) / 1_000_000 : 0);
const lossOf = (got: bigint, sent: bigint) => (sent > 0n ? Math.max(0, 1 - ratio(got, sent)) : null);

/** Error(string), a panic, or a custom error's selector, in words. */
export function revertText(data: string): string | null {
  if (!data || data === "0x") return null;
  try {
    if (data.startsWith("0x08c379a0")) return String(decodeAbiParameters([{ type: "string" }], `0x${data.slice(10)}`)[0]).slice(0, 200);
    if (data.startsWith("0x4e487b71")) return `Panic ${BigInt(`0x${data.slice(10)}`).toString()}`;
  } catch {
    // fall through to the selector
  }
  return `Reverted with error ${data.slice(0, 10)}`;
}

export async function sellTest(db: Db, address: string, deps: SafetyDeps = {}): Promise<SellTest> {
  const token = address.toLowerCase();
  const now = deps.now ?? Date.now();
  const rpc = rpcOf(deps);
  const found = await findVenue(token, deps.fetch ?? fetch);
  const none = (outcome: SellTest["outcome"], reason: string | null, venue: SellTest["venue"] = null): SellTest => ({ outcome, venue, buyTax: null, transferTax: null, sellTax: null, roundTripLoss: null, reason, at: now });
  if (!found) {
    const r = none("no_pool", "No Uniswap pool against ETH or WETH to test on.");
    saveScan(db, token, "sell", r, false, now);
    return r;
  }
  const venue: Venue = { ...found };
  if (venue.kind === 4) {
    const key = await v4KeyOf(db, rpc, venue.pair, found.createdAt);
    if (!key || (key.c0 !== token && key.c1 !== token)) {
      const r = none("no_pool", "The pool's key could not be read from the chain.");
      saveScan(db, token, "sell", r, false, now);
      return r;
    }
    venue.key = key;
  }
  const k = venue.key ?? { c0: NATIVE, c1: NATIVE, fee: 0, tickSpacing: 0, hooks: NATIVE };
  const data = encodeFunctionData({
    abi: PROBE_ABI,
    functionName: "probe",
    args: [
      {
        kind: venue.kind,
        pool: venue.pool as `0x${string}`,
        token: token as `0x${string}`,
        weth: (venue.quote === "WETH" ? WETH : NATIVE) as `0x${string}`,
        ethIn: PROBE_ETH,
        c0: k.c0 as `0x${string}`,
        c1: k.c1 as `0x${string}`,
        fee: k.fee,
        tickSpacing: k.tickSpacing,
        hooks: k.hooks as `0x${string}`,
      },
    ],
  });
  const raw = await rpc.call<string>("eth_call", [
    { from: PROBE_FROM, to: PROBE_AT, data, gas: "0x1c9c380" },
    "latest",
    { [PROBE_AT]: { code: PROBE_CODE, balance: "0x8ac7230489e80000" } },
  ]);
  const r = decodeFunctionResult({ abi: PROBE_ABI, functionName: "probe", data: raw as `0x${string}` }) as {
    stage: number;
    poolSentBuy: bigint;
    bought: bigint;
    transferSent: bigint;
    transferReceived: bigint;
    sellSent: bigint;
    poolGotSell: bigint;
    ethBack: bigint;
    reason: string;
  };
  const shown = { kind: venue.kind, pair: venue.pair, quote: venue.quote, liquidityUsd: venue.liquidityUsd };
  const outcome = (["sold", "buy_failed", "nothing_bought", "transfer_failed", "sell_failed"] as const)[r.stage] ?? "sell_failed";
  // What the sold tokens cost on the way in: their share of the ETH that bought them.
  const costOfSold = r.bought > 0n ? (PROBE_ETH * r.sellSent) / r.bought : 0n;
  const result: SellTest = {
    outcome,
    venue: shown,
    buyTax: r.stage >= 2 || r.stage === 0 ? lossOf(r.bought, r.poolSentBuy) : null,
    transferTax: r.stage === 0 || r.stage === 4 ? lossOf(r.transferReceived, r.transferSent) : null,
    sellTax: r.stage === 0 ? lossOf(r.poolGotSell, r.sellSent) : null,
    roundTripLoss: r.stage === 0 ? lossOf(r.ethBack, costOfSold) : null,
    reason: r.stage === 0 ? null : revertText(String(r.reason)),
    at: now,
  };
  saveScan(db, token, "sell", result, outcome === "sold", now);
  return result;
}

/** The sell test in one line, for the page and the API. */
export function sellLine(t: SellTest): string {
  const pct = (v: number) => `${(v * 100).toLocaleString("en-US", { maximumFractionDigits: v < 0.1 ? 1 : 0 })}%`;
  switch (t.outcome) {
    case "no_pool":
      return "Not tested: there is no Uniswap pool against ETH to test on yet.";
    case "buy_failed":
      return "A test buy did not go through on its pool.";
    case "nothing_bought":
      return "A test buy went through but no tokens arrived.";
    case "transfer_failed":
      return "Bought fine, but the token refused a plain transfer to another wallet.";
    case "sell_failed":
      return "Bought fine, but the test sell was refused: holders may not be able to sell.";
  }
  const taxes = [t.buyTax, t.transferTax, t.sellTax].map((v) => v ?? 0);
  const taxText = taxes.every((v) => v < 0.001) ? "no tax on buys, transfers or sells" : `tax ${pct(taxes[0])} on buys, ${pct(taxes[1])} on transfers, ${pct(taxes[2])} on sells`;
  return `You can sell: ${taxText}. A full round trip costs ${pct(t.roundTripLoss ?? 0)} with the pool's fee and price impact.`;
}

// ---------------------------------------------------------------- the contract X-ray

const sel = (sig: string) => toFunctionSelector(sig).slice(2);

/** Owner powers, by the functions that grant them. */
const POWERS: { key: string; label: string; sigs: string[] }[] = [
  { key: "mint", label: "make new tokens", sigs: ["mint(address,uint256)", "mint(uint256)", "mintTo(address,uint256)", "mintTokens(address,uint256)", "issue(uint256)"] },
  {
    key: "tax",
    label: "change the taxes",
    sigs: [
      "setFee(uint256)",
      "setFees(uint256,uint256)",
      "setTax(uint256)",
      "setTaxes(uint256,uint256)",
      "setBuyTax(uint256)",
      "setSellTax(uint256)",
      "setBuyFee(uint256)",
      "setSellFee(uint256)",
      "updateFees(uint256,uint256)",
      "updateBuyFees(uint256,uint256,uint256)",
      "updateSellFees(uint256,uint256,uint256)",
      "setTaxFeePercent(uint256)",
      "setSwapFee(uint256)",
      "setBuyFees(uint256,uint256)",
      "setSellFees(uint256,uint256)",
    ],
  },
  {
    key: "block",
    label: "block wallets from trading",
    sigs: ["blacklist(address)", "addToBlacklist(address)", "setBlacklist(address,bool)", "blacklistAddress(address,bool)", "setBots(address[])", "addBots(address[])", "setBot(address,bool)", "addBot(address)", "blockBots(address[])", "setBlacklisted(address,bool)", "setIsBot(address,bool)"],
  },
  { key: "pause", label: "pause or switch off trading", sigs: ["pause()", "setTradingEnabled(bool)", "setTrading(bool)", "pauseTrading()", "setPaused(bool)", "toggleTrading()"] },
  { key: "limits", label: "cap how much a wallet may buy or hold", sigs: ["setMaxTxAmount(uint256)", "setMaxWalletSize(uint256)", "setMaxWallet(uint256)", "updateMaxTxnAmount(uint256)", "updateMaxWalletAmount(uint256)", "setMaxTx(uint256)"] },
  { key: "upgrade", label: "replace the token's code", sigs: ["upgradeTo(address)", "upgradeToAndCall(address,bytes)"] },
];
const POWER_SELECTORS = POWERS.map((p) => ({ ...p, sels: new Set(p.sigs.map(sel)) }));
const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const BEACON_SLOT = "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50";
const GONE = new Set(["0x0000000000000000000000000000000000000000", "0x000000000000000000000000000000000000dead"]);

/** Every 4-byte value pushed by PUSH4 in a contract's code: the selectors it dispatches on, and a few others. */
export function selectorsIn(code: string): Set<string> {
  const out = new Set<string>();
  const b = Buffer.from(code.replace(/^0x/, ""), "hex");
  for (let i = 0; i < b.length; i++) {
    const op = b[i];
    if (op === 0x63 && i + 4 < b.length) out.add(b.subarray(i + 1, i + 5).toString("hex"));
    if (op >= 0x60 && op <= 0x7f) i += op - 0x5f; // skip push data
  }
  return out;
}

export interface Xray {
  isContract: boolean;
  /** "fixed", "clone" (a copy of other code that cannot change), or "upgradeable" (the code behind it can be swapped). */
  code: "fixed" | "clone" | "upgradeable" | "none";
  owner: string | null;
  ownerGone: boolean;
  /** Owner powers found in the code, with whether an owner can still use them. */
  powers: { key: string; label: string; live: boolean }[];
  sameCode: { count: number; examples: { address: string; name: string; symbol: string }[] };
  codeHash: string | null;
  at: number;
}

async function slot(rpc: Rpc, at: string, s: string): Promise<string | null> {
  const v = await rpc.call<string>("eth_getStorageAt", [at, s, "latest"]);
  const a = `0x${String(v).slice(-40)}`.toLowerCase();
  return /^0x0+$/.test(a) ? null : a;
}

async function ownerOf(rpc: Rpc, token: string): Promise<string | null> {
  for (const s of ["0x8da5cb5b", "0x893d20e8"]) {
    try {
      const v = await rpc.call<string>("eth_call", [{ to: token, data: s }, "latest"]);
      if (typeof v === "string" && v.length >= 66) return `0x${v.slice(-40)}`.toLowerCase();
    } catch {
      // no such function
    }
  }
  return null;
}

export async function xray(db: Db, address: string, deps: SafetyDeps = {}): Promise<Xray> {
  const token = address.toLowerCase();
  const now = deps.now ?? Date.now();
  const rpc = rpcOf(deps);
  const code = await rpc.call<string>("eth_getCode", [token, "latest"]);
  if (!code || code === "0x") {
    const r: Xray = { isContract: false, code: "none", owner: null, ownerGone: true, powers: [], sameCode: { count: 0, examples: [] }, codeHash: null, at: now };
    saveScan(db, token, "xray", r, false, now);
    return r;
  }
  let logic = code;
  let kind: Xray["code"] = "fixed";
  const clone = cloneTarget(code);
  const impl = clone ? null : ((await slot(rpc, token, IMPL_SLOT)) ?? null);
  const beacon = clone || impl ? null : await slot(rpc, token, BEACON_SLOT);
  if (clone) {
    kind = "clone";
    logic = await rpc.call<string>("eth_getCode", [clone, "latest"]);
  } else if (impl) {
    kind = "upgradeable";
    logic = await rpc.call<string>("eth_getCode", [impl, "latest"]);
  } else if (beacon) {
    kind = "upgradeable";
  }
  const owner = await ownerOf(rpc, token);
  const ownerGone = owner === null || GONE.has(owner);
  const found = selectorsIn(logic);
  const powers = POWER_SELECTORS.filter((p) => [...p.sels].some((s) => found.has(s))).map((p) => ({ key: p.key, label: p.label, live: !ownerGone }));
  if (kind === "upgradeable" && !powers.some((p) => p.key === "upgrade")) powers.push({ key: "upgrade", label: "replace the token's code", live: true });
  const codeHash = keccak256(code as `0x${string}`);
  db.prepare("INSERT OR REPLACE INTO kept_codes (address, code_hash, size, at) VALUES (?, ?, ?, ?)").run(token, codeHash, (code.length - 2) / 2, now);
  const same = db
    .prepare("SELECT kept_codes.address, kept_tokens.name, kept_tokens.symbol FROM kept_codes JOIN kept_tokens ON kept_tokens.address = kept_codes.address WHERE code_hash = ? AND kept_codes.address <> ? ORDER BY kept_tokens.liquidity_usd DESC")
    .all(codeHash, token) as Row[];
  const r: Xray = {
    isContract: true,
    code: kind,
    owner,
    ownerGone,
    powers,
    sameCode: { count: same.length, examples: same.slice(0, 5).map((s) => ({ address: String(s.address), name: String(s.name), symbol: String(s.symbol) })) },
    codeHash,
    at: now,
  };
  saveScan(db, token, "xray", r, !powers.some((p) => p.live), now);
  return r;
}

/** Reads the code of listed tokens Kept has not read yet, a batch at a time, so "same code" can be counted. */
export async function codeTick(db: Db, deps: SafetyDeps & { batch?: number } = {}): Promise<number> {
  const rpc = rpcOf(deps);
  const now = deps.now ?? Date.now();
  const rows = db
    .prepare("SELECT address FROM kept_tokens WHERE listed = 1 AND hidden = 0 AND address NOT IN (SELECT address FROM kept_codes) ORDER BY liquidity_usd DESC LIMIT ?")
    .all(deps.batch ?? 40) as Row[];
  let n = 0;
  for (const row of rows) {
    const address = String(row.address);
    const code = await rpc.call<string>("eth_getCode", [address, "latest"]);
    if (!code || code === "0x") continue;
    db.prepare("INSERT OR REPLACE INTO kept_codes (address, code_hash, size, at) VALUES (?, ?, ?, ?)").run(address, keccak256(code as `0x${string}`), (code.length - 2) / 2, now);
    n++;
  }
  return n;
}

/** The X-ray in one line. */
export function xrayLine(x: Xray): string {
  if (!x.isContract) return "There is no contract at this address.";
  const live = x.powers.filter((p) => p.live);
  const codeText = x.code === "upgradeable" ? "Its code can be replaced by whoever controls it." : x.code === "clone" ? "A fixed copy of another contract's code." : "Its code is fixed.";
  if (live.length) return `${codeText} The owner can still ${live.map((p) => p.label).join(", ")}.`;
  if (x.powers.length) return `${codeText} It has owner powers (${x.powers.map((p) => p.label).join(", ")}), but the owner gave them up.`;
  return `${codeText} No owner powers found: nobody can mint, change taxes or block wallets.`;
}
