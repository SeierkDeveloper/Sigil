// Live memory on the owner's device: the rules that wake agents, written and
// opened here. A rule's name and instruction are encrypted with a key from the
// agent's own secret, which this device opens with the vault key, so the node
// keeps a text that only the owner and that agent can read.

import { cleanWakeScope, LIVE, openAppSecret, openWakeText, randomId, sealWakeText, type WakeScope } from "@sigil/core";
import type { Api } from "./api";
import type { AppView, Unlocked, VaultData } from "./ops";

export interface LiveAppView {
  appId: string;
  /** The owner lets this app be told of changes. */
  changes: boolean;
  pausedAt: string | null;
  /** Connections open on the node now. */
  connections: number;
  seenAt: string | null;
}

interface ServerRule {
  id: string;
  appId: string;
  scope: WakeScope;
  sealed: string;
  enabled: boolean;
  daily: number;
  quiet: number;
  createdAt: string;
  updatedAt: string;
  /** Times it woke its agent today (UTC). */
  today: number;
}

export interface RuleView extends Omit<ServerRule, "sealed"> {
  name: string;
  instruction: string;
  /** False when the text does not open with the scope the node gave: the rule was changed by someone else than the owner. */
  opened: boolean;
}

export interface WakeView {
  id: string;
  ruleId: string;
  appId: string;
  chain: string;
  depth: number;
  state: "gathering" | "held" | "ready" | "running" | "done" | "failed" | "dropped" | "stopped";
  why: string | null;
  changes: number;
  more: boolean;
  firstAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

export interface LiveView {
  apps: LiveAppView[];
  rules: RuleView[];
  wakes: WakeView[];
}

export async function loadLive(api: Api, vault: Unlocked, data: Pick<VaultData, "apps">): Promise<LiveView> {
  const r = await api.get<{ apps: LiveAppView[]; rules: ServerRule[]; wakes: WakeView[] }>("live");
  const rules: RuleView[] = [];
  for (const { sealed, ...rule } of r.rules) {
    const app = data.apps.find((a) => a.id === rule.appId);
    try {
      if (!app) throw new Error("no app");
      const text = await openWakeText(await openAppSecret(vault.key, app), rule.id, rule.scope, sealed);
      rules.push({ ...rule, ...text, opened: true });
    } catch {
      rules.push({ ...rule, name: "A rule that does not open", instruction: "", opened: false });
    }
  }
  return { apps: r.apps, rules, wakes: r.wakes };
}

export interface RuleDraft {
  id?: string;
  appId: string;
  name: string;
  instruction: string;
  scope: WakeScope;
  enabled?: boolean;
  daily?: number;
  quiet?: number;
}

/** Makes or changes a rule. The scope is bound to the encrypted text, so both are always written together. */
export async function saveRule(api: Api, vault: Unlocked, app: Pick<AppView, "id" | "secret">, d: RuleDraft): Promise<string> {
  const id = d.id ?? randomId();
  const scope = cleanWakeScope(d.scope);
  const sealed = await sealWakeText(await openAppSecret(vault.key, app), id, scope, { name: d.name, instruction: d.instruction });
  await api.put(`live/rules/${id}`, { appId: app.id, scope, sealed, enabled: d.enabled ?? true, daily: d.daily ?? LIVE.defaultDaily, quiet: d.quiet ?? LIVE.defaultQuietSeconds });
  return id;
}

export const deleteRule = (api: Api, id: string) => api.del(`live/rules/${id}`);
export const setChanges = (api: Api, appId: string, changes: boolean) => api.put(`live/apps/${appId}`, { changes });
export const pauseApp = (api: Api, appId: string, paused: boolean) => api.post(`apps/${appId}/pause`, { paused });
