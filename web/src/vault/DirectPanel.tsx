"use client";

// Direct sync on the screen: which of the vault's devices are connected right
// now, what waits on this device, the switch, and connecting two devices by
// code when Sigil cannot be reached. Shown in Devices, and in the copy of the
// vault a device opens without the network.

import { useCallback, useEffect, useRef, useState } from "react";
import { DIRECT_LIMITS } from "@sigil/core";
import { CameraIcon, CheckIcon, DeviceIcon, QrIcon, SyncIcon } from "@/components/icons";
import { formatDateTime, plural } from "@/lib/format";
import { errorText } from "./context";
import type { Direct } from "./useDirect";
import type { CodeShown } from "./directNet";
import { CopyButton, Notice } from "./ui";
import { Qr } from "./Qr";
import { Scanner, scannerAvailable } from "./Scanner";

const STATE_TEXT = { connected: "Connected directly", present: "Open now, through Sigil", away: "Not open" } as const;

/** The fragment of /vault/direct#o.<code>, when a code was opened with the phone's own camera. */
function useCodeFragment(): string | null {
  const [fragment] = useState(() => {
    if (typeof window === "undefined") return null;
    return window.location.pathname.endsWith("/vault/direct") && window.location.hash.length > 10 ? window.location.hash : null;
  });
  useEffect(() => {
    if (fragment) window.history.replaceState(null, "", "/vault#devices");
  }, [fragment]);
  return fragment;
}

