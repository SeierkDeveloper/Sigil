"use client";

// The fleets of an organisation: which agents share which folders, what each
// may do in a day, what it did today, a pause for one or for all, and the tasks
// they handed each other.

import { useEffect, useState } from "react";
import { MAX_ORG_BUDGET, type OrgBudget } from "@sigil/core";
import { AgentIcon, PlusIcon, TeamIcon } from "@/components/icons";
import { formatDateTime, plural } from "@/lib/format";
import * as fleets from "../fleetOps";
import * as orgs from "../orgOps";
import { errorText, useVault } from "../context";
import { Notice } from "../ui";
import { list, nameOf, useAct } from "./orgShared";

/** What was counted today against what is allowed. */
function usedText(used: orgs.OrgUsed, budget: OrgBudget): string {
  const say = (n: number, limit: number | null, one: string) => (limit === null ? plural(n, one) : `${n.toLocaleString("en-US")} of ${plural(limit, one)}`);
  return `${say(used.reads, budget.reads, "read")} and ${say(used.writes, budget.writes, "write")} today`;
}

function budgetText(b: OrgBudget): string {
  if (b.reads === null && b.writes === null) return "No limit";
  const say = (n: number | null, one: string) => (n === null ? `no limit of ${one}s` : plural(n, one));
  return `${say(b.reads, "read")} and ${say(b.writes, "write")} a day`;
}

