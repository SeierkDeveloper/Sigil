// Kept v2, watched: the market read every few minutes, sells shown in dollars, liquidity that falls,
// wallets found on the chain around a launch, copies of a verified token, and the list the extension reads.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { harness, type Harness } from "./helpers";
import { chainStub, siteStub } from "./kept-helpers";
import { setDb } from "../src/server/db";
import { addRecord, getToken, upsertToken } from "../src/server/kept";
import { approveClaim, createClaim, runClaimCheck, withdrawnOf, withdrawPromise } from "../src/server/keptflow";
import { rpcClient, tokenScore } from "../src/server/keptchain";
import {
  addEvent,
  alertsOf,
  discoverWallets,
  eventsOf,
  findCopies,
  liquidityWatch,
  marketOf,
  movesOf,
  officialList,
  readMarket,
  setLinks,
  setWallets,
  statusOf,
  walletsOf,
  watchWallet,
} from "../src/server/keptwatch";

const DAY = 86_400_000;
const A = "0x1111111111111111111111111111111111111111";
const COPY = "0x3333333333333333333333333333333333333333";
const OLD_COPY = "0x4444444444444444444444444444444444444444";
const POOL = "0x7777777777777777777777777777777777777777";
const CREATOR = "0xc0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0";
const SNIPER = "0x5151515151515151515151515151515151515151";
const SMALL = "0x5252525252525252525252525252525252525252";
const LAUNCHPAD = "0x6666666666666666666666666666666666666666";
const TEAM = "0x9999999999999999999999999999999999999999";
const site = "https://alpha.example";
const e18 = 10n ** 18n;
const V4_SWAP = "0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f";

let h: Harness;
beforeEach(() => {
  h = harness();
  setDb(h.db);
  process.env.SIGIL_NODE_ALLOW_PRIVATE = "off";
});
afterEach(() => setDb(null));

async function verified(nowMs = Date.now()) {
  upsertToken(h.db, { address: A, name: "Alpha", symbol: "ALP", liquidityUsd: 50_000, volumeUsd: 20_000, pools: 1, links: [] });
  const { claim, key } = createClaim(h.db, { address: A, website: site, x: "alpha_team" }, nowMs);
  const pages = siteStub({ [`${site}/.well-known/sigil-kept.txt`]: { body: claim.proofToken }, [`${site}/`]: { body: A } });
  await runClaimCheck(h.db, claim.id, pages.fetch);
  approveClaim(h.db, claim.id, nowMs);
  return { claim, key, pages };
}

/** DexScreener: the token's pairs, and a search that also finds copies. */
function dex(o: { liquidity: number; price?: number; created?: number; copies?: { address: string; created: number }[] }) {
  const calls: string[] = [];
  const pair = (address: string, created: number, liquidity: number) => ({
    chainId: "robinhood",
    pairAddress: address === A ? POOL : `0x${address.slice(2, 4).repeat(20)}`,
    baseToken: { address, name: "Alpha", symbol: "ALP" },
    quoteToken: { address: "0x0bd7d308f8e1639fab988df18a8011f41eacad73", symbol: "WETH" },
    priceUsd: String(o.price ?? 0.002),
    liquidity: { usd: liquidity },
    volume: { h24: 1000 },
    pairCreatedAt: created,
  });
  const f = async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    calls.push(url.toString());
    if (url.pathname.startsWith("/tokens/v1/robinhood/")) return Response.json([pair(A, o.created ?? Date.UTC(2026, 10, 1), o.liquidity)]);
    if (url.pathname === "/latest/dex/search") return Response.json({ pairs: [pair(A, o.created ?? 0, o.liquidity), ...(o.copies ?? []).map((c) => pair(c.address, c.created, 900))] });
    return new Response("not found", { status: 404 });
  };
  return { fetch: f as typeof fetch, calls };
}

