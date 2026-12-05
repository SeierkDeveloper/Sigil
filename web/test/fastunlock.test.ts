// A fast unlock: heads first, this device's index for the next time, bodies
// after, the ones the owner opens first, and nothing saved while a memory is
// still opening. Through the real router.

import { beforeEach, describe, expect, it } from "vitest";
import { harness, signedUp, type Harness } from "./helpers";
import * as ops from "../src/vault/ops";
import { FAST_UNLOCK_AT, loadBodies, loadVaultFast, mergeBodies, setIndexStore, stillOpening, wantsFastUnlock } from "../src/vault/fastUnlock";

let h: Harness;
let kept: Map<string, unknown>;
beforeEach(() => {
  h = harness();
  kept = new Map();
  setIndexStore({ get: async <T,>(k: string) => (kept.get(k) as T) ?? null, put: async (k, v) => void kept.set(k, v), del: async (k) => void kept.delete(k) });
});

async function vaultWith(n: number) {
  const who = await signedUp(h);
  const folder = await ops.addFolder(who.b.api, who.vault, "Notes");
  for (let i = 0; i < n; i++) await ops.createMemory(who.b.api, folder, { title: `Note ${i}`, body: `Body number ${i}. ${"long text ".repeat(40)}CANARY-${i}` });
  return { ...who, folder };
}

describe("a fast unlock", () => {
  it("is for large vaults only", () => {
    expect(wantsFastUnlock(FAST_UNLOCK_AT - 1)).toBe(false);
    expect(wantsFastUnlock(FAST_UNLOCK_AT)).toBe(true);
  });

  it("shows every memory from its head, then fills in every body, the asked-for one first", async () => {
    const v = await vaultWith(12);
    const fast = await loadVaultFast(v.b.api, v.vault);
    await fast.indexed;
    expect(fast.data.memories).toHaveLength(12);
    expect(fast.data.memories.every((m) => m.pending && !m.body.includes("CANARY"))).toBe(true);
    expect(fast.data.opening).toEqual({ left: 12, total: 12 });
    expect(fast.stats.decrypted).toBe(12);

    // Nothing may save a memory that is still opening.
    await expect(ops.saveMemory(v.b.api, v.folder, fast.data.memories[0])).rejects.toThrow(/still opening/);

    let data = fast.data;
    const order: string[][] = [];
    const wanted = data.memories[7].id;
    await loadBodies(v.b.api, data.folders, stillOpening(data), fast.updated, (page) => {
      order.push(page.memories.map((m) => m.id));
      data = mergeBodies(data, page.memories);
    }, { pageSize: 5, first: () => [wanted] });
    expect(order[0]).toContain(wanted);
    expect(data.opening).toBeUndefined();
    expect(data.memories.every((m) => !m.pending && /CANARY-\d+$/.test(m.body))).toBe(true);
    const full = await ops.loadVault(v.b.api, v.vault);
    expect(data.memories.map((m) => m.body).sort()).toEqual(full.memories.map((m) => m.body).sort());
  });

  it("opens from this device's index the next time, and only new heads come from the server", async () => {
    const v = await vaultWith(6);
    await (await loadVaultFast(v.b.api, v.vault)).indexed;
    await ops.createMemory(v.b.api, v.folder, { title: "Newer", body: "Written after the index." });
    const next = await loadVaultFast(v.b.api, v.vault);
    expect(next.stats.fromIndex).toBe(6);
    expect(next.stats.decrypted).toBe(1);
    expect(next.data.memories.map((m) => m.title)).toContain("Newer");
    // The server left the six known heads out.
    expect(next.raw.memories.filter((m) => m.head === "")).toHaveLength(6);
  });

  it("asks for every head again when the index is unreadable", async () => {
    const v = await vaultWith(3);
    await (await loadVaultFast(v.b.api, v.vault)).indexed;
    for (const k of kept.keys()) kept.set(k, "not an envelope");
    const next = await loadVaultFast(v.b.api, v.vault);
    expect(next.stats.fromIndex).toBe(0);
    expect(next.data.memories).toHaveLength(3);
  });

  it("never gives one vault the bodies of another", async () => {
    const a = await vaultWith(2);
    const b = await vaultWith(1);
    const ids = (await ops.loadVault(a.b.api, a.vault)).memories.map((m) => m.id);
    const r = await b.b.api.post<{ bodies: unknown[] }>("vault/bodies", { ids });
    expect(r.bodies).toHaveLength(0);
    await expect(a.b.api.post("vault/bodies", { ids: Array.from({ length: 501 }, (_, i) => `x${i}`) })).rejects.toThrow();
  });
});
