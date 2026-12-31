// Fleets on the server: budgets and pauses as the owner and admins set them,
// and tasks handed from one agent to another.
//
// Which agents and folders a fleet has is changed with changeOrg (orgs.ts),
// because it decides who holds which key. What is here never changes a key.

import {
  isOrgBudget,
  MAX_ORG_HANDOFFS_WAITING,
  orgAccessIn,
  orgBudgetText,
  orgManages,
  verifyOrgHandoff,
  type OrgBudget,
  type OrgHandoffMemory,
  type SignedOrgHandoff,
} from "@sigil/core";
import { tx, type Db } from "./db";
import { HttpError, type AppAuth } from "./store";
import { assertGoing, controlsOf, fleetsOf, fleetWith, refusing, setControl, spend } from "./orgbudget";
import { asWriter, assertWakeWrites } from "./livewriter";
import { orgPauseLive } from "./live";
import { activeMembers, folders, log, logRefused, need, needManager, shapeOf, type MemberRow } from "./orgs";

type Row = Record<string, unknown>;
const now = () => new Date().toISOString();
const str = (v: unknown) => (v == null ? null : String(v));

// ---------------------------------------------------------------- budgets and pauses

export type BudgetScope = { kind: "agents" } | { kind: "agent"; id: string } | { kind: "fleet"; id: string };

function agentIn(db: Db, orgId: string, memberId: string): MemberRow & { appId: string } {
  const m = activeMembers(db, orgId).find((x) => x.id === memberId && x.kind === "agent");
  if (!m?.appId) throw new HttpError(404, "That agent was not found in this organisation.", "no_agent");
  return m as MemberRow & { appId: string };
}

function fleetIn(db: Db, orgId: string, fleetId: string) {
  const f = fleetsOf(db, orgId).find((x) => x.id === fleetId);
  if (!f) throw new HttpError(404, "That fleet was not found.", "no_fleet");
  return f;
}

/**
 * Sets what an agent, a fleet or every agent without a budget of its own may do
 * in a day. Only the owner and admins do. Null takes an agent's own budget
 * away, so the one for every agent holds again.
 */
export function setOrgBudget(db: Db, userId: string, orgId: string, scope: BudgetScope, budget: OrgBudget | null): void {
  tx(db, () => {
    const me = needManager(db, orgId, userId);
    if (budget !== null && !isOrgBudget(budget)) throw new HttpError(400, "A budget is a whole number of reads and of writes a day, or no limit.", "invalid");
    if (budget === null && scope.kind !== "agent") throw new HttpError(400, "Set a number, or no limit.", "invalid");
    const said = budget ? orgBudgetText(budget) : "as every agent";
    if (scope.kind === "fleet") {
      fleetIn(db, orgId, scope.id);
      db.prepare("UPDATE org_fleets SET budget = ?, updated_at = ? WHERE id = ? AND org_id = ?").run(JSON.stringify(budget), now(), scope.id, orgId);
      log(db, orgId, me, "budget", { subject: `fleet:${scope.id}:${said}`, fleetId: scope.id });
    } else if (scope.kind === "agent") {
      const a = agentIn(db, orgId, scope.id);
      setControl(db, orgId, a.appId, "budget", budget ? JSON.stringify(budget) : null);
      log(db, orgId, me, "budget", { subject: `agent:${a.id}:${said}`, fleetId: fleetWith(db, orgId, a.id)?.id });
    } else {
      db.prepare("UPDATE orgs SET agent_budget = ? WHERE id = ?").run(JSON.stringify(budget), orgId);
      log(db, orgId, me, "budget", { subject: `agents:${said}` });
    }
  });
}

/**
 * Stops one agent, or lets it go on. The owner and admins stop any agent; a
 * member stops their own. The two are kept apart: a member cannot lift what an
 * admin set, and an admin does not lift what the agent's own member set.
 */
