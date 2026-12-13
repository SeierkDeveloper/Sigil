"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { createApi } from "./api";
import * as ops from "./ops";
import { Gate, type Created, type GateMode } from "./Gate";
import { ReadySelf } from "./ReadySelf";
import { tokenSymbol } from "@/lib/site";
import { PhraseScreen } from "./PhraseScreen";
import { Dashboard } from "./Dashboard";
import { Consent, type ConsentRequest } from "./Consent";
import { Notice, Spinner } from "./ui";
import { offlineCopy, thisDevice } from "./offline";
import { OfflineVault } from "./OfflineVault";
import { RestoreApp } from "./RestoreApp";
import { RecoverApp } from "./RecoverApp";
import { startGuide } from "./guideOps";
import { passkeysMayFail, type TelegramLaunch } from "@/tg/bridge";

type Phase =
  | { kind: "checking" }
  | { kind: "offline"; copy: boolean }
  | { kind: "offline-copy" }
  | { kind: "gate"; mode: GateMode }
  | { kind: "restore" }
  | { kind: "recover" }
  | { kind: "phrase"; vault: ops.Unlocked; phrase: string; recovered?: { dealtAgain: boolean } }
  | { kind: "open"; vault: ops.Unlocked; fresh?: Fresh };

/** A vault made a moment ago: its recovery phrase, offered inside the vault, and the holder link of the wallet path. */
export type Fresh = Pick<Created, "phrase" | "holder" | "holderTried">;

const GATE_ANCHOR = "make-your-own";

/**
 * The vault page. The vault key lives only in this component's memory: closing
 * or reloading the page locks the vault again. With a consent request it is the
 * Sign in with Sigil window: once open, it asks about one web app instead of
 * showing the dashboard.
 */
