// Kept v3: the sell test, the contract X-ray, insider tracing, clean supply, block-by-block alerts,
// pre-claims verified from block one, the threat radar, Kept Bond and the registry.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeAbiParameters, encodeEventTopics, encodeFunctionResult, keccak256, toFunctionSelector, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { harness, ORIGIN, type Harness } from "./helpers";
import { chainStub, siteStub } from "./kept-helpers";
import { setDb } from "../src/server/db";
import { addRecord, getMeta, getToken, setMeta, upsertToken } from "../src/server/kept";
import { approveClaim, createClaim, runClaimCheck } from "../src/server/keptflow";
import { rpcClient, type Rpc } from "../src/server/keptchain";
import { eventsOf, officialList, readMarket, setWallets, statusOf } from "../src/server/keptwatch";
import { PROBE_ETH, revertText, scanOf, selectorsIn, sellLine, sellTest, xray, xrayLine, type SellTest } from "../src/server/keptsafety";
import { refreshInsiderHoldings, traceInsiders, type InsiderMap } from "../src/server/keptinsiders";
import { checkClean, cleanOf, judge, registryChanges, registryTick } from "../src/server/keptclean";
import { liveTick } from "../src/server/keptlive";
import { confirmPreclaim, prelaunchTick, preclaimOf, startPreclaim, tokensCreatedBy } from "../src/server/keptprelaunch";
import { handleSkeleton, looksLikeHandle, noteThreat, reportHandle, threatsOf } from "../src/server/keptradar";
import { bondsOf, bondTick, promiseHash } from "../src/server/keptbond";
import { BOND_ABI, PROBE_ABI } from "../src/server/keptcontracts";
import { checksFor, queueTick, requestTrace } from "../src/server/keptv3";

const DAY = 86_400_000;
const A = "0x1111111111111111111111111111111111111111";
const POOL = "0x7777777777777777777777777777777777777777";
const CREATOR = "0xc0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0";
const FUNDER = "0xf0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0";
const B1 = "0xb1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1";
const B2 = "0xb2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2";
const B3 = "0xb3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3";
const LONE = "0xb4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4";
const SIDE = "0x5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d";
const WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73";
const ZERO = "0x0000000000000000000000000000000000000000";
const site = "https://alpha.example";
const e18 = 10n ** 18n;

let h: Harness;
beforeEach(() => {
  h = harness();
  setDb(h.db);
  process.env.SIGIL_NODE_ALLOW_PRIVATE = "off";
});
afterEach(() => {
  setDb(null);
  delete process.env.SIGIL_KEPT_BOND;
  delete process.env.SIGIL_KEPT_BOND_FROM;
});

async function verified(nowMs = Date.now(), address = A) {
  upsertToken(h.db, { address, name: "Alpha", symbol: "ALP", liquidityUsd: 50_000, volumeUsd: 20_000, pools: 1, links: [] });
  const { claim, key } = createClaim(h.db, { address, website: site, x: "alpha_team" }, nowMs);
  const pages = siteStub({ [`${site}/.well-known/sigil-kept.txt`]: { body: claim.proofToken }, [`${site}/`]: { body: address } });
  await runClaimCheck(h.db, claim.id, pages.fetch);
  approveClaim(h.db, claim.id, nowMs);
  return { claim, key };
}

/** DexScreener's token endpoint: one pool for A. */
function dex(o: { kind?: "v2" | "v3" | "v4"; created: number; quote?: string; pair?: string }) {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname.startsWith("/tokens/v1/robinhood/")) {
      return Response.json([
        {
          chainId: "robinhood",
          dexId: "uniswap",
          labels: [o.kind ?? "v3"],
          pairAddress: o.pair ?? POOL,
          baseToken: { address: A, name: "Alpha", symbol: "ALP" },
          quoteToken: { address: o.quote ?? WETH, symbol: "WETH" },
          priceUsd: "0.002",
          liquidity: { usd: 40_000 },
          volume: { h24: 1000 },
          pairCreatedAt: o.created,
        },
      ]);
    }
    return Response.json([]);
  }) as typeof fetch;
}

/** An Rpc that answers from a table; anything else is refused like the node does. */
function rpcOf(answers: (method: string, params: unknown[]) => unknown): Rpc & { calls: [string, unknown[]][] } {
  const calls: [string, unknown[]][] = [];
  return {
    calls,
    async call<T>(method: string, params: unknown[]): Promise<T> {
      calls.push([method, params]);
      const v = answers(method, params);
      if (v instanceof Error) throw v;
      return v as T;
    },
  };
}

