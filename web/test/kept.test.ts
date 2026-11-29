// Sigil Kept: the listing, the claim proof, the admin's code and passkey, the
// promise periods read from a stub chain, the release check, the seal and the badge.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canonicalJson, fromHex32, leafHash, hex32, verifyProof } from "@sigil/core";
import { harness, ORIGIN, type Harness } from "./helpers";
import { chainStub, marketStub, siteStub, SoftPasskey, TRANSFER, type StubPool } from "./kept-helpers";
import { setDb } from "../src/server/db";
import { sealPending, proofForLeaf } from "../src/server/seal";
import { addRecord, getToken, keptLeaf, listTokens, refreshListing, sameName, upsertToken, isStockToken } from "../src/server/kept";
import { checkClaimSite } from "../src/server/keptproof";
import { addPromises, approveClaim, approvePromise, createClaim, hideToken, keptTick, rejectClaim, revokeToken, runClaimCheck } from "../src/server/keptflow";
import {
  checkPromise,
  checkPromises,
  clearReleaseCache,
  getPromise,
  judgePeriods,
  periodsUpTo,
  promiseView,
  readLogs,
  rpcClient,
  tokenScore,
  type RpcLog,
} from "../src/server/keptchain";
import { adminCodeMatches, hashAdminCode } from "../src/server/keptadmin";
import { badgeSvg } from "../src/server/keptbadge";
import { refreshLogos, siteIcons, sniffImage } from "../src/server/keptlogo";
import { burnPotFromEnv, seedSigil, SIGIL_TOKEN, tickerFromEnv } from "../src/server/keptseed";

const DAY = 86_400_000;
const WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73";
const USDG = "0x5fc5360d0400a0fd4f2af552add042d716f1d168";
const ETH = "0x0000000000000000000000000000000000000000";
const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const C = "0x3333333333333333333333333333333333333333";
const STOCK = "0x4444444444444444444444444444444444444444";
const TEAM = "0x9999999999999999999999999999999999999999";
const DEAD = "0x000000000000000000000000000000000000dead";
const quiet = { sleep: async () => undefined, paceMs: 0 };

const tok = (address: string, name: string, symbol: string, coingecko: string | null = null) => ({ address, name, symbol, coingecko });
const weth = { address: WETH, name: "WETH", symbol: "WETH" };
const usdg = { address: USDG, name: "Global Dollar", symbol: "USDG" };

let h: Harness;
beforeEach(() => {
  h = harness();
  setDb(h.db);
  clearReleaseCache();
  process.env.SIGIL_NODE_ALLOW_PRIVATE = "off";
});
afterEach(() => {
  setDb(null);
  delete process.env.SIGIL_KEPT_ADMIN_CODE_HASH;
});

function listToken(address: string, name: string, symbol: string, liquidity = 50_000) {
  upsertToken(h.db, { address, name, symbol, liquidityUsd: liquidity, volumeUsd: liquidity / 2, pools: 1, links: [] });
}

