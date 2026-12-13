"use client";

// For a trusted person without a vault. They were handed a link and a code.
// The link names their piece; the code, typed here, is stretched into the key
// that opens it, in this browser. To help, they paste the owner's recovery
// request, compare its fingerprint with the owner, and send the piece sealed
// to the owner's new device. Nothing readable leaves this page.

import { useState, useSyncExternalStore } from "react";
import { ShieldIcon } from "@/components/icons";
import { createApi } from "@/vault/api";
import * as recovery from "@/vault/recoveryOps";
import { errorText } from "@/vault/context";
import { Notice } from "@/vault/ui";
import { YesForm } from "@/vault/tabs/Recovery";

const subscribe = () => () => undefined;
const api = createApi();

export function RecoveryHelpApp() {
  const hash = useSyncExternalStore(subscribe, () => window.location.hash, () => null);
  const [link, setLink] = useState("");
  const [code, setCode] = useState("");
  const [held, setHeld] = useState<recovery.CodeHeld | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fromLink = hash && /hold=/.test(hash) ? hash : null;

  const open = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setHeld(await recovery.openWithCode(api, fromLink ?? link, code));
      setCode("");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="vault">
      <div className="container">
        <section className="vault-gate restore recover" aria-labelledby="help-title" data-state={held ? "open" : "code"}>
          <span className="ask-seal" aria-hidden="true">
            <ShieldIcon />
          </span>
          <h1 id="help-title" className="vault-gate-title">
            {held ? `You hold a piece of ${held.piece.owner}'s recovery` : "Help someone recover their vault"}
          </h1>
          {held ? (
            <>
              <p className="muted" data-testid="help-piece">
                One of {held.piece.total} pieces. Any {held.piece.threshold} of them bring {held.piece.owner}&apos;s vault back; yours alone opens nothing. It was opened in this
                browser with your code and is not kept here.
              </p>
              <div className="subpanel">
                <YesForm owner={held.piece.owner} idPrefix="help" onSend={(request) => recovery.sayYesWithCode(api, held, request)} />
              </div>
            </>
          ) : (
            <>
              <p className="muted">
                Someone named you as a person they trust and gave you a link and a code. Type the code to open your piece in this browser. The code is never sent; Sigil holds your
                piece sealed and cannot open it.
              </p>
              {error ? <Notice kind="error">{error}</Notice> : null}
              <form className="subpanel" onSubmit={open} aria-label="Open your piece">
                {fromLink ? null : (
                  <div className="field">
                    <label className="field-label" htmlFor="help-link">
                      The link you were given
                    </label>
                    <input id="help-link" className="input mono" value={link} onChange={(e) => setLink(e.target.value)} placeholder="https://" autoComplete="off" spellCheck={false} />
                  </div>
                )}
                <div className="field">
                  <label className="field-label" htmlFor="help-code">
                    Your code
                  </label>
                  <input id="help-code" className="input mono" value={code} onChange={(e) => setCode(e.target.value)} placeholder="XXXXX-XXXXX-XXXXX-XXXXX" autoComplete="off" autoCapitalize="characters" spellCheck={false} />
                  <span className="field-hint">20 letters and digits. Capitals, spaces and dashes do not matter.</span>
                </div>
                <button type="submit" className="button button-primary" disabled={busy || !code.trim() || (!fromLink && !link.trim())}>
                  {busy ? "Opening" : "Open my piece"}
                </button>
              </form>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