function BudgetForm({ label, value, own, onSave, onCancel, busy }: { label: string; value: OrgBudget; own?: boolean; onSave(next: OrgBudget | null): void; onCancel(): void; busy: boolean }) {
  const [reads, setReads] = useState(value.reads === null ? "" : String(value.reads));
  const [writes, setWrites] = useState(value.writes === null ? "" : String(value.writes));
  const number = (v: string) => (v.trim() === "" ? null : Number(v));
  const id = `budget-${label.replace(/[^A-Za-z0-9]+/g, "-")}`;
  const field = (key: string, text: string, v: string, set: (v: string) => void) => (
    <div className="field">
      <label className="field-label" htmlFor={`${id}-${key}`}>
        {text}
      </label>
      <input id={`${id}-${key}`} className="input" type="number" inputMode="numeric" min={0} max={MAX_ORG_BUDGET} step={1} value={v} placeholder="No limit" onChange={(e) => set(e.target.value)} />
    </div>
  );
  return (
    <form
      className="org-fleet-form"
      aria-label={`Budget of ${label}`}
      onSubmit={(e) => {
        e.preventDefault();
        onSave({ reads: number(reads), writes: number(writes) });
      }}
    >
      <div className="grid grid-2">
        {field("reads", "Reads a day", reads, setReads)}
        {field("writes", "Writes a day", writes, setWrites)}
      </div>
      <div className="row">
        <button type="submit" className="button button-small button-primary" disabled={busy}>
          Save the budget
        </button>
        {own ? (
          <button type="button" className="button button-small button-ghost" disabled={busy} onClick={() => onSave(null)}>
            Use the one every agent has
          </button>
        ) : null}
        <button type="button" className="button button-small button-ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function AgentLine({ org, member }: { org: orgs.OrgView; member: orgs.OrgMemberView }) {
  const { api } = useVault();
  const { busy, error, act } = useAct();
  const [editing, setEditing] = useState(false);
  const manager = orgs.manages(org);
  const state = fleets.stateOf(org, member.id);
  const mine = member.owner === org.me.id;
  const paused = state ? (manager ? state.pausedByManager || (mine && state.pausedByOwner) : state.pausedByOwner) : null;
  const stopped = state?.pausedByManager ? "paused by the owner or an admin" : state?.pausedByOwner ? "paused by the member it belongs to" : null;
  return (
    <li className="space-member" data-testid="org-fleet-agent" data-paused={stopped ? "true" : "false"}>
      <span className="space-member-name">
        <AgentIcon /> {member.label}
      </span>
      <span className="space-member-meta">
        of {nameOf(org, member.owner)}
        {state ? `. ${usedText(state.used, state.budget ?? org.agentBudget)}` : ""}
        {stopped ? `, ${stopped}` : ""}
      </span>
      {state && (manager || mine) ? (
        <span className="space-member-actions">
          {manager ? (
            <button type="button" className="button button-small button-ghost" aria-expanded={editing} aria-label={`Budget of ${member.label}`} onClick={() => setEditing(!editing)}>
              Budget
            </button>
          ) : null}
          <button type="button" className="button button-small" disabled={!!busy} aria-label={`${paused ? "Resume" : "Pause"} ${member.label}`} onClick={() => void act("pause", () => fleets.pauseAgent(api, org.id, member.id, !paused))}>
            {paused ? "Resume" : "Pause"}
          </button>
        </span>
      ) : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      {editing && state ? (
        <BudgetForm
          label={member.label}
          value={state.budget ?? org.agentBudget}
          own={!!state.budget}
          busy={!!busy}
          onCancel={() => setEditing(false)}
          onSave={(b) =>
            void act("budget", async () => {
              await fleets.setBudget(api, org.id, { kind: "agent", id: member.id }, b);
              setEditing(false);
            })
          }
        />
      ) : null}
    </li>
  );
}

function FleetForm({ org, fleet, onDone, onMessage }: { org: orgs.OrgView; fleet: orgs.OrgFleetView | null; onDone(): void; onMessage(text: string): void }) {
  const { api } = useVault();
  const { busy, error, act } = useAct();
  const agents = org.members.filter((m) => m.kind === "agent");
  const [name, setName] = useState(fleet?.name ?? "");
  const [chosen, setChosen] = useState<string[]>(fleet ? fleet.agents.filter((id) => agents.some((a) => a.id === id)) : []);
  const [shared, setShared] = useState<string[]>(fleet ? fleet.folders.filter((id) => org.folders.some((f) => f.id === id)) : []);
  const draft = { id: fleet?.id, name, agents: chosen, folders: shared };
  const lost = fleets.savePreview(org, draft);
  const flip = (was: string[], id: string) => (was.includes(id) ? was.filter((x) => x !== id) : [...was, id]);
  const closed = org.folders.filter((f) => shared.includes(f.id) && f.access.agent === "none");
  return (
    <form
      className="org-fleet-form"
      aria-label={fleet ? `Change ${fleet.name}` : "New fleet"}
      onSubmit={(e) => {
        e.preventDefault();
        void act("save", async () => {
          const r = await fleets.saveFleet(api, org, draft);
          onMessage(`The fleet "${name.trim()}" ${fleet ? "was changed" : "is ready"}.${r.rekeyed.length ? ` ${list(r.rekeyed.map((n) => `"${n}"`))} ${r.rekeyed.length === 1 ? "has a new key" : "have new keys"}, with ${plural(r.memories, "memory", "memories")} encrypted again.` : ""}`);
          onDone();
        });
      }}
    >
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="field">
        <label className="field-label" htmlFor={`fleet-name-${fleet?.id ?? org.id}`}>
          Name of the fleet
        </label>
        <input id={`fleet-name-${fleet?.id ?? org.id}`} className="input" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder="For example Research" required />
      </div>
      <div className="grid grid-2">
        <fieldset className="org-picks">
          <legend className="field-label">Its agents</legend>
          {agents.length === 0 ? <p className="small faint">No agents yet. Members add their agents under People and agents.</p> : null}
          {agents.map((a) => {
            const at = fleets.fleetOf(org, a.id);
            return (
              <label key={a.id} className="checkbox">
                <input type="checkbox" checked={chosen.includes(a.id)} onChange={() => setChosen(flip(chosen, a.id))} /> {a.label}
                {at && at.id !== fleet?.id ? <span className="faint small"> now in {at.name}</span> : null}
              </label>
            );
          })}
        </fieldset>
        <fieldset className="org-picks">
          <legend className="field-label">The folders they share</legend>
          {org.folders.length === 0 ? <p className="small faint">No folders yet.</p> : null}
          {org.folders.map((f) => (
            <label key={f.id} className="checkbox">
              <input type="checkbox" checked={shared.includes(f.id)} onChange={() => setShared(flip(shared, f.id))} /> {f.name}
            </label>
          ))}
        </fieldset>
      </div>
      {closed.length ? (
        <p className="small">
          The rule of {list(closed.map((f) => `"${f.name}"`))} gives agents no access, and a fleet does not change that. Change the rule under Folders if they should read there.
        </p>
      ) : null}
      {lost.length ? (
        <p className="small" data-testid="org-fleet-rekey">
          An agent loses {list(lost.map((n) => `"${n}"`))} by this. Your browser gives {lost.length === 1 ? "it a new key" : "them new keys"} and encrypts every memory in {lost.length === 1 ? "it" : "them"} again.
        </p>
      ) : null}
      <div className="row">
        <button type="submit" className="button button-small button-primary" disabled={!!busy || !name.trim()}>
          {busy === "save" ? "Sealing the keys" : fleet ? "Save the fleet" : "Make the fleet"}
        </button>
        <button type="button" className="button button-small button-ghost" onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function FleetCard({ org, fleet, onMessage }: { org: orgs.OrgView; fleet: orgs.OrgFleetView; onMessage(text: string | null): void }) {
  const { api } = useVault();
  const { busy, error, act } = useAct();
  const [mode, setMode] = useState<null | "edit" | "budget" | "delete">(null);
  const manager = orgs.manages(org);
  const agents = org.members.filter((m) => fleet.agents.includes(m.id));
  const folders = org.folders.filter((f) => fleet.folders.includes(f.id));
  return (
    <li className="org-folder" data-testid="org-fleet" data-paused={fleet.pausedAt ? "true" : "false"}>
      <div className="org-folder-head">
        <p className="org-folder-name">
          <TeamIcon /> {fleet.name}
        </p>
        <span className="badge">{fleet.pausedAt ? "Paused" : plural(agents.length, "agent")}</span>
      </div>
      <p className="small muted">
        {folders.length ? `Shares ${list(folders.map((f) => f.name))}.` : manager ? "Shares no folder yet, so its agents open none." : "Shares no folder that your role opens."}
        {fleet.used && fleet.budget ? ` All its agents together: ${usedText(fleet.used, fleet.budget)}.` : ""}
      </p>
      {fleet.pausedAt ? <p className="small">Paused since {formatDateTime(fleet.pausedAt)}. The node serves its agents nothing of this organisation.</p> : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      {mode === "edit" ? (
        <FleetForm org={org} fleet={fleet} onDone={() => setMode(null)} onMessage={onMessage} />
      ) : (
        <ul className="space-members org-fleet-agents" aria-label={`Agents of ${fleet.name}`}>
          {agents.map((m) => (
            <AgentLine key={m.id} org={org} member={m} />
          ))}
          {agents.length === 0 ? <li className="space-member small faint">No agents in it.</li> : null}
        </ul>
      )}
      {mode === "budget" && fleet.budget ? (
        <BudgetForm
          label={fleet.name}
          value={fleet.budget}
          busy={!!busy}
          onCancel={() => setMode(null)}
          onSave={(b) =>
            void act("budget", async () => {
              await fleets.setBudget(api, org.id, { kind: "fleet", id: fleet.id }, b);
              setMode(null);
            })
          }
        />
      ) : null}
      {mode === "delete" ? (
        <div className="org-fleet-form">
          <p className="small">
            Delete the fleet &quot;{fleet.name}&quot;? Its agents stay in the organisation, and each opens again every folder whose rule allows agents. No memory is deleted. To take an agent out of the organisation, remove it under People
            and agents.
          </p>
          <div className="row">
            <button
              type="button"
              className="button button-small button-danger"
              disabled={!!busy}
              onClick={() =>
                void act("delete", async () => {
                  await fleets.deleteFleet(api, org, fleet.id);
                  onMessage(`The fleet "${fleet.name}" was deleted.`);
                })
              }
            >
              Delete the fleet
            </button>
            <button type="button" className="button button-small button-ghost" onClick={() => setMode(null)}>
              Keep it
            </button>
          </div>
        </div>
      ) : null}
      {manager && !mode ? (
        <div className="row org-folder-actions">
          <button type="button" className="button button-small" disabled={!!busy} onClick={() => void act("pause", () => fleets.pauseFleet(api, org.id, fleet.id, !fleet.pausedAt))}>
            {fleet.pausedAt ? "Resume the fleet" : "Pause the fleet"}
          </button>
          <button type="button" className="button button-small button-ghost" onClick={() => setMode("budget")}>
            Budget of the fleet
          </button>
          <button type="button" className="button button-small button-ghost" onClick={() => setMode("edit")}>
            Change
          </button>
          <button type="button" className="button button-small button-ghost" onClick={() => setMode("delete")}>
            Delete
          </button>
        </div>
      ) : null}
    </li>
  );
}

const STATE_TEXT = { waiting: "Waiting", accepted: "Accepted", declined: "Declined" } as const;

function Tasks({ org, titles }: { org: orgs.OrgView; titles: Map<string, string> }) {
  const { api, vault, data, logTick } = useVault();
  const [rows, setRows] = useState<fleets.OrgHandoffView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<{ id: string; task: string } | null>(null);

  useEffect(() => {
    let alive = true;
    fleets
      .loadHandoffs(api, org.id)
      .then((r) => alive && (setRows(r), setError(null)))
      .catch((err) => alive && setError(errorText(err)));
    return () => {
      alive = false;
    };
  }, [api, org.id, logTick]);

  return (
    <div>
      <h3 className="settings-heading">Tasks handed over</h3>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {rows && rows.length === 0 ? <p className="small faint">None yet. An agent hands a task to another one of its fleet with the connector or the SDK.</p> : null}
      {rows?.length ? (
        <ul className="list" data-testid="org-handoffs">
          {rows.map((h) => (
            <li key={h.id} className="list-row" data-testid="org-handoff" data-state={h.state}>
              <div className="list-row-main">
                <p className="list-row-title org-log-line">
                  <AgentIcon /> {nameOf(org, h.from)} to {nameOf(org, h.to)}
                </p>
                <p className="list-row-meta">
                  {formatDateTime(h.createdAt)}
                  {h.memories.length ? `, with ${h.memories.every((m) => titles.has(m.id)) ? list(h.memories.map((m) => `"${titles.get(m.id)}"`)) : plural(h.memories.length, "memory", "memories")}` : ", with no memory"}
                </p>
                {open?.id === h.id ? (
                  <p className="space-memory-body" data-testid="org-handoff-task">
                    {open.task}
                  </p>
                ) : null}
              </div>
              <div className="list-row-actions">
                <span className="badge">{STATE_TEXT[h.state]}</span>
                {h.mine ? (
                  <button
                    type="button"
                    className="button button-small button-ghost"
                    onClick={() => {
                      if (open?.id === h.id) return setOpen(null);
                      fleets
                        .openTask(api, vault, org, h, data.apps)
                        .then((task) => (setOpen({ id: h.id, task }), setError(null)))
                        .catch((err) => setError(errorText(err)));
                    }}
                  >
                    {open?.id === h.id ? "Close" : "Open the task"}
                  </button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      <p className="small faint">The node sees who handed something to whom and which memories were named, never the task. The member whose agent received it opens it here, and that is a line in the read log.</p>
    </div>
  );
}

export function Fleets({ org, titles, onMessage }: { org: orgs.OrgView; titles: Map<string, string>; onMessage(text: string | null): void }) {
  const { api } = useVault();
  const { busy, error, act } = useAct();
  const [making, setMaking] = useState(false);
  const [editing, setEditing] = useState(false);
  const manager = orgs.manages(org);
  const loose = org.members.filter((m) => m.kind === "agent" && !fleets.fleetOf(org, m.id) && (manager || m.owner === org.me.id));
  const anyAgent = org.members.some((m) => m.kind === "agent");

  return (
    <section className="org-fleets" aria-label={`Fleets of ${org.name}`}>
      <p className="small muted">
        Agents in a fleet share the folders you choose and open no others, never more than each folder&apos;s rule allows. They hand each other tasks, sealed to the one that receives them. The node counts what each agent and each fleet
        reads and writes in a day and refuses what goes over the budget before it answers.
      </p>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {org.fleets.length === 0 && !making ? <p className="small faint">{manager ? "No fleets yet." : "This organisation has no fleets yet."}</p> : null}
      {org.fleets.length ? (
        <ul className="org-folders">
          {org.fleets.map((f) => (
            <FleetCard key={f.id} org={org} fleet={f} onMessage={onMessage} />
          ))}
        </ul>
      ) : null}
      {manager && making ? <FleetForm org={org} fleet={null} onDone={() => setMaking(false)} onMessage={onMessage} /> : null}
      {manager && !making ? (
        <button type="button" className="button button-small" onClick={() => setMaking(true)}>
          <PlusIcon /> New fleet
        </button>
      ) : null}

      {loose.length ? (
        <div>
          <h3 className="settings-heading">Agents in no fleet</h3>
          <ul className="space-members org-fleet-agents" aria-label="Agents in no fleet">
            {loose.map((m) => (
              <AgentLine key={m.id} org={org} member={m} />
            ))}
          </ul>
        </div>
      ) : null}

      {anyAgent ? (
        <div>
          <h3 className="settings-heading">Budget of every other agent</h3>
          <p className="small muted" data-testid="org-agent-budget">
            {budgetText(org.agentBudget)}, for each agent that was not given a budget of its own. Listing a folder&apos;s titles or opening one memory is one read. A memory added, changed or deleted, or a task handed over, is one write.
            Days start at 00:00 UTC.
          </p>
          {manager && !editing ? (
            <button type="button" className="button button-small button-ghost" onClick={() => setEditing(true)}>
              Change it
            </button>
          ) : null}
          {editing ? (
            <BudgetForm
              label="every other agent"
              value={org.agentBudget}
              busy={!!busy}
              onCancel={() => setEditing(false)}
              onSave={(b) =>
                void act("budget", async () => {
                  await fleets.setBudget(api, org.id, { kind: "agents" }, b);
                  setEditing(false);
                })
              }
            />
          ) : null}
        </div>
      ) : null}

      {org.fleets.length ? <Tasks org={org} titles={titles} /> : null}
    </section>
  );
}