export function DirectPanel({ direct, titleOf }: { direct: Direct; titleOf(id: string): string | null }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const fragment = useCodeFragment();
  const on = direct.status === "on";
  const others = direct.devices.filter((d) => !d.me);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="subpanel direct-panel" aria-labelledby="direct-title" data-testid="direct-panel" data-status={direct.status} data-connected={direct.connected} data-waiting={direct.waiting.length}>
      <h3 id="direct-title" className="settings-heading">
        <SyncIcon /> Direct sync
      </h3>
      <p className="small muted direct-lead">
        Your own devices exchange changes with each other when they are on the same network. Sigil only introduces them, with a sealed note it cannot read, and the memories do not pass
        through it on this path. On different networks no direct connection comes about, and changes go through Sigil as before.
      </p>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {direct.error ? <Notice kind="error">{direct.error}</Notice> : null}

      {direct.status === "unavailable" ? (
        <Notice>This browser does not keep what a page stores (a private window, or storage is blocked), so nothing can wait here. Changes go through Sigil as before.</Notice>
      ) : direct.status === "other-tab" ? (
        <Notice>Direct sync runs in another tab of this browser. This tab works through Sigil.</Notice>
      ) : (
        <label className="checkbox suggest-toggle">
          <input type="checkbox" data-testid="direct-switch" checked={on} disabled={busy || direct.status === "starting"} onChange={(e) => void run(() => direct.setOn(e.target.checked))} />
          <span>
            Sync directly with my other devices
            <span className="field-hint">
              Each device proves it holds this vault and is still on the list below before anything is exchanged. Turned off, this device connects to no other device; what waits on it
              still goes to Sigil.
            </span>
          </span>
        </label>
      )}
      {direct.status === "removed" ? (
        <Notice>This device was removed from direct sync on another device. It still opens the vault through Sigil. Turn the switch on to put it back on the list.</Notice>
      ) : null}
      {on && !direct.enrolled ? (
        <Notice>
          {direct.nodeReachable === false
            ? "This device is not on the vault's list yet, and Sigil cannot be reached to put it there. Other devices let it in once it has reached Sigil one time."
            : "Putting this device on the vault's list."}
        </Notice>
      ) : null}

      {direct.devices.length > 0 ? (
        <ul className="list direct-list" data-testid="direct-devices">
          {direct.devices.map((d) => (
            <li key={d.id} className="list-row direct-row" data-this={d.me ? "true" : "false"} data-state={d.me ? "me" : d.state}>
              <div className="list-row-main">
                <p className="list-row-title">
                  <DeviceIcon /> {d.name}
                  {d.me ? <span className="badge badge-strong">This device</span> : <span className={`badge direct-state direct-state-${d.state}`}>{on ? STATE_TEXT[d.state] : "Direct sync is off here"}</span>}
                </p>
                <p className="list-row-meta">
                  {d.me
                    ? `On the list since ${formatDateTime(d.createdAt)}.`
                    : d.lastExchange
                      ? `Last exchanged directly ${formatDateTime(new Date(d.lastExchange).toISOString())}.`
                      : "Has not exchanged directly with this device yet."}
                </p>
                {removing === d.id ? (
                  <div className="subpanel">
                    <p className="small">
                      {d.me ? "Take this device off the list?" : `Take ${d.name} off the list?`} Your devices stop exchanging with it as soon as they hear of it, from Sigil or from each other.
                      It does not sign the device out: for that, revoke it above or remove its passkey in Settings.
                    </p>
                    <div className="row">
                      <button
                        type="button"
                        className="button button-small button-danger"
                        disabled={busy}
                        onClick={() =>
                          void run(async () => {
                            await direct.removeDevice(d.id);
                            setRemoving(null);
                          })
                        }
                      >
                        {busy ? "Removing" : "Remove"}
                      </button>
                      <button type="button" className="button button-small button-ghost" onClick={() => setRemoving(null)}>
                        Keep it
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
              {removing !== d.id ? (
                <div className="list-row-actions">
                  <button type="button" className="button button-small button-ghost" data-testid={d.me ? "direct-remove-me" : "direct-remove"} onClick={() => setRemoving(d.id)}>
                    Remove
                  </button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {on && direct.enrolled && others.length === 0 ? (
        <p className="small muted">No other device of this vault has direct sync on yet. Open the vault on another device and it joins the list by itself.</p>
      ) : null}
      {direct.notNear ? (
        <p className="small muted" data-testid="direct-not-near">
          Another device is open, but no direct connection came about. They are probably on different networks, or the network or a VPN keeps devices apart. Changes go through Sigil.
        </p>
      ) : null}

      <div className="direct-waiting" data-testid="direct-waiting">
        <p className="direct-waiting-line">
          {direct.waiting.length === 0
            ? "Nothing waits on this device."
            : `${plural(direct.waiting.length, "change")} ${direct.waiting.length === 1 ? "waits" : "wait"} on this device, sealed, until Sigil is reached.`}
        </p>
        {direct.waiting.length > 0 ? (
          <ul className="direct-waiting-list">
            {direct.waiting.slice(0, 20).map((w) => (
              <li key={w.memory} data-refused={w.refused ?? undefined}>
                <span className="direct-waiting-what">
                  {w.kind === "delete" ? "Deleted" : "Saved"}: {titleOf(w.memory) ?? (w.kind === "delete" ? "a memory" : "a memory not shown here")}
                </span>
                <span className="direct-waiting-when">{formatDateTime(new Date(w.at).toISOString())}</span>
                {w.refused ? (
                  <span className="direct-waiting-refused">
                    {w.refused === "folder" ? "Sigil did not take it: its folder no longer exists." : "It can no longer be opened: its folder's key changed."}{" "}
                    <button type="button" className="text-button" disabled={busy} onClick={() => void run(() => direct.discardWaiting(w.memory))}>
                      Discard it
                    </button>
                  </span>
                ) : null}
              </li>
            ))}
            {direct.waiting.length > 20 ? <li className="faint">and {plural(direct.waiting.length - 20, "more change")}</li> : null}
          </ul>
        ) : null}
        {direct.kept.length > 0 ? (
          <p className="small muted" data-testid="direct-kept-line">
            {plural(direct.kept.length, "other version")} kept from changes made on two devices at once. Open the memory to see {direct.kept.length === 1 ? "it" : "them"}.
          </p>
        ) : null}
        {direct.olderFromNode > 0 ? (
          <Notice>
            Sigil showed an older version of {plural(direct.olderFromNode, "memory", "memories")} than this device had already seen, and this device no longer held the newer one. The
            older version was not taken as new. If you restored a backup, this is expected.
          </Notice>
        ) : null}
      </div>

      {on ? <ConnectByCode direct={direct} fragment={fragment} /> : null}
    </section>
  );
}

type Step = { kind: "idle" } | { kind: "show"; code: CodeShown } | { kind: "read" } | { kind: "answer"; code: CodeShown; from: string } | { kind: "done"; name: string };

function ConnectByCode({ direct, fragment }: { direct: Direct; fragment: string | null }) {
  const [step, setStep] = useState<Step>({ kind: "idle" });
  const [text, setText] = useState("");
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const followed = useRef(false);
  const minutes = Math.round(DIRECT_LIMITS.introSeconds / 60);

  const fail = (err: unknown) => {
    const code = (err as { code?: string } | null)?.code;
    setError(
      code === "unknown_device"
        ? "The device that made this code is not on this device's list. Both need to have reached Sigil once since direct sync was turned on."
        : code === "removed"
          ? "The device that made this code was removed from direct sync."
          : code === "wrong_kind"
            ? "That is the other kind of code. A device that shows a code needs the answer; a device that reads a code needs the first code."
            : code === "seal" || code === "form" || code === "signature" || code === "too_large"
              ? "That is not a code of this vault."
              : code === "wrong_session" || code === "not_for_me"
                ? "That answer belongs to another code. Show a new code and try again."
                : errorText(err),
    );
  };

  const answer = useCallback(
    async (code: string) => {
      setBusy(true);
      setError(null);
      setScanning(false);
      try {
        const r = await direct.answerCode(code);
        setStep({ kind: "answer", code: r, from: r.from });
        setText("");
        r.opened
          .then(() => setStep({ kind: "done", name: direct.devices.find((d) => d.id === r.from)?.name ?? "The other device" }))
          .catch((err) => {
            setStep({ kind: "idle" });
            fail(err);
          });
      } catch (err) {
        fail(err);
      } finally {
        setBusy(false);
      }
    },
    [direct],
  );

  // A code opened with the camera app is answered at once, when this device is ready for it.
  useEffect(() => {
    if (!fragment || followed.current || direct.status !== "on" || !direct.me) return;
    const t = window.setTimeout(() => {
      if (followed.current) return;
      followed.current = true;
      if (fragment.startsWith("#o.")) void answer(fragment);
      else setError("That is an answer. Scan or paste it on the page that shows the first code.");
    }, 0);
    return () => window.clearTimeout(t);
  }, [fragment, direct.status, direct.me, answer]);

  const finish = async (code: string) => {
    setBusy(true);
    setError(null);
    setScanning(false);
    try {
      setStep({ kind: "done", name: await direct.takeAnswer(code) });
      setText("");
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  const reading = step.kind === "read" || step.kind === "show";
  return (
    <div className="direct-code" data-testid="direct-code" data-step={step.kind}>
      <h4 className="direct-code-title">
        <QrIcon /> Connect by code
      </h4>
      <p className="small muted">
        For when Sigil cannot be reached. One device shows a code, the other reads it and shows its answer. Nothing leaves the two devices. They still need to be on the same network.
      </p>
      {error ? <Notice kind="error">{error}</Notice> : null}

      {step.kind === "idle" ? (
        <div className="row">
          <button
            type="button"
            className="button"
            data-testid="direct-show-code"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try {
                setStep({ kind: "show", code: await direct.showCode() });
              } catch (err) {
                fail(err);
              } finally {
                setBusy(false);
              }
            }}
          >
            <QrIcon /> Show a code
          </button>
          <button type="button" className="button button-ghost" data-testid="direct-read-code" disabled={busy} onClick={() => setStep({ kind: "read" })}>
            Read a code from another device
          </button>
        </div>
      ) : null}

      {step.kind === "show" || step.kind === "answer" ? (
        <div className="pair-show direct-code-show">
          <div className="pair-qr">
            <Qr text={step.code.url} label={step.kind === "show" ? "Code for the other device" : "Answer for the first device"} />
          </div>
          <div className="pair-details">
            <p className="eyebrow">{step.kind === "show" ? "Step 1 of 2: the code" : "Step 2 of 2: the answer"}</p>
            <p className="small">
              {step.kind === "show"
                ? "On the other device, open Devices, choose Read a code from another device, and scan this or paste the text."
                : "On the first device, scan this or paste the text under its code. The two connect as soon as it is read."}
            </p>
            <textarea className="textarea mono direct-code-text" readOnly rows={3} value={step.code.text} data-testid={step.kind === "show" ? "direct-code-text" : "direct-answer-text"} aria-label={step.kind === "show" ? "The code as text" : "The answer as text"} onFocus={(e) => e.currentTarget.select()} />
            <div className="row">
              <CopyButton text={step.code.text} label={step.kind === "show" ? "Copy the code" : "Copy the answer"} />
              <span className="small faint">Good for {minutes} minutes.</span>
            </div>
          </div>
        </div>
      ) : null}

      {reading ? (
        <form
          className="direct-code-form"
          aria-label={step.kind === "show" ? "The other device's answer" : "A code from another device"}
          onSubmit={(e) => {
            e.preventDefault();
            void (step.kind === "show" ? finish(text) : answer(text));
          }}
        >
          {scanning ? <Scanner onFound={(found) => void (step.kind === "show" ? finish(found) : answer(found))} onClose={() => setScanning(false)} /> : null}
          <div className="field">
            <label className="field-label" htmlFor="direct-code-input">
              {step.kind === "show" ? "The other device's answer" : "The code the other device shows"}
            </label>
            <textarea id="direct-code-input" className="textarea mono direct-code-text" rows={3} value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" spellCheck={false} data-testid="direct-code-input" />
          </div>
          <div className="row">
            <button type="submit" className="button button-primary" disabled={busy || text.trim().length < 20} data-testid="direct-code-go">
              {busy ? "Connecting" : step.kind === "show" ? "Connect" : "Make the answer"}
            </button>
            {!scanning && scannerAvailable() ? (
              <button type="button" className="button" onClick={() => setScanning(true)}>
                <CameraIcon /> Scan it
              </button>
            ) : null}
            <button
              type="button"
              className="button button-ghost"
              onClick={() => {
                direct.cancelCode();
                setStep({ kind: "idle" });
                setText("");
                setError(null);
                setScanning(false);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : null}

      {step.kind === "answer" ? (
        <div className="row">
          <span className="small muted" role="status">
            Waiting for the first device to read the answer.
          </span>
          <button type="button" className="button button-small button-ghost" onClick={() => setStep({ kind: "idle" })}>
            Close
          </button>
        </div>
      ) : null}

      {step.kind === "done" ? (
        <div className="row" data-testid="direct-code-done">
          <span className="small" role="status">
            <CheckIcon /> Connected directly to {step.name}.
          </span>
          <button type="button" className="button button-small button-ghost" onClick={() => setStep({ kind: "idle" })}>
            Done
          </button>
        </div>
      ) : null}
    </div>
  );
}
