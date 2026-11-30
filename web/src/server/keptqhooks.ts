// Sigil Kept and QHooks: every token launched on QHooks gets a Kept page, marked
// "Launched on QHooks" with the wallet that launched it, and the rules its pool
// hook enforces, read from the chain by Sigil.
//
// QHooks publishes its launches (https://qhooks.com/api/v1/launches). A row from
// that feed is only a lead: Sigil marks a token as launched on QHooks once the
// row's transaction holds a Launched event from one of QHooks' factories on
// Robinhood Chain, for that pool and that token. The creator comes from that
// event, never from the feed. When the launch has a rules contract, Sigil checks
// that it is a copy of the reviewed QSimpleBlocks code, reads its config and
// checks the config against the contract's own configHash. The rules are set once
// at launch; they are read again every hour all the same. Each launch is written
// as a public record whose leaf joins the hourly seal, like every Kept record.
//
// Names and symbols are typed by the creator. They are cleaned like every
// listing name and rendered as text, never as markup.
//
// SIGIL_KEPT_QHOOKS=off stops the round and hides the marks.

import { decodeAbiParameters, keccak256, toFunctionSelector, type AbiParameter, type Hex } from "viem";
import type { Db } from "./db";
import { addRecord, getToken, isAddress, keptConfig, lookupToken, upsertToken, type KeptRecord } from "./kept";
import { rpcClient, type Rpc } from "./keptchain";

type Fetch = typeof fetch;
type Row = Record<string, unknown>;

export const QHOOKS_CHAIN = "4663";

/** QHooks' launch factories on Robinhood Chain. Each one is also the pool hook of its launches. */
export const QHOOKS_FACTORIES: Record<string, string> = {
  "0x023623568f41c032ec2f4bba368dbafc123160cc": "simple",
  "0xfb5a559886fccba6400cc52905ba3aa4658ba0cc": "next",
  "0x34ac8c4e6ca3d5b70a5321b648d0db9451c060cc": "clean",
  "0xefe39a5632212911fe8e3ddcb07f08e5e220e0cc": "pairs",
  "0x3fcf7693f799da31134970787f9f35578d0f60cc": "multi",
};

/** Launched(bytes32 indexed poolId, address indexed token, address indexed creator, address quote, string name, string symbol, string meta, uint8 style, address blocks, int24 startTick, int24 targetTick, uint256 supply, uint24 fee) */
export const LAUNCHED_TOPIC = "0xb3dfc406bd21f3b0e4aec3411c79b38d392ec20d80835e456b24f42bc0ec245f";

/** The reviewed QSimpleBlocks code. A rules contract counts only as an EIP-1167 copy of it. */
export const RULES_IMPLEMENTATIONS = new Set(["0x0fe8d8fb871f6d949ffe4c3f13d351e1b1ab2e94"]);

const WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73";
const ZERO = "0x0000000000000000000000000000000000000000";

const LAUNCHED_DATA = [
  { type: "address", name: "quote" },
  { type: "string", name: "name" },
  { type: "string", name: "symbol" },
  { type: "string", name: "meta" },
  { type: "uint8", name: "style" },
  { type: "address", name: "blocks" },
  { type: "int24", name: "startTick" },
  { type: "int24", name: "targetTick" },
  { type: "uint256", name: "supply" },
  { type: "uint24", name: "fee" },
] as const;

