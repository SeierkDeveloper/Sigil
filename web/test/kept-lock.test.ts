// Sigil Kept: a locked LP promise. The locker names its pool and ticks; the pool id, the position key and
// the liquidity are worked out here and read from the pool manager's storage. The stub answers with the
// numbers Tidewell's real locker and pool gave on 6 Dec 2026, so the slot arithmetic is checked against the chain.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeAbiParameters, encodePacked, keccak256 } from "viem";
import { harness, type Harness } from "./helpers";
import { setDb } from "../src/server/db";
import { trackKept, upsertToken } from "../src/server/kept";
import { addPromises, approveClaim, approvePromise, assertLockers, createClaim } from "../src/server/keptflow";
import { checkPromise, describePromise, getPromise, inspectLock, inspectLocker, promiseView, RpcError, tokenScore, type Rpc } from "../src/server/keptchain";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 6);
const TIDE = "0x5dd89189769deb28e1e24fb8623e28856b6b5300";
const LOCKER = "0x1de0299a1334666fa3bdada3762a390528f658a7";
const PM = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
// What the real locker reports for itself (lpPoolId() and positionKey()), used only to check the arithmetic here.
const REAL_POOL_ID = "0xf90e074c40b4f2460fc13d85fc719dca8d928ec40fc7d556f18433a3c333664b";
const REAL_POSITION_KEY = "0xdd28e9f2b22b452d02104bb0220e849b222782dba5320ef76eac73ff3e2bb077";
const REAL_LIQUIDITY = 259969985465599022130n;
// Tidewell's shared LP Locker and its lock #1 (TIDE/ETH, 1% tier, unlocks 1 Dec 2027), as the chain gave them.
const SHARED = "0xaf3a01274b16523a214adab5eeafbbb06350e4be";
const REAL_LOCK1_POSITION_KEY = "0xd41b22a053c4ec9e140be70ba4d80d00f3fad50459efc8a22f463b0b448e7c6a";
const LOCK1_UNLOCK = 0x6cef974e;
// Uniswap v4's position manager on Robinhood Chain, and a TIDE position in it for the test.
const POSM = "0x58daec3116aae6d93017baaea7749052e8a04fa7";
const POSITION = 777n;
const posKey = keccak256(encodePacked(["address", "int24", "int24", "bytes32"], [POSM, -887200, 887200, `0x${POSITION.toString(16).padStart(64, "0")}`]));

const word = (v: bigint) => `0x${(BigInt.asUintN(256, v)).toString(16).padStart(64, "0")}`;
const slotFor = (key: string, base: bigint) => keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [key as `0x${string}`, base]));
const STATE_SLOT = slotFor(REAL_POOL_ID, 6n);
const POSITION_SLOT = slotFor(REAL_POSITION_KEY, BigInt(STATE_SLOT) + 6n);
const LOCK1_SLOT = slotFor(REAL_LOCK1_POSITION_KEY, BigInt(STATE_SLOT) + 6n);
const POSITION_777_SLOT = slotFor(posKey, BigInt(STATE_SLOT) + 6n);
const sel = (sig: string) => keccak256(new TextEncoder().encode(sig)).slice(0, 10);

