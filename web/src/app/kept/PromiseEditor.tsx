"use client";

import { useId } from "react";
import { CloseIcon, PlusIcon } from "@/components/icons";

export type Kind = "burn" | "send" | "hold" | "release" | "lock" | "note";

export interface DraftPromise {
  key: string;
  kind: Kind;
  wallet: string;
  amount: string;
  every: "day" | "week";
  asset: string;
  to: string;
  until: string;
  repo: string;
  by: string;
  position: string;
  locker: string;
  lockId: string;
  text: string;
}

export const KINDS: { kind: Kind; label: string; hint: string }[] = [
  { kind: "burn", label: "Burn", hint: "A wallet burns at least an amount of the token every day or week. Checked on the chain." },
  { kind: "send", label: "Payout", hint: "A wallet sends at least an amount of a token to an address or contract every day or week, such as holder payouts. Checked on the chain." },
  { kind: "hold", label: "Holding", hint: "A wallet keeps at least an amount of the token until a date. Its balance is read every hour." },
  { kind: "lock", label: "Locked LP", hint: "Your locked liquidity never goes down. Give the number of your Uniswap v4 position, wherever it is held (any locker, your team, or burned), or a Tidewell locker. Read from the pool itself every hour." },
  { kind: "release", label: "Release", hint: "A GitHub repository publishes a release by a date. Checked on GitHub." },
  { kind: "note", label: "Note", hint: "Anything else, in your words. Shown as said by the team, not checked." },
];

export function newDraft(kind: Kind, repo = ""): DraftPromise {
  return { key: Math.random().toString(36).slice(2), kind, wallet: "", amount: "", every: "week", asset: "", to: "", until: "", repo, by: "", position: "", locker: "", lockId: "", text: "" };
}

/** The promise as the server reads it. */
export function toPayload(d: DraftPromise): Record<string, string> {
  switch (d.kind) {
    case "burn":
      return { kind: "burn", wallet: d.wallet, amount: d.amount, every: d.every };
    case "send":
      return { kind: "send", wallet: d.wallet, amount: d.amount, asset: d.asset, to: d.to, every: d.every };
    case "hold":
      return { kind: "hold", wallet: d.wallet, amount: d.amount, until: d.until };
    case "release":
      return { kind: "release", repo: d.repo, by: d.by };
    case "lock":
      if (d.position.trim()) return { kind: "lock", position: d.position.trim() };
      return d.lockId.trim() ? { kind: "lock", locker: d.locker.trim(), lockId: d.lockId.trim() } : { kind: "lock", locker: d.locker.trim() };
    case "note":
      return { kind: "note", text: d.text };
  }
}

function Row({ d, n, onChange, onRemove }: { d: DraftPromise; n: number; onChange: (d: DraftPromise) => void; onRemove: () => void }) {
  const uid = useId();
  const set = (k: keyof DraftPromise) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => onChange({ ...d, [k]: e.target.value });
  const field = (k: keyof DraftPromise, label: string, opts: { placeholder?: string; type?: string; mono?: boolean; hint?: string; optional?: boolean } = {}) => (
    <div className="field">
      <label className="field-label" htmlFor={`${uid}-${k}`}>
        {label}
      </label>
      <input
        id={`${uid}-${k}`}
        className={opts.mono ? "input mono" : "input"}
        type={opts.type ?? "text"}
        value={String(d[k])}
        placeholder={opts.placeholder}
        onChange={set(k)}
        spellCheck={false}
        autoComplete="off"
        required={!opts.optional}
      />
      {opts.hint ? <p className="field-hint">{opts.hint}</p> : null}
    </div>
  );
  const info = KINDS.find((k) => k.kind === d.kind)!;
  return (
    <li className="kept-draft">
      <div className="kept-draft-head">
        <p className="kept-draft-title">
          Promise {n}, {info.label.toLowerCase()}
        </p>
        <button type="button" className="icon-link" onClick={onRemove} aria-label={`Remove promise ${n}`}>
          <CloseIcon />
        </button>
      </div>
      <p className="field-hint kept-draft-hint">{info.hint}</p>
      <div className="kept-draft-fields">
        {d.kind === "burn" || d.kind === "send" || d.kind === "hold" ? field("wallet", "Wallet", { placeholder: "0x", mono: true }) : null}
        {d.kind === "send" ? field("asset", "Token paid out", { placeholder: "0x", mono: true, hint: "The contract of the token sent, such as WETH or USDG." }) : null}
        {d.kind === "send" ? field("to", "Sent to", { placeholder: "0x", mono: true }) : null}
        {d.kind === "burn" || d.kind === "send" || d.kind === "hold" ? field("amount", "At least", { placeholder: "1000", hint: "In whole tokens, not in the smallest unit." }) : null}
        {d.kind === "burn" || d.kind === "send" ? (
          <div className="field">
            <label className="field-label" htmlFor={`${uid}-every`}>
              Every
            </label>
            <select id={`${uid}-every`} className="select" value={d.every} onChange={set("every")}>
              <option value="day">Day</option>
              <option value="week">Week</option>
            </select>
          </div>
        ) : null}
        {d.kind === "hold" ? field("until", "Until", { type: "date" }) : null}
        {d.kind === "lock" ? field("position", "Uniswap position number", { placeholder: "For example 4439700", mono: true, optional: true, hint: "The number of your Uniswap v4 position NFT. It works wherever the position is held." }) : null}
        {d.kind === "lock" && !d.position.trim() ? field("locker", "Or a Tidewell locker", { placeholder: "0x", mono: true, optional: true, hint: "Instead of a position number: a Tidewell locker contract." }) : null}
        {d.kind === "lock" && !d.position.trim() && d.locker.trim() ? field("lockId", "Lock number", { placeholder: "Only for a shared locker", mono: true, optional: true, hint: "In a locker that holds many projects' locks, such as Tidewell's LP Locker, the number of your lock." }) : null}
        {d.kind === "release" ? field("repo", "GitHub repository", { placeholder: "owner/name", mono: true }) : null}
        {d.kind === "release" ? field("by", "By", { type: "date" }) : null}
        {d.kind === "note" ? (
          <div className="field kept-draft-wide">
            <label className="field-label" htmlFor={`${uid}-text`}>
              The promise
            </label>
            <textarea id={`${uid}-text`} className="textarea" rows={3} maxLength={280} value={d.text} onChange={set("text")} required />
          </div>
        ) : null}
      </div>
    </li>
  );
}

export function PromiseEditor({ drafts, onChange, repo = "" }: { drafts: DraftPromise[]; onChange: (d: DraftPromise[]) => void; repo?: string }) {
  return (
    <div className="kept-editor">
      {drafts.length ? (
        <ol className="kept-drafts">
          {drafts.map((d, i) => (
            <Row key={d.key} d={d} n={i + 1} onChange={(x) => onChange(drafts.map((y) => (y.key === d.key ? x : y)))} onRemove={() => onChange(drafts.filter((y) => y.key !== d.key))} />
          ))}
        </ol>
      ) : null}
      {drafts.length < 10 ? (
        <div className="kept-add" role="group" aria-label="Add a promise">
          <span className="kept-add-label">
            <PlusIcon /> Add a promise
          </span>
          {KINDS.map((k) => (
            <button key={k.kind} type="button" className="button button-small" onClick={() => onChange([...drafts, newDraft(k.kind, repo)])}>
              {k.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