// What config() returns: the 50-field Config tuple, eight payees and their eight shares (in basis points).
const CONFIG_FIELDS = "address token, uint32 mask, uint32 openDelay, uint32 guardSeconds, address quote, uint16 snipeBps, uint16 snipeFloorBps, uint32 snipeDecay, uint16 walletCapBps, uint16 maxTradeBps, uint128 maxBuyPerBlock, uint32 maxTradeSeconds, uint32 cooldownSeconds, uint16 exitTopBps, uint16 exitFloorBps, uint32 exitHorizon, address gateToken, uint32 gateSeconds, uint16 sandwichMaxBps, uint16 impactCeilBps, uint16 impactSlope, uint128 gateMin, uint16 stormFloorBps, uint16 stormCeilBps, uint32 stormInterval, uint32 stormDecay, uint16 stormMult, uint16 regularBps, uint16 extendedBps, uint16 overnightBps, uint16 closedBps, uint16 buyTaxBps, uint16 sellTaxBps, uint16 launchTaxBps, uint32 taxDecay, uint16 tier1Bps, uint16 tier2Bps, uint16 burnBps, uint128 tier1, uint128 tier2, uint16 kingShareBps, uint32 kingRound, uint16 clockShareBps, uint32 clockTimer, uint16 buybackShareBps, uint32 buybackCooldown, uint16 buybackSlipBps, uint16 referralShareBps, uint128 clockMinBuy, uint128 buybackMax";
const CONFIG_OUT: AbiParameter[] = [
  { type: "tuple", name: "c", components: CONFIG_FIELDS.split(", ").map((f) => ({ type: f.split(" ")[0], name: f.split(" ")[1] })) },
  { type: "address[8]", name: "payees" },
  { type: "uint16[8]", name: "shares" },
];
const CONFIG_CALL = toFunctionSelector("config()");
const HASH_CALL = toFunctionSelector("configHash()");

export const qhooksConfig = {
  get on(): boolean {
    const t = process.env.SIGIL_KEPT_QHOOKS?.trim().toLowerCase();
    return !(t === "off" || t === "0" || t === "false" || t === "no");
  },
  get feedUrl(): string {
    const t = process.env.SIGIL_KEPT_QHOOKS_URL?.trim().replace(/\/$/, "") ?? "";
    if (/^https:\/\/[^\s]+$/.test(t) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/[^\s]*)?$/.test(t)) return t;
    return "https://qhooks.com/api/v1";
  },
};

// ---------------------------------------------------------------- table

export function trackQhooks(db: Db): void {
  db.exec(`
    -- One row per QHooks pool whose Launched event Sigil found in the launch transaction.
    CREATE TABLE IF NOT EXISTS kept_launches (
      pool_id TEXT PRIMARY KEY,
      token TEXT NOT NULL,
      creator TEXT NOT NULL,
      factory TEXT NOT NULL,
      quote TEXT NOT NULL,
      rules TEXT,
      tx TEXT NOT NULL,
      block INTEGER NOT NULL,
      launched_at INTEGER NOT NULL,
      found_at INTEGER NOT NULL,
      rules_state TEXT,
      rules_config TEXT,
      rules_hash TEXT,
      rules_block INTEGER,
      rules_at INTEGER,
      rules_error TEXT,
      record_id TEXT
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS kept_launches_by_token ON kept_launches (token, launched_at);

    -- QHooks' own stored check of a launched token (QProof), read once an hour, shown as theirs.
    CREATE TABLE IF NOT EXISTS kept_qproof (
      token TEXT PRIMARY KEY,
      body TEXT NOT NULL,
      fetched_at INTEGER NOT NULL
    ) WITHOUT ROWID;
  `);
}

export type RulesState = "none" | "read" | "unknown_code" | "hash_mismatch" | "changed" | "error";

export interface RulesConfig {
  mask: number;
  quote: string;
  fields: Record<string, string>;
  payees: { wallet: string; bps: number }[];
}

export interface QhooksLaunch {
  poolId: string;
  token: string;
  creator: string;
  factory: string;
  quote: string;
  rules: string | null;
  tx: string;
  block: number;
  launchedAt: number;
  foundAt: number;
  rulesState: RulesState | null;
  rulesConfig: RulesConfig | null;
  rulesHash: string | null;
  rulesBlock: number | null;
  rulesAt: number | null;
  rulesError: string | null;
  recordId: string | null;
}

