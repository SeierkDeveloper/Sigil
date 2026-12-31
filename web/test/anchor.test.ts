import { describe, expect, it, vi } from "vitest";
import { openDb } from "../src/server/db";
import { settlePublished } from "../src/server/anchor";
import { unanchoredSeals } from "../src/server/seal";

const contract = "0xA482Fcc6b0Febee91dD80E244bB56712688BddCD" as const;
const root = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as const;
const tx = `0x${"ab".repeat(32)}` as const;

/** A chain with four blocks a second. Hour 10 was published in block 4_002, in second 1_000. */
function chain(onChain: Record<number, string>, logAt = 4_002n) {
  return {
    readContract: vi.fn(async ({ args }: { args: [bigint] }) => ({ root: onChain[Number(args[0])] ?? root(0), leaves: 1, sealedAt: 1_000n })),
    getBlockNumber: vi.fn(async () => 9_000n),
    getBlock: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) => ({ timestamp: blockNumber / 4n })),
    getContractEvents: vi.fn(async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      expect(toBlock - fromBlock).toBeLessThan(10n);
      return logAt >= fromBlock && logAt <= toBlock ? [{ transactionHash: tx }] : [];
    }),
  } as never;
}

function node() {
  const db = openDb(":memory:");
  for (const h of [10, 11, 12]) db.prepare("INSERT INTO seals (hour, root, leaves, sealed_at) VALUES (?, ?, 1, ?)").run(h, root(h), new Date(0).toISOString());
  return db;
}

describe("publishing seals after a lost answer", () => {
  it("writes down the hour that is on chain and leaves the later ones to be sent", async () => {
    const db = node();
    const left = await settlePublished(db, chain({ 10: root(10) }), contract, unanchoredSeals(db));
    expect(left.map((s) => s.hour)).toEqual([11, 12]);
    expect(unanchoredSeals(db).map((s) => s.hour)).toEqual([11, 12]);
    expect(db.prepare("SELECT anchor_tx FROM seals WHERE hour = 10").get()).toMatchObject({ anchor_tx: tx });
  });
  it("never calls an hour published when the chain holds another root or its transaction is unknown", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = node();
    expect((await settlePublished(db, chain({ 10: root(99) }), contract, unanchoredSeals(db))).map((s) => s.hour)).toEqual([11, 12]);
    expect((await settlePublished(db, chain({ 10: root(10) }, 1n), contract, unanchoredSeals(db))).map((s) => s.hour)).toEqual([11, 12]);
    expect(unanchoredSeals(db)).toHaveLength(3);
    quiet.mockRestore();
  });
  it("goes on with the later hours when the chain's node will not look up the transaction", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = node();
    const c = chain({ 10: root(10) }) as unknown as { getContractEvents: unknown };
    c.getContractEvents = vi.fn(async () => {
      throw new Error("range too wide");
    });
    expect((await settlePublished(db, c as never, contract, unanchoredSeals(db))).map((s) => s.hour)).toEqual([11, 12]);
    expect(unanchoredSeals(db)).toHaveLength(3);
    quiet.mockRestore();
  });
  it("still finds hours to send behind a full batch that cannot be settled", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = openDb(":memory:");
    for (let h = 1; h <= 60; h++) db.prepare("INSERT INTO seals (hour, root, leaves, sealed_at) VALUES (?, ?, 1, ?)").run(h, root(h), new Date(0).toISOString());
    const stuck = Object.fromEntries(Array.from({ length: 24 }, (_, i) => [i + 1, root(999)]));
    const left = await settlePublished(db, chain(stuck), contract, unanchoredSeals(db, 500));
    expect(left.map((s) => s.hour)).toEqual(Array.from({ length: 24 }, (_, i) => i + 25));
    quiet.mockRestore();
  });
});
