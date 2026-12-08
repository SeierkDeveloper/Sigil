// Sigil Kept v2: what a verified team adds once it is verified, and what holders follow.
//
// Official links: the team lists its own sites, accounts, contracts and wallets. Anyone pastes a link or
// an address into the check (/kept/check) and sees whose official list it is on, or that it is on none.
// Team updates: news the team posts on its page. Each is signed in the team's browser with a key made from
// its claim key (core keptsign.ts) and becomes a public record sealed with the hour.
// Team wallets: wallets the team names. Every move of its token in or out is read from the chain, and the
// page shows how long each wallet has gone without sending any out.
// Following: anyone follows a token from its page and gets a browser notification when the team posts an
// update, a team wallet sends tokens out, or a promise breaks. Every one of those is also in the token's feed.
//
// Everything a team writes needs its claim key and its site file still in place, like adding promises.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import webpush from "web-push";
import { formatUnits } from "viem";
import { keptSigningKey, keptUpdateHolds, KEPT_UPDATE_BODY_MAX, KEPT_UPDATE_TITLE_MAX, looksLike, normalizeLink, randomId, SHARED_HOSTS, type KeptUpdateStatement } from "@sigil/core";
import { tx, type Db } from "./db";
import { HttpError } from "./store";
import { site } from "@/lib/site";
import { addRecord, approvedClaim, getMeta, getToken, isAddress, KEPT_CHAIN_ID, keptConfig, setMeta, upsertToken, v4PoolManager, type KeptClaim, type KeptToken } from "./kept";

export { v4PoolManager };
import { checkClaimSite } from "./keptproof";
import { blockAtTime, blockTime, headBlock, readBalance, readDecimals, readLogs, rpcClient, tokenScore, TRANSFER, type Rpc } from "./keptchain";

type Row = Record<string, unknown>;
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

const DAY_MS = 86_400_000;
export const MAX_LINKS = 20;
export const MAX_WALLETS = 10;
/** How far back a newly named wallet's moves are read. */
export const WALLET_HISTORY_DAYS = 7;
const MAX_BLOCKS_PER_WALLET = 20_000_000;

const sha = (v: string) => createHash("sha256").update(v, "utf8").digest("hex");
const pad = (a: string) => `0x${a.toLowerCase().replace(/^0x/, "").padStart(64, "0")}`;

// ---------------------------------------------------------------- tables

export function trackKeptWatch(db: Db): void {
  db.exec(`
    -- Links and addresses a verified team lists as its own. value is what a pasted link is matched on.
    CREATE TABLE IF NOT EXISTS kept_links (
      id TEXT PRIMARY KEY,
      address TEXT NOT NULL,
      claim_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('website', 'x', 'github', 'discord', 'docs', 'app', 'contract', 'wallet', 'other')),
      value TEXT NOT NULL,
      url TEXT,
      label TEXT NOT NULL,
      created_at TEXT NOT NULL,
      removed_at TEXT,
      record_id TEXT
    );
    CREATE INDEX IF NOT EXISTS kept_links_value ON kept_links (value, removed_at);
    CREATE INDEX IF NOT EXISTS kept_links_by_token ON kept_links (address, removed_at);

    -- Updates a team posts, signed with the key its claim key gives.
    CREATE TABLE IF NOT EXISTS kept_updates (
      id TEXT PRIMARY KEY,
      address TEXT NOT NULL,
      claim_id TEXT NOT NULL,
      statement TEXT NOT NULL,
      signature TEXT NOT NULL,
      created_at TEXT NOT NULL,
      record_id TEXT
    );
    CREATE INDEX IF NOT EXISTS kept_updates_by_token ON kept_updates (address, created_at);

    -- Wallets a team names. The chain is read from scan_block on; last_out_at is the newest move out.
    CREATE TABLE IF NOT EXISTS kept_wallets (
      id TEXT PRIMARY KEY,
      address TEXT NOT NULL,
      claim_id TEXT NOT NULL,
      wallet TEXT NOT NULL,
      label TEXT NOT NULL,
      created_at TEXT NOT NULL,
      removed_at TEXT,
      record_id TEXT,
      watch_from INTEGER NOT NULL,
      scan_block INTEGER,
      scan_time INTEGER,
      balance TEXT,
      balance_at INTEGER,
      last_out_at INTEGER,
      error TEXT,
      -- 'team' when the team named it, 'chain' when Kept found it on the chain; reason says why.
      source TEXT NOT NULL DEFAULT 'team',
      reason TEXT
    );
    CREATE INDEX IF NOT EXISTS kept_wallets_by_token ON kept_wallets (address, removed_at);

    CREATE TABLE IF NOT EXISTS kept_moves (
      wallet_id TEXT NOT NULL,
      tx TEXT NOT NULL,
      log_index INTEGER NOT NULL,
      block INTEGER NOT NULL,
      at INTEGER NOT NULL,
      dir TEXT NOT NULL CHECK (dir IN ('in', 'out')),
      other TEXT NOT NULL,
      amount TEXT NOT NULL,
      -- 'sell' or 'buy' when the other side is one of the token's trading pools; usd at the price of the moment.
      kind TEXT,
      usd REAL,
      PRIMARY KEY (wallet_id, tx, log_index)
    ) WITHOUT ROWID;

    -- What followers hear about: an update, a team wallet sending tokens out, a broken promise.
    CREATE TABLE IF NOT EXISTS kept_events (
      id TEXT PRIMARY KEY,
      address TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('update', 'move', 'broken', 'liquidity', 'copycat')),
      ref TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      url TEXT NOT NULL,
      at INTEGER NOT NULL,
      pushed INTEGER NOT NULL DEFAULT 0,
      UNIQUE (kind, ref)
    );
    CREATE INDEX IF NOT EXISTS kept_events_by_token ON kept_events (address, at);
    CREATE INDEX IF NOT EXISTS kept_events_unpushed ON kept_events (pushed, at);

    -- Each verified token's market, read every few minutes: its price, its pools and their liquidity.
    CREATE TABLE IF NOT EXISTS kept_market (
      address TEXT PRIMARY KEY,
      price_usd REAL,
      liquidity_usd REAL NOT NULL DEFAULT 0,
      pools TEXT NOT NULL DEFAULT '[]',
      launched_at INTEGER,
      at INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS kept_liquidity (
      address TEXT NOT NULL,
      at INTEGER NOT NULL,
      usd REAL NOT NULL,
      PRIMARY KEY (address, at)
    ) WITHOUT ROWID;

    -- Browsers following a token: a push subscription, no account and no name.
    CREATE TABLE IF NOT EXISTS kept_follows (
      id TEXT PRIMARY KEY,
      address TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      created_at TEXT NOT NULL,
      failures INTEGER NOT NULL DEFAULT 0,
      UNIQUE (address, endpoint)
    );
  `);
  // Early buyers are watched apart from team wallets: moves caught before that change say so too.
  db.exec(`
    UPDATE kept_events SET title = replace(replace(title, ', team wallet sold ', ', early buyer sold '), ', team wallet sent ', ', early buyer sent ')
    WHERE kind = 'move' AND (title LIKE '%, team wallet sold %' OR title LIKE '%, team wallet sent %')
      AND substr(ref, 1, instr(ref, ':') - 1) IN (SELECT id FROM kept_wallets WHERE source = 'chain' AND label = '${EARLY_BUYER}')
  `);
}

/** The label of a wallet Kept found because it bought early. Such a wallet is watched, but it is not a team wallet. */
export const EARLY_BUYER = "Early buyer";

/** A wallet found on the chain because it got a large share in the first minute of trading, not because it belongs to the team. */
export function isEarlyBuyer(w: { source?: string | null; label: string }): boolean {
  return w.source === "chain" && w.label === EARLY_BUYER;
}

/** What a wallet's move is called in titles: a team wallet, or an early buyer that is watched but not the team. */
export function walletRole(w: { source?: string | null; label: string }): "team wallet" | "early buyer" {
  return isEarlyBuyer(w) ? "early buyer" : "team wallet";
}

// ---------------------------------------------------------------- the team's key

/** The verified claim of a token, opened with its claim key. Throws when the key does not fit. */
export function claimByKey(db: Db, address: string, key: unknown): { token: KeptToken; claim: KeptClaim } {
  const token = getToken(db, address);
  const claim = token?.verified ? approvedClaim(db, token.address) : null;
  if (!token || token.hidden || !claim) throw new HttpError(409, "This token is not verified. Claim it first.", "kept_not_verified");
  const stored = db.prepare("SELECT key_hash FROM kept_claims WHERE id = ?").get(claim.id) as Row;
  const given = Buffer.from(sha(String(key ?? "").trim()), "hex");
  if (!timingSafeEqual(given, Buffer.from(String(stored.key_hash), "hex"))) throw new HttpError(403, "That claim key does not belong to this token's claim.", "kept_key");
  return { token, claim };
}

