"use client";

// Verified from block one: a team claims its token before launch. It names its site, its X account and the
// wallet it will launch from, puts a proof line on its site and signs a message with that wallet. Kept seals the
// pre-claim and watches the wallet; the token it creates is verified the moment it exists.

import { useEffect, useId, useState } from "react";
import { CodeBlock } from "@/components/CodeBlock";
import { keptCall } from "../call";
import { signWithWallet } from "../keptwallet";

interface Preclaim {
  id: string;
  wallet: string;
  website: string;
  xHandle: string;
  proofToken: string;
  message: string;
  state: "proving" | "waiting" | "matched" | "expired";
  checks: { file: { ok: boolean; detail: string }; signature: { ok: boolean; detail: string } } | null;
  token: string | null;
  createdAt: string;
  expiresAt: number;
}

const STORE = "sigil-kept-preclaim";
const STATE: Record<Preclaim["state"], string> = {
  proving: "Waiting for your proof",
  waiting: "Pre-claimed. Kept is watching your launch wallet",
  matched: "Launched and verified",
  expired: "Expired before a launch",
};

export function PrelaunchFlow() {
  const uid = useId();
  const [website, setWebsite] = useState("");
  const [x, setX] = useState("");
  const [wallet, setWallet] = useState("");
  const [pre, setPre] = useState<Preclaim | null>(null);
  const [fileUrl, setFileUrl] = useState("");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let id = "";
    try {
      id = localStorage.getItem(STORE) ?? "";
    } catch {
      id = "";
    }
    if (!id) return;
    keptCall<{ preclaim: Preclaim; fileUrl: string }>(`/api/kept/preclaims/${id}`)
      .then((r) => {
        setPre(r.preclaim);
        setFileUrl(r.fileUrl);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (pre?.state !== "waiting") return;
    const t = setInterval(() => {
      keptCall<{ preclaim: Preclaim }>(`/api/kept/preclaims/${pre.id}`)
        .then((r) => setPre(r.preclaim))
        .catch(() => undefined);
    }, 15_000);
    return () => clearInterval(t);
  }, [pre?.state, pre?.id]);

  async function start(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const r = await keptCall<{ preclaim: Preclaim; key: string; fileUrl: string }>("/api/kept/preclaims", { body: { website, x, wallet } });
      setPre(r.preclaim);
      setKey(r.key);
      setFileUrl(r.fileUrl);
      try {
        localStorage.setItem(STORE, r.preclaim.id);
      } catch {
        /* the page then forgets on reload */
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function signAndCheck() {
    if (!pre) return;
    setBusy(true);
    setError("");
    try {
      const { address, signature } = await signWithWallet(pre.message);
      if (address !== pre.wallet) throw new Error(`Your wallet is ${address.slice(0, 6)}...${address.slice(-4)}; the launch wallet you named is ${pre.wallet.slice(0, 6)}...${pre.wallet.slice(-4)}. Switch accounts and sign again.`);
      const r = await keptCall<{ preclaim: Preclaim }>(`/api/kept/preclaims/${pre.id}/confirm`, { body: { signature } });
      setPre(r.preclaim);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!pre) {
    return (
      <form className="kept-claim-form" onSubmit={start}>
        <div className="field">
          <label className="field-label" htmlFor={`${uid}-site`}>
            Your website
          </label>
          <input id={`${uid}-site`} className="input" value={website} onChange={(e) => setWebsite(e.target.value)} placeholder="https://example.com" required />
        </div>
        <div className="field">
          <label className="field-label" htmlFor={`${uid}-x`}>
            Your X account
          </label>
          <input id={`${uid}-x`} className="input" value={x} onChange={(e) => setX(e.target.value)} placeholder="@yourproject" required />
        </div>
        <div className="field">
          <label className="field-label" htmlFor={`${uid}-w`}>
            The wallet you will launch from
          </label>
          <input id={`${uid}-w`} className="input mono" value={wallet} onChange={(e) => setWallet(e.target.value)} placeholder="0x" spellCheck={false} autoComplete="off" required />
          <p className="field-hint">The wallet that sends the transaction creating your token, on a launchpad or by deploying it yourself.</p>
        </div>
        <div className="form-actions">
          <button type="submit" className="button button-primary" disabled={busy}>
            {busy ? "Starting" : "Pre-claim"}
          </button>
        </div>
        {error ? (
          <p className="notice notice-error" role="alert">
            <span>{error}</span>
          </p>
        ) : null}
      </form>
    );
  }

  return (
    <div className="kept-claimed">
      <div className="kept-claim-status">
        <p className="eyebrow">Pre-claim for {pre.website.replace(/^https:\/\//, "")}</p>
        <p className="kept-claim-state" data-state={pre.state === "matched" ? "approved" : pre.state === "expired" ? "rejected" : "proving"}>
          {STATE[pre.state]}
        </p>
        {pre.state === "matched" && pre.token ? (
          <p>
            <a href={`/kept/${pre.token}`}>See your token&apos;s page</a>. Your claim key opens your team tools.
          </p>
        ) : null}
        {pre.state === "waiting" ? <p className="muted">Launch from {pre.wallet.slice(0, 6)}...{pre.wallet.slice(-4)} within 30 days. The token is verified the moment Kept sees the transaction that creates it, usually within seconds.</p> : null}
      </div>
      {key ? (
        <div className="kept-claim-key">
          <CodeBlock code={key} label="Your claim key. Keep it: it is shown only now, and opens your team tools after launch." />
        </div>
      ) : null}
      {pre.state === "proving" ? (
        <div className="kept-proof">
          <h2 className="kept-subtitle">1. Put this file on your site</h2>
          <p className="muted">Create the file below with this line on its own. Your token does not exist yet, so nothing else goes on your site for now.</p>
          <CodeBlock code={pre.proofToken} label={fileUrl} />
          <h2 className="kept-subtitle">2. Sign with your launch wallet</h2>
          <p className="muted">Signing costs nothing and sends nothing. It proves the launch wallet is yours.</p>
          <CodeBlock code={pre.message} label="The message you sign" />
          <div className="form-actions">
            <button type="button" className="button button-primary" onClick={signAndCheck} disabled={busy}>
              {busy ? "Waiting for your wallet" : "Sign and check"}
            </button>
          </div>
          {error ? (
            <p className="notice notice-error" role="alert">
              <span>{error}</span>
            </p>
          ) : null}
          {pre.checks ? (
            <ul className="kept-checks">
              <li data-ok={pre.checks.file.ok ? "true" : "false"}>
                <span className="kept-check-name">The file</span>
                <span>{pre.checks.file.detail}</span>
              </li>
              <li data-ok={pre.checks.signature.ok ? "true" : "false"}>
                <span className="kept-check-name">The signature</span>
                <span>{pre.checks.signature.detail}</span>
              </li>
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
