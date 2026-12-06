// The numbers behind /stats: the public totals, every hour of the last day and
// every day of the last ninety, and how the server answered. Counts and times
// only; nothing here names a person, a vault, an app or a memory.

import type { Db } from "./db";
import { serverConfig } from "./config";
import { READY_SELF_USER } from "./readyself";
import { publicStats } from "./seal";
import { hourIndex, serverHours } from "./serverhours";

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
export const DETAIL_DAYS = 90;

export interface DetailHour {
  /** The hour's start, ISO. */
  at: string;
  vaults: number;
  memories: number;
  reads: number;
  matches: number;
  keptRecords: number;
  sealed: boolean;
  requests: number;
  errors: number;
  avgMs: number | null;
  p95Ms: number | null;
  maxMs: number | null;
}

export interface DetailDay {
  /** The day, YYYY-MM-DD (UTC). */
  day: string;
  vaults: number;
  activeVaults: number;
  apps: number;
  memories: number;
  reads: number;
  matches: number;
  seals: number;
  requests: number;
}

export interface StatsDetail {
  time: string;
  totals: { vaults: number; memories: number; apps: number; reads: number; seals: number; matches: number };
  hours: DetailHour[];
  days: DetailDay[];
  server: {
    upSeconds: number;
    requests24h: number;
    errors24h: number;
    avgMs24h: number | null;
    p95Ms24h: number | null;
    lastSeal: { at: string; leaves: number; sealedAt: string; anchored: boolean } | null;
  };
}

const hourKey = (ms: number) => new Date(ms).toISOString().slice(0, 13);
const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function series(db: Db, len: 13 | 10, since: string) {
  const R = READY_SELF_USER;
  const k = (col: string) => `substr(${col}, 1, ${len})`;
  const q = (sql: string, ...args: string[]) => {
    const rows = db.prepare(sql).all(since, ...args) as { k: string; n: number }[];
    return new Map(rows.map((r) => [r.k, Number(r.n)]));
  };
  return {
    vaults: q(`SELECT ${k("created_at")} AS k, COUNT(*) AS n FROM users WHERE created_at >= ? AND id != ? GROUP BY k`, R),
    memories: q(`SELECT ${k("created_at")} AS k, COUNT(*) AS n FROM memories WHERE created_at >= ? AND user_id != ? GROUP BY k`, R),
    apps: q(`SELECT ${k("created_at")} AS k, COUNT(*) AS n FROM apps WHERE created_at >= ? GROUP BY k`),
    reads: q(`SELECT ${k("at")} AS k, COUNT(*) AS n FROM read_log WHERE at >= ? AND user_id != ? GROUP BY k`, R),
    matches: q(`SELECT ${k("updated_at")} AS k, COUNT(*) AS n FROM matches WHERE updated_at >= ? AND state = 'done' GROUP BY k`),
    kept: hasTable(db, "kept_records") ? q(`SELECT ${k("created_at")} AS k, COUNT(*) AS n FROM kept_records WHERE created_at >= ? GROUP BY k`) : new Map<string, number>(),
    active: q(
      `SELECT k, COUNT(DISTINCT u) AS n FROM (
         SELECT ${k("at")} AS k, user_id AS u FROM read_log WHERE at >= ? AND user_id != ?
         UNION ALL SELECT ${k("created_at")} AS k, user_id AS u FROM memories WHERE created_at >= ? AND user_id != ?
       ) GROUP BY k`,
      R,
      since,
      R,
    ),
  };
}

