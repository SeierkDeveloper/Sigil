// /api/stats/detail: the hour and day counts follow what really happened on the
// server, every request is timed into its hour, and nothing in the answer names
// a vault, an app or a memory.

import { beforeEach, describe, expect, it } from "vitest";
import { harness, readerFor, signedUp, type Harness } from "./helpers";
import * as ops from "../src/vault/ops";
import { flushServerHours, hourIndex, p95, recordRequest, resetServerHours, serverHours } from "../src/server/serverhours";
import { resetStatsDetail, type StatsDetail } from "../src/server/statsdetail";

let h: Harness;
beforeEach(() => {
  h = harness();
  resetServerHours();
  resetStatsDetail();
});

const detail = async () => (await (await h.raw("GET", "stats/detail")).json()) as StatsDetail;

describe("stats detail", () => {
  it("counts this hour's vaults, memories and reads, and names nothing", async () => {
    const s = await signedUp(h);
    const folder = s.data.folders[0];
    const m = await ops.createMemory(s.b.api, folder, { title: "Quiet note", body: "Nothing to see", tags: [] });
    await ops.createMemory(s.b.api, folder, { title: "Second", body: "Also nothing", tags: [] });
    const { appKey } = await ops.connectApp(s.b.api, s.vault, { name: "Notes app", kind: "other" }, [folder]);
    await readerFor(h, appKey).read([m.id]);

    resetStatsDetail();
    const d = await detail();
    expect(d.hours).toHaveLength(24);
    expect(d.days).toHaveLength(90);
    const now = d.hours[23];
    expect(now.vaults).toBe(1);
    expect(now.memories).toBe(2);
    expect(now.reads).toBe(1);
    expect(now.requests).toBeGreaterThan(5);
    expect(now.avgMs).not.toBeNull();
    const today = d.days[89];
    expect(today).toMatchObject({ vaults: 1, memories: 2, reads: 1, apps: 1, activeVaults: 1 });
    expect(d.totals).toMatchObject({ vaults: 1, memories: 2, apps: 1, matches: 0 });
    expect(d.server.requests24h).toBe(d.hours.reduce((a, x) => a + x.requests, 0));

    const text = JSON.stringify(d);
    expect(text).not.toContain(m.id);
    expect(text).not.toContain(folder.id);
  });

  it("adds requests up per hour, in memory and after a flush", () => {
    const t = Date.UTC(2026, 11, 6, 15, 30);
    recordRequest(h.db, 4, 200, t);
    recordRequest(h.db, 40, 200, t + 1000);
    recordRequest(h.db, 400, 503, t + 2000);
    let [hour] = serverHours(h.db, hourIndex(t), hourIndex(t));
    expect(hour).toMatchObject({ requests: 3, errors: 1, maxMs: 400 });
    expect(hour.avgMs).toBeCloseTo(148, 0);

    flushServerHours(h.db, t + 3000);
    recordRequest(h.db, 6, 404, t + 4000);
    [hour] = serverHours(h.db, hourIndex(t), hourIndex(t));
    expect(hour).toMatchObject({ requests: 4, errors: 1 });
    flushServerHours(h.db, t + 5000);
    expect(serverHours(h.db, hourIndex(t), hourIndex(t))[0].requests).toBe(4);
    expect(serverHours(h.db, hourIndex(t) + 1, hourIndex(t) + 1)[0]).toMatchObject({ requests: 0, avgMs: null });
  });

  it("reads the 95th percentile from the buckets", () => {
    expect(p95([])).toBeNull();
    // 95 fast answers and 5 slow ones: 95 in 100 within the 5 ms bucket.
    expect(p95([95, 0, 0, 0, 0, 0, 0, 5, 0, 0, 0])).toBe(5);
    expect(p95([90, 0, 0, 0, 0, 0, 0, 10, 0, 0, 0])).toBe(1000);
  });
});