describe("the listing", () => {
  const pools: StubPool[] = [
    { pool: "0xp1", base: tok(A, "Alpha", "ALP"), quote: weth, reserve: 8_000, volume: 1_000 },
    { pool: "0xp2", base: tok(A, "Alpha", "ALP"), quote: usdg, reserve: 4_000, volume: 500 },
    { pool: "0xp3", base: tok(B, "Beta", "BET"), quote: weth, reserve: 9_000, volume: 9_000 },
    { pool: "0xp4", base: tok(STOCK, "NVIDIA &amp; Co • Robinhood Token", "NVDA", "nvidia-robinhood-tokenized-stock"), quote: usdg, reserve: 900_000, volume: 9e6 },
    { pool: "0xp5", base: { address: ETH, name: "WETH", symbol: "WETH" }, quote: usdg, reserve: 5e6, volume: 9e6 },
    { pool: "0xp6", base: tok(C, "Alpha", "ALPHA"), quote: weth, reserve: 30_000, volume: 100 },
  ];

  it("sums liquidity over pools, applies the $10,000 bar and leaves out base assets and stock tokens", async () => {
    const m = marketStub(pools, [{ pair: "0xp1", base: { address: A, name: "Alpha", symbol: "ALP" }, quote: { address: WETH, name: "WETH", symbol: "WETH" }, liquidity: 8_500, volume: 1_200, websites: ["https://alpha.example", "http://insecure.example"], x: "https://x.com/alpha" }]);
    const r = await refreshListing(h.db, { fetch: m.fetch, ...quiet, sorts: ["h24_volume_usd_desc"] });
    expect(r.listed).toBe(2);
    const a = getToken(h.db, A)!;
    expect(a.liquidityUsd).toBe(12_500); // max of the two sources per pool (8,500), plus the USDG pool
    expect(a.listed).toBe(true);
    expect(a.links).toEqual([
      { kind: "website", url: "https://alpha.example/", label: "alpha.example" },
      { kind: "x", url: "https://x.com/alpha", label: "@alpha" },
    ]);
    expect(getToken(h.db, B)!.listed).toBe(false); // $9,000: under the bar, kept in the database
    for (const gone of [WETH, USDG, ETH, STOCK]) expect(getToken(h.db, gone)).toBeNull();
    expect(isStockToken("0x5555555555555555555555555555555555555555", "SPDR S&P 500 ETF Trust • Robinhood Token")).toBe(true);
    // DexScreener is asked in batches of 30 at most.
    expect(m.calls.filter((c) => c.includes("dexscreener") || c.includes("/tokens/v1/")).length).toBeGreaterThan(0);
  });

  it("pages through GeckoTerminal, stops at a short page, and keeps going when one sort is refused", async () => {
    const many: StubPool[] = Array.from({ length: 45 }, (_, i) => {
      const address = `0x${(i + 1).toString(16).padStart(40, "a")}`;
      return { pool: `0xpool${i}`, base: tok(address, `Token ${i}`, `T${i}`), quote: weth, reserve: 20_000 + i, volume: 5_000 + i };
    });
    const m = marketStub(many, []);
    const failing = (async (input: RequestInfo | URL, init?: RequestInit) => (String(input).includes("h24_tx_count_desc") ? new Response("busy", { status: 503 }) : m.fetch(input, init))) as typeof fetch;
    const r = await refreshListing(h.db, { fetch: failing, ...quiet });
    expect(m.calls.filter((c) => c.includes("/networks/robinhood/pools?") && c.includes("sort=h24_volume_usd_desc"))).toHaveLength(3);
    expect(r.listed).toBe(45);
    expect(m.calls.filter((c) => c.includes("/tokens/v1/")).length).toBe(2); // 45 tokens, 30 at a time
  });

  it("waits out a rate limit and tries again", async () => {
    const m = marketStub(pools.slice(0, 3), []);
    let refused = 0;
    const slept: number[] = [];
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/pools") && refused++ === 0) return new Response("slow down", { status: 429, headers: { "retry-after": "7" } });
      return m.fetch(input, init);
    }) as typeof fetch;
    await refreshListing(h.db, { fetch: f, sleep: async (ms) => void slept.push(ms), paceMs: 0, sorts: ["h24_volume_usd_desc"] });
    expect(slept).toContain(7_000);
    expect(getToken(h.db, A)!.listed).toBe(true);
  });

  it("searches, filters, sorts and pages; verified tokens stay listed; hidden ones never show", () => {
    for (let i = 0; i < 60; i++) listToken(`0x${(i + 1).toString(16).padStart(40, "0")}`, `Coin ${i}`, `C${i}`, 10_000 + i * 100);
    listToken(A, "Alpha", "ALP", 5_000); // under the bar
    h.db.prepare("UPDATE kept_tokens SET verified = 1 WHERE address = ?").run(A);
    const first = listTokens(h.db, {});
    expect(first.total).toBe(61);
    expect(first.pages).toBe(2);
    expect(first.tokens[0].name).toBe("Coin 59");
    expect(listTokens(h.db, { page: 2 }).tokens).toHaveLength(11);
    expect(listTokens(h.db, { show: "verified" }).tokens.map((t) => t.symbol)).toEqual(["ALP"]);
    expect(listTokens(h.db, { q: "alp" }).tokens.map((t) => t.symbol)).toEqual(["ALP"]);
    expect(listTokens(h.db, { q: A.toUpperCase().replace("0X", "0x") }).total).toBe(1);
    expect(listTokens(h.db, { q: "100%" }).total).toBe(0);
    hideToken(h.db, A, true, "Abuse report");
    expect(listTokens(h.db, { show: "verified" }).total).toBe(0);
  });

  it("names other listed tokens that share a name, never more than that", () => {
    listToken(A, "Alpha", "ALP");
    listToken(B, " alpha ", "ALP2");
    listToken(C, "Alpha", "ALP3", 100); // not listed
    expect(sameName(h.db, getToken(h.db, A)!).map((t) => t.address)).toEqual([B]);
  });
});

