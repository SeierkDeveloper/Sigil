"use client";

import { useEffect, useState } from "react";
import type { Api } from "./api";
import { ApiError } from "./api";
import { Notice } from "./ui";

// Alex's vault, on /vault before sign-up: a visitor asks, and sees the answer,
// the memory it came from and the read-log entry the read made. The answers
// come from server/readyself.ts, from Alex's memories, without a model.

interface Entry {
  id: string;
  at: string;
  kind: string;
  count: number;
  memory: string | null;
  leaf: string;
  hour: number;
  sealed: boolean;
}

interface Info {
  name: string;
  memories: { id: string; title: string; tags: string[] }[];
  suggestions: string[];
  periodSeconds: number;
}

interface Answer {
  answer: string | null;
  sources: { id: string; title: string; body: string; tags: string[] }[];
  entry: Entry | null;
  sealAt: string | null;
  periodSeconds: number;
  suggestions: string[];
}

/** Shown before the first load, and if Alex's vault cannot be reached: the same questions the server offers. */
const FALLBACK_SUGGESTIONS = ["Is Alex allergic to anything?", "When does Alex work best?", "How does Alex like answers?"];

const utcTime = (iso: string, seconds = true) =>
  new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}), timeZone: "UTC" }) + " UTC";
const shortLeaf = (leaf: string) => `${leaf.slice(0, 10)}...${leaf.slice(-6)}`;

type SealState = { kind: "idle" } | { kind: "checking" } | { kind: "sealed"; index: number } | { kind: "open" } | { kind: "unknown" };

