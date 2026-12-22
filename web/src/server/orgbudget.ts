// Budgets and pauses of an organisation's agents, enforced before the node
// answers.
//
// spend() runs inside the transaction that serves or writes, after the role
// check and before anything is returned. It looks at the pause and at both
// budgets, the agent's own and its fleet's, and counts in the same transaction.
// Every write transaction on the database is exclusive (BEGIN IMMEDIATE), so
// requests sent at the same moment are counted one after the other and cannot
// share the last read between them. If either budget would be passed, nothing
// is counted and nothing is served: a request for five memories with three
// reads left is refused whole.
//
// What was refused is written to the read log on its own (refusing), because
// the transaction it happened in is rolled back.

import { isOrgBudget, NO_ORG_BUDGET, orgBudgetDay, type OrgBudget, type OrgBudgetUnit } from "@sigil/core";
import { tx, type Db } from "./db";
import { HttpError } from "./store";

type Row = Record<string, unknown>;

/** The count of a day is kept this long, for the numbers shown to the owner and admins. */
const USAGE_DAYS = 35;

export interface FleetRow {
  id: string;
  meta: string;
  agents: string[];
  folders: string[];
  budget: OrgBudget;
  pausedAt: string | null;
}

export function fleetsOf(db: Db, orgId: string): FleetRow[] {
  return (db.prepare("SELECT * FROM org_fleets WHERE org_id = ? ORDER BY created_at, id").all(orgId) as Row[]).map((r) => ({
    id: String(r.id),
    meta: String(r.meta),
    agents: JSON.parse(String(r.agents)) as string[],
    folders: JSON.parse(String(r.folders)) as string[],
    budget: readBudget(r.budget) ?? NO_ORG_BUDGET,
    pausedAt: r.paused_at == null ? null : String(r.paused_at),
  }));
}

export function fleetWith(db: Db, orgId: string, memberId: string): FleetRow | null {
  return fleetsOf(db, orgId).find((f) => f.agents.includes(memberId)) ?? null;
}

function readBudget(v: unknown): OrgBudget | null {
  if (v == null) return null;
  const b = JSON.parse(String(v)) as unknown;
  // A budget that cannot be read is no reason to serve without one.
  return isOrgBudget(b) ? b : { reads: 0, writes: 0 };
}

/** The budget of every agent that was not given one of its own. */
export function agentBudget(db: Db, orgId: string): OrgBudget {
  return readBudget((db.prepare("SELECT agent_budget FROM orgs WHERE id = ?").get(orgId) as Row | undefined)?.agent_budget) ?? NO_ORG_BUDGET;
}

export interface AgentControls {
  budget: OrgBudget | null;
  pausedByManager: string | null;
  pausedByOwner: string | null;
}

export function controlsOf(db: Db, orgId: string, appId: string | null): AgentControls {
  const r = appId ? (db.prepare("SELECT * FROM org_agent_controls WHERE org_id = ? AND app_id = ?").get(orgId, appId) as Row | undefined) : undefined;
  return {
    budget: readBudget(r?.budget),
    pausedByManager: r?.paused_by_manager == null ? null : String(r.paused_by_manager),
    pausedByOwner: r?.paused_by_owner == null ? null : String(r.paused_by_owner),
  };
}

export function setControl(db: Db, orgId: string, appId: string, column: "budget" | "paused_by_manager" | "paused_by_owner", value: string | null): void {
  db.prepare(`INSERT INTO org_agent_controls (org_id, app_id, ${column}) VALUES (?, ?, ?) ON CONFLICT (org_id, app_id) DO UPDATE SET ${column} = excluded.${column}`).run(orgId, appId, value);
}

export const agentScope = (appId: string) => `agent:${appId}`;
export const fleetScope = (fleetId: string) => `fleet:${fleetId}`;

export function usedToday(db: Db, orgId: string, scope: string, day = orgBudgetDay()): { reads: number; writes: number } {
  const r = db.prepare("SELECT reads, writes FROM org_usage WHERE org_id = ? AND day = ? AND scope = ?").get(orgId, day, scope) as Row | undefined;
  return { reads: Number(r?.reads ?? 0), writes: Number(r?.writes ?? 0) };
}

export type RefusedBy = "agent" | "fleet";

/** Thrown inside the transaction; refusing() writes the line once it is rolled back. */
export class Refused extends HttpError {
  constructor(
    public by: RefusedBy,
    public why: "paused" | OrgBudgetUnit,
    /** How many reads or writes were asked for. */
    public asked: number,
  ) {
    super(
      why === "paused" ? 403 : 429,
      why === "paused"
        ? by === "fleet"
          ? "This agent's fleet is paused. The owner or an admin of the organisation resumes it."
          : "This agent is paused in this organisation."
        : `${by === "fleet" ? "The fleet's" : "This agent's"} budget of ${why} for today does not cover this. It starts again at 00:00 UTC.`,
      why === "paused" ? "paused" : "budget",
    );
  }
}

export function stoppedBy(db: Db, orgId: string, agent: { id: string; appId: string | null }): RefusedBy | null {
  const c = controlsOf(db, orgId, agent.appId);
  if (c.pausedByManager || c.pausedByOwner) return "agent";
  return fleetWith(db, orgId, agent.id)?.pausedAt ? "fleet" : null;
}

/** Refuses a paused agent. Persons are never paused and have no budget. */
export function assertGoing(db: Db, orgId: string, me: { id: string; kind: "vault" | "agent"; appId: string | null }): void {
  if (me.kind !== "agent") return;
  const by = stoppedBy(db, orgId, me);
  if (by) throw new Refused(by, "paused", 1);
}

/** Counts n reads or writes against the agent's budget and its fleet's, or refuses. Call it inside the transaction that serves them. */
export function spend(db: Db, orgId: string, me: { id: string; kind: "vault" | "agent"; appId: string | null }, unit: OrgBudgetUnit, n: number): void {
  if (me.kind !== "agent") return;
  assertGoing(db, orgId, me);
  if (n <= 0) return;
  // An agent without an app row cannot sign in; if one ever got here it is counted by its member id.
  const own = agentScope(me.appId ?? me.id);
  const day = orgBudgetDay();
  const budget = controlsOf(db, orgId, me.appId).budget ?? agentBudget(db, orgId);
  const fleet = fleetWith(db, orgId, me.id);
  const over = (limit: number | null, scope: string) => limit !== null && usedToday(db, orgId, scope, day)[unit] + n > limit;
  if (over(budget[unit], own)) throw new Refused("agent", unit, n);
  if (fleet && over(fleet.budget[unit], fleetScope(fleet.id))) throw new Refused("fleet", unit, n);
  const add = db.prepare(`INSERT INTO org_usage (org_id, day, scope, ${unit}) VALUES (?, ?, ?, ?) ON CONFLICT (org_id, day, scope) DO UPDATE SET ${unit} = ${unit} + excluded.${unit}`);
  add.run(orgId, day, own, n);
  if (fleet) add.run(orgId, day, fleetScope(fleet.id), n);
  db.prepare("DELETE FROM org_usage WHERE org_id = ? AND day < ?").run(orgId, orgBudgetDay(Date.now() - USAGE_DAYS * 86_400_000));
}

/** Runs one step of an agent or a person whole or not at all, and writes the line for a refusal after it was rolled back. */
export function refusing<T>(db: Db, fn: () => T, line: (r: Refused) => void): T {
  try {
    return tx(db, fn);
  } catch (err) {
    if (err instanceof Refused) tx(db, () => line(err));
    throw err;
  }
}
