"use client";

// The privacy score of one app or agent, computed in this browser from the
// owner's own read log: what it read, which folders, protected reads, how
// often, and its writes. It shows where every point went, and claims nothing
// the log does not show. The owner may share it with everyone as a proof
// (scoreOps.ts): the score and its parts, never the log behind them.

import { useEffect, useState } from "react";
import Link from "next/link";
import { LEVEL_TEXT, privacyScore, SCORE_WINDOW_DAYS, type PrivacyScore } from "@sigil/core";
import { formatDateTime } from "@/lib/format";
import { ShareIcon } from "@/components/icons";
import type { AppView, LogEntryView } from "./ops";
import * as shared from "./scoreOps";
import { errorText, useVault } from "./context";
import { Notice } from "./ui";

const LOG_LIMIT = 1000;

export function scoreFor(data: ReturnType<typeof useVault>["data"], app: Pick<AppView, "folderIds">, entries: LogEntryView[]): PrivacyScore {
  const granted = new Set(app.folderIds);
  return privacyScore({
    entries,
    memoryFolder: new Map(data.memories.map((m) => [m.id, m.folderId])),
    folders: data.folders.map((f) => ({ id: f.id, name: f.name, protect: f.protect })),
    readable: data.memories.filter((m) => granted.has(m.folderId)).length,
    partial: entries.length >= LOG_LIMIT,
  });
}

export function PrivacyScoreCard({ app }: { app: AppView }) {
  const { api, data } = useVault();
  const [entries, setEntries] = useState<LogEntryView[] | null>(null);
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    api
      .get<{ entries: LogEntryView[] }>(`log?app=${encodeURIComponent(app.id)}&limit=${LOG_LIMIT}`)
      .then((r) => alive && setEntries(r.entries))
      .catch(() => alive && setFailed(true));
    return () => {
      alive = false;
    };
  }, [api, app.id]);

  if (failed) return null;
  if (!entries) return <span className="chip score-chip" data-level="loading">Privacy score: reading your log</span>;
  const s = scoreFor(data, app, entries);
  return (
    <div className="score" data-level={s.level} data-testid="privacy-score" style={{ "--score": s.score } as React.CSSProperties}>
      <button type="button" className="chip score-chip" data-level={s.level} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        Privacy score <span className="score-number">{s.score}</span>
        <span className="score-meter" aria-hidden="true" />
        <span className="faint score-level"> {LEVEL_TEXT[s.level]}</span>
      </button>
      {open ? (
        <div className="subpanel score-detail">
          <p className="small muted">
            From your own read log of the last {SCORE_WINDOW_DAYS} days, counted in this browser. 100 means it read nothing; each line below takes points away.
            {s.facts.partial ? " Only its latest 1,000 log entries were looked at." : ""} It shows what was read, not what the app did with it.
          </p>
          <dl className="score-parts">
            {s.parts.map((p) => (
              <div key={p.key} className="score-part" data-points={p.points} style={{ "--share": p.max ? p.points / p.max : 0 } as React.CSSProperties}>
                <dt>
                  <span className="score-part-label">{p.label}</span>{" "}
                  <span className="score-part-points">
                    <span className="mono">-{p.points}</span>
                    <span className="faint"> of {p.max}</span>
                  </span>
                </dt>
                <dd>{p.why}</dd>
              </div>
            ))}
          </dl>
          <p className="small faint">
            {s.facts.folders.length ? `Folders read: ${s.facts.folders.map((f) => `${f.name} (${f.reads})`).join(", ")}. ` : ""}
            {s.facts.searches ? `${s.facts.searches} searches or folder lists. ` : ""}
            {s.facts.lastAt ? `Last activity ${formatDateTime(s.facts.lastAt)}.` : "No activity in this window."}{" "}
            <Link href="/docs#privacy-score">How the score is made</Link>
          </p>
          {s.level !== "quiet" ? <ShareScore app={app} /> : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Shares the score with everyone, as a proof: the app, the score and its five
 * parts over the last 30 days. The read log, the memories and folders it read
 * and who the owner is stay here. The site checks it against the log it sealed
 * before it counts it, and the owner can withdraw it at any time.
 */
function ShareScore({ app }: { app: AppView }) {
  const { api, vault, data, update } = useVault();
  const [ownKey, setOwnKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { app: pub, problem } = shared.publicApp(app);
  const current = data.sharedScores.find((x) => x.appId === app.id && x.state === "counted");
  const origin = typeof window !== "undefined" ? window.location.origin : "";

  const act = async (fn: () => Promise<shared.SharedScoreView[]>) => {
    setBusy(true);
    setError(null);
    try {
      const next = await fn();
      update((d) => ({ ...d, sharedScores: next }));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  const share = () => act(() => shared.shareScore(api, vault, data, app, ownKey ? "vault" : "app"));

  return (
    <section className="score-share" aria-label="Share this score" data-testid="score-share" data-shared={current ? "true" : "false"}>
      <p className="score-share-title">Share it with other owners</p>
      {problem || !pub ? (
        <p className="small muted">{problem}</p>
      ) : current ? (
        <>
          <p className="small" data-testid="score-shared">
            You shared a score of {current.score} for {pub.name} on {formatDateTime(current.madeAt)}.{" "}
            {shared.counts(current) ? "It counts on App scores." : current.sealed ? "It no longer counts: it is more than 90 days old." : "It counts on App scores once this hour is sealed."}
          </p>
          <div className="row score-share-actions">
            <a className="button button-small" href={shared.scoreLinks(origin, current).picture}>
              See App scores
            </a>
            <a className="button button-small" href={shared.scoreLinks(origin, current).proof}>
              Check the proof
            </a>
            <button type="button" className="button button-small" disabled={busy} onClick={() => void share()}>
              {busy ? "Sharing" : "Share today's score"}
            </button>
            <button type="button" className="button button-small button-ghost" disabled={busy} onClick={() => void act(() => shared.withdrawScore(api, current.id))}>
              Withdraw
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="small muted">
            Others see {pub.name}, the score and the points each part took away, over the last 30 days. Your log, which memories and folders it read, and who you are
            stay with you. This site checks the score against the log it sealed before it counts it.
          </p>
          <label className="checkbox score-share-key">
            <input type="checkbox" checked={ownKey} onChange={(e) => setOwnKey(e.target.checked)} />
            <span>
              Sign with my vault&apos;s own key
              <span className="field-hint">It then links to your other proofs. Left off, it is signed by a key your vault makes for this app alone.</span>
            </span>
          </label>
          <div className="row score-share-actions">
            <button type="button" className="button button-small button-primary" disabled={busy} onClick={() => void share()}>
              <ShareIcon /> {busy ? "Sharing" : "Share this score"}
            </button>
          </div>
        </>
      )}
      {error ? <Notice kind="error">{error}</Notice> : null}
    </section>
  );
}
