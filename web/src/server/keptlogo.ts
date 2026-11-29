// Token logos for Sigil Kept. The page may load images from this site only, so
// the server fetches each logo once a day through the guarded fetch (public
// addresses only), keeps the bytes, and serves them at /kept/logo/<address>.
// Sources in order: the logo the listings name (DexScreener, then
// GeckoTerminal), then the project site's own icon (its homepage's
// <link rel="icon">, else /favicon.ico). Only PNG, JPEG, WebP, GIF and ICO,
// recognised by their first bytes, at most 256 KB. Never SVG.

import { createHash } from "node:crypto";
import type { Db } from "./db";
import { guardedFetch, readLimited } from "./netguard";
import { serverConfig } from "./config";

type Row = Record<string, unknown>;
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

export const LOGO_MAX = 256 * 1024;
const HTML_MAX = 512 * 1024;
const DAY_MS = 86_400_000;
const TIMEOUT_MS = 8_000;

export type LogoType = "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/x-icon";

/** The image type from its first bytes, or null for anything else (SVG, HTML, AVIF...). */
export function sniffImage(b: Uint8Array): LogoType | null {
  const at = (i: number, ...v: number[]) => v.every((x, j) => b[i + j] === x);
  if (b.length < 12) return null;
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  if (at(0, 0x00, 0x00, 0x01, 0x00) && b[4] + b[5] * 256 > 0) return "image/x-icon";
  return null;
}

/** A smaller copy where the host offers one (DexScreener's image service). */
export function sizedUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.hostname === "cdn.dexscreener.com" && u.searchParams.has("width")) {
      u.searchParams.set("width", "256");
      u.searchParams.set("height", "256");
      u.searchParams.set("quality", "90");
      return u.toString();
    }
    return url;
  } catch {
    return url;
  }
}

const allowedUrl = (u: URL) => u.protocol === "https:" || (u.protocol === "http:" && serverConfig.nodeAllowPrivate);

