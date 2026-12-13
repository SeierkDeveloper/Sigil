"use client";

import { useEffect, useState } from "react";
import { isValidPhrase } from "@sigil/core";
import { PasskeyIcon, PhraseIcon, WalletIcon, ArrowIcon, PhoneIcon, QrIcon } from "@/components/icons";
import type { Api } from "./api";
import { ApiError } from "./api";
import * as ops from "./ops";
import { browserPasskeys, passkeysAvailable } from "./passkey";
import { connectWallet, listenForWallets, signVaultMessage, WalletRedirect } from "./wallet";
import { errorText } from "./context";
import { Notice } from "./ui";
import { PairNewDevice } from "./PairNewDevice";
import { DeviceRevoked, signInWithDevice } from "./deviceOps";
import { thisDevice } from "./offline";
import { claimHolder, PARTNER_NAME, previewHolder, TIER_NAME, TIERS, type HolderPreview } from "./holderOps";
import { tokenSymbol } from "@/lib/site";

/** A vault just made: the recovery phrase to offer inside it, and the holder link when the wallet path came first. */
export interface Created extends ops.NewVault {
  holder: ops.HolderView | null;
  /** A holder link was tried (the wallet path): with holder null, it did not go through. */
  holderTried: boolean;
}

type Provider = Awaited<ReturnType<typeof connectWallet>>["provider"];
type Preview = HolderPreview & { provider: Provider };

const fmt = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: n < 10 ? 2 : 0 });

export type GateMode = "create" | "signin" | "unlock";

interface Props {
  api: Api;
  mode: GateMode;
  onMode(mode: GateMode): void;
  onCreated(result: Created): void;
  /** Set when the gate sits beside Alex's vault: the id its "Make your own" button jumps to. */
  anchorId?: string;
  onUnlocked(vault: ops.Unlocked): void;
  onSignOut?(): void;
  /** Shown above the ways in: inside Telegram, what may not work there. */
  notice?: React.ReactNode;
}

type Busy = null | "passkey" | "wallet" | "phrase" | "device";

