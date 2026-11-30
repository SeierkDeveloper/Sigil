// Sigil Kept and QHooks: a launch is marked only when its transaction holds a
// Launched event from a QHooks factory for that pool and token; the creator comes
// from the event; the rules are read from a reviewed rules contract and checked
// against its hash; each launch becomes a sealed record. Uses the real QHOOKS
// launch on Robinhood Chain (receipt, code and config read from the node).

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { harness, type Harness } from "./helpers";
import { setDb } from "../src/server/db";
import { getToken, listTokens } from "../src/server/kept";
import type { Rpc } from "../src/server/keptchain";
import { cloneTarget, duration, launchesOf, parseCheck, qhooksCheckOf, proveLaunch, qhooksTick, readRules, ruleLines, type RulesConfig } from "../src/server/keptqhooks";
import fixture from "./fixtures/qhooks-launch.json";

const TOKEN = "0x20429af7ca3b0ce4d99edbaa0693f26c5df05195";
const POOL = "0x007d77e43164a5d7d1251457f47f556c2be7f865942c7ec7a91c3cbbf50e53fe";
const CREATOR = "0xaf48a5ab32ef96ee7a72ed6ed4534be1bc928c73";
const HOOK = "0x023623568f41c032ec2f4bba368dbafc123160cc";
const OTHER = "0x1111111111111111111111111111111111111111";

type Receipt = typeof fixture.receipt;

/** A node that answers from the fixture; overrides change one answer. */
function node(over: { receipt?: Receipt | null; code?: string; config?: string; hash?: string } = {}): Rpc & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async call<T>(method: string, params: unknown[]): Promise<T> {
      calls.push(method);
      const p = params as [Record<string, string> | string];
      if (method === "eth_getTransactionReceipt") return (over.receipt === undefined ? fixture.receipt : over.receipt) as T;
      if (method === "eth_blockNumber") return "0x7800000" as T;
      if (method === "eth_getCode") return (over.code ?? fixture.code) as T;
      if (method === "eth_call") {
        const data = (p[0] as Record<string, string>).data;
        if (data === "0x79502c55") return (over.config ?? fixture.config) as T;
        if (data === "0xe1f1176d") return (over.hash ?? fixture.hash) as T;
      }
      throw new Error(`unexpected ${method}`);
    },
  };
}

/** QHooks' feed with the given rows, and DexScreener knowing nothing. */
function feed(rows: Record<string, unknown>[]) {
  const urls: string[] = [];
  const f = (async (input: string | URL) => {
    const url = String(input);
    urls.push(url);
    if (url.includes("/launches?")) return new Response(JSON.stringify({ version: 1, launches: rows, nextCursor: null }), { status: 200 });
    if (url.includes("/api/qproof/latest?")) return new Response(JSON.stringify(qproof), { status: 200 });
    return new Response("[]", { status: 200 });
  }) as typeof fetch;
  return Object.assign(f, { urls });
}

const qproof = {
  version: 2,
  state: "ready",
  verdict: { level: "clear", label: "Clear", reason: "No red flags in the checks that were read <b>7 optional checks</b> were not read." },
  freshness: { stale: true },
  notChecked: [{ id: "holders" }, { id: "source" }],
  links: { report: `https://qhooks.com/proof/robinhood/${TOKEN}`, reportVersion: null },
  checkedAt: "2026-11-30T03:12:55.535Z",
  stale: true,
  cachedOnly: true,
};

const row = (over: Record<string, unknown> = {}) => ({
  kind: "qhooks-simple-launch",
  chainId: "4663",
  poolId: POOL,
  token: TOKEN,
  creator: OTHER, // the feed's word is never used for the creator
  factory: HOOK,
  name: "QHOOKS",
  symbol: "QHOOKS",
  tx: fixture.tx,
  launchedAt: 1794103407,
  ...over,
});

let h: Harness;
beforeEach(() => {
  h = harness();
  setDb(h.db);
});
afterEach(() => {
  setDb(null);
  delete process.env.SIGIL_KEPT_QHOOKS;
});

