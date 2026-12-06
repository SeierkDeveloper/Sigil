"use client";

import { useMemo, useState } from "react";
import { formatDateTime } from "@/lib/format";
import { useLive } from "./useLive";

interface DetailHour {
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

interface DetailDay {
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

interface StatsDetail {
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

const n = (v: number) => v.toLocaleString("en-US");
const ms = (v: number | null) => (v == null ? "None" : `${v.toLocaleString("en-US", { maximumFractionDigits: 1 })} ms`);
const hourLabel = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
const dayLabel = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

function upFor(seconds: number): string {
  if (seconds < 5400) return `${Math.max(1, Math.round(seconds / 60))} min`;
  if (seconds < 129_600) return `${Math.round(seconds / 3600)} h`;
  return `${Math.round(seconds / 86_400)} days`;
}

type HourKey = "reads" | "memories" | "vaults" | "requests" | "avgMs";
const HOUR_SERIES: { key: HourKey; label: string; unit: string }[] = [
  { key: "reads", label: "Reads", unit: "reads" },
  { key: "memories", label: "Memories", unit: "memories" },
  { key: "vaults", label: "New vaults", unit: "vaults" },
  { key: "requests", label: "API requests", unit: "requests" },
  { key: "avgMs", label: "Response time", unit: "ms on average" },
];

type DayKey = "reads" | "memories" | "vaults" | "activeVaults" | "matches" | "seals" | "requests";
const DAY_SERIES: { key: DayKey; label: string; unit: string }[] = [
  { key: "reads", label: "Reads", unit: "reads" },
  { key: "memories", label: "Memories", unit: "memories" },
  { key: "vaults", label: "New vaults", unit: "new vaults" },
  { key: "activeVaults", label: "Active vaults", unit: "active vaults" },
  { key: "matches", label: "Matches", unit: "matches" },
  { key: "seals", label: "Seals", unit: "hours sealed" },
  { key: "requests", label: "API requests", unit: "requests" },
];

type Range = "all" | "30" | "7";
const RANGES: { key: Range; label: string }[] = [
  { key: "all", label: "All time" },
  { key: "30", label: "30 days" },
  { key: "7", label: "7 days" },
];

/** One series as thin bars on a single axis, with the value of the bar under the pointer. */
function Bars({ values, labels, unit, ticks }: { values: (number | null)[]; labels: string[]; unit: string; ticks: number[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 960;
  const H = 220;
  const top = 14;
  const bottom = 26;
  const max = Math.max(1, ...values.map((v) => v ?? 0));
  const step = W / values.length;
  const bw = Math.max(2, Math.min(28, step - 4));
  const y = (v: number) => top + (H - top - bottom) * (1 - v / max);
  const shown = hover ?? null;
  return (
    <div className="statsx-chart">
      <p className="statsx-readout" aria-live="polite">
        {shown == null ? (
          <span>Highest {n(Math.round(max))} {unit}. Point at a bar for its value.</span>
        ) : (
          <span>
            <b>{values[shown] == null ? "None" : n(Math.round((values[shown] as number) * 10) / 10)}</b> {unit}, {labels[shown]}
          </span>
        )}
      </p>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${unit}, ${labels[0]} to ${labels[labels.length - 1]}`} onMouseLeave={() => setHover(null)}>
        {[0, 0.5, 1].map((f) => (
          <line key={f} x1={0} x2={W} y1={y(max * f)} y2={y(max * f)} className="statsx-grid" />
        ))}
        {values.map((v, i) => {
          const x = i * step + (step - bw) / 2;
          const h = v ? Math.max(2, H - bottom - y(v)) : 0;
          return (
            <g key={i} onMouseEnter={() => setHover(i)} onFocus={() => setHover(i)} tabIndex={-1}>
              <rect x={i * step} y={top} width={step} height={H - top - bottom} className="statsx-hit" />
              {h > 0 && <rect x={x} y={H - bottom - h} width={bw} height={h} rx={Math.min(3, bw / 2)} className={hover === i ? "statsx-bar statsx-bar-on" : "statsx-bar"} />}
            </g>
          );
        })}
        {ticks.map((i) => (
          <text key={i} x={i === 0 ? 0 : i === values.length - 1 ? W : i * step + step / 2} y={H - 8} textAnchor={i === 0 ? "start" : i === values.length - 1 ? "end" : "middle"} className="statsx-tick">
            {labels[i]}
          </text>
        ))}
      </svg>
    </div>
  );
}

function Pick<K extends string>({ items, value, onChange, label }: { items: { key: K; label: string }[]; value: K; onChange(k: K): void; label: string }) {
  return (
    <div className="statsx-pick" role="group" aria-label={label}>
      {items.map((it) => (
        <button key={it.key} type="button" aria-pressed={value === it.key} onClick={() => onChange(it.key)}>
          {it.label}
        </button>
      ))}
    </div>
  );
}

/** Everything behind the homepage numbers, read from this server every minute. */
export function StatsBoard() {
  const live = useLive<StatsDetail>("/api/stats/detail", 60_000);
  const [hourKey, setHourKey] = useState<HourKey>("reads");
  const [dayKey, setDayKey] = useState<DayKey>("reads");
  const [range, setRange] = useState<Range>("30");

  const days = useMemo(() => {
    if (live.status !== "ready") return [];
    const all = live.data.days;
    if (range === "7") return all.slice(-7);
    if (range === "30") return all.slice(-30);
    const first = all.findIndex((d) => d.vaults || d.memories || d.reads || d.requests || d.seals);
    return all.slice(first < 0 ? -30 : Math.min(first, all.length - 7));
  }, [live, range]);

  if (live.status === "loading") {
    return (
      <div className="loading" role="status">
        <span className="spinner" aria-hidden="true" /> Asking the server
      </div>
    );
  }
  if (live.status === "error") {
    return (
      <div className="status-banner" data-level="fault" role="alert">
        <p className="status-banner-title">The numbers could not be loaded</p>
        <p className="status-banner-text">This page could not reach the Sigil server from your browser. Try again in a moment.</p>
      </div>
    );
  }

  const d = live.data;
  const t = d.totals;
  const hours = d.hours;
  const hs = HOUR_SERIES.find((s) => s.key === hourKey)!;
  const ds = DAY_SERIES.find((s) => s.key === dayKey)!;
  // Ticks at an even step, always the last one, and none crowding it.
  const ticksFor = (len: number, every: number) => [...Array.from({ length: len }, (_, i) => i).filter((i) => i % every === 0 && len - 1 - i >= every * 0.7), len - 1];
  const hourTicks = ticksFor(hours.length, 4);
  const dayTicks = ticksFor(days.length, Math.max(1, Math.ceil(days.length / 7)));
  const sum = (k: DayKey) => days.reduce((a, x) => a + x[k], 0);
  const errorRate = d.server.requests24h ? (d.server.errors24h / d.server.requests24h) * 100 : 0;

  return (
    <div className="statsx">
      <dl className="statsx-totals">
        {[
          ["Vaults", t.vaults],
          ["Memories stored encrypted", t.memories],
          ["Connected apps", t.apps],
          ["Reads logged", t.reads],
          ["Hours sealed", t.seals],
          ["Private matches", t.matches],
        ].map(([label, value]) => (
          <div key={label as string}>
            <dt>{label}</dt>
            <dd>{n(value as number)}</dd>
          </div>
        ))}
      </dl>

      <section className="statsx-panel" aria-labelledby="statsx-hours">
        <div className="statsx-head">
          <h2 id="statsx-hours" className="statsx-title">
            The last 24 hours
          </h2>
          <Pick items={HOUR_SERIES} value={hourKey} onChange={(k) => setHourKey(k as HourKey)} label="What to show per hour" />
        </div>
        <Bars values={hours.map((h) => h[hourKey])} labels={hours.map((h) => hourLabel(h.at))} unit={hs.unit} ticks={hourTicks} />
      </section>

      <section className="statsx-panel" aria-labelledby="statsx-days">
        <div className="statsx-head">
          <h2 id="statsx-days" className="statsx-title">
            Per day
          </h2>
          <Pick items={RANGES} value={range} onChange={(k) => setRange(k as Range)} label="Time range" />
        </div>
        <Pick items={DAY_SERIES} value={dayKey} onChange={(k) => setDayKey(k as DayKey)} label="What to show per day" />
        <Bars values={days.map((x) => x[dayKey])} labels={days.map((x) => dayLabel(x.day))} unit={ds.unit} ticks={dayTicks} />
        <dl className="statsx-sums">
          {(
            [
              ["New vaults", "vaults"],
              ["Active vaults, most in a day", null],
              ["Memories", "memories"],
              ["Reads", "reads"],
              ["Matches", "matches"],
              ["Hours sealed", "seals"],
            ] as [string, DayKey | null][]
          ).map(([label, k]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{k ? n(sum(k)) : n(Math.max(0, ...days.map((x) => x.activeVaults)))}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section className="statsx-panel" aria-labelledby="statsx-server">
        <div className="statsx-head">
          <h2 id="statsx-server" className="statsx-title">
            The server
          </h2>
          <p className="statsx-note">Updated {formatDateTime(d.time)}</p>
        </div>
        <dl className="statsx-server">
          <div>
            <dt>Running since last start</dt>
            <dd>{upFor(d.server.upSeconds)}</dd>
          </div>
          <div>
            <dt>API requests, 24 h</dt>
            <dd>{n(d.server.requests24h)}</dd>
          </div>
          <div>
            <dt>Average response</dt>
            <dd>{ms(d.server.avgMs24h)}</dd>
          </div>
          <div>
            <dt>95 in 100 answered within</dt>
            <dd>{ms(d.server.p95Ms24h)}</dd>
          </div>
          <div>
            <dt>Server errors, 24 h</dt>
            <dd>{errorRate ? `${errorRate.toFixed(2)}%` : "0%"}</dd>
          </div>
          <div>
            <dt>Last seal</dt>
            <dd>{d.server.lastSeal ? `${hourLabel(d.server.lastSeal.at)}, ${n(d.server.lastSeal.leaves)} records` : "None yet"}</dd>
          </div>
        </dl>

        <div className="table-wrap statsx-table">
          <table className="table" aria-label="Every hour of the last day, newest first">
            <thead>
              <tr>
                <th scope="col">Hour</th>
                <th scope="col">Reads</th>
                <th scope="col">Memories</th>
                <th scope="col">New vaults</th>
                <th scope="col">Matches</th>
                <th scope="col">Kept records</th>
                <th scope="col">Sealed</th>
                <th scope="col">Requests</th>
                <th scope="col">Average</th>
                <th scope="col">95%</th>
                <th scope="col">Slowest</th>
                <th scope="col">Errors</th>
              </tr>
            </thead>
            <tbody>
              {[...hours].reverse().map((h, i) => (
                <tr key={h.at}>
                  <td>
                    {hourLabel(h.at)}
                    {i === 0 ? " (now)" : ""}
                  </td>
                  <td>{n(h.reads)}</td>
                  <td>{n(h.memories)}</td>
                  <td>{n(h.vaults)}</td>
                  <td>{n(h.matches)}</td>
                  <td>{n(h.keptRecords)}</td>
                  <td>{h.sealed ? "Yes" : i === 0 ? "Open" : "None"}</td>
                  <td>{n(h.requests)}</td>
                  <td>{ms(h.avgMs)}</td>
                  <td>{ms(h.p95Ms)}</td>
                  <td>{ms(h.maxMs)}</td>
                  <td>{n(h.errors)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
