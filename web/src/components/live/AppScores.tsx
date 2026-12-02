"use client";

// The public picture of how apps read people's vaults, from the privacy
// scores owners chose to share. Read from /api/scores: for each app, how many
// owners shared, the middle score, how many read lightly, regularly or
// heavily, and how many points each part of the score took away on average.
// Every proof behind it opens on the verify page, so anyone can count again.

import { useEffect } from "react";
import Link from "next/link";
import { formatDate, plural } from "@/lib/format";
import { scoreAnchor } from "@/lib/scores";
import { useLive } from "./useLive";

type Level = "light" | "regular" | "heavy";

interface AppPicture {
  id: string;
  name: string;
  owners: number;
  median: number;
  levels: Record<Level, number>;
  parts: { key: string; label: string; max: number; average: number }[];
  latestAt: string;
  proofs: { id: string; score: number; level: Level; madeAt: string }[];
}

interface Picture {
  windowDays: number;
  countsDays: number;
  owners: number;
  apps: AppPicture[];
}

const LEVEL: Record<Level, string> = { light: "Light reader", regular: "Regular reader", heavy: "Heavy reader" };
const levelOf = (score: number): Level => (score >= 80 ? "light" : score >= 50 ? "regular" : "heavy");

function AppCard({ app }: { app: AppPicture }) {
  const level = levelOf(app.median);
  return (
    <article className="card app-score" id={scoreAnchor(app.id)} data-testid="app-score" data-app={app.id} data-level={level}>
      <header className="app-score-head">
        <h3 className="card-title">{app.name}</h3>
        <p className="small faint mono">{app.id}</p>
      </header>
      <div className="app-score-main" style={{ "--score": app.median } as React.CSSProperties}>
        <p className="app-score-number">
          <span className="app-score-value" data-testid="app-score-median">
            {app.median}
          </span>
          <span className="faint"> of 100</span>
        </p>
        <span className="score-meter" aria-hidden="true" />
        <p className="small">
          {LEVEL[level]}, the middle score of {plural(app.owners, "owner")}
        </p>
      </div>
      <dl className="app-score-levels">
        {(["light", "regular", "heavy"] as Level[]).map((l) => (
          <div key={l} data-count={app.levels[l]}>
            <dt>{LEVEL[l]}</dt>
            <dd className="mono">{app.levels[l]}</dd>
          </div>
        ))}
      </dl>
      <dl className="score-parts app-score-parts">
        {app.parts.map((p) => (
          <div key={p.key} className="score-part" data-points={p.average} style={{ "--share": p.max ? p.average / p.max : 0 } as React.CSSProperties}>
            <dt>
              <span className="score-part-label">{p.label}</span>{" "}
              <span className="score-part-points">
                <span className="mono">-{p.average}</span>
                <span className="faint"> of {p.max}</span>
              </span>
            </dt>
          </div>
        ))}
      </dl>
      <details className="app-score-proofs">
        <summary>
          The {plural(app.owners, "proof")} behind it, latest {formatDate(app.latestAt)}
        </summary>
        <ul>
          {app.proofs.map((p) => (
            <li key={p.id}>
              <Link href={`/verify?proof=${p.id}`} data-testid="app-score-proof">
                {p.score} of 100, {formatDate(p.madeAt)}
              </Link>
            </li>
          ))}
        </ul>
        {app.proofs.length < app.owners ? <p className="small faint">The newest {app.proofs.length} are listed.</p> : null}
      </details>
    </article>
  );
}

export function AppScores() {
  const live = useLive<Picture>("/api/scores", 120_000);
  const ready = live.status === "ready";

  // The sections appear after the page loads, so a link to one app is followed once they are there.
  useEffect(() => {
    if (!ready || !window.location.hash) return;
    document.getElementById(window.location.hash.slice(1))?.scrollIntoView();
  }, [ready]);

  if (live.status === "loading") {
    return (
      <div className="loading" role="status">
        <span className="spinner" aria-hidden="true" /> Reading the shared scores
      </div>
    );
  }
  if (live.status === "error") return <p className="notice notice-error">The shared scores could not be read. Try again in a moment.</p>;
  const d = live.data;
  if (d.apps.length === 0) {
    return (
      <div className="empty-state" data-testid="app-scores-empty">
        <p className="empty-state-title">No owner has shared a score yet</p>
        <p className="empty-state-text">
          Open an app&apos;s privacy score in your <Link href="/vault">vault</Link>, under Apps or Agents, and choose Share this score. It shows here once the hour it
          was shared in is sealed.
        </p>
      </div>
    );
  }
  return (
    <div className="app-scores" data-testid="app-scores">
      <p className="app-scores-summary" aria-live="polite">
        <span>{plural(d.apps.length, "app")}</span>
        <span>{plural(d.owners, "owner")} shared</span>
        <span>Each score covers {d.windowDays} days and counts for {d.countsDays}</span>
      </p>
      <div className="grid grid-2 app-scores-grid">
        {d.apps.map((a) => (
          <AppCard key={a.id} app={a} />
        ))}
      </div>
    </div>
  );
}