/** Fetches an address, following up to three redirects (each one checked again), with a time limit. */
async function fetchFollowing(url: string, f: Fetcher, accept: string): Promise<Response> {
  let at = url;
  for (let hop = 0; hop < 4; hop++) {
    const u = new URL(at);
    if (!allowedUrl(u)) throw new Error("Only https addresses are fetched.");
    const res = await f(at, { headers: { accept, "user-agent": "SigilKept/1 (+https://sigilvault.fun/kept)" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status < 300 || res.status >= 400) return res;
    await res.body?.cancel().catch(() => undefined);
    const location = res.headers.get("location");
    if (!location) return res;
    at = new URL(location, at).toString();
  }
  throw new Error("Too many redirects.");
}

/** One image, if it is a real PNG, JPEG, WebP, GIF or ICO of at most 256 KB. */
export async function fetchImage(url: string, f: Fetcher = guardedFetch): Promise<{ bytes: Uint8Array; type: LogoType } | null> {
  try {
    const res = await fetchFollowing(url, f, "image/webp,image/png,image/jpeg,image/gif,image/x-icon;q=0.8");
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    if (/svg/i.test(res.headers.get("content-type") ?? "")) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > LOGO_MAX) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    const bytes = await readLimited(res, LOGO_MAX);
    const type = sniffImage(bytes);
    return type ? { bytes, type } : null;
  } catch {
    return null;
  }
}

/** The icons a homepage names, largest first, then /favicon.ico. */
export async function siteIcons(site: string, f: Fetcher = guardedFetch): Promise<string[]> {
  let origin: string;
  try {
    const u = new URL(site);
    if (!allowedUrl(u)) return [];
    origin = u.origin;
  } catch {
    return [];
  }
  const found: { url: string; size: number }[] = [];
  try {
    const res = await fetchFollowing(`${origin}/`, f, "text/html");
    if (res.status === 200) {
      const html = new TextDecoder().decode(await readLimited(res, HTML_MAX).catch(() => new Uint8Array(0)));
      for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
        const rel = /\brel\s*=\s*["']?([^"'>]+)/i.exec(tag)?.[1]?.toLowerCase() ?? "";
        const href = /\bhref\s*=\s*["']?([^"'\s>]+)/i.exec(tag)?.[1];
        if (!href || !/(^|\s)(icon|shortcut icon|apple-touch-icon|apple-touch-icon-precomposed)(\s|$)/.test(rel) || /mask-icon/.test(rel)) continue;
        if (/\.svg(\?|$)/i.test(href) || /image\/svg/i.test(tag)) continue;
        const sizes = /\bsizes\s*=\s*["']?(\d+)x\d+/i.exec(tag);
        try {
          found.push({ url: new URL(href.replace(/&amp;/g, "&"), `${origin}/`).toString(), size: sizes ? Number(sizes[1]) : rel.includes("apple") ? 180 : 32 });
        } catch {
          /* not an address */
        }
      }
    } else await res.body?.cancel().catch(() => undefined);
  } catch {
    /* the homepage could not be read: /favicon.ico is still tried */
  }
  found.sort((a, b) => b.size - a.size);
  return [...new Set([...found.map((x) => x.url), `${origin}/favicon.ico`])].slice(0, 5);
}

export interface StoredLogo {
  bytes: Uint8Array;
  type: string;
  etag: string;
}

export function getLogo(db: Db, address: string): StoredLogo | null {
  const r = db.prepare("SELECT bytes, type, etag FROM kept_logos WHERE address = ? AND bytes IS NOT NULL").get(address.toLowerCase()) as Row | undefined;
  return r ? { bytes: r.bytes as Uint8Array, type: String(r.type), etag: String(r.etag) } : null;
}

function save(db: Db, address: string, logo: { bytes: Uint8Array; type: LogoType; source: string } | null, nowMs: number): void {
  if (logo) {
    const etag = createHash("sha256").update(logo.bytes).digest("hex").slice(0, 16);
    db.prepare(
      `INSERT INTO kept_logos (address, bytes, type, etag, source, fetched_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (address) DO UPDATE SET bytes = excluded.bytes, type = excluded.type, etag = excluded.etag, source = excluded.source, fetched_at = excluded.fetched_at`,
    ).run(address, logo.bytes, logo.type, etag, logo.source, nowMs);
  } else {
    // Nothing found this time: a logo found before stays; the next try is a day later.
    db.prepare("INSERT INTO kept_logos (address, fetched_at) VALUES (?, ?) ON CONFLICT (address) DO UPDATE SET fetched_at = excluded.fetched_at").run(address, nowMs);
  }
}

/** Finds the logo for one token from its sources in order. */
export async function findLogo(token: { imageUrl: string | null; links: { kind: string; url: string }[] }, f: Fetcher = guardedFetch): Promise<{ bytes: Uint8Array; type: LogoType; source: string } | null> {
  if (token.imageUrl) {
    const img = await fetchImage(sizedUrl(token.imageUrl), f);
    if (img) return { ...img, source: token.imageUrl };
  }
  for (const site of token.links.filter((l) => l.kind === "website").slice(0, 2)) {
    for (const icon of await siteIcons(site.url, f)) {
      const img = await fetchImage(icon, f);
      if (img) return { ...img, source: icon };
    }
  }
  return null;
}

/**
 * Fetches the logos that are missing or a day old, for listed and verified
 * tokens, verified and most liquid first, a few at a time. Returns how many it tried and found.
 */
export async function refreshLogos(db: Db, opts: { fetch?: Fetcher; limit?: number; nowMs?: number; concurrency?: number } = {}): Promise<{ tried: number; found: number }> {
  const nowMs = opts.nowMs ?? Date.now();
  const rows = db
    .prepare(
      `SELECT t.address, t.image_url, t.links,
         (SELECT website FROM kept_claims c WHERE c.address = t.address AND c.state = 'approved' LIMIT 1) AS team_site
       FROM kept_tokens t LEFT JOIN kept_logos l ON l.address = t.address
       WHERE t.hidden = 0 AND (t.listed = 1 OR t.verified = 1) AND (l.address IS NULL OR l.fetched_at < ?)
       ORDER BY t.verified DESC, t.liquidity_usd DESC LIMIT ?`,
    )
    .all(nowMs - DAY_MS, opts.limit ?? 150) as Row[];
  let found = 0;
  let next = 0;
  const work = async () => {
    while (next < rows.length) {
      const r = rows[next++];
      let links: { kind: string; url: string }[] = [];
      try {
        links = JSON.parse(String(r.links ?? "[]"));
      } catch {
        links = [];
      }
      // A verified team's own site counts too, after the listing's.
      if (r.team_site) links = [...links, { kind: "website", url: String(r.team_site) }];
      const logo = await findLogo({ imageUrl: r.image_url == null ? null : String(r.image_url), links }, opts.fetch);
      save(db, String(r.address), logo, nowMs);
      if (logo) found++;
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency ?? 4, 8)) }, work));
  return { tried: rows.length, found };
}

/**
 * One token's logo, fetched now when it was never tried (a token found on demand, or one the daily round
 * has not reached). Gives up after a few seconds so a page never waits long; the daily round tries again.
 */
export async function logoNow(db: Db, address: string, opts: { fetch?: Fetcher; nowMs?: number; waitMs?: number } = {}): Promise<void> {
  const a = address.toLowerCase();
  if (db.prepare("SELECT 1 FROM kept_logos WHERE address = ?").get(a)) return;
  const r = db.prepare("SELECT image_url, links FROM kept_tokens WHERE address = ? AND hidden = 0").get(a) as Row | undefined;
  if (!r) return;
  let links: { kind: string; url: string }[] = [];
  try {
    links = JSON.parse(String(r.links ?? "[]"));
  } catch {
    links = [];
  }
  const job = findLogo({ imageUrl: r.image_url == null ? null : String(r.image_url), links }, opts.fetch).then((logo) => save(db, a, logo, opts.nowMs ?? Date.now()));
  await Promise.race([job.catch(() => undefined), new Promise((ok) => setTimeout(ok, opts.waitMs ?? 4_000))]);
}