export function pauseOrgAgent(db: Db, userId: string, orgId: string, memberId: string, paused: boolean): void {
  tx(db, () => {
    const me = need(db, orgId, { kind: "vault", userId });
    const a = agentIn(db, orgId, memberId);
    const manager = orgManages(me.role);
    if (!manager && a.owner !== me.id) throw new HttpError(403, "Only the owner, an admin or the member it belongs to may pause this agent.", "role");
    const c = controlsOf(db, orgId, a.appId);
    const was = manager ? c.pausedByManager : c.pausedByOwner;
    // For an admin whose own agent it is, going on lifts both.
    const own = manager && a.owner === me.id && !paused && c.pausedByOwner;
    if (!!was === paused && !own) return;
    setControl(db, orgId, a.appId, manager ? "paused_by_manager" : "paused_by_owner", paused ? now() : null);
    if (own) setControl(db, orgId, a.appId, "paused_by_owner", null);
    orgPauseLive(db, orgId, a.appId);
    log(db, orgId, me, paused ? "paused" : "resumed", { subject: `agent:${a.id}`, fleetId: fleetWith(db, orgId, a.id)?.id });
  });
}

export function pauseOrgFleet(db: Db, userId: string, orgId: string, fleetId: string, paused: boolean): void {
  tx(db, () => {
    const me = needManager(db, orgId, userId);
    const f = fleetIn(db, orgId, fleetId);
    if (!!f.pausedAt === paused) return;
    db.prepare("UPDATE org_fleets SET paused_at = ?, updated_at = ? WHERE id = ? AND org_id = ?").run(paused ? now() : null, now(), fleetId, orgId);
    for (const a of activeMembers(db, orgId)) if (a.appId && f.agents.includes(a.id)) orgPauseLive(db, orgId, a.appId);
    log(db, orgId, me, paused ? "paused" : "resumed", { subject: `fleet:${fleetId}`, fleetId });
  });
}

// ---------------------------------------------------------------- handoffs

interface HandoffRow extends SignedOrgHandoff {
  id: string;
  fleetId: string;
  from: string;
  to: string;
  state: "waiting" | "accepted" | "declined";
  createdAt: string;
  receivedAt: string | null;
  answeredAt: string | null;
}

function toHandoff(r: Row): HandoffRow {
  return {
    id: String(r.id),
    fleetId: String(r.fleet_id),
    from: String(r.from_id),
    to: String(r.to_id),
    statement: String(r.statement),
    signingKey: String(r.signing_key),
    signature: String(r.signature),
    sealed: String(r.sealed),
    state: r.state as HandoffRow["state"],
    createdAt: String(r.created_at),
    receivedAt: str(r.received_at),
    answeredAt: str(r.answered_at),
  };
}

/** What a handoff names, as it was signed. */
export const handoffMemories = (statement: string) => (JSON.parse(statement) as { memories: OrgHandoffMemory[] }).memories;

/**
 * Keeps a task one agent hands to another of the same fleet. The node checks
 * that the sender signed it, that it names the sender's own member entry and
 * this organisation, and that both agents may read every memory it names now.
 * It opens nothing for the receiver: a memory the receiver's role does not
 * reach refuses the handoff whole.
 */