function hasTable(db: Db, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

let cache: { at: number; data: StatsDetail } | null = null;

export function statsDetail(db: Db, startedAt: number, now = Date.now()): StatsDetail {
  if (cache && now - cache.at < 20_000) return cache.data;
  const thisHour = Math.floor(now / HOUR_MS) * HOUR_MS;
  const firstHour = thisHour - 23 * HOUR_MS;
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  const firstDay = today - (DETAIL_DAYS - 1) * DAY_MS;

  // Seals are kept by seal period; turn each into the hour and day it covers.
  const sealMs = serverConfig.sealSeconds * 1000;
  const sealRows = db.prepare("SELECT hour, leaves, sealed_at, anchor_tx FROM seals WHERE hour >= ? ORDER BY hour").all(Math.floor(firstDay / sealMs)) as {
    hour: number;
    leaves: number;
    sealed_at: string;
    anchor_tx: string | null;
  }[];
  const sealedHours = new Set<string>();
  const sealsPerDay = new Map<string, number>();
  for (const s of sealRows) {
    const ms = Number(s.hour) * sealMs;
    sealedHours.add(hourKey(ms));
    sealsPerDay.set(dayKey(ms), (sealsPerDay.get(dayKey(ms)) ?? 0) + 1);
  }

  const h = series(db, 13, new Date(firstHour).toISOString());
  const srvHours = serverHours(db, hourIndex(firstHour), hourIndex(thisHour));
  const hours: DetailHour[] = srvHours.map((s, i) => {
    const ms = firstHour + i * HOUR_MS;
    const key = hourKey(ms);
    return {
      at: new Date(ms).toISOString(),
      vaults: h.vaults.get(key) ?? 0,
      memories: h.memories.get(key) ?? 0,
      reads: h.reads.get(key) ?? 0,
      matches: h.matches.get(key) ?? 0,
      keptRecords: h.kept.get(key) ?? 0,
      sealed: sealedHours.has(key),
      requests: s.requests,
      errors: s.errors,
      avgMs: s.avgMs,
      p95Ms: s.p95Ms,
      maxMs: s.maxMs,
    };
  });

  const d = series(db, 10, new Date(firstDay).toISOString());
  const reqPerDay = new Map<string, number>();
  for (const s of serverHours(db, hourIndex(firstDay), hourIndex(thisHour))) {
    const key = dayKey(s.hour * HOUR_MS);
    reqPerDay.set(key, (reqPerDay.get(key) ?? 0) + s.requests);
  }
  const days: DetailDay[] = [];
  for (let ms = firstDay; ms <= today; ms += DAY_MS) {
    const key = dayKey(ms);
    days.push({
      day: key,
      vaults: d.vaults.get(key) ?? 0,
      activeVaults: d.active.get(key) ?? 0,
      apps: d.apps.get(key) ?? 0,
      memories: d.memories.get(key) ?? 0,
      reads: d.reads.get(key) ?? 0,
      matches: d.matches.get(key) ?? 0,
      seals: sealsPerDay.get(key) ?? 0,
      requests: reqPerDay.get(key) ?? 0,
    });
  }

  const served = srvHours.filter((s) => s.requests > 0);
  const requests24h = served.reduce((a, s) => a + s.requests, 0);
  const weighted = served.reduce((a, s) => a + (s.avgMs ?? 0) * s.requests, 0);
  const p95s = served.map((s) => s.p95Ms ?? 0).sort((a, b) => a - b);
  const last = db.prepare("SELECT hour, leaves, sealed_at, anchor_tx FROM seals ORDER BY hour DESC LIMIT 1").get() as
    | { hour: number; leaves: number; sealed_at: string; anchor_tx: string | null }
    | undefined;
  const pub = publicStats(db);
  const data: StatsDetail = {
    time: new Date(now).toISOString(),
    totals: { ...pub, matches: Number((db.prepare("SELECT COUNT(*) AS n FROM matches WHERE state = 'done'").get() as { n: number }).n) },
    hours,
    days,
    server: {
      upSeconds: Math.floor((now - startedAt) / 1000),
      requests24h,
      errors24h: served.reduce((a, s) => a + s.errors, 0),
      avgMs24h: requests24h ? Math.round((weighted / requests24h) * 10) / 10 : null,
      p95Ms24h: p95s.length ? p95s[Math.min(p95s.length - 1, Math.floor(p95s.length * 0.95))] : null,
      lastSeal: last ? { at: new Date(Number(last.hour) * sealMs).toISOString(), leaves: Number(last.leaves), sealedAt: last.sealed_at, anchored: !!last.anchor_tx } : null,
    },
  };
  cache = { at: now, data };
  return data;
}

export function resetStatsDetail(): void {
  cache = null;
}