describe("claiming a token", () => {
  const site = "https://alpha.example";

  it("passes only with the file and the address on the homepage, and follows redirects on the same site only", async () => {
    listToken(A, "Alpha", "ALP");
    const { claim, key } = createClaim(h.db, { address: A, website: "alpha.example/about", x: "https://x.com/alpha_team", github: "https://github.com/alpha/core" });
    expect(claim.website).toBe(site);
    expect(claim.xHandle).toBe("alpha_team");
    expect(claim.github).toBe("alpha/core");
    expect(claim.state).toBe("proving");
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const missing = siteStub({ [`${site}/`]: { body: `<footer>${A.toUpperCase()}</footer>` } });
    let c = await runClaimCheck(h.db, claim.id, missing.fetch);
    expect(c.state).toBe("proving");
    expect(c.checks!.file.ok).toBe(false);
    expect(c.checks!.home.ok).toBe(true); // case does not matter

    const noAddress = siteStub({ [`${site}/.well-known/sigil-kept.txt`]: { body: `hello\n${claim.proofToken}\n` }, [`${site}/`]: { body: "<div id=root></div>" } });
    c = await runClaimCheck(h.db, claim.id, noAddress.fetch);
    expect(c.checks!.file.ok).toBe(true);
    expect(c.checks!.home.ok).toBe(false);
    expect(c.state).toBe("proving");

    const offSite = siteStub({ [`${site}/.well-known/sigil-kept.txt`]: { status: 302, location: "https://elsewhere.example/token.txt" }, [`${site}/`]: { body: A } });
    c = await runClaimCheck(h.db, claim.id, offSite.fetch);
    expect(c.checks!.file.detail).toMatch(/another site/);

    const good = siteStub({
      [`${site}/.well-known/sigil-kept.txt`]: { status: 301, location: "https://www.alpha.example/.well-known/sigil-kept.txt" },
      ["https://www.alpha.example/.well-known/sigil-kept.txt"]: { body: claim.proofToken },
      [`${site}/`]: { body: `Contract ${A}` },
    });
    c = await runClaimCheck(h.db, claim.id, good.fetch);
    expect(c.state).toBe("waiting");
    // Nothing is published before the admin approves.
    expect(getToken(h.db, A)!.verified).toBe(false);
  });

  it("refuses unknown tokens, plain http, bad handles, and claims on a verified token", async () => {
    expect(() => createClaim(h.db, { address: A, website: site, x: "alpha" })).toThrow(/not in Sigil Kept/);
    listToken(A, "Alpha", "ALP");
    expect(() => createClaim(h.db, { address: A, website: "http://alpha.example", x: "alpha" })).toThrow(/https/);
    expect(() => createClaim(h.db, { address: A, website: site, x: "not a handle!" })).toThrow(/X handle/);
    expect(() => createClaim(h.db, { address: A, website: site, x: "alpha", promises: [{ kind: "burn", wallet: TEAM, amount: "0", every: "day" }] })).toThrow(/Promise 1/);
    expect(() => createClaim(h.db, { address: A, website: site, x: "alpha", promises: [{ kind: "hold", wallet: TEAM, amount: "5", until: "2020-01-01" }] })).toThrow(/future/);
    const { claim } = createClaim(h.db, { address: A, website: site, x: "alpha" });
    h.db.prepare("UPDATE kept_claims SET state = 'waiting' WHERE id = ?").run(claim.id);
    approveClaim(h.db, claim.id);
    expect(() => createClaim(h.db, { address: A, website: site, x: "alpha" })).toThrow(/verified already/);
  });

  it("refuses private addresses in the site check", async () => {
    const r = await checkClaimSite("https://127.0.0.1", A, "x");
    expect(r.file.ok).toBe(false);
    expect(r.file.detail).toMatch(/https|private/);
  });

  it("adds promises later only with the claim key and the site file still in place", async () => {
    listToken(A, "Alpha", "ALP");
    const { claim, key } = createClaim(h.db, { address: A, website: site, x: "alpha" });
    const pages = siteStub({ [`${site}/.well-known/sigil-kept.txt`]: { body: claim.proofToken }, [`${site}/`]: { body: A } });
    await runClaimCheck(h.db, claim.id, pages.fetch);
    approveClaim(h.db, claim.id);
    const promise = [{ kind: "note", text: "We ship weekly." }];
    await expect(addPromises(h.db, { address: A, key: "wrong".padEnd(43, "x"), promises: promise }, pages.fetch)).rejects.toThrow(/claim key/);
    await expect(addPromises(h.db, { address: A, key, promises: promise }, siteStub({ [`${site}/`]: { body: A } }).fetch)).rejects.toThrow(/site check/);
    const added = await addPromises(h.db, { address: A, key, promises: promise }, pages.fetch);
    expect(added[0].state).toBe("waiting");
  });

  it("rejects a claim with its promises, and revokes and hides a verified token", async () => {
    listToken(A, "Alpha", "ALP");
    const { claim } = createClaim(h.db, { address: A, website: site, x: "alpha", promises: [{ kind: "note", text: "Hello there" }] });
    expect(() => rejectClaim(h.db, claim.id, "")).toThrow(/reason/);
    rejectClaim(h.db, claim.id, "The site does not name the team.");
    expect(h.db.prepare("SELECT state FROM kept_promises WHERE claim_id = ?").get(claim.id)).toEqual({ state: "rejected" });

    const second = createClaim(h.db, { address: A, website: site, x: "alpha" }).claim;
    h.db.prepare("UPDATE kept_claims SET state = 'waiting' WHERE id = ?").run(second.id);
    approveClaim(h.db, second.id);
    expect(getToken(h.db, A)!.verified).toBe(true);
    revokeToken(h.db, A, "The team asked to be removed.");
    expect(getToken(h.db, A)!.verified).toBe(false);
    const kinds = (h.db.prepare("SELECT kind FROM kept_records WHERE address = ? ORDER BY created_at").all(A.toLowerCase()) as { kind: string }[]).map((r) => r.kind);
    expect(kinds).toEqual(["claim", "revoked"]);
  });
});

describe("the admin", () => {
  it("matches the code against an scrypt or sha256 hash, and nothing when no hash is set", () => {
    const line = hashAdminCode("correct horse battery staple");
    expect(adminCodeMatches("correct horse battery staple", line)).toBe(true);
    expect(adminCodeMatches("wrong", line)).toBe(false);
    expect(adminCodeMatches("abc", "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")).toBe(true);
    expect(adminCodeMatches("abc", "")).toBe(false);
    expect(adminCodeMatches("", line)).toBe(false);
  });

  it("needs the code and the passkey; the first sign-in registers the one passkey", async () => {
    process.env.SIGIL_KEPT_ADMIN_CODE_HASH = hashAdminCode("the-admin-code");
    const headers = { origin: ORIGIN, "content-type": "application/json" };
    const post = (path: string, body: unknown, cookie?: string) => h.raw("POST", path, { body, headers: cookie ? { ...headers, cookie } : headers });

    expect((await h.raw("GET", "kept/admin/state")).status).toBe(401);
    expect((await post("kept/admin/start", { code: "nope" })).status).toBe(403);
    // Another site cannot start a sign-in.
    expect((await h.raw("POST", "kept/admin/start", { body: { code: "the-admin-code" }, headers: { origin: "https://evil.example" } })).status).toBe(403);

    const key = new SoftPasskey(ORIGIN);
    const start = await (await post("kept/admin/start", { code: "the-admin-code" })).json();
    expect(start.mode).toBe("register");
    const done = await post("kept/admin/finish", { code: "the-admin-code", challengeId: start.challengeId, response: key.create(start.options) });
    expect(done.status).toBe(200);
    const setCookie = done.headers.get("set-cookie")!;
    expect(setCookie).toMatch(/sigil_kept_admin=[^;]+; Path=\/api\/kept\/admin; HttpOnly; SameSite=Strict; Max-Age=3600/);
    const cookie = setCookie.split(";")[0];
    expect((await h.raw("GET", "kept/admin/state", { headers: { cookie } })).status).toBe(200);
    // A request from another site with the cookie is refused.
    expect((await h.raw("GET", "kept/admin/state", { headers: { cookie, "sec-fetch-site": "cross-site" } })).status).toBe(403);

    // From now on: login with the same passkey. Another passkey, or the right passkey without the code, is refused.
    const login = await (await post("kept/admin/start", { code: "the-admin-code" })).json();
    expect(login.mode).toBe("login");
    const stranger = new SoftPasskey(ORIGIN);
    expect((await post("kept/admin/finish", { code: "the-admin-code", challengeId: login.challengeId, response: stranger.get(login.options) })).status).toBe(403);
    const again = await (await post("kept/admin/start", { code: "the-admin-code" })).json();
    expect((await post("kept/admin/finish", { code: "wrong", challengeId: again.challengeId, response: key.get(again.options) })).status).toBe(403);
    const third = await (await post("kept/admin/start", { code: "the-admin-code" })).json();
    expect((await post("kept/admin/finish", { code: "the-admin-code", challengeId: third.challengeId, response: key.get(third.options) })).status).toBe(200);

    // Signed out: the session is gone.
    await post("kept/admin/logout", {}, cookie);
    expect((await h.raw("GET", "kept/admin/state", { headers: { cookie } })).status).toBe(401);
  });

  it("is off without a hash", async () => {
    const r = await h.raw("POST", "kept/admin/start", { body: { code: "x" }, headers: { origin: ORIGIN } });
    expect(r.status).toBe(403);
    expect((await r.json()).code).toBe("kept_admin_off");
  });
});

