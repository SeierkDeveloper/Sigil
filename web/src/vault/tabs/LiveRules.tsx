"use client";

// Live memory in the vault: the rules that wake agents, what they did last,
// and the switch that lets an app be told of changes. Rules are written and
// opened on this device; the node keeps their text encrypted.

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  canWrite,
  CHAIN_STOP_TEXT,
  kindsFor,
  LIVE,
  MAX_CHAIN_DEPTH,
  MAX_WAKE_INSTRUCTION,
  MAX_WAKE_NAME,
  orgAccessIn,
  WAKE_DROP_TEXT,
  type ChainStop,
  type WakeDrop,
  type WakeKind,
  type WakeSource,
} from "@sigil/core";
import { PlusIcon, SyncIcon } from "@/components/icons";
import { CodeBlock } from "@/components/CodeBlock";
import { liveCommand } from "@/lib/connector";
import { formatDateTime, plural } from "@/lib/format";
import * as live from "../liveOps";
import type { AgentView } from "../agentOps";
import type { AppView, VaultData } from "../ops";
import { shapeOf } from "../orgOps";
import { errorText, useVault } from "../context";
import { AppMark } from "../marks";
import { Notice } from "../ui";

/** How often an open Agents page asks how the rules are doing, once there are any. */
const REFRESH_MS = 5_000;

export interface Live {
  view: live.LiveView | null;
  error: string | null;
  reload(): Promise<void>;
}

/** The live side of this vault's apps, kept fresh while the page is in view. */
export function useLive(): Live {
  const { api, vault, data, logTick } = useVault();
  const [view, setView] = useState<live.LiveView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const apps = data.apps;
  const turn = useRef(0);
  const reload = useCallback(async () => {
    const mine = ++turn.current;
    try {
      const next = await live.loadLive(api, vault, { apps });
      if (mine !== turn.current) return;
      setView(next);
      setError(null);
    } catch (err) {
      if (mine === turn.current) setError(errorText(err));
    }
  }, [api, vault, apps]);
  useEffect(() => {
    const first = window.setTimeout(() => void reload(), 0);
    return () => window.clearTimeout(first);
  }, [reload, logTick]);
  const busy = !!view?.rules.length;
  useEffect(() => {
    if (!busy) return;
    const t = window.setInterval(() => {
      if (document.visibilityState === "visible") void reload();
    }, REFRESH_MS);
    return () => window.clearInterval(t);
  }, [busy, reload]);
  return { view, error, reload };
}

export function ChangesToggle({ id, checked, onChange }: { id: string; checked: boolean; onChange(on: boolean): void }) {
  return (
    <label className="checkbox suggest-toggle" htmlFor={id}>
      <input id={id} type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        Tell it when something changes
        <span className="field-hint">Only in what it may read, and only that something changed. To read it, it asks as always, and that is in your read log.</span>
      </span>
    </label>
  );
}

