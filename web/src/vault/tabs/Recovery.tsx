"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { MAX_RECOVERY_PEOPLE, MIN_RECOVERY_PEOPLE, MIN_RECOVERY_THRESHOLD, parseVaultCode, RECOVERY_THRESHOLD, RECOVERY_TOTAL, requestFingerprint, vaultFingerprint } from "@sigil/core";
import { CheckIcon, KeyIcon, PlusIcon, ShieldIcon } from "@/components/icons";
import { formatDate, formatDateTime, plural } from "@/lib/format";
import * as recovery from "../recoveryOps";
import { errorText, useVault } from "../context";
import { CopyButton, Fingerprint, Notice, Spinner } from "../ui";

function originOf(): string {
  return typeof window === "undefined" ? "" : window.location.origin;
}

export function RecoveryTab() {
  const { api, vault, data } = useVault();
  const [state, setState] = useState<recovery.RecoveryState | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setState(await recovery.loadRecovery(api, vault, data.box));
      setError(null);
    } catch (err) {
      setError(errorText(err));
    }
  }, [api, vault, data.box]);

  useEffect(() => {
    let alive = true;
    recovery
      .loadRecovery(api, vault, data.box)
      .then((s) => alive && setState(s))
      .catch((err) => alive && setError(errorText(err)));
    return () => {
      alive = false;
    };
  }, [api, vault, data.box]);

  return (
    <div className="legacy recovery">
      <div className="panel-header">
        <h2 className="panel-title">Recovery</h2>
        <p className="small muted">The people who can bring your vault back together if you lose every way into it, and the vaults you hold a piece for.</p>
      </div>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {!state ? (
        error ? null : (
          <Spinner label="Opening recovery" />
        )
      ) : (
        <>
          <OwnerSection state={state} onState={setState} />
          <HeldSection state={state} onChanged={() => void load()} />
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- the owner's people

function OwnerSection({ state, onState }: { state: recovery.RecoveryState; onState(next: recovery.RecoveryState): void }) {
  const { api, vault, data } = useVault();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [codes, setCodes] = useState<recovery.NewCode[]>([]);
  const [ending, setEnding] = useState(false);

  const act = async (name: string, fn: () => Promise<void>) => {
    setBusy(name);
    setError(null);
    setMessage(null);
    try {
      await fn();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  if (state.plan && state.unreadable) return <Notice kind="error">Your recovery people could not be opened with your vault key.</Notice>;

  if (editing || !state.plan || !state.record) {
    return (
      <Editor
        state={state}
        onCancel={state.plan ? () => setEditing(false) : undefined}
        onDealt={(next, made) => {
          onState(next);
          setCodes(made);
          setEditing(false);
          setMessage(
            made.length
              ? "Dealt. Hand each link and code below to its person yourself. They are shown this once."
              : "Dealt. Each person with a vault can see under Recovery that they hold a piece, and nothing more.",
          );
        }}
      />
    );
  }

  const plan = state.plan;
  const record = state.record;
  const total = record.holders.length;

  return (
    <section className="legacy-plan recovery-plan" aria-labelledby="recovery-plan-title" data-testid="recovery-plan">
      {error ? <Notice kind="error">{error}</Notice> : null}
      {message ? <Notice kind="success">{message}</Notice> : null}

      {codes.length ? (
        <div className="subpanel recovery-codes" data-testid="recovery-codes">
          <h3 className="settings-heading">Hand these over yourself</h3>
          <p className="small muted">
            Each person without a vault needs their link and their code. Give them in person or on a call, not through Sigil. The code is not kept in readable form
            anywhere, so it cannot be shown again; if it is lost, take the person out and add them again.
          </p>
          <ul className="recovery-code-list">
            {codes.map((c) => (
              <li key={c.holderId} data-testid="recovery-code">
                <p className="recovery-code-name">{c.label}</p>
                <div className="legacy-invite-link">
                  <code className="mono small" data-testid="recovery-code-link">
                    {c.link}
                  </code>
                  <CopyButton text={c.link} label="Copy link" />
                </div>
                <div className="legacy-invite-link">
                  <code className="mono" data-testid="recovery-code-value">
                    {c.code}
                  </code>
                  <CopyButton text={c.code} label="Copy code" />
                </div>
              </li>
            ))}
          </ul>
          <button type="button" className="button button-small" onClick={() => setCodes([])}>
            I handed them over
          </button>
        </div>
      ) : null}

      {plan.requests.map((r) => (
        <div key={r.id} className="notice recovery-request" role="status" data-testid="recovery-request">
          <div>
            <p>
              A device asked to recover this vault on {formatDateTime(r.createdAt)}. {r.approved.length} of the {plan.threshold} people needed said yes so far:{" "}
              {r.approved.map((id) => record.holders.find((h) => h.id === id)?.label ?? "someone").join(", ") || "nobody yet"}.
            </p>
            <p className="small">
              Its fingerprint is <Fingerprint value={requestFingerprint(r.publicKey)} />. If this is not you, close it and deal the pieces again.
            </p>
            <div className="row">
              <button
                type="button"
                className="button button-small button-primary"
                disabled={!!busy}
                onClick={() =>
                  void act("cancel", async () => {
                    onState(await recovery.cancelRequest(api, vault, data.box, r.id));
                    setMessage("Closed. What had come back for that request was deleted.");
                  })
                }
              >
                Close this request
              </button>
            </div>
          </div>
        </div>
      ))}

      <div className="legacy-heartbeat recovery-summary">
        <div className="legacy-heartbeat-main">
          <span className="legacy-heartbeat-mark" aria-hidden="true">
            <ShieldIcon />
          </span>
          <div>
            <p className="eyebrow">People needed to bring it back</p>
            <p className="legacy-due" id="recovery-plan-title" data-testid="recovery-shape">
              Any {plan.threshold} of {total}
            </p>
            <p className="small muted">
              Dealt {formatDate(plan.updatedAt)}, for the {ordinal(plan.epoch)} time. {plan.threshold - 1 === 1 ? "One person" : `${plan.threshold - 1} people`} together hold
              nothing that opens your vault, and neither does Sigil.
              {plan.lastOpenedAt ? ` Last used to recover on ${formatDate(plan.lastOpenedAt)}.` : ""}
            </p>
          </div>
        </div>
        <ul className="recovery-people" aria-label="The people who hold a piece">
          {record.holders.map((h) => (
            <li key={h.id} data-testid="recovery-person" data-kind={h.kind}>
              <span className="recovery-person-mark" aria-hidden="true">
                <KeyIcon />
              </span>
              <span className="recovery-person-name">{h.label}</span>
              <span className="small faint">
                {h.kind === "vault" && h.publicKey ? (
                  <>
                    Vault <Fingerprint value={vaultFingerprint(h.publicKey)} />
                  </>
                ) : (
                  "A link and a code"
                )}
              </span>
            </li>
          ))}
        </ul>
        <div className="row">
          <button type="button" className="button button-small button-primary" disabled={!!busy} onClick={() => setEditing(true)}>
            Change the people
          </button>
          <button
            type="button"
            className="button button-small"
            disabled={!!busy}
            onClick={() =>
              void act("again", async () => {
                const next = await recovery.dealAgain(api, vault, data.box, state, originOf());
                if (next) onState(next);
                setMessage("Dealt again with a new secret. Everyone holds a new piece, and the pieces from before fit nothing.");
              })
            }
          >
            {busy === "again" ? "Dealing" : "Deal new pieces to the same people"}
          </button>
          {ending ? (
            <>
              <button
                type="button"
                className="button button-small button-danger"
                disabled={!!busy}
                onClick={() =>
                  void act("end", async () => {
                    onState(await recovery.endRecovery(api, vault, data.box));
                    setEnding(false);
                  })
                }
              >
                Yes, delete every piece
              </button>
              <button type="button" className="button button-small button-ghost" onClick={() => setEnding(false)}>
                Keep it
              </button>
            </>
          ) : (
            <button type="button" className="button button-small button-ghost" disabled={!!busy} onClick={() => setEnding(true)}>
              End recovery through people
            </button>
          )}
        </div>
      </div>
      <p className="small faint">
        To recover, open <span className="mono">{originOf().replace(/^https?:\/\//, "")}/vault/recover</span> on a new device and give the request it shows to {plan.threshold} of
        these people. Every step is written to your read log.
      </p>
    </section>
  );
}

function ordinal(n: number): string {
  const words = ["", "first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth"];
  return words[n] ?? `${n}th`;
}

// ---------------------------------------------------------------- choosing the people

function Editor({ state, onCancel, onDealt }: { state: recovery.RecoveryState; onCancel?: () => void; onDealt(next: recovery.RecoveryState, codes: recovery.NewCode[]): void }) {
  const { api, vault, data } = useVault();
  const record = state.record;
  const [owner, setOwner] = useState(record?.owner ?? data.legacy.record?.owner ?? "");
  const [holders, setHolders] = useState<recovery.DraftHolder[]>(record?.holders ?? []);
  const [chosen, setChosen] = useState<number | null>(record?.threshold ?? null);
  const [adding, setAdding] = useState<"vault" | "code" | null>(record ? null : "vault");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const total = holders.length;
  const threshold = Math.max(MIN_RECOVERY_THRESHOLD, Math.min(chosen ?? recovery.thresholdFor(total), Math.max(MIN_RECOVERY_THRESHOLD, total)));
  const full = total >= MAX_RECOVERY_PEOPLE;
  // People already named in the legacy plan, with a vault, who are not in this list yet.
  const fromLegacy = useMemo(
    () => (data.legacy.record?.people ?? []).filter((p) => p.publicKey && !holders.some((h) => h.publicKey === p.publicKey)),
    [data.legacy.record, holders],
  );

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const made = await recovery.deal(api, vault, data.box, state, { owner, threshold, holders }, originOf());
      onDealt(made.state, made.codes);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="legacy-editor recovery-editor" onSubmit={save} aria-label="Recovery people">
      {!record ? (
        <div className="legacy-intro">
          <span className="legacy-intro-mark" aria-hidden="true">
            <ShieldIcon />
          </span>
          <div>
            <p className="legacy-intro-title">Recovery through people you trust</p>
            <p className="small muted">
              Name {RECOVERY_TOTAL} people. Your browser makes a recovery secret, splits it into {RECOVERY_TOTAL} pieces and seals one to each person. Any {RECOVERY_THRESHOLD} of
              them can bring your vault back on a new device; {RECOVERY_THRESHOLD - 1} of them hold nothing that opens it, and Sigil holds only sealed pieces. Your recovery phrase,
              passkey and wallet go on working as before.
            </p>
          </div>
        </div>
      ) : null}

      <div className="legacy-editor-grid">
        <div className="field">
          <label className="field-label" htmlFor="recovery-owner">
            Your name, as they will see it
          </label>
          <input id="recovery-owner" className="input" value={owner} maxLength={80} onChange={(e) => setOwner(e.target.value)} placeholder="For example Sam" required />
        </div>
        <div className="field">
          <label className="field-label" htmlFor="recovery-threshold">
            People needed to bring it back
          </label>
          <select id="recovery-threshold" className="select" value={threshold} onChange={(e) => setChosen(Number(e.target.value))} disabled={total < MIN_RECOVERY_PEOPLE}>
            {Array.from({ length: Math.max(1, total - 1) }, (_, i) => i + MIN_RECOVERY_THRESHOLD)
              .filter((n) => n <= Math.max(MIN_RECOVERY_THRESHOLD, total))
              .map((n) => (
                <option key={n} value={n}>
                  {n} of {Math.max(total, MIN_RECOVERY_PEOPLE)}
                </option>
              ))}
          </select>
          <p className="field-hint">Three of five unless you choose otherwise. Never one: no single person can bring it back alone.</p>
        </div>
      </div>

      <h3 className="settings-heading">
        Trusted people <span className="small faint">{total} of {RECOVERY_TOTAL}</span>
      </h3>
      {total === 0 ? <p className="small muted">Nobody yet. Add someone by their vault code, or with a link and a code if they have no vault.</p> : null}
      <ul className="legacy-person-list">
        {holders.map((h) => (
          <li key={h.id} className="legacy-person-card subpanel" data-testid="recovery-draft-person">
            <div className="legacy-person-head">
              <div className="field">
                <label className="field-label" htmlFor={`rp-name-${h.id}`}>
                  What you call them
                </label>
                <input id={`rp-name-${h.id}`} className="input" value={h.label} maxLength={80} onChange={(e) => setHolders((hs) => hs.map((x) => (x.id === h.id ? { ...x, label: e.target.value } : x)))} />
              </div>
              <button type="button" className="button button-small button-ghost" onClick={() => setHolders((hs) => hs.filter((x) => x.id !== h.id))}>
                Remove
              </button>
            </div>
            <p className="small faint">
              {h.kind === "vault" && h.publicKey ? (
                <>
                  Vault fingerprint <Fingerprint value={vaultFingerprint(h.publicKey)} />
                </>
              ) : h.codeKey ? (
                "Holds a link and a code from an earlier deal. Both go on working."
              ) : (
                "No vault. A link and a code are made when you deal, for you to hand over."
              )}
            </p>
          </li>
        ))}
      </ul>

      {adding ? <AddHolder kind={adding} existing={holders} onAdd={(h) => setHolders((hs) => [...hs, h])} onClose={() => setAdding(null)} /> : null}
      <div className="row">
        <button type="button" className="button button-small" onClick={() => setAdding("vault")} disabled={full}>
          <PlusIcon /> Add by vault code
        </button>
        <button type="button" className="button button-small" onClick={() => setAdding("code")} disabled={full}>
          <PlusIcon /> Add with a link and a code
        </button>
        {fromLegacy.length ? (
          <button
            type="button"
            className="button button-small button-ghost"
            disabled={full}
            onClick={() => setHolders((hs) => [...hs, ...fromLegacy.slice(0, MAX_RECOVERY_PEOPLE - hs.length).map((p) => recovery.newVaultHolder(p.label, p.publicKey!))])}
          >
            Add the {plural(fromLegacy.length, "person", "people")} in your legacy plan
          </button>
        ) : null}
      </div>

      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="form-actions">
        <button type="submit" className="button button-primary" disabled={busy || total < MIN_RECOVERY_PEOPLE || !owner.trim()}>
          {busy ? "Dealing" : record ? `Deal again, any ${threshold} of ${total}` : total < MIN_RECOVERY_PEOPLE ? `Add at least ${MIN_RECOVERY_PEOPLE} people` : `Deal the pieces, any ${threshold} of ${total}`}
        </button>
        {onCancel ? (
          <button type="button" className="button button-ghost" onClick={onCancel}>
            Keep the people as they are
          </button>
        ) : null}
      </div>
      <p className="small faint">Every deal makes a new recovery secret, so pieces from before fit nothing. A person you remove holds a piece of nothing.</p>
    </form>
  );
}

function AddHolder({ kind, existing, onAdd, onClose }: { kind: "vault" | "code"; existing: recovery.DraftHolder[]; onAdd(h: recovery.DraftHolder): void; onClose(): void }) {
  const { data } = useVault();
  const [label, setLabel] = useState("");
  const [code, setCode] = useState("");
  let key: string | null = null;
  let codeError: string | null = null;
  if (kind === "vault" && code.trim()) {
    try {
      key = parseVaultCode(code);
      if (key === data.boxPublic) codeError = "That is the code of this vault. Use the other person's vault code.";
      else if (existing.some((h) => h.publicKey === key)) codeError = "That vault is already in the list.";
    } catch (err) {
      codeError = errorText(err);
    }
  }
  const ready = !!label.trim() && (kind === "code" || (!!key && !codeError));
  const add = () => {
    if (!ready) return;
    onAdd(kind === "vault" ? recovery.newVaultHolder(label, key!) : recovery.newCodeHolder(label));
    setLabel("");
    setCode("");
  };
  return (
    <div className="subpanel legacy-add" data-kind={kind} role="group" aria-label={kind === "vault" ? "Add by vault code" : "Add with a link and a code"}>
      <p className="small">
        {kind === "vault"
          ? "Ask them for their vault code (Folders, Your vault code) and type it here. Then compare the fingerprint with them."
          : "For someone without a vault. When you deal, a link and a code are made for them. You hand both over yourself; with them they can send their piece back."}
      </p>
      <div className="field">
        <label className="field-label" htmlFor="recovery-add-label">
          What you call them
        </label>
        <input id="recovery-add-label" className="input" value={label} maxLength={80} onChange={(e) => setLabel(e.target.value)} placeholder="For example Ana" />
      </div>
      {kind === "vault" ? (
        <div className="field">
          <label className="field-label" htmlFor="recovery-add-code">
            Their vault code
          </label>
          <input id="recovery-add-code" className="input mono" value={code} onChange={(e) => setCode(e.target.value)} placeholder="sigil_vault." autoComplete="off" spellCheck={false} />
          {codeError ? <span className="field-error">{codeError}</span> : null}
          {key && !codeError ? (
            <span className="field-hint">
              Fingerprint <Fingerprint value={vaultFingerprint(key)} />
            </span>
          ) : null}
        </div>
      ) : null}
      <div className="row">
        <button type="button" className="button button-small button-primary" disabled={!ready} onClick={add}>
          Add to the list
        </button>
        <button type="button" className="button button-small button-ghost" onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- pieces this vault holds for others

function HeldSection({ state, onChanged }: { state: recovery.RecoveryState; onChanged(): void }) {
  if (state.held.length === 0) return null;
  return (
    <section className="recovery-held" aria-labelledby="recovery-held-title">
      <h3 className="settings-heading" id="recovery-held-title">
        Pieces you hold for others
      </h3>
      <p className="small muted">
        Each is one piece of someone&apos;s recovery secret, sealed to your vault. On its own it opens nothing. If they lose their vault they will give you a recovery request;
        make sure it really comes from them before you send your piece.
      </p>
      <ul className="legacy-person-list">
        {state.held.map((h) => (
          <HeldCard key={h.holderId} held={h} onChanged={onChanged} />
        ))}
      </ul>
    </section>
  );
}

export function YesForm({
  owner,
  onSend,
  idPrefix,
}: {
  owner: string;
  idPrefix: string;
  onSend(request: recovery.ReadRequest): Promise<{ approved: number; threshold: number }>;
}) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<{ approved: number; threshold: number } | null>(null);
  let request: recovery.ReadRequest | null = null;
  let codeError: string | null = null;
  if (code.trim()) {
    try {
      request = recovery.readRequestCode(code);
    } catch (err) {
      codeError = errorText(err);
    }
  }
  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!request) return;
    setBusy(true);
    setError(null);
    try {
      setSent(await onSend(request));
      setCode("");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="recovery-yes" onSubmit={send} aria-label={`Help ${owner} recover`}>
      {sent ? (
        <Notice kind="success">
          Sent, sealed to their new device. {sent.approved} of the {sent.threshold} people needed said yes so far.
        </Notice>
      ) : null}
      <div className="field">
        <label className="field-label" htmlFor={`${idPrefix}-request`}>
          The recovery request {owner} gave you
        </label>
        <textarea id={`${idPrefix}-request`} className="textarea mono" rows={2} value={code} onChange={(e) => setCode(e.target.value)} placeholder="sigil_recover." autoComplete="off" spellCheck={false} />
        {codeError ? <span className="field-error">{codeError}</span> : null}
        {request ? (
          <span className="field-hint" data-testid="recovery-yes-fingerprint">
            Its fingerprint is <Fingerprint value={request.fingerprint} />. Ask {owner}, by voice or in person, to read you the fingerprint on their new device. Send only if it is the same.
          </span>
        ) : null}
      </div>
      {error ? <Notice kind="error">{error}</Notice> : null}
      <button type="submit" className="button button-small button-primary" disabled={busy || !request}>
        {busy ? "Sealing and sending" : "The fingerprint is the same, send my piece"}
      </button>
    </form>
  );
}

function HeldCard({ held, onChanged }: { held: recovery.HeldPiece; onChanged(): void }) {
  const { api } = useVault();
  if (!held.piece) {
    return (
      <li className="legacy-person-card subpanel" data-testid="recovery-held">
        <Notice kind="error">A piece dealt to this vault does not open with it. Ask whoever named you to deal the pieces again.</Notice>
      </li>
    );
  }
  const piece = held.piece;
  const answered = held.requests.filter((r) => r.mine).length;
  return (
    <li className="legacy-person-card subpanel" data-testid="recovery-held">
      <p className="recovery-held-name">
        <span className="recovery-person-mark" aria-hidden="true">
          <KeyIcon />
        </span>
        A piece of {piece.owner}&apos;s recovery
      </p>
      <p className="small muted">
        One of {piece.total}. Any {piece.threshold} bring {piece.owner}&apos;s vault back. They call you {piece.label || "a trusted person"}.
      </p>
      {held.requests.length ? (
        <p className="small" data-testid="recovery-held-open">
          <CheckIcon /> {plural(held.requests.length, "request is", "requests are")} open for this vault{answered ? `, and you answered ${answered === held.requests.length ? "" : `${answered} of `}${held.requests.length === 1 ? "it" : "them"}` : ""}.
        </p>
      ) : null}
      <YesForm
        owner={piece.owner}
        idPrefix={`held-${held.holderId}`}
        onSend={async (request) => {
          const r = await recovery.sayYes(api, held, request);
          onChanged();
          return r;
        }}
      />
    </li>
  );
}