const probeResult = (r: Partial<{ stage: number; poolSentBuy: bigint; bought: bigint; transferSent: bigint; transferReceived: bigint; sellSent: bigint; poolGotSell: bigint; ethBack: bigint; reason: Hex }>) =>
  encodeFunctionResult({
    abi: PROBE_ABI,
    functionName: "probe",
    result: { stage: 0, poolSentBuy: 0n, bought: 0n, transferSent: 0n, transferReceived: 0n, sellSent: 0n, poolGotSell: 0n, ethBack: 0n, reason: "0x", ...r },
  });

describe("the sell test", () => {
  it("runs the probe in a read-only call with its code placed by a state override, and reads the taxes", async () => {
    const rpc = rpcOf((m, p) => {
      if (m === "eth_call") {
        const [tx, block, override] = p as [{ to: string; data: string }, string, Record<string, { code: string; balance: string }>];
        expect(block).toBe("latest");
        expect(override[tx.to].code.startsWith("0x")).toBe(true);
        return probeResult({ poolSentBuy: 1000n * e18, bought: 950n * e18, transferSent: 475n * e18, transferReceived: 475n * e18, sellSent: 475n * e18, poolGotSell: 427n * e18 + e18 / 2n, ethBack: (PROBE_ETH * 40n) / 100n });
      }
      return new Error(`unexpected ${m}`);
    });
    const t = await sellTest(h.db, A, { rpc, fetch: dex({ kind: "v3", created: Date.now() }) });
    expect(t.outcome).toBe("sold");
    expect(t.venue).toMatchObject({ kind: 3, quote: "WETH" });
    expect(t.buyTax).toBeCloseTo(0.05, 3);
    expect(t.transferTax).toBe(0);
    expect(t.sellTax).toBeCloseTo(0.1, 3);
    expect(t.roundTripLoss).toBeCloseTo(0.2, 2);
    expect(sellLine(t)).toMatch(/^You can sell: tax 5% on buys, 0% on transfers, 10% on sells/);
    expect(scanOf<SellTest>(h.db, A, "sell")?.ok).toBe(true);
  });

  it("names the step that failed, with the token's own revert reason", async () => {
    const reason = ("0x08c379a0" + encodeAbiParameters([{ type: "string" }], ["Trading not open"]).slice(2)) as Hex;
    const rpc = rpcOf((m) => (m === "eth_call" ? probeResult({ stage: 4, poolSentBuy: 10n, bought: 10n, transferSent: 5n, transferReceived: 5n, reason }) : new Error(m)));
    const t = await sellTest(h.db, A, { rpc, fetch: dex({ kind: "v2", created: Date.now() }) });
    expect(t.outcome).toBe("sell_failed");
    expect(t.reason).toBe("Trading not open");
    expect(sellLine(t)).toMatch(/refused: holders may not be able to sell/);
    expect(revertText("0x4e487b710000000000000000000000000000000000000000000000000000000000000011")).toBe("Panic 17");
  });

  it("says plainly when there is no pool to test on", async () => {
    const t = await sellTest(h.db, A, { rpc: rpcOf(() => new Error("no chain")), fetch: (async () => Response.json([])) as typeof fetch });
    expect(t.outcome).toBe("no_pool");
    expect(sellLine(t)).toMatch(/^Not tested/);
  });
});

