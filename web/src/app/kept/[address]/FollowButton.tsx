"use client";

// Follow a verified token: this browser gets a notification when the team posts an update, a team wallet sends
// tokens out, or a promise breaks. No account: the server keeps only the browser's push address for this token.

import { useEffect, useState } from "react";
import { keptCall } from "../call";

const STORE = "sigil-kept-follows";

function followed(): string[] {
  try {
    return JSON.parse(localStorage.getItem(STORE) ?? "[]");
  } catch {
    return [];
  }
}
function remember(list: string[]) {
  try {
    localStorage.setItem(STORE, JSON.stringify(list));
  } catch {
    /* the button then forgets on reload; the server still sends */
  }
}

function keyBytes(b64: string): Uint8Array<ArrayBuffer> {
  const s = atob(b64.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64.length + 3) % 4));
  const out = new Uint8Array(new ArrayBuffer(s.length));
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function subscription(): Promise<PushSubscription> {
  const reg = (await navigator.serviceWorker.getRegistration("/")) ?? (await navigator.serviceWorker.register("/sw.js", { scope: "/" }));
  await navigator.serviceWorker.ready;
  const existing = await reg.pushManager.getSubscription();
  if (existing) return existing;
  const { publicKey } = await keptCall<{ publicKey: string }>("/api/kept/push-key");
  return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
}

export function FollowButton({ address, symbol }: { address: string; symbol: string }) {
  const [state, setState] = useState<"loading" | "off" | "on" | "unsupported" | "blocked">("loading");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    // What this browser can do is known only here, after the page has loaded.
    void Promise.resolve().then(() => {
      const ok = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
      if (!ok) setState("unsupported");
      else if (Notification.permission === "denied") setState("blocked");
      else setState(followed().includes(address) ? "on" : "off");
    });
  }, [address]);

  async function toggle() {
    setBusy(true);
    setError("");
    try {
      if (state === "on") {
        const reg = await navigator.serviceWorker.getRegistration("/");
        const sub = await reg?.pushManager.getSubscription();
        if (sub) await keptCall("/api/kept/unfollow", { body: { address, endpoint: sub.endpoint } });
        remember(followed().filter((a) => a !== address));
        setState("off");
        return;
      }
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setState(permission === "denied" ? "blocked" : "off");
        return;
      }
      const sub = (await subscription()).toJSON();
      await keptCall("/api/kept/follow", { body: { address, subscription: { endpoint: sub.endpoint, keys: sub.keys } } });
      remember([...new Set([...followed(), address])]);
      setState("on");
    } catch (err) {
      setError((err as Error).message || "This browser could not turn notifications on.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="kept-follow">
      {state === "unsupported" ? (
        <p className="small muted">This browser cannot show notifications. On an iPhone, add Sigil to your Home Screen first, then follow from there.</p>
      ) : state === "blocked" ? (
        <p className="small muted">Notifications are blocked for this site. Allow them in your browser&apos;s settings to follow {symbol}.</p>
      ) : (
        <button type="button" className={`button ${state === "on" ? "button-ghost" : "button-primary"} kept-follow-button`} onClick={() => void toggle()} disabled={busy || state === "loading"} aria-pressed={state === "on"}>
          {state === "on" ? `Following ${symbol}` : `Follow ${symbol}`}
        </button>
      )}
      {error ? (
        <p className="small kept-follow-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