describe("the proof of a launch", () => {
  it("finds the Launched event for this pool and token, and takes the creator and rules contract from it", async () => {
    const p = await proveLaunch(node(), { tx: fixture.tx, poolId: POOL, token: TOKEN });
    expect(p).toMatchObject({ creator: CREATOR, factory: HOOK, rules: fixture.rules, name: "QHOOKS", symbol: "QHOOKS" });
  });

  it("refuses another token, another pool, a failed transaction and an event from any other contract", async () => {
    expect(await proveLaunch(node(), { tx: fixture.tx, poolId: POOL, token: OTHER })).toBeNull();
    expect(await proveLaunch(node(), { tx: fixture.tx, poolId: `0x${"ab".repeat(32)}`, token: TOKEN })).toBeNull();
    expect(await proveLaunch(node({ receipt: { ...fixture.receipt, status: "0x0" } }), { tx: fixture.tx, poolId: POOL, token: TOKEN })).toBeNull();
    const copied = { ...fixture.receipt, logs: fixture.receipt.logs.map((l) => ({ ...l, address: OTHER })) };
    expect(await proveLaunch(node({ receipt: copied }), { tx: fixture.tx, poolId: POOL, token: TOKEN })).toBeNull();
    expect(await proveLaunch(node({ receipt: null }), { tx: fixture.tx, poolId: POOL, token: TOKEN })).toBeNull();
  });
});

describe("the rules", () => {
  it("reads a copy of the reviewed code, checks the config against its hash, and says each rule plainly", async () => {
    expect(cloneTarget(fixture.code)).toBe("0x0fe8d8fb871f6d949ffe4c3f13d351e1b1ab2e94");
    const r = await readRules(node(), fixture.rules);
    expect(r.state).toBe("read");
    expect(r.hash).toBe(fixture.hash);
    const c = r.config as RulesConfig;
    expect(c.mask).toBe(460950);
    expect(c.payees).toEqual([
      { wallet: CREATOR, bps: 7500 },
      { wallet: "0x6248098bfa019b9035a21722a86bdee3f6e9b934", bps: 2500 },
    ]);
    const lines = ruleLines(c, "QHOOKS");
    expect(lines.map((l) => l.id)).toEqual(["antiSnipe", "walletCap", "cooldown", "sandwich", "tax", "buyback", "referrals", "points"]);
    expect(lines.find((l) => l.id === "tax")!.text).toBe("Buys pay 2% and sells pay 2% to the pool hook. Plain transfers pay nothing.");
    expect(lines.find((l) => l.id === "buyback")!.text).toContain("37.5% of the charges fund buying QHOOKS back and burning it");
    expect(lines.find((l) => l.id === "antiSnipe")!.text).toContain("cap of 0.0167 ETH");
    for (const l of lines) expect(l.text).not.toMatch(/—|safe|guarantee/i);
    expect([duration(30), duration(600), duration(7200), duration(172800)]).toEqual(["30 seconds", "10 minutes", "2 hours", "2 days"]);
  });

  it("shows nothing from other code or from a config that does not match its hash", async () => {
    const other = fixture.code.replace("0fe8d8fb871f6d949ffe4c3f13d351e1b1ab2e94", OTHER.slice(2));
    expect((await readRules(node({ code: other }), fixture.rules)).state).toBe("unknown_code");
    expect((await readRules(node({ code: "0x6080" }), fixture.rules)).state).toBe("unknown_code");
    expect((await readRules(node({ hash: `0x${"00".repeat(32)}` }), fixture.rules)).state).toBe("hash_mismatch");
  });
});

describe("the QHooks check", () => {
  it("keeps unknown as unknown, and links only to a QHooks report page", () => {
    expect(parseCheck({ state: "not_checked", verdict: { label: "Partly checked" }, links: { report: null } }, 0)).toMatchObject({ state: "not_checked", label: null, report: null, checkedAt: null });
    expect(parseCheck({ ...qproof, links: { report: "https://evil.example/proof" } }, 0)!.report).toBeNull();
    expect(parseCheck({ state: "queued" }, 0)).toBeNull();
  });
});