describe("the contract X-ray", () => {
  const push4 = (sig: string) => `63${toFunctionSelector(sig).slice(2)}`;
  const code = (...sigs: string[]) => `0x6080${sigs.map(push4).join("80")}00`;

  it("reads owner powers from the code and whether the owner gave them up", async () => {
    let owner = `0x${"0".repeat(24)}${"ab".repeat(20)}`;
    const rpc = rpcOf((m, p) => {
      if (m === "eth_getCode") return code("mint(address,uint256)", "setBuyTax(uint256)", "transfer(address,uint256)");
      if (m === "eth_getStorageAt") return `0x${"0".repeat(64)}`;
      if (m === "eth_call") return (p[0] as { data: string }).data === "0x8da5cb5b" ? owner : new Error("revert");
      return new Error(m);
    });
    const x = await xray(h.db, A, { rpc });
    expect(x.code).toBe("fixed");
    expect(x.powers.map((p) => [p.key, p.live])).toEqual([
      ["mint", true],
      ["tax", true],
    ]);
    expect(xrayLine(x)).toMatch(/The owner can still make new tokens, change the taxes/);
    owner = `0x${"0".repeat(64)}`;
    const y = await xray(h.db, A, { rpc });
    expect(y.ownerGone).toBe(true);
    expect(y.powers.every((p) => !p.live)).toBe(true);
    expect(xrayLine(y)).toMatch(/owner gave them up/);
  });

  it("calls a proxy upgradeable and reads the code behind it, and counts tokens with the same code", async () => {
    const impl = "0x" + "ee".repeat(20);
    upsertToken(h.db, { address: "0x2222222222222222222222222222222222222222", name: "Twin", symbol: "TWN", liquidityUsd: 20_000, volumeUsd: 1, pools: 1, links: [] });
    h.db.prepare("INSERT INTO kept_codes (address, code_hash, size, at) VALUES (?, ?, ?, ?)").run("0x2222222222222222222222222222222222222222", keccak256("0x60806040"), 4, 0);
    const rpc = rpcOf((m, p) => {
      if (m === "eth_getCode") return String(p[0]).toLowerCase() === impl ? code("upgradeTo(address)", "pause()") : "0x60806040";
      if (m === "eth_getStorageAt") return `0x${"0".repeat(24)}${impl.slice(2)}`;
      if (m === "eth_call") return new Error("no owner");
      return new Error(m);
    });
    const x = await xray(h.db, A, { rpc });
    expect(x.code).toBe("upgradeable");
    expect(x.powers.map((p) => p.key).sort()).toEqual(["pause", "upgrade"]);
    expect(x.sameCode).toMatchObject({ count: 1, examples: [{ symbol: "TWN" }] });
    expect(selectorsIn("0x63a9059cbb")).toEqual(new Set(["a9059cbb"]));
  });
});

describe("insider tracing", () => {
  const T0 = Date.UTC(2026, 10, 1);
  const L = 5 * 86_400; // the launch block (one block a second in the stub)
  const launchMs = T0 + L * 1000;
  const supply = 1_000_000_000n * e18;
  const chain = () =>
    chainStub({
      head: L + 20 * 86_400,
      genesisMs: T0,
      supply,
      contracts: [POOL],
      txFrom: { ["0x" + "c".repeat(64)]: CREATOR },
      balances: { [B1]: 30_000_000n * e18, [B2]: 20_000_000n * e18, [SIDE]: 15_000_000n * e18, [LONE]: 5_000_000n * e18 },
      logs: [
        { address: A, from: ZERO, to: POOL, amount: supply, block: L - 50, tx: "0x" + "c".repeat(64) },
        // B1 and B2 funded by the same wallet, B3 bought in the same transaction as B2, LONE on its own.
        { address: A, from: POOL, to: B1, amount: 30_000_000n * e18, block: L + 2, tx: "0x" + "1".repeat(64) },
        { address: A, from: POOL, to: B2, amount: 20_000_000n * e18, block: L + 3, tx: "0x" + "2".repeat(64) },
        { address: A, from: POOL, to: B3, amount: 10_000_000n * e18, block: L + 3, tx: "0x" + "2".repeat(64) },
        { address: A, from: POOL, to: LONE, amount: 5_000_000n * e18, block: L + 9, tx: "0x" + "3".repeat(64) },
        // B3 later passes its tokens to a fresh wallet.
        { address: A, from: B3, to: SIDE, amount: 10_000_000n * e18, block: L + 5000, tx: "0x" + "4".repeat(64) },
      ],
    });
  const blocks = async (from: number, to: number) =>
    [
      { hash: "0xf1", from: FUNDER, to: B1, value: e18, block: L - 10 },
      { hash: "0xf2", from: FUNDER, to: B2, value: e18, block: L - 9 },
      { hash: "0xf3", from: "0x" + "99".repeat(20), to: LONE, value: e18, block: L - 8 },
    ].filter((t) => t.block >= from && t.block <= to);

  it("finds the creator, links wallets by funder, bundle and passing tokens, and adds up what they hold", async () => {
    const c = chain();
    const m = await traceInsiders(h.db, A, { rpc: rpcClient("http://chain.test", { fetch: c.fetch, backoffMs: 0 }), fetch: dex({ created: launchMs }), blocks, now: T0 + 25 * DAY });
    expect(m.creator).toBe(CREATOR);
    expect(m.earlyBuyers).toBe(4);
    expect(m.clusters).toHaveLength(1);
    const cl = m.clusters[0];
    expect(cl.wallets.map((w) => w.address).sort()).toEqual([B1, B2, B3, FUNDER, SIDE].sort());
    expect(new Set(cl.links.map((l) => l.kind))).toEqual(new Set(["funded", "bundle", "passed"]));
    expect(cl.holdsShare).toBeCloseTo(0.065, 6); // 30M + 20M + 15M of 1B
    expect(m.hiddenHoldsShare).toBeCloseTo(0.065, 6);
    expect(cl.wallets.find((w) => w.address === B1)?.boughtShare).toBeCloseTo(0.03, 6);
    expect(scanOf<InsiderMap>(h.db, A, "insiders")?.ok).toBe(false); // over 5% hidden
  });

  it("counts wallets the team named as disclosed, and refreshes holdings without tracing again", async () => {
    const { key } = await verified(T0 + 20 * DAY);
    const pages = siteStub({ [`${site}/.well-known/sigil-kept.txt`]: { body: (h.db.prepare("SELECT proof_token FROM kept_claims").get() as { proof_token: string }).proof_token }, [`${site}/`]: { body: A } });
    await setWallets(h.db, { address: A, key, add: [{ wallet: B1, label: "Team" }, { wallet: B2, label: "Team" }] }, pages.fetch);
    const c = chain();
    const rpc = rpcClient("http://chain.test", { fetch: c.fetch, backoffMs: 0 });
    const m = await traceInsiders(h.db, A, { rpc, fetch: dex({ created: launchMs }), blocks, now: T0 + 25 * DAY });
    expect(m.hiddenHoldsShare).toBeCloseTo(0.015, 6); // only SIDE is undisclosed
    const before = c.ranges.length;
    const r = await refreshInsiderHoldings(h.db, A, { rpc, now: T0 + 26 * DAY });
    expect(c.ranges.length).toBe(before); // no logs read again
    expect(r?.tracedAt).toBe(T0 + 25 * DAY);
  });
});

