// How the API answers, hour by hour: how many requests, how many failed, and how
// long they took. Kept as running totals in memory and written to the database
// once a minute, so a request never waits on it. Nothing here records a path, an
// address, a vault or a person: only counts and times.

import type { Db } from "./db";

/** Upper edges of the time buckets, in milliseconds. The last bucket holds everything slower. */
export const BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000];
const HOUR_MS = 3600_000;
const FLUSH_MS = 60_000;

interface HourTotals {
  requests: number;
  errors: number;
  totalMs: number;
  maxMs: number;
  buckets: number[];
}

const empty = (): HourTotals => ({ requests: 0, errors: 0, totalMs: 0, maxMs: 0, buckets: new Array(BUCKETS_MS.length + 1).fill(0) });

let pending = new Map<number, HourTotals>();
let lastFlush = 0;

export const hourIndex = (ms: number) => Math.floor(ms / HOUR_MS);

/** One answered request. A status of 500 or more counts as a failure; a refusal (4xx) is a correct answer. */
export function recordRequest(db: Db, ms: number, status: number, now = Date.now()): void {
  const h = hourIndex(now);
  let t = pending.get(h);
  if (!t) pending.set(h, (t = empty()));
  t.requests += 1;
  if (status >= 500) t.errors += 1;
  t.totalMs += ms;
  if (ms > t.maxMs) t.maxMs = ms;
  let i = BUCKETS_MS.findIndex((edge) => ms <= edge);
  if (i < 0) i = BUCKETS_MS.length;
  t.buckets[i] += 1;
  if (now - lastFlush >= FLUSH_MS) flushServerHours(db, now);
}

/** Writes what is held in memory into the hour rows, adding to what is there. */
export function flushServerHours(db: Db, now = Date.now()): void {
  lastFlush = now;
  if (pending.size === 0) return;
  const out = pending;
  pending = new Map();
  try {
    const get = db.prepare("SELECT requests, errors, total_ms, max_ms, buckets FROM server_hours WHERE hour = ?");
    const put = db.prepare("INSERT OR REPLACE INTO server_hours (hour, requests, errors, total_ms, max_ms, buckets) VALUES (?, ?, ?, ?, ?, ?)");
    for (const [hour, t] of out) {
      const row = get.get(hour) as { requests: number; errors: number; total_ms: number; max_ms: number; buckets: string } | undefined;
      const had = row ? (JSON.parse(row.buckets) as number[]) : [];
      const buckets = t.buckets.map((n, i) => n + (Number(had[i]) || 0));
      put.run(hour, t.requests + Number(row?.requests ?? 0), t.errors + Number(row?.errors ?? 0), t.totalMs + Number(row?.total_ms ?? 0), Math.max(t.maxMs, Number(row?.max_ms ?? 0)), JSON.stringify(buckets));
    }
    // Ninety days is plenty for the stats page.
    db.prepare("DELETE FROM server_hours WHERE hour < ?").run(hourIndex(now) - 24 * 90);
  } catch {
    // The database being busy must never fail a request: keep the totals for the next flush.
    for (const [hour, t] of out) {
      const cur = pending.get(hour);
      if (!cur) pending.set(hour, t);
      else {
        cur.requests += t.requests;
        cur.errors += t.errors;
        cur.totalMs += t.totalMs;
        cur.maxMs = Math.max(cur.maxMs, t.maxMs);
        cur.buckets = cur.buckets.map((n, i) => n + t.buckets[i]);
      }
    }
  }
}

export interface ServerHour {
  hour: number;
  requests: number;
  errors: number;
  avgMs: number | null;
  p95Ms: number | null;
  maxMs: number | null;
}

/** The time under which 95 in 100 requests were answered, read from the buckets (the bucket's upper edge). */
export function p95(buckets: number[]): number | null {
  const total = buckets.reduce((a, b) => a + b, 0);
  if (!total) return null;
  const want = Math.ceil(total * 0.95);
  let seen = 0;
  for (let i = 0; i < buckets.length; i++) {
    seen += buckets[i];
    if (seen >= want) return i < BUCKETS_MS.length ? BUCKETS_MS[i] : BUCKETS_MS[BUCKETS_MS.length - 1] * 2;
  }
  return null;
}

/** The hours from `from` to `to` (hour indexes, both included), with what is still in memory added in. */
export function serverHours(db: Db, from: number, to: number): ServerHour[] {
  const rows = db.prepare("SELECT hour, requests, errors, total_ms, max_ms, buckets FROM server_hours WHERE hour BETWEEN ? AND ?").all(from, to) as {
    hour: number;
    requests: number;
    errors: number;
    total_ms: number;
    max_ms: number;
    buckets: string;
  }[];
  const by = new Map<number, HourTotals>();
  for (const r of rows) by.set(Number(r.hour), { requests: Number(r.requests), errors: Number(r.errors), totalMs: Number(r.total_ms), maxMs: Number(r.max_ms), buckets: JSON.parse(r.buckets) });
  for (const [h, t] of pending) {
    if (h < from || h > to) continue;
    const cur = by.get(h) ?? empty();
    by.set(h, {
      requests: cur.requests + t.requests,
      errors: cur.errors + t.errors,
      totalMs: cur.totalMs + t.totalMs,
      maxMs: Math.max(cur.maxMs, t.maxMs),
      buckets: t.buckets.map((n, i) => n + (Number(cur.buckets[i]) || 0)),
    });
  }
  const out: ServerHour[] = [];
  for (let h = from; h <= to; h++) {
    const t = by.get(h);
    out.push(
      t && t.requests
        ? { hour: h, requests: t.requests, errors: t.errors, avgMs: Math.round((t.totalMs / t.requests) * 10) / 10, p95Ms: p95(t.buckets), maxMs: Math.round(t.maxMs) }
        : { hour: h, requests: 0, errors: 0, avgMs: null, p95Ms: null, maxMs: null },
    );
  }
  return out;
}

/** Tests start from nothing. */
export function resetServerHours(): void {
  pending = new Map();
  lastFlush = 0;
}