describe("the round", () => {
  it("gives a proved launch a token page, its rules and a sealed record, and finds it in search", async () => {
    const rpc = node();
    const f = feed([row()]);
    const summary = await qhooksTick(h.db, { rpc, fetch: f, force: true });
    expect(summary).toContain("1 launches proved");
    const [l] = launchesOf(h.db, TOKEN);
    expect(l).toMatchObject({ creator: CREATOR, rules: fixture.rules, rulesState: "read", rulesHash: fixture.hash });
    expect(l.recordId).toBeTruthy();
    const rec = h.db.prepare("SELECT kind, ref, record FROM kept_records WHERE id = ?").get(l.recordId) as { kind: string; ref: string; record: string };
    expect(rec.kind).toBe("launch");
    expect(JSON.parse(rec.record)).toMatchObject({ type: "qhooks-launch", token: TOKEN, creator: CREATOR, configHash: fixture.hash, mask: 460950 });
    // Not in any market listing: a page all the same, found by search, never counted as listed.
    expect(getToken(h.db, TOKEN)).toMatchObject({ name: "QHOOKS", pools: 0, listed: false });
    expect(listTokens(h.db, { q: "qhooks" }).tokens.map((t) => t.address)).toEqual([TOKEN]);
    expect(f.urls[0]).toContain("chain=4663");
    // QHooks' own check, read with cached_only=1 (never starts a scan), kept as they publish it.
    expect(f.urls.some((u) => u.includes(`/api/qproof/latest?chain=robinhood&address=${TOKEN}&cached_only=1`))).toBe(true);
    expect(qhooksCheckOf(h.db, TOKEN)).toMatchObject({ state: "ready", label: "Clear", stale: true, notRead: 2, report: `https://qhooks.com/proof/robinhood/${TOKEN}` });

    // The next round within five minutes does nothing; a forced one reads nothing new and records nothing twice.
    expect(await qhooksTick(h.db, { rpc, fetch: f })).toBeNull();
    await qhooksTick(h.db, { rpc: node(), fetch: f, force: true });
    expect((h.db.prepare("SELECT COUNT(*) AS n FROM kept_records WHERE kind = 'launch'").get() as { n: number }).n).toBe(1);
  });

  it("marks nothing the transaction does not prove, and stays off when switched off", async () => {
    await qhooksTick(h.db, { rpc: node(), fetch: feed([row({ token: OTHER, poolId: `0x${"ef".repeat(32)}` })]), force: true });
    expect(launchesOf(h.db, OTHER)).toEqual([]);
    expect(getToken(h.db, OTHER)).toBeNull();
    // A row from a contract that is not a QHooks factory is not even looked up.
    const rpc = node();
    await qhooksTick(h.db, { rpc, fetch: feed([row({ factory: OTHER, poolId: `0x${"cd".repeat(32)}` })]), force: true });
    expect(rpc.calls).not.toContain("eth_getTransactionReceipt");

    process.env.SIGIL_KEPT_QHOOKS = "off";
    expect(await qhooksTick(h.db, { rpc: node(), fetch: feed([row()]), force: true })).toBeNull();
    expect(launchesOf(h.db, TOKEN)).toEqual([]);
  });

  it("flags rules whose hash moved after the first read", async () => {
    await qhooksTick(h.db, { rpc: node(), fetch: feed([row()]), force: true, nowMs: Date.now() });
    const later = Date.now() + 2 * 3_600_000;
    // A config that hashes to its own new hash, but not to the one first read.
    const moved = fixture.config.slice(0, -1) + (fixture.config.endsWith("0") ? "1" : "0");
    const { keccak256 } = await import("viem");
    await qhooksTick(h.db, { rpc: node({ config: moved, hash: keccak256(moved as `0x${string}`) }), fetch: feed([row()]), force: true, nowMs: later });
    expect(launchesOf(h.db, TOKEN)[0].rulesState).toBe("changed");
  });
});