describe("clean supply", () => {
  const sell = (o: Partial<SellTest>): SellTest => ({ outcome: "sold", venue: null, buyTax: 0, transferTax: 0, sellTax: 0, roundTripLoss: 0.07, reason: null, at: 0, ...o });
  const insiders = (hidden: number): InsiderMap => ({ creator: null, launchBlock: 1, earlyBuyers: 3, clusters: [], hiddenHoldsShare: hidden, sameBlock: [], note: null, at: 0 });
  const x = (o: Partial<{ code: "fixed" | "upgradeable"; live: boolean }>) => ({
    isContract: true,
    code: o.code ?? ("fixed" as const),
    owner: null,
    ownerGone: !o.live,
    powers: o.live ? [{ key: "mint", label: "make new tokens", live: true }] : [],
    sameCode: { count: 0, examples: [] },
    codeHash: "0x",
    at: 0,
  });

  it("is clean only when all three checks pass", () => {
    expect(judge(insiders(0.01), sell({}), x({})).clean).toBe(true);
    expect(judge(insiders(0.2), sell({}), x({})).reasons[0]).toMatch(/Linked wallets the team did not name hold 20.0%/);
    expect(judge(insiders(0), sell({ sellTax: 0.25 }), x({})).checks.sell).toBe(false);
    expect(judge(insiders(0), sell({ outcome: "sell_failed" }), x({})).clean).toBe(false);
    expect(judge(insiders(0), sell({}), x({ live: true })).reasons).toEqual(["The owner can still make new tokens."]);
    expect(judge(insiders(0), sell({}), x({ code: "upgradeable" })).clean).toBe(false);
    expect(judge(null, null, null).reasons).toHaveLength(3);
  });

  it("writes a sealed record each time a token becomes clean or stops being clean, and shows it to apps", async () => {
    await verified();
    const now = Date.now();
    const save = (kind: string, result: object, ok: boolean) => h.db.prepare("INSERT OR REPLACE INTO kept_scans (address, kind, result, ok, at) VALUES (?, ?, ?, ?, ?)").run(A, kind, JSON.stringify(result), ok ? 1 : 0, now);
    save("insiders", insiders(0), true);
    save("sell", sell({}), true);
    save("xray", x({}), true);
    const v = await checkClean(h.db, A, { now });
    expect(v.clean).toBe(true);
    expect(v.since).toBe(new Date(now).toISOString());
    expect(cleanOf(h.db, A)?.recordId).toBeTruthy();
    expect(statusOf(h.db, [A])[0]).toMatchObject({ state: "verified", clean: true, sell: { sold: true, maxTax: 0 } });
    expect(officialList(h.db).tokens[0]).toMatchObject({ clean: true, x: ["alpha_team"] });
    const again = await checkClean(h.db, A, { now: now + 1000 });
    expect(again.recordId).toBe(v.recordId); // unchanged: no new record
    save("xray", x({ live: true }), false);
    const lost = await checkClean(h.db, A, { now: now + 2000 });
    expect(lost.clean).toBe(false);
    expect(lost.recordId).not.toBe(v.recordId);
    const kinds = (h.db.prepare("SELECT kind FROM kept_records WHERE address = ? ORDER BY created_at").all(A) as { kind: string }[]).map((r) => r.kind);
    expect(kinds.filter((k) => k === "clean" || k === "unclean")).toEqual(["clean", "unclean"]);
  });
});

