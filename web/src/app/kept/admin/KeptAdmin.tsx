"use client";

import { useCallback, useEffect, useId, useState } from "react";
import Link from "next/link";
import { browserPasskeys, PasskeyCancelled } from "@/vault/passkey";

interface Check {
  ok: boolean;
  detail: string;
}
interface Claim {
  id: string;
  address: string;
  website: string;
  xHandle: string;
  github: string | null;
  state: string;
  checks: { file: Check; home: Check; listing?: Check; at: string } | null;
  createdAt: string;
}
interface Token {
  address: string;
  name: string;
  symbol: string;
  liquidityUsd: number;
  hiddenReason: string | null;
}
interface PromiseRow {
  promise: { id: string; kind: string; createdAt: string };
  text: string;
  token?: Token | null;
}
interface State {
  waiting: { claim: Claim; token: Token | null; promises: PromiseRow[] }[];
  proving: { claim: Claim; token: Token | null; promises: PromiseRow[] }[];
  waitingPromises: PromiseRow[];
  verified: { token: Token; claim: Claim | null; promises: number; approved?: PromiseRow[] }[];
  hidden: Token[];
  lastRun: string | null;
  lastResult: string | null;
}

class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public code: string,
  ) {
    super(message);
  }
}

async function call<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api/kept/admin/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
  if (!res.ok) throw new ApiError(res.status, data.error ?? "Something went wrong.", data.code ?? "error");
  return data as T;
}

const short = (a: string) => `${a.slice(0, 6)}...${a.slice(-4)}`;
const when = (iso: string) => new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" }) + " UTC";