function toLaunch(r: Row): QhooksLaunch {
  let config: RulesConfig | null = null;
  try {
    config = r.rules_config ? (JSON.parse(String(r.rules_config)) as RulesConfig) : null;
  } catch {
    config = null;
  }
  const n = (v: unknown) => (v == null ? null : Number(v));
  const s = (v: unknown) => (v == null ? null : String(v));
  return {
    poolId: String(r.pool_id),
    token: String(r.token),
    creator: String(r.creator),
    factory: String(r.factory),
    quote: String(r.quote),
    rules: s(r.rules),
    tx: String(r.tx),
    block: Number(r.block),
    launchedAt: Number(r.launched_at),
    foundAt: Number(r.found_at),
    rulesState: s(r.rules_state) as RulesState | null,
    rulesConfig: config,
    rulesHash: s(r.rules_hash),
    rulesBlock: n(r.rules_block),
    rulesAt: n(r.rules_at),
    rulesError: s(r.rules_error),
    recordId: s(r.record_id),
  };
}

/** A token's QHooks launches, first pool first (a multi-pool launch has one per pool), or none. */
export function launchesOf(db: Db, token: string): QhooksLaunch[] {
  if (!qhooksConfig.on || !isAddress(token)) return [];
  return (db.prepare("SELECT * FROM kept_launches WHERE token = ? ORDER BY launched_at, pool_id").all(token.toLowerCase()) as Row[]).map(toLaunch);
}

export function isQhooksLaunch(db: Db, token: string): boolean {
  return launchesOf(db, token).length > 0;
}

// ---------------------------------------------------------------- the feed

export interface FeedLaunch {
  chainId: string;
  poolId: string;
  token: string;
  creator: string;
  factory: string;
  tx: string;
  name: string;
  symbol: string;
  launchedAt: number;
}

const word = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : "");

