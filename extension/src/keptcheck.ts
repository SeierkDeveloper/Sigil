// Sigil Kept in the browser: what a page is, measured against the list of verified tokens the extension fetched.
// It runs only here, on this device. The sites you visit and the addresses on them are never sent anywhere.

import { hostKey, looksLike } from "@sigil/core";

export interface KeptToken {
  address: string;
  name: string;
  symbol: string;
  /** Hosts the team proved or listed as its own. */
  hosts: string[];
  /** The token's trading pools, so a market page about a pool still finds its token. */
  pools?: string[];
  wallets?: string[];
  /** Warnings of the last week, newest first: a team wallet sold, liquidity fell, a promise broke. */
  alerts?: KeptAlert[];
}

export interface KeptAlert {
  kind: "sold" | "liquidity" | "broken";
  title: string;
  at: number;
}

export interface OfficialList {
  at: string;
  tokens: KeptToken[];
  /** Listed tokens that share a verified token's name or ticker. */
  copies: { address: string; of: string }[];
  /** Every other listed token: its team has not claimed it on Kept yet. */
  unclaimed?: string[];
}

type Who = Pick<KeptToken, "address" | "name" | "symbol">;

export type KeptVerdict =
  | { kind: "copy"; token: Who; copy: string }
  | { kind: "lookalike"; token: Who; official: string }
  | { kind: "warning"; token: Who; alert: KeptAlert }
  | { kind: "verified"; token: Who }
  | { kind: "official"; token: Who }
  | { kind: "unclaimed"; address: string }
  | null;

/** Sites where a page is about one token: there the addresses on the page are read. */
export const MARKET_HOSTS = ["dexscreener.com", "geckoterminal.com", "robinhoodchain.blockscout.com", "fomo.family"];

export const isMarketHost = (host: string) => MARKET_HOSTS.some((m) => hostKey(host) === m || hostKey(host).endsWith(`.${m}`));

const who = (t: KeptToken): Who => ({ address: t.address, name: t.name, symbol: t.symbol });

/** Checks that a fetched list has the shape this code reads, and nothing more. */
export function parseList(raw: unknown): OfficialList | null {
  const v = raw as OfficialList;
  if (!v || typeof v !== "object" || !Array.isArray(v.tokens) || !Array.isArray(v.copies)) return null;
  const addr = (a: unknown) => typeof a === "string" && /^0x[0-9a-f]{40}$/.test(a);
  const tokens = v.tokens
    .filter((t) => t && addr(t.address) && typeof t.name === "string" && typeof t.symbol === "string" && Array.isArray(t.hosts))
    .map((t) => ({
      address: t.address,
      name: t.name.slice(0, 80),
      symbol: t.symbol.slice(0, 32),
      hosts: t.hosts.filter((h) => typeof h === "string").map(hostKey),
      pools: (t.pools ?? []).filter(addr),
      wallets: (t.wallets ?? []).filter(addr),
      alerts: (Array.isArray(t.alerts) ? t.alerts : [])
        .filter((a) => a && (a.kind === "sold" || a.kind === "liquidity" || a.kind === "broken") && typeof a.title === "string" && Number.isFinite(a.at))
        .slice(0, 3)
        .map((a) => ({ kind: a.kind, title: a.title.slice(0, 140), at: a.at })),
    }));
  const copies = v.copies.filter((c) => c && addr(c.address) && addr(c.of));
  const unclaimed = Array.isArray(v.unclaimed) ? v.unclaimed.filter(addr).slice(0, 10_000) : [];
  return { at: String(v.at ?? ""), tokens, copies, unclaimed };
}

/**
 * What to tell the visitor about this page, the most important first: the page is about a copy of a verified
 * token; the site only looks like a verified team's site; the page is about a verified token with a warning of the
 * last week (a team wallet sold, liquidity fell, a promise broke); the page is about a verified token; the page is on
 * a verified team's own site; the page is about one listed token its team has not claimed yet. Null when Kept has
 * nothing to say.
 */
export function keptVerdict(list: OfficialList, host: string, addresses: string[], now = Date.now()): KeptVerdict {
  const h = hostKey(host);
  const seen = new Set(addresses.map((a) => a.toLowerCase()));
  const market = isMarketHost(h);
  if (market) {
    const verified = list.tokens.find((t) => seen.has(t.address) || (t.pools ?? []).some((p) => seen.has(p)));
    const copy = list.copies.find((c) => seen.has(c.address));
    // A page naming both the real token and a copy (a list of pairs) is not about the copy.
    if (copy && !verified) {
      const real = list.tokens.find((t) => t.address === copy.of);
      if (real) return { kind: "copy", token: who(real), copy: copy.address };
    }
    if (verified) {
      // A warning older than a week, or from the list's own past, is not shown.
      const alert = (verified.alerts ?? []).find((a) => a.at >= now - 7 * 86_400_000);
      return alert ? { kind: "warning", token: who(verified), alert } : { kind: "verified", token: who(verified) };
    }
    // A page about one listed token its team has not claimed yet. A list of many tokens says nothing.
    const unclaimed = new Set(list.unclaimed ?? []);
    const named = [...seen].filter((a) => unclaimed.has(a));
    if (named.length === 1) return { kind: "unclaimed", address: named[0] };
    return null;
  }
  for (const t of list.tokens) {
    for (const o of t.hosts) {
      if (h === o || h.endsWith(`.${o}`)) return { kind: "official", token: who(t) };
    }
  }
  for (const t of list.tokens) {
    for (const o of t.hosts) {
      if (looksLike(h, o)) return { kind: "lookalike", token: who(t), official: o };
    }
  }
  return null;
}

/** The 0x addresses a market page names: in its own address and its links, up to a hundred. */
export function pageAddresses(doc: Document, href: string): string[] {
  const out = new Set<string>();
  const add = (text: string) => {
    for (const m of text.matchAll(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g)) if (out.size < 100) out.add(m[0].toLowerCase());
  };
  add(href);
  for (const a of Array.from(doc.querySelectorAll("a[href]")).slice(0, 2000)) add(a.getAttribute("href") ?? "");
  return [...out];
}