export function VaultApp({ consent, restore = false, recover = false, telegram = null }: { consent?: ConsentRequest | null; restore?: boolean; recover?: boolean; telegram?: TelegramLaunch | null } = {}) {
  const api = useMemo(() => createApi(), []);
  const [phase, setPhase] = useState<Phase>({ kind: "checking" });

  // Signed out on a device that keeps a device key: start on sign-in, where that key is offered.
  const firstPhase = useCallback(async (): Promise<Phase> => {
    // Restoring a bundle, or arriving from another node, starts on its own step, signed in or not.
    if (restore) return { kind: "restore" };
    // A new device with no way in starts on recovery through trusted people.
    if (recover) return { kind: "recover" };
    try {
      const s = await api.get<{ signedIn: boolean }>("session");
      if (s.signedIn) return { kind: "gate", mode: "unlock" };
      // Opened from Telegram, the owner most likely has a vault already: start on signing in (creating one is a tap away).
      if (telegram) return { kind: "gate", mode: "signin" };
      return { kind: "gate", mode: (await thisDevice().catch(() => null)) ? "signin" : "create" };
    } catch {
      return { kind: "offline", copy: !!(await offlineCopy().catch(() => null)) };
    }
  }, [api, restore, recover, telegram]);

  const check = useCallback(async () => setPhase(await firstPhase()), [firstPhase]);

  useEffect(() => {
    let alive = true;
    void firstPhase().then((p) => alive && setPhase(p));
    return () => {
      alive = false;
    };
  }, [firstPhase]);

  const signOut = useCallback(async () => {
    try {
      await ops.signOut(api);
    } finally {
      setPhase({ kind: "gate", mode: "signin" });
    }
  }, [api]);

  return (
    <div className="vault" data-phase={phase.kind} data-consent={consent !== undefined ? "true" : undefined}>
      <div className="container">
        {phase.kind === "checking" ? <Spinner label="Checking your session" /> : null}
        {phase.kind === "offline" ? (
          <div className="vault-gate">
            <Notice kind="error">Sigil could not be reached. Check your connection and try again.</Notice>
            <div className="row">
              <button type="button" className="button" onClick={() => void check()}>
                Try again
              </button>
              {phase.copy ? (
                <button type="button" className="button button-primary" onClick={() => setPhase({ kind: "offline-copy" })}>
                  Read the copy on this device
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
        {phase.kind === "offline-copy" ? <OfflineVault onBack={() => void check()} /> : null}
        {phase.kind === "restore" ? (
          <RestoreApp
            api={api}
            onOpened={(vault) => {
              window.history.replaceState(null, "", "/vault#storage");
              setPhase({ kind: "open", vault });
            }}
            onBack={() => {
              window.history.replaceState(null, "", "/vault");
              setPhase({ kind: "gate", mode: "signin" });
            }}
          />
        ) : null}
        {phase.kind === "recover" ? (
          <RecoverApp
            api={api}
            onRecovered={(vault, phrase, dealtAgain) => {
              window.history.replaceState(null, "", "/vault");
              setPhase({ kind: "phrase", vault, phrase, recovered: { dealtAgain } });
            }}
            onBack={() => {
              window.history.replaceState(null, "", "/vault");
              setPhase({ kind: "gate", mode: "signin" });
            }}
          />
        ) : null}
        {phase.kind === "gate" ? (
          <div className="onboard" data-ready={phase.mode === "create" && consent === undefined ? "true" : undefined}>
            {phase.mode === "create" && consent === undefined && !telegram ? (
              <ReadySelf
                api={api}
                holderLabel={`Hold ${tokenSymbol() ?? "the token"}? Connect your wallet below`}
                onMake={() => {
                  const gate = document.getElementById(GATE_ANCHOR);
                  gate?.scrollIntoView({ behavior: "smooth", block: "start" });
                  gate?.focus({ preventScroll: true });
                  gate?.setAttribute("data-flash", "true");
                  window.setTimeout(() => gate?.removeAttribute("data-flash"), 1200);
                }}
              />
            ) : null}
            <Gate
              api={api}
              mode={phase.mode}
              anchorId={phase.mode === "create" && consent === undefined ? GATE_ANCHOR : undefined}
              onMode={(mode) => setPhase({ kind: "gate", mode })}
              onCreated={(made) => {
                // Signing in to an app: the phrase comes first, since that window closes after the consent.
                if (consent !== undefined) return setPhase({ kind: "phrase", vault: made.vault, phrase: made.phrase });
                // Otherwise the vault opens at once, on the first step that brings something in; the phrase is offered inside, with a reminder until it is saved.
                const fresh: Fresh = { phrase: made.phrase, holder: made.holder, holderTried: made.holderTried };
                void startGuide(api, made.vault, false)
                  .catch(() => undefined)
                  .finally(() => setPhase({ kind: "open", vault: made.vault, fresh }));
              }}
              onUnlocked={(vault) => setPhase({ kind: "open", vault })}
              onSignOut={() => void signOut()}
              notice={
                telegram
                  ? passkeysMayFail(telegram)
                    ? "You are inside Telegram. Your vault opens here, on this phone, and the server never holds its key. Passkeys may not work inside Telegram on an iPhone or iPad: if yours does not open, use your recovery phrase, or a wallet (it opens this page in your wallet app, outside Telegram)."
                    : "You are inside Telegram. Your vault opens here, on this phone, and the server never holds its key. If a passkey does not work in Telegram, use your recovery phrase or a wallet."
                  : undefined
              }
            />
          </div>
        ) : null}
        {phase.kind === "phrase" ? (
          <div className="vault-gate">
            {phase.recovered ? (
              <Notice kind="success">
                Your vault is open on this device. The recovery phrase from before no longer works: this is the new one.{" "}
                {phase.recovered.dealtAgain
                  ? "The pieces were dealt again to the same people, so the ones just used fit nothing."
                  : "The pieces could not be dealt again just now. Open Recovery in your vault and deal them again."}{" "}
                Under Devices and Settings, remove any passkey, wallet or device you no longer hold.
              </Notice>
            ) : null}
            <PhraseScreen
              phrase={phase.phrase}
              title={phase.recovered ? "Save your new recovery phrase" : "Save your recovery phrase"}
              check
              onDone={() => {
                const vault = phase.vault;
                // A recovered vault opens as it is: its guide was done long ago.
                if (phase.recovered) return setPhase({ kind: "open", vault });
                // The getting-started guide begins here; if its note cannot be saved, the vault opens all the same.
                void startGuide(api, vault, true)
                  .catch(() => undefined)
                  .finally(() => setPhase({ kind: "open", vault }));
              }}
            />
          </div>
        ) : null}
        {phase.kind === "open" && consent !== undefined ? <Consent api={api} vault={phase.vault} request={consent} /> : null}
        {phase.kind === "open" && consent === undefined ? (
          <Dashboard api={api} vault={phase.vault} telegram={telegram} fresh={phase.fresh} onLock={() => setPhase({ kind: "gate", mode: "unlock" })} onSignOut={signOut} onDeleted={() => setPhase({ kind: "gate", mode: "create" })} />
        ) : null}
      </div>
    </div>
  );
}