export function PauseButton({ app, live: l, onError }: { app: AppView; live: Live; onError(text: string | null): void }) {
  const { api } = useVault();
  const [busy, setBusy] = useState(false);
  const mine = l.view?.apps.find((a) => a.appId === app.id);
  if (!mine) return null;
  return (
    <button
      type="button"
      className="button button-small"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        onError(null);
        try {
          await live.pauseApp(api, app.id, !mine.pausedAt);
          await l.reload();
        } catch (err) {
          onError(errorText(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      {mine.pausedAt ? "Resume" : "Pause"}
    </button>
  );
}

// ---------------------------------------------------------------- what a rule can wait for, in words

interface Place {
  id: string;
  name: string;
}

interface Choice {
  value: string;
  label: string;
  source: WakeSource;
}

const keyOf = (s: WakeSource) => `${s.kind}:${s.id}`;

/** Everything this agent may read or be handed, so everything a rule of it can wait for. */
function sourcesFor(data: VaultData, agent: AgentView, app: AppView): Choice[] {
  const out: Choice[] = [];
  const add = (source: WakeSource, label: string) => out.push({ value: keyOf(source), label, source });
  if (agent.rules.recall || agent.rules.handoff) {
    if (agent.rules.recall) for (const f of data.folders) if (app.folderIds.includes(f.id) && !f.protect) add({ kind: "folder", id: f.id }, `The folder ${f.name}`);
    for (const s of data.spaces) if (s.members.some((m) => m.appId === app.id)) add({ kind: "space", id: s.id }, `The team space ${s.name}`);
    for (const o of data.orgs) {
      const me = o.members.find((m) => m.appId === app.id);
      if (!me) continue;
      if (agent.rules.recall) for (const f of o.folders) if (orgAccessIn(shapeOf(o), f.id, me) !== "none") add({ kind: "org", id: f.id, orgId: o.id }, `The folder ${f.name} of ${o.name}`);
      if (agent.rules.handoff) add({ kind: "tasks", id: o.id }, `Tasks handed to it in ${o.name}`);
    }
  }
  for (const a of data.agents) {
    const other = data.apps.find((x) => x.id === a.appId);
    if (other && !other.revokedAt && other.id !== app.id) add({ kind: "agent", id: other.id }, `${other.name} finishing a run`);
  }
  return out;
}

/** Everything this agent may write, so everything a rule can let it write. */
function writableFor(data: VaultData, agent: AgentView, app: AppView): Place[] {
  const out: Place[] = data.folders.filter((f) => app.writeIds.includes(f.id)).map((f) => ({ id: f.id, name: f.name }));
  for (const s of data.spaces) {
    const m = s.members.find((x) => x.appId === app.id);
    if (m && canWrite(m.role)) out.push({ id: s.id, name: `The team space ${s.name}` });
  }
  for (const o of data.orgs) {
    const me = o.members.find((m) => m.appId === app.id);
    if (!me) continue;
    for (const f of o.folders) if (orgAccessIn(shapeOf(o), f.id, me) === "write") out.push({ id: f.id, name: `${f.name} of ${o.name}` });
    if (agent.rules.handoff) out.push({ id: o.id, name: `Hand tasks on in ${o.name}` });
  }
  return out;
}

function sourceWords(data: VaultData, s: WakeSource): string {
  if (s.kind === "folder") return data.folders.find((f) => f.id === s.id)?.name ?? "a deleted folder";
  if (s.kind === "space") return `the team space ${data.spaces.find((x) => x.id === s.id)?.name ?? "it was in"}`;
  if (s.kind === "agent") return data.apps.find((a) => a.id === s.id)?.name ?? "a removed agent";
  const org = data.orgs.find((o) => o.id === (s.kind === "org" ? s.orgId : s.id));
  if (s.kind === "tasks") return org?.name ?? "an organisation";
  return `${org?.folders.find((f) => f.id === s.id)?.name ?? "a folder"} of ${org?.name ?? "an organisation"}`;
}

const KIND_LABEL: Record<WakeKind, string> = { created: "New memories", changed: "Edits", deleted: "Deletions", handoff: "Handoff notes", finished: "It finishes a run" };

/** "When something is new or edited in Inbox, wake Researcher." */
function ruleWords(data: VaultData, r: live.RuleView): string {
  const agent = data.apps.find((a) => a.id === r.appId)?.name ?? "a removed agent";
  const s = r.scope.source;
  const where = sourceWords(data, s);
  if (s.kind === "agent") return `When ${where} finishes a run, wake ${agent}.`;
  if (s.kind === "tasks") return `When a task is handed to it in ${where}, wake ${agent}.`;
  const words: Record<WakeKind, string> = { created: "new", changed: "edited", deleted: "deleted", handoff: "handed over", finished: "" };
  const kinds = r.scope.kinds.map((k) => words[k]);
  const list = kinds.length === 1 ? kinds[0] : `${kinds.slice(0, -1).join(", ")} or ${kinds[kinds.length - 1]}`;
  return `When something is ${list} in ${where}, wake ${agent}.`;
}

function writeWords(data: VaultData, r: live.RuleView): string {
  if (!r.scope.write.length) return "It only reads.";
  const agent = data.agents.find((a) => a.appId === r.appId);
  const app = data.apps.find((a) => a.id === r.appId);
  const all = agent && app ? writableFor(data, agent, app) : [];
  const names = r.scope.write.map((id) => all.find((p) => p.id === id)?.name).filter(Boolean);
  return names.length ? `It may write ${names.join(", ")}.` : "What it was allowed to write is no longer open to it, so it only reads.";
}

const quietWords = (s: number) => (s === 0 ? "at once" : s < 60 ? `after ${s} quiet ${s === 1 ? "second" : "seconds"}` : s % 3600 === 0 ? "after a quiet hour" : `after ${plural(Math.round(s / 60), "quiet minute")}`);

function wakeWords(w: live.WakeView): string {
  switch (w.state) {
    case "gathering":
      return "Waiting for the changes to settle";
    case "held":
      return "Daily ceiling reached: waits until 00:00 UTC";
    case "ready":
      return "Waiting for the agent to connect";
    case "running":
      return "Working";
    case "done":
      return "Done";
    case "failed":
      return "The run failed";
    case "stopped":
      return `Chain stopped: ${CHAIN_STOP_TEXT[w.why as ChainStop] ?? "it could not go on"}`;
    default:
      return `Let go: ${WAKE_DROP_TEXT[w.why as WakeDrop] ?? "it could not run"}`;
  }
}

// ---------------------------------------------------------------- the section

export function LiveRules({ live: l }: { live: Live }) {
  const { data } = useVault();
  const [form, setForm] = useState<null | "new" | string>(null);
  const agents = data.agents.filter((a) => data.apps.some((x) => x.id === a.appId && !x.revokedAt));
  const rules = l.view?.rules ?? [];
  const wakes = (l.view?.wakes ?? []).slice(0, 12);
  if (!agents.length && !rules.length) return null;
  const nameOf = (id: string) => data.apps.find((a) => a.id === id)?.name ?? "A removed agent";

  return (
    <section className="spaces live-rules" aria-labelledby="live-title">
      <div className="panel-header">
        <h3 id="live-title" className="settings-heading">
          <SyncIcon /> Live memory
        </h3>
        {!form && l.view ? (
          <button type="button" className="button button-small" onClick={() => setForm("new")}>
            <PlusIcon /> New rule
          </button>
        ) : null}
      </div>
      <p className="small muted agents-lead">
        A rule wakes an agent when something changes, with an instruction only you and that agent can read. What an agent writes can wake the next one; a chain ends after{" "}
        {MAX_CHAIN_DEPTH} wakes in a row. Every wake is in your read log.
      </p>
      {l.error ? <Notice kind="error">{l.error}</Notice> : null}
      {form === "new" ? <RuleForm agents={agents} onDone={() => setForm(null)} reload={l.reload} /> : null}
      {l.view && !rules.length && !form ? <p className="small faint">No rules yet. Your agents ask for memory when they need it.</p> : null}

      {rules.length ? (
        <ul className="list live-rule-list" aria-label="Rules">
          {rules.map((r) =>
            form === r.id ? (
              <li key={r.id} className="list-row">
                <div className="list-row-main">
                  <RuleForm agents={agents} rule={r} onDone={() => setForm(null)} reload={l.reload} />
                </div>
              </li>
            ) : (
              <RuleRow key={r.id} rule={r} live={l} onEdit={() => setForm(r.id)} />
            ),
          )}
        </ul>
      ) : null}

      {rules.length ? (
        <details className="live-setup">
          <summary className="small">Run a program on each wake</summary>
          <p className="small muted">
            An agent wakes where its connector runs. This command waits there and starts your program for every wake, with the instruction and what changed on its standard input. An MCP
            client that is already open can wait with the tool wait_for_work instead. More in the <Link href="/docs#live">docs</Link>.
          </p>
          <CodeBlock code={liveCommand("<agent key>", typeof window === "undefined" ? undefined : window.location.origin)} label="Terminal" />
        </details>
      ) : null}

      {wakes.length ? (
        <>
          <h4 className="field-label">Last wakes</h4>
          <ol className="live-wakes" aria-label="Last wakes" data-testid="live-wakes">
            {wakes.map((w) => (
              <li key={w.id} className="live-wake" data-state={w.state}>
                <span className="live-wake-name">
                  {nameOf(w.appId)}
                  <span className="faint"> {rules.find((r) => r.id === w.ruleId)?.name ?? "a deleted rule"}</span>
                </span>
                <span className="live-wake-meta">
                  {wakeWords(w)}, {plural(w.changes, "change")}
                  {w.more ? " and more" : ""}, wake {w.depth} of its chain, {formatDateTime(w.endedAt ?? w.startedAt ?? w.firstAt)}
                </span>
              </li>
            ))}
          </ol>
        </>
      ) : null}
    </section>
  );
}

function RuleRow({ rule: r, live: l, onEdit }: { rule: live.RuleView; live: Live; onEdit(): void }) {
  const { api, vault, data } = useVault();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const app = data.apps.find((a) => a.id === r.appId);
  const state = l.view?.apps.find((a) => a.appId === r.appId);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await l.reload();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="list-row app-row live-rule" data-status={r.enabled ? "active" : "off"} data-testid="live-rule">
      <div className="list-row-main">
        <p className="list-row-title">
          <AppMark kind={app?.kind ?? "other"} /> {r.name}
          <span className="badge">{!r.enabled ? "Off" : state?.pausedAt ? "Agent paused" : "On"}</span>
        </p>
        <p className="small live-rule-words">
          {ruleWords(data, r)} {writeWords(data, r)}
        </p>
        <p className="list-row-meta">
          Wakes {quietWords(r.quiet)}, up to {plural(r.daily, "time")} a day; {r.today} today.{" "}
          {state?.connections ? "The agent is connected now." : state?.seenAt ? `The agent was last connected ${formatDateTime(state.seenAt)}; what it misses waits for it.` : "The agent has not connected for live memory yet."}
        </p>
        {!r.opened ? <Notice kind="error">This rule does not open with what the node says about it. The agent will not act on it. Delete it and write it again.</Notice> : null}
        {error ? <Notice kind="error">{error}</Notice> : null}
        {deleting ? (
          <div className="subpanel">
            <p className="small">Delete the rule {r.name}? A wake that waits is let go.</p>
            <div className="row">
              <button type="button" className="button button-small button-danger" disabled={busy} onClick={() => void act(() => live.deleteRule(api, r.id))}>
                Delete the rule
              </button>
              <button type="button" className="button button-small button-ghost" onClick={() => setDeleting(false)}>
                Keep it
              </button>
            </div>
          </div>
        ) : null}
      </div>
      {!deleting ? (
        <div className="list-row-actions">
          {r.opened && app && !app.revokedAt ? (
            <>
              <button type="button" className="button button-small" disabled={busy} onClick={() => void act(() => live.saveRule(api, vault, app, { ...r, enabled: !r.enabled }))}>
                {r.enabled ? "Turn off" : "Turn on"}
              </button>
              <button type="button" className="button button-small" onClick={onEdit}>
                Edit
              </button>
            </>
          ) : null}
          <button type="button" className="button button-small button-ghost" onClick={() => setDeleting(true)}>
            Delete
          </button>
        </div>
      ) : null}
    </li>
  );
}

const QUIET = [0, 10, 60, 300, 900, 3600];

function RuleForm({ agents, rule, onDone, reload }: { agents: AgentView[]; rule?: live.RuleView; onDone(): void; reload(): Promise<void> }) {
  const { api, vault, data } = useVault();
  const [appId, setAppId] = useState(rule?.appId ?? agents[0]?.appId ?? "");
  const [source, setSource] = useState(rule ? keyOf(rule.scope.source) : "");
  const [kinds, setKinds] = useState<Set<WakeKind>>(new Set(rule?.scope.kinds ?? ["created", "changed"]));
  const [write, setWrite] = useState<Set<string>>(new Set(rule?.scope.write ?? []));
  const [name, setName] = useState(rule?.name ?? "");
  const [instruction, setInstruction] = useState(rule?.instruction ?? "");
  const [quiet, setQuiet] = useState<number>(rule?.quiet ?? LIVE.defaultQuietSeconds);
  const [daily, setDaily] = useState(String(rule?.daily ?? LIVE.defaultDaily));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const agent = data.agents.find((a) => a.appId === appId);
  const app = data.apps.find((a) => a.id === appId);
  const sources = agent && app ? sourcesFor(data, agent, app) : [];
  const writable = agent && app ? writableFor(data, agent, app) : [];
  const chosen = sources.find((s) => s.value === source) ?? null;
  const may = chosen ? kindsFor(chosen.source.kind) : [];
  const picked = may.length === 1 ? [...may] : may.filter((k) => kinds.has(k));
  const id = rule?.id ?? "new-rule";
  const times = Number(daily);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!app || !chosen) return;
    setBusy(true);
    setError(null);
    try {
      await live.saveRule(api, vault, app, {
        id: rule?.id,
        appId: app.id,
        name,
        instruction,
        // What the agent lost since stays out: a rule never holds more than the agent may do.
        scope: { source: chosen.source, kinds: picked, write: writable.filter((p) => write.has(p.id)).map((p) => p.id) },
        enabled: rule?.enabled ?? true,
        daily: times,
        quiet,
      });
      await reload();
      onDone();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <form className="subpanel connect-form live-form" onSubmit={submit} aria-label={rule ? "Edit the rule" : "New rule"}>
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="grid grid-2">
        <div className="field">
          <label className="field-label" htmlFor={`${id}-agent`}>
            Agent to wake
          </label>
          <select
            id={`${id}-agent`}
            className="select"
            value={appId}
            disabled={!!rule}
            onChange={(e) => {
              setAppId(e.target.value);
              setSource("");
              setWrite(new Set());
            }}
          >
            {agents.map((a) => (
              <option key={a.appId} value={a.appId}>
                {data.apps.find((x) => x.id === a.appId)?.name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label className="field-label" htmlFor={`${id}-source`}>
            When this changes
          </label>
          <select id={`${id}-source`} className="select" value={chosen?.value ?? ""} onChange={(e) => setSource(e.target.value)} required>
            <option value="" disabled>
              Choose what it waits for
            </option>
            {sources.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
          <span className="field-hint">Only what this agent may read is listed. Protected folders wake no one.</span>
        </div>
      </div>
      {may.length > 1 ? (
        <fieldset className="agent-rules live-kinds">
          <legend className="field-label">Which changes</legend>
          {may.map((k) => (
            <label key={k} className="checkbox" htmlFor={`${id}-kind-${k}`}>
              <input
                id={`${id}-kind-${k}`}
                type="checkbox"
                checked={kinds.has(k)}
                onChange={(e) => {
                  const next = new Set(kinds);
                  if (e.target.checked) next.add(k);
                  else next.delete(k);
                  setKinds(next);
                }}
              />
              <span>{KIND_LABEL[k]}</span>
            </label>
          ))}
        </fieldset>
      ) : null}
      <div className="field">
        <label className="field-label" htmlFor={`${id}-text`}>
          What it should do
        </label>
        <textarea
          id={`${id}-text`}
          className="textarea"
          rows={4}
          maxLength={MAX_WAKE_INSTRUCTION}
          value={instruction}
          onChange={(e) => setInstruction(e.target.value)}
          placeholder="For example: read the new note and write a short plan for it."
          required
        />
        <span className="field-hint">Encrypted for you and this agent. The node cannot read it.</span>
      </div>
      <fieldset className="agent-rules">
        <legend className="field-label">What it may write when woken</legend>
        {writable.length === 0 ? <p className="small faint">This agent may not write anywhere, so it only reads.</p> : null}
        {writable.map((p) => (
          <label key={p.id} className="checkbox" htmlFor={`${id}-write-${p.id}`}>
            <input
              id={`${id}-write-${p.id}`}
              type="checkbox"
              checked={write.has(p.id)}
              onChange={(e) => {
                const next = new Set(write);
                if (e.target.checked) next.add(p.id);
                else next.delete(p.id);
                setWrite(next);
              }}
            />
            <span>{p.name}</span>
          </label>
        ))}
        {writable.length ? <span className="field-hint">With nothing ticked it only reads. The node refuses any other write until the run ends.</span> : null}
      </fieldset>
      <div className="grid grid-2">
        <div className="field">
          <label className="field-label" htmlFor={`${id}-quiet`}>
            Gather changes
          </label>
          <select id={`${id}-quiet`} className="select" value={quiet} onChange={(e) => setQuiet(Number(e.target.value))}>
            {[...new Set([...QUIET, quiet])]
              .sort((a, b) => a - b)
              .map((q) => (
                <option key={q} value={q}>
                  {q === 0 ? "Wake at once" : `Wake ${quietWords(q)}`}
                </option>
              ))}
          </select>
          <span className="field-hint">Everything that changes meanwhile is one wake.</span>
        </div>
        <div className="field">
          <label className="field-label" htmlFor={`${id}-daily`}>
            Wakes a day at most
          </label>
          <input id={`${id}-daily`} className="input" type="number" min={1} max={LIVE.maxDaily} step={1} value={daily} onChange={(e) => setDaily(e.target.value)} required />
          <span className="field-hint">Counted by the node. What comes after waits until 00:00 UTC.</span>
        </div>
      </div>
      <div className="field">
        <label className="field-label" htmlFor={`${id}-name`}>
          Name of the rule
        </label>
        <input id={`${id}-name`} className="input" value={name} maxLength={MAX_WAKE_NAME} onChange={(e) => setName(e.target.value)} placeholder="For example Plan new ideas" required />
      </div>
      <div className="form-actions">
        <button
          type="submit"
          className="button button-primary"
          disabled={busy || !chosen || !picked.length || !instruction.trim() || !name.trim() || !Number.isInteger(times) || times < 1 || times > LIVE.maxDaily}
        >
          {busy ? "Saving" : rule ? "Save the rule" : "Make the rule"}
        </button>
        <button type="button" className="button button-ghost" onClick={onDone} disabled={busy}>
          Cancel
        </button>
      </div>
    </form>
  );
}