function SignIn({ onDone, off }: { onDone: () => void; off: boolean }) {
  const uid = useId();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const start = await call<{ mode: "register" | "login"; options: unknown; challengeId: string }>("start", { code });
      const response = start.mode === "register" ? (await browserPasskeys.create(start.options)).response : (await browserPasskeys.get(start.options)).response;
      await call("finish", { code, challengeId: start.challengeId, response });
      setCode("");
      onDone();
    } catch (err) {
      setError(err instanceof PasskeyCancelled ? "The passkey request was cancelled. Try again." : (err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="kept-claim-layout">
      <div className="kept-admin-gate panel">
        <h2 className="kept-subtitle">Sign in</h2>
        <p className="muted small">The admin code and the admin passkey, both. The first sign-in with the right code registers the passkey on this device.</p>
        {off ? (
          <p className="notice" role="status">
            <span>The admin is switched off on this server. Set SIGIL_KEPT_ADMIN_CODE_HASH to turn it on.</span>
          </p>
        ) : (
          <form onSubmit={submit}>
            <div className="field">
              <label className="field-label" htmlFor={`${uid}-code`}>
                Admin code
              </label>
              <input id={`${uid}-code`} className="input mono" type="password" value={code} onChange={(e) => setCode(e.target.value)} autoComplete="current-password" required />
            </div>
            {error ? (
              <p className="notice notice-error" role="alert">
                <span>{error}</span>
              </p>
            ) : null}
            <div className="form-actions">
              <button type="submit" className="button button-primary" disabled={busy || !code}>
                {busy ? "Waiting for the passkey" : "Continue with passkey"}
              </button>
            </div>
          </form>
        )}
      </div>
      <aside className="kept-claim-aside" aria-labelledby="admin-what">
        <h2 id="admin-what" className="kept-subtitle">
          What the admin does
        </h2>
        <ul className="checklist">
          <li>
            <span>Reads each claim with its two site checks, runs them again, and approves or rejects it with a reason.</span>
          </li>
          <li>
            <span>Approves or rejects each promise on its own. Only approved promises show and are checked.</span>
          </li>
          <li>
            <span>Withdraws a verification, or hides a page that is used for abuse.</span>
          </li>
          <li>
            <span>Every approval and withdrawal becomes a public record, sealed with the hour.</span>
          </li>
        </ul>
      </aside>
    </div>
  );
}

function Checks({ checks }: { checks: Claim["checks"] }) {
  if (!checks) return <p className="small faint">Not checked yet.</p>;
  return (
    <ul className="kept-checks">
      <li data-ok={checks.file.ok ? "true" : "false"}>
        <span className="kept-check-name">The file</span>
        <span>{checks.file.detail}</span>
      </li>
      <li data-ok={checks.home.ok ? "true" : "false"}>
        <span className="kept-check-name">The homepage</span>
        <span>{checks.home.detail}</span>
      </li>
      {checks.listing ? (
        <li data-ok={checks.listing.ok ? "true" : "false"}>
          <span className="kept-check-name">The market listing</span>
          <span>{checks.listing.detail}</span>
        </li>
      ) : null}
    </ul>
  );
}

/** A reason field and the buttons that use it. */
function Actions({ act, children }: { act: (path: string, reason?: string) => Promise<void>; children: (run: (path: string, needsReason?: boolean) => void) => React.ReactNode }) {
  const uid = useId();
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const run = (path: string, needsReason = false) => {
    setError("");
    if (needsReason && reason.trim().length < 3) {
      setError("Write a short reason first.");
      return;
    }
    act(path, needsReason ? reason.trim() : undefined).catch((err) => setError((err as Error).message));
  };
  return (
    <div className="kept-admin-actions">
      <div className="field">
        <label className="field-label" htmlFor={`${uid}-reason`}>
          Reason
        </label>
        <input id={`${uid}-reason`} className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Needed to reject, revoke or hide" />
      </div>
      <div className="row">{children(run)}</div>
      {error ? (
        <p className="notice notice-error" role="alert">
          <span>{error}</span>
        </p>
      ) : null}
    </div>
  );
}

/** A fresh claim key for a verified token whose team lost its own. Shown once; the old key stops working. */
function NewKey({ address }: { address: string }) {
  const [key, setKey] = useState("");
  const [error, setError] = useState("");
  const [sure, setSure] = useState(false);
  if (key) {
    return (
      <div className="kept-admin-newkey">
        <p className="small muted">New claim key, shown only now. Hand it to the team. The old key no longer works.</p>
        <code className="kept-admin-key">{key}</code>
      </div>
    );
  }
  return (
    <div className="kept-admin-newkey">
      {sure ? (
        <div className="row">
          <button
            type="button"
            className="button button-small"
            onClick={async () => {
              try {
                setKey((await call<{ key: string }>(`tokens/${address}/rekey`, {})).key);
              } catch (err) {
                setError((err as Error).message);
              }
            }}
          >
            Replace the claim key
          </button>
          <button type="button" className="text-button small" onClick={() => setSure(false)}>
            Cancel
          </button>
        </div>
      ) : (
        <button type="button" className="text-button small" onClick={() => setSure(true)}>
          New claim key
        </button>
      )}
      {error ? <p className="small">{error}</p> : null}
    </div>
  );
}

export function KeptAdmin() {
  const [state, setState] = useState<State | null>(null);
  const [phase, setPhase] = useState<"loading" | "signin" | "off" | "in">("loading");
  const [note, setNote] = useState("");
  const [running, setRunning] = useState(false);

  const load = useCallback(async () => {
    try {
      setState(await call<State>("state"));
      setPhase("in");
    } catch (err) {
      setPhase(err instanceof ApiError && err.code === "kept_admin_off" ? "off" : "signin");
    }
  }, []);

  // The first load asks the server whether this browser holds a session.
  useEffect(() => {
    let alive = true;
    call<State>("state")
      .then((s) => {
        if (!alive) return;
        setState(s);
        setPhase("in");
      })
      .catch((err) => alive && setPhase(err instanceof ApiError && err.code === "kept_admin_off" ? "off" : "signin"));
    return () => {
      alive = false;
    };
  }, []);

  const act = async (path: string, reason?: string) => {
    await call(path, reason === undefined ? {} : { reason });
    await load();
  };

  if (phase === "loading") return <p className="muted">Loading</p>;
  if (phase !== "in" || !state) return <SignIn onDone={load} off={phase === "off"} />;

  const tokenLine = (t: Token | null | undefined, address: string) => (
    <p className="kept-admin-token">
      <Link href={`/kept/${address}`}>{t ? `${t.name} (${t.symbol})` : address}</Link> <code>{short(address)}</code>
    </p>
  );

  return (
    <div className="kept-admin" data-testid="kept-admin">
      <div className="kept-admin-bar">
        <p className="small muted">{state.lastRun ? `Last hourly round ${when(state.lastRun)}: ${state.lastResult ?? "running"}` : "No hourly round has run yet."}</p>
        <div className="row">
          <button
            type="button"
            className="button button-small"
            disabled={running}
            onClick={async () => {
              setRunning(true);
              setNote("");
              try {
                const r = await call<{ summary: string }>("run", {});
                setNote(r.summary);
                await load();
              } catch (err) {
                setNote((err as Error).message);
              } finally {
                setRunning(false);
              }
            }}
          >
            {running ? "Running" : "Run the hourly round now"}
          </button>
          <button
            type="button"
            className="button button-small button-ghost"
            onClick={async () => {
              await call("logout", {}).catch(() => undefined);
              setState(null);
              setPhase("signin");
            }}
          >
            Sign out
          </button>
        </div>
      </div>
      {note ? (
        <p className="notice" role="status">
          <span>{note}</span>
        </p>
      ) : null}

      <section className="kept-admin-section" aria-labelledby="waiting-title">
        <h2 id="waiting-title" className="kept-subtitle">
          Claims waiting for you <span className="faint">{state.waiting.length}</span>
        </h2>
        {state.waiting.length ? (
          state.waiting.map(({ claim, token, promises }) => (
            <article key={claim.id} className="kept-admin-card" data-testid="kept-admin-claim">
              {tokenLine(token, claim.address)}
              <p className="small">
                <a href={claim.website} target="_blank" rel="noopener noreferrer">
                  {claim.website}
                </a>{" "}
                · <a href={`https://x.com/${claim.xHandle}`} target="_blank" rel="noopener noreferrer">@{claim.xHandle}</a>
                {claim.github ? (
                  <>
                    {" "}
                    · <a href={`https://github.com/${claim.github}`} target="_blank" rel="noopener noreferrer">{claim.github}</a>
                  </>
                ) : null}{" "}
                · sent {when(claim.createdAt)}
              </p>
              <Checks checks={claim.checks} />
              {promises.length ? (
                <ul className="kept-admin-promises">
                  {promises.map((p) => (
                    <li key={p.promise.id}>{p.text}</li>
                  ))}
                </ul>
              ) : null}
              <Actions act={act}>
                {(run) => (
                  <>
                    <button type="button" className="button button-primary button-small" onClick={() => run(`claims/${claim.id}/approve`)}>
                      Approve the claim
                    </button>
                    <button type="button" className="button button-small" onClick={() => run(`claims/${claim.id}/check`)}>
                      Check again
                    </button>
                    <button type="button" className="button button-small button-ghost" onClick={() => run(`claims/${claim.id}/reject`, true)}>
                      Reject
                    </button>
                  </>
                )}
              </Actions>
            </article>
          ))
        ) : (
          <p className="muted small">No claim is waiting.</p>
        )}
      </section>

      <section className="kept-admin-section" aria-labelledby="promises-title">
        <h2 id="promises-title" className="kept-subtitle">
          Promises waiting for you <span className="faint">{state.waitingPromises.length}</span>
        </h2>
        {state.waitingPromises.length ? (
          state.waitingPromises.map((p) => (
            <article key={p.promise.id} className="kept-admin-card" data-testid="kept-admin-promise">
              {tokenLine(p.token, p.token?.address ?? "")}
              <p>{p.text}</p>
              <Actions act={act}>
                {(run) => (
                  <>
                    <button type="button" className="button button-primary button-small" onClick={() => run(`promises/${p.promise.id}/approve`)}>
                      Approve the promise
                    </button>
                    <button type="button" className="button button-small button-ghost" onClick={() => run(`promises/${p.promise.id}/reject`, true)}>
                      Reject
                    </button>
                  </>
                )}
              </Actions>
            </article>
          ))
        ) : (
          <p className="muted small">No promise is waiting.</p>
        )}
      </section>

      <section className="kept-admin-section" aria-labelledby="verified-title">
        <h2 id="verified-title" className="kept-subtitle">
          Verified tokens <span className="faint">{state.verified.length}</span>
        </h2>
        {state.verified.map(({ token, promises, approved }) => (
          <article key={token.address} className="kept-admin-card">
            {tokenLine(token, token.address)}
            <p className="small muted">{promises === 1 ? "One approved promise" : `${promises} approved promises`}</p>
            {(approved ?? []).map(({ promise, text }) => (
              <div key={promise.id} className="kept-admin-promise">
                <p className="small">{text}</p>
                <Actions act={act}>
                  {(run) => (
                    <button type="button" className="button button-small button-ghost" onClick={() => run(`promises/${promise.id}/withdraw`, true)}>
                      Withdraw this promise
                    </button>
                  )}
                </Actions>
              </div>
            ))}
            <Actions act={act}>
              {(run) => (
                <>
                  <button type="button" className="button button-small" onClick={() => run(`tokens/${token.address}/revoke`, true)}>
                    Revoke the verification
                  </button>
                  <button type="button" className="button button-small button-ghost" onClick={() => run(`tokens/${token.address}/hide`, true)}>
                    Hide the page
                  </button>
                </>
              )}
            </Actions>
            <NewKey address={token.address} />
          </article>
        ))}
      </section>

      {state.proving.length ? (
        <section className="kept-admin-section" aria-labelledby="proving-title">
          <h2 id="proving-title" className="kept-subtitle">
            Claims still proving <span className="faint">{state.proving.length}</span>
          </h2>
          {state.proving.map(({ claim, token }) => (
            <article key={claim.id} className="kept-admin-card">
              {tokenLine(token, claim.address)}
              <Checks checks={claim.checks} />
              <Actions act={act}>
                {(run) => (
                  <>
                    <button type="button" className="button button-small" onClick={() => run(`claims/${claim.id}/check`)}>
                      Check again
                    </button>
                    <button type="button" className="button button-small button-ghost" onClick={() => run(`claims/${claim.id}/reject`, true)}>
                      Reject
                    </button>
                  </>
                )}
              </Actions>
            </article>
          ))}
        </section>
      ) : null}

      {state.hidden.length ? (
        <section className="kept-admin-section" aria-labelledby="hidden-title">
          <h2 id="hidden-title" className="kept-subtitle">
            Hidden pages <span className="faint">{state.hidden.length}</span>
          </h2>
          {state.hidden.map((t) => (
            <article key={t.address} className="kept-admin-card">
              {tokenLine(t, t.address)}
              <p className="small muted">{t.hiddenReason}</p>
              <div className="row">
                <button type="button" className="button button-small" onClick={() => void act(`tokens/${t.address}/show`)}>
                  Show the page again
                </button>
              </div>
            </article>
          ))}
        </section>
      ) : null}
    </div>
  );
}
