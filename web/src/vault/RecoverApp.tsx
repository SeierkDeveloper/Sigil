"use client";

// A new device, with no way into the vault: recovery through the people the
// owner named. This device makes a one-time key pair and shows a request that
// carries its public key. The owner gives that request to the people they
// trust. Each sends back their piece, sealed to this device; with enough of
// them the recovery secret is rebuilt here, the vault opens, and a new
// recovery phrase and new pieces replace the old ones.

import { useCallback, useEffect, useState } from "react";
import { ShieldIcon } from "@/components/icons";
import { formatDate } from "@/lib/format";
import type { Api } from "./api";
import type * as ops from "./ops";
import * as recovery from "./recoveryOps";
import { errorText } from "./context";
import { CopyButton, Fingerprint, Notice } from "./ui";
import { Qr } from "./Qr";

const POLL_MS = 5000;

export function RecoverApp({ api, onRecovered, onBack }: { api: Api; onRecovered(vault: ops.Unlocked, phrase: string, dealtAgain: boolean): void; onBack(): void }) {
  const [pending, setPending] = useState<recovery.PendingRequest | null | undefined>(undefined);
  const [progress, setProgress] = useState<recovery.RequestProgress | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // A request started earlier on this device is picked up again: its key never left it.
  useEffect(() => {
    let alive = true;
    void Promise.resolve().then(() => alive && setPending(recovery.pendingRequest()));
    return () => {
      alive = false;
    };
  }, []);

  const look = useCallback(
    async (p: recovery.PendingRequest) => {
      try {
        setProgress(await recovery.checkRequest(api, p));
        setError(null);
      } catch (err) {
        setError(errorText(err));
      }
    },
    [api],
  );

  useEffect(() => {
    if (!pending) return;
    let alive = true;
    const tick = () => {
      if (alive && document.visibilityState !== "hidden") void look(pending);
    };
    tick();
    const timer = window.setInterval(tick, POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [pending, look]);

  const start = async () => {
    setBusy("start");
    setError(null);
    try {
      setProgress(null);
      setPending(await recovery.startRequest(api));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const finish = async () => {
    if (!pending) return;
    setBusy("finish");
    setError(null);
    try {
      const r = await recovery.finishRecovery(api, pending, window.location.origin);
      onRecovered(r.vault, r.phrase, r.dealtAgain);
    } catch (err) {
      setError(errorText(err));
      setBusy(null);
    }
  };

  const drop = async () => {
    if (!pending) return;
    setBusy("drop");
    try {
      await recovery.withdrawRequest(api, pending).catch(() => recovery.forgetRequest());
    } finally {
      setPending(null);
      setProgress(null);
      setBusy(null);
    }
  };

  const shown = pending ? recovery.requestCodeOf(pending) : null;
  const closed = progress && progress.state !== "open";

  return (
    <section className="vault-gate restore recover" aria-labelledby="recover-title" data-state={pending ? (progress?.ready ? "ready" : "waiting") : "start"}>
      <span className="ask-seal" aria-hidden="true">
        <ShieldIcon />
      </span>
      <h1 id="recover-title" className="vault-gate-title">
        Recover your vault
      </h1>
      <p className="muted">
        For a vault whose owner named trusted people under Recovery. This device makes a request; the people you named each send back their piece, sealed to this device. With
        enough of them your vault opens here. Sigil never holds a piece it can read.
      </p>
      {error ? <Notice kind="error">{error}</Notice> : null}

      {pending === undefined ? null : !pending ? (
        <div className="method-list">
          <button type="button" className="button button-primary" onClick={() => void start()} disabled={!!busy} data-testid="recover-start">
            {busy === "start" ? "Making a key on this device" : "Make a recovery request"}
          </button>
          <p className="small muted">You still have your recovery phrase, a passkey or a wallet? Sign in with it. That is quicker and asks nobody.</p>
        </div>
      ) : closed ? (
        <div className="subpanel">
          <Notice kind="error">
            {progress.state === "expired"
              ? "This request ran out after seven days."
              : progress.state === "cancelled"
                ? "This request was closed, or the pieces were dealt again while it was open."
                : "This request was already used."}{" "}
            Start a new one and give it to your people again.
          </Notice>
          <button type="button" className="button button-primary" onClick={() => void start()} disabled={!!busy}>
            Make a new request
          </button>
        </div>
      ) : shown ? (
        <>
          <div className="subpanel recover-request">
            <h2 className="settings-heading">1. Give this request to the people you named</h2>
            <p className="small muted">
              Send it any way you like. It holds no secret: only this device can open what comes back. Then call each person, or meet them, and read them the fingerprint, so they
              know the request is yours.
            </p>
            <div className="legacy-invite-link">
              <code className="mono small" data-testid="recover-code">
                {shown.code}
              </code>
              <CopyButton text={shown.code} label="Copy request" />
            </div>
            <p className="recover-fingerprint">
              Fingerprint <Fingerprint value={shown.fingerprint} />
            </p>
            <div className="recover-qr">
              <Qr text={shown.code} label="The recovery request as a QR code" />
            </div>
          </div>

          <div className="subpanel recover-progress" role="status" data-testid="recover-progress">
            <h2 className="settings-heading">2. Wait for their pieces</h2>
            {progress ? (
              <>
                <ol className="recover-dots" aria-label={`${progress.have} of ${progress.need ?? "the"} pieces needed`}>
                  {Array.from({ length: progress.need ?? 3 }, (_, i) => (
                    <li key={i} data-have={i < progress.have ? "true" : "false"} />
                  ))}
                </ol>
                <p className="recover-count" data-testid="recover-count">
                  {progress.need ? `${Math.min(progress.have, progress.need)} of ${progress.need} pieces` : "No piece yet"}
                </p>
                <p className="small muted">
                  {progress.ready
                    ? `Enough pieces of ${progress.owner ?? "this"}'s vault came back and fit together.`
                    : progress.need
                      ? `Each was opened on this device and checked against the deal. ${progress.need - progress.have} more ${progress.need - progress.have === 1 ? "is" : "are"} needed.`
                      : "This page looks every few seconds. You can close it and come back on this device: the request stays here."}
                  {progress.rejected ? ` ${progress.rejected === 1 ? "One piece that came back was" : `${progress.rejected} pieces that came back were`} not what was dealt and left out.` : ""}
                </p>
                <p className="small faint">The request closes on {formatDate(progress.expiresAt)}.</p>
              </>
            ) : (
              <p className="small muted">Looking for what came back.</p>
            )}
          </div>

          <div className="subpanel recover-open">
            <h2 className="settings-heading">3. Open your vault</h2>
            <p className="small muted">
              The secret is rebuilt on this device and opens your vault key. Right after, you get a new recovery phrase and the pieces are dealt again, so the phrase and the pieces
              from before stop working.
            </p>
            <div className="row">
              <button type="button" className="button button-primary" onClick={() => void finish()} disabled={!!busy || !progress?.ready} data-testid="recover-open">
                {busy === "finish" ? "Rebuilding and opening" : "Open my vault"}
              </button>
              <button type="button" className="button button-ghost" onClick={() => void drop()} disabled={!!busy}>
                Take this request back
              </button>
            </div>
          </div>
        </>
      ) : null}

      <p className="small muted gate-signout">
        <button type="button" className="text-button" onClick={onBack}>
          Back to sign in
        </button>
      </p>
    </section>
  );
}