export function sendOrgHandoff(db: Db, auth: AppAuth, orgId: string, h: SignedOrgHandoff): string {
  const actor = { kind: "agent", auth } as const;
  return refusing(db, () => {
    const me = need(db, orgId, actor);
    assertGoing(db, orgId, me);
    // While it works on a wake, an agent hands tasks on only where the rule names the organisation.
    assertWakeWrites(db, auth.appId, [orgId]);
    const s = verifyOrgHandoff(h);
    if (!s) throw new HttpError(400, "The handoff is not signed the way a handoff is.", "bad_signature");
    if (s.orgId !== orgId || s.from !== me.id) throw new HttpError(403, "A handoff is signed by the agent that sends it, for this organisation.", "bad_signature");
    const known = str((db.prepare("SELECT sign_key FROM org_members WHERE id = ?").get(me.id) as Row).sign_key);
    if (known && known !== h.signingKey) throw new HttpError(403, "This agent signed with another key before.", "bad_signature");
    if (db.prepare("SELECT 1 FROM org_handoffs WHERE id = ?").get(s.id)) throw new HttpError(409, "This handoff was sent before.", "exists");

    const members = activeMembers(db, orgId);
    const to = members.find((m) => m.id === s.to && m.kind === "agent");
    const fleet = fleetWith(db, orgId, me.id);
    if (!to || !fleet || !fleet.agents.includes(to.id)) throw new HttpError(403, "Agents hand tasks to each other inside one fleet.", "fleet");
    const shape = shapeOf(members, folders(db, orgId), fleetsOf(db, orgId));
    const there = db.prepare("SELECT 1 FROM org_memories WHERE id = ? AND folder_id = ? AND org_id = ?");
    for (const m of s.memories) {
      // The same answer for a memory that is not there and one the sender may not read.
      if (orgAccessIn(shape, m.folderId, me) === "none" || !there.get(m.id, m.folderId, orgId)) throw new HttpError(403, "A memory in this handoff is not one this agent may read.", "role");
      if (orgAccessIn(shape, m.folderId, to) === "none") throw new HttpError(403, "The other agent may not read a memory in this handoff. A handoff opens nothing its receiver's role does not.", "receiver_role");
    }
    const waiting = db.prepare("SELECT COUNT(*) AS n FROM org_handoffs WHERE to_id = ? AND state = 'waiting'").get(to.id) as Row;
    if (Number(waiting.n) >= MAX_ORG_HANDOFFS_WAITING) throw new HttpError(429, "Too many tasks wait for that agent already.", "tasks_full");
    spend(db, orgId, me, "writes", 1);

    if (!known) db.prepare("UPDATE org_members SET sign_key = ? WHERE id = ?").run(h.signingKey, me.id);
    const put = db.prepare("INSERT INTO org_handoffs (id, org_id, fleet_id, from_id, to_id, statement, signing_key, signature, sealed, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?)");
    asWriter(db, auth.appId, () => put.run(s.id, orgId, fleet.id, me.id, to.id, h.statement, h.signingKey, h.signature, h.sealed, now()));
    log(db, orgId, me, "handoff", { subject: `${s.id}.${to.id}`, count: s.memories.length }, actor);
    return s.id;
  }, logRefused(db, orgId, actor, null));
}

/** Tasks waiting for this agent from agents still in the organisation, and how its own stand. The first time a task is given out is a line in the read log. */
export function agentHandoffs(db: Db, auth: AppAuth, orgId: string) {
  const actor = { kind: "agent", auth } as const;
  return refusing(db, () => {
    const me = need(db, orgId, actor);
    assertGoing(db, orgId, me);
    const members = new Set(activeMembers(db, orgId).map((m) => m.id));
    const waiting = (db.prepare("SELECT * FROM org_handoffs WHERE org_id = ? AND to_id = ? AND state = 'waiting' AND sealed != '' ORDER BY created_at, id").all(orgId, me.id) as Row[]).map(toHandoff).filter((h) => members.has(h.from));
    for (const h of waiting) {
      if (h.receivedAt) continue;
      db.prepare("UPDATE org_handoffs SET received_at = ? WHERE id = ?").run(now(), h.id);
      log(db, orgId, me, "received", { subject: `${h.id}.${h.from}`, fleetId: h.fleetId }, actor);
    }
    const sent = (db.prepare("SELECT * FROM org_handoffs WHERE org_id = ? AND from_id = ? ORDER BY created_at DESC, id LIMIT 20").all(orgId, me.id) as Row[]).map(toHandoff);
    return {
      waiting: waiting.map((h) => ({ id: h.id, statement: h.statement, signingKey: h.signingKey, signature: h.signature, sealed: h.sealed })),
      sent: sent.map((h) => ({ id: h.id, to: h.to, state: h.state, createdAt: h.createdAt, answeredAt: h.answeredAt })),
    };
  }, logRefused(db, orgId, actor, null));
}