describe("the market and sells", () => {
  it("reads price, pools and liquidity, and shows a move into the pool as a sale in dollars", async () => {
    const T0 = Date.UTC(2026, 10, 1);
    const named = T0 + 10 * DAY;
    const { key, pages } = await verified(named);
    await readMarket(h.db, [A], dex({ liquidity: 40_000, price: 0.002 }).fetch, named);
    expect(marketOf(h.db, A)).toMatchObject({ priceUsd: 0.002, liquidityUsd: 40_000, pools: [POOL], launchedAt: T0 });
    const [w] = await setWallets(h.db, { address: A, key, add: [{ wallet: TEAM, label: "Team" }] }, pages.fetch, named);
    const b = (ms: number) => Math.floor((ms - T0) / 1000);
    const chain = chainStub({
      head: b(named + 3_600_000),
      genesisMs: T0,
      maxRange: 400_000,
      logs: [
        { address: A, from: TEAM, to: POOL, amount: 2_000_000n * e18, block: b(named + 60), tx: "0x" + "a".repeat(64) },
        { address: A, from: POOL, to: TEAM, amount: 10_000n * e18, block: b(named + 120), tx: "0x" + "b".repeat(64) },
        // Liquidity added to the pool: no swap in the transaction, so not a sale.
        { address: A, from: TEAM, to: POOL, amount: 5_000n * e18, block: b(named + 180), tx: "0x" + "9".repeat(64) },
      ],
      receipts: { ["0x" + "a".repeat(64)]: [V4_SWAP], ["0x" + "b".repeat(64)]: [V4_SWAP], ["0x" + "9".repeat(64)]: ["0xf208f4912782fd25c7f114ca3723a2d5dd6f3bcc3ac8db5af63baa85f711d5ec"] },
    });
    await watchWallet(h.db, walletsOf(h.db, A)[0], { rpc: rpcClient("http://chain.test", { fetch: chain.fetch, backoffMs: 0 }), now: named + 3_600_000 });
    const moves = movesOf(h.db, w.id);
    expect(moves.map((m) => [m.kind, m.usd])).toEqual([
      [null, null],
      ["buy", 20],
      ["sell", 4_000],
    ]);
    expect(eventsOf(h.db, A).map((e) => e.title).sort()).toEqual(["Alpha, team wallet sent ALP", "Alpha, team wallet sold ALP"]);
    expect(eventsOf(h.db, A).find((e) => e.title.endsWith("sold ALP"))).toMatchObject({ body: "Team sold 2,000,000 ALP, about $4,000." });
  });
});

describe("Uniswap v4 pools", () => {
  it("count the shared v4 contract as the pool, since a v4 pool has an id and no address", async () => {
    await verified();
    const f = (async () =>
      Response.json([{ chainId: "robinhood", pairAddress: "0x" + "c5".repeat(32), baseToken: { address: A, name: "Alpha", symbol: "ALP" }, priceUsd: "0.001", liquidity: { usd: 9000 }, pairCreatedAt: 1 }])) as unknown as typeof fetch;
    await readMarket(h.db, [A], f);
    expect(marketOf(h.db, A)?.pools).toEqual(["0x8366a39cc670b4001a1121b8f6a443a643e40951"]);
  });
});

describe("liquidity watch", () => {
  it("tells followers when liquidity falls 30% or more within the hour, once in six hours", async () => {
    await verified();
    const t = Date.UTC(2026, 11, 3, 12);
    await readMarket(h.db, [A], dex({ liquidity: 40_000 }).fetch, t);
    await readMarket(h.db, [A], dex({ liquidity: 32_000 }).fetch, t + 5 * 60_000);
    expect(liquidityWatch(h.db, t + 5 * 60_000)).toBe(0); // 20% is not enough
    await readMarket(h.db, [A], dex({ liquidity: 24_000 }).fetch, t + 10 * 60_000);
    expect(liquidityWatch(h.db, t + 10 * 60_000)).toBe(1);
    expect(eventsOf(h.db, A)[0]).toMatchObject({ kind: "liquidity", title: "Alpha, liquidity fell 40%", body: "Liquidity across its pools fell from $40,000 to $24,000 within the hour." });
    await readMarket(h.db, [A], dex({ liquidity: 10_000 }).fetch, t + 15 * 60_000);
    expect(liquidityWatch(h.db, t + 15 * 60_000)).toBe(0); // told already
    // A small pool is not watched: noise, not news.
    h.db.prepare("DELETE FROM kept_liquidity").run();
    h.db.prepare("DELETE FROM kept_events").run();
    await readMarket(h.db, [A], dex({ liquidity: 4_000 }).fetch, t + 8 * 3_600_000);
    await readMarket(h.db, [A], dex({ liquidity: 1_000 }).fetch, t + 8 * 3_600_000 + 5 * 60_000);
    expect(liquidityWatch(h.db, t + 8 * 3_600_000 + 5 * 60_000)).toBe(0);
  });
});