/** A team writing anything: its key, and its site file still in place. */
async function teamWrite(db: Db, address: string, key: unknown, f?: Fetcher): Promise<{ token: KeptToken; claim: KeptClaim }> {
  const opened = claimByKey(db, address, key);
  const { claim } = opened;
  const checks = await checkClaimSite(claim.website, claim.address, claim.proofToken, f);
  db.prepare("UPDATE kept_claims SET checks = ?, checked_at = ? WHERE id = ?").run(JSON.stringify(checks), checks.at, claim.id);
  if (!checks.file.ok || !checks.home.ok) throw new HttpError(409, `The site check did not pass. ${!checks.file.ok ? checks.file.detail : checks.home.detail}`, "kept_check");
  return opened;
}

/**
 * A new claim key for a verified token, for a team that lost its key (the admin hands it over). The old key
 * stops working at once. Updates signed with the old key still check: each carries the key it was signed with.
 */
export function newClaimKey(db: Db, address: string): { key: string; publicKey: string } {
  const token = getToken(db, address);
  const claim = token?.verified ? approvedClaim(db, token.address) : null;
  if (!token || !claim) throw new HttpError(404, "This token is not verified.", "kept_not_verified");
  const key = randomBytes(32).toString("base64url");
  db.prepare("UPDATE kept_claims SET key_hash = ? WHERE id = ?").run(sha(key), claim.id);
  return { key, publicKey: keptSigningKey(key).publicKey };
}

// ---------------------------------------------------------------- official links

export type LinkKind = "website" | "x" | "github" | "discord" | "docs" | "app" | "contract" | "wallet" | "other";
export const LINK_KINDS: LinkKind[] = ["website", "x", "github", "discord", "docs", "app", "contract", "wallet", "other"];
export const LINK_KIND_LABEL: Record<LinkKind, string> = {
  website: "Website",
  x: "X",
  github: "GitHub",
  discord: "Discord",
  docs: "Docs",
  app: "App",
  contract: "Contract",
  wallet: "Wallet",
  other: "Link",
};

export interface KeptLink {
  id: string;
  address: string;
  kind: LinkKind;
  value: string;
  url: string | null;
  label: string;
  createdAt: string;
}

export { normalizeLink };

const hostOfValue = (value: string) => value.split("/")[0];

function toLink(r: Row): KeptLink {
  return { id: String(r.id), address: String(r.address), kind: String(r.kind) as LinkKind, value: String(r.value), url: r.url == null ? null : String(r.url), label: String(r.label), createdAt: String(r.created_at) };
}

/** The links a verified token's team lists now, in the order they were added. */
export function linksOf(db: Db, address: string): KeptLink[] {
  return (db.prepare("SELECT * FROM kept_links WHERE address = ? AND removed_at IS NULL ORDER BY created_at, rowid").all(address.toLowerCase()) as Row[]).map(toLink);
}

const cleanLabel = (v: unknown, max = 60) =>
  String(v ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, "")
    .trim()
    .slice(0, max);

export interface LinkInput {
  kind: string;
  value: string;
  label?: string;
}

