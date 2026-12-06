// The steps of Sigil Kept: a team claims a token, proves it on its site, Sigil
// approves (or rejects) the claim and each promise, and may revoke a
// verification or hide a page. Every approval and revocation is a sealed record.
// keptTick runs the hourly listing and promise check.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { randomId, toBase64Url } from "@sigil/core";
import { tx, type Db } from "./db";
import { HttpError } from "./store";
import {
  addRecord,
  approvedClaim,
  assertToken,
  getClaim,
  getMeta,
  getToken,
  keptConfig,
  refreshListing,
  setMeta,
  toClaim,
  type KeptClaim,
  type KeptToken,
  type ListingDeps,
} from "./kept";
import { checkClaimSite, siteOf } from "./keptproof";
import { refreshLogos } from "./keptlogo";
import { checkDates, checkLockers, checkPromises, describePromise, getPromise, LockerError, promiseShape, startOf, toPromise, type CheckDeps, type KeptPromise, type PromiseInput, type Rpc } from "./keptchain";

type Row = Record<string, unknown>;
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

export const MAX_PROMISES_AT_ONCE = 10;
const MAX_PROMISES_PER_TOKEN = 30;
const MAX_OPEN_CLAIMS = 20;

const now = () => new Date().toISOString();
const sha = (v: string) => createHash("sha256").update(v, "utf8").digest("hex");