/** The receiver's yes or no, once. Accepting gives no access: the memories are read with the receiver's own role, or not. */
export function answerOrgHandoff(db: Db, auth: AppAuth, orgId: string, handoffId: string, answer: "accepted" | "declined"): void {
  const actor = { kind: "agent", auth } as const;
  refusing(db, () => {
    const me = need(db, orgId, actor);
    assertGoing(db, orgId, me);
    const r = db.prepare("SELECT * FROM org_handoffs WHERE id = ? AND org_id = ? AND to_id = ?").get(handoffId, orgId, me.id) as Row | undefined;
    if (!r) throw new HttpError(404, "No such task was handed to this agent.", "not_found");
    const h = toHandoff(r);
    if (h.state !== "waiting") throw new HttpError(409, "This task was answered before.", "answered");
    if (answer === "accepted" && !activeMembers(db, orgId).some((m) => m.id === h.from)) throw new HttpError(409, "The agent that sent this task is no longer in the organisation.", "gone");
    db.prepare("UPDATE org_handoffs SET state = ?, answered_at = ? WHERE id = ?").run(answer, now(), h.id);
    log(db, orgId, me, answer, { subject: `${h.id}.${h.from}`, count: handoffMemories(h.statement).length, fleetId: h.fleetId }, actor);
  }, logRefused(db, orgId, actor, null));
}

/** Who handed what to whom: ids, counts and times. All of it for the owner and admins, for a member what their own agents sent and received. No task text is in it. */
export function orgHandoffs(db: Db, userId: string, orgId: string, limit = 100) {
  const me = need(db, orgId, { kind: "vault", userId });
  const own = new Set((db.prepare("SELECT id FROM org_members WHERE org_id = ? AND kind = 'agent' AND owner = ?").all(orgId, me.id) as Row[]).map((r) => String(r.id)));
  const rows = (db.prepare("SELECT * FROM org_handoffs WHERE org_id = ? ORDER BY created_at DESC, id LIMIT 500").all(orgId) as Row[]).map(toHandoff);
  return rows
    .filter((h) => orgManages(me.role) || own.has(h.from) || own.has(h.to))
    .slice(0, limit)
    .map((h) => ({
      id: h.id,
      fleetId: h.fleetId,
      from: h.from,
      to: h.to,
      memories: handoffMemories(h.statement),
      state: h.state,
      createdAt: h.createdAt,
      answeredAt: h.answeredAt,
      /** The task can be opened by the member whose agent received it. */
      mine: own.has(h.to) && h.sealed !== "",
    }));
}

/** The sealed task, for the member whose agent received it: they hold that agent's secret. It is a read, with a line of its own. */
export function openOrgHandoffFor(db: Db, userId: string, orgId: string, handoffId: string): SignedOrgHandoff {
  return tx(db, () => {
    const me = need(db, orgId, { kind: "vault", userId });
    const r = db.prepare("SELECT * FROM org_handoffs WHERE id = ? AND org_id = ?").get(handoffId, orgId) as Row | undefined;
    const h = r ? toHandoff(r) : null;
    const to = h ? (db.prepare("SELECT owner FROM org_members WHERE id = ?").get(h.to) as Row | undefined) : undefined;
    if (!h || h.sealed === "" || str(to?.owner) !== me.id) throw new HttpError(404, "No such task was handed to an agent of yours.", "not_found");
    log(db, orgId, me, "received", { subject: `${h.id}.${h.from}`, fleetId: h.fleetId });
    return { statement: h.statement, signingKey: h.signingKey, signature: h.signature, sealed: h.sealed };
  });
}