export function ReadySelf({ api, onMake, holderLabel }: { api: Api; onMake(): void; holderLabel: string }) {
  const [info, setInfo] = useState<Info | null>(null);
  const [question, setQuestion] = useState("");
  const [asked, setAsked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Answer | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [seal, setSeal] = useState<SealState>({ kind: "idle" });

  useEffect(() => {
    let alive = true;
    api
      .get<Info>("ready-self")
      .then((i) => alive && setInfo(i))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [api]);

  const ask = async (q: string) => {
    const text = q.trim();
    if (!text || busy) return;
    setBusy(true);
    setProblem(null);
    setSeal({ kind: "idle" });
    try {
      const r = await api.post<Answer>("ready-self/ask", { question: text });
      setAsked(text);
      setResult(r);
    } catch (err) {
      setProblem(
        err instanceof ApiError && err.status === 429
          ? "Alex's vault has had a lot of questions from here in the last minute. Ask again in a moment."
          : "Alex's vault did not answer just now. Ask again in a moment.",
      );
    } finally {
      setBusy(false);
    }
  };

  const checkSeal = async (entry: Entry) => {
    setSeal({ kind: "checking" });
    try {
      const p = await api.get<{ index: number }>(`seals/${entry.hour}/proof?leaf=${entry.leaf}`);
      setSeal({ kind: "sealed", index: p.index });
    } catch (err) {
      setSeal(err instanceof ApiError && err.status === 404 ? { kind: "open" } : { kind: "unknown" });
    }
  };

  const suggestions = (result?.suggestions.length ? result.suggestions : info?.suggestions ?? FALLBACK_SUGGESTIONS).slice(0, 3);
  const entry = result?.entry ?? null;

  return (
    <section className="ready-self" aria-labelledby="ready-title" data-testid="ready-self">
      <p className="eyebrow">Before you sign up</p>
      <h2 id="ready-title" className="ready-title">
        Ask Alex&apos;s vault
      </h2>
      <p className="muted ready-lead">
        Alex is made up, with a few everyday memories. Ask a question and see the memory the answer came from, and the entry the read leaves in the log.
      </p>
      <p className="ready-skip small">
        <button type="button" className="text-button" onClick={onMake}>
          {holderLabel}
        </button>
      </p>
      {info ? (
        <ul className="ready-memories" aria-label="In Alex's vault">
          {info.memories.map((m) => (
            <li key={m.id}>{m.title}</li>
          ))}
        </ul>
      ) : null}

      <form
        className="ready-form"
        onSubmit={(e) => {
          e.preventDefault();
          void ask(question);
        }}
      >
        <label className="visually-hidden" htmlFor="ready-question">
          Your question for Alex&apos;s vault
        </label>
        <input
          id="ready-question"
          className="input"
          maxLength={300}
          autoComplete="off"
          placeholder="Ask Alex's vault anything"
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
        />
        <button type="submit" className="button button-primary" disabled={busy || !question.trim()}>
          {busy ? "Asking" : "Ask"}
        </button>
      </form>
      <div className="ready-try" aria-label="Questions to try">
        {suggestions.map((s) => (
          <button
            key={s}
            type="button"
            className="ready-chip"
            disabled={busy}
            onClick={() => {
              setQuestion(s);
              void ask(s);
            }}
          >
            {s}
          </button>
        ))}
      </div>

      {problem ? <Notice>{problem}</Notice> : null}

      {result && !result.answer ? (
        <div className="ready-result" aria-live="polite" data-testid="ready-none">
          <p className="small">
            Alex&apos;s vault has nothing on &quot;{asked}&quot;. No memory was read, so nothing went into the log. Try one of the questions above.
          </p>
        </div>
      ) : null}

      {result?.answer && entry ? (
        <div className="ready-result" aria-live="polite" data-testid="ready-answer">
          <div className="ready-answer">
            <p className="ready-label">Answer</p>
            <p className="ready-answer-text">{result.answer}</p>
            <p className="ready-source small" data-testid="ready-source">
              <span className="muted">{result.sources.length > 1 ? "From the memories" : "From the memory"}</span>{" "}
              {result.sources.map((s, i) => (
                <span key={s.id}>
                  {i > 0 ? ", " : null}
                  <strong>{s.title}</strong> <span className="faint">({s.tags.join(", ")})</span>
                </span>
              ))}
            </p>
          </div>
          <div className="ready-grid">
            <article className="ready-card" data-testid="ready-log-entry">
              <p className="ready-label">In the read log</p>
              <dl className="ready-log">
                <div>
                  <dt>Time</dt>
                  <dd>{utcTime(entry.at)}</dd>
                </div>
                <div>
                  <dt>Read by</dt>
                  <dd>A visitor on this page</dd>
                </div>
                <div>
                  <dt>Read</dt>
                  <dd>{entry.memory}</dd>
                </div>
                <div>
                  <dt>Fingerprint</dt>
                  <dd className="ready-mono" title={entry.leaf}>
                    {shortLeaf(entry.leaf)}
                  </dd>
                </div>
                <div>
                  <dt>Seal</dt>
                  <dd data-testid="ready-seal">
                    {seal.kind === "sealed"
                      ? `Sealed, line ${seal.index + 1} of seal ${entry.hour}`
                      : seal.kind === "open"
                        ? `Not yet, it joins the seal at ${utcTime(result.sealAt!, result.periodSeconds < 60)}`
                        : seal.kind === "unknown"
                          ? "Could not be checked just now"
                          : `Joins the seal at ${utcTime(result.sealAt!, result.periodSeconds < 60)}`}
                  </dd>
                </div>
              </dl>
              <div className="ready-card-actions">
                <button type="button" className="text-button small" onClick={() => void checkSeal(entry)} disabled={seal.kind === "checking"}>
                  {seal.kind === "checking" ? "Checking" : "Check the seal"}
                </button>
                <a className="text-button small" href="/seals">
                  See every seal
                </a>
              </div>
            </article>
          </div>
          <p className="small faint">No model was called: the answer is the memory itself. Your question was not kept.</p>
          <div className="ready-make">
            <p>Your own vault works the same way, with your memories and your rules.</p>
            <button type="button" className="button button-primary" onClick={onMake} data-testid="make-your-own">
              Make your own
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