/** "@name", "x.com/name" or "https://x.com/name" to "name". */
export function xHandleOf(input: string): string | null {
  let v = input.trim();
  const m = /^(?:https?:\/\/)?(?:www\.)?(?:x|twitter)\.com\/([^/?#]+)/i.exec(v);
  if (m) v = m[1];
  v = v.replace(/^@/, "");
  return /^[A-Za-z0-9_]{1,15}$/.test(v) ? v : null;
}

/** "owner/name" or a github.com address to "owner/name". */
export function githubRepoOf(input: string): string | null {
  let v = input.trim().replace(/\.git$/, "").replace(/\/$/, "");
  const m = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/?#]+\/[^/?#]+)/i.exec(v);
  if (m) v = m[1];
  return /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(v) ? v : null;
}

/** Parses the promises a team sends; every problem is named with its place in the list. */
export function parsePromises(list: unknown, nowMs = Date.now()): PromiseInput[] {
  if (!Array.isArray(list)) throw new HttpError(400, "Promises are sent as a list.", "invalid");
  if (list.length > MAX_PROMISES_AT_ONCE) throw new HttpError(400, `Up to ${MAX_PROMISES_AT_ONCE} promises at once.`, "invalid");
  return list.map((item, i) => {
    const r = promiseShape.safeParse(item);
    if (!r.success) {
      const issue = r.error.issues[0];
      throw new HttpError(400, `Promise ${i + 1}: ${issue.path.length ? `${issue.path.join(".")}: ` : ""}${issue.message}.`.replace(/\.\.$/, "."), "invalid");
    }
    const bad = checkDates(r.data, nowMs);
    if (bad) throw new HttpError(400, `Promise ${i + 1}: ${bad}`, "invalid");
    return r.data;
  });
}

/** A lock has to point at a locker that holds this token's liquidity; the team hears at once when it does not. */
export async function assertLockers(list: unknown, address: string, rpc?: Rpc): Promise<void> {
  const promises = parsePromises(list ?? []);
  if (!promises.some((p) => p.kind === "lock")) return;
  try {
    await checkLockers(promises, address, rpc);
  } catch (err) {
    throw new HttpError(err instanceof LockerError ? 400 : 503, (err as Error).message, err instanceof LockerError ? "invalid" : "kept_chain");
  }
}

function insertPromises(db: Db, claim: KeptClaim, promises: PromiseInput[], nowMs = Date.now()): KeptPromise[] {
  const n = Number((db.prepare("SELECT COUNT(*) AS n FROM kept_promises WHERE address = ? AND state <> 'rejected'").get(claim.address) as Row).n);
  if (n + promises.length > MAX_PROMISES_PER_TOKEN) throw new HttpError(400, `A token can carry up to ${MAX_PROMISES_PER_TOKEN} promises.`, "too_many");
  const at = new Date(nowMs).toISOString();
  const ins = db.prepare("INSERT INTO kept_promises (id, address, claim_id, kind, params, state, created_at) VALUES (?, ?, ?, ?, ?, 'waiting', ?)");
  return promises.map((p) => {
    const id = randomId();
    ins.run(id, claim.address, claim.id, p.kind, JSON.stringify(p), at);
    return getPromise(db, id)!;
  });
}

export interface ClaimInput {
  address: string;
  website: string;
  x: string;
  github?: string | null;
  promises?: unknown;
}

/** Starts a claim. Returns it with the key the team keeps for adding promises later (shown once). */
export function createClaim(db: Db, input: ClaimInput, nowMs = Date.now()): { claim: KeptClaim; key: string; promises: KeptPromise[] } {
  const token = assertToken(db, input.address);
  if (token.verified) throw new HttpError(409, "This token is verified already. Its team adds promises with the claim key it kept.", "kept_verified");
  const website = siteOf(input.website);
  if (!website) throw new HttpError(400, "The website has to be an https address, such as https://example.com.", "invalid");
  const x = xHandleOf(input.x);
  if (!x) throw new HttpError(400, "The X handle is the name after x.com/, such as SigilVault.", "invalid");
  const github = input.github?.trim() ? githubRepoOf(input.github) : null;
  if (input.github?.trim() && !github) throw new HttpError(400, "The GitHub repository is written owner/name, or as its github.com address.", "invalid");
  const promises = parsePromises(input.promises ?? [], nowMs);
  const open = Number((db.prepare("SELECT COUNT(*) AS n FROM kept_claims WHERE address = ? AND state IN ('proving', 'waiting')").get(token.address) as Row).n);
  if (open >= MAX_OPEN_CLAIMS) throw new HttpError(429, "This token has many open claims already. Please try again later.", "rate_limited");
  const key = toBase64Url(randomBytes(32));
  const id = randomId();
  return tx(db, () => {
    db.prepare(
      "INSERT INTO kept_claims (id, address, website, x_handle, github, proof_token, key_hash, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'proving', ?)",
    ).run(id, token.address, website, x, github, `sigil-kept-${randomBytes(20).toString("hex")}`, sha(key), new Date(nowMs).toISOString());
    const claim = getClaim(db, id)!;
    return { claim, key, promises: insertPromises(db, claim, promises, nowMs) };
  });
}

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
};

/**
 * Whether the claim's website and X handle are the ones the token's market listing names. Anyone can put up
 * a site that names a contract, so the admin sees this before approving: a claim from a site the listing
 * does not name needs another sign that it is the team's own.
 */
export function listingMatch(token: KeptToken | null, website: string, xHandle: string): { ok: boolean; detail: string } {
  const links = token?.links ?? [];
  const sites = links.filter((l) => l.kind === "website").map((l) => hostOf(l.url)).filter(Boolean);
  const xs = links.filter((l) => l.kind === "x").map((l) => (xHandleOf(l.url) ?? "").toLowerCase()).filter(Boolean);
  const site = hostOf(website);
  const siteOk = sites.includes(site);
  const xOk = xs.includes(xHandle.toLowerCase());
  if (!sites.length && !xs.length) return { ok: false, detail: "The market listing names no website or X account for this token, so nothing to compare. Check the team another way before approving." };
  // The site must be the listing's when it names one; a listing that names only an X account needs that account.
  if ((siteOk || (!sites.length && xOk)) && (xOk || !xs.length)) return { ok: true, detail: `The market listing names ${[siteOk ? site : "", xOk ? `@${xHandle}` : ""].filter(Boolean).join(" and ")}.` };
  const named = [sites.length ? `website ${sites.join(", ")}` : "", xs.length ? `X @${xs.join(", @")}` : ""].filter(Boolean).join(" and ");
  return { ok: false, detail: `Not the listing's own. The market listing names ${named}. Approve only if you are sure this is the team.` };
}

/** Fetches the site's file and homepage for a claim. Both passing moves it to "Waiting for Sigil". */
export async function runClaimCheck(db: Db, id: string, fetcher?: Fetcher): Promise<KeptClaim> {
  const claim = getClaim(db, id);
  if (!claim) throw new HttpError(404, "That claim was not found.", "kept_no_claim");
  const checks = await checkClaimSite(claim.website, claim.address, claim.proofToken, fetcher);
  checks.listing = listingMatch(getToken(db, claim.address), claim.website, claim.xHandle);
  const passed = checks.file.ok && checks.home.ok;
  const state = claim.state === "proving" || claim.state === "waiting" ? (passed ? "waiting" : "proving") : claim.state;
  db.prepare("UPDATE kept_claims SET checks = ?, checked_at = ?, state = ? WHERE id = ?").run(JSON.stringify(checks), checks.at, state, id);
  // Automatic when every check passes: the file on the site, the contract on its homepage, and that site and
  // X account being the ones the token's own market listing names. Anything less waits for the admin.
  if (state === "waiting" && checks.listing?.ok && !approvedClaim(db, claim.address)) {
    approveClaim(db, id);
    autoApprovePromises(db, id);
  }
  return getClaim(db, id)!;
}

/** A verified team adds promises: its claim key, and the same site file still in place. */
export async function addPromises(db: Db, input: { address: string; key: string; promises: unknown }, fetcher?: Fetcher, nowMs = Date.now(), rpc?: Rpc): Promise<KeptPromise[]> {
  const token = assertToken(db, input.address);
  const claim = token.verified ? approvedClaim(db, token.address) : null;
  if (!claim) throw new HttpError(409, "Promises are added to a verified token. Claim the token first.", "kept_not_verified");
  const stored = db.prepare("SELECT key_hash FROM kept_claims WHERE id = ?").get(claim.id) as Row;
  const given = Buffer.from(sha(String(input.key ?? "")), "hex");
  if (!timingSafeEqual(given, Buffer.from(String(stored.key_hash), "hex"))) throw new HttpError(403, "That claim key does not belong to this token's claim.", "kept_key");
  const promises = parsePromises(input.promises, nowMs);
  if (promises.length === 0) throw new HttpError(400, "Add at least one promise.", "invalid");
  await assertLockers(input.promises, token.address, rpc);
  const checks = await checkClaimSite(claim.website, claim.address, claim.proofToken, fetcher);
  db.prepare("UPDATE kept_claims SET checks = ?, checked_at = ? WHERE id = ?").run(JSON.stringify(checks), checks.at, claim.id);
  if (!checks.file.ok || !checks.home.ok) throw new HttpError(409, `The site check did not pass. ${!checks.file.ok ? checks.file.detail : checks.home.detail}`, "kept_check");
  const added = tx(db, () => insertPromises(db, claim, promises, nowMs));
  autoApprovePromises(db, claim.id, nowMs);
  return added.map((p) => getPromise(db, p.id) ?? p);
}

// ---------------------------------------------------------------- the admin's decisions

const reasonOf = (v: unknown) => {
  const r = typeof v === "string" ? v.trim().slice(0, 500) : "";
  if (r.length < 3) throw new HttpError(400, "Write a short reason.", "invalid");
  return r;
};

export function approveClaim(db: Db, id: string, nowMs = Date.now()): KeptClaim {
  return tx(db, () => {
    const claim = getClaim(db, id);
    if (!claim) throw new HttpError(404, "That claim was not found.", "kept_no_claim");
    if (claim.state !== "waiting") throw new HttpError(409, "Only a claim whose checks passed can be approved.", "kept_state");
    if (approvedClaim(db, claim.address)) throw new HttpError(409, "This token is verified already. Revoke that first.", "kept_verified");
    const at = new Date(nowMs).toISOString();
    db.prepare("UPDATE kept_claims SET state = 'approved', decided_at = ?, reason = NULL WHERE id = ?").run(at, id);
    db.prepare("UPDATE kept_tokens SET verified = 1 WHERE address = ?").run(claim.address);
    addRecord(db, claim.address, "claim", id, { claim: id, result: "verified", website: claim.website, x: `https://x.com/${claim.xHandle}`, github: claim.github ? `https://github.com/${claim.github}` : null }, nowMs);
    return getClaim(db, id)!;
  });
}

export function rejectClaim(db: Db, id: string, reason: unknown): KeptClaim {
  const why = reasonOf(reason);
  return tx(db, () => {
    const claim = getClaim(db, id);
    if (!claim) throw new HttpError(404, "That claim was not found.", "kept_no_claim");
    if (claim.state !== "proving" && claim.state !== "waiting") throw new HttpError(409, "This claim was decided already.", "kept_state");
    const at = now();
    db.prepare("UPDATE kept_claims SET state = 'rejected', reason = ?, decided_at = ? WHERE id = ?").run(why, at, id);
    db.prepare("UPDATE kept_promises SET state = 'rejected', reason = 'The claim was not approved.', decided_at = ? WHERE claim_id = ? AND state = 'waiting'").run(at, id);
    return getClaim(db, id)!;
  });
}

export function approvePromise(db: Db, id: string, nowMs = Date.now()): KeptPromise {
  return tx(db, () => {
    const p = getPromise(db, id);
    if (!p) throw new HttpError(404, "That promise was not found.", "kept_no_promise");
    if (p.state !== "waiting") throw new HttpError(409, "This promise was decided already.", "kept_state");
    const claim = getClaim(db, p.claimId);
    if (claim?.state !== "approved") throw new HttpError(409, "Approve the claim first: promises show only on a verified token.", "kept_state");
    const startsAt = startOf(p, nowMs);
    const at = new Date(nowMs).toISOString();
    db.prepare("UPDATE kept_promises SET state = 'approved', decided_at = ?, starts_at = ?, reason = NULL WHERE id = ?").run(at, startsAt, id);
    const symbol = getToken(db, p.address)?.symbol ?? "tokens";
    addRecord(db, p.address, "promise", id, { promise: id, kind: p.kind, terms: p.params, text: describePromise(p, symbol), checked: p.kind !== "note", from: new Date(startsAt).toISOString() }, nowMs);
    return getPromise(db, id)!;
  });
}

/**
 * Promises the chain or GitHub checks go live on a verified token without waiting: their record is the
 * check itself. A note (free text, never checked) still waits for the admin.
 */
function autoApprovePromises(db: Db, claimId: string, nowMs = Date.now()): void {
  const claim = getClaim(db, claimId);
  if (claim?.state !== "approved") return;
  const waiting = db.prepare("SELECT id FROM kept_promises WHERE claim_id = ? AND state = 'waiting' AND kind <> 'note'").all(claimId) as Row[];
  for (const r of waiting) approvePromise(db, String(r.id), nowMs);
}

export function rejectPromise(db: Db, id: string, reason: unknown): KeptPromise {
  const why = reasonOf(reason);
  const p = getPromise(db, id);
  if (!p) throw new HttpError(404, "That promise was not found.", "kept_no_promise");
  if (p.state !== "waiting") throw new HttpError(409, "This promise was decided already.", "kept_state");
  db.prepare("UPDATE kept_promises SET state = 'rejected', reason = ?, decided_at = ? WHERE id = ?").run(why, now(), id);
  return getPromise(db, id)!;
}

/**
 * Withdraws an approved promise that was a mistake (a wallet that cannot hold tokens, a wrong address). Its periods
 * leave the score and Kept stops checking it; the records sealed so far stay sealed, and a public record says it was
 * withdrawn and why. The token page shows that line.
 */
export function withdrawPromise(db: Db, id: string, reason: unknown, nowMs = Date.now()): KeptPromise {
  const why = reasonOf(reason);
  if (!why) throw new HttpError(400, "Say why the promise is withdrawn: it shows on the token page.", "invalid");
  return tx(db, () => {
    const p = getPromise(db, id);
    if (!p) throw new HttpError(404, "That promise was not found.", "kept_no_promise");
    if (p.state !== "approved") throw new HttpError(409, "Only an approved promise can be withdrawn.", "kept_state");
    const at = new Date(nowMs).toISOString();
    db.prepare("UPDATE kept_promises SET state = 'rejected', reason = ?, decided_at = ? WHERE id = ?").run(`Withdrawn: ${why}`, at, id);
    addRecord(db, p.address, "withdrawn", id, { promise: id, result: "withdrawn", reason: why }, nowMs);
    return getPromise(db, id)!;
  });
}

/** The promises Kept withdrew from a token, newest first, with the reason given. */
export function withdrawnOf(db: Db, address: string): { promise: string; reason: string; at: string }[] {
  return (db.prepare("SELECT ref, record, created_at FROM kept_records WHERE address = ? AND kind = 'withdrawn' ORDER BY created_at DESC").all(address.toLowerCase()) as Row[]).map((r) => {
    const rec = JSON.parse(String(r.record)) as { reason?: string };
    return { promise: String(r.ref), reason: String(rec.reason ?? ""), at: String(r.created_at) };
  });
}

/** Withdraws a verification. The records sealed so far stay sealed; the page shows the token as not claimed again. */
export function revokeToken(db: Db, address: string, reason: unknown, nowMs = Date.now()): KeptToken {
  const why = reasonOf(reason);
  return tx(db, () => {
    const token = getToken(db, address);
    const claim = token ? approvedClaim(db, token.address) : null;
    if (!token || !claim) throw new HttpError(404, "This token is not verified.", "kept_not_verified");
    db.prepare("UPDATE kept_claims SET state = 'revoked', reason = ?, decided_at = ? WHERE id = ?").run(why, new Date(nowMs).toISOString(), claim.id);
    db.prepare("UPDATE kept_tokens SET verified = 0 WHERE address = ?").run(token.address);
    addRecord(db, token.address, "revoked", claim.id, { claim: claim.id, result: "revoked", reason: why }, nowMs);
    return getToken(db, token.address)!;
  });
}

export function hideToken(db: Db, address: string, hidden: boolean, reason: unknown): KeptToken {
  const token = getToken(db, address);
  if (!token) throw new HttpError(404, "That token is not in Sigil Kept.", "kept_unknown");
  db.prepare("UPDATE kept_tokens SET hidden = ?, hidden_reason = ? WHERE address = ?").run(hidden ? 1 : 0, hidden ? reasonOf(reason) : null, token.address);
  return getToken(db, token.address)!;
}

// ---------------------------------------------------------------- what the admin sees

export function adminState(db: Db) {
  const claims = (state: string, limit: number) =>
    (db.prepare("SELECT * FROM kept_claims WHERE state = ? ORDER BY created_at DESC LIMIT ?").all(state, limit) as Row[]).map((r) => {
      const claim = toClaim(r);
      const token = getToken(db, claim.address);
      const promises = (db.prepare("SELECT * FROM kept_promises WHERE claim_id = ? AND state = 'waiting' ORDER BY created_at").all(claim.id) as Row[]).map((x) => {
        const p = toPromise(x);
        return { promise: p, text: describePromise(p, token?.symbol ?? "tokens") };
      });
      return { claim, token, promises };
    });
  const waitingPromises = (db.prepare("SELECT p.* FROM kept_promises p JOIN kept_claims c ON c.id = p.claim_id WHERE p.state = 'waiting' AND c.state = 'approved' ORDER BY p.created_at").all() as Row[]).map((r) => {
    const p = toPromise(r);
    const token = getToken(db, p.address);
    return { promise: p, token, text: describePromise(p, token?.symbol ?? "tokens") };
  });
  const verified = (db.prepare("SELECT address FROM kept_tokens WHERE verified = 1 ORDER BY name_key").all() as Row[]).map((r) => {
    const token = getToken(db, String(r.address))!;
    const approved = (db.prepare("SELECT * FROM kept_promises WHERE address = ? AND state = 'approved' ORDER BY decided_at, created_at").all(token.address) as Row[]).map((x) => {
      const p = toPromise(x);
      return { promise: p, text: describePromise(p, token.symbol) };
    });
    return { token, claim: approvedClaim(db, token.address), promises: approved.length, approved };
  });
  const hidden = (db.prepare("SELECT address FROM kept_tokens WHERE hidden = 1 ORDER BY name_key").all() as Row[]).map((r) => getToken(db, String(r.address))!);
  return {
    waiting: claims("waiting", 100),
    proving: claims("proving", 30),
    // Promises sent with a claim show with the claim; they can be approved once the claim is.
    waitingPromises,
    verified,
    hidden,
    lastRun: getMeta(db, "run_at"),
    lastResult: getMeta(db, "run_result"),
  };
}

// ---------------------------------------------------------------- the hourly job

let running = false;
const HOUR_MS = 3_600_000;

/** Lists tokens and checks promises once an hour (or now, when forced). Returns a short summary, or null when it did not run. */
export async function keptTick(db: Db, opts: { force?: boolean; nowMs?: number; listing?: ListingDeps; check?: CheckDeps; logos?: Parameters<typeof refreshLogos>[1] } = {}): Promise<string | null> {
  if (!keptConfig.on || running) return null;
  const nowMs = opts.nowMs ?? Date.now();
  const last = Date.parse(getMeta(db, "run_at") ?? "");
  if (!opts.force && Number.isFinite(last) && nowMs - last < HOUR_MS - 60_000) return null;
  running = true;
  setMeta(db, "run_at", new Date(nowMs).toISOString());
  const parts: string[] = [];
  try {
    try {
      const l = await refreshListing(db, opts.listing);
      parts.push(`listing: ${l.listed} listed of ${l.seen} seen`);
    } catch (err) {
      parts.push(`listing failed: ${(err as Error).message}`);
    }
    try {
      const l = await refreshLogos(db, opts.logos);
      parts.push(`logos: ${l.found} found of ${l.tried} tried`);
    } catch (err) {
      parts.push(`logos failed: ${(err as Error).message}`);
    }
    try {
      const c = await checkPromises(db, opts.check);
      parts.push(`promises: ${c.checked} checked${c.failed ? `, ${c.failed} failed` : ""}`);
    } catch (err) {
      parts.push(`promises failed: ${(err as Error).message}`);
    }
  } finally {
    running = false;
  }
  const summary = parts.join("; ");
  setMeta(db, "run_result", summary);
  return summary;
}
