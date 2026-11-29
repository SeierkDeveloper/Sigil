// The proof behind a claim: a file on the team's own website that holds the
// claim's token, and the token's contract address on the site's homepage. Both
// are fetched through the guarded fetch (no private addresses), with a time and
// size limit, following redirects only within the same site.

import { guardedFetch, readLimited } from "./netguard";
import { serverConfig } from "./config";
import type { ClaimChecks } from "./kept";

export const KEPT_FILE = "/.well-known/sigil-kept.txt";
const FILE_MAX = 4 * 1024;
const HOME_MAX = 2 * 1024 * 1024;
const TIMEOUT_MS = 8_000;

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

/** The site's origin as a team writes it, or null. https only (plain http only where private addresses are allowed, for local tests). */
export function siteOf(input: string): string | null {
  let u: URL;
  try {
    u = new URL(/^[a-z]+:\/\//i.test(input.trim()) ? input.trim() : `https://${input.trim()}`);
  } catch {
    return null;
  }
  const httpOk = u.protocol === "http:" && serverConfig.nodeAllowPrivate;
  if (u.protocol !== "https:" && !httpOk) return null;
  if (u.username || u.password || (!u.hostname.includes(".") && !serverConfig.nodeAllowPrivate)) return null;
  return u.origin;
}

const bare = (host: string) => host.toLowerCase().replace(/^www\./, "");

/** Fetches an address, following up to three redirects that stay on the same site (with or without www). */
async function fetchOnSite(url: string, f: Fetcher): Promise<Response> {
  const start = new URL(url);
  let at = url;
  for (let hop = 0; hop < 4; hop++) {
    const res = await f(at, { headers: { accept: "text/plain, text/html;q=0.9, */*;q=0.5", "user-agent": "SigilKept/1 (+https://sigilvault.fun/kept)" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status < 300 || res.status >= 400) return res;
    await res.body?.cancel().catch(() => undefined);
    const location = res.headers.get("location");
    if (!location) return res;
    const next = new URL(location, at);
    if (bare(next.hostname) !== bare(start.hostname) || (next.protocol !== "https:" && next.protocol !== start.protocol)) {
      throw new Error(`It redirects to another site (${next.hostname}).`);
    }
    at = next.toString();
  }
  throw new Error("It redirects too many times.");
}

const reason = (err: unknown) => {
  const e = err as Error;
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return "The site did not answer in time.";
  if (e instanceof RangeError) return "The answer was too large.";
  return e?.message || "The site could not be reached.";
};

/** Runs both checks. Each passes or says plainly what was missing. */
export async function checkClaimSite(website: string, address: string, token: string, f: Fetcher = guardedFetch): Promise<ClaimChecks> {
  const origin = siteOf(website);
  const at = new Date().toISOString();
  if (!origin) return { file: { ok: false, detail: "The website is not an https address." }, home: { ok: false, detail: "The website is not an https address." }, at };

  const file = await (async () => {
    try {
      const res = await fetchOnSite(`${origin}${KEPT_FILE}`, f);
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined);
        return { ok: false, detail: `${KEPT_FILE} answered ${res.status}.` };
      }
      const text = new TextDecoder().decode(await readLimited(res, FILE_MAX));
      const found = text.split(/\r?\n/).some((line) => line.trim() === token);
      return found ? { ok: true, detail: `${KEPT_FILE} holds the token.` } : { ok: false, detail: `${KEPT_FILE} is there, but the token is not on a line of its own.` };
    } catch (err) {
      return { ok: false, detail: reason(err) };
    }
  })();

  const home = await (async () => {
    try {
      const res = await fetchOnSite(`${origin}/`, f);
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined);
        return { ok: false, detail: `The homepage answered ${res.status}.` };
      }
      const html = new TextDecoder().decode(await readLimited(res, HOME_MAX)).toLowerCase();
      return html.includes(address.toLowerCase())
        ? { ok: true, detail: "The homepage names the contract address." }
        : { ok: false, detail: "The homepage HTML does not name the contract address. It has to be in the page as sent, not only added by a script." };
    } catch (err) {
      return { ok: false, detail: reason(err) };
    }
  })();

  return { file, home, at };
}