describe("promises and their periods", () => {
  const T0 = Date.UTC(2026, 10, 1); // 1 Nov 2026, the chain's first block (one block a second in the stub)

  it("judges periods: kept when enough moved, broken once read past the end, pending before", () => {
    const periods = periodsUpTo(T0, "day", T0 + 2.5 * DAY);
    expect(periods.map((p) => p.idx)).toEqual([0, 1, 2]);
    const r = judgePeriods(periods, [{ at: T0 + 1000, amount: 60n, tx: "0xa" }, { at: T0 + 2000, amount: 40n, tx: "0xb" }, { at: T0 + DAY + 5, amount: 10n, tx: "0xc" }], 100n, T0 + 2.2 * DAY);
    expect(r.map((x) => x.state)).toEqual(["kept", "broken", "pending"]);
    expect(r[0].txs).toEqual(["0xa", "0xb"]);
    // The chain not read past the end yet: the period is still pending.
    expect(judgePeriods(periods.slice(1, 2), [], 100n, T0 + DAY + 10)[0].state).toBe("pending");
  });

  it("reads logs in bounded windows, halves a window the node refuses, and hands each window over", async () => {
    const chain = chainStub({ head: 10_000, genesisMs: T0, logs: [], maxRange: 1_500 });
    const ends: number[] = [];
    await readLogs(rpcClient("http://chain.test", { fetch: chain.fetch, backoffMs: 0 }), A, [[TRANSFER]], 1, 10_000, (_logs: RpcLog[], end) => void ends.push(end), 4_000);
    expect(ends.at(-1)).toBe(10_000);
    expect(chain.ranges.every(([f, t]) => t - f + 1 <= 1_500)).toBe(true);
    expect(chain.ranges[0][0]).toBe(1);
  });

  async function verifiedWithPromise(promise: Record<string, unknown>, approvedAt: number) {
    listToken(A, "Alpha", "ALP");
    const { claim } = createClaim(h.db, { address: A, website: "https://alpha.example", x: "alpha", promises: [promise] }, approvedAt);
    h.db.prepare("UPDATE kept_claims SET state = 'waiting' WHERE id = ?").run(claim.id);
    approveClaim(h.db, claim.id, approvedAt);
    const p = h.db.prepare("SELECT id FROM kept_promises WHERE claim_id = ?").get(claim.id) as { id: string };
    return approvePromise(h.db, p.id, approvedAt);
  }

  it("checks a daily burn against the chain: kept, broken, pending, and resumes where it stopped", async () => {
    const p = await verifiedWithPromise({ kind: "burn", wallet: TEAM, amount: "100", every: "day" }, T0 + DAY + 3_600_000);
    expect(p.startsAt).toBe(T0 + DAY); // the start of the day it was approved, UTC
    const day1 = 86_400; // block number at the start of 2 Nov
    const e18 = 10n ** 18n;
    const logs = [
      { address: A, from: TEAM, to: ETH, amount: 60n * e18, block: day1 + 100, tx: "0x" + "a".repeat(64) },
      { address: A, from: TEAM, to: DEAD, amount: 40n * e18, block: day1 + 200, tx: "0x" + "b".repeat(64) },
      { address: A, from: TEAM, to: B, amount: 500n * e18, block: day1 + 300, tx: "0x" + "c".repeat(64) }, // a transfer, not a burn
      { address: B, from: TEAM, to: DEAD, amount: 500n * e18, block: day1 + 400, tx: "0x" + "d".repeat(64) }, // another token
      { address: A, from: TEAM, to: DEAD, amount: 10n * e18, block: 3 * day1 + 50, tx: "0x" + "e".repeat(64) },
    ];
    const chain = chainStub({ head: 3 * day1 + 3_600, genesisMs: T0, logs, maxRange: 50_000 });
    const rpc = rpcClient("http://chain.test", { fetch: chain.fetch, backoffMs: 0 });
    const now = T0 + 3 * DAY + 3_600_000; // 4 Nov, 01:00: day 0 (2 Nov) and day 1 (3 Nov) are over, day 2 runs
    await checkPromise(h.db, getPromise(h.db, p.id)!, { rpc, now, span: 60_000 });
    let v = promiseView(h.db, getPromise(h.db, p.id)!);
    expect(v.periods.map((x) => [x.idx, x.state])).toEqual([
      [2, "pending"],
      [1, "broken"],
      [0, "kept"],
    ]);
    expect(v.periods[2].total).toBe("100");
    expect(v.periods[2].txs).toEqual(["0x" + "a".repeat(64), "0x" + "b".repeat(64)]);
    expect(v.kept).toBe(1);
    expect(v.decided).toBe(2);
    expect(chain.ranges.every(([f, t]) => t - f + 1 <= 50_000)).toBe(true);
    expect(chain.ranges[0][0]).toBe(day1); // it starts at the block of the first period, not at the chain's start
    expect(tokenScore(h.db, A)).toEqual({ kept: 1, decided: 2 });

    // An hour later only the new blocks are read.
    const before = chain.ranges.length;
    chain.state.head += 3_600;
    await checkPromise(h.db, getPromise(h.db, p.id)!, { rpc, now: now + 3_600_000, span: 60_000 });
    const fresh = chain.ranges.slice(before);
    expect(fresh.length).toBeGreaterThan(0);
    expect(Math.min(...fresh.map(([f]) => f))).toBe(3 * day1 + 3_601);
    // Decided periods are final, and each has a sealed record.
    v = promiseView(h.db, getPromise(h.db, p.id)!);
    expect(v.periods.filter((x) => x.state !== "pending").every((x) => x.recordId)).toBe(true);
    const recorded = h.db.prepare("SELECT COUNT(*) AS n FROM kept_records WHERE kind = 'period'").get() as { n: number };
    expect(Number(recorded.n)).toBe(2);
  });

  it("keeps what it read when the node fails halfway, and resumes from there", async () => {
    const p = await verifiedWithPromise({ kind: "send", wallet: TEAM, amount: "5", asset: WETH, to: B, every: "week" }, T0 - 1);
    const chain = chainStub({ head: 200_000, genesisMs: T0, logs: [{ address: WETH, from: TEAM, to: B, amount: 6n * 10n ** 18n, block: 1_000, tx: "0x" + "f".repeat(64) }] });
    let calls = 0;
    const flaky = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (body.method === "eth_getLogs" && ++calls === 3) return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32000, message: "boom" } });
      return chain.fetch(input, init);
    }) as typeof fetch;
    const rpc = rpcClient("http://chain.test", { fetch: flaky, backoffMs: 0 });
    // The window that fails is halved until it is too small, then the check stops: the windows before it stay read.
    await checkPromise(h.db, getPromise(h.db, p.id)!, { rpc, now: T0 + 2 * DAY, span: 50_000 }).catch(() => undefined);
    const mid = getPromise(h.db, p.id)!;
    expect(mid.scanBlock).toBeGreaterThanOrEqual(49_999);
    await checkPromise(h.db, mid, { rpc: rpcClient("http://chain.test", { fetch: chain.fetch, backoffMs: 0 }), now: T0 + 2 * DAY, span: 50_000 });
    const v = promiseView(h.db, getPromise(h.db, p.id)!);
    expect(v.periods[0].state).toBe("kept");
    expect(getPromise(h.db, p.id)!.scanBlock).toBe(200_000);
  });

  it("checks a holding hour by hour", async () => {
    const p = await verifiedWithPromise({ kind: "hold", wallet: TEAM, amount: "1000", until: "2026-12-31" }, T0);
    const chain = chainStub({ head: 10, genesisMs: T0, logs: [], balances: { [TEAM]: 2000n * 10n ** 18n } });
    const rpc = rpcClient("http://chain.test", { fetch: chain.fetch, backoffMs: 0 });
    await checkPromise(h.db, getPromise(h.db, p.id)!, { rpc, now: T0 + DAY });
    expect(promiseView(h.db, getPromise(h.db, p.id)!).periods[0].state).toBe("pending");
    const low = chainStub({ head: 20, genesisMs: T0, logs: [], balances: { [TEAM]: 999n * 10n ** 18n } });
    await checkPromise(h.db, getPromise(h.db, p.id)!, { rpc: rpcClient("http://chain.test", { fetch: low.fetch, backoffMs: 0 }), now: T0 + 2 * DAY });
    expect(promiseView(h.db, getPromise(h.db, p.id)!).periods[0].state).toBe("broken");
  });

  it("checks a release on GitHub, counting only releases after the promise", async () => {
    process.env.SIGIL_KEPT_GITHUB_URL = "http://localhost:9";
    const made = Date.UTC(2026, 10, 10);
    const p = await verifiedWithPromise({ kind: "release", repo: "alpha/core", by: "2026-12-01" }, made);
    let releases = [{ tag_name: "v0.9", html_url: "https://github.com/alpha/core/releases/tag/v0.9", published_at: "2026-11-01T00:00:00Z", draft: false }];
    const asked: string[] = [];
    const gh = (async (input: RequestInfo | URL) => {
      asked.push(String(input));
      return Response.json(releases);
    }) as typeof fetch;
    await checkPromise(h.db, getPromise(h.db, p.id)!, { fetch: gh, now: made + DAY });
    expect(asked[0]).toBe("http://localhost:9/repos/alpha/core/releases?per_page=30");
    expect(promiseView(h.db, getPromise(h.db, p.id)!).periods[0].state).toBe("pending");
    releases = [{ tag_name: "v1.0", html_url: "https://github.com/alpha/core/releases/tag/v1.0", published_at: "2026-11-20T00:00:00Z", draft: false }, ...releases];
    // Within 50 minutes the cached answer is used.
    await checkPromise(h.db, getPromise(h.db, p.id)!, { fetch: gh, now: made + DAY + 60_000 });
    expect(asked).toHaveLength(1);
    await checkPromise(h.db, getPromise(h.db, p.id)!, { fetch: gh, now: made + 2 * DAY });
    const v = promiseView(h.db, getPromise(h.db, p.id)!);
    expect(v.periods[0].state).toBe("kept");
    expect(getPromise(h.db, p.id)!.status.release?.tag).toBe("v1.0");
    delete process.env.SIGIL_KEPT_GITHUB_URL;
  });

  it("notes a failed check on the promise and goes on with the others", async () => {
    const p = await verifiedWithPromise({ kind: "burn", wallet: TEAM, amount: "1", every: "day" }, T0);
    const down = (async () => new Response("down", { status: 500 })) as typeof fetch;
    const r = await checkPromises(h.db, { rpc: rpcClient("http://chain.test", { fetch: down, retries: 1, backoffMs: 0 }), now: T0 + 3 * DAY });
    expect(r).toEqual({ checked: 0, failed: 1 });
    expect(getPromise(h.db, p.id)!.status.error).toMatch(/500/);
  });
});