/** A chain with one locker and the pool manager's two storage slots that matter. */
function lockChain(opts: { liquidity: () => bigint; token?: string; sqrtPriceX96?: bigint; lock1?: () => bigint; unlock?: () => bigint; position?: () => bigint; holder?: string }) {
  const token = opts.token ?? TIDE;
  const rpc: Rpc = {
    async call<T>(method: string, params: unknown[]): Promise<T> {
      if (method === "eth_blockNumber") return "0x64" as T;
      if (method !== "eth_call") throw new Error(`unexpected ${method}`);
      const { to, data } = params[0] as { to: string; data: string };
      const sel = data.slice(0, 10);
      if (to.toLowerCase() === LOCKER) {
        if (sel === "0x0bfe8fcd") return encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }], ["0x0000000000000000000000000000000000000000", token as `0x${string}`, 10000, 200, "0x0000000000000000000000000000000000000000"]) as T;
        if (sel === "0x59c4f905") return word(-887200n) as T;
        if (sel === "0x55b812a8") return word(887200n) as T;
        return "0x" as T;
      }
      if (to.toLowerCase() === POSM) {
        const id = BigInt(`0x${data.slice(10)}`);
        if (sel === GET_POS) {
          if (id !== POSITION) return encodeAbiParameters([{ type: "tuple", components: [{ type: "address", name: "a" }, { type: "address", name: "b" }, { type: "uint24", name: "c" }, { type: "int24", name: "d" }, { type: "address", name: "e" }] }, { type: "uint256" }], [{ a: "0x0000000000000000000000000000000000000000", b: "0x0000000000000000000000000000000000000000", c: 0, d: 0, e: "0x0000000000000000000000000000000000000000" }, 0n]) as T;
          const info = (BigInt(`0x${REAL_POOL_ID.slice(2, 52)}`) << 56n) | (BigInt.asUintN(24, 887200n) << 32n) | (BigInt.asUintN(24, -887200n) << 8n);
          return encodeAbiParameters([{ type: "tuple", components: [{ type: "address", name: "a" }, { type: "address", name: "b" }, { type: "uint24", name: "c" }, { type: "int24", name: "d" }, { type: "address", name: "e" }] }, { type: "uint256" }], [{ a: "0x0000000000000000000000000000000000000000", b: token as `0x${string}`, c: 10000, d: 200, e: "0x0000000000000000000000000000000000000000" }, info]) as T;
        }
        if (sel === "0x6352211e") return word(BigInt(opts.holder ?? "0x000000000000000000000000000000000000dead")) as T;
        throw new RpcError(3, "execution reverted");
      }
      if (to.toLowerCase() === SHARED) {
        if (sel === LOCK_OF) {
          const id = BigInt(`0x${data.slice(10)}`);
          if (id !== 1n) return `0x${"0".repeat(64 * 8)}` as T;
          const owner = "7b644fe50ae6bdab26cf7fde4395ea8dc5781f4f".padStart(64, "0");
          return `0x${owner}${owner}${token.slice(2).padStart(64, "0")}${"0".repeat(64)}${word(opts.unlock?.() ?? BigInt(LOCK1_UNLOCK)).slice(2)}${word(1n).slice(2)}${"0".repeat(64)}${word(2n).slice(2)}` as T;
        }
        if (sel === POOL_KEY) return encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }], ["0x0000000000000000000000000000000000000000", TIDE, 10000, 200, "0x0000000000000000000000000000000000000000"]) as T;
        if (sel === TICK_RANGE) return `${word(-887200n)}${word(887200n).slice(2)}` as T;
        throw new RpcError(3, "execution reverted");
      }
      if (to.toLowerCase() === PM && sel === "0x1e2eaeaf") {
        const slot = `0x${data.slice(10)}`;
        if (slot === POSITION_SLOT) return word(opts.liquidity()) as T;
        if (slot === LOCK1_SLOT) return word(opts.lock1?.() ?? 0n) as T;
        if (slot === POSITION_777_SLOT) return word(opts.position?.() ?? 0n) as T;
        if (slot === STATE_SLOT) return word(opts.sqrtPriceX96 ?? 2n ** 96n * 1000n) as T;
        return word(0n) as T;
      }
      if (to.toLowerCase() === TIDE && sel === "0x313ce567") return word(18n) as T;
      return "0x" as T;
    },
  };
  return rpc;
}

const LOCK_OF = sel("lockOf(uint256)");
const GET_POS = sel("getPoolAndPositionInfo(uint256)");
const POOL_KEY = sel("poolKey(address,address,uint8)");
const TICK_RANGE = sel("tickRange(uint8)");

let h: Harness;
beforeEach(() => {
  h = harness();
  setDb(h.db);
});
afterEach(() => setDb(null));

async function verifiedLock(approvedAt: number) {
  upsertToken(h.db, { address: TIDE, name: "Tidewell", symbol: "TIDE", liquidityUsd: 50_000, volumeUsd: 1_000, pools: 1, links: [] });
  const { claim } = createClaim(h.db, { address: TIDE, website: "https://tidewellfi.app", x: "tidewellrh", promises: [{ kind: "lock", locker: LOCKER }] }, approvedAt);
  h.db.prepare("UPDATE kept_claims SET state = 'waiting' WHERE id = ?").run(claim.id);
  approveClaim(h.db, claim.id, approvedAt);
  const p = h.db.prepare("SELECT id FROM kept_promises WHERE claim_id = ?").get(claim.id) as { id: string };
  return approvePromise(h.db, p.id, approvedAt);
}