describe("block-by-block alerts", () => {
  it("tells followers the moment a team wallet or a linked insider wallet moves tokens out, once", async () => {
    const { key } = await verified();
    const pages = siteStub({ [`${site}/.well-known/sigil-kept.txt`]: { body: (h.db.prepare("SELECT proof_token FROM kept_claims").get() as { proof_token: string }).proof_token }, [`${site}/`]: { body: A } });
    await setWallets(h.db, { address: A, key, add: [{ wallet: B1, label: "Team" }] }, pages.fetch);
    h.db.prepare("INSERT OR REPLACE INTO kept_scans (address, kind, result, ok, at) VALUES (?, 'insiders', ?, 0, ?)").run(
      A,
      JSON.stringify({ clusters: [{ wallets: [{ address: SIDE, role: "receiver", boughtShare: 0, holdsShare: 0.02, disclosed: false }], links: [], boughtShare: 0, holdsShare: 0.02, disclosed: false }] }),
      Date.now(),
    );
    setMeta(h.db, "live_block", "99");
    const pad = (a: string) => `0x${a.replace(/^0x/, "").padStart(64, "0")}`;
    const log = (from: string, amount: bigint, i: number) => ({ address: A, topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", pad(from), pad(POOL)], data: pad(amount.toString(16)), blockNumber: "0x64", transactionHash: `0x${String(i).repeat(64)}`, logIndex: `0x${i}` });
    const sent: string[] = [];
    const rpc = rpcOf((m, p) => {
      if (m === "eth_blockNumber") return "0x64";
      if (m === "eth_getLogs") {
        expect((p[0] as { address: string[] }).address).toEqual([A]);
        return [log(B1, 1_000n * e18, 1), log(SIDE, 5_000_000n * e18, 2), log(LONE, 9_000_000n * e18, 3)];
      }
      if (m === "eth_call") return (p[0] as { data: string }).data === "0x18160ddd" ? pad((1_000_000_000n * e18).toString(16)) : pad("12");
      if (m === "eth_getCode") return "0x6080";
      if (m === "eth_getTransactionReceipt") return { logs: [{ topics: ["0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f"] }] };
      return new Error(m);
    });
    const send = async (_s: unknown, payload: string) => {
      sent.push(JSON.parse(payload).title);
      return { statusCode: 201 };
    };
    h.db.prepare("INSERT INTO kept_follows (id, address, endpoint, p256dh, auth, created_at) VALUES ('f1', ?, 'https://push.example/1', 'p', 'a', ?)").run(A, new Date().toISOString());
    const r = await liveTick(h.db, { rpc, send });
    expect(r).toMatchObject({ blocks: 1, events: 2 });
    expect(sent.sort()).toEqual(["Alpha, an insider wallet sold ALP", "Alpha, team wallet sold ALP"]);
    expect(getMeta(h.db, "live_block")).toBe("100");
    setMeta(h.db, "live_block", "99");
    expect((await liveTick(h.db, { rpc, send }))?.events).toBe(0); // the same blocks again: told once
  });
});

describe("verified from block one", () => {
  const account = privateKeyToAccount(`0x${"42".repeat(32)}`);
  const wallet = account.address.toLowerCase();
  const T = "0x" + "a1".repeat(20);

  it("seals a pre-claim signed by the launch wallet, then verifies the token that wallet creates", async () => {
    const { preclaim, key } = startPreclaim(h.db, { website: site, x: "@alpha_team", wallet });
    expect(preclaim.state).toBe("proving");
    expect(key.length).toBeGreaterThan(20);
    const pages = siteStub({ [`${site}/.well-known/sigil-kept.txt`]: { body: preclaim.proofToken }, [`${site}/`]: { body: "soon" } });
    let nonce = 3;
    const pad = (v: string) => `0x${v.replace(/^0x/, "").padStart(64, "0")}`;
    const rpc = rpcOf((m, p) => {
      if (m === "eth_getTransactionCount") return `0x${nonce.toString(16)}`;
      if (m === "eth_blockNumber") return "0x3e8";
      if (m === "eth_getTransactionReceipt")
        return { status: "0x1", contractAddress: null, logs: [{ address: T, topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", pad("0"), pad("ab".repeat(20))], data: pad((1000n * e18).toString(16)) }] };
      if (m === "eth_call") {
        const data = (p[0] as { data: string }).data;
        if (data === "0x0dfe1681") return new Error("revert");
        if (data === "0x18160ddd") return pad((1000n * e18).toString(16));
        if (data === "0x95d89b41") return `0x${"20".padStart(64, "0")}${"3".padStart(64, "0")}${Buffer.from("ALP").toString("hex").padEnd(64, "0")}`;
      }
      return new Error(m);
    });
    // A wrong signature is refused.
    const bad = await confirmPreclaim(h.db, preclaim.id, `0x${"11".repeat(65)}`, pages.fetch, rpc);
    expect(bad.state).toBe("proving");
    expect(bad.checks?.signature.ok).toBe(false);
    const signature = await account.signMessage({ message: preclaim.message });
    const ok = await confirmPreclaim(h.db, preclaim.id, signature, pages.fetch, rpc);
    expect(ok.state).toBe("waiting");
    expect(ok.recordId).toBeTruthy();
    // Nothing sent yet: nothing read.
    expect(await prelaunchTick(h.db, { rpc, sentBy: async () => [] })).toMatch(/0 verified/);
    nonce = 4;
    const r = await prelaunchTick(h.db, { rpc, sentBy: async (w) => (w === wallet ? ["0x" + "77".repeat(32)] : []) });
    expect(r).toMatch(/1 verified at launch/);
    expect(getToken(h.db, T)?.verified).toBe(true);
    expect(preclaimOf(h.db, T)?.id).toBe(preclaim.id);
    expect(await tokensCreatedBy(rpc, "0x" + "77".repeat(32))).toEqual([T]);
  });
});

describe("the threat radar", () => {
  it("folds look-alike letters and decorations, and leaves unrelated handles alone", () => {
    expect(handleSkeleton("C0rbe1_Finance")).toBe("corbelflnance");
    for (const fake of ["alpha_teamm", "alpha_tearn", "a1pha_team", "alphateam_official", "realalpha_team"]) expect(looksLikeHandle(fake, "alpha_team"), fake).toBe(true);
    for (const other of ["alpha_team", "beta_team", "sigilvault", "alp"]) expect(looksLikeHandle(other, "alpha_team"), other).toBe(false);
  });

  it("notes a reported fake account once per handle, tells followers, and lists copies the market watch found", async () => {
    await verified();
    expect(reportHandle(h.db, { handle: "@alpha_team", source: "extension" }).threat).toBeNull(); // the real one
    expect(reportHandle(h.db, { handle: "@vitalik", source: "extension" }).threat).toBeNull(); // nothing like it
    const r = reportHandle(h.db, { handle: "alpha_tearn", source: "extension" });
    expect(r.token).toBe(A);
    reportHandle(h.db, { handle: "alpha_tearn", source: "extension" });
    const list = threatsOf(h.db, A);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: "x", value: "alpha_tearn", reports: 2 });
    expect(eventsOf(h.db, A).some((e) => e.title === "Alpha, a lookalike X account appeared")).toBe(true);
    noteThreat(h.db, A, "site", "alpha-example.co", "check");
    expect(threatsOf(h.db, A).map((t) => t.kind).sort()).toEqual(["site", "x"]);
  });
});

describe("Kept Bond", () => {
  const BOND = "0xb0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0";
  it("reads posted bonds into their promises, and the keeper proposes the burn of one whose promise broke", async () => {
    process.env.SIGIL_KEPT_BOND = BOND;
    process.env.SIGIL_KEPT_BOND_FROM = "10";
    await verified();
    const now = Date.now();
    h.db.prepare("INSERT INTO kept_promises (id, address, claim_id, kind, params, state, created_at) SELECT 'p1', ?, id, 'note', '{\"text\":\"We hold\"}', 'approved', ? FROM kept_claims LIMIT 1").run(A, new Date(now).toISOString());
    const rec = addRecord(h.db, A, "period", "p1:0", { promise: "p1", state: "broken" }, now);
    h.db.prepare("INSERT INTO kept_periods (promise_id, idx, starts_at, ends_at, state, record_id) VALUES ('p1', 0, ?, ?, 'broken', ?)").run(now - DAY, now - 1, rec.id);
    const until = BigInt(Math.floor((now + 30 * DAY) / 1000));
    const posted = {
      address: BOND,
      topics: encodeEventTopics({ abi: BOND_ABI, eventName: "Posted", args: { id: 1n, token: A as Hex, team: B1 as Hex } }),
      data: encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }, { type: "uint64" }], [promiseHash("p1"), 2_000_000n * e18, until]),
      blockNumber: "0xc8",
      transactionHash: "0x" + "ab".repeat(32),
      logIndex: "0x0",
    };
    const rpc = rpcOf((m, p) => {
      if (m === "eth_blockNumber") return "0x12c";
      if (m === "eth_getLogs") return (p[0] as { topics: string[] }).topics[0] === posted.topics[0] ? [posted] : [];
      return new Error(m);
    });
    const kept: [string, number, string?][] = [];
    const r = await bondTick(h.db, { rpc, now, keeper: async (fn, id, evidence) => (kept.push([fn, id, evidence]), "0xhash") });
    expect(r).toMatch(/bonds: 1 events, keeper 1/);
    expect(bondsOf(h.db, A)[0]).toMatchObject({ id: 1, promiseId: "p1", state: "active", amountText: "2,000,000" });
    expect(kept).toEqual([["proposeBurn", 1, `0x${rec.leaf.replace(/^0x/, "")}`]]);
    expect((h.db.prepare("SELECT kind FROM kept_records WHERE kind = 'bond'").all() as unknown[]).length).toBe(1);
  });
});

