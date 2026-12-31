// What a tool answers when it worked and when it did not.

import { ReaderError } from "./reader";

/** One text answer of a tool. */
export function text(value: string) {
  return { content: [{ type: "text" as const, text: value }] };
}

/**
 * What the AI model is told when the server refused a call: a fixed sentence
 * for the reason the server gave by code, never the server's own words. A
 * server (or anyone in the way) could otherwise put instructions for the model
 * in an error message.
 */
const SERVER_REASONS: Record<string, string> = {
  app_revoked: "This app key was revoked or does not exist. The user can create a new one in their Sigil vault under Apps.",
  rate_limited: "Too many requests to Sigil just now. Wait a moment and try again.",
  too_large: "That request was too large for Sigil.",
  invalid: "Sigil did not accept that request as it was written.",
  not_found: "Sigil did not find what was asked for, or this app may not see it.",
  not_protected: "This app may not read a protected folder with that name.",
  moved: "This vault moved to another Sigil node. The user can give this app the new address.",
  not_agent: "This key does not belong to an agent.",
  not_member: "This agent is not in that space or organisation.",
  role: "This app's role does not allow that.",
  propose_off: "This app may not suggest memories. The user can turn suggestions on in their Sigil vault, under Apps.",
  propose_limit: "This app has suggested a lot just now. Wait a while before suggesting more.",
  inbox_full: "The user's Sigil inbox is full. They need to go through it before more can be suggested.",
  remember_off: "This agent may not remember things in the vault. The user can allow it under Agents.",
  recall_off: "This agent may not recall memories. The user can allow it under Agents.",
  forget_off: "This agent may not forget memories. The user can allow it under Agents.",
  handoff_off: "This agent may not leave or pick up handoff notes. The user can allow it under Agents.",
  read_only: "This agent may not write that folder.",
  remember_limit: "This agent has written a lot just now. Wait a while before writing more.",
  wrong_folder: "That folder is not one this app may use.",
  not_approved: "The user has not said yes to that read yet. It waits in their Sigil inbox.",
  sync_off: "The user has not let this app keep that source in sync.",
  backup_off: "The user has not let this app back up the vault.",
  offline: "Nobody is answering for the user right now.",
  self_off: "The user has not let this app answer as their AI self.",
  acting_off: "The user has not let this app act for them. They can allow it in their Sigil vault, under Limits.",
  not_allowed: "The user has not allowed this step. Do not act on it.",
  done: "This step already has its receipt.",
  queue_full: "Too many steps wait for the user already. Wait until they go through Work in their Sigil vault.",
  server: "Something went wrong on the Sigil server. Try again later.",
  no_telegram: "The user has not linked Telegram to their Sigil vault, so they cannot be asked there.",
  telegram_off: "This Sigil node does not run a Telegram bot.",
  asks_off: "The user turned off questions in Telegram for this app.",
  asks_limit: "The user's plan does not let more apps ask them in Telegram.",
  frozen: "The user's AI self is frozen after a lockdown. Do not act for them.",
  expired: "That request expired before the user answered it.",
  decided: "The user already answered that request.",
  budget: "The budget of this agent or of its fleet in the organisation does not cover this today. Nothing was served. It starts again at 00:00 UTC; the owner or an admin can change it. Do not try to get around it.",
  paused: "This agent, or the fleet it is in, is paused in the organisation. Stop, and tell the user. Whoever paused it can resume it.",
  fleet: "Agents hand tasks to each other inside one fleet, and that agent is not in this agent's fleet.",
  receiver_role: "The other agent may not read one of the memories named, so nothing was sent. Hand it over without that memory, or ask the owner or an admin.",
  bad_signature: "Sigil did not accept the signature on that handoff.",
  tasks_full: "Too many tasks wait for that agent already.",
  answered: "This task was answered before.",
  gone: "The agent that sent this task is no longer in the organisation.",
  no_org: "That organisation was not found.",
  exists: "A request with that id was sent already.",
  app_paused: "The user paused this app in their Sigil vault, so nothing is served to it. Stop, and tell the user.",
  live_off: "No rule of the user wakes this agent. They can make one in their Sigil vault, under Agents.",
  live_many: "This agent has too many open connections already.",
  live_full: "The Sigil node holds as many live connections as it can. Try again later.",
  wake_scope: "The rule that woke this agent does not let it write there. Do not try to get around it; finish without it and say so.",
  wake_busy: "This agent works on something already. Finish that first with finish_work.",
  wake_gone: "That work is over, or was never this agent's. Call wait_for_work again.",
  wake_over: "That work was not running any more: its time ran out, or the user stopped it.",
  telegram: "Telegram did not take the question. Try again later.",
};

export function serverReason(err: ReaderError): string {
  return SERVER_REASONS[err.code] ?? `Sigil refused this request (status ${err.status || "unknown"}${err.code && err.code !== "error" ? `, reason ${err.code}` : ""}). The user can see why in their Sigil vault.`;
}

export function failure(err: unknown) {
  const message =
    err instanceof ReaderError
      ? err.fromServer
        ? serverReason(err)
        : err.message
      : err instanceof Error
        ? `Sigil could not complete this: ${err.message}`
        : "Sigil could not complete this.";
  return { content: [{ type: "text" as const, text: message }], isError: true };
}
