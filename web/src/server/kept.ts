// Sigil Kept: an independent public record for tokens on Robinhood Chain.
//
// Every active token is listed by itself from the market listings (GeckoTerminal
// and DexScreener, once an hour). A team can claim its token for free: it proves
// the claim with a file on its own website and the contract address on its
// homepage, then Sigil approves it by hand. A verified token shows the team's
// promises, which are checked against the chain every hour. Every approved
// claim, approved promise and result of a period is a public record whose hash
// joins the hourly seal (seal.ts), so none of them can be changed later.
//
// This file holds the tables, the listing and the records. The claim proof is
// in keptproof.ts, the promises in keptchain.ts, the admin in keptadmin.ts.

import { canonicalJson, hex32, leafHash, randomId } from "@sigil/core";
import { tx, type Db } from "./db";
import { hourOf, HttpError } from "./store";
import { serverConfig } from "./config";

type Row = Record<string, unknown>;
type Fetch = typeof fetch;

export const KEPT_CHAIN_ID = 4663;
export const KEPT_EXPLORER = "https://robinhoodchain.blockscout.com";
/** A token is listed with at least this much liquidity, summed over its pools. */
export const LIST_MIN_USD = 10_000;
export const PAGE_SIZE = 50;

// Not tokens of a project: the chain's own money and its wrapped forms.
const BASE_ASSETS = new Set([
  "0x0000000000000000000000000000000000000000", // ETH, as Uniswap v4 pools name it
  "0x0bd7d308f8e1639fab988df18a8011f41eacad73", // WETH
  "0x5fc5360d0400a0fd4f2af552add042d716f1d168", // USDG, Global Dollar
]);

// Robinhood's tokenized stocks and funds. Most are found by their listing name
// ("NVIDIA • Robinhood Token") or their CoinGecko id (...-robinhood-tokenized-stock);
// this list catches any whose listing does not say so. Add an address here when
// a new one shows up in the list.
const STOCK_TOKENS = new Set([
  "0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec", // NVDA
  "0x117cc2133c37b721f49de2a7a74833232b3b4c0c", // SPY
]);

export function isStockToken(address: string, name: string, coingeckoId?: string | null): boolean {
  return STOCK_TOKENS.has(address.toLowerCase()) || /robinhood token\s*$/i.test(name.trim()) || /robinhood-tokenized-(stock|etf|fund)$/i.test(coingeckoId ?? "");
}

export function isExcluded(address: string, name: string, coingeckoId?: string | null): boolean {
  return BASE_ASSETS.has(address.toLowerCase()) || isStockToken(address, name, coingeckoId);
}

// ---------------------------------------------------------------- settings

function flag(v: string | undefined, fallback: boolean): boolean {
  const t = v?.trim().toLowerCase();
  if (!t) return fallback;
  return t === "on" || t === "1" || t === "true" || t === "yes";
}

/** An https address, or plain http to this machine (tests and local stubs only). */
function baseUrl(v: string | undefined, fallback: string): string {
  const t = v?.trim().replace(/\/$/, "") ?? "";
  if (/^https:\/\/[^\s]+$/.test(t) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/[^\s]*)?$/.test(t)) return t;
  return fallback;
}

export const ROBINHOOD_RPC = "https://rpc.mainnet.chain.robinhood.com";

export const keptConfig = {
  /** The hourly listing and the promise checks. On by default; SIGIL_KEPT=off stops both (the pages stay). */
  get on(): boolean {
    return flag(process.env.SIGIL_KEPT, true);
  },
  get geckoUrl(): string {
    return baseUrl(process.env.SIGIL_KEPT_GECKO_URL, "https://api.geckoterminal.com/api/v2");
  },
  get dexUrl(): string {
    return baseUrl(process.env.SIGIL_KEPT_DEXSCREENER_URL, "https://api.dexscreener.com");
  },
  get githubUrl(): string {
    return baseUrl(process.env.SIGIL_KEPT_GITHUB_URL, "https://api.github.com");
  },
  /** The read-only RPC the promises are checked through: SIGIL_KEPT_RPC, else SIGIL_CHAIN_READ_RPC, else the chain's public one. */
  get rpc(): string {
    return baseUrl(process.env.SIGIL_KEPT_RPC, serverConfig.chainReadRpc || ROBINHOOD_RPC);
  },
  /** Milliseconds between two listing calls (GeckoTerminal's free tier allows about 30 a minute; 20 a minute stays well under it). */
  get paceMs(): number {
    const n = Number(process.env.SIGIL_KEPT_PACE_MS);
    return Number.isFinite(n) && n >= 0 && n <= 60_000 && process.env.SIGIL_KEPT_PACE_MS?.trim() ? n : 3_000;
  },
};

// ---------------------------------------------------------------- tables

