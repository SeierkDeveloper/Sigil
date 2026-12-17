"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  MAX_INSTRUCTION_COPIES,
  MAX_INSTRUCTION_HEIRS,
  parseVaultCode,
  previewInstructions,
  signingFingerprint,
  vaultFingerprint,
  type InstructionAction,
  type InstructionKept,
  type InstructionOwnerRecord,
  type InstructionPreview,
} from "@sigil/core";
import { CheckIcon, FolderIcon, KeyIcon, LockIcon, MailIcon, PersonIcon, PlusIcon, SealIcon } from "@/components/icons";
import { formatDate, formatDateTime, plural } from "@/lib/format";
import * as instructions from "../instructionOps";
import { errorText, useVault } from "../context";
import { Empty, Fingerprint, Notice } from "../ui";

interface DraftPerson {
  label: string;
  publicKey: string;
}

function list(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

const memories = (n: number) => plural(n, "memory", "memories");

export function InstructionsTab() {
  const { api, vault, data, update, goTo } = useVault();
  const state = data.instructions;
  const mine = state.mine;
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [writing, setWriting] = useState(false);
  const top = useRef<HTMLDivElement>(null);

  // Fresh from the node whenever the tab opens: a set may have been carried out since the vault was unlocked.
  useEffect(() => {
    let alive = true;
    instructions
      .loadInstructions(api, vault)
      .then((next) => alive && update((d) => ({ ...d, instructions: next })))
      .catch((err) => alive && setError(errorText(err)));
    return () => {
      alive = false;
    };
  }, [api, vault, update]);

  const hasPlan = !!data.legacy.plan;
  const waiting = mine?.server.state === "waiting";

  return (
    <div className="legacy capsules instructions" ref={top}>
      <div className="panel-header">
        <h2 className="panel-title">Last instructions</h2>
        <p className="small muted">What is deleted, what is kept and what is passed on once your legacy plan is released. Signed by your vault, carried out by the node.</p>
      </div>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {message ? <Notice kind="success">{message}</Notice> : null}

      {state.forMe.length ? (
        <section className="capsule-section" aria-labelledby="instructions-forme-title">
          <h3 id="instructions-forme-title" className="settings-heading">
            Passed on to you <span className="small faint">{state.forMe.length}</span>
          </h3>
          <ul className="capsule-list">
            {state.forMe.map((h) => (
              <HandoverCard key={h.setId} h={h} />
            ))}
          </ul>
        </section>
      ) : null}

      {mine && !waiting ? (
        <CarriedCard
          onCleared={(next) => {
            update((d) => ({ ...d, instructions: next }));
            setMessage("The set was cleared. You can write a new one.");
          }}
        />
      ) : !hasPlan && !mine ? (
        <Empty
          icon={<SealIcon />}
          title="Your last instructions wait for your legacy plan"
          action={
            <button type="button" className="button button-primary" onClick={() => goTo("legacy")}>
              Make a legacy plan
            </button>
          }
        >
          They are carried out when your legacy plan is released: after the whole period you set without a sign of you, once enough of your trusted people combine their shares. Make that plan first, then decide here what
          is deleted, what is kept and what is passed on.
        </Empty>
      ) : writing || !mine ? (
        <Editor
          first={!mine}
          onCancel={mine ? () => setWriting(false) : undefined}
          onSigned={(next, text) => {
            update((d) => ({ ...d, instructions: next }));
            setWriting(false);
            setMessage(text);
            if (top.current && top.current.getBoundingClientRect().top < 0) top.current.scrollIntoView({ block: "start" });
          }}
        />
      ) : (
        <SignedCard
          hasPlan={hasPlan}
          onChange={() => {
            setMessage(null);
            setWriting(true);
          }}
          onRevoked={(next) => {
            update((d) => ({ ...d, instructions: next }));
            setMessage("Your last instructions were taken back. Nothing of them will happen.");
          }}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- what will happen

function PreviewBlocks({ p, tense }: { p: InstructionPreview; tense: "will" | "was" }) {
  const nothing = p.deletedFolders.length + p.deletedMemories.length + p.passed.length + p.keptFolders.length + p.keptMemories.length === 0;
  if (nothing) return <p className="small faint">Nothing is decided yet. Whatever you do not decide about is kept as it is.</p>;
  return (
    <div className="instruction-preview-grid">
      <div className="instruction-block" data-action="delete" data-testid="instruction-deleted">
        <p className="eyebrow">Deleted</p>
        {p.deletedFolders.length + p.deletedMemories.length === 0 ? <p className="small faint">Nothing.</p> : null}
        <ul>
          {p.deletedFolders.map((f) => (
            <li key={f.id}>
              <strong>{f.name}</strong>
              <span className="small muted">
                {memories(f.memories)}
                {f.destroyed ? ", the folder and its key" : f.spared ? `, ${f.spared} kept` : ", the folder stays empty"}
              </span>
            </li>
          ))}
          {p.deletedMemories.map((m) => (
            <li key={m.id}>
              <strong>{m.title || "Untitled"}</strong>
              <span className="small muted">one memory in {m.folder}</span>
            </li>
          ))}
        </ul>
        {p.memoriesDeleted ? <p className="small faint">{memories(p.memoriesDeleted)} in all. Deleting cannot be undone.</p> : null}
      </div>
      <div className="instruction-block" data-action="pass" data-testid="instruction-passed">
        <p className="eyebrow">Passed on</p>
        {p.passed.length === 0 ? <p className="small faint">Nothing.</p> : null}
        <ul>
          {p.passed.map((x) => (
            <li key={x.heir.id}>
              <strong>To {x.heir.label}</strong>
              <span className="small muted">
                {[
                  ...x.folders.map((f) => `${f.name} (${memories(f.memories)}${tense === "will" ? " today" : ""})`),
                  ...(x.memories.length ? [`${plural(x.memories.length, "copy", "copies")}: ${list(x.memories.map((m) => m.title || "Untitled"))}`] : []),
                ].join(". ")}
              </span>
            </li>
          ))}
        </ul>
      </div>
      <div className="instruction-block" data-action="keep" data-testid="instruction-kept">
        <p className="eyebrow">Kept</p>
        <ul>
          {p.keptFolders.map((f) => (
            <li key={f.id}>
              <strong>{f.name}</strong>
              <span className="small muted">{memories(f.memories)}, sealed as they are</span>
            </li>
          ))}
          {p.keptMemories.map((m) => (
            <li key={m.id}>
              <strong>{m.title || "Untitled"}</strong>
              <span className="small muted">one memory in {m.folder}</span>
            </li>
          ))}
        </ul>
        <p className="small faint">{p.untouched ? `${plural(p.untouched, "folder")} you did not decide about ${p.untouched === 1 ? "is" : "are"} kept too.` : "Every folder has a decision."}</p>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- writing the set

/** People this vault already named by vault code: in the set, in capsules and in the legacy plan. */
function useKnownPeople(): DraftPerson[] {
  const { data } = useVault();
  return useMemo(() => {
    const seen = new Map<string, string>();
    for (const h of data.instructions.mine?.record?.heirs ?? []) seen.set(h.publicKey, h.label);
    for (const p of data.legacy.record?.people ?? []) if (p.publicKey && !seen.has(p.publicKey)) seen.set(p.publicKey, p.label);
    for (const c of data.capsules.mine) for (const p of c.record?.recipients ?? []) if (!p.self && !seen.has(p.publicKey)) seen.set(p.publicKey, p.label);
    seen.delete(data.boxPublic ?? "");
    return [...seen].map(([publicKey, label]) => ({ label, publicKey }));
  }, [data.instructions.mine, data.legacy.record, data.capsules.mine, data.boxPublic]);
}

function AddPerson({ existing, onAdd }: { existing: DraftPerson[]; onAdd(p: DraftPerson): void }) {
  const { data } = useVault();
  const known = useKnownPeople().filter((k) => !existing.some((p) => p.publicKey === k.publicKey));
  const [label, setLabel] = useState("");
  const [code, setCode] = useState("");
  let key: string | null = null;
  let codeError: string | null = null;
  if (code.trim()) {
    try {
      key = parseVaultCode(code);
      if (key === data.boxPublic) codeError = "That is the code of this vault. What you keep needs no hand-over.";
      else if (existing.some((p) => p.publicKey === key)) codeError = "That vault is already in the list.";
    } catch (err) {
      codeError = errorText(err);
    }
  }
  const ready = !!label.trim() && !!key && !codeError;
  return (
    <div className="subpanel legacy-add capsule-add" role="group" aria-label="Add a person to pass things on to">
      {known.length ? (
        <div className="capsule-known" data-testid="instruction-known">
          <span className="small muted">People you named before</span>
          {known.slice(0, 8).map((k) => (
            <button key={k.publicKey} type="button" className="button button-small" onClick={() => onAdd(k)} title={`Vault ${vaultFingerprint(k.publicKey)}`}>
              <PersonIcon /> {k.label}
            </button>
          ))}
        </div>
      ) : null}
      <div className="capsule-add-grid">
        <div className="field">
          <label className="field-label" htmlFor="instruction-add-label">
            What you call them
          </label>
          <input id="instruction-add-label" className="input" value={label} maxLength={80} onChange={(e) => setLabel(e.target.value)} placeholder="For example Mia" />
        </div>
        <div className="field">
          <label className="field-label" htmlFor="instruction-add-code">
            Their vault code
          </label>
          <input id="instruction-add-code" className="input mono" value={code} onChange={(e) => setCode(e.target.value)} placeholder="sigil_vault." autoComplete="off" spellCheck={false} />
          {codeError ? <span className="field-error">{codeError}</span> : null}
          {key && !codeError ? (
            <span className="field-hint">
              Fingerprint <Fingerprint value={vaultFingerprint(key)} />
            </span>
          ) : (
            <span className="field-hint">They find it under Folders, Your vault code. Compare the fingerprint with them.</span>
          )}
        </div>
      </div>
      <button
        type="button"
        className="button button-small"
        disabled={!ready}
        onClick={() => {
          if (!ready) return;
          onAdd({ label: label.trim(), publicKey: key! });
          setLabel("");
          setCode("");
        }}
      >
        <PlusIcon /> {label.trim() ? `Add ${label.trim()}` : "Add to the list"}
      </button>
    </div>
  );
}

const CHOICES: { action: InstructionAction; label: string }[] = [
  { action: "keep", label: "Keep" },
  { action: "delete", label: "Delete" },
  { action: "pass", label: "Pass on" },
];

function PassTo({ people, to, onChange, about }: { people: DraftPerson[]; to: string[]; onChange(to: string[]): void; about: string }) {
  if (people.length === 0) return <p className="small faint instruction-to">Add a person under People first, then choose them here.</p>;
  return (
    <div className="instruction-to" role="group" aria-label={`Pass ${about} on to`}>
      <span className="small muted">To</span>
      {people.map((p) => (
        <label key={p.publicKey} className="checkbox">
          <input type="checkbox" checked={to.includes(p.publicKey)} onChange={(e) => onChange(e.target.checked ? [...to, p.publicKey] : to.filter((k) => k !== p.publicKey))} />
          <span>{p.label}</span>
        </label>
      ))}
    </div>
  );
}

function Editor({ first, onCancel, onSigned }: { first: boolean; onCancel?: () => void; onSigned(next: instructions.InstructionState, message: string): void }) {
  const { api, vault, data, needBodies } = useVault();
  const record = data.instructions.mine?.record ?? null;
  const [start] = useState(() => (record ? instructions.draftOf(data, record) : null));
  const [owner, setOwner] = useState(start?.owner ?? data.legacy.record?.owner ?? "");
  const [people, setPeople] = useState<DraftPerson[]>(start?.people ?? []);
  const [rules, setRules] = useState<instructions.InstructionDraftRule[]>(start?.rules ?? []);
  const [find, setFind] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const ruleOf = (kind: "folder" | "memory", id: string) => rules.find((r) => r.kind === kind && r.id === id);
  const setRule = (kind: "folder" | "memory", id: string, action: InstructionAction | null, to?: string[]) =>
    setRules((rs) => {
      const rest = rs.filter((r) => !(r.kind === kind && r.id === id));
      if (!action) return rest;
      const before = rs.find((r) => r.kind === kind && r.id === id);
      // With one person in the list, passing on means passing on to them.
      const next = action === "pass" ? (to ?? (before?.action === "pass" ? before.to : people.length === 1 ? [people[0].publicKey] : [])) : [];
      return [...rest, { kind, id, action, to: next }];
    });
  const removePerson = (key: string) => {
    setPeople((ps) => ps.filter((p) => p.publicKey !== key));
    setRules((rs) => rs.map((r) => (r.action === "pass" ? { ...r, to: r.to.filter((k) => k !== key) } : r)));
  };

  const draft: instructions.InstructionDraft = useMemo(() => ({ owner, people, rules }), [owner, people, rules]);
  const preview = useMemo(() => instructions.previewDraft(data, draft), [data, draft]);
  const inFolder = useMemo(() => {
    const map = new Map<string, typeof data.memories>();
    for (const m of data.memories) map.set(m.folderId, [...(map.get(m.folderId) ?? []), m]);
    return map;
  }, [data]);

  const copies = rules.filter((r) => r.kind === "memory" && r.action === "pass");
  const missing = !owner.trim() ? "Say your name" : rules.length === 0 ? "Decide about a folder or memory" : preview.problems.length ? "See what stops it below" : null;

  const sign = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const next = await instructions.signInstructions(api, vault, data, draft);
      const names = next.mine?.record?.heirs.map((h) => h.label) ?? [];
      onSigned(
        next,
        `Signed by your vault and kept by the node${names.length ? `, with a sealed hand-over for ${list(names)}` : ""}. Nothing happens until your legacy plan is released, and you can change or take back the set any time before.`,
      );
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="legacy-editor capsule-editor instruction-editor" onSubmit={sign} aria-label="Last instructions">
      {first ? (
        <div className="legacy-intro">
          <span className="legacy-intro-mark" aria-hidden="true">
            <SealIcon />
          </span>
          <div>
            <p className="legacy-intro-title">Decide what happens to your vault</p>
            <p className="small muted">
              For each folder, or a single memory, choose whether it is deleted, kept or passed on to people you name by vault code. Your vault signs the set. The node carries it out when your legacy plan is released, and
              only what you signed.
            </p>
          </div>
        </div>
      ) : null}

      <div className="field instruction-owner">
        <label className="field-label" htmlFor="instruction-owner">
          Your name, as they will see it
        </label>
        <input id="instruction-owner" className="input" value={owner} maxLength={80} onChange={(e) => setOwner(e.target.value)} placeholder="For example Sam" required />
      </div>

      <h3 className="settings-heading">People you pass things on to</h3>
      <p className="small muted">Only needed if something is passed on. They are told nothing before the day.</p>
      {people.length ? (
        <ul className="capsule-people">
          {people.map((p) => (
            <li key={p.publicKey} data-testid="instruction-person">
              <span className="capsule-person-mark" aria-hidden="true">
                <PersonIcon />
              </span>
              <span className="capsule-person-name">{p.label}</span>
              <Fingerprint value={vaultFingerprint(p.publicKey)} className="small" />
              <button type="button" className="button button-small button-ghost" onClick={() => removePerson(p.publicKey)} aria-label={`Remove ${p.label}`}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {people.length < MAX_INSTRUCTION_HEIRS ? <AddPerson existing={people} onAdd={(p) => setPeople((ps) => [...ps, p])} /> : null}

      <h3 className="settings-heading">Your folders</h3>
      <p className="small muted">A folder you do not decide about is kept as it is. A decision on a single memory wins over the decision on its folder.</p>
      <ul className="instruction-folders">
        {data.folders.map((f) => {
          const rule = ruleOf("folder", f.id);
          const mems = inFolder.get(f.id) ?? [];
          const own = mems.filter((m) => ruleOf("memory", m.id)).length;
          const q = (find[f.id] ?? "").trim().toLowerCase();
          const shown = (q ? mems.filter((m) => m.title.toLowerCase().includes(q)) : mems).slice(0, 60);
          return (
            <li key={f.id} className="instruction-folder" data-action={rule?.action ?? "none"} data-testid="instruction-folder">
              <div className="instruction-folder-head">
                <span className="instruction-folder-name">
                  <FolderIcon /> <strong>{f.name}</strong> <span className="small faint">{memories(mems.length)}</span>
                </span>
                <div className="segmented instruction-choice" role="group" aria-label={`What happens to ${f.name}`}>
                  {CHOICES.map((c) => (
                    <button key={c.action} type="button" aria-pressed={rule?.action === c.action} onClick={() => setRule("folder", f.id, rule?.action === c.action ? null : c.action)}>
                      {c.label}
                    </button>
                  ))}
                </div>
              </div>
              {rule?.action === "pass" ? <PassTo people={people} to={rule.to} about={f.name} onChange={(to) => setRule("folder", f.id, "pass", to)} /> : null}
              {rule?.action === "delete" ? <p className="small faint instruction-line">Every memory in it is deleted from the node, then the folder and every copy of its key the node holds.</p> : null}
              {rule?.action === "pass" ? <p className="small faint instruction-line">They receive the folder&apos;s key and read the folder as it stands on the day, also what you add after signing.</p> : null}
              {mems.length ? (
                <details className="capsule-memories instruction-memories" data-testid="instruction-memories">
                  <summary>
                    Single memories <span className="small faint">{own ? `${own} with a decision of ${own === 1 ? "its" : "their"} own` : "all follow the folder"}</span>
                  </summary>
                  {mems.length > 8 ? (
                    <div className="field">
                      <label className="field-label" htmlFor={`instruction-find-${f.id}`}>
                        Find a memory in {f.name}
                      </label>
                      <input id={`instruction-find-${f.id}`} className="input" value={find[f.id] ?? ""} onChange={(e) => setFind((s) => ({ ...s, [f.id]: e.target.value }))} placeholder="A title" />
                    </div>
                  ) : null}
                  <ul className="instruction-memory-list">
                    {shown.map((m) => {
                      const r = ruleOf("memory", m.id);
                      return (
                        <li key={m.id} data-testid="instruction-memory">
                          <label className="instruction-memory-row">
                            <span className="instruction-memory-title">{m.title || "Untitled"}</span>
                            <select
                              className="select"
                              aria-label={`What happens to ${m.title || "Untitled"}`}
                              value={r?.action ?? ""}
                              onChange={(e) => {
                                const action = (e.target.value || null) as InstructionAction | null;
                                if (action === "pass") needBodies([m.id]);
                                setRule("memory", m.id, action);
                              }}
                            >
                              <option value="">Follows the folder</option>
                              <option value="keep">Keep</option>
                              <option value="delete">Delete</option>
                              <option value="pass" disabled={r?.action !== "pass" && copies.length >= MAX_INSTRUCTION_COPIES * Math.max(1, people.length)}>
                                Pass on a copy
                              </option>
                            </select>
                          </label>
                          {r?.action === "pass" ? <PassTo people={people} to={r.to} about={m.title || "this memory"} onChange={(to) => setRule("memory", m.id, "pass", to)} /> : null}
                        </li>
                      );
                    })}
                  </ul>
                  {mems.length > shown.length ? <p className="small faint">Showing {shown.length} of {mems.length}. Use the search to find the others.</p> : null}
                </details>
              ) : null}
            </li>
          );
        })}
      </ul>

      <section className="instruction-preview subpanel" aria-label="What will happen" data-testid="instruction-preview">
        <h3 className="settings-heading">What will happen</h3>
        <PreviewBlocks p={preview} tense="will" />
        {preview.notes.length ? (
          <ul className="instruction-notes">
            {preview.notes.map((n) => (
              <li key={n} className="small">
                {n}
              </li>
            ))}
          </ul>
        ) : null}
        {preview.problems.map((p) => (
          <Notice key={p} kind="error">
            {p}
          </Notice>
        ))}
      </section>

      <p className="small faint capsule-relies">
        What carries it out: the node, in the moment your legacy plan is released. That takes the whole period you set without a sign of you, and then enough of your trusted people combining their shares. The node checks
        your vault&apos;s signature first and carries out nothing of a set that does not carry it. What is passed on is sealed to each person&apos;s vault key in this browser; the node keeps the box back until then and
        cannot open it. A single memory is passed on as a copy made now, up to {MAX_INSTRUCTION_COPIES} per person.
      </p>
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="form-actions">
        <button type="submit" className="button button-primary" disabled={busy || !!missing}>
          <SealIcon /> {busy ? "Signing" : (missing ?? (first ? "Sign and seal" : "Sign the changes"))}
        </button>
        {onCancel ? (
          <button type="button" className="button button-ghost" onClick={onCancel}>
            Not now
          </button>
        ) : null}
      </div>
      <p className="small faint">Writing, every change, taking it back, and on the day every deletion and every hand-over are written to your read log.</p>
    </form>
  );
}

// ---------------------------------------------------------------- the signed set

function recordPreview(data: ReturnType<typeof useVault>["data"], record: InstructionOwnerRecord): InstructionPreview {
  const legacy = (data.legacy.record?.people ?? []).map((p) => ({ label: p.label, folderIds: p.folderIds }));
  return previewInstructions(record.rules, record.heirs, { folders: data.folders, memories: data.memories }, legacy);
}

function SignedCard({ hasPlan, onChange, onRevoked }: { hasPlan: boolean; onChange(): void; onRevoked(next: instructions.InstructionState): void }) {
  const { api, vault, data } = useVault();
  const mine = data.instructions.mine!;
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const r = mine.record;
  const preview = useMemo(() => (r ? recordPreview(data, r) : null), [data, r]);
  const stale = useMemo(() => (r ? instructions.staleness(data, r) : { gone: [], edited: [] }), [data, r]);

  return (
    <section className="capsule-card subpanel instruction-signed" data-state="locked" data-testid="instruction-set">
      <div className="capsule-head">
        <span className="capsule-mark" aria-hidden="true">
          <SealIcon />
        </span>
        <div className="capsule-head-main">
          <p className="capsule-title">Signed and waiting</p>
          <p className="small muted">
            Signed {formatDateTime(mine.server.updatedAt)}
            {mine.server.epoch > 1 ? `, changed ${plural(mine.server.epoch - 1, "time")}` : ""}. Carried out when your legacy plan is released.
          </p>
        </div>
        <span className="badge" data-testid="instruction-status">
          Waiting
        </span>
      </div>
      {mine.directive ? (
        <p className="small muted instruction-check">
          <CheckIcon /> This browser checked the set the node holds: it carries your vault&apos;s signature. Signing key <Fingerprint value={signingFingerprint(mine.server.signingKey)} className="small" />
        </p>
      ) : (
        <Notice kind="error">The set the node holds does not carry this vault&apos;s signature. The node will not carry it out. Sign it again.</Notice>
      )}
      {!hasPlan ? <Notice kind="error">You have no legacy plan any more, so nothing will carry this set out. Make a plan under Legacy, or take the set back.</Notice> : null}
      {!r ? <Notice kind="error">The set could not be opened with your vault key.</Notice> : null}
      {stale.gone.length ? (
        <Notice kind="error">
          {list(stale.gone.map((x) => `"${x.name}"`))} {stale.gone.length === 1 ? "is" : "are"} no longer in your vault. The node will skip {stale.gone.length === 1 ? "it" : "them"}. Change the set to tidy it.
        </Notice>
      ) : null}
      {stale.edited.length ? (
        <Notice>
          You wrote {list(stale.edited.map((x) => `"${x.name}"`))} again after signing. The copy that is passed on is the earlier text. Sign the set again to pass on the new one.
        </Notice>
      ) : null}
      {preview ? (
        <>
          <PreviewBlocks p={preview} tense="will" />
          {preview.notes.length ? (
            <ul className="instruction-notes">
              {preview.notes.map((n) => (
                <li key={n} className="small">
                  {n}
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="row">
        {asking ? (
          <>
            <button
              type="button"
              className="button button-small button-danger"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setError(null);
                try {
                  onRevoked(await instructions.revokeInstructions(api, vault));
                } catch (err) {
                  setError(errorText(err));
                  setBusy(false);
                }
              }}
            >
              {busy ? "Taking it back" : "Yes, take it back"}
            </button>
            <button type="button" className="button button-small button-ghost" onClick={() => setAsking(false)}>
              Keep it
            </button>
            <span className="small faint">The signed set and every sealed hand-over are deleted from the node.</span>
          </>
        ) : (
          <>
            {r ? (
              <button type="button" className="button button-small" onClick={onChange}>
                Change the set
              </button>
            ) : null}
            <button type="button" className="button button-small button-ghost" onClick={() => setAsking(true)}>
              Take it back
            </button>
          </>
        )}
      </div>
    </section>
  );
}

const OUTCOME: Record<instructions.CarriedOutcome, (n: number) => string> = {
  deleted: () => "deleted",
  destroyed: (n) => `deleted with ${memories(n)}; the folder and its key are gone`,
  emptied: (n) => `${memories(n)} deleted; the folder stays`,
  gone: () => "was no longer in your vault",
  kept: () => "kept, as it was",
  passed: (n) => `passed on to ${plural(n, "person", "people")}`,
};

function CarriedCard({ onCleared }: { onCleared(next: instructions.InstructionState): void }) {
  const { api, vault, data } = useVault();
  const mine = data.instructions.mine!;
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refused = mine.server.state === "refused";
  const name = new Map((mine.record?.rules ?? []).map((r) => [`${r.kind}:${r.id}`, r.name]));
  return (
    <section className="capsule-card subpanel instruction-signed" data-state="unlocked" data-testid="instruction-set">
      <div className="capsule-head">
        <span className="capsule-mark" aria-hidden="true">
          {refused ? <LockIcon /> : <CheckIcon />}
        </span>
        <div className="capsule-head-main">
          <p className="capsule-title">{refused ? "Not carried out" : "Carried out"}</p>
          <p className="small muted">
            {refused
              ? "Your legacy plan was released, but the set the node held did not carry your vault's signature. Nothing of it was done."
              : `Your legacy plan was released and the node carried out your last instructions${mine.server.carriedAt ? ` on ${formatDateTime(mine.server.carriedAt)}` : ""}.`}
          </p>
        </div>
        <span className="badge badge-strong" data-testid="instruction-status">
          {refused ? "Refused" : "Carried out"}
        </span>
      </div>
      {mine.server.result ? (
        <ul className="capsule-steps" aria-label="What was done">
          {mine.server.result.rules.map((x) => (
            <li key={`${x.kind}:${x.id}`} data-done="true" data-testid="instruction-outcome">
              <span>{name.get(`${x.kind}:${x.id}`) || (x.kind === "folder" ? "A folder" : "A memory")}</span>
              <span className="small faint">{OUTCOME[x.outcome](x.count)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {mine.record?.heirs.length && !refused ? (
        <ul className="capsule-steps" aria-label="Who opened their hand-over">
          {mine.record.heirs.map((p) => {
            const s = mine.server.heirs.find((y) => y.id === p.id);
            return (
              <li key={p.id} data-done={s?.openedAt ? "true" : "false"}>
                <span>{p.label}</span>
                <span className="small faint">{s?.openedAt ? `Opened ${formatDateTime(s.openedAt)}` : s?.hasVault ? "Has not opened it yet" : "No vault with this code on this node yet"}</span>
              </li>
            );
          })}
        </ul>
      ) : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="row">
        {asking ? (
          <>
            <button
              type="button"
              className="button button-small button-danger"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setError(null);
                try {
                  onCleared(await instructions.revokeInstructions(api, vault));
                } catch (err) {
                  setError(errorText(err));
                  setBusy(false);
                }
              }}
            >
              {busy ? "Clearing" : "Yes, clear it"}
            </button>
            <button type="button" className="button button-small button-ghost" onClick={() => setAsking(false)}>
              Leave it
            </button>
          </>
        ) : (
          <button type="button" className="button button-small" onClick={() => setAsking(true)}>
            Clear the set
          </button>
        )}
        <span className="small faint">
          {refused ? "Clear it to write a new one." : "What was deleted stays deleted. Clearing ends the reading of folders you passed on; copies already opened stay with the people who opened them."}
        </span>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- what was passed on to this vault

function HandoverCard({ h }: { h: instructions.ServerHandover }) {
  const { api, vault, data, update } = useVault();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [kept, setKept] = useState<InstructionKept | null>(null);
  const [passed, setPassed] = useState<instructions.PassedOn | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const read = async () => {
    if (!data.box) return setError("This vault has no key pair yet. Reload the vault and try again.");
    setBusy(true);
    setError(null);
    try {
      const k = h.openedAt ? await instructions.readKeptHandover(api, vault, h.setId) : await instructions.openHandover(api, vault, data.box, h);
      setKept(k);
      setPassed(await instructions.loadPassedOn(api, k.handover));
      if (!h.openedAt) {
        const next = await instructions.loadInstructions(api, vault);
        update((d) => ({ ...d, instructions: next }));
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const folderName = new Map((passed?.folders ?? []).map((f) => [f.id, f.name]));
  return (
    <li className="capsule-card subpanel" data-state={h.openedAt ? "opened" : "unlocked"} data-testid="handover">
      <div className="capsule-head">
        <span className="capsule-mark" aria-hidden="true">
          {h.openedAt ? <MailIcon /> : <KeyIcon />}
        </span>
        <div className="capsule-head-main">
          <p className="capsule-title">{kept ? `From ${kept.handover.owner}` : "Someone passed something on to you"}</p>
          <p className="small muted">
            Their last instructions were carried out on {formatDate(h.releasedAt)}. {h.openedAt ? `You opened it on ${formatDate(h.openedAt)}.` : "It is sealed to your vault key and opens in this browser."}
          </p>
        </div>
        <span className="badge badge-strong" data-testid="handover-status">
          {h.openedAt ? "Opened" : "Ready to open"}
        </span>
      </div>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {kept && passed ? (
        <div className="capsule-view" data-testid="handover-view">
          {passed.memories.length + passed.copies.length === 0 ? <p className="small faint">Nothing is left to read: the folders passed on to you are empty or no longer there.</p> : null}
          <ul className="list capsule-view-memories">
            {passed.memories.map((m) => (
              <li key={m.id} className="list-row">
                <div className="list-row-main">
                  <button type="button" className="text-button list-row-title" onClick={() => setOpen(open === m.id ? null : m.id)} aria-expanded={open === m.id}>
                    {m.title || "Untitled"}
                  </button>
                  <p className="list-row-meta">
                    {folderName.get(m.folderId)}, written {formatDate(m.editedAt)}
                  </p>
                  {open === m.id ? <p className="legacy-memory-body">{m.body}</p> : null}
                </div>
              </li>
            ))}
            {passed.copies.map((m) => (
              <li key={`copy-${m.id}`} className="list-row">
                <div className="list-row-main">
                  <button type="button" className="text-button list-row-title" onClick={() => setOpen(open === `copy-${m.id}` ? null : `copy-${m.id}`)} aria-expanded={open === `copy-${m.id}`}>
                    {m.title || "Untitled"}
                  </button>
                  <p className="list-row-meta">
                    A copy from {m.folder}
                    {m.writtenAt ? `, written ${formatDate(m.writtenAt)}` : ""}
                  </p>
                  {open === `copy-${m.id}` ? <p className="legacy-memory-body">{m.body}</p> : null}
                </div>
              </li>
            ))}
          </ul>
          <p className="small faint">
            Decrypted in this browser. {passed.folders.length ? `${list(passed.folders.map((f) => f.name))} ${passed.folders.length === 1 ? "is" : "are"} read from ${kept.handover.owner}'s vault as ${passed.folders.length === 1 ? "it stands" : "they stand"}; each reading is written to their read log. ` : ""}
            {passed.copies.length ? "Copies are kept in your vault under your own key." : ""}
          </p>
        </div>
      ) : (
        <div className="row">
          <button type="button" className="button button-small button-primary" disabled={busy} onClick={() => void read()}>
            {busy ? "Opening" : h.openedAt ? "Read it" : "Open it"}
          </button>
          {!h.openedAt ? <span className="small faint">Opening it is written to their read log.</span> : null}
        </div>
      )}
    </li>
  );
}