describe("team wallets found on the chain", () => {
  it("finds the creator, wallets given supply at the mint, and big buyers in the first minute, once", async () => {
    const T0 = Date.UTC(2026, 10, 1);
    const launchMs = T0 + 5 * DAY;
    const L = Math.floor((launchMs - T0) / 1000);
    const { key, pages } = await verified(T0 + 20 * DAY);
    await readMarket(h.db, [A], dex({ liquidity: 40_000, created: launchMs }).fetch, T0 + 20 * DAY);
    const supply = 1_000_000_000n * e18;
    const mint = "0x" + "c".repeat(64);
    const chain = chainStub({
      head: Math.floor((20 * DAY) / 1000),
      genesisMs: T0,
      maxRange: 4_000_000,
      supply,
      contracts: [LAUNCHPAD, POOL],
      txFrom: { [mint]: CREATOR },
      logs: [
        { address: A, from: "0x0000000000000000000000000000000000000000", to: LAUNCHPAD, amount: 900_000_000n * e18, block: L - 10, tx: mint },
        { address: A, from: "0x0000000000000000000000000000000000000000", to: TEAM, amount: 100_000_000n * e18, block: L - 10, tx: mint },
        { address: A, from: POOL, to: SNIPER, amount: 30_000_000n * e18, block: L + 5, tx: "0x" + "d".repeat(64) },
        { address: A, from: POOL, to: SMALL, amount: 2_000_000n * e18, block: L + 6, tx: "0x" + "e".repeat(64) },
        { address: A, from: POOL, to: "0x5353535353535353535353535353535353535353", amount: 40_000_000n * e18, block: L + 600, tx: "0x" + "f".repeat(64) }, // after the first minute
      ],
    });
    const rpc = rpcClient("http://chain.test", { fetch: chain.fetch, backoffMs: 0 });
    expect(await discoverWallets(h.db, A, { rpc, now: T0 + 20 * DAY })).toBe(3);
    const found = walletsOf(h.db, A);
    expect(found.map((w) => [w.wallet, w.label, w.source, w.reason])).toEqual([
      [CREATOR, "Creator wallet", "chain", "Sent the transaction that created the token"],
      [TEAM, "Launch supply", "chain", "Got 10% of the supply when it was created"],
      [SNIPER, "Early buyer", "chain", "Got 3% of the supply in the first minute of trading"],
    ]);
    expect(await discoverWallets(h.db, A, { rpc, now: T0 + 21 * DAY })).toBe(0); // once

    // The team cannot remove what was found; naming it keeps it and gives it the team's name.
    await setWallets(h.db, { address: A, key, remove: [found[0].id] }, pages.fetch);
    expect(walletsOf(h.db, A)).toHaveLength(3);
    await setWallets(h.db, { address: A, key, add: [{ wallet: TEAM, label: "Treasury" }] }, pages.fetch);
    expect(walletsOf(h.db, A).find((w) => w.wallet === TEAM)).toMatchObject({ label: "Treasury", source: "team" });
  });
});

describe("copies of a verified token", () => {
  it("lists copies found on DexScreener, and tells followers of those newer than the verification, once an hour", async () => {
    const verifiedAt = Date.UTC(2026, 11, 1);
    await verified(verifiedAt);
    const now = Date.UTC(2026, 11, 3);
    const d = dex({ liquidity: 40_000, copies: [{ address: COPY, created: now - 3_600_000 }, { address: OLD_COPY, created: verifiedAt - DAY }] });
    expect(await findCopies(h.db, d.fetch, now)).toBe(1);
    expect(getToken(h.db, COPY)).toMatchObject({ name: "Alpha", verified: false });
    expect(getToken(h.db, OLD_COPY)).not.toBeNull();
    expect(eventsOf(h.db, A).map((e) => [e.kind, e.title])).toEqual([["copycat", "Alpha, a copy appeared"]]);
    expect(eventsOf(h.db, A)[0].body).toContain(`trades at ${COPY.slice(0, 6)}...`);
    expect(await findCopies(h.db, d.fetch, now + 10 * 60_000)).toBeNull(); // not again within the hour
    expect(await findCopies(h.db, d.fetch, now + 2 * 3_600_000)).toBe(0); // and never twice for one copy
  });
});

describe("the list the extension reads", () => {
  it("has each verified token's hosts, links, wallets and pools, and the listed copies", async () => {
    const { key, pages } = await verified();
    await setLinks(h.db, { address: A, key, add: [{ kind: "app", value: "https://app.alpha.example" }, { kind: "discord", value: "discord.gg/AbC" }] }, pages.fetch);
    await setWallets(h.db, { address: A, key, add: [{ wallet: TEAM, label: "Team" }] }, pages.fetch);
    await readMarket(h.db, [A], dex({ liquidity: 40_000 }).fetch);
    upsertToken(h.db, { address: COPY, name: "Alpha", symbol: "ALPHA", liquidityUsd: 12_000, volumeUsd: 1, pools: 1, links: [] });
    const l = officialList(h.db);
    expect(l.tokens).toEqual([
      {
        address: A,
        name: "Alpha",
        symbol: "ALP",
        hosts: ["alpha.example", "app.alpha.example"],
        values: ["x.com/alpha_team", "app.alpha.example", "discord.gg/AbC"],
        wallets: [TEAM],
        pools: [POOL],
        score: { kept: 0, decided: 0 },
        alerts: [],
        clean: false,
        x: ["alpha_team"],
      },
    ]);
    expect(l.copies).toEqual([{ address: COPY, of: A }]);
    expect(l.unclaimed).toEqual([COPY]);
  });
});