export function trackKept(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS kept_tokens (
      address TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      symbol TEXT NOT NULL,
      name_key TEXT NOT NULL,
      liquidity_usd REAL NOT NULL DEFAULT 0,
      volume_usd REAL NOT NULL DEFAULT 0,
      pools INTEGER NOT NULL DEFAULT 0,
      links TEXT NOT NULL DEFAULT '[]',
      listed INTEGER NOT NULL DEFAULT 0,
      verified INTEGER NOT NULL DEFAULT 0,
      hidden INTEGER NOT NULL DEFAULT 0,
      hidden_reason TEXT,
      first_seen_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS kept_tokens_liquidity ON kept_tokens (hidden, listed, verified, liquidity_usd);
    CREATE INDEX IF NOT EXISTS kept_tokens_volume ON kept_tokens (hidden, listed, verified, volume_usd);
    CREATE INDEX IF NOT EXISTS kept_tokens_name ON kept_tokens (name_key);

    -- A team's claim of a token. proof_token goes in the site's file; key_hash is the
    -- SHA-256 of the key the team keeps to add promises later.
    CREATE TABLE IF NOT EXISTS kept_claims (
      id TEXT PRIMARY KEY,
      address TEXT NOT NULL,
      website TEXT NOT NULL,
      x_handle TEXT NOT NULL,
      github TEXT,
      proof_token TEXT NOT NULL,
      key_hash TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('proving', 'waiting', 'approved', 'rejected', 'revoked')),
      checks TEXT,
      checked_at TEXT,
      reason TEXT,
      created_at TEXT NOT NULL,
      decided_at TEXT
    );
    CREATE INDEX IF NOT EXISTS kept_claims_by_token ON kept_claims (address, state);

    CREATE TABLE IF NOT EXISTS kept_promises (
      id TEXT PRIMARY KEY,
      address TEXT NOT NULL,
      claim_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('burn', 'send', 'hold', 'release', 'lock', 'note')),
      params TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('waiting', 'approved', 'rejected')),
      reason TEXT,
      created_at TEXT NOT NULL,
      decided_at TEXT,
      starts_at INTEGER,
      scan_block INTEGER,
      scan_time INTEGER,
      status TEXT
    );
    CREATE INDEX IF NOT EXISTS kept_promises_by_token ON kept_promises (address, state);

    -- One row per period of a promise that has started. Kept and broken are final.
    CREATE TABLE IF NOT EXISTS kept_periods (
      promise_id TEXT NOT NULL,
      idx INTEGER NOT NULL,
      starts_at INTEGER NOT NULL,
      ends_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'kept', 'broken')),
      total TEXT NOT NULL DEFAULT '0',
      record_id TEXT,
      PRIMARY KEY (promise_id, idx)
    ) WITHOUT ROWID;

    -- Transactions the chain shows for a promise (a burn, a payment, a release), each linked on the page.
    CREATE TABLE IF NOT EXISTS kept_txs (
      promise_id TEXT NOT NULL,
      tx TEXT NOT NULL,
      log_index INTEGER NOT NULL,
      block INTEGER NOT NULL,
      at INTEGER NOT NULL,
      amount TEXT NOT NULL,
      PRIMARY KEY (promise_id, tx, log_index)
    ) WITHOUT ROWID;

    -- Public records. leaf = SHA-256(0x00 || "sigil-kept-v1\\n" || canonical JSON), sealed with the hour like every other leaf.
    CREATE TABLE IF NOT EXISTS kept_records (
      id TEXT PRIMARY KEY,
      address TEXT NOT NULL,
      kind TEXT NOT NULL,
      ref TEXT NOT NULL,
      record TEXT NOT NULL,
      leaf TEXT NOT NULL UNIQUE,
      hour INTEGER NOT NULL,
      sealed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS kept_records_unsealed ON kept_records (sealed, hour);
    CREATE INDEX IF NOT EXISTS kept_records_by_token ON kept_records (address, created_at);

    -- The one admin passkey, and short sessions opened with the code and that passkey.
    CREATE TABLE IF NOT EXISTS kept_admin (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      credential_id TEXT NOT NULL,
      public_key TEXT NOT NULL,
      counter INTEGER NOT NULL DEFAULT 0,
      transports TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS kept_admin_sessions (
      token_hash TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    ) WITHOUT ROWID;

    -- Each listed token's logo, fetched by the server from the listings or the project's site and served from
    -- /kept/logo/<address> (the page loads images from this site only). bytes is NULL when no source gave one.
    CREATE TABLE IF NOT EXISTS kept_logos (
      address TEXT PRIMARY KEY,
      bytes BLOB,
      type TEXT,
      etag TEXT,
      source TEXT,
      fetched_at INTEGER NOT NULL
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS kept_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) WITHOUT ROWID;
  `);
  // A logo address from the listings (DexScreener, then GeckoTerminal).
  const cols = db.prepare("PRAGMA table_info(kept_tokens)").all() as { name: string }[];
  if (!cols.some((c) => c.name === "image_url")) db.exec("ALTER TABLE kept_tokens ADD COLUMN image_url TEXT");
  migratePromiseKinds(db);
}

/** Promises gained the kind "lock" (liquidity locked in a locker, read from the pool). Rebuild the table, keeping every row. */
function migratePromiseKinds(db: Db): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'kept_promises'").get() as { sql?: string } | undefined;
  if (!row?.sql || row.sql.includes("'lock'")) return;
  const sql = row.sql.replace("'release', 'note'", "'release', 'lock', 'note'").replace(/^CREATE TABLE "?kept_promises"?/, "CREATE TABLE kept_promises");
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("ALTER TABLE kept_promises RENAME TO kept_promises_old");
    db.exec(sql);
    db.exec("INSERT INTO kept_promises SELECT * FROM kept_promises_old");
    db.exec("DROP TABLE kept_promises_old");
    db.exec("CREATE INDEX IF NOT EXISTS kept_promises_by_token ON kept_promises (address, state)");
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function getMeta(db: Db, key: string): string | null {
  const r = db.prepare("SELECT value FROM kept_meta WHERE key = ?").get(key) as Row | undefined;
  return r ? String(r.value) : null;
}

export function setMeta(db: Db, key: string, value: string): void {
  db.prepare("INSERT INTO kept_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
}

// ---------------------------------------------------------------- tokens

export interface TokenLink {
  kind: "website" | "x" | "github";
  url: string;
  label: string;
}

export interface KeptToken {
  address: string;
  name: string;
  symbol: string;
  liquidityUsd: number;
  volumeUsd: number;
  pools: number;
  links: TokenLink[];
  listed: boolean;
  verified: boolean;
  hidden: boolean;
  hiddenReason: string | null;
  firstSeenAt: string;
  updatedAt: string;
  /** The stored logo's tag (for /kept/logo/<address>?v=...), or null: the page then draws the first letter. */
  logo: string | null;
  imageUrl: string | null;
}

/** Every token query selects this: the row and its logo's tag. */
const TOKEN = "kept_tokens.*, (SELECT etag FROM kept_logos WHERE kept_logos.address = kept_tokens.address AND bytes IS NOT NULL) AS logo_etag";

const nameKey = (name: string) => name.trim().toLowerCase().replace(/\s+/g, " ");

function toToken(r: Row): KeptToken {
  let links: TokenLink[] = [];
  try {
    links = JSON.parse(String(r.links));
  } catch {
    links = [];
  }
  return {
    address: String(r.address),
    name: String(r.name),
    symbol: String(r.symbol),
    liquidityUsd: Number(r.liquidity_usd),
    volumeUsd: Number(r.volume_usd),
    pools: Number(r.pools),
    links,
    listed: Number(r.listed) === 1,
    verified: Number(r.verified) === 1,
    hidden: Number(r.hidden) === 1,
    hiddenReason: r.hidden_reason == null ? null : String(r.hidden_reason),
    firstSeenAt: String(r.first_seen_at),
    updatedAt: String(r.updated_at),
    logo: r.logo_etag == null ? null : String(r.logo_etag),
    imageUrl: r.image_url == null ? null : String(r.image_url),
  };
}

export const isAddress = (v: string) => /^0x[0-9a-fA-F]{40}$/.test(v);

/**
 * Uniswap v4 keeps every pool in one contract, so a v4 pool has an id, not an address, and tokens sold into it go
 * to that contract. This is it on Robinhood Chain (it emits v4's Swap events and holds the pools' tokens);
 * SIGIL_KEPT_V4_POOL_MANAGER replaces it.
 */
export function v4PoolManager(): string {
  const v = process.env.SIGIL_KEPT_V4_POOL_MANAGER?.trim().toLowerCase() ?? "";
  return isAddress(v) ? v : "0x8366a39cc670b4001a1121b8f6a443a643e40951";
}

export function getToken(db: Db, address: string): KeptToken | null {
  if (!isAddress(address)) return null;
  const r = db.prepare(`SELECT ${TOKEN} FROM kept_tokens WHERE address = ?`).get(address.toLowerCase()) as Row | undefined;
  return r ? toToken(r) : null;
}

export interface ListQuery {
  q?: string;
  show?: "verified" | "all";
  sort?: "liquidity" | "volume";
  page?: number;
}

/** One page of the public list: listed or verified tokens, never hidden ones. */
export function listTokens(db: Db, query: ListQuery = {}): { tokens: (KeptToken & { sameCount: number })[]; total: number; page: number; pages: number } {
  // A token launched on QHooks is found too (keptqhooks.ts), whatever its liquidity.
  const qhooks = !/^(off|0|false|no)$/i.test(process.env.SIGIL_KEPT_QHOOKS?.trim() ?? "");
  const where = ["hidden = 0", qhooks ? "(listed = 1 OR verified = 1 OR address IN (SELECT token FROM kept_launches))" : "(listed = 1 OR verified = 1)"];
  const args: (string | number)[] = [];
  if (query.show === "verified") where.push("verified = 1");
  const q = (query.q ?? "").trim().toLowerCase().slice(0, 80);
  if (q) {
    if (isAddress(q)) {
      where.push("address = ?");
      args.push(q);
    } else {
      const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      where.push("(name_key LIKE ? ESCAPE '\\' OR lower(symbol) LIKE ? ESCAPE '\\' OR address LIKE ? ESCAPE '\\')");
      args.push(like, like, like);
    }
  }
  const order = query.sort === "volume" ? "volume_usd DESC, liquidity_usd DESC" : "liquidity_usd DESC, volume_usd DESC";
  const total = Number((db.prepare(`SELECT COUNT(*) AS n FROM kept_tokens WHERE ${where.join(" AND ")}`).get(...args) as Row).n);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(Math.max(1, Math.floor(query.page ?? 1) || 1), pages);
  const rows = db.prepare(`SELECT ${TOKEN} FROM kept_tokens WHERE ${where.join(" AND ")} ORDER BY ${order}, address LIMIT ? OFFSET ?`).all(...args, PAGE_SIZE, (page - 1) * PAGE_SIZE) as Row[];
  // How many other listed tokens share each row's name or symbol (copies are common; never a judgement).
  const same = db.prepare(
    "SELECT COUNT(*) AS n FROM kept_tokens WHERE (name_key = ? OR lower(symbol) = lower(?)) AND address <> ? AND hidden = 0 AND (listed = 1 OR verified = 1)",
  );
  return { tokens: rows.map((r) => ({ ...toToken(r), sameCount: Number((same.get(String(r.name_key), String(r.symbol), String(r.address)) as Row).n) })), total, page, pages };
}

export function listCounts(db: Db): { listed: number; verified: number; checkedAt: string | null } {
  const r = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(verified), 0) AS v FROM kept_tokens WHERE hidden = 0 AND (listed = 1 OR verified = 1)").get() as Row;
  return { listed: Number(r.n), verified: Number(r.v), checkedAt: getMeta(db, "listing_at") };
}

/** Other listed tokens with the same name or symbol. Never a judgement: several projects may share one. */
export function sameName(db: Db, token: KeptToken): KeptToken[] {
  const rows = db
    .prepare(
      `SELECT ${TOKEN} FROM kept_tokens WHERE (name_key = ? OR lower(symbol) = lower(?)) AND address <> ? AND hidden = 0 AND (listed = 1 OR verified = 1) ORDER BY verified DESC, liquidity_usd DESC LIMIT 20`,
    )
    .all(nameKey(token.name), token.symbol, token.address) as Row[];
  return rows.map(toToken);
}

export interface TokenInput {
  address: string;
  name: string;
  symbol: string;
  liquidityUsd: number;
  volumeUsd: number;
  pools: number;
  links: TokenLink[];
  imageUrl?: string | null;
}

const cleanText = (v: string, max: number) =>
  v
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, "")
    .trim()
    .slice(0, max);

/** Writes one token's market numbers. listed follows the liquidity bar. */
export function upsertToken(db: Db, t: TokenInput, at = new Date().toISOString()): void {
  const address = t.address.toLowerCase();
  const name = cleanText(t.name, 80) || cleanText(t.symbol, 32) || "Unnamed";
  const symbol = cleanText(t.symbol, 32) || "?";
  const listed = t.liquidityUsd >= LIST_MIN_USD ? 1 : 0;
  db.prepare(
    `INSERT INTO kept_tokens (address, name, symbol, name_key, liquidity_usd, volume_usd, pools, links, listed, first_seen_at, updated_at, image_url)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (address) DO UPDATE SET name = excluded.name, symbol = excluded.symbol, name_key = excluded.name_key,
       liquidity_usd = excluded.liquidity_usd, volume_usd = excluded.volume_usd, pools = excluded.pools, links = excluded.links,
       listed = excluded.listed, updated_at = excluded.updated_at, image_url = COALESCE(excluded.image_url, kept_tokens.image_url)`,
  ).run(address, name, symbol, nameKey(name), t.liquidityUsd, t.volumeUsd, t.pools, JSON.stringify(t.links.slice(0, 8)), listed, at, at, t.imageUrl ?? null);
}

// ---------------------------------------------------------------- the hourly listing

interface Pool {
  liquidity: number;
  volume: number;
  tokens: string[];
}

interface Meta {
  name: string;
  symbol: string;
  coingeckoId: string | null;
  links: TokenLink[];
  /** A logo address from a listing, fetched later through our own route. */
  image?: string | null;
}

export interface ListingDeps {
  fetch?: Fetch;
  sleep?: (ms: number) => Promise<void>;
  paceMs?: number;
  sorts?: string[];
  maxPages?: number;
  /** Read every dex's pools too (default true). */
  dexes?: boolean;
  /** Further lists of pools: trending_pools and new_pools by default. */
  extras?: string[];
  /** Listing calls one round makes at most. */
  maxCalls?: number;
  /** How long the GeckoTerminal part of a round may take (40 minutes by default, so a round stays within its hour). */
  budgetMs?: number;
  /** A line per call, for watching a round. */
  log?: (line: string) => void;
}

export const LISTING_SORTS = ["h24_volume_usd_desc", "h24_tx_count_desc"];

/**
 * The liquidity a pool counts for. A live pool counts in full. A pool that did not trade in the last day, or whose
 * reported liquidity is over 10,000 times its day's volume, is left out: those are pools where one side is priced
 * at a number no trade has paid (a token minted by the billion with a few cents on the other side shows up as a
 * pool of a billion dollars).
 */
export function countedLiquidity(p: { liquidity: number; volume: number }): number {
  if (p.volume <= 0) return 0;
  return p.liquidity > p.volume * MISPRICED_RATIO ? 0 : p.liquidity;
}
export const MISPRICED_RATIO = 10_000;

const sleeper = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const num = (v: unknown) => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/** One listing call. A rate limit (429) is waited out and tried again, up to three times. */
async function getJson(f: Fetch, url: string, sleep: (ms: number) => Promise<void> = sleeper, onLimited?: () => void): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    const res = await f(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
    if (res.status === 429 && attempt < 3) {
      onLimited?.();
      await res.body?.cancel().catch(() => undefined);
      const after = Number(res.headers.get("retry-after"));
      await sleep(Number.isFinite(after) && after > 0 && after <= 120 ? after * 1000 : 20_000 * (attempt + 1));
      continue;
    }
    if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
    return res.json();
  }
}

const httpsUrl = (v: unknown): string | null => {
  if (typeof v !== "string" || v.length > 300) return null;
  try {
    const u = new URL(v);
    return u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
};

/** A logo address from a listing: https only, and not a listing's own placeholder. */
export function imageUrlOf(v: unknown): string | null {
  const url = httpsUrl(v);
  if (!url || /missing|placeholder/i.test(url)) return null;
  return url;
}

/** Websites and X from a DexScreener pair's info. Other socials are left out. */
function linksOf(info: unknown): TokenLink[] {
  const i = (info ?? {}) as { websites?: { url?: unknown; label?: unknown }[]; socials?: { url?: unknown; type?: unknown }[] };
  const out: TokenLink[] = [];
  for (const w of Array.isArray(i.websites) ? i.websites : []) {
    const url = httpsUrl(w?.url);
    const label = url ? new URL(url).hostname.replace(/^www\./, "") : "";
    // One link per site: a listing often names several pages of the same one.
    if (url && !out.some((l) => l.label === label)) out.push({ kind: "website", url, label });
  }
  for (const s of Array.isArray(i.socials) ? i.socials : []) {
    const url = httpsUrl(s?.url);
    if (!url) continue;
    const host = new URL(url).hostname.replace(/^www\./, "");
    if (s?.type === "twitter" || host === "x.com" || host === "twitter.com") {
      const handle = new URL(url).pathname.split("/").filter(Boolean)[0];
      out.push({ kind: "x", url, label: handle ? `@${handle}` : "X" });
    } else if (host === "github.com") out.push({ kind: "github", url, label: new URL(url).pathname.replace(/^\//, "") || "GitHub" });
  }
  return out.slice(0, 6);
}

/**
 * Reads the market listings and writes every token's liquidity, volume and links.
 * GeckoTerminal gives the active pools (a few sorts, up to ten pages each, paced
 * for its free tier); DexScreener adds names, liquidity and links, 30 tokens a call.
 * Tokens not seen this time are asked about by address, so a token whose pools
 * went quiet leaves the list only when its liquidity really fell under the bar.
 */
export async function refreshListing(db: Db, deps: ListingDeps = {}): Promise<{ seen: number; listed: number; calls: number }> {
  const f = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? sleeper;
  // The pace slows down by itself when GeckoTerminal says too many (and stays slower for the rest of the round).
  let pace = deps.paceMs ?? keptConfig.paceMs;
  const limited = () => {
    pace = Math.min(Math.max(pace * 1.5, 1_000), 12_000);
    deps.log?.(`rate limited, pace now ${Math.round(pace)} ms`);
  };
  const started = Date.now();
  const budgetMs = deps.budgetMs ?? 40 * 60_000;
  const inBudget = () => Date.now() - started < budgetMs;
  const maxPages = Math.min(deps.maxPages ?? 10, 10);
  const pools = new Map<string, Pool>();
  const meta = new Map<string, Meta>();
  let calls = 0;
  const addPool = (key: string, p: Pool) => {
    const was = pools.get(key);
    pools.set(key, was ? { liquidity: Math.max(was.liquidity, p.liquidity), volume: Math.max(was.volume, p.volume), tokens: was.tokens } : p);
  };

  const maxCalls = deps.maxCalls ?? 400;
  let failures = 0;
  /** One page of pools from GeckoTerminal, added to the round. Returns the page, or null when it could not be read. */
  const readPage = async (path: string): Promise<{ count: number; anyOverBar: boolean } | null> => {
    if (calls >= maxCalls || !inBudget()) return null;
    if (calls > 0) await sleep(pace);
    calls++;
    let body: {
      data?: { attributes?: Row; relationships?: Record<string, { data?: { id?: string } }> }[];
      included?: { type?: string; attributes?: Row }[];
    };
    try {
      body = (await getJson(f, `${keptConfig.geckoUrl}/networks/robinhood/${path}${path.includes("?") ? "&" : "?"}include=base_token,quote_token`, sleep, limited)) as typeof body;
    } catch (err) {
      failures++;
      console.warn(`[sigil] kept: GeckoTerminal ${(err as Error).message}`);
      return null;
    }
    for (const t of body.included ?? []) {
      const a = t.attributes ?? {};
      if (t.type !== "token" || typeof a.address !== "string" || !isAddress(a.address)) continue;
      const address = a.address.toLowerCase();
      if (!meta.has(address)) {
        meta.set(address, {
          name: String(a.name ?? ""),
          symbol: String(a.symbol ?? ""),
          coingeckoId: a.coingecko_coin_id == null ? null : String(a.coingecko_coin_id),
          links: [],
          image: imageUrlOf(a.image_url),
        });
      }
    }
    const data = body.data ?? [];
    deps.log?.(`${calls} ${path}: ${data.length} pools, ${pools.size} so far`);
    let anyOverBar = false;
    for (const p of data) {
      const a = p.attributes ?? {};
      const key = String(a.address ?? "").toLowerCase();
      const tokens = ["base_token", "quote_token"]
        .map((k) => p.relationships?.[k]?.data?.id?.split("_").pop()?.toLowerCase() ?? "")
        .filter(isAddress);
      if (!key || tokens.length === 0) continue;
      const pool = { liquidity: num(a.reserve_in_usd), volume: num((a.volume_usd as Row | undefined)?.h24), tokens };
      // Some pools (Uniswap v4) report no reserve here while they trade; their volume keeps the dex being read, and DexScreener fills in the liquidity.
      if (pool.liquidity >= LIST_MIN_USD || pool.volume >= LIST_MIN_USD) anyOverBar = true;
      addPool(key, pool);
    }
    return { count: data.length, anyOverBar };
  };

  // 1. The whole chain, by a few sorts.
  for (const sort of deps.sorts ?? LISTING_SORTS) {
    for (let page = 1; page <= maxPages; page++) {
      const r = await readPage(`pools?page=${page}&sort=${sort}`);
      if (!r || r.count < 20) break;
    }
  }
  // 2. Every dex on the chain, its most traded pools first, until a page has no pool over the bar.
  if (deps.dexes !== false) {
    const dexes: string[] = [];
    for (let page = 1; page <= 5 && calls < maxCalls; page++) {
      await sleep(calls > 0 ? pace : 0);
      calls++;
      try {
        const body = (await getJson(f, `${keptConfig.geckoUrl}/networks/robinhood/dexes?page=${page}`, sleep, limited)) as { data?: { id?: string }[]; links?: { next?: string | null } };
        for (const d of body.data ?? []) if (typeof d.id === "string" && /^[a-z0-9._-]{1,80}$/i.test(d.id)) dexes.push(d.id);
        if (!body.links?.next || (body.data ?? []).length === 0) break;
      } catch (err) {
        failures++;
        console.warn(`[sigil] kept: GeckoTerminal dexes ${(err as Error).message}`);
        break;
      }
    }
    // GeckoTerminal's free tier is slow, so a round that runs out of time or calls stops at a dex and the next round
    // starts there: every dex is read within a few hours, and every token found stays in the list, checked again
    // through DexScreener each round.
    const start = dexes.length ? (Number(getMeta(db, "dex_cursor")) || 0) % dexes.length : 0;
    let done = 0;
    for (const dex of [...dexes.slice(start), ...dexes.slice(0, start)]) {
      if (calls >= maxCalls || !inBudget()) break;
      for (let page = 1; page <= maxPages; page++) {
        const r = await readPage(`dexes/${dex}/pools?page=${page}&sort=h24_volume_usd_desc`);
        if (!r || r.count < 20 || !r.anyOverBar) break;
      }
      done++;
    }
    if (dexes.length) setMeta(db, "dex_cursor", String((start + done) % dexes.length));
    deps.log?.(`dexes: read ${done} of ${dexes.length} from ${start}`);
  }
  // 3. What is moving now, and what is new.
  for (const list of deps.extras ?? ["trending_pools", "new_pools"]) {
    for (let page = 1; page <= Math.min(maxPages, 3); page++) {
      const r = await readPage(`${list}?page=${page}`);
      if (!r || r.count < 20) break;
    }
  }
  if (pools.size === 0 && failures > 0) throw new Error("GeckoTerminal could not be read.");

  // Candidates: every token in a pool, plus the tokens already listed or verified (so they are asked about again).
  const candidates = new Set<string>();
  for (const p of pools.values()) for (const t of p.tokens) candidates.add(t);
  for (const r of db.prepare("SELECT address FROM kept_tokens WHERE listed = 1 OR verified = 1").all() as Row[]) candidates.add(String(r.address));
  const wanted = [...candidates].filter((a) => !isExcluded(a, meta.get(a)?.name ?? "", meta.get(a)?.coingeckoId));

  const unanswered = new Set<string>();
  for (let i = 0; i < wanted.length; i += 30) {
    const batch = wanted.slice(i, i + 30);
    await sleep(Math.min(pace, 400));
    calls++;
    let pairs: Row[] = [];
    try {
      const body = await getJson(f, `${keptConfig.dexUrl}/tokens/v1/robinhood/${batch.join(",")}`, sleep);
      pairs = Array.isArray(body) ? (body as Row[]) : [];
    } catch (err) {
      console.warn(`[sigil] kept: DexScreener ${(err as Error).message}`);
      batch.forEach((a) => unanswered.add(a));
      continue;
    }
    for (const pair of pairs) {
      if (pair.chainId !== undefined && pair.chainId !== "robinhood") continue;
      const base = (pair.baseToken ?? {}) as Row;
      const quote = (pair.quoteToken ?? {}) as Row;
      const tokens = [base.address, quote.address].map((v) => String(v ?? "").toLowerCase()).filter(isAddress);
      const key = String(pair.pairAddress ?? "").toLowerCase();
      if (!key || tokens.length === 0) continue;
      addPool(key, { liquidity: num((pair.liquidity as Row | undefined)?.usd), volume: num((pair.volume as Row | undefined)?.h24), tokens });
      const baseAddress = tokens[0];
      const m: Meta = meta.get(baseAddress) ?? { name: "", symbol: "", coingeckoId: null, links: [] };
      const info = (pair.info ?? {}) as Row;
      const image = imageUrlOf(info.imageUrl);
      if (image) m.image = image;
      if (typeof base.name === "string" && base.name.trim()) m.name = base.name;
      if (typeof base.symbol === "string" && base.symbol.trim()) m.symbol = base.symbol;
      const links = linksOf(pair.info);
      if (links.length > m.links.length) m.links = links;
      meta.set(baseAddress, m);
    }
  }

  // Logos: DexScreener's first; GeckoTerminal's token records for the tokens over the bar that still have none.
  const knownImages = new Map((db.prepare("SELECT address, image_url FROM kept_tokens WHERE image_url IS NOT NULL").all() as Row[]).map((r) => [String(r.address), String(r.image_url)]));
  const sums = new Map<string, number>();
  for (const p of pools.values()) for (const t of new Set(p.tokens)) sums.set(t, (sums.get(t) ?? 0) + countedLiquidity(p));
  const noImage = wanted.filter((a) => !meta.get(a)?.image && !knownImages.has(a) && (sums.get(a) ?? 0) >= LIST_MIN_USD);
  for (let i = 0; i < noImage.length && calls < maxCalls + 40 && Date.now() - started < budgetMs + 5 * 60_000; i += 30) {
    await sleep(pace);
    calls++;
    try {
      const body = (await getJson(f, `${keptConfig.geckoUrl}/networks/robinhood/tokens/multi/${noImage.slice(i, i + 30).join(",")}`, sleep, limited)) as { data?: { attributes?: Row }[] };
      for (const t of body.data ?? []) {
        const a = t.attributes ?? {};
        const address = String(a.address ?? "").toLowerCase();
        const image = imageUrlOf(a.image_url);
        const m = meta.get(address);
        if (m && image) m.image = image;
      }
    } catch (err) {
      console.warn(`[sigil] kept: GeckoTerminal tokens ${(err as Error).message}`);
    }
  }

  // Sum each token's pools, then write.
  const totals = new Map<string, { liquidity: number; volume: number; pools: number }>();
  for (const p of pools.values()) {
    for (const t of new Set(p.tokens)) {
      const was = totals.get(t) ?? { liquidity: 0, volume: 0, pools: 0 };
      totals.set(t, { liquidity: was.liquidity + countedLiquidity(p), volume: was.volume + p.volume, pools: was.pools + 1 });
    }
  }
  const at = new Date().toISOString();
  let listed = 0;
  tx(db, () => {
    for (const address of wanted) {
      const m = meta.get(address);
      const total = totals.get(address) ?? { liquidity: 0, volume: 0, pools: 0 };
      // A name can arrive with the address alone; then only the stock check by name runs again.
      if (m && isExcluded(address, m.name, m.coingeckoId)) continue;
      const known = getToken(db, address);
      if (!m && !known) continue;
      // No pool of this round names it (DexScreener did not answer for it, or its dex is read in a later round):
      // what was known stays for a day; a token no source has named for a day leaves the list.
      if (!totals.has(address) && known && (unanswered.has(address) || Date.parse(known.updatedAt) > Date.now() - 86_400_000)) continue;
      upsertToken(db, { address, name: m?.name || known?.name || "", symbol: m?.symbol || known?.symbol || "", liquidityUsd: total.liquidity, volumeUsd: total.volume, pools: total.pools, links: m?.links.length ? m.links : known?.links ?? [], imageUrl: m?.image ?? null }, at);
      if (total.liquidity >= LIST_MIN_USD) listed++;
    }
    // A token whose liquidity fell under the bar leaves the list by its new numbers above (it stays in the
    // database, and a verified one stays on the list by its flag).
    setMeta(db, "listing_at", at);
  });
  return { seen: wanted.length, listed, calls };
}

// ---------------------------------------------------------------- records

export type RecordKind = "claim" | "promise" | "period" | "revoked" | "launch" | "update" | "link" | "wallet" | "withdrawn" | "clean" | "unclean" | "bond" | "preclaim" | "threat";

export interface KeptRecord {
  id: string;
  address: string;
  kind: RecordKind;
  ref: string;
  record: Record<string, unknown>;
  leaf: string;
  hour: number;
  sealed: boolean;
  createdAt: string;
}

/** The leaf of a public record: the record is public, so its hash needs no salt. */
export function keptLeaf(record: Record<string, unknown>): string {
  return hex32(leafHash(`sigil-kept-v1\n${canonicalJson(record)}`));
}

function toRecord(r: Row): KeptRecord {
  return {
    id: String(r.id),
    address: String(r.address),
    kind: String(r.kind) as RecordKind,
    ref: String(r.ref),
    record: JSON.parse(String(r.record)),
    leaf: String(r.leaf),
    hour: Number(r.hour),
    sealed: Number(r.sealed) === 1,
    createdAt: String(r.created_at),
  };
}

/** Writes a public record; its leaf joins the seal of the current hour. */
export function addRecord(db: Db, address: string, kind: RecordKind, ref: string, body: Record<string, unknown>, nowMs = Date.now()): KeptRecord {
  const id = randomId();
  const at = new Date(nowMs).toISOString();
  const record = { v: 1, type: `sigil-kept-${kind}`, id, chainId: KEPT_CHAIN_ID, token: address.toLowerCase(), at, ...body };
  const leaf = keptLeaf(record);
  db.prepare("INSERT INTO kept_records (id, address, kind, ref, record, leaf, hour, sealed, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)").run(
    id,
    address.toLowerCase(),
    kind,
    ref,
    canonicalJson(record),
    leaf,
    hourOf(nowMs),
    at,
  );
  return toRecord(db.prepare("SELECT * FROM kept_records WHERE id = ?").get(id) as Row);
}

export function getRecord(db: Db, id: string): KeptRecord | null {
  const r = db.prepare("SELECT * FROM kept_records WHERE id = ?").get(id) as Row | undefined;
  return r ? toRecord(r) : null;
}

export function recordsFor(db: Db, address: string): KeptRecord[] {
  return (db.prepare("SELECT * FROM kept_records WHERE address = ? ORDER BY created_at DESC, id").all(address.toLowerCase()) as Row[]).map(toRecord);
}

// ---------------------------------------------------------------- claims

export type ClaimState = "proving" | "waiting" | "approved" | "rejected" | "revoked";

export interface CheckResult {
  ok: boolean;
  detail: string;
}

export interface ClaimChecks {
  file: CheckResult;
  home: CheckResult;
  /** Whether the website and X handle are the ones the token's market listing names. Shown to the admin; it does not block. */
  listing?: CheckResult;
  at: string;
}

export interface KeptClaim {
  id: string;
  address: string;
  website: string;
  xHandle: string;
  github: string | null;
  proofToken: string;
  state: ClaimState;
  checks: ClaimChecks | null;
  checkedAt: string | null;
  reason: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export function toClaim(r: Row): KeptClaim {
  return {
    id: String(r.id),
    address: String(r.address),
    website: String(r.website),
    xHandle: String(r.x_handle),
    github: r.github == null ? null : String(r.github),
    proofToken: String(r.proof_token),
    state: String(r.state) as ClaimState,
    checks: r.checks == null ? null : (JSON.parse(String(r.checks)) as ClaimChecks),
    checkedAt: r.checked_at == null ? null : String(r.checked_at),
    reason: r.reason == null ? null : String(r.reason),
    createdAt: String(r.created_at),
    decidedAt: r.decided_at == null ? null : String(r.decided_at),
  };
}

export function getClaim(db: Db, id: string): KeptClaim | null {
  const r = db.prepare("SELECT * FROM kept_claims WHERE id = ?").get(id) as Row | undefined;
  return r ? toClaim(r) : null;
}

/** The approved claim of a verified token. */
export function approvedClaim(db: Db, address: string): KeptClaim | null {
  const r = db.prepare("SELECT * FROM kept_claims WHERE address = ? AND state = 'approved' ORDER BY decided_at DESC LIMIT 1").get(address.toLowerCase()) as Row | undefined;
  return r ? toClaim(r) : null;
}

export function claimRecord(db: Db, claimId: string): KeptRecord | null {
  const r = db.prepare("SELECT * FROM kept_records WHERE kind = 'claim' AND ref = ? ORDER BY created_at DESC LIMIT 1").get(claimId) as Row | undefined;
  return r ? toRecord(r) : null;
}

export function assertToken(db: Db, address: string): KeptToken {
  const t = getToken(db, address);
  if (!t || t.hidden) throw new HttpError(404, "This token is not in Sigil Kept. Tokens are listed by themselves once their pools hold $10,000 or more.", "kept_unknown");
  return t;
}

// ---------------------------------------------------------------- first fill

/**
 * A fresh node starts with the list a full round read (server/kept-snapshot.json), so /kept is
 * full from the first request; the hourly round (about 40 minutes on the free market API) then
 * replaces every number. Writes nothing when the list already holds tokens. Returns how many it wrote.
 */
export function importSnapshot(db: Db, snapshot: { at: string; tokens: TokenInput[] }): number {
  const n = Number((db.prepare("SELECT COUNT(*) AS n FROM kept_tokens").get() as Row).n);
  if (n > 0 || !snapshot.tokens.length) return 0;
  let written = 0;
  tx(db, () => {
    for (const t of snapshot.tokens) {
      if (!isAddress(String(t.address ?? "").toLowerCase())) continue;
      upsertToken(db, { ...t, links: Array.isArray(t.links) ? t.links : [] }, snapshot.at);
      written++;
    }
    if (!getMeta(db, "listing_at")) setMeta(db, "listing_at", snapshot.at);
  });
  return written;
}

// ---------------------------------------------------------------- one token on demand

const lookups = new Map<string, number>();

/**
 * A token the hourly round has not reached yet (its pool may sit on a dex read in a later round) is read
 * from DexScreener the moment someone opens its page or claims it, so a team never finds its token
 * missing. Writes it like the hourly round would and returns it, or null when it has no pool on the
 * chain, is excluded, or was asked about in the last ten minutes without an answer.
 */
export async function lookupToken(db: Db, address: string, f: Fetch = fetch, nowMs = Date.now()): Promise<KeptToken | null> {
  const a = address.toLowerCase();
  if (!isAddress(a)) return null;
  const known = getToken(db, a);
  if (known) return known;
  if ((lookups.get(a) ?? 0) > nowMs - 10 * 60_000) return null;
  lookups.set(a, nowMs);
  if (lookups.size > 5_000) lookups.clear();
  let pairs: Row[];
  try {
    const body = await getJson(f, `${keptConfig.dexUrl}/tokens/v1/robinhood/${a}`, async () => undefined);
    pairs = Array.isArray(body) ? (body as Row[]) : [];
  } catch {
    return null;
  }
  let name = "";
  let symbol = "";
  let links: TokenLink[] = [];
  let image: string | null = null;
  let liquidity = 0;
  let volume = 0;
  let pools = 0;
  for (const pair of pairs) {
    if (pair.chainId !== undefined && pair.chainId !== "robinhood") continue;
    const base = (pair.baseToken ?? {}) as Row;
    if (String(base.address ?? "").toLowerCase() !== a) continue;
    const pool = { liquidity: num((pair.liquidity as Row | undefined)?.usd), volume: num((pair.volume as Row | undefined)?.h24) };
    liquidity += countedLiquidity(pool);
    volume += pool.volume;
    pools++;
    if (!name && typeof base.name === "string") name = base.name;
    if (!symbol && typeof base.symbol === "string") symbol = base.symbol;
    const l = linksOf(pair.info);
    if (l.length > links.length) links = l;
    image = image ?? imageUrlOf(((pair.info ?? {}) as Row).imageUrl);
  }
  if (!pools || !name || isExcluded(a, name, null)) return null;
  upsertToken(db, { address: a, name, symbol, liquidityUsd: liquidity, volumeUsd: volume, pools, links, imageUrl: image }, new Date(nowMs).toISOString());
  return getToken(db, a);
}