/** Adds and removes a team's official links. Each added link is a sealed record. */
export async function setLinks(db: Db, input: { address: string; key: unknown; add?: LinkInput[]; remove?: string[] }, f?: Fetcher, nowMs = Date.now()): Promise<KeptLink[]> {
  const add = input.add ?? [];
  const remove = input.remove ?? [];
  if (!add.length && !remove.length) throw new HttpError(400, "Add or remove at least one link.", "invalid");
  const parsed = add.map((l, i) => {
    if (!LINK_KINDS.includes(l.kind as LinkKind)) throw new HttpError(400, `Link ${i + 1}: pick what kind of link it is.`, "invalid");
    const n = normalizeLink(String(l.value ?? ""));
    if (!n) throw new HttpError(400, `Link ${i + 1}: that is not an https link or a 0x address.`, "invalid");
    const kind = l.kind as LinkKind;
    if ((kind === "contract" || kind === "wallet") !== n.address) throw new HttpError(400, `Link ${i + 1}: ${n.address ? "an address is a contract or a wallet" : "a contract or a wallet is a 0x address"}.`, "invalid");
    if (/^http:\/\//i.test(String(l.value).trim())) throw new HttpError(400, `Link ${i + 1}: only https links.`, "invalid");
    return { kind, ...n, label: cleanLabel(l.label) || LINK_KIND_LABEL[kind] };
  });
  const { token, claim } = await teamWrite(db, input.address, input.key, f);
  const at = new Date(nowMs).toISOString();
  tx(db, () => {
    for (const id of remove) db.prepare("UPDATE kept_links SET removed_at = ? WHERE id = ? AND address = ? AND removed_at IS NULL").run(at, String(id), token.address);
    const live = linksOf(db, token.address);
    if (live.length + parsed.length > MAX_LINKS) throw new HttpError(400, `A token lists up to ${MAX_LINKS} links.`, "too_many");
    for (const l of parsed) {
      if (live.some((x) => x.value === l.value)) continue;
      if (l.value === token.address) continue; // the token's own contract is always official
      const id = randomId();
      const record = addRecord(db, token.address, "link", id, { link: id, kind: l.kind, value: l.value, label: l.label, claim: claim.id }, nowMs);
      db.prepare("INSERT INTO kept_links (id, address, claim_id, kind, value, url, label, created_at, record_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        id,
        token.address,
        claim.id,
        l.kind,
        l.value,
        l.url,
        l.label,
        at,
        record.id,
      );
      live.push({ id, address: token.address, kind: l.kind, value: l.value, url: l.url, label: l.label, createdAt: at });
    }
  });
  return linksOf(db, token.address);
}

export interface CheckMatch {
  token: Pick<KeptToken, "address" | "name" | "symbol" | "logo">;
  kind: LinkKind | "token";
  label: string;
  /** Where the match comes from, in words for the page. */
  source: string;
  since: string;
}

export interface CheckResult {
  query: string;
  /** What the query was read as, or null when it is neither a link nor an address. */
  value: string | null;
  address: boolean;
  matches: CheckMatch[];
  /** The query is on the host of a team's official website. */
  sameSite: CheckMatch[];
  /** Official sites the query's host looks close to, without being one. */
  lookalikes: CheckMatch[];
  /** A listed token whose contract this is, when its team has not claimed it. */
  listed: Pick<KeptToken, "address" | "name" | "symbol" | "logo"> | null;
}

const short = (t: KeptToken) => ({ address: t.address, name: t.name, symbol: t.symbol, logo: t.logo });

/** The hosts a verified team runs: its proven website and the sites it listed (not shared hosts such as X or GitHub). */
export function officialHosts(db: Db, t: KeptToken, claim: KeptClaim): string[] {
  const out = new Set<string>();
  const site = normalizeLink(claim.website);
  if (site) out.add(hostOfValue(site.value));
  for (const l of linksOf(db, t.address)) if (!["contract", "wallet", "x", "github"].includes(l.kind)) out.add(hostOfValue(l.value));
  return [...out].filter((h) => !SHARED_HOSTS.has(h));
}

/** Whose official list a pasted link or address is on. Never says a link is safe: only whether a verified team listed it. */
export function checkLink(db: Db, query: string): CheckResult {
  const q = query.trim().slice(0, 300);
  const n = normalizeLink(q);
  const empty: CheckResult = { query: q, value: null, address: false, matches: [], sameSite: [], lookalikes: [], listed: null };
  if (!n) return empty;
  const out: CheckResult = { ...empty, value: n.value, address: n.address };
  const verified = (db.prepare("SELECT address FROM kept_tokens WHERE verified = 1 AND hidden = 0").all() as Row[]).map((r) => getToken(db, String(r.address))!).filter(Boolean);
  const add = (list: CheckMatch[], m: CheckMatch) => {
    if (!list.some((x) => x.token.address === m.token.address && x.label === m.label && x.kind === m.kind)) list.push(m);
  };
  for (const t of verified) {
    const claim = approvedClaim(db, t.address);
    if (!claim) continue;
    const since = claim.decidedAt ?? claim.createdAt;
    const proven: { kind: LinkKind; value: string; label: string }[] = [];
    const site = normalizeLink(claim.website);
    if (site) proven.push({ kind: "website", value: site.value, label: new URL(claim.website).hostname });
    proven.push({ kind: "x", value: `x.com/${claim.xHandle.toLowerCase()}`, label: `@${claim.xHandle}` });
    if (claim.github) proven.push({ kind: "github", value: `github.com/${claim.github.toLowerCase()}`, label: claim.github });
    if (n.address && n.value === t.address) add(out.matches, { token: short(t), kind: "token", label: `${t.name} (${t.symbol}) contract`, source: "The token's own contract, verified by its team", since });
    for (const p of proven) {
      if (p.value === n.value) add(out.matches, { token: short(t), kind: p.kind, label: p.label, source: "Proven by the team when it claimed the token", since });
    }
    for (const l of linksOf(db, t.address)) {
      if (l.value === n.value) add(out.matches, { token: short(t), kind: l.kind, label: l.label, source: "Listed by the team as official", since: l.createdAt });
    }
    for (const w of walletsOf(db, t.address)) {
      if (n.address && w.wallet === n.value) add(out.matches, { token: short(t), kind: "wallet", label: w.label, source: "Named by the team as a team wallet", since: w.createdAt });
    }
    if (!n.address) {
      const host = hostOfValue(n.value);
      for (const o of officialHosts(db, t, claim)) {
        if ((o === host || host.endsWith(`.${o}`)) && !out.matches.some((m) => m.token.address === t.address)) {
          add(out.sameSite, { token: short(t), kind: "website", label: o, source: "On the team's official website", since });
        } else if (looksLike(host, o)) {
          add(out.lookalikes, { token: short(t), kind: "website", label: o, source: "Looks close to the team's official website", since });
        }
      }
    }
  }
  if (n.address && !out.matches.length) {
    const t = getToken(db, n.value);
    if (t && !t.hidden && !t.verified) out.listed = short(t);
  }
  return out;
}

// ---------------------------------------------------------------- team updates

export interface KeptUpdate {
  id: string;
  address: string;
  statement: KeptUpdateStatement;
  signature: string;
  createdAt: string;
  recordId: string | null;
}

function toUpdate(r: Row): KeptUpdate {
  return { id: String(r.id), address: String(r.address), statement: JSON.parse(String(r.statement)), signature: String(r.signature), createdAt: String(r.created_at), recordId: r.record_id == null ? null : String(r.record_id) };
}

export function updatesOf(db: Db, address: string, limit = 50): KeptUpdate[] {
  return (db.prepare("SELECT * FROM kept_updates WHERE address = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(address.toLowerCase(), limit) as Row[]).map(toUpdate);
}

export function getUpdate(db: Db, id: string): KeptUpdate | null {
  const r = db.prepare("SELECT * FROM kept_updates WHERE id = ?").get(id) as Row | undefined;
  return r ? toUpdate(r) : null;
}

const MAX_UPDATES_PER_DAY = 10;

/**
 * Posts an update. The statement is signed in the team's browser with the key its claim key gives; the
 * server checks the key opens the claim, the signature, that the key in the statement is that claim's, and
 * that the time is now. The update becomes a sealed record and every follower hears of it.
 */
export async function postUpdate(db: Db, input: { address: string; key: unknown; statement: unknown; signature: unknown }, f?: Fetcher, nowMs = Date.now()): Promise<KeptUpdate> {
  const s = input.statement as KeptUpdateStatement;
  const signature = typeof input.signature === "string" ? input.signature : "";
  if (!s || typeof s !== "object" || s.v !== 1 || s.type !== "sigil-kept-update" || s.chainId !== KEPT_CHAIN_ID) throw new HttpError(400, "That is not a Kept update.", "invalid");
  if (Object.keys(s).sort().join(",") !== "at,body,chainId,signingKey,title,token,type,v") throw new HttpError(400, "That is not a Kept update.", "invalid");
  const title = typeof s.title === "string" ? s.title : "";
  const body = typeof s.body === "string" ? s.body : "";
  if (title.trim().length < 3 || title.length > KEPT_UPDATE_TITLE_MAX || title !== title.trim()) throw new HttpError(400, `A title of 3 to ${KEPT_UPDATE_TITLE_MAX} characters.`, "invalid");
  if (body.trim().length < 1 || body.length > KEPT_UPDATE_BODY_MAX || body !== body.trim()) throw new HttpError(400, `The text runs from 1 to ${KEPT_UPDATE_BODY_MAX} characters.`, "invalid");
  if (/[\u0000-\u0008\u000b-\u001f\u007f‪-‮⁦-⁩]/.test(title + body)) throw new HttpError(400, "The update holds characters that cannot be shown.", "invalid");
  const at = Date.parse(String(s.at));
  if (!Number.isFinite(at) || new Date(at).toISOString() !== s.at || Math.abs(at - nowMs) > 10 * 60_000) throw new HttpError(400, "The update's time is not now. Check the clock of this device.", "invalid");
  if (String(s.token) !== String(input.address).toLowerCase()) throw new HttpError(400, "The update names another token.", "invalid");
  const { token, claim } = await teamWrite(db, input.address, input.key, f);
  if (s.signingKey !== keptSigningKey(String(input.key).trim()).publicKey) throw new HttpError(400, "The update is not signed with this claim's key.", "kept_signature");
  if (!keptUpdateHolds(s, signature)) throw new HttpError(400, "The signature does not hold.", "kept_signature");
  const today = Number((db.prepare("SELECT COUNT(*) AS n FROM kept_updates WHERE address = ? AND created_at >= ?").get(token.address, new Date(nowMs - DAY_MS).toISOString()) as Row).n);
  if (today >= MAX_UPDATES_PER_DAY) throw new HttpError(429, `Up to ${MAX_UPDATES_PER_DAY} updates a day.`, "rate_limited");
  const id = randomId();
  const createdAt = new Date(nowMs).toISOString();
  return tx(db, () => {
    const record = addRecord(db, token.address, "update", id, { update: id, title: s.title, body: s.body, signedAt: s.at, signingKey: s.signingKey, signature, claim: claim.id }, nowMs);
    db.prepare("INSERT INTO kept_updates (id, address, claim_id, statement, signature, created_at, record_id) VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, token.address, claim.id, JSON.stringify(s), signature, createdAt, record.id);
    addEvent(db, token.address, "update", id, `${token.name}, ${s.title}`, s.body.slice(0, 180), `/kept/${token.address}#update-${id}`, nowMs);
    return getUpdate(db, id)!;
  });
}

// ---------------------------------------------------------------- team wallets

export interface KeptWallet {
  id: string;
  address: string;
  wallet: string;
  label: string;
  createdAt: string;
  watchFrom: number;
  scanBlock: number | null;
  scanTime: number | null;
  balance: string | null;
  balanceAt: number | null;
  lastOutAt: number | null;
  error: string | null;
  source: "team" | "chain";
  reason: string | null;
}

export interface KeptMove {
  tx: string;
  logIndex: number;
  block: number;
  at: number;
  dir: "in" | "out";
  other: string;
  amount: string;
  kind: "sell" | "buy" | null;
  usd: number | null;
}

export function toWallet(r: Row): KeptWallet {
  const n = (v: unknown) => (v == null ? null : Number(v));
  return {
    id: String(r.id),
    address: String(r.address),
    wallet: String(r.wallet),
    label: String(r.label),
    createdAt: String(r.created_at),
    watchFrom: Number(r.watch_from),
    scanBlock: n(r.scan_block),
    scanTime: n(r.scan_time),
    balance: r.balance == null ? null : String(r.balance),
    balanceAt: n(r.balance_at),
    lastOutAt: n(r.last_out_at),
    error: r.error == null ? null : String(r.error),
    source: r.source === "chain" ? "chain" : "team",
    reason: r.reason == null ? null : String(r.reason),
  };
}

export function walletsOf(db: Db, address: string): KeptWallet[] {
  return (db.prepare("SELECT * FROM kept_wallets WHERE address = ? AND removed_at IS NULL ORDER BY created_at, rowid").all(address.toLowerCase()) as Row[]).map(toWallet);
}

export function movesOf(db: Db, walletId: string, limit = 10): KeptMove[] {
  return (db.prepare("SELECT * FROM kept_moves WHERE wallet_id = ? ORDER BY block DESC, log_index DESC LIMIT ?").all(walletId, limit) as Row[]).map((r) => ({
    tx: String(r.tx),
    logIndex: Number(r.log_index),
    block: Number(r.block),
    at: Number(r.at),
    dir: String(r.dir) as "in" | "out",
    other: String(r.other),
    amount: String(r.amount),
    kind: r.kind === "sell" || r.kind === "buy" ? r.kind : null,
    usd: r.usd == null ? null : Number(r.usd),
  }));
}

export interface WalletInput {
  wallet: string;
  label?: string;
}

/** Adds and removes a team's named wallets. Each added wallet is a sealed record; its moves are read from WALLET_HISTORY_DAYS back. */
export async function setWallets(db: Db, input: { address: string; key: unknown; add?: WalletInput[]; remove?: string[] }, f?: Fetcher, nowMs = Date.now()): Promise<KeptWallet[]> {
  const add = input.add ?? [];
  const remove = input.remove ?? [];
  if (!add.length && !remove.length) throw new HttpError(400, "Add or remove at least one wallet.", "invalid");
  const parsed = add.map((w, i) => {
    const wallet = String(w.wallet ?? "").trim();
    if (!isAddress(wallet)) throw new HttpError(400, `Wallet ${i + 1}: a wallet is 0x followed by 40 hex characters.`, "invalid");
    const label = cleanLabel(w.label, 40);
    if (label.length < 2) throw new HttpError(400, `Wallet ${i + 1}: name it, such as Team or Marketing.`, "invalid");
    return { wallet: wallet.toLowerCase(), label };
  });
  const { token, claim } = await teamWrite(db, input.address, input.key, f);
  if (parsed.some((w) => w.wallet === token.address)) throw new HttpError(400, "That is the token's own contract, not a wallet.", "invalid");
  const at = new Date(nowMs).toISOString();
  tx(db, () => {
    // A team removes only the wallets it named; what Kept found on the chain stays.
    for (const id of remove) db.prepare("UPDATE kept_wallets SET removed_at = ? WHERE id = ? AND address = ? AND removed_at IS NULL AND source = 'team'").run(at, String(id), token.address);
    const live = walletsOf(db, token.address).filter((x) => x.source === "team");
    if (live.length + parsed.length > MAX_WALLETS) throw new HttpError(400, `A token names up to ${MAX_WALLETS} team wallets.`, "too_many");
    for (const w of parsed) {
      if (live.some((x) => x.wallet === w.wallet)) continue;
      // A wallet Kept found on the chain that the team now names keeps its history and takes the team's name.
      const found = db.prepare("SELECT id FROM kept_wallets WHERE address = ? AND wallet = ? AND removed_at IS NULL AND source = 'chain'").get(token.address, w.wallet) as Row | undefined;
      if (found) {
        db.prepare("UPDATE kept_wallets SET label = ?, source = 'team' WHERE id = ?").run(w.label, String(found.id));
        live.push({ id: String(found.id) } as KeptWallet);
        continue;
      }
      const id = randomId();
      const record = addRecord(db, token.address, "wallet", id, { wallet: w.wallet, label: w.label, claim: claim.id }, nowMs);
      db.prepare("INSERT INTO kept_wallets (id, address, claim_id, wallet, label, created_at, record_id, watch_from) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
        id,
        token.address,
        claim.id,
        w.wallet,
        w.label,
        at,
        record.id,
        nowMs - WALLET_HISTORY_DAYS * DAY_MS,
      );
      live.push({ id } as KeptWallet);
    }
  });
  return walletsOf(db, token.address);
}

export async function tokenDecimals(db: Db, rpc: Rpc, token: string): Promise<number> {
  const known = getMeta(db, `decimals:${token}`);
  if (known != null) return Number(known);
  const d = await readDecimals(rpc, token);
  setMeta(db, `decimals:${token}`, String(d));
  return d;
}

export function decimalsOf(db: Db, token: string): number | null {
  const v = getMeta(db, `decimals:${token.toLowerCase()}`);
  return v == null ? null : Number(v);
}

/** A raw amount as a short number for a page or a notification: 1,234,567 or 0.0123. */
export function usdText(usd: number): string {
  return usd >= 1_000 ? `$${Math.round(usd).toLocaleString("en-US")}` : `$${usd.toLocaleString("en-US", { maximumFractionDigits: usd >= 1 ? 0 : 2 })}`;
}

export function amountText(raw: string, decimals: number | null): string {
  if (decimals == null) return raw;
  const v = Number(formatUnits(BigInt(raw), decimals));
  return v >= 1 ? Math.round(v).toLocaleString("en-US") : v.toLocaleString("en-US", { maximumSignificantDigits: 4 });
}

export interface WatchDeps {
  rpc?: Rpc;
  fetch?: typeof fetch;
  now?: number;
  maxBlocks?: number;
  span?: number;
}

/**
 * Reads one wallet's moves of the token since the last block read, then its balance. A move out after the
 * wallet was named is an event for followers; the moves read from before it was named are history only.
 */
export async function watchWallet(db: Db, w: KeptWallet, deps: WatchDeps = {}): Promise<number> {
  const now = deps.now ?? Date.now();
  const rpc = deps.rpc ?? rpcClient(keptConfig.rpc, { fetch: deps.fetch });
  const token = getToken(db, w.address);
  if (!token) return 0;
  const decimals = await tokenDecimals(db, rpc, token.address);
  const times = new Map<number, number>();
  const head = await headBlock(rpc);
  let scan = w.scanBlock;
  if (scan == null) {
    scan = (await blockAtTime(rpc, w.watchFrom, head, times)) - 1;
    db.prepare("UPDATE kept_wallets SET scan_block = ? WHERE id = ?").run(scan, w.id);
  }
  const target = Math.min(head, scan + (deps.maxBlocks ?? MAX_BLOCKS_PER_WALLET));
  const named = Date.parse(w.createdAt);
  const market = marketOf(db, token.address);
  const pools = new Set(market?.pools ?? []);
  const contracts = new Map<string, boolean>();
  const insert = db.prepare("INSERT OR IGNORE INTO kept_moves (wallet_id, tx, log_index, block, at, dir, other, amount, kind, usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  let found = 0;
  if (target > scan) {
    await readLogs(
      rpc,
      token.address,
      [
        [TRANSFER, pad(w.wallet)],
        [TRANSFER, null, pad(w.wallet)],
      ],
      scan + 1,
      target,
      async (logs, end) => {
        for (const log of logs) {
          if (log.address.toLowerCase() !== token.address) continue;
          const from = `0x${log.topics[1]?.slice(-40) ?? ""}`.toLowerCase();
          const to = `0x${log.topics[2]?.slice(-40) ?? ""}`.toLowerCase();
          if (from === to) continue;
          const dir = from === w.wallet ? "out" : to === w.wallet ? "in" : null;
          if (!dir) continue;
          const block = Number(BigInt(log.blockNumber));
          const at = await blockTime(rpc, block, times);
          const amount = BigInt(log.data === "0x" ? 0 : log.data).toString();
          const txHash = log.transactionHash.toLowerCase();
          const other = dir === "out" ? to : from;
          // A move into or out of one of the token's trading pools is a sell or a buy, valued at the price of the moment.
          // Into or out of a pool, or a router or aggregator on the way to one, in a transaction that swapped. Adding
          // or taking out liquidity moves tokens to the same place without a swap, and stays a plain move.
          const viaContract = pools.has(other) || (await contractCached(rpc, other, contracts));
          const trade = viaContract && (await swapped(rpc, log.transactionHash)) ? (dir === "out" ? "sell" : "buy") : null;
          // Valued only when caught live: the price Kept has is today's, not that of an older trade.
          const usd = trade && market?.priceUsd && now - at < 2 * 3_600_000 ? Number(formatUnits(BigInt(amount), decimals)) * market.priceUsd : null;
          const r = insert.run(w.id, txHash, Number(BigInt(log.logIndex)), block, at, dir, other, amount, trade, usd);
          if (r.changes && dir === "out" && at >= named) {
            found++;
            const who = w.source === "chain" ? `${w.label} (found on chain)` : w.label;
            addEvent(
              db,
              token.address,
              "move",
              `${w.id}:${txHash}:${Number(BigInt(log.logIndex))}`,
              trade === "sell" ? `${token.name}, ${walletRole(w)} sold ${token.symbol}` : `${token.name}, ${walletRole(w)} sent ${token.symbol}`,
              trade === "sell"
                ? `${who} sold ${amountText(amount, decimals)} ${token.symbol}${usd ? `, about ${usdText(usd)}` : ""}.`
                : `${who} sent ${amountText(amount, decimals)} ${token.symbol} to ${to.slice(0, 6)}...${to.slice(-4)}.`,
              `/kept/${token.address}#wallet-${w.id}`,
              at,
            );
          }
        }
        const endTime = await blockTime(rpc, end, times);
        db.prepare("UPDATE kept_wallets SET scan_block = ?, scan_time = ? WHERE id = ?").run(end, endTime, w.id);
      },
      deps.span,
    );
  }
  const balance = await readBalance(rpc, token.address, w.wallet);
  const last = db.prepare("SELECT MAX(at) AS at FROM kept_moves WHERE wallet_id = ? AND dir = 'out'").get(w.id) as Row;
  db.prepare("UPDATE kept_wallets SET balance = ?, balance_at = ?, last_out_at = ?, error = NULL WHERE id = ?").run(balance.toString(), now, last.at == null ? null : Number(last.at), w.id);
  return found;
}

// ---------------------------------------------------------------- events, the feed and following

export interface KeptEvent {
  id: string;
  address: string;
  kind: "update" | "move" | "broken" | "liquidity" | "copycat";
  ref: string;
  title: string;
  body: string;
  url: string;
  at: number;
}

export function addEvent(db: Db, address: string, kind: KeptEvent["kind"], ref: string, title: string, body: string, url: string, at: number): void {
  db.prepare("INSERT OR IGNORE INTO kept_events (id, address, kind, ref, title, body, url, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(randomId(), address, kind, ref, title.slice(0, 140), body.slice(0, 300), url, at);
}

export function eventsOf(db: Db, address: string, limit = 50): KeptEvent[] {
  return (db.prepare("SELECT * FROM kept_events WHERE address = ? ORDER BY at DESC, id LIMIT ?").all(address.toLowerCase(), limit) as Row[]).map((r) => ({
    id: String(r.id),
    address: String(r.address),
    kind: String(r.kind) as KeptEvent["kind"],
    ref: String(r.ref),
    title: String(r.title),
    body: String(r.body),
    url: String(r.url),
    at: Number(r.at),
  }));
}

/** Broken promise periods since the events began become events (older ones stay in the records only). */
function brokenToEvents(db: Db, nowMs: number): number {
  let since = getMeta(db, "events_since");
  if (!since) {
    since = new Date(nowMs).toISOString();
    setMeta(db, "events_since", since);
  }
  const rows = db
    .prepare("SELECT r.* FROM kept_records r WHERE r.kind = 'period' AND r.created_at >= ? AND NOT EXISTS (SELECT 1 FROM kept_events e WHERE e.kind = 'broken' AND e.ref = r.id)")
    .all(since) as Row[];
  let n = 0;
  for (const r of rows) {
    const record = JSON.parse(String(r.record)) as Row;
    if (record.result !== "broken") continue;
    const token = getToken(db, String(r.address));
    if (!token) continue;
    addEvent(db, token.address, "broken", String(r.id), `${token.name}, a promise broke`, `A ${String(record.kind)} promise was not kept for the period that ended ${new Date(String(record.to)).toUTCString().slice(5, 16)}.`, `/kept/${token.address}#promises-title`, Date.parse(String(r.created_at)));
    n++;
  }
  return n;
}

/** The server's VAPID keys: from the settings when set, otherwise made once and kept in the database. */
export function vapidKeys(db: Db): { publicKey: string; privateKey: string } {
  const pub = process.env.SIGIL_KEPT_VAPID_PUBLIC?.trim();
  const priv = process.env.SIGIL_KEPT_VAPID_PRIVATE?.trim();
  if (pub && priv) return { publicKey: pub, privateKey: priv };
  const stored = getMeta(db, "vapid");
  if (stored) return JSON.parse(stored);
  const made = webpush.generateVAPIDKeys();
  setMeta(db, "vapid", JSON.stringify(made));
  return made;
}

export interface PushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

const b64urlOk = (v: unknown, min: number, max: number) => typeof v === "string" && v.length >= min && v.length <= max && /^[A-Za-z0-9_-]+={0,2}$/.test(v);

/** Push services a browser may hand out. Anything else is refused, so the server only ever posts to them. */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^web\.push\.apple\.com$/, /\.notify\.windows\.com$/, /^push\.services\.mozilla\.com$/];

export function follow(db: Db, address: string, sub: unknown, nowMs = Date.now()): { following: boolean } {
  const token = getToken(db, address);
  if (!token || token.hidden || !token.verified) throw new HttpError(409, "Only verified tokens can be followed.", "kept_not_verified");
  const s = sub as PushSubscriptionInput;
  let host = "";
  try {
    const u = new URL(String(s?.endpoint ?? ""));
    host = u.protocol === "https:" ? u.hostname : "";
  } catch {
    host = "";
  }
  if (!host || String(s.endpoint).length > 1000 || !PUSH_HOSTS.some((re) => re.test(host))) throw new HttpError(400, "That is not a browser's push address.", "invalid");
  if (!b64urlOk(s.keys?.p256dh, 40, 200) || !b64urlOk(s.keys?.auth, 10, 60)) throw new HttpError(400, "That is not a browser's push address.", "invalid");
  db.prepare(
    `INSERT INTO kept_follows (id, address, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (address, endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, failures = 0`,
  ).run(randomId(), token.address, s.endpoint, s.keys.p256dh, s.keys.auth, new Date(nowMs).toISOString());
  return { following: true };
}

export function unfollow(db: Db, address: string, endpoint: unknown): { following: boolean } {
  db.prepare("DELETE FROM kept_follows WHERE address = ? AND endpoint = ?").run(String(address).toLowerCase(), String(endpoint ?? ""));
  return { following: false };
}

export function followerCount(db: Db, address: string): number {
  return Number((db.prepare("SELECT COUNT(*) AS n FROM kept_follows WHERE address = ?").get(address.toLowerCase()) as Row).n);
}

export type PushSender = (sub: webpush.PushSubscription, payload: string, options: webpush.RequestOptions) => Promise<{ statusCode: number }>;

/** Sends every event not sent yet to the token's followers. A subscription the push service says is gone is dropped. */
export async function sendPushes(db: Db, send: PushSender = (s, p, o) => webpush.sendNotification(s, p, o), nowMs = Date.now()): Promise<{ events: number; sent: number; dropped: number }> {
  const events = db.prepare("SELECT * FROM kept_events WHERE pushed = 0 ORDER BY at LIMIT 100").all() as Row[];
  if (!events.length) return { events: 0, sent: 0, dropped: 0 };
  const keys = vapidKeys(db);
  const vapidDetails = { subject: site.url.startsWith("https://") ? site.url : "https://sigilvault.fun", publicKey: keys.publicKey, privateKey: keys.privateKey };
  let sent = 0;
  let dropped = 0;
  for (const e of events) {
    // Mark first: a crash halfway never sends the same event twice.
    db.prepare("UPDATE kept_events SET pushed = 1 WHERE id = ?").run(String(e.id));
    // Old news is not pushed (a server that was down for a day sends nothing stale).
    if (Number(e.at) < nowMs - DAY_MS) continue;
    const payload = JSON.stringify({ title: String(e.title), body: String(e.body), url: `${site.url}${String(e.url)}`, tag: `kept-${String(e.id)}` });
    const follows = db.prepare("SELECT * FROM kept_follows WHERE address = ?").all(String(e.address)) as Row[];
    for (const fo of follows) {
      try {
        await send({ endpoint: String(fo.endpoint), keys: { p256dh: String(fo.p256dh), auth: String(fo.auth) } }, payload, { TTL: 86_400, vapidDetails, timeout: 15_000, urgency: "normal" });
        sent++;
        if (Number(fo.failures) > 0) db.prepare("UPDATE kept_follows SET failures = 0 WHERE id = ?").run(String(fo.id));
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410 || Number(fo.failures) >= 20) {
          db.prepare("DELETE FROM kept_follows WHERE id = ?").run(String(fo.id));
          dropped++;
        } else db.prepare("UPDATE kept_follows SET failures = failures + 1 WHERE id = ?").run(String(fo.id));
      }
    }
  }
  return { events: events.length, sent, dropped };
}

// ---------------------------------------------------------------- the five-minute round

let watching = false;

/** Every few minutes: each team wallet read from the chain, broken promises turned into events, and every new event pushed. */
export async function keptWatchTick(db: Db, deps: WatchDeps & { send?: PushSender; force?: boolean } = {}): Promise<string | null> {
  if (!keptConfig.on || watching) return null;
  const now = deps.now ?? Date.now();
  const last = Number(getMeta(db, "watch_at") ?? 0);
  if (!deps.force && now - last < 4 * 60_000) return null;
  watching = true;
  setMeta(db, "watch_at", String(now));
  try {
    const verified = (db.prepare("SELECT address FROM kept_tokens WHERE verified = 1 AND hidden = 0").all() as Row[]).map((r) => String(r.address));
    const notes: string[] = [];
    // The market first: prices and pools make a move into a pool a sell, and the liquidity is watched.
    try {
      await readMarket(db, verified, deps.fetch ?? fetch, now);
      notes.push(`liquidity: ${liquidityWatch(db, now)} drops`);
    } catch (err) {
      notes.push(`market failed: ${(err as Error).message}`);
    }
    // Wallets found on the chain, once for each verified token.
    let discovered = 0;
    for (const address of verified) {
      try {
        discovered += await discoverWallets(db, address, deps);
      } catch (err) {
        setMeta(db, `found_error:${address}`, (err as Error).message.slice(0, 200));
      }
    }
    if (discovered) notes.push(`${discovered} wallets found on chain`);
    try {
      const copies = await findCopies(db, deps.fetch ?? fetch, now);
      if (copies != null) notes.push(`copies: ${copies} new`);
    } catch (err) {
      notes.push(`copies failed: ${(err as Error).message}`);
    }
    const wallets = (
      db
        .prepare(
          `SELECT w.* FROM kept_wallets w JOIN kept_tokens t ON t.address = w.address
           WHERE w.removed_at IS NULL AND t.verified = 1 AND t.hidden = 0
           AND EXISTS (SELECT 1 FROM kept_claims c WHERE c.id = w.claim_id AND c.state = 'approved')`,
        )
        .all() as Row[]
    ).map(toWallet);
    let moves = 0;
    let failed = 0;
    for (const w of wallets) {
      try {
        moves += await watchWallet(db, w, deps);
      } catch (err) {
        failed++;
        db.prepare("UPDATE kept_wallets SET error = ? WHERE id = ?").run((err as Error).message.slice(0, 200), w.id);
      }
    }
    const broken = brokenToEvents(db, now);
    const push = await sendPushes(db, deps.send, now);
    return [`wallets: ${wallets.length} read${failed ? `, ${failed} failed` : ""}, ${moves} new moves out`, ...notes, `${broken} broken`, `pushed ${push.sent}${push.dropped ? `, ${push.dropped} gone` : ""}`].join("; ");
  } finally {
    watching = false;
  }
}

// ---------------------------------------------------------------- the monthly card

export interface CardStats {
  token: Pick<KeptToken, "address" | "name" | "symbol" | "logo">;
  month: string;
  verifiedSince: string;
  daysVerified: number;
  promises: { kept: number; decided: number; running: number };
  updatesThisMonth: number;
  wallets: { label: string; heldDays: number | null; since: number }[];
  links: number;
}

/** The numbers on a verified token's monthly Kept card. */
export function cardStats(db: Db, address: string, nowMs = Date.now()): CardStats | null {
  const token = getToken(db, address);
  const claim = token?.verified ? approvedClaim(db, token.address) : null;
  if (!token || token.hidden || !claim) return null;
  const since = claim.decidedAt ?? claim.createdAt;
  const monthStart = Date.UTC(new Date(nowMs).getUTCFullYear(), new Date(nowMs).getUTCMonth(), 1);
  const periods = db
    .prepare("SELECT pe.state AS state FROM kept_periods pe JOIN kept_promises p ON p.id = pe.promise_id WHERE p.address = ? AND p.state = 'approved'")
    .all(token.address) as Row[];
  const kept = periods.filter((p) => p.state === "kept").length;
  const broken = periods.filter((p) => p.state === "broken").length;
  const running = Number((db.prepare("SELECT COUNT(*) AS n FROM kept_promises WHERE address = ? AND state = 'approved'").get(token.address) as Row).n);
  const updatesThisMonth = Number((db.prepare("SELECT COUNT(*) AS n FROM kept_updates WHERE address = ? AND created_at >= ?").get(token.address, new Date(monthStart).toISOString()) as Row).n);
  const wallets = walletsOf(db, token.address).map((w) => {
    const from = w.lastOutAt ?? w.watchFrom;
    return { label: w.label, heldDays: w.scanTime == null ? null : Math.floor((nowMs - from) / DAY_MS), since: from };
  });
  return {
    token: short(token),
    month: new Date(nowMs).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }),
    verifiedSince: since,
    daysVerified: Math.max(1, Math.floor((nowMs - Date.parse(since)) / DAY_MS) + 1),
    promises: { kept, decided: kept + broken, running },
    updatesThisMonth,
    wallets,
    links: linksOf(db, token.address).length,
  };
}

// ---------------------------------------------------------------- the market: price, pools and liquidity


/** Swap events of Uniswap v4, v3 and v2 pools: a transfer into a pool is a sale only when its transaction swapped. */
const SWAP_TOPICS = new Set([
  "0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f",
  "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67",
  "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822",
]);

export async function contractCached(rpc: Rpc, a: string, seen: Map<string, boolean>): Promise<boolean> {
  const known = seen.get(a);
  if (known !== undefined) return known;
  const code = await rpc.call<string>("eth_getCode", [a, "latest"]);
  const is = typeof code === "string" && code !== "0x" && code !== "0x0";
  seen.set(a, is);
  return is;
}

export async function swapped(rpc: Rpc, txHash: string): Promise<boolean> {
  const r = await rpc.call<{ logs?: { topics?: string[] }[] } | null>("eth_getTransactionReceipt", [txHash]);
  return (r?.logs ?? []).some((l) => SWAP_TOPICS.has(String(l.topics?.[0] ?? "").toLowerCase()));
}

export interface KeptMarket {
  address: string;
  priceUsd: number | null;
  liquidityUsd: number;
  /** The token's pools that are plain addresses (lower case): a move into one is a sell. */
  pools: string[];
  /** When its first pool was made, from the listing. */
  launchedAt: number | null;
  at: number;
}

export function marketOf(db: Db, address: string): KeptMarket | null {
  const r = db.prepare("SELECT * FROM kept_market WHERE address = ?").get(address.toLowerCase()) as Row | undefined;
  if (!r) return null;
  let pools: string[] = [];
  try {
    pools = JSON.parse(String(r.pools));
  } catch {
    pools = [];
  }
  return { address: String(r.address), priceUsd: r.price_usd == null ? null : Number(r.price_usd), liquidityUsd: Number(r.liquidity_usd), pools, launchedAt: r.launched_at == null ? null : Number(r.launched_at), at: Number(r.at) };
}

const numOr0 = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/** Reads each verified token's pools from DexScreener, 30 tokens a call, and keeps their liquidity for the watch. */
export async function readMarket(db: Db, addresses: string[], f: typeof fetch = fetch, nowMs = Date.now()): Promise<number> {
  let read = 0;
  for (let i = 0; i < addresses.length; i += 30) {
    const batch = addresses.slice(i, i + 30);
    const res = await f(`${keptConfig.dexUrl}/tokens/v1/robinhood/${batch.join(",")}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`DexScreener answered ${res.status}`);
    const pairs = (await res.json()) as Row[];
    const by = new Map<string, { price: number | null; best: number; liquidity: number; pools: Set<string>; launched: number | null }>();
    for (const pair of Array.isArray(pairs) ? pairs : []) {
      if (pair.chainId !== undefined && pair.chainId !== "robinhood") continue;
      const base = String((pair.baseToken as Row | undefined)?.address ?? "").toLowerCase();
      if (!batch.includes(base)) continue;
      const m = by.get(base) ?? { price: null, best: -1, liquidity: 0, pools: new Set<string>(), launched: null };
      const liquidity = numOr0((pair.liquidity as Row | undefined)?.usd);
      m.liquidity += liquidity;
      const price = Number(pair.priceUsd);
      if (Number.isFinite(price) && price > 0 && liquidity > m.best) {
        m.price = price;
        m.best = liquidity;
      }
      const pool = String(pair.pairAddress ?? "").toLowerCase();
      if (isAddress(pool)) m.pools.add(pool);
      else if (/^0x[0-9a-f]{64}$/.test(pool)) m.pools.add(v4PoolManager());
      const created = Number(pair.pairCreatedAt);
      if (Number.isFinite(created) && created > 0) m.launched = m.launched == null ? created : Math.min(m.launched, created);
      by.set(base, m);
    }
    for (const [address, m] of by) {
      db.prepare(
        `INSERT INTO kept_market (address, price_usd, liquidity_usd, pools, launched_at, at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (address) DO UPDATE SET price_usd = excluded.price_usd, liquidity_usd = excluded.liquidity_usd, pools = excluded.pools,
           launched_at = COALESCE(excluded.launched_at, kept_market.launched_at), at = excluded.at`,
      ).run(address, m.price, m.liquidity, JSON.stringify([...m.pools]), m.launched, nowMs);
      db.prepare("INSERT OR REPLACE INTO kept_liquidity (address, at, usd) VALUES (?, ?, ?)").run(address, nowMs, m.liquidity);
      read++;
    }
  }
  db.prepare("DELETE FROM kept_liquidity WHERE at < ?").run(nowMs - 2 * DAY_MS);
  return read;
}

/** A fall that counts: from a peak of at least LIQUIDITY_FLOOR within the last hour, to 70% of it or less. */
export const LIQUIDITY_DROP = 0.3;
export const LIQUIDITY_FLOOR = 5_000;

/** Tells followers when a verified token's liquidity fell by 30% or more within the hour. Once in six hours at most. */
export function liquidityWatch(db: Db, nowMs = Date.now()): number {
  let n = 0;
  const rows = db.prepare("SELECT m.* FROM kept_market m JOIN kept_tokens t ON t.address = m.address WHERE t.verified = 1 AND t.hidden = 0 AND m.at >= ?").all(nowMs - 15 * 60_000) as Row[];
  for (const r of rows) {
    const address = String(r.address);
    const now = Number(r.liquidity_usd);
    const peak = Number((db.prepare("SELECT MAX(usd) AS usd FROM kept_liquidity WHERE address = ? AND at >= ? AND at < ?").get(address, nowMs - 65 * 60_000, Number(r.at)) as Row).usd ?? 0);
    if (peak < LIQUIDITY_FLOOR || now > peak * (1 - LIQUIDITY_DROP)) continue;
    const recent = db.prepare("SELECT 1 FROM kept_events WHERE address = ? AND kind = 'liquidity' AND at >= ?").get(address, nowMs - 6 * 3_600_000);
    if (recent) continue;
    const token = getToken(db, address)!;
    const pct = Math.round((1 - now / peak) * 100);
    addEvent(db, address, "liquidity", `${address}:${nowMs}`, `${token.name}, liquidity fell ${pct}%`, `Liquidity across its pools fell from ${usdText(peak)} to ${usdText(now)} within the hour.`, `/kept/${address}#watch-title`, nowMs);
    n++;
  }
  return n;
}

// ---------------------------------------------------------------- copies of a verified token

/**
 * Once an hour: tokens on the chain with the same name or ticker as a verified one, found on DexScreener, are
 * written to the list and, when their pool is newer than the verification, followers of the real one are told.
 * Returns how many were new, or null when it did not run.
 */
export async function findCopies(db: Db, f: typeof fetch = fetch, nowMs = Date.now()): Promise<number | null> {
  const last = Number(getMeta(db, "copies_at") ?? 0);
  if (nowMs - last < 55 * 60_000) return null;
  setMeta(db, "copies_at", String(nowMs));
  let n = 0;
  const verified = (db.prepare("SELECT address FROM kept_tokens WHERE verified = 1 AND hidden = 0").all() as Row[]).map((r) => getToken(db, String(r.address))!);
  for (const t of verified) {
    const claim = approvedClaim(db, t.address);
    if (!claim) continue;
    const since = Date.parse(claim.decidedAt ?? claim.createdAt);
    const seen = new Map<string, { name: string; symbol: string; liquidity: number; volume: number; created: number | null }>();
    for (const q of new Set([t.symbol, t.name])) {
      let pairs: Row[] = [];
      try {
        const res = await f(`${keptConfig.dexUrl}/latest/dex/search?q=${encodeURIComponent(q)}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
        if (!res.ok) continue;
        pairs = ((await res.json()) as { pairs?: Row[] }).pairs ?? [];
      } catch {
        continue;
      }
      for (const pair of pairs) {
        if (pair.chainId !== "robinhood") continue;
        const base = (pair.baseToken ?? {}) as Row;
        const address = String(base.address ?? "").toLowerCase();
        if (!isAddress(address) || address === t.address) continue;
        const name = String(base.name ?? "");
        const symbol = String(base.symbol ?? "");
        const same = name.trim().toLowerCase() === t.name.trim().toLowerCase() || symbol.trim().toLowerCase() === t.symbol.trim().toLowerCase();
        if (!same) continue;
        const was = seen.get(address);
        const created = Number(pair.pairCreatedAt);
        seen.set(address, {
          name,
          symbol,
          liquidity: (was?.liquidity ?? 0) + numOr0((pair.liquidity as Row | undefined)?.usd),
          volume: (was?.volume ?? 0) + numOr0((pair.volume as Row | undefined)?.h24),
          created: Number.isFinite(created) && created > 0 ? Math.min(created, was?.created ?? created) : (was?.created ?? null),
        });
      }
    }
    for (const [address, c] of seen) {
      const known = getToken(db, address);
      if (known?.verified) continue;
      if (!known) upsertToken(db, { address, name: c.name, symbol: c.symbol, liquidityUsd: c.liquidity, volumeUsd: c.volume, pools: 1, links: [] }, new Date(nowMs).toISOString());
      const firstSeen = known ? Date.parse(known.firstSeenAt) : nowMs;
      const born = c.created ?? firstSeen;
      if (born < since) continue;
      const ref = `${t.address}:${address}`;
      const before = db.prepare("SELECT 1 FROM kept_events WHERE kind = 'copycat' AND ref = ?").get(ref);
      if (before) continue;
      addEvent(
        db,
        t.address,
        "copycat",
        ref,
        `${t.name}, a copy appeared`,
        `A new token named ${c.name} (${c.symbol}) trades at ${address.slice(0, 6)}...${address.slice(-4)}. The verified ${t.symbol} contract is ${t.address.slice(0, 6)}...${t.address.slice(-4)}.`,
        `/kept/${t.address}#same`,
        nowMs,
      );
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------- team wallets found on the chain

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const DEAD_ADDRESS = "0x000000000000000000000000000000000000dead";
export const MAX_FOUND = 6;

async function isContract(rpc: Rpc, a: string): Promise<boolean> {
  const code = await rpc.call<string>("eth_getCode", [a, "latest"]);
  return typeof code === "string" && code !== "0x" && code !== "0x0";
}

async function supplyOf(rpc: Rpc, token: string): Promise<bigint> {
  return BigInt(await rpc.call<string>("eth_call", [{ to: token, data: "0x18160ddd" }, "latest"]));
}

const pctText = (part: bigint, whole: bigint) => {
  const v = Number((part * 10_000n) / (whole || 1n)) / 100;
  return `${v >= 10 ? Math.round(v) : v.toLocaleString("en-US", { maximumFractionDigits: 1 })}%`;
};

/**
 * Finds a verified token's team-side wallets from the chain itself, once: the wallet that sent the transaction
 * creating the token, wallets (not contracts) that got half a percent or more of the supply when it was made,
 * and wallets that got one percent or more in the first minute of its first pool. They are watched like the
 * wallets a team names, marked as found on the chain, and a team cannot remove them.
 */
export async function discoverWallets(db: Db, address: string, deps: WatchDeps = {}): Promise<number> {
  const token = getToken(db, address);
  const claim = token?.verified ? approvedClaim(db, token.address) : null;
  if (!token || !claim || getMeta(db, `found:${token.address}`)) return 0;
  const market = marketOf(db, token.address);
  if (!market?.launchedAt) return 0;
  const now = deps.now ?? Date.now();
  const rpc = deps.rpc ?? rpcClient(keptConfig.rpc, { fetch: deps.fetch });
  const times = new Map<number, number>();
  const head = await headBlock(rpc);
  const launch = Math.min(await blockAtTime(rpc, market.launchedAt, head, times), head);
  const headTime = await blockTime(rpc, head, times);
  const launchTime = await blockTime(rpc, launch, times);
  const perSecond = head > launch && headTime > launchTime ? (head - launch) / ((headTime - launchTime) / 1000) : 1;
  const supply = await supplyOf(rpc, token.address);
  const found = new Map<string, { label: string; reason: string }>();
  const skip = new Set([ZERO_ADDRESS, DEAD_ADDRESS, token.address, ...market.pools]);

  // 1. The mint: up to three days before the first pool until an hour after it.
  const mints: { to: string; amount: bigint; tx: string; block: number }[] = [];
  await readLogs(rpc, token.address, [[TRANSFER, pad(ZERO_ADDRESS)]], Math.max(0, launch - Math.round(perSecond * 3 * 86_400)), Math.min(head, launch + Math.round(perSecond * 3_600)), (logs) => {
    for (const log of logs) mints.push({ to: `0x${log.topics[2]?.slice(-40) ?? ""}`.toLowerCase(), amount: BigInt(log.data === "0x" ? 0 : log.data), tx: log.transactionHash, block: Number(BigInt(log.blockNumber)) });
  }, deps.span);
  mints.sort((a, b) => a.block - b.block);
  if (mints[0]) {
    const tx = await rpc.call<{ from?: string } | null>("eth_getTransactionByHash", [mints[0].tx]);
    const creator = String(tx?.from ?? "").toLowerCase();
    if (isAddress(creator) && !skip.has(creator)) found.set(creator, { label: "Creator wallet", reason: "Sent the transaction that created the token" });
  }
  const minted = new Map<string, bigint>();
  for (const m of mints) minted.set(m.to, (minted.get(m.to) ?? 0n) + m.amount);
  for (const [to, amount] of minted) {
    if (skip.has(to) || found.has(to) || amount * 200n < supply) continue;
    if (await isContract(rpc, to)) continue;
    found.set(to, { label: "Launch supply", reason: `Got ${pctText(amount, supply)} of the supply when it was created` });
  }

  // 2. The first minute of trading.
  const got = new Map<string, bigint>();
  await readLogs(rpc, token.address, [[TRANSFER]], launch, Math.min(head, launch + Math.max(1, Math.round(perSecond * 60))), (logs) => {
    for (const log of logs) {
      const from = `0x${log.topics[1]?.slice(-40) ?? ""}`.toLowerCase();
      const to = `0x${log.topics[2]?.slice(-40) ?? ""}`.toLowerCase();
      if (from === ZERO_ADDRESS || from === to) continue;
      got.set(to, (got.get(to) ?? 0n) + BigInt(log.data === "0x" ? 0 : log.data));
    }
  }, deps.span);
  const early = [...got].filter(([to, amount]) => !skip.has(to) && !found.has(to) && amount * 100n >= supply).sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0));
  for (const [to, amount] of early) {
    if (found.size >= MAX_FOUND) break;
    if (await isContract(rpc, to)) continue;
    found.set(to, { label: EARLY_BUYER, reason: `Got ${pctText(amount, supply)} of the supply in the first minute of trading` });
  }

  // Written once, as sealed records, and watched from a week back like the wallets a team names.
  let n = 0;
  tx(db, () => {
    const named = new Set(walletsOf(db, token.address).map((w) => w.wallet));
    for (const [wallet, f] of [...found].slice(0, MAX_FOUND)) {
      if (named.has(wallet)) continue;
      const id = randomId();
      const record = addRecord(db, token.address, "wallet", id, { wallet, label: f.label, found: "chain", reason: f.reason }, now);
      db.prepare("INSERT INTO kept_wallets (id, address, claim_id, wallet, label, created_at, record_id, watch_from, source, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'chain', ?)").run(
        id,
        token.address,
        claim.id,
        wallet,
        f.label,
        new Date(now).toISOString(),
        record.id,
        now - WALLET_HISTORY_DAYS * DAY_MS,
        f.reason,
      );
      n++;
    }
    setMeta(db, `found:${token.address}`, new Date(now).toISOString());
  });
  return n;
}

// ---------------------------------------------------------------- what the extension reads

/** Every verified token with its official hosts, links and wallets, and the listed tokens that share a verified one's name. */
/** How long a warning shows next to a token in the extension and on the badge. */
export const ALERT_DAYS = 7;

export interface KeptAlert {
  kind: "sold" | "liquidity" | "broken";
  title: string;
  at: number;
  url: string;
}

/**
 * The warnings a visitor should see next to a token right now, newest first: a team wallet sold, liquidity fell
 * sharply, or a promise broke, in the last week. A broken period of a promise Kept later withdrew is left out.
 */
export function alertsOf(db: Db, address: string, nowMs = Date.now()): KeptAlert[] {
  const since = nowMs - ALERT_DAYS * 86_400_000;
  const rows = db
    .prepare("SELECT * FROM kept_events WHERE address = ? AND at >= ? AND kind IN ('move', 'liquidity', 'broken') ORDER BY at DESC LIMIT 20")
    .all(address.toLowerCase(), since) as Row[];
  const out: KeptAlert[] = [];
  for (const r of rows) {
    const kind = String(r.kind);
    const title = String(r.title);
    if (kind === "move" && !title.includes("team wallet sold")) continue;
    if (kind === "broken") {
      const rec = db.prepare("SELECT record FROM kept_records WHERE id = ?").get(String(r.ref)) as Row | undefined;
      const promiseId = rec ? (JSON.parse(String(rec.record)) as { promise?: string }).promise : undefined;
      const state = promiseId ? (db.prepare("SELECT state FROM kept_promises WHERE id = ?").get(promiseId) as Row | undefined)?.state : undefined;
      if (state !== "approved") continue;
    }
    out.push({ kind: kind === "move" ? "sold" : (kind as "liquidity" | "broken"), title, at: Number(r.at), url: String(r.url) });
    if (out.length >= 3) break;
  }
  return out;
}

export interface KeptStatus {
  address: string;
  /** verified: its team proved it; unclaimed: listed, not claimed yet; unknown: not in Kept. */
  state: "verified" | "unclaimed" | "unknown";
  name: string | null;
  symbol: string | null;
  score: { kept: number; decided: number } | null;
  alerts: KeptAlert[];
  /** A verified token this one copies by name or ticker, when it is a copy. */
  copyOf: string | null;
  /** Kept v3: verified with clean supply checks (no hidden insider supply, sellable, no owner powers). */
  clean: boolean;
  /** Kept v3: the last sell test, when there is one: whether it sold, and the highest tax it found. */
  sell: { sold: boolean; maxTax: number | null; at: number } | null;
  page: string;
}

/** Kept v3's verdicts, read straight from storage (the modules that make them depend on this one). */
export function cleanFlag(db: Db, address: string): boolean {
  const v = getMeta(db, `clean:${address.toLowerCase()}`);
  try {
    return v ? Boolean((JSON.parse(v) as { clean?: boolean }).clean) : false;
  } catch {
    return false;
  }
}

function sellSummary(db: Db, address: string): KeptStatus["sell"] {
  const r = db.prepare("SELECT result, at FROM kept_scans WHERE address = ? AND kind = 'sell'").get(address.toLowerCase()) as Row | undefined;
  if (!r) return null;
  try {
    const t = JSON.parse(String(r.result)) as { outcome: string; buyTax: number | null; transferTax: number | null; sellTax: number | null };
    if (t.outcome === "no_pool") return null;
    const taxes = [t.buyTax, t.transferTax, t.sellTax].filter((v): v is number => typeof v === "number");
    return { sold: t.outcome === "sold", maxTax: taxes.length ? Math.max(...taxes) : null, at: Number(r.at) };
  } catch {
    return null;
  }
}

/** What Kept knows about each address, for apps that show it next to the tokens they list. Up to 50 at once. */
export function statusOf(db: Db, addresses: string[], nowMs = Date.now()): KeptStatus[] {
  const out: KeptStatus[] = [];
  for (const raw of [...new Set(addresses.map((a) => a.toLowerCase()))].slice(0, 50)) {
    if (!isAddress(raw)) continue;
    const t = getToken(db, raw);
    const page = `${site.url}/kept/${raw}`;
    if (!t || t.hidden) {
      out.push({ address: raw, state: "unknown", name: null, symbol: null, score: null, alerts: [], copyOf: null, clean: false, sell: sellSummary(db, raw), page });
      continue;
    }
    const verified = t.verified && Boolean(approvedClaim(db, t.address));
    let copyOf: string | null = null;
    if (!verified) {
      const real = db
        .prepare("SELECT address FROM kept_tokens WHERE (name_key = ? OR lower(symbol) = lower(?)) AND address <> ? AND verified = 1 AND hidden = 0 LIMIT 1")
        .get(t.name.trim().toLowerCase().replace(/\s+/g, " "), t.symbol, t.address) as Row | undefined;
      copyOf = real ? String(real.address) : null;
    }
    out.push({
      address: raw,
      state: verified ? "verified" : "unclaimed",
      name: t.name,
      symbol: t.symbol,
      score: verified ? tokenScore(db, t.address) : null,
      alerts: verified ? alertsOf(db, t.address, nowMs) : [],
      copyOf,
      clean: verified && cleanFlag(db, t.address),
      sell: sellSummary(db, t.address),
      page,
    });
  }
  return out;
}

export function officialList(db: Db, nowMs = Date.now()) {
  const tokens = (db.prepare("SELECT address FROM kept_tokens WHERE verified = 1 AND hidden = 0 ORDER BY name_key").all() as Row[]).flatMap((r) => {
    const t = getToken(db, String(r.address))!;
    const claim = approvedClaim(db, t.address);
    if (!claim) return [];
    const x = `x.com/${claim.xHandle.toLowerCase()}`;
    return [
      {
        address: t.address,
        name: t.name,
        symbol: t.symbol,
        hosts: officialHosts(db, t, claim),
        values: [...new Set([x, ...(claim.github ? [`github.com/${claim.github.toLowerCase()}`] : []), ...linksOf(db, t.address).map((l) => l.value)])],
        wallets: walletsOf(db, t.address).map((w) => w.wallet),
        pools: marketOf(db, t.address)?.pools ?? [],
        score: tokenScore(db, t.address),
        alerts: alertsOf(db, t.address, nowMs),
        clean: cleanFlag(db, t.address),
        /** Official X handles, for the extension's marks on x.com. */
        x: [...new Set([claim.xHandle.toLowerCase(), ...linksOf(db, t.address).filter((l) => l.kind === "x").map((l) => l.value.replace(/^.*x\.com\//i, "").replace(/^@/, "").toLowerCase())])],
      },
    ];
  });
  const copies: { address: string; of: string }[] = [];
  for (const t of tokens) {
    const rows = db
      .prepare("SELECT address FROM kept_tokens WHERE (name_key = ? OR lower(symbol) = lower(?)) AND address <> ? AND verified = 0 AND hidden = 0 LIMIT 50")
      .all(t.name.trim().toLowerCase().replace(/\s+/g, " "), t.symbol, t.address) as Row[];
    for (const c of rows) copies.push({ address: String(c.address), of: t.address });
  }
  // Every other listed token: a market page about one of them says the team has not claimed it yet.
  const unclaimed = (db.prepare("SELECT address FROM kept_tokens WHERE verified = 0 AND hidden = 0 ORDER BY address LIMIT 5000").all() as Row[]).map((r) => String(r.address));
  return { tokens, copies, unclaimed };
}