describe("a locked LP promise", () => {
  it("finds the position from the locker's pool key and its own address, as the real pool keeps it", async () => {
    const facts = await inspectLocker(lockChain({ liquidity: () => REAL_LIQUIDITY }), LOCKER, TIDE);
    expect(facts.poolId).toBe(REAL_POOL_ID);
    expect(facts.positionSlot).toBe(POSITION_SLOT);
    expect(facts.liquidity).toBe(REAL_LIQUIDITY);
    expect(facts).toMatchObject({ pair: "0x0000000000000000000000000000000000000000", pairSymbol: "ETH", pairDecimals: 18, tokenIs0: false, tickLower: -887200, tickUpper: 887200 });
  });

  it("refuses a locker of another token, an empty position, and an address that is no locker", async () => {
    await expect(inspectLocker(lockChain({ liquidity: () => 1n, token: "0x1111111111111111111111111111111111111111" }), LOCKER, TIDE)).rejects.toThrow(/another token/);
    await expect(inspectLocker(lockChain({ liquidity: () => 0n }), LOCKER, TIDE)).rejects.toThrow(/no liquidity/);
    await expect(inspectLocker(lockChain({ liquidity: () => 1n }), "0x2222222222222222222222222222222222222222", TIDE)).rejects.toThrow(/not a locker/);
    await expect(assertLockers([{ kind: "lock", locker: "0x2222222222222222222222222222222222222222" }], TIDE, lockChain({ liquidity: () => 1n }))).rejects.toThrow(/Promise 1: .*not a locker/);
    await expect(assertLockers([{ kind: "note", text: "hello there" }], TIDE, lockChain({ liquidity: () => 1n }))).resolves.toBeUndefined();
  });

  it("keeps a day while the liquidity stays at its highest, and breaks it once the liquidity drops", async () => {
    const p = await verifiedLock(T0 + 3_600_000);
    expect(p.startsAt).toBe(T0);
    expect(describePromise(p, "TIDE")).toBe("The TIDE liquidity locked in 0x1de0...58a7 never goes down.");
    let liquidity = REAL_LIQUIDITY;
    const rpc = lockChain({ liquidity: () => liquidity });

    await checkPromise(h.db, getPromise(h.db, p.id)!, { rpc, now: T0 + 2 * 3_600_000 });
    let v = promiseView(h.db, getPromise(h.db, p.id)!);
    expect(v.checked).toBe(true);
    expect(v.periods.map((x) => x.state)).toEqual(["pending"]);
    expect(v.promise.status.floor).toBe(REAL_LIQUIDITY.toString());
    expect(Number(v.promise.status.holds!.token)).toBeGreaterThan(0);

    // More is added: the highest rises, day 0 is kept once it is over.
    liquidity = REAL_LIQUIDITY + 1000n;
    await checkPromise(h.db, getPromise(h.db, p.id)!, { rpc, now: T0 + DAY + 3_600_000 });
    v = promiseView(h.db, getPromise(h.db, p.id)!);
    expect(v.periods.map((x) => x.state)).toEqual(["pending", "kept"]);
    expect(v.promise.status.floor).toBe((REAL_LIQUIDITY + 1000n).toString());

    // Some is taken out: the running day breaks, the day already kept stays kept.
    liquidity = REAL_LIQUIDITY;
    await checkPromise(h.db, getPromise(h.db, p.id)!, { rpc, now: T0 + DAY + 5 * 3_600_000 });
    v = promiseView(h.db, getPromise(h.db, p.id)!);
    expect(v.periods.map((x) => x.state)).toEqual(["broken", "kept"]);
    expect(v.promise.status.floor).toBe((REAL_LIQUIDITY + 1000n).toString());
    expect(tokenScore(h.db, TIDE)).toEqual({ kept: 1, decided: 2 });

    // Still lower the next day: that day breaks too.
    await checkPromise(h.db, getPromise(h.db, p.id)!, { rpc, now: T0 + 2 * DAY + 3_600_000 });
    expect(promiseView(h.db, getPromise(h.db, p.id)!).periods.map((x) => x.state)).toEqual(["broken", "broken", "kept"]);
  });

  it("goes live at once for a verified team adding it with its key, once the locker checks out", async () => {
    upsertToken(h.db, { address: TIDE, name: "Tidewell", symbol: "TIDE", liquidityUsd: 50_000, volumeUsd: 1_000, pools: 1, links: [] });
    const { claim, key } = createClaim(h.db, { address: TIDE, website: "https://tidewellfi.app", x: "tidewellrh" }, T0);
    h.db.prepare("UPDATE kept_claims SET state = 'waiting' WHERE id = ?").run(claim.id);
    approveClaim(h.db, claim.id, T0);
    const file = (await import("../src/server/keptproof")).KEPT_FILE;
    const site = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(file)) return new Response(claim.proofToken);
      return new Response(`<html>${TIDE}</html>`, { headers: { "content-type": "text/html" } });
    }) as unknown as Parameters<typeof addPromises>[2];
    const rpc = lockChain({ liquidity: () => REAL_LIQUIDITY });
    await expect(addPromises(h.db, { address: TIDE, key, promises: [{ kind: "lock", locker: "0x2222222222222222222222222222222222222222" }] }, site, T0, rpc)).rejects.toThrow(/not a locker/);
    const added = await addPromises(h.db, { address: TIDE, key, promises: [{ kind: "lock", locker: LOCKER }] }, site, T0, rpc);
    expect(added).toHaveLength(1);
    expect(getPromise(h.db, added[0].id)!.state).toBe("approved");
  });

  it("reads one project's lock in a shared locker by its number, until it unlocks", async () => {
    const facts = await inspectLocker(lockChain({ liquidity: () => 0n, lock1: () => 1000n }), SHARED, TIDE, "1");
    expect(facts.positionSlot).toBe(LOCK1_SLOT); // the real position key of lock #1, worked out here from the locker and the number
    expect(facts).toMatchObject({ liquidity: 1000n, unlocksAt: LOCK1_UNLOCK * 1000, tickLower: -887200, tickUpper: 887200 });
    await expect(inspectLocker(lockChain({ liquidity: () => 0n, lock1: () => 1000n }), SHARED, TIDE, "7")).rejects.toThrow(/no lock #7/);
    await expect(inspectLocker(lockChain({ liquidity: () => 0n, lock1: () => 0n }), SHARED, TIDE, "1")).rejects.toThrow(/Lock #1 .* holds no liquidity/);
    await expect(inspectLocker(lockChain({ liquidity: () => 0n, lock1: () => 5n, token: "0x1111111111111111111111111111111111111111" }), SHARED, TIDE, "1")).rejects.toThrow(/another token/);
    // A shared locker without a number is refused: it names no single pool.
    await expect(inspectLocker(lockChain({ liquidity: () => 0n, lock1: () => 5n }), SHARED, TIDE)).rejects.toThrow(/not a locker/);

    upsertToken(h.db, { address: TIDE, name: "Tidewell", symbol: "TIDE", liquidityUsd: 50_000, volumeUsd: 1_000, pools: 1, links: [] });
    const { claim } = createClaim(h.db, { address: TIDE, website: "https://tidewellfi.app", x: "tidewellrh", promises: [{ kind: "lock", locker: SHARED, lockId: "01" }] }, T0);
    h.db.prepare("UPDATE kept_claims SET state = 'waiting' WHERE id = ?").run(claim.id);
    approveClaim(h.db, claim.id, T0);
    const id = (h.db.prepare("SELECT id FROM kept_promises WHERE claim_id = ?").get(claim.id) as { id: string }).id;
    const p = approvePromise(h.db, id, T0 + 3_600_000);
    expect(p.params).toMatchObject({ kind: "lock", lockId: "1" });
    let unlock = BigInt(Math.floor((T0 + 2 * DAY + 12 * 3_600_000) / 1000)); // unlocks at noon on day 2
    let liquidity = 1000n;
    const rpc = lockChain({ liquidity: () => 0n, lock1: () => liquidity, unlock: () => unlock });
    await checkPromise(h.db, getPromise(h.db, p.id)!, { rpc, now: T0 + 2 * 3_600_000 });
    expect(describePromise(getPromise(h.db, p.id)!, "TIDE")).toBe("The TIDE liquidity locked in lock #1 of 0xaf3a...e4be never goes down until it unlocks on 8 Dec 2026.");
    // The team extends the lock: the later unlock is read.
    unlock += 86_400n;
    await checkPromise(h.db, getPromise(h.db, p.id)!, { rpc, now: T0 + DAY + 3_600_000 });
    expect(getPromise(h.db, p.id)!.params).toMatchObject({ unlocksAt: Number(unlock) * 1000 });
    await checkPromise(h.db, getPromise(h.db, p.id)!, { rpc, now: T0 + 3 * DAY + 3 * 3_600_000 });
    // After the unlock the liquidity may go: that breaks nothing, and the days up to the unlock are kept.
    liquidity = 0n;
    await checkPromise(h.db, getPromise(h.db, p.id)!, { rpc, now: T0 + 4 * DAY });
    const v = promiseView(h.db, getPromise(h.db, p.id)!);
    expect(v.periods.map((x) => x.state)).toEqual(["kept", "kept", "kept", "kept"]);
    expect(v.promise.status.unlocked).toBe(true);
  });

  it("reads any Uniswap position by its number, whoever holds it", async () => {
    const facts = await inspectLock(lockChain({ liquidity: () => 0n, position: () => 5000n }), { position: "777" }, TIDE);
    expect(facts).toMatchObject({ poolId: REAL_POOL_ID, positionSlot: POSITION_777_SLOT, liquidity: 5000n, tokenIs0: false, tickLower: -887200, tickUpper: 887200 });
    await expect(inspectLock(lockChain({ liquidity: () => 0n, position: () => 5000n }), { position: "778" }, TIDE)).rejects.toThrow(/no Uniswap position #778/);
    await expect(inspectLock(lockChain({ liquidity: () => 0n, position: () => 0n }), { position: "777" }, TIDE)).rejects.toThrow(/holds no liquidity/);
    await expect(inspectLock(lockChain({ liquidity: () => 0n, position: () => 5n, token: "0x1111111111111111111111111111111111111111" }), { position: "777" }, TIDE)).rejects.toThrow(/another token/);
    // A position number or a locker, never neither or both.
    await expect(assertLockers([{ kind: "lock" }], TIDE, lockChain({ liquidity: () => 1n }))).rejects.toThrow(/position, or a locker/);
    await expect(assertLockers([{ kind: "lock", position: "777", locker: LOCKER }], TIDE, lockChain({ liquidity: () => 1n }))).rejects.toThrow(/not both/);
    await expect(assertLockers([{ kind: "lock", position: "777", lockId: "1" }], TIDE, lockChain({ liquidity: () => 1n }))).rejects.toThrow(/goes with the locker/);

    upsertToken(h.db, { address: TIDE, name: "Tidewell", symbol: "TIDE", liquidityUsd: 50_000, volumeUsd: 1_000, pools: 1, links: [] });
    const { claim } = createClaim(h.db, { address: TIDE, website: "https://tidewellfi.app", x: "tidewellrh", promises: [{ kind: "lock", position: "0777" }] }, T0);
    h.db.prepare("UPDATE kept_claims SET state = 'waiting' WHERE id = ?").run(claim.id);
    approveClaim(h.db, claim.id, T0);
    const id = (h.db.prepare("SELECT id FROM kept_promises WHERE claim_id = ?").get(claim.id) as { id: string }).id;
    const p = approvePromise(h.db, id, T0 + 3_600_000);
    expect(describePromise(p, "TIDE")).toBe("The TIDE liquidity locked in Uniswap position #777 never goes down.");
    let liquidity = 5000n;
    const rpc = lockChain({ liquidity: () => 0n, position: () => liquidity, holder: LOCKER });
    await checkPromise(h.db, getPromise(h.db, p.id)!, { rpc, now: T0 + 2 * 3_600_000 });
    await checkPromise(h.db, getPromise(h.db, p.id)!, { rpc, now: T0 + DAY + 3_600_000 });
    let v = promiseView(h.db, getPromise(h.db, p.id)!);
    expect(v.periods.map((x) => x.state)).toEqual(["pending", "kept"]);
    expect(v.promise.status.holder).toBe(LOCKER);
    liquidity = 4000n;
    await checkPromise(h.db, getPromise(h.db, p.id)!, { rpc, now: T0 + DAY + 4 * 3_600_000 });
    v = promiseView(h.db, getPromise(h.db, p.id)!);
    expect(v.periods.map((x) => x.state)).toEqual(["broken", "kept"]);
  });

  it("rebuilds an older promises table to allow it, keeping every promise", () => {
    h.db.exec("DROP TABLE kept_promises");
    h.db.exec(`CREATE TABLE kept_promises (id TEXT PRIMARY KEY, address TEXT NOT NULL, claim_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('burn', 'send', 'hold', 'release', 'note')), params TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('waiting', 'approved', 'rejected')), reason TEXT, created_at TEXT NOT NULL, decided_at TEXT, starts_at INTEGER, scan_block INTEGER, scan_time INTEGER, status TEXT)`);
    h.db.prepare("INSERT INTO kept_promises (id, address, claim_id, kind, params, state, created_at) VALUES ('old', ?, 'c', 'note', '{}', 'approved', 'x')").run(TIDE);
    trackKept(h.db);
    expect(h.db.prepare("SELECT kind FROM kept_promises WHERE id = 'old'").get()).toEqual({ kind: "note" });
    h.db.prepare("INSERT INTO kept_promises (id, address, claim_id, kind, params, state, created_at) VALUES ('new', ?, 'c', 'lock', '{}', 'waiting', 'x')").run(TIDE);
    trackKept(h.db); // a second start changes nothing
    expect((h.db.prepare("SELECT COUNT(*) AS n FROM kept_promises").get() as { n: number }).n).toBe(2);
  });
});