export function Gate({ api, mode, onMode, onCreated, onUnlocked, onSignOut, notice, anchorId }: Props) {
  const [busy, setBusy] = useState<Busy>(null);
  const [step, setStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showPhrase, setShowPhrase] = useState(false);
  const [phrase, setPhrase] = useState("");
  const [pairing, setPairing] = useState(false);
  const [deviceName, setDeviceName] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const symbol = tokenSymbol();

  useEffect(() => listenForWallets(), []);
  useEffect(() => {
    let alive = true;
    thisDevice()
      .then((d) => alive && setDeviceName(d?.name ?? null))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const run = async (which: Exclude<Busy, null>, fn: () => Promise<void>) => {
    setBusy(which);
    setError(null);
    try {
      await fn();
    } catch (err) {
      if (err instanceof WalletRedirect) {
        setStep("Opening this page in your wallet app.");
        return;
      }
      if (err instanceof ApiError && err.code === "unknown_wallet" && mode !== "create") {
        setError("No vault opens with this wallet. Create a vault with it, or sign in another way.");
      } else {
        setError(errorText(err));
      }
      setStep(null);
    } finally {
      setBusy(null);
    }
  };

  const withPasskey = () =>
    run("passkey", async () => {
      if (!passkeysAvailable()) throw new Error("This browser does not support passkeys. Use a wallet, or a recent browser.");
      if (mode === "create") {
        setStep("Create the passkey, then confirm it once more so Sigil can make your vault key.");
        const made = await ops.signUpWithPasskey(api, browserPasskeys);
        onCreated({ ...made, ...(await claim()) });
      } else {
        setStep("Choose your Sigil passkey.");
        onUnlocked(await ops.signInWithPasskey(api, browserPasskeys));
      }
    });

  /** Links the previewed wallet to the vault just made. If that fails, the vault opens all the same and says so. */
  const claim = async (): Promise<Pick<Created, "holder" | "holderTried">> => {
    if (!preview) return { holder: null, holderTried: false };
    setStep("Linking your wallet as a holder.");
    return { holder: await claimHolder(api, preview.proof).catch(() => null), holderTried: true };
  };

  const signIn = async (provider: Provider, address: string) => {
    setStep("Approve the signature in your wallet. It is free and allows no transaction.");
    const sig = await signVaultMessage(provider, address);
    setStep("Opening your vault.");
    onUnlocked(await ops.signInWithWallet(api, address, sig));
  };

  const withWallet = () =>
    run("wallet", async () => {
      setStep("Connect your wallet.");
      const { provider, address } = await connectWallet();
      await signIn(provider, address);
    });

  // The holder path: one signature shows the tier and what it unlocks; the vault is made after that.
  const withHolder = () =>
    run("wallet", async () => {
      setStep("Connect your wallet.");
      const { provider, address } = await connectWallet();
      setStep("Sign one message in your wallet. It proves the wallet is yours, sends nothing and costs nothing.");
      const p = await previewHolder(api, provider, address);
      setPreview({ ...p, provider });
    });

  const makeWithWallet = () =>
    run("wallet", async () => {
      if (!preview) return;
      const { provider, address } = preview;
      setStep("Sign the vault message in your wallet. Your vault key is made from it, on this device.");
      const first = await signVaultMessage(provider, address);
      setStep("Sign it once more, so Sigil can check that your wallet signs the same way every time.");
      const second = await signVaultMessage(provider, address);
      ops.assertStableSignature(first, second);
      setStep("Creating your vault.");
      const made = await ops.signUpWithWallet(api, address, first);
      onCreated({ ...made, ...(await claim()) });
    });

  const withDevice = () =>
    run("device", async () => {
      setStep("Opening your vault with this device's key.");
      try {
        onUnlocked(await signInWithDevice(api));
      } catch (err) {
        if (err instanceof DeviceRevoked) setDeviceName(null);
        throw err;
      }
    });

  const withPhrase = (e: React.FormEvent) => {
    e.preventDefault();
    void run("phrase", async () => {
      if (!isValidPhrase(phrase)) throw new Error("That is not a valid recovery phrase. Check the 24 words and their order.");
      setStep("Opening your vault.");
      onUnlocked(await ops.signInWithPhrase(api, phrase));
      setPhrase("");
    });
  };

  const title = mode === "create" ? (preview ? "Your tier" : "Create your vault") : mode === "unlock" ? "Unlock your vault" : "Sign in to your vault";
  const lead =
    mode === "create"
      ? preview
        ? preview.balance == null
          ? "Your balance could not be read just now. Your vault works the same, and the tier is read again once it is made."
          : "Read from your wallet's balance just now. It is read again every day."
        : "Your vault key is made on this device. Once you are in, you save your recovery phrase."
      : mode === "unlock"
        ? "Your vault locks whenever the page is closed or reloaded. Sign in again to unlock it on this device."
        : "Use the passkey or wallet you created your vault with, or your recovery phrase.";

  if (pairing) return <PairNewDevice api={api} onUnlocked={onUnlocked} onCancel={() => setPairing(false)} />;

  return (
    <section className="vault-gate" aria-labelledby="gate-title" data-mode={mode} id={anchorId} tabIndex={anchorId ? -1 : undefined}>
      {mode !== "unlock" ? (
        <div className="segmented" role="group" aria-label="Create or sign in">
          <button type="button" aria-pressed={mode === "create"} onClick={() => onMode("create")} disabled={!!busy}>
            Create a vault
          </button>
          <button type="button" aria-pressed={mode === "signin"} onClick={() => onMode("signin")} disabled={!!busy}>
            Sign in
          </button>
        </div>
      ) : null}

      <h1 id="gate-title" className="vault-gate-title">
        {title}
      </h1>
      <p className="muted">{lead}</p>
      {notice ? <Notice>{notice}</Notice> : null}

      {error ? <Notice kind="error">{error}</Notice> : null}
      {step && busy ? <Notice>{step}</Notice> : null}

      {mode === "create" && preview ? (
        <HolderPanel
          preview={preview}
          symbol={symbol}
          busy={!!busy}
          onMake={makeWithWallet}
          onPasskey={withPasskey}
          onSignIn={() => void run("wallet", () => signIn(preview.provider, preview.address))}
          onBack={() => setPreview(null)}
        />
      ) : (
      <div className="method-list">
        {mode === "create" ? (
          <button type="button" className="method method-feature" onClick={withHolder} disabled={!!busy} data-testid="method-holder">
            <WalletIcon className="method-icon" />
            <span>
              <span className="method-title">Hold {symbol ?? "the token"}? Connect your wallet</span>
              <span className="method-text">One signature shows your tier and what it unlocks. Any wallet works, with or without the token.</span>
            </span>
            {busy === "wallet" ? <span className="spinner" aria-hidden="true" /> : <ArrowIcon />}
          </button>
        ) : null}
        {deviceName && mode !== "create" ? (
          <button type="button" className="method" onClick={withDevice} disabled={!!busy} data-testid="method-device">
            <PhoneIcon className="method-icon" />
            <span>
              <span className="method-title">Open with this device</span>
              <span className="method-text">The key this browser keeps for &quot;{deviceName}&quot;, added from your other device.</span>
            </span>
            {busy === "device" ? <span className="spinner" aria-hidden="true" /> : <ArrowIcon />}
          </button>
        ) : null}
        <button type="button" className="method" onClick={withPasskey} disabled={!!busy} data-testid="method-passkey">
          <PasskeyIcon className="method-icon" />
          <span>
            <span className="method-title">{mode === "create" ? "Make it with a passkey" : "Use a passkey"}</span>
            <span className="method-text">Face ID, Touch ID, Windows Hello, your phone or a security key.</span>
          </span>
          {busy === "passkey" ? <span className="spinner" aria-hidden="true" /> : <ArrowIcon />}
        </button>
        {mode !== "create" ? (
          <button type="button" className="method" onClick={withWallet} disabled={!!busy} data-testid="method-wallet">
            <WalletIcon className="method-icon" />
            <span>
              <span className="method-title">Use a wallet</span>
              <span className="method-text">A signature, never a transaction. On a phone this opens your wallet app.</span>
            </span>
            {busy === "wallet" ? <span className="spinner" aria-hidden="true" /> : <ArrowIcon />}
          </button>
        ) : null}
        {mode !== "create" ? (
          <button type="button" className="method" onClick={() => setPairing(true)} disabled={!!busy} data-testid="method-pair">
            <QrIcon className="method-icon" />
            <span>
              <span className="method-title">Add this device</span>
              <span className="method-text">Show a code here and scan it with a device where your vault is open.</span>
            </span>
            <ArrowIcon />
          </button>
        ) : null}
        {mode !== "create" ? (
          <button type="button" className="method" onClick={() => setShowPhrase((v) => !v)} disabled={!!busy} aria-expanded={showPhrase} data-testid="method-phrase">
            <PhraseIcon className="method-icon" />
            <span>
              <span className="method-title">Use your recovery phrase</span>
              <span className="method-text">The 24 words you saved when you created the vault.</span>
            </span>
            {busy === "phrase" ? <span className="spinner" aria-hidden="true" /> : <ArrowIcon />}
          </button>
        ) : null}
      </div>
      )}

      {showPhrase && mode !== "create" ? (
        <form className="subpanel" onSubmit={withPhrase}>
          <div className="field">
            <label className="field-label" htmlFor="phrase">
              Recovery phrase
            </label>
            <textarea
              id="phrase"
              className="textarea"
              rows={4}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              value={phrase}
              onChange={(e) => setPhrase(e.target.value)}
              placeholder="24 words, separated by spaces"
            />
            <span className="field-hint">The phrase is turned into keys in this browser. It is never sent.</span>
          </div>
          <button type="submit" className="button button-primary" disabled={!!busy || phrase.trim().split(/\s+/).length < 24}>
            Unlock with phrase
          </button>
        </form>
      ) : null}

      {mode === "unlock" && onSignOut ? (
        <p className="small muted gate-signout">
          Not your vault?{" "}
          <button type="button" className="text-button" onClick={onSignOut}>
            Sign out
          </button>
        </p>
      ) : null}
      {mode === "create" && !preview ? (
        <p className="small muted gate-signout">
          Your vault is already open on another device?{" "}
          <button type="button" className="text-button" onClick={() => setPairing(true)}>
            Add this device
          </button>
        </p>
      ) : null}
      {mode !== "unlock" && !preview ? (
        <p className="small muted gate-signout">
          Have a bundle of your vault, or a move code from another node?{" "}
          <a className="text-button" href="/vault/restore" data-testid="restore-link">
            Restore or move it here
          </a>
        </p>
      ) : null}
      {mode !== "unlock" && !preview ? (
        <p className="small muted gate-signout">
          Lost every way in, and named people you trust?{" "}
          <a className="text-button" href="/vault/recover" data-testid="recover-link">
            Recover through them
          </a>
        </p>
      ) : null}
      {mode === "create" ? (
        <p className="small faint gate-terms">
          By creating a vault you accept the <a href="/terms">terms</a>. Sigil cannot recover a vault if every way into it is lost.
        </p>
      ) : null}
    </section>
  );
}

/** After the one signature: the tier, what it unlocks, and the vault made next with the same wallet. */
function HolderPanel({
  preview,
  symbol,
  busy,
  onMake,
  onPasskey,
  onSignIn,
  onBack,
}: {
  preview: Preview;
  symbol: string | null;
  busy: boolean;
  onMake(): void;
  onPasskey(): void;
  onSignIn(): void;
  onBack(): void;
}) {
  const tier = preview.tier;
  const shown = TIERS.find((t) => t.tier === (tier ?? "bearer"))!;
  const wallet = `${preview.address.slice(0, 6)}...${preview.address.slice(-4)}`;
  return (
    <div className="holder-preview" data-testid="holder-preview" data-tier={tier ?? "none"}>
      <div className="holder-preview-head">
        <span className="holder-preview-wallet">Wallet {wallet}</span>
        <span className="holder-preview-balance" data-testid="holder-balance">
          {preview.balance == null ? "Balance not read just now" : `${fmt(preview.balance)} ${symbol ?? "tokens"}`}
        </span>
      </div>
      <p className="holder-preview-tier" data-testid="holder-tier">
        {tier ? TIER_NAME[tier] : "No tier yet"}
      </p>
      <p className="small muted">
        {tier
          ? preview.partner && PARTNER_NAME[preview.partner]
            ? `Yours with your ${PARTNER_NAME[preview.partner]}, from the moment your vault is made:`
            : "Yours from the moment your vault is made:"
          : preview.balance == null
            ? "Your tier is read again once your vault is made, and every day after. Holding 1,000,000 or more unlocks:"
            : "Tiers start at 1,000,000. Your vault is the same without one. Holding 1,000,000 or more unlocks:"}
      </p>
      <ul className="holder-perks" data-testid="holder-perks">
        {shown.perks.map((p) => (
          <li key={p}>{p}</li>
        ))}
      </ul>
      {preview.hasVault ? (
        <>
          <Notice>This wallet already opens a vault. Sign in with it instead.</Notice>
          <div className="holder-preview-actions">
            <button type="button" className="button button-primary" onClick={onSignIn} disabled={busy}>
              Sign in with this wallet
            </button>
          </div>
        </>
      ) : (
        <>
          {preview.linkedElsewhere ? <p className="small muted">This wallet is linked as a holder to another vault. Unlink it there to bring the perks here.</p> : null}
          <div className="holder-preview-actions">
            <button type="button" className="button button-primary" onClick={onMake} disabled={busy} data-testid="make-with-wallet">
              Make my vault with this wallet
            </button>
            <button type="button" className="text-button" onClick={onPasskey} disabled={busy}>
              Use a passkey instead
            </button>
          </div>
          <p className="small faint">
            Your wallet signs twice more, the same message both times. That makes your vault key on this device. Nothing is sent on chain and nothing is paid.
          </p>
        </>
      )}
      <button type="button" className="text-button small holder-preview-back" onClick={onBack} disabled={busy}>
        Back to the choices
      </button>
    </div>
  );
}
