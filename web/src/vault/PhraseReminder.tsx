"use client";

import { useState } from "react";
import { PhraseIcon } from "@/components/icons";
import * as ops from "./ops";
import { errorText, useVault } from "./context";
import { phraseDue, saveGuide } from "./guideOps";
import { PhraseScreen } from "./PhraseScreen";
import { Notice } from "./ui";

/**
 * The recovery phrase, offered inside a new vault instead of before it. The
 * phrase was made with the vault, the same as always; this keeps reminding
 * until it is saved and two of its words are typed back. After a reload the
 * phrase made with the vault is gone from this page, so a new one is made in
 * its place (the first one, never shown, stops working).
 */
export function PhraseReminder({ phrase: madeWithVault }: { phrase: string | null }) {
  const { api, vault, data, update } = useVault();
  const [phrase, setPhrase] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!phraseDue(data)) return null;

  const signIn = data.keyslots.some((k) => k.kind === "wallet") ? "wallet" : "passkey";

  const open = async () => {
    setError(null);
    if (madeWithVault) return setPhrase(madeWithVault);
    setBusy(true);
    try {
      setPhrase(await ops.replaceRecoveryPhrase(api, vault));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const done = async () => {
    try {
      const next = await saveGuide(api, vault, { ...data.guide!, phraseChecked: true });
      update((d) => ({ ...d, guide: next }));
      setPhrase(null);
    } catch (err) {
      setError(errorText(err));
    }
  };

  if (phrase) {
    return (
      <section className="phrase-reminder phrase-reminder-open subpanel" data-testid="phrase-reminder">
        <PhraseScreen phrase={phrase} title="Save your recovery phrase" doneLabel="I saved it" check onDone={() => void done()} />
        {error ? <Notice kind="error">{error}</Notice> : null}
      </section>
    );
  }

  return (
    <section className="phrase-reminder subpanel" aria-labelledby="phrase-reminder-title" data-testid="phrase-reminder">
      <PhraseIcon className="phrase-reminder-icon" />
      <div>
        <h2 id="phrase-reminder-title" className="phrase-reminder-title">
          Save your recovery phrase
        </h2>
        <p className="small muted">
          24 words that open your vault if you lose your {signIn}. Sigil keeps no copy. This stays here until it is saved.
          {madeWithVault ? null : " A new phrase is made when you open it."}
        </p>
        {error ? <Notice kind="error">{error}</Notice> : null}
      </div>
      <button type="button" className="button button-small" onClick={() => void open()} disabled={busy} data-testid="phrase-reminder-open">
        {busy ? "Making it" : madeWithVault ? "Save it now" : "Make my phrase"}
      </button>
    </section>
  );
}