describe("records in the hourly seal", () => {
  it("adds each record's leaf to the seal, and the proof verifies against the root", async () => {
    listToken(A, "Alpha", "ALP");
    const { claim } = createClaim(h.db, { address: A, website: "https://alpha.example", x: "alpha", promises: [{ kind: "note", text: "We burn the fees." }] });
    h.db.prepare("UPDATE kept_claims SET state = 'waiting' WHERE id = ?").run(claim.id);
    approveClaim(h.db, claim.id);
    const promiseId = (h.db.prepare("SELECT id FROM kept_promises").get() as { id: string }).id;
    approvePromise(h.db, promiseId);
    const record = addRecord(h.db, A, "period", "x:0", { result: "kept" });
    // The leaf is the hash of the public canonical JSON, with no salt.
    expect(record.leaf).toBe(hex32(leafHash(`sigil-kept-v1\n${canonicalJson(record.record)}`)));
    expect(keptLeaf(record.record)).toBe(record.leaf);

    const made = sealPending(h.db, Date.now() + 2 * 3_600_000);
    expect(made).toHaveLength(1);
    expect(made[0].leaves).toBe(3);
    const proof = proofForLeaf(h.db, record.hour, record.leaf)!;
    expect(verifyProof(fromHex32(proof.root), fromHex32(record.leaf), proof.proof.map(fromHex32))).toBe(true);

    const api = await (await h.raw("GET", `kept/records/${record.id}`)).json();
    expect(api.sealed).toBe(true);
    expect(api.proof.root).toBe(made[0].root);
    expect(keptLeaf(api.record)).toBe(api.leaf);
    // Nothing is sealed twice.
    expect(sealPending(h.db, Date.now() + 2 * 3_600_000)).toHaveLength(0);
  });
});