describe("the registry and the queue", () => {
  it("writes only the entries that changed", async () => {
    await verified();
    expect(registryChanges(h.db).map((e) => e.token)).toEqual([A]);
    const sent: number[] = [];
    process.env.SIGIL_KEPT_REGISTRY = "0x" + "ad".repeat(20);
    try {
      expect(await registryTick(h.db, { send: async (es) => (sent.push(es.length), "0xtx") })).toMatch(/1 written/);
      expect(registryChanges(h.db)).toEqual([]);
      expect(await registryTick(h.db, { send: async (es) => (sent.push(es.length), "0xtx") })).toBe("registry: up to date");
      expect(sent).toEqual([1]);
    } finally {
      delete process.env.SIGIL_KEPT_REGISTRY;
    }
  });

  it("queues insider tracing and reports the place", async () => {
    expect(requestTrace(h.db, A)).toBe(1);
    expect(requestTrace(h.db, "0x2222222222222222222222222222222222222222")).toBe(2);
    const c = await checksFor(h.db, A);
    expect(c).toMatchObject({ sell: null, xray: null, insiders: null, tracing: 1 });
    expect(typeof queueTick).toBe("function");
  });

  it("serves the checks over the API to anyone, and refuses a pre-claim with a bad wallet", async () => {
    upsertToken(h.db, { address: A, name: "Alpha", symbol: "ALP", liquidityUsd: 50_000, volumeUsd: 1, pools: 1, links: [] });
    const r = await h.raw("GET", `kept/checks/${A}`);
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    expect(await r.json()).toMatchObject({ address: A, sell: null, bonds: [], threats: [] });
    const bad = await h.raw("POST", "kept/preclaims", { body: { website: site, x: "alpha", wallet: "0x12" }, headers: { origin: ORIGIN, "content-type": "application/json" } });
    expect(bad.status).toBe(400);
    expect((await h.raw("GET", "kept/bond")).status).toBe(200);
    expect((await h.raw("GET", "kept/registry")).status).toBe(200);
    void readMarket;
  });
});