describe("Kept for apps", () => {
  /** An approved promise of A with one broken period, as the hourly check leaves it. */
  function brokenPromise(atMs: number) {
    const id = "p_test_hold";
    h.db
      .prepare("INSERT INTO kept_promises (id, address, claim_id, kind, params, state, created_at, decided_at) VALUES (?, ?, ?, 'hold', '{}', 'approved', ?, ?)")
      .run(id, A, approvedClaimId(), new Date(atMs).toISOString(), new Date(atMs).toISOString());
    const rec = addRecord(h.db, A, "period", `${id}:0`, { promise: id, kind: "hold", result: "broken" }, atMs);
    addEvent(h.db, A, "broken", rec.id, "Alpha, a promise broke", "A hold promise was not kept.", `/kept/${A}`, atMs);
    return id;
  }
  const approvedClaimId = () => String((h.db.prepare("SELECT id FROM kept_claims WHERE address = ? AND state = 'approved'").get(A) as { id: string }).id);

  it("lists a verified token's warnings of the last week: sales, liquidity and broken promises, not plain sends", async () => {
    const now = Date.now();
    await verified(now - 30 * DAY);
    addEvent(h.db, A, "move", "m1", "Alpha, team wallet sent ALP", "Team sent 5 ALP.", `/kept/${A}`, now - 3_600_000);
    addEvent(h.db, A, "move", "m2", "Alpha, team wallet sold ALP", "Team sold 5 ALP.", `/kept/${A}`, now - 2 * 3_600_000);
    addEvent(h.db, A, "liquidity", "l1", "Alpha, liquidity fell 40%", "Liquidity fell.", `/kept/${A}`, now - 9 * DAY);
    brokenPromise(now - DAY);
    const alerts = alertsOf(h.db, A, now);
    expect(alerts.map((x) => x.kind)).toEqual(["sold", "broken"]);
    expect(officialList(h.db, now).tokens[0].alerts).toHaveLength(2);
  });

  it("answers for many tokens at once: verified, a copy, not claimed and unknown", async () => {
    const now = Date.now();
    await verified(now - DAY);
    upsertToken(h.db, { address: COPY, name: "Alpha", symbol: "ALPHA", liquidityUsd: 12_000, volumeUsd: 1, pools: 1, links: [] });
    upsertToken(h.db, { address: OLD_COPY, name: "Gamma", symbol: "GAM", liquidityUsd: 12_000, volumeUsd: 1, pools: 1, links: [] });
    const s = statusOf(h.db, [A, COPY, OLD_COPY, SMALL, "nonsense", A.toUpperCase().replace("0X", "0x")], now);
    expect(s.map((x) => [x.address, x.state, x.copyOf])).toEqual([
      [A, "verified", null],
      [COPY, "unclaimed", A],
      [OLD_COPY, "unclaimed", null],
      [SMALL, "unknown", null],
    ]);
    expect(s[0]).toMatchObject({ name: "Alpha", score: { kept: 0, decided: 0 }, alerts: [] });
    expect(s[0].page).toMatch(new RegExp(`/kept/${A}$`));
  });

  it("withdraws a mistaken promise: it leaves the score and the warnings, its records stay, and the reason is public", async () => {
    const now = Date.now();
    await verified(now - 30 * DAY);
    const id = brokenPromise(now - DAY);
    h.db.prepare("INSERT INTO kept_periods (promise_id, idx, starts_at, ends_at, state) VALUES (?, 0, ?, ?, 'broken')").run(id, now - 2 * DAY, now - DAY);
    expect(tokenScore(h.db, A)).toEqual({ kept: 0, decided: 1 });
    expect(() => withdrawPromise(h.db, id, "")).toThrow(/reason/);
    withdrawPromise(h.db, id, "The wallet named was the token contract itself, which cannot hold the token.", now);
    expect(tokenScore(h.db, A)).toEqual({ kept: 0, decided: 0 });
    expect(alertsOf(h.db, A, now)).toEqual([]);
    expect(withdrawnOf(h.db, A)).toEqual([{ promise: id, reason: "The wallet named was the token contract itself, which cannot hold the token.", at: expect.any(String) }]);
    expect(eventsOf(h.db, A).map((e) => e.kind)).toContain("broken");
    expect(() => withdrawPromise(h.db, id, "again")).toThrow(/approved/);
  });
});