describe("the badge", () => {
  it("says Verified, or the promises kept, and is absent for a token nobody claimed", async () => {
    expect(badgeSvg({ kept: 0, decided: 0 })).toContain(">Verified<");
    const svg = badgeSvg({ kept: 6, decided: 7 });
    expect(svg).toContain(">Promises kept 6 of 7<");
    expect(svg).toContain("<title>Sigil Kept: Promises kept 6 of 7</title>");
    expect(svg.startsWith("<svg")).toBe(true);

    const { GET } = await import("../src/app/kept/badge/[file]/route");
    const get = (file: string) => GET(new Request(`${ORIGIN}/kept/badge/${file}`), { params: Promise.resolve({ file }) });
    listToken(A, "Alpha", "ALP");
    expect((await get(`${A}.svg`)).status).toBe(404);
    seedSigil(h.db, `sigil-kept-${"0".repeat(40)}`, "$TEST", "0x8888888888888888888888888888888888888888");
    const res = await get(`${SIGIL_TOKEN}.svg`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/image\/svg\+xml/);
    expect(await res.text()).toContain(">Verified<");
    expect((await get("nonsense.svg")).status).toBe(404);
  });
});

describe("Sigil's own token", () => {
  it("is recorded once as verified with its daily burn promise", () => {
    const first = seedSigil(h.db, `sigil-kept-${"1".repeat(40)}`, "$TEST", "0x8888888888888888888888888888888888888888");
    expect(first.created).toBe(true);
    expect(seedSigil(h.db, `sigil-kept-${"1".repeat(40)}`, "$TEST", "0x8888888888888888888888888888888888888888")).toEqual({ created: false, key: null });
    const token = getToken(h.db, SIGIL_TOKEN)!;
    expect(token.verified).toBe(true);
    expect(listTokens(h.db, { show: "verified" }).tokens.map((t) => t.address)).toEqual([SIGIL_TOKEN]);
    const promises = h.db.prepare("SELECT kind, params, state FROM kept_promises WHERE address = ?").all(SIGIL_TOKEN) as { kind: string; params: string; state: string }[];
    expect(promises).toHaveLength(1);
    expect(promises[0]).toMatchObject({ kind: "burn", state: "approved" });
    expect(JSON.parse(promises[0].params)).toEqual({ kind: "burn", wallet: "0x"+"8".repeat(40), amount: "1", every: "day" });
    expect(() => burnPotFromEnv({})).toThrow(/SIGIL_BURN_POT/);
    expect(token.symbol).toBe("TEST");
    expect(() => tickerFromEnv({})).toThrow(/SIGIL_TOKEN_SYMBOL/);
    expect(tickerFromEnv({ SIGIL_TOKEN_SYMBOL: "ABC" })).toBe("$ABC");
  });
});

describe("the hourly round", () => {
  it("runs once an hour unless forced, and says what it did", async () => {
    const m = marketStub([{ pool: "0xp1", base: tok(A, "Alpha", "ALP"), quote: weth, reserve: 20_000, volume: 5_000 }], []);
    const opts = { listing: { fetch: m.fetch, ...quiet, sorts: ["h24_volume_usd_desc"] }, check: {} };
    expect(await keptTick(h.db, opts)).toMatch(/listing: 1 listed/);
    expect(await keptTick(h.db, opts)).toBeNull();
    expect(await keptTick(h.db, { ...opts, force: true })).toMatch(/promises: 0 checked/);
  });
});

