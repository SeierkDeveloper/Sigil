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
import { keptSigningKey, keptUpdateHolds, KEPT_UPDATE_BODY_MAX, KEPT_UPDATE_TITLE_MAX, randomId, type KeptUpdateStatement } from "@sigil/core";
import { tx, type Db } from "./db";
import { HttpError } from "./store";
import { site } from "@/lib/site";
import { addRecord, approvedClaim, getMeta, getToken, isAddress, KEPT_CHAIN_ID, keptConfig, setMeta, type KeptClaim, type KeptToken } from "./kept";
import { checkClaimSite } from "./keptproof";
import { blockAtTime, blockTime, headBlock, readBalance, readDecimals, readLogs, rpcClient, TRANSFER, type Rpc } from "./keptchain";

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
      error TEXT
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
      PRIMARY KEY (wallet_id, tx, log_index)
    ) WITHOUT ROWID;

    -- What followers hear about: an update, a team wallet sending tokens out, a broken promise.
    CREATE TABLE IF NOT EXISTS kept_events (
      id TEXT PRIMARY KEY,
      address TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('update', 'move', 'broken')),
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

const X_HOSTS = new Set(["x.com", "twitter.com", "mobile.twitter.com", "mobile.x.com"]);

/**
 * What a link or address is matched on. An address is its lower-case form. A link is its host (without www.)
 * and path, with no query and no trailing slash; the path keeps its case (invite codes are case-sensitive),
 * except on X and GitHub, whose names are not. "@name" is an X account. Null for anything else.
 */
export function normalizeLink(input: string): { value: string; url: string | null; address: boolean } | null {
  const v = input.trim();
  if (!v || v.length > 300) return null;
  if (isAddress(v)) return { value: v.toLowerCase(), url: null, address: true };
  if (/^@[A-Za-z0-9_]{1,15}$/.test(v)) return { value: `x.com/${v.slice(1).toLowerCase()}`, url: `https://x.com/${v.slice(1)}`, address: false };
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? v : `https://${v}`);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host) && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) return null;
  let path = decodeURIComponentSafe(u.pathname).replace(/\/+$/, "");
  if (X_HOSTS.has(host)) {
    const handle = path.split("/").filter(Boolean)[0] ?? "";
    if (!/^[A-Za-z0-9_]{1,15}$/.test(handle)) return { value: "x.com", url: "https://x.com", address: false };
    return { value: `x.com/${handle.toLowerCase()}`, url: `https://x.com/${handle}`, address: false };
  }
  if (host === "github.com") path = path.toLowerCase().split("/").slice(0, 3).join("/");
  return { value: `${host}${path}`, url: `https://${host}${path}`, address: false };
}

function decodeURIComponentSafe(v: string): string {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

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

function distance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 3) return 9;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)] as number[]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

const firstLabel = (host: string) => host.split(".")[0];
const SHARED_HOSTS = new Set(["x.com", "github.com", "discord.gg", "discord.com", "t.me", "linktr.ee", "medium.com", "youtube.com", "gitbook.io", "notion.site", "vercel.app", "netlify.app", "pages.dev"]);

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
      const officialHosts = [...proven.filter((p) => p.kind === "website"), ...linksOf(db, t.address).filter((l) => !["contract", "wallet", "x", "github"].includes(l.kind))]
        .map((p) => ({ host: hostOfValue(p.value), label: p.label }))
        .filter((p) => !SHARED_HOSTS.has(p.host));
      for (const o of officialHosts) {
        if (o.host === host && !out.matches.some((m) => m.token.address === t.address)) {
          add(out.sameSite, { token: short(t), kind: "website", label: o.host, source: "On the team's official website", since });
        } else if (o.host !== host && !SHARED_HOSTS.has(host)) {
          const a = firstLabel(host);
          const b = firstLabel(o.host);
          const close = (a !== b && b.length >= 4 && distance(a, b) <= 2) || (a !== b && b.length >= 5 && a.includes(b)) || (a === b && host !== o.host);
          if (close) add(out.lookalikes, { token: short(t), kind: "website", label: o.host, source: "Looks close to the team's official website", since });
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
    addEvent(db, token.address, "update", id, `${token.name}: ${s.title}`, s.body.slice(0, 180), `/kept/${token.address}#update-${id}`, nowMs);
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
}

export interface KeptMove {
  tx: string;
  logIndex: number;
  block: number;
  at: number;
  dir: "in" | "out";
  other: string;
  amount: string;
}

function toWallet(r: Row): KeptWallet {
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
    for (const id of remove) db.prepare("UPDATE kept_wallets SET removed_at = ? WHERE id = ? AND address = ? AND removed_at IS NULL").run(at, String(id), token.address);
    const live = walletsOf(db, token.address);
    if (live.length + parsed.length > MAX_WALLETS) throw new HttpError(400, `A token names up to ${MAX_WALLETS} team wallets.`, "too_many");
    for (const w of parsed) {
      if (live.some((x) => x.wallet === w.wallet)) continue;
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

async function tokenDecimals(db: Db, rpc: Rpc, token: string): Promise<number> {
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
  const insert = db.prepare("INSERT OR IGNORE INTO kept_moves (wallet_id, tx, log_index, block, at, dir, other, amount) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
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
          const r = insert.run(w.id, txHash, Number(BigInt(log.logIndex)), block, at, dir, dir === "out" ? to : from, amount);
          if (r.changes && dir === "out" && at >= named) {
            found++;
            addEvent(
              db,
              token.address,
              "move",
              `${w.id}:${txHash}:${Number(BigInt(log.logIndex))}`,
              `${token.name}: team wallet sent ${token.symbol}`,
              `${w.label} sent ${amountText(amount, decimals)} ${token.symbol} to ${to.slice(0, 6)}...${to.slice(-4)}.`,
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
  kind: "update" | "move" | "broken";
  ref: string;
  title: string;
  body: string;
  url: string;
  at: number;
}

function addEvent(db: Db, address: string, kind: KeptEvent["kind"], ref: string, title: string, body: string, url: string, at: number): void {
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
    addEvent(db, token.address, "broken", String(r.id), `${token.name}: a promise broke`, `A ${String(record.kind)} promise was not kept for the period that ended ${new Date(String(record.to)).toUTCString().slice(5, 16)}.`, `/kept/${token.address}#promises-title`, Date.parse(String(r.created_at)));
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
    return `wallets: ${wallets.length} read${failed ? `, ${failed} failed` : ""}, ${moves} new moves out; ${broken} broken; pushed ${push.sent}${push.dropped ? `, ${push.dropped} gone` : ""}`;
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
