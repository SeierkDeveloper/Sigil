// Agent fleets on a member's device.
//
// Which agents a fleet has and which folders they share decides who holds
// which key, so a fleet is made, changed and deleted with the same step as a
// change of people or rules (orgOps.change): a folder an agent loses gets a new
// key in this browser. Budgets and pauses are numbers and marks the node keeps
// and enforces; nothing is sealed for them.

import { openAppSecret, openOrgHandoff, randomId, verifyOrgHandoff, type OrgBudget, type OrgHandoffMemory, type SignedOrgHandoff } from "@sigil/core";
import type { Api } from "./api";
import type { AppView, Unlocked } from "./ops";
import { change, changePreview, needTrusted, type OrgAgentState, type OrgChangeInput, type OrgChangeResult, type OrgFleetView, type OrgView } from "./orgOps";

export interface FleetDraft {
  /** Left out for a new fleet. */
  id?: string;
  name: string;
  agents: string[];
  folders: string[];
}

export const fleetOf = (org: OrgView, memberId: string): OrgFleetView | null => org.fleets.find((f) => f.agents.includes(memberId)) ?? null;
export const stateOf = (org: OrgView, memberId: string): OrgAgentState | null => org.agents.find((a) => a.memberId === memberId) ?? null;

/** The change that makes or saves a fleet. An agent moves here from the fleet it was in. */
export function fleetInput(org: OrgView, draft: FleetDraft & { id: string }): OrgChangeInput {
  const name = draft.name.trim();
  if (!name) throw new Error("Give the fleet a name.");
  const others = org.fleets.filter((f) => f.id !== draft.id).map((f) => ({ id: f.id, name: f.name, agents: f.agents.filter((id) => !draft.agents.includes(id)), folders: f.folders }));
  return { fleets: [...others, { id: draft.id, name, agents: draft.agents, folders: draft.folders }] };
}

const withoutFleet = (org: OrgView, id: string): OrgChangeInput => ({ fleets: org.fleets.filter((f) => f.id !== id).map((f) => ({ id: f.id, name: f.name, agents: f.agents, folders: f.folders })) });

/** The folders that would get a new key, before anything is sent. */
export const savePreview = (org: OrgView, draft: FleetDraft): string[] => changePreview(org, fleetInput(org, { ...draft, id: draft.id ?? "new-fleet", name: draft.name || "Fleet" }));

export async function saveFleet(api: Api, org: OrgView, draft: FleetDraft): Promise<OrgChangeResult & { id: string }> {
  const id = draft.id ?? randomId();
  return { id, ...(await change(api, org, fleetInput(org, { ...draft, id }))) };
}

/** Deletes a fleet. Its agents stay in the organisation and open again what each folder's rule allows agents. */
export const deleteFleet = (api: Api, org: OrgView, id: string): Promise<OrgChangeResult> => change(api, org, withoutFleet(org, id));

// ---------------------------------------------------------------- budgets and pauses

export type BudgetScope = { kind: "agents" } | { kind: "agent"; id: string } | { kind: "fleet"; id: string };

/** Null takes an agent's own budget away, so the one for every agent holds. */
export async function setBudget(api: Api, orgId: string, scope: BudgetScope, budget: OrgBudget | null): Promise<void> {
  await api.put(`orgs/${orgId}/budgets`, { scope, budget });
}

export async function pauseAgent(api: Api, orgId: string, memberId: string, paused: boolean): Promise<void> {
  await api.post(`orgs/${orgId}/agents/${memberId}/pause`, { paused });
}

export async function pauseFleet(api: Api, orgId: string, fleetId: string, paused: boolean): Promise<void> {
  await api.post(`orgs/${orgId}/fleets/${fleetId}/pause`, { paused });
}

// ---------------------------------------------------------------- tasks handed over

export interface OrgHandoffView {
  id: string;
  fleetId: string;
  from: string;
  to: string;
  memories: OrgHandoffMemory[];
  state: "waiting" | "accepted" | "declined";
  createdAt: string;
  answeredAt: string | null;
  /** The receiving agent is this vault's, so the task opens here. */
  mine: boolean;
}

export async function loadHandoffs(api: Api, orgId: string): Promise<OrgHandoffView[]> {
  return (await api.get<{ handoffs: OrgHandoffView[] }>(`orgs/${orgId}/handoffs`)).handoffs;
}

/**
 * The task an agent of this vault was handed, opened with that agent's secret.
 * The signature and the sender are checked first. The node writes it to the
 * read log.
 */
export async function openTask(api: Api, vault: Unlocked, org: OrgView, h: OrgHandoffView, apps: Pick<AppView, "id" | "secret">[]): Promise<string> {
  needTrusted(org);
  const to = org.members.find((m) => m.id === h.to);
  const from = org.members.find((m) => m.id === h.from);
  const app = apps.find((a) => a.id === to?.appId);
  if (!app) throw new Error("This task was handed to an agent of another vault.");
  if (!from) throw new Error("The agent that sent this task is no longer in the organisation, so its signature cannot be checked.");
  const signed = await api.post<SignedOrgHandoff>(`orgs/${org.id}/handoffs/${h.id}/open`);
  const s = verifyOrgHandoff(signed);
  if (!s || s.id !== h.id || s.orgId !== org.id || s.from !== h.from || s.to !== h.to) throw new Error("The node returned another task than the one asked for.");
  return openOrgHandoff(await openAppSecret(vault.key, app), from.publicKey, signed).task;
}