describe("coverage across every dex, and logos", () => {
  const coin = (i: number) => `0xc${(i + 1).toString(16).padStart(39, "0")}`;
  const poolOf = (i: number, reserve: number, volume = reserve / 10): StubPool => ({ pool: `0xdexpool${i}`, base: tok(coin(i), `Coin ${i}`, `C${i}`), quote: weth, reserve, volume });

  it("reads each dex page by page until a page has no pool over the bar, plus trending and new pools", async () => {
    // Dex one: a full page over the bar, then a full page under it (where it stops), then one it never reads.
    const one = [...Array.from({ length: 20 }, (_, i) => poolOf(i, 15_000 + i)), ...Array.from({ length: 20 }, (_, i) => poolOf(20 + i, 500)), ...Array.from({ length: 20 }, (_, i) => poolOf(40 + i, 90_000))];
    // Dex two: a pool with no reserve reported but real trading keeps the dex being read.
    const two = [...Array.from({ length: 20 }, (_, i) => poolOf(100 + i, 0, i === 3 ? 50_000 : 10)), poolOf(200, 30_000)];
    const m = marketStub([], [{ pair: "0xdexpool3", base: { address: coin(3), name: "Coin 3", symbol: "C3" }, quote: { address: WETH, name: "WETH", symbol: "WETH" }, liquidity: 15_003, volume: 1, image: "https://cdn.example/c3.png" }], {
      dexes: ["dex-one", "dex-two"],
      dexPools: { "dex-one": one, "dex-two": two },
      images: { [coin(5)]: "https://images.example/c5.png" },
    });
    const r = await refreshListing(h.db, { fetch: m.fetch, ...quiet });
    const pages = (dex: string) => m.calls.filter((c) => c.includes(`/dexes/${dex}/pools`)).length;
    expect(pages("dex-one")).toBe(2);
    expect(pages("dex-two")).toBe(2);
    expect(m.calls.some((c) => c.includes("/trending_pools?"))).toBe(true);
    expect(m.calls.some((c) => c.includes("/new_pools?"))).toBe(true);
    expect(getToken(h.db, coin(0))!.listed).toBe(true);
    expect(getToken(h.db, coin(25))?.listed ?? false).toBe(false);
    expect(getToken(h.db, coin(45))).toBeNull(); // never read
    expect(getToken(h.db, coin(200))!.listed).toBe(true);
    expect(r.listed).toBe(21);
    // Logos: DexScreener's first, then GeckoTerminal's token records for the rest over the bar.
    expect(getToken(h.db, coin(3))!.imageUrl).toBe("https://cdn.example/c3.png");
    expect(getToken(h.db, coin(5))!.imageUrl).toBe("https://images.example/c5.png");
    expect(getToken(h.db, coin(6))!.imageUrl).toBeNull(); // the listing's placeholder is not a logo
  });

  it("carries on at the next dex in the next round when a round runs out of calls", async () => {
    const dexes = ["d0", "d1", "d2", "d3"];
    const m = marketStub([], [], { dexes, dexPools: Object.fromEntries(dexes.map((d, i) => [d, [poolOf(300 + i, 50_000)]])) });
    const opts = { fetch: m.fetch, ...quiet, sorts: [], extras: [], maxCalls: 3 };
    await refreshListing(h.db, opts); // the dex list, then d0 and d1
    await refreshListing(h.db, opts); // d2 and d3
    const read = m.calls.filter((c) => c.includes("/dexes/")).map((c) => /dexes\/(d\d)/.exec(c)![1]);
    expect(read).toEqual(["d0", "d1", "d2", "d3"]);
    expect(dexes.every((_, i) => getToken(h.db, coin(300 + i))?.listed)).toBe(true);
  });

  it("leaves out pools that did not trade, or whose liquidity is far beyond any trade (a mispriced side)", async () => {
    const m = marketStub(
      [
        { pool: "0xreal", base: tok(A, "Alpha", "ALP"), quote: weth, reserve: 40_000, volume: 2_000 },
        { pool: "0xbillion", base: tok(B, "Billion USD", "BUSD"), quote: usdg, reserve: 1_000_000_000, volume: 2 },
        { pool: "0xasleep", base: tok(C, "Asleep", "ZZZ"), quote: weth, reserve: 41_000_000, volume: 0 },
      ],
      [],
    );
    await refreshListing(h.db, { fetch: m.fetch, ...quiet, sorts: ["h24_volume_usd_desc"] });
    expect(getToken(h.db, A)!.liquidityUsd).toBe(40_000);
    expect(getToken(h.db, B)!.listed).toBe(false);
    expect(getToken(h.db, B)!.liquidityUsd).toBe(0);
    expect(getToken(h.db, C)!.listed).toBe(false);
  });

  it("keeps a token no source named this round for a day, then lets it leave the list", async () => {
    listToken(A, "Alpha", "ALP", 50_000);
    const empty = marketStub([], []);
    await refreshListing(h.db, { fetch: empty.fetch, ...quiet, sorts: [], extras: [], dexes: false });
    expect(getToken(h.db, A)!.listed).toBe(true);
    h.db.prepare("UPDATE kept_tokens SET updated_at = ? WHERE address = ?").run(new Date(Date.now() - 2 * DAY).toISOString(), A.toLowerCase());
    await refreshListing(h.db, { fetch: empty.fetch, ...quiet, sorts: [], extras: [], dexes: false });
    expect(getToken(h.db, A)!.listed).toBe(false);
  });

  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]);
  const ICO = new Uint8Array([0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0, 32, 0, 0, 0]);

  it("accepts only PNG, JPEG, WebP, GIF and ICO by their bytes", () => {
    expect(sniffImage(PNG)).toBe("image/png");
    expect(sniffImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe("image/jpeg");
    expect(sniffImage(new TextEncoder().encode("GIF89a......"))).toBe("image/gif");
    expect(sniffImage(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
    expect(sniffImage(ICO)).toBe("image/x-icon");
    expect(sniffImage(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull();
    expect(sniffImage(new TextEncoder().encode("<!doctype html><html>"))).toBeNull();
  });

  it("fetches logos from the listing, then the site's icon, keeps them a day, and serves them with a tag", async () => {
    listToken(A, "Alpha", "ALP");
    listToken(B, "Beta", "BET");
    listToken(C, "Gamma", "GAM");
    h.db.prepare("UPDATE kept_tokens SET image_url = ? WHERE address = ?").run("https://cdn.example/alpha.svg", A);
    h.db.prepare("UPDATE kept_tokens SET image_url = ?, links = ? WHERE address = ?").run("https://cdn.example/beta-huge.png", JSON.stringify([{ kind: "website", url: "https://beta.example/", label: "beta.example" }]), B);
    const asked: string[] = [];
    const big = new Uint8Array(300 * 1024);
    big.set(PNG);
    const f = async (url: string) => {
      asked.push(url);
      if (url === "https://cdn.example/alpha.svg") return new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', { headers: { "content-type": "image/svg+xml" } });
      if (url === "https://cdn.example/beta-huge.png") return new Response(big, { headers: { "content-type": "image/png" } });
      if (url === "https://beta.example/") return new Response('<html><head><link rel="icon" href="/icon.svg"><link rel="apple-touch-icon" sizes="180x180" href="/apple.png"></head></html>');
      if (url === "https://beta.example/apple.png") return new Response(PNG, { headers: { "content-type": "image/png" } });
      return new Response("no", { status: 404 });
    };
    const now = Date.now();
    expect(await refreshLogos(h.db, { fetch: f, nowMs: now })).toEqual({ tried: 3, found: 1 });
    expect(asked).not.toContain("https://beta.example/icon.svg");
    expect(getToken(h.db, A)!.logo).toBeNull(); // SVG refused
    expect(getToken(h.db, C)!.logo).toBeNull(); // nothing to try
    const tag = getToken(h.db, B)!.logo!;
    expect(tag).toMatch(/^[0-9a-f]{16}$/);
    // Within a day nothing is asked again.
    expect((await refreshLogos(h.db, { fetch: f, nowMs: now + 3_600_000 })).tried).toBe(0);

    const { GET } = await import("../src/app/kept/logo/[address]/route");
    const get = (address: string, headers: Record<string, string> = {}, v = "") =>
      GET(new Request(`${ORIGIN}/kept/logo/${address}${v ? `?v=${v}` : ""}`, { headers }), { params: Promise.resolve({ address }) });
    const res = await get(B, {}, tag);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("etag")).toBe(`"${tag}"`);
    expect(res.headers.get("cache-control")).toContain("immutable");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
    expect((await get(B, { "if-none-match": `"${tag}"` })).status).toBe(304);
    expect((await get(A)).status).toBe(404);
    expect((await get("nonsense")).status).toBe(404);
  });

  it("finds the icons a homepage names, largest first, and /favicon.ico last", async () => {
    const f = async () => new Response('<link rel="shortcut icon" href="/f32.png"><link rel="icon" sizes="192x192" href="https://cdn.site.example/f192.png"><link rel="mask-icon" href="/m.png">');
    expect(await siteIcons("https://site.example/path", f)).toEqual(["https://cdn.site.example/f192.png", "https://site.example/f32.png", "https://site.example/favicon.ico"]);
    expect(await siteIcons("http://site.example/", f)).toEqual([]);
  });
});

describe("a claim against the market listing", () => {
  it("passes only when the website and X are the ones the listing names", async () => {
    const { listingMatch } = await import("../src/server/keptflow");
    const token = { links: [{ kind: "website", url: "https://www.team.example/", label: "Website" }, { kind: "x", url: "https://x.com/TeamX", label: "X" }] } as never;
    expect(listingMatch(token, "https://team.example", "teamx").ok).toBe(true);
    const other = listingMatch(token, "https://impostor.example", "teamx");
    expect(other.ok).toBe(false);
    expect(other.detail).toContain("team.example");
    expect(listingMatch(token, "https://team.example", "someoneelse").ok).toBe(false);
    expect(listingMatch({ links: [] } as never, "https://team.example", "teamx").ok).toBe(false);
    const xOnly = { links: [{ kind: "x", url: "https://x.com/TeamX", label: "X" }] } as never;
    expect(listingMatch(xOnly, "https://team.example", "TeamX").ok).toBe(true);
    expect(listingMatch(xOnly, "https://team.example", "other").ok).toBe(false);
  });
});

describe("a token the hourly round has not reached", () => {
  it("is read from DexScreener on demand and written like the round would", async () => {
    const { lookupToken, getToken } = await import("../src/server/kept");
    const addr = "0x" + "7".repeat(40);
    const pair = { chainId: "robinhood", pairAddress: "0x" + "ab".repeat(32), baseToken: { address: addr, name: "Late Coin", symbol: "LATE" }, quoteToken: { address: "0x" + "1".repeat(40) }, liquidity: { usd: 54000 }, volume: { h24: 13000 }, info: { websites: [{ url: "https://late.example" }], socials: [{ type: "twitter", url: "https://x.com/late" }] } };
    let calls = 0;
    const f = (async () => {
      calls++;
      return new Response(JSON.stringify([pair]), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const t = await lookupToken(h.db, addr, f);
    expect(t?.name).toBe("Late Coin");
    expect(t?.listed).toBe(true);
    expect(getToken(h.db, addr)?.liquidityUsd).toBe(54000);
    await lookupToken(h.db, addr, f);
    expect(calls).toBe(1);
    const none = (async () => new Response("[]", { status: 200 })) as unknown as typeof fetch;
    expect(await lookupToken(h.db, "0x" + "6".repeat(40), none)).toBeNull();
  });
});
