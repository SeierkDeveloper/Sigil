"use client";

import { useEffect, useId, useState } from "react";
import Link from "next/link";
import { CodeBlock } from "@/components/CodeBlock";
import { PromiseEditor, toPayload, type DraftPromise } from "../PromiseEditor";

interface ClaimState {
  claim: {
    id: string;
    address: string;
    website: string;
    proofToken: string;
    state: "proving" | "waiting" | "approved" | "rejected" | "revoked";
    checks: { file: { ok: boolean; detail: string }; home: { ok: boolean; detail: string }; at: string } | null;
    reason: string | null;
  };
  token: { address: string; name: string; symbol: string } | null;
  fileUrl: string;
  key?: string;
}

async function call<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const res = await fetch(path, {
    method: init?.method ?? "GET",
    headers: init?.body === undefined ? undefined : { "content-type": "application/json" },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    cache: "no-store",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(String((data as { error?: string }).error ?? "Something went wrong. Please try again."));
  return data as T;
}

const STATE: Record<ClaimState["claim"]["state"], string> = {
  proving: "Waiting for your file",
  waiting: "Waiting for Sigil",
  approved: "Verified",
  rejected: "Not approved",
  revoked: "Verification withdrawn",
};

function Steps({ at }: { at: 1 | 2 | 3 }) {
  const steps = ["Your token and links", "The file on your site", "Sigil's OK"];
  return (
    <ol className="kept-steps" aria-label="Steps">
      {steps.map((s, i) => (
        <li key={s} data-state={i + 1 < at ? "done" : i + 1 === at ? "now" : "later"} aria-current={i + 1 === at ? "step" : undefined}>
          <span className="kept-steps-n">Step {i + 1}</span>
          <span className="kept-steps-name">{s}</span>
        </li>
      ))}
    </ol>
  );
}

function Claimed({ state, onState }: { state: ClaimState; onState: (s: ClaimState) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const c = state.claim;
  const check = async () => {
    setBusy(true);
    setError("");
    try {
      onState({ ...(await call<ClaimState>(`/api/kept/claims/${c.id}/check`, { method: "POST" })), key: state.key });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const at = c.state === "proving" ? 2 : 3;
  return (
    <div className="kept-claimed" data-testid="kept-claim">
      <Steps at={at} />
      <div className="kept-claim-status">
        <p className="eyebrow">Claim for {state.token ? `${state.token.name} (${state.token.symbol})` : c.address}</p>
        <p className="kept-claim-state" data-state={c.state}>
          {STATE[c.state]}
        </p>
        {c.state === "rejected" && c.reason ? <p className="muted">Sigil&apos;s reason: {c.reason}</p> : null}
        {c.state === "approved" ? (
          <p>
            <Link href={`/kept/${c.address}`}>See the token&apos;s page</Link>
          </p>
        ) : null}
      </div>

      {state.key ? (
        <div className="kept-claim-key">
          <CodeBlock code={state.key} label="Your claim key. Keep it: it is shown only now, and adds promises later." />
        </div>
      ) : null}

      {c.state === "proving" || c.state === "waiting" ? (
        <div className="kept-proof">
          <h2 className="kept-subtitle">Put this file on your site</h2>
          <p className="muted">
            Create the file below, with the token on a line of its own, and make sure your homepage names the contract address{" "}
            <code>{c.address}</code> in its HTML. Then press Check.
          </p>
          <CodeBlock code={c.proofToken} label={state.fileUrl} />
          <div className="form-actions">
            <button type="button" className="button button-primary" onClick={check} disabled={busy}>
              {busy ? "Checking" : "Check"}
            </button>
          </div>
          {error ? (
            <p className="notice notice-error" role="alert">
              <span>{error}</span>
            </p>
          ) : null}
          {c.checks ? (
            <ul className="kept-checks" data-testid="kept-checks">
              <li data-ok={c.checks.file.ok ? "true" : "false"}>
                <span className="kept-check-name">The file</span>
                <span>{c.checks.file.detail}</span>
              </li>
              <li data-ok={c.checks.home.ok ? "true" : "false"}>
                <span className="kept-check-name">The homepage</span>
                <span>{c.checks.home.detail}</span>
              </li>
            </ul>
          ) : null}
          {c.state === "waiting" ? (
            <p className="notice notice-success" role="status">
              <span>Both checks passed, but your site or X account is not the one your token&apos;s market listing names, so Sigil looks at the claim first. Nothing is published until then; keep the file in place.</span>
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function ClaimFlow({ address: initialAddress, claimId }: { address: string; claimId: string }) {
  const uid = useId();
  const [mode, setMode] = useState<"claim" | "add">("claim");
  const [address, setAddress] = useState(initialAddress);
  const [website, setWebsite] = useState("");
  const [x, setX] = useState("");
  const [github, setGithub] = useState("");
  const [key, setKey] = useState("");
  const [drafts, setDrafts] = useState<DraftPromise[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const [state, setState] = useState<ClaimState | null>(null);

  // A claim opened by its link (?claim=...) shows where it stands.
  useEffect(() => {
    if (!claimId) return;
    let alive = true;
    call<ClaimState>(`/api/kept/claims/${encodeURIComponent(claimId)}`)
      .then((s) => alive && setState(s))
      .catch((err) => alive && setError((err as Error).message));
    return () => {
      alive = false;
    };
  }, [claimId]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    setDone("");
    try {
      if (mode === "claim") {
        const s = await call<ClaimState>("/api/kept/claims", { method: "POST", body: { address: address.trim(), website, x, github: github || null, promises: drafts.map(toPayload) } });
        setState(s);
        window.history.replaceState(null, "", `/kept/claim?claim=${s.claim.id}`);
        window.scrollTo({ top: 0 });
      } else {
        const r = await call<{ added: number }>("/api/kept/promises", { method: "POST", body: { address: address.trim(), key: key.trim(), promises: drafts.map(toPayload) } });
        setDone(`Sent ${r.added === 1 ? "one promise" : `${r.added} promises`}. Your site file was checked again. Each promise shows on your token's page once Sigil approves it.`);
        setDrafts([]);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (state) return <Claimed state={state} onState={setState} />;

  return (
    <div className="kept-claim-form">
      <div className="segmented kept-mode" role="group" aria-label="What to do">
        <button type="button" aria-pressed={mode === "claim"} onClick={() => setMode("claim")}>
          Claim a token
        </button>
        <button type="button" aria-pressed={mode === "add"} onClick={() => setMode("add")}>
          Add promises
        </button>
      </div>
      {mode === "claim" ? <Steps at={1} /> : null}
      <form onSubmit={submit} className="kept-form">
        <div className="kept-form-grid">
          <div className="field kept-form-wide">
            <label className="field-label" htmlFor={`${uid}-address`}>
              Token contract address
            </label>
            <input id={`${uid}-address`} className="input mono" value={address} onChange={(e) => setAddress(e.target.value)} placeholder="0x" spellCheck={false} autoComplete="off" required />
          </div>
          {mode === "claim" ? (
            <>
              <div className="field">
                <label className="field-label" htmlFor={`${uid}-website`}>
                  Your website
                </label>
                <input id={`${uid}-website`} className="input" value={website} onChange={(e) => setWebsite(e.target.value)} placeholder="https://" autoComplete="url" required />
                <p className="field-hint">Its homepage must name the contract address.</p>
              </div>
              <div className="field">
                <label className="field-label" htmlFor={`${uid}-x`}>
                  X handle
                </label>
                <input id={`${uid}-x`} className="input" value={x} onChange={(e) => setX(e.target.value)} placeholder="@name" autoComplete="off" required />
              </div>
              <div className="field kept-form-wide">
                <label className="field-label" htmlFor={`${uid}-github`}>
                  GitHub repository <span className="faint">(optional)</span>
                </label>
                <input id={`${uid}-github`} className="input mono" value={github} onChange={(e) => setGithub(e.target.value)} placeholder="owner/name" autoComplete="off" />
              </div>
            </>
          ) : (
            <div className="field kept-form-wide">
              <label className="field-label" htmlFor={`${uid}-key`}>
                Claim key
              </label>
              <input id={`${uid}-key`} className="input mono" value={key} onChange={(e) => setKey(e.target.value)} spellCheck={false} autoComplete="off" required />
              <p className="field-hint">The key shown when you claimed the token. Your site file has to be in place still: it is checked again.</p>
            </div>
          )}
        </div>

        <div className="kept-form-promises">
          <h2 className="kept-subtitle">Promises {mode === "claim" ? <span className="faint">(optional)</span> : null}</h2>
          <p className="muted small">Each promise needs Sigil&apos;s OK before it shows. Chain-checked promises get a record like Kept 6 of 7 weeks.</p>
          <PromiseEditor drafts={drafts} onChange={setDrafts} repo={github.trim()} />
        </div>

        {error ? (
          <p className="notice notice-error" role="alert">
            <span>{error}</span>
          </p>
        ) : null}
        {done ? (
          <p className="notice notice-success" role="status">
            <span>{done}</span>
          </p>
        ) : null}
        <div className="form-actions">
          <button type="submit" className="button button-primary" disabled={busy || (mode === "add" && drafts.length === 0)}>
            {busy ? "Sending" : mode === "claim" ? "Start the claim" : "Send the promises"}
          </button>
        </div>
      </form>
    </div>
  );
}
