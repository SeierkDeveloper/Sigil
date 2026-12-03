// Sigil Kept: how a link or an address is matched against a verified team's official list, and when a website
// only looks like a team's own. The site's link check and the browser extension use these same rules, so a link
// reads the same everywhere. The extension runs them in the visitor's browser: the sites they visit are never sent.

export interface NormalLink {
  /** What is matched: a lower-case address, or host (without www.) and path. */
  value: string;
  /** The link to open, or null for an address. */
  url: string | null;
  address: boolean;
}

const X_HOSTS = new Set(["x.com", "twitter.com", "mobile.twitter.com", "mobile.x.com"]);
const isAddress = (v: string) => /^0x[0-9a-fA-F]{40}$/.test(v);

function decodePath(v: string): string {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

/**
 * What a link or address is matched on. An address is its lower-case form. A link is its host (without www.)
 * and path, with no query and no trailing slash; the path keeps its case (invite codes are case-sensitive),
 * except on X and GitHub, whose names are not. "@name" is an X account. Null for anything else.
 */
export function normalizeLink(input: string): NormalLink | null {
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
  const host = hostKey(u.hostname);
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(host)) return null;
  let path = decodePath(u.pathname).replace(/\/+$/, "");
  if (X_HOSTS.has(host)) {
    const handle = path.split("/").filter(Boolean)[0] ?? "";
    if (!/^[A-Za-z0-9_]{1,15}$/.test(handle)) return { value: "x.com", url: "https://x.com", address: false };
    return { value: `x.com/${handle.toLowerCase()}`, url: `https://x.com/${handle}`, address: false };
  }
  if (host === "github.com") path = path.toLowerCase().split("/").slice(0, 3).join("/");
  return { value: `${host}${path}`, url: `https://${host}${path}`, address: false };
}

/** A hostname as Kept compares it: lower case, without www. and a trailing dot. */
export function hostKey(hostname: string): string {
  return hostname.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
}

/** Hosts many projects share: a page there is nobody's own site, and nothing is a lookalike of them. */
export const SHARED_HOSTS = new Set([
  "x.com",
  "twitter.com",
  "github.com",
  "discord.gg",
  "discord.com",
  "t.me",
  "linktr.ee",
  "medium.com",
  "youtube.com",
  "gitbook.io",
  "notion.site",
  "vercel.app",
  "netlify.app",
  "pages.dev",
  "dexscreener.com",
  "geckoterminal.com",
  "google.com",
]);

function distance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 3) return 9;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)] as number[]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

/**
 * Whether a host only looks like a team's official host: one or two letters off its name (alhpa.xyz for
 * alpha.xyz), its name wrapped in another (alpha-claim.xyz), or its name on another ending (alpha.xyz.co).
 * Never true for the official host itself or for shared hosts.
 */
export function looksLike(host: string, official: string): boolean {
  const h = hostKey(host);
  const o = hostKey(official);
  if (h === o || SHARED_HOSTS.has(h) || SHARED_HOSTS.has(o)) return false;
  // A subdomain of the official site is the team's own.
  if (h.endsWith(`.${o}`)) return false;
  const a = h.split(".")[0];
  const b = o.split(".")[0];
  if (a === b) return true;
  if (b.length >= 4 && distance(a, b) <= 2) return true;
  if (b.length >= 5 && a.includes(b)) return true;
  return false;
}
