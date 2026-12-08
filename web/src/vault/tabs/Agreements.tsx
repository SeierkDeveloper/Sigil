"use client";

import { useEffect, useState } from "react";
import { parseVaultCode, vaultFingerprint } from "@sigil/core";
import { AgreementIcon, ImportIcon } from "@/components/icons";
import { formatDateTime } from "@/lib/format";
import * as ag from "../agreementOps";
import * as rep from "../reputationOps";
import { clearAgreement, peekAgreement } from "../actingOps";
import { errorText, useVault } from "../context";
import { download, Empty, Fingerprint, Notice, PlateHead } from "../ui";

const STATE_WORD: Record<ag.AgreementState, string> = { proposed: "Waiting for a signature", signed: "Signed by both", declined: "Declined", withdrawn: "Withdrawn" };

/** Sealed agreements: one vault drafts, the other reviews and signs, both sign one hash, and it is sealed in both logs. */
export function AgreementsTab() {
  const { api, vault, data, update } = useVault();
  // An agreed result from Work opens as a new draft with its text.
  const [handed] = useState(() => peekAgreement());
  const [drafting, setDrafting] = useState<ag.AgreementView | "new" | null>(handed ? "new" : null);
  useEffect(() => clearAgreement(), []);

  // While this tab is open, the list is read again now and then, so a signature from the other side shows.
  useEffect(() => {
    let alive = true;
    const t = window.setInterval(() => {
      api
        .get<{ agreements: ag.ServerAgreement[] }>("agreements")
        .then((r) => ag.openAgreements(vault, data.box, r.agreements))
        .then((r) => alive && update((d) => ({ ...d, agreements: r.agreements })))
        .catch(() => undefined);
    }, 4000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [api, vault, data.box, update]);

  return (
    <div className="agreements">
      <div className="panel-header">
        <h2 className="panel-title">Agreements</h2>
        {drafting === null ? (
          <button type="button" className="button button-primary" onClick={() => setDrafting("new")}>
            <AgreementIcon /> Draft an agreement
          </button>
        ) : null}
      </div>
      <p className="small muted">
        Write an agreement and send it to another vault. Its owner reads it in their vault and signs, or declines. Both of you sign the same fingerprint of the text, and once
        signed it goes into both of your hourly seals. Nothing can be changed after signing: a change is an amendment, a new version that points to the old one. The text travels
        sealed to the other vault; Sigil passes it on and cannot read it.
      </p>
      <ReputationPanel />
      {drafting ? <DraftForm amends={drafting === "new" ? null : drafting} initial={drafting === "new" ? handed : null} onDone={() => setDrafting(null)} /> : null}
      {data.agreements.length === 0 && !drafting ? (
        <Empty icon={<AgreementIcon />} title="No agreements yet">
          Ask the other person for their vault code (under Folders, Your vault code), and draft the first one.
        </Empty>
      ) : null}
      {data.agreements.map((a) => (
        <AgreementCard key={a.id} view={a} onAmend={() => setDrafting(a)} />
      ))}
    </div>
  );
}

function DraftForm({ amends, initial, onDone }: { amends: ag.AgreementView | null; initial?: { title: string; text: string } | null; onDone(): void }) {
  const { api, vault, data, reload } = useVault();
  const me = amends?.doc ? amends.doc.parties[amends.role === "from" ? 0 : 1].name : "";
  const [code, setCode] = useState("");
  const [title, setTitle] = useState(amends?.doc?.title ?? initial?.title ?? "");
  const [text, setText] = useState(amends?.doc?.text ?? initial?.text ?? "");
  const [myName, setMyName] = useState(me);
  const [them, setThem] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  let fingerprint: string | null = null;
  let codeError: string | null = null;
  if (!amends && code.trim()) {
    try {
      fingerprint = vaultFingerprint(parseVaultCode(code));
    } catch (err) {
      codeError = errorText(err);
    }
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (amends) await ag.amend(api, vault, data, amends, { title, text });
      else await ag.propose(api, vault, data, { code, title, text, me: myName, them });
      await reload();
      onDone();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="subpanel plate agreement-form" onSubmit={submit} aria-label={amends ? "Amend the agreement" : "Draft an agreement"}>
      <PlateHead
        number="01"
        title={amends ? `Amend: ${amends.doc?.title ?? "agreement"}` : "Draft an agreement"}
        lead={amends ? `Version ${amends.version + 1}. The signed version stays as it is; this one points to it.` : "You sign it as you send it. They sign it once they agree."}
      />
      {error ? <Notice kind="error">{error}</Notice> : null}
      {!amends ? (
        <div className="field">
          <label className="field-label" htmlFor="ag-code">
            Their vault code
          </label>
          <input id="ag-code" className="input mono" value={code} onChange={(e) => setCode(e.target.value)} placeholder="sigil_vault..." autoComplete="off" spellCheck={false} required />
          <span className="field-hint" aria-live="polite">
            {codeError ?? (fingerprint ? "Ask them to read their fingerprint to you; it must match the one below." : "They find it in their vault, under Folders.")}
          </span>
          {fingerprint ? <Fingerprint value={fingerprint} /> : null}
        </div>
      ) : null}
      <div className="field">
        <label className="field-label" htmlFor="ag-title">
          Title
        </label>
        <input id="ag-title" className="input" value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} required />
      </div>
      <div className="field">
        <label className="field-label" htmlFor="ag-text">
          The agreement
        </label>
        <textarea id="ag-text" className="textarea" rows={8} value={text} onChange={(e) => setText(e.target.value)} required />
      </div>
      {!amends ? (
        <div className="grid grid-2">
          <div className="field">
            <label className="field-label" htmlFor="ag-me">
              Your name, as you sign
            </label>
            <input id="ag-me" className="input" value={myName} maxLength={80} onChange={(e) => setMyName(e.target.value)} required />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="ag-them">
              Their name, as they sign
            </label>
            <input id="ag-them" className="input" value={them} maxLength={80} onChange={(e) => setThem(e.target.value)} required />
          </div>
        </div>
      ) : null}
      <div className="form-actions">
        <button type="submit" className="button button-primary" disabled={busy || (!amends && !fingerprint) || !title.trim() || !text.trim()}>
          {busy ? "Signing" : "Sign and send"}
        </button>
        <button type="button" className="button button-ghost" disabled={busy} onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function AgreementCard({ view, onAmend }: { view: ag.AgreementView; onAmend(): void }) {
  const { api, vault, data, reload } = useVault();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const doc = view.doc;
  const me = view.role === "from" ? 0 : 1;
  const peer = doc?.parties[1 - me]?.name || "the other vault";
  const amended = data.agreements.some((x) => x.previous === view.hash && (x.state === "proposed" || x.state === "signed"));
  // A verdict goes on the latest signed version: once an amendment is signed by both, this one only shows the verdicts it already has.
  const superseded = data.agreements.some((x) => x.previous === view.hash && x.state === "signed");
  const judged = !!(view.verdicts?.given || view.verdicts?.received);

  const act = async (name: string, fn: () => Promise<void>, again = true) => {
    setBusy(name);
    setError(null);
    setNote(null);
    try {
      await fn();
      if (again) await reload();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="subpanel plate agreement-card" data-state={view.state} data-role={view.role} data-testid="agreement-card" aria-label={doc?.title ?? "Agreement"}>
      <PlateHead number={`v${view.version}`} title={doc?.title ?? "An agreement that could not be opened"} lead={`With ${peer}. ${view.role === "from" ? "You sent it" : "Sent to you"} ${formatDateTime(view.createdAt)}.`}>
        <span className="plate-state" data-on={view.state === "signed" ? "true" : "false"}>
          {STATE_WORD[view.state]}
        </span>
      </PlateHead>
      {doc ? <p className="agreement-text">{doc.text}</p> : null}
      {doc ? (
        <p className="small faint">
          Parties: {doc.parties[0].name || "first party"} and {doc.parties[1].name || "second party"}. Fingerprint <code className="mono">{view.hash.slice(0, 18)}...</code>
          {view.previous ? ` Amends the version ${view.previous.slice(0, 12)}...` : ""}
          {view.signedAt ? ` Signed ${formatDateTime(view.signedAt)}.` : ""}
        </p>
      ) : null}
      {view.problems.length ? (
        <Notice kind="error">
          {view.problems.join(" ")} {view.state === "proposed" && view.role === "to" ? "Do not sign it." : ""}
        </Notice>
      ) : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      {note ? <Notice>{note}</Notice> : null}
      {view.state === "signed" && (!superseded || judged) ? <VerdictBlock view={view} peer={peer} closed={superseded} /> : null}
      <div className="form-actions">
        {view.role === "to" && view.state === "proposed" ? (
          <>
            <button type="button" className="button button-primary" disabled={!!busy || view.problems.length > 0} onClick={() => void act("sign", () => ag.sign(api, vault, view))}>
              {busy === "sign" ? "Signing" : "Sign it"}
            </button>
            <button type="button" className="button button-ghost" disabled={!!busy} onClick={() => void act("decline", () => ag.decline(api, view.id))}>
              Decline
            </button>
          </>
        ) : null}
        {view.role === "from" && view.state === "proposed" ? (
          <button type="button" className="button button-ghost" disabled={!!busy} onClick={() => void act("withdraw", () => ag.decline(api, view.id))}>
            Withdraw
          </button>
        ) : null}
        {view.state === "signed" ? (
          <>
            <button
              type="button"
              className="button"
              disabled={!!busy}
              onClick={() =>
                void act(
                  "copy",
                  async () => {
                    const copy = await ag.verifiableCopy(api, view);
                    download(`sigil-agreement-${view.hash.slice(2, 10)}-v${view.version}.json`, JSON.stringify(copy, null, 2));
                    if (!copy.seal) setNote("Downloaded. The seal of this hour is not made yet, so the copy says so; download it again after the hour for a complete one.");
                  },
                  false,
                )
              }
            >
              <ImportIcon /> {busy === "copy" ? "Preparing" : "Download a verifiable copy"}
            </button>
            {!amended ? (
              <button type="button" className="button button-ghost" disabled={!!busy} onClick={onAmend}>
                Amend
              </button>
            ) : null}
          </>
        ) : null}
        {view.state !== "proposed" ? (
          <button type="button" className="button button-small button-ghost" disabled={!!busy} onClick={() => void act("remove", () => ag.remove(api, view.id))}>
            Remove from my list
          </button>
        ) : null}
      </div>
    </section>
  );
}

const OUTCOME_WORD = { kept: "kept it", broken: "broke it" } as const;

/** One verdict per side on a signed agreement: kept or broken. Signed on this device, sealed in both logs, never changed. */
function VerdictBlock({ view, peer, closed }: { view: ag.AgreementView; peer: string; closed: boolean }) {
  const { api, vault, reload } = useVault();
  const [asking, setAsking] = useState<"kept" | "broken" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const given = view.verdicts?.given ?? null;
  const received = view.verdicts?.received ?? null;
  const Peer = peer.charAt(0).toUpperCase() + peer.slice(1);

  const give = async (outcome: "kept" | "broken") => {
    setBusy(true);
    setError(null);
    try {
      await rep.giveVerdict(api, vault, view.id, outcome);
      setAsking(null);
      await reload();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="verdict-block" data-testid="verdict-block">
      <p className="small">
        <strong>Your verdict.</strong>{" "}
        {given ? (
          <span data-testid="verdict-given">
            You said {peer} {OUTCOME_WORD[given.outcome]}, sealed {formatDateTime(given.at)}.
          </span>
        ) : closed ? (
          <span className="muted">This version was amended, so your verdict goes on the latest one.</span>
        ) : (
          <span className="muted">Did {peer} keep this agreement? Your verdict goes into both seals and into their reputation, and it cannot be changed.</span>
        )}
      </p>
      {!given && !closed && !asking ? (
        <div className="form-actions">
          <button type="button" className="button" onClick={() => setAsking("kept")}>
            They kept it
          </button>
          <button type="button" className="button button-ghost" onClick={() => setAsking("broken")}>
            They broke it
          </button>
        </div>
      ) : null}
      {!given && !closed && asking ? (
        <div className="form-actions" role="group" aria-label="Confirm the verdict">
          <span className="small">
            Seal &ldquo;{asking === "kept" ? "They kept it" : "They broke it"}&rdquo; for good?
          </span>
          <button type="button" className="button button-primary" disabled={busy} onClick={() => void give(asking)}>
            {busy ? "Sealing" : "Seal my verdict"}
          </button>
          <button type="button" className="button button-ghost" disabled={busy} onClick={() => setAsking(null)}>
            Cancel
          </button>
        </div>
      ) : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      <p className="small faint" data-testid="verdict-received">
        {received ? `${Peer} said you ${OUTCOME_WORD[received.outcome]}, sealed ${formatDateTime(received.at)}.` : closed ? `${Peer} gave no verdict on this version.` : `${Peer} has not given a verdict on you yet.`}
      </p>
    </div>
  );
}

/** This vault's sealed reputation: every verdict about it, as a file it can show on any node. */
function ReputationPanel() {
  const { api, vault, data } = useVault();
  const [state, setState] = useState<rep.ReputationState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const received = data.agreements.filter((a) => a.verdicts?.received).length;

  useEffect(() => {
    let alive = true;
    rep
      .loadReputation(api)
      .then((r) => alive && setState(r))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [api, received]);

  // The name it is shown under: the one this vault signed its latest agreement with.
  const signed = data.agreements.find((a) => a.state === "signed" && a.doc);
  const name = signed?.doc ? signed.doc.parties[signed.role === "from" ? 0 : 1].name : "";

  const save = async () => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const file = await rep.reputationFile(api, vault, name);
      download(`sigil-reputation-${file.subject.slice(0, 8)}.json`, JSON.stringify(file, null, 2));
      const unsealed = file.entries.filter((e) => !e.seal).length;
      if (unsealed) setNote(`Downloaded. ${unsealed === 1 ? "One verdict is" : `${unsealed} verdicts are`} not sealed yet, and the file says so. Download it again after the hour for a complete one.`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const s = state?.summary;
  return (
    <section className="subpanel plate reputation-panel" data-testid="reputation-panel" aria-label="Your sealed reputation">
      <PlateHead number="R" title="Your sealed reputation" lead="Built only from signed agreements and what the other side said: kept or broken. Each verdict is sealed and linked to the one before, so none can be left out." />
      <p className="reputation-figures" data-testid="reputation-figures">
        <span>
          <b className="num">{s ? s.kept : "..."}</b> kept
        </span>
        <span>
          <b className="num">{s ? s.broken : "..."}</b> broken
        </span>
        <span>
          from <b className="num">{s ? s.vaults : "..."}</b> {s?.vaults === 1 ? "vault" : "vaults"}
        </span>
      </p>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {note ? <Notice>{note}</Notice> : null}
      <div className="form-actions">
        <button type="button" className="button" disabled={busy || !s || s.kept + s.broken === 0} onClick={() => void save()}>
          <ImportIcon /> {busy ? "Preparing" : "Download your reputation"}
        </button>
        <span className="small faint">
          {s && s.kept + s.broken === 0
            ? "Nothing to download yet. It starts with the first verdict another vault gives on you."
            : "Anyone checks it on the verify page of any node, without seeing a word of your agreements."}
        </span>
      </div>
    </section>
  );
}