/** Every Robinhood Chain row of QHooks' launch feed, walking the pages to the end (at most maxPages). */
export async function readFeed(f: Fetch = fetch, maxPages = 25): Promise<FeedLaunch[]> {
  const out: FeedLaunch[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    const url = `${qhooksConfig.feedUrl}/launches?chain=${QHOOKS_CHAIN}&since=0&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const res = await f(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`The QHooks feed answered ${res.status}.`);
    const body = (await res.json()) as Row;
    for (const r of Array.isArray(body.launches) ? (body.launches as Row[]) : []) {
      const row: FeedLaunch = {
        chainId: String(r.chainId ?? ""),
        poolId: word(r.poolId),
        token: word(r.token),
        creator: word(r.creator),
        factory: word(r.factory),
        tx: word(r.tx),
        name: typeof r.name === "string" ? r.name : "",
        symbol: typeof r.symbol === "string" ? r.symbol : "",
        launchedAt: Number(r.launchedAt) || 0,
      };
      if (row.chainId !== QHOOKS_CHAIN || !/^0x[0-9a-f]{64}$/.test(row.poolId) || !/^0x[0-9a-f]{64}$/.test(row.tx) || !isAddress(row.token)) continue;
      out.push(row);
    }
    cursor = typeof body.nextCursor === "string" && body.nextCursor ? body.nextCursor : null;
    if (!cursor) break;
  }
  return out;
}

// ---------------------------------------------------------------- the proof of a launch

interface ReceiptLog {
  address: string;
  topics: string[];
  data: string;
  logIndex: string;
  removed?: boolean;
}

const topicAddress = (t: string | undefined) => (t && /^0x0{24}[0-9a-f]{40}$/i.test(t) ? `0x${t.slice(-40).toLowerCase()}` : null);

export interface ProvenLaunch {
  poolId: string;
  token: string;
  creator: string;
  factory: string;
  quote: string;
  rules: string | null;
  tx: string;
  block: number;
  name: string;
  symbol: string;
}

/**
 * Finds the Launched event for this pool and token in the transaction, emitted by one of QHooks' factories,
 * in a transaction that succeeded. Returns what the event says, or null when the transaction holds no such event.
 */
export async function proveLaunch(rpc: Rpc, lead: { tx: string; poolId: string; token: string }): Promise<ProvenLaunch | null> {
  const receipt = await rpc.call<{ status?: string; blockNumber?: string; logs?: ReceiptLog[] } | null>("eth_getTransactionReceipt", [lead.tx]);
  if (!receipt || receipt.status !== "0x1" || !Array.isArray(receipt.logs)) return null;
  for (const log of receipt.logs) {
    const factory = word(log.address);
    if (log.removed || !QHOOKS_FACTORIES[factory]) continue;
    const t = (log.topics ?? []).map(word);
    if (t[0] !== LAUNCHED_TOPIC || t[1] !== lead.poolId || topicAddress(t[2]) !== lead.token) continue;
    const creator = topicAddress(t[3]);
    if (!creator) continue;
    let data;
    try {
      data = decodeAbiParameters(LAUNCHED_DATA, log.data as Hex);
    } catch {
      continue;
    }
    const blocks = data[5].toLowerCase();
    return {
      poolId: lead.poolId,
      token: lead.token,
      creator,
      factory,
      quote: data[0].toLowerCase(),
      rules: blocks === ZERO ? null : blocks,
      tx: lead.tx,
      block: Number(BigInt(receipt.blockNumber ?? "0x0")),
      name: data[1],
      symbol: data[2],
    };
  }
  return null;
}

// ---------------------------------------------------------------- the rules

/** The implementation an EIP-1167 minimal proxy points to, or null for any other code. */
export function cloneTarget(code: string): string | null {
  const m = /^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/i.exec(code ?? "");
  return m ? `0x${m[1].toLowerCase()}` : null;
}

/** Reads a rules contract: its code, its config and the config's hash. */
export async function readRules(rpc: Rpc, rules: string): Promise<{ state: RulesState; config?: RulesConfig; hash?: string; block: number; error?: string }> {
  const block = Number(BigInt(await rpc.call<string>("eth_blockNumber", [])));
  const code = await rpc.call<string>("eth_getCode", [rules, "latest"]);
  const target = cloneTarget(code);
  if (!target || !RULES_IMPLEMENTATIONS.has(target)) return { state: "unknown_code", block };
  const raw = await rpc.call<Hex>("eth_call", [{ to: rules, data: CONFIG_CALL }, "latest"]);
  const hash = (await rpc.call<string>("eth_call", [{ to: rules, data: HASH_CALL }, "latest"])).toLowerCase();
  if (keccak256(raw).toLowerCase() !== hash) return { state: "hash_mismatch", hash, block };
  const [c, payees, shares] = decodeAbiParameters(CONFIG_OUT, raw) as unknown as [Record<string, unknown> & { mask: number; quote: string }, string[], number[]];
  const fields: Record<string, string> = {};
  for (const [k, v] of Object.entries(c)) fields[k] = typeof v === "string" ? v.toLowerCase() : String(v);
  const config: RulesConfig = {
    mask: Number(c.mask),
    quote: c.quote.toLowerCase(),
    fields,
    payees: payees.map((w, i) => ({ wallet: w.toLowerCase(), bps: Number(shares[i]) })).filter((p) => p.wallet !== ZERO && p.bps > 0),
  };
  return { state: "read", config, hash, block };
}

// ---------------------------------------------------------------- what the rules say, in words

export interface RuleLine {
  id: string;
  title: string;
  text: string;
  /** A wallet or contract the line names, linked on the page. */
  address?: string;
}

const pct = (bps: string | number) => {
  const n = Number(bps) / 100;
  return `${Number.isInteger(n) ? n : n.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")}%`;
};

export function duration(seconds: string | number): string {
  const s = Number(seconds);
  const unit = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  if (s < 120) return unit(s, "second");
  if (s < 2 * 3600) return unit(Math.round(s / 60), "minute");
  if (s < 2 * 86400) return unit(Math.round(s / 3600), "hour");
  return unit(Math.round(s / 86400), "day");
}

/** An amount of the quote token: ETH when the quote is WETH, else plain units of 18 decimals. */
function amount(wei: string, quote: string): string {
  const v = Number(BigInt(wei)) / 1e18;
  const n = v >= 1 ? v.toLocaleString("en-US", { maximumFractionDigits: 2 }) : v.toPrecision(3).replace(/0+$/, "").replace(/\.$/, "");
  return quote === WETH ? `${n} ETH` : `${n} of the quote token`;
}

const on = (mask: number, bit: number) => (mask & (1 << bit)) !== 0;

/** One line per rule the contract has switched on, in the order of its bits. */
export function ruleLines(config: RulesConfig, symbol: string): RuleLine[] {
  const c = config.fields;
  const m = config.mask;
  const q = config.quote;
  const out: RuleLine[] = [];
  const guard = duration(c.guardSeconds);
  if (on(m, 0)) out.push({ id: "openDelay", title: "Opening delay", text: `Trading opens ${duration(c.openDelay)} after launch.` });
  if (on(m, 1)) {
    const floor = Number(c.snipeFloorBps) ? ` down to ${pct(c.snipeFloorBps)}` : "";
    const cap = BigInt(c.maxBuyPerBlock) > 0n ? ` All buys in one block share a cap of ${amount(c.maxBuyPerBlock, q)}.` : "";
    out.push({ id: "antiSnipe", title: "Anti-snipe", text: `For the first ${guard}, early buys pay a charge that starts at ${pct(c.snipeBps)} and falls over ${duration(c.snipeDecay)}${floor}.${cap}` });
  }
  if (on(m, 2)) out.push({ id: "walletCap", title: "Wallet cap", text: `For the first ${guard}, no wallet can buy more than ${pct(c.walletCapBps)} of the supply.` });
  if (on(m, 3)) out.push({ id: "maxTrade", title: "Largest trade", text: `For the first ${duration(c.maxTradeSeconds)}, no single buy or sell can be larger than ${pct(c.maxTradeBps)} of the supply.` });
  if (on(m, 4)) out.push({ id: "cooldown", title: "Buy cooldown", text: `For the first ${guard}, a wallet waits ${duration(c.cooldownSeconds)} between buys.` });
  if (on(m, 5)) out.push({ id: "holderGate", title: "Holders first", text: `For the first ${duration(c.gateSeconds)}, only wallets holding the gate token can buy. Selling is never gated.`, address: c.gateToken });
  if (on(m, 6)) out.push({ id: "exitClock", title: "Exit clock", text: `Selling soon after buying costs up to ${pct(c.exitTopBps)}, falling to ${pct(c.exitFloorBps)} over ${duration(c.exitHorizon)}.` });
  if (on(m, 7)) out.push({ id: "sandwich", title: "Sandwich charge", text: `A trade that reverses the price move of its block pays an extra charge of up to ${pct(c.sandwichMaxBps)}.` });
  if (on(m, 8)) out.push({ id: "impactFee", title: "Impact charge", text: `A trade that pushes the price further within its block pays an extra charge of up to ${pct(c.impactCeilBps)}.` });
  if (on(m, 9)) out.push({ id: "stormFee", title: "Volatility charge", text: `A charge that rises with volatility, between ${pct(c.stormFloorBps)} and ${pct(c.stormCeilBps)}.` });
  if (on(m, 10))
    out.push({
      id: "sessionFee",
      title: "Market hours charge",
      text: `The charge follows the US market session, ${pct(c.regularBps)} in regular hours, ${pct(c.extendedBps)} in extended hours, ${pct(c.overnightBps)} overnight and ${pct(c.closedBps)} when closed.`,
    });
  if (on(m, 11)) {
    const start = Number(c.launchTaxBps) ? ` It starts at ${pct(c.launchTaxBps)} at launch and comes down over ${duration(c.taxDecay)}.` : "";
    out.push({ id: "tax", title: "Trading charge", text: `Buys pay ${pct(c.buyTaxBps)} and sells pay ${pct(c.sellTaxBps)} to the pool hook. Plain transfers pay nothing.${start}` });
  }
  if (on(m, 12)) out.push({ id: "sizeTiers", title: "Size tiers", text: `Larger buys pay an extra ${pct(c.tier1Bps)} above ${amount(c.tier1, q)} and ${pct(c.tier2Bps)} above ${amount(c.tier2, q)}.` });
  if (on(m, 13)) out.push({ id: "autoBurn", title: "Auto burn", text: `${pct(c.burnBps)} of every buy of ${symbol} is sent to the dead address.` });
  if (on(m, 14)) out.push({ id: "king", title: "Biggest buy pot", text: `${pct(c.kingShareBps)} of the charges fund a pot for the largest buy of each ${duration(c.kingRound)} round.` });
  if (on(m, 15)) out.push({ id: "clockPot", title: "Last buyer pot", text: `${pct(c.clockShareBps)} of the charges fund a pot for the last buyer of at least ${amount(c.clockMinBuy, q)} when a ${duration(c.clockTimer)} timer runs out.` });
  if (on(m, 16)) out.push({ id: "buyback", title: "Buy and burn", text: `${pct(c.buybackShareBps)} of the charges fund buying ${symbol} back and burning it. Anyone can start a buyback, at most once every ${duration(c.buybackCooldown)}.` });
  if (on(m, 17)) out.push({ id: "referrals", title: "Referrals", text: `${pct(c.referralShareBps)} of the charges go to whoever referred the trade.` });
  if (on(m, 18)) out.push({ id: "points", title: "Points", text: "Traders collect points by volume. Points alone promise no payout." });
  return out;
}

// ---------------------------------------------------------------- the QHooks check (QProof)

export interface QhooksCheck {
  /** "ready" with a stored report, "not_checked" when QHooks has none yet. */
  state: "ready" | "not_checked";
  label: string | null;
  level: string | null;
  reason: string | null;
  checkedAt: string | null;
  stale: boolean;
  /** Checks QHooks did not read in this report. They stay unknown, never a pass. */
  notRead: number;
  report: string | null;
  fetchedAt: number;
}

const text = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim().slice(0, max) || null : null);

/** The parts of a stored QProof report the page shows. Anything missing stays missing. */
export function parseCheck(body: Row, fetchedAt: number): QhooksCheck | null {
  const state = body.state === "ready" ? "ready" : body.state === "not_checked" ? "not_checked" : null;
  if (!state) return null;
  const verdict = (body.verdict ?? {}) as Row;
  const links = (body.links ?? {}) as Row;
  const report = typeof links.report === "string" && /^https:\/\/qhooks\.com\/proof\/robinhood\/0x[0-9a-f]{40}$/i.test(links.report) ? links.report : null;
  const checkedAt = typeof body.checkedAt === "string" && Number.isFinite(Date.parse(body.checkedAt)) ? body.checkedAt : null;
  return {
    state,
    label: state === "ready" ? text(verdict.label, 40) : null,
    level: state === "ready" ? text(verdict.level, 20) : null,
    reason: state === "ready" ? text(verdict.reason, 300) : null,
    checkedAt,
    stale: body.stale === true,
    notRead: Array.isArray(body.notChecked) ? body.notChecked.length : 0,
    report,
    fetchedAt,
  };
}

export function qhooksCheckOf(db: Db, token: string): QhooksCheck | null {
  if (!qhooksConfig.on || !isAddress(token)) return null;
  const r = db.prepare("SELECT body, fetched_at FROM kept_qproof WHERE token = ?").get(token.toLowerCase()) as Row | undefined;
  if (!r) return null;
  try {
    return parseCheck(JSON.parse(String(r.body)) as Row, Number(r.fetched_at));
  } catch {
    return null;
  }
}

/** Reads QHooks' stored report for a token: the free read that never starts a scan (cached_only=1). */
export async function readCheck(f: Fetch, token: string): Promise<Row | null> {
  const base = qhooksConfig.feedUrl.replace(/\/api\/v1$/, "");
  const res = await f(`${base}/api/qproof/latest?chain=robinhood&address=${token}&cached_only=1`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) return null;
  const body = (await res.json()) as Row;
  return parseCheck(body, 0) ? body : null;
}

// ---------------------------------------------------------------- the round

let running = false;
/** Feed rows whose transaction held no matching event, asked again after six hours (pool id to when). */
const notFound = new Map<string, number>();
const ROUND_MS = 5 * 60_000;
const RULES_EVERY_MS = 60 * 60_000;

export interface QhooksDeps {
  fetch?: Fetch;
  rpc?: Rpc;
  nowMs?: number;
  force?: boolean;
  /** Launch transactions proved in one round at most. */
  maxProofs?: number;
}

function meta(db: Db, key: string): string | null {
  const r = db.prepare("SELECT value FROM kept_meta WHERE key = ?").get(key) as Row | undefined;
  return r ? String(r.value) : null;
}

function setMeta(db: Db, key: string, value: string): void {
  db.prepare("INSERT INTO kept_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
}

function launchRecord(db: Db, l: QhooksLaunch, nowMs: number): KeptRecord {
  return addRecord(
    db,
    l.token,
    "launch",
    l.poolId,
    {
      type: "qhooks-launch",
      chainId: Number(QHOOKS_CHAIN),
      token: l.token,
      poolId: l.poolId,
      factory: l.factory,
      creator: l.creator,
      tx: l.tx,
      block: l.block,
      rules: l.rules,
      rulesState: l.rulesState,
      configHash: l.rulesHash,
      mask: l.rulesConfig?.mask ?? null,
      readAtBlock: l.rulesBlock,
    },
    nowMs,
  );
}

/**
 * Every five minutes: new rows of the QHooks feed proved against their launch transactions, each new launch
 * given a token page and a sealed record; then the rules of every launch read again once an hour.
 */
export async function qhooksTick(db: Db, deps: QhooksDeps = {}): Promise<string | null> {
  if (!qhooksConfig.on || !keptConfig.on || running) return null;
  const nowMs = deps.nowMs ?? Date.now();
  const last = Number(meta(db, "qhooks_at") ?? 0);
  if (!deps.force && nowMs - last < ROUND_MS - 10_000) return null;
  running = true;
  setMeta(db, "qhooks_at", String(nowMs));
  const rpc = deps.rpc ?? rpcClient(keptConfig.rpc);
  const f = deps.fetch ?? fetch;
  let proved = 0;
  let refused = 0;
  let reread = 0;
  try {
    // New launches.
    const feed = await readFeed(f);
    const known = new Set((db.prepare("SELECT pool_id FROM kept_launches").all() as Row[]).map((r) => String(r.pool_id)));
    const fresh = feed.filter((r) => !known.has(r.poolId) && QHOOKS_FACTORIES[r.factory] && (notFound.get(r.poolId) ?? 0) < nowMs - 6 * 3_600_000);
    for (const lead of fresh.slice(0, deps.maxProofs ?? 50)) {
      let p: ProvenLaunch | null;
      try {
        p = await proveLaunch(rpc, lead);
      } catch {
        continue; // the node failed; the next round tries again
      }
      if (!p) {
        notFound.set(lead.poolId, nowMs);
        refused++;
        continue;
      }
      const launchedAt = lead.launchedAt ? lead.launchedAt * 1000 : nowMs;
      db.prepare(
        `INSERT OR IGNORE INTO kept_launches (pool_id, token, creator, factory, quote, rules, tx, block, launched_at, found_at, rules_state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(p.poolId, p.token, p.creator, p.factory, p.quote, p.rules, p.tx, p.block, launchedAt, nowMs, p.rules ? null : "none");
      // The token's page: from the market listing when it has a pool there, else from the launch itself.
      if (!getToken(db, p.token)) {
        const listed = await lookupToken(db, p.token, f, nowMs).catch(() => null);
        if (!listed) upsertToken(db, { address: p.token, name: p.name || lead.name, symbol: p.symbol || lead.symbol, liquidityUsd: 0, volumeUsd: 0, pools: 0, links: [] }, new Date(nowMs).toISOString());
      }
      proved++;
    }

    // Rules: read when new, then once an hour.
    const due = (db.prepare("SELECT * FROM kept_launches WHERE rules IS NOT NULL AND (rules_at IS NULL OR rules_at < ?) ORDER BY rules_at IS NOT NULL, rules_at LIMIT 100").all(nowMs - RULES_EVERY_MS + 60_000) as Row[]).map(toLaunch);
    for (const l of due) {
      try {
        const r = await readRules(rpc, l.rules!);
        // Set once at launch: a different hash from the one first read would mean the rules moved.
        const state: RulesState = r.state === "read" && l.rulesHash && l.rulesState === "read" && r.hash !== l.rulesHash ? "changed" : r.state;
        db.prepare("UPDATE kept_launches SET rules_state = ?, rules_config = COALESCE(?, rules_config), rules_hash = COALESCE(rules_hash, ?), rules_block = ?, rules_at = ?, rules_error = NULL WHERE pool_id = ?").run(
          state,
          state === "read" && r.config ? JSON.stringify(r.config) : null,
          r.hash ?? null,
          r.block,
          nowMs,
          l.poolId,
        );
      } catch (err) {
        db.prepare("UPDATE kept_launches SET rules_state = COALESCE(rules_state, 'error'), rules_error = ?, rules_at = ? WHERE pool_id = ?").run((err as Error).message.slice(0, 200), nowMs, l.poolId);
      }
      reread++;
    }

    // QHooks' own check of each launched token, once an hour.
    const checks = db.prepare("SELECT DISTINCT token FROM kept_launches WHERE token NOT IN (SELECT token FROM kept_qproof WHERE fetched_at >= ?) LIMIT 100").all(nowMs - RULES_EVERY_MS + 60_000) as Row[];
    for (const { token } of checks) {
      const body = await readCheck(f, String(token)).catch(() => null);
      if (!body) continue;
      const keep = { state: body.state, verdict: body.verdict, checkedAt: body.checkedAt, stale: body.stale, notChecked: body.notChecked, links: body.links };
      db.prepare("INSERT INTO kept_qproof (token, body, fetched_at) VALUES (?, ?, ?) ON CONFLICT (token) DO UPDATE SET body = excluded.body, fetched_at = excluded.fetched_at").run(String(token), JSON.stringify(keep), nowMs);
    }

    // A sealed record for each launch once its rules are read (or it has none).
    const unrecorded = (db.prepare("SELECT * FROM kept_launches WHERE record_id IS NULL AND rules_state IN ('none', 'read')").all() as Row[]).map(toLaunch);
    for (const l of unrecorded) {
      const rec = launchRecord(db, l, nowMs);
      db.prepare("UPDATE kept_launches SET record_id = ? WHERE pool_id = ?").run(rec.id, l.poolId);
    }
  } finally {
    running = false;
  }
  const summary = `qhooks: ${proved} launches proved${refused ? `, ${refused} not found in their transaction` : ""}, ${reread} rules read`;
  setMeta(db, "qhooks_result", summary);
  return summary;
}
