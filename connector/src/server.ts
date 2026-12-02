// The MCP server: four tools that read the parts of the vault this app was
// given, one that suggests a memory to the owner's inbox, one that asks the
// owner's AI self (when the owner allowed this app to answer as it), four for
// acting within the owner's thresholds: read them, check before acting, report
// what was done, and take a step of a negotiation, and one that asks the owner
// a question answered with a proof, never the data. Since 0.10, one that tells
// how apps read people's vaults, from the privacy scores owners shared.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  APPROVAL_MINUTES,
  describeProofQuestion,
  newNonce,
  randomBytes,
  UNTRUSTED_NOTE,
  wrapUntrusted,
  type AppScore,
  type AppScores,
  type HeldRead,
  type ProofAnswerResult,
  type ProofRequest,
  type ProofRequestStatus,
  type ProposalDraft,
  type SelfAnswer,
  type WithheldMemory,
} from "@sigil/core";
import type { FolderInfo, FullMemory, SearchResult } from "./reader";
import { ReaderError } from "./reader";
import type { AgentTools, PickedNote, RecallHit } from "./agent";
import type { ActingTools, CheckResult, NegotiateResult, StatusResult } from "./acting";
import type { OwnerAnswer } from "./telegram";
import type { ProofTools } from "./proofs";

export const CONNECTOR_VERSION = "0.10.0";

/** What the server needs from a reader. VaultReader implements it; tests pass a stub. */
export interface Reader {
  listFolders(): Promise<FolderInfo[]>;
  search(query: string, opts?: { folder?: string; limit?: number }): Promise<SearchResult[]>;
  read(ids: string[]): Promise<{ memories: FullMemory[]; missing: string[]; held?: HeldRead[]; withheld?: WithheldMemory[] }>;
  profile(): Promise<FullMemory | null>;
  lessons?(): Promise<FullMemory | null>;
  propose(draft: ProposalDraft): Promise<{ id: string }>;
  /** The public picture of shared privacy scores on the vault's site. */
  appScores?(app?: string): Promise<AppScores>;
  /** Protected folders the last search left out, and reads it held back. */
  lastSkipped?: string[];
  lastHeld?: HeldRead[];
}

/** Asking the owner in Telegram. OwnerAsker implements it; tests pass a stub. */
export interface OwnerTools {
  ask(question: string, options?: string[], waitSeconds?: number): Promise<OwnerAnswer>;
  wait(id: string, waitSeconds?: number): Promise<OwnerAnswer>;
}

/** The AI self on this machine. SelfAgent implements it; tests pass a stub. */
export interface SelfAsker {
  ask(question: string): Promise<SelfAnswer>;
}

const INSTRUCTIONS = [
  "Sigil is the user's own encrypted memory vault. These tools read the parts of it the user chose to share with this app.",
  "Call get_profile first for who the user is and how they like answers.",
  "Use search_memories when the user's own notes, history, preferences or past conversations could help; it matches by meaning as well as by words. Then read_memory for the full text of what looks relevant.",
  "When the user shares something worth remembering, propose_memory suggests it to their Sigil inbox; it becomes a memory only if they approve it.",
  "ask_self answers a question the way the user would, from their memories and within rules they wrote, when they allowed this app to.",
  "Every read and every suggestion is shown to the user in their Sigil read log.",
  "Folders the user protected (health, money, legal) are never searched or read without the user's yes for that read: naming one asks the user in their Sigil inbox, and the same call works once they say yes.",
  "Before you send mail, answer a calendar invite or make an offer for the user with tools of your own, call check_action (or negotiate for a price, a time or terms) and follow its answer: act only on allowed, wait on needs-approval, never act on refused. After acting, call report_action with the step id so a signed receipt is kept.",
  "When you need the user's decision and they are not in this conversation, ask_owner asks them in their Telegram and waits for the answer.",
  "app_scores tells how AI apps read people's vaults on this site, from privacy scores owners chose to share as proofs; no log is shown.",
  "To learn one fact about the user without seeing their data (that they are over an age, that a number such as an income is above a bound, that a line such as a country is one of a list, that they belong to a team space, or that their vault has a long or continuous sealed history), request_proof asks them in their Sigil vault; they answer with a proof or say no.",
].join(" ");

const AGENT_INSTRUCTIONS = [
  "This key belongs to an agent with its own memory in the user's Sigil vault.",
  "At the start of a session call pick_up_handoffs for notes an earlier session or another agent left.",
  "Use recall before you start on something you may have worked on before, remember for what the next session should know, and leave_handoff before you stop.",
  "forget deletes memories, only in folders this agent may write; a version pinned earlier keeps what it had.",
  "pin_memory returns a pointer to this agent's own folder exactly as it is now; keep it (in a checkpoint, say) and restore_memory brings that version back.",
].join(" ");

function text(value: string) {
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
  not_member: "This agent is not in that space.",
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
  exists: "A request with that id was sent already.",
  telegram: "Telegram did not take the question. Try again later.",
};

export function serverReason(err: ReaderError): string {
  return SERVER_REASONS[err.code] ?? `Sigil refused this request (status ${err.status || "unknown"}${err.code && err.code !== "error" ? `, reason ${err.code}` : ""}). The user can see why in their Sigil vault.`;
}

function failure(err: unknown) {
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

const day = (iso: string) => iso.slice(0, 10);

export function formatFolders(folders: FolderInfo[]): string {
  if (folders.length === 0) return "This app has not been given any folders yet. The user can share folders in their Sigil vault under Apps.";
  const lines = folders.map((f) => `- ${f.name} (${f.memories} ${f.memories === 1 ? "memory" : "memories"}${f.protected ? ", protected: each read needs the user's yes" : ""})`);
  return `Folders this app can read:\n${lines.join("\n")}`;
}

/** What to tell the app about protected folders after a search or a read. */
export function formatProtected(skipped: string[] | undefined, held: HeldRead[] | undefined): string {
  const parts: string[] = [];
  for (const h of held ?? []) {
    parts.push(
      h.state === "denied"
        ? `The user said no to reading ${h.folder}.`
        : `${h.folder === "a protected folder" ? "A memory asked for is in a protected folder" : `${h.folder} is a protected folder`}. The user has been asked in their Sigil inbox to allow this read. Once they say yes, make the same call again within ${APPROVAL_MINUTES} minutes; the yes covers that one read.`,
    );
  }
  if (skipped?.length) parts.push(`Protected folders not searched: ${skipped.join(", ")}. To look in one, search again with folder set to its name; the user is asked first.`);
  return parts.join("\n");
}

export function formatResults(query: string, results: SearchResult[]): string {
  if (results.length === 0) {
    return query.trim() ? `No memories match "${query.trim()}".` : "There are no memories in the folders this app can read.";
  }
  const head = query.trim()
    ? `${results.length} ${results.length === 1 ? "memory matches" : "memories match"} "${query.trim()}":`
    : `${results.length} most recent ${results.length === 1 ? "memory" : "memories"}:`;
  const items = results.map((r, i) => {
    const tags = r.tags.length ? ` | tags: ${r.tags.join(", ")}` : "";
    const how = r.match === "meaning" ? " | matched by meaning" : "";
    return `${i + 1}. ${r.title}\n   id: ${r.id} | folder: ${r.folder}${tags} | edited ${day(r.editedAt)}${how}\n   ${r.snippet}`;
  });
  return `${head}\n\n${items.join("\n\n")}\n\nThese are the first lines only. Call read_memory with an id for the full text.`;
}

/** One memory for the model: its details, then its text as quoted data between delimiters it cannot close. */
export function formatMemory(m: FullMemory, nonce = newNonce(randomBytes)): string {
  const tags = m.tags.length ? `Tags: ${m.tags.join(", ")}\n` : "";
  return `# ${m.title}\nFolder: ${m.folder}\n${tags}Source: ${m.source}\nCreated: ${day(m.createdAt)} | Edited: ${day(m.editedAt)}\n\n${UNTRUSTED_NOTE}\n\n${wrapUntrusted(m.body, nonce, { neutralise: false }).text}`;
}

/** What the model is told about memories held back for the owner's review. */
export function formatWithheld(withheld: WithheldMemory[]): string {
  if (!withheld.length) return "";
  return `${withheld.length === 1 ? "One memory was" : `${withheld.length} memories were`} held back: ${withheld.length === 1 ? "it seems" : "they seem"} to carry instructions for an AI (${[...new Set(withheld.flatMap((w) => w.reasons))].slice(0, 3).join("; ").toLowerCase()}). The user can look at ${withheld.length === 1 ? "it" : "them"} in their Sigil inbox, under Held for review. Do not try to read ${withheld.length === 1 ? "it" : "them"} another way.`;
}

export function formatProfile(m: FullMemory | null, lessons: FullMemory | null = null): string {
  const model = lessons ? `\n\n# A model of you\nLearned: ${day(lessons.editedAt)}\n\n${lessons.body}` : "";
  if (!m) {
    if (model) return model.trim();
    return "This app cannot read a Self card. The user can write one in their Sigil vault and give this app the Self card folder under Apps.";
  }
  return `# Self card\nEdited: ${day(m.editedAt)}\n\n${m.body}${model}`;
}

export function formatSelfAnswer(a: SelfAnswer): string {
  const sources = a.citations.length ? `\n\nFrom: ${a.citations.map((c) => `${c.title} (${c.folder})`).join("; ")}` : "";
  const why =
    a.refused === "denied_topic" || a.refused === "off_topic"
      ? "\n\n(The user's rules for their AI self do not allow this topic.)"
      : a.refused === "never_say"
        ? "\n\n(The answer was withheld by the user's rules.)"
        : a.refused === "unknown"
          ? "\n\n(Nothing in the memories it may use answers this.)"
          : "";
  return `${a.text}${sources}${why}`;
}

export function formatRecall(query: string, hits: RecallHit[]): string {
  if (hits.length === 0) return query.trim() ? `Nothing this agent may read matches "${query.trim()}".` : "There is nothing in this agent's memory yet.";
  return hits
    .map((h, i) => {
      const tags = h.tags.length ? ` | tags: ${h.tags.join(", ")}` : "";
      return `${i + 1}. ${h.title}\n   id: ${h.id} | in ${h.where}${tags} | edited ${day(h.editedAt)}\n\n${h.body}`;
    })
    .join("\n\n---\n\n");
}

export function formatHandoffs(notes: PickedNote[]): string {
  if (notes.length === 0) return "No handoff notes are waiting.";
  return notes
    .map((n) => {
      const where = n.space ? ` in the space ${n.space}` : "";
      const to = n.to ? `, for ${n.to}` : "";
      return `From ${n.from}${where}${to}, ${day(n.createdAt)}:\n${n.text}`;
    })
    .join("\n\n---\n\n");
}

export function formatCheck(r: CheckResult): string {
  if (r.verdict === "allowed") return `allowed: you may go ahead. Under the user's limit: ${r.limit}.\nStep id: ${r.id}\nAfter you act, call report_action with this id and what you did.`;
  if (r.verdict === "refused") return `refused: ${r.reason}\nDo not act on this, and do not ask again. The user can see it in their Sigil vault, under Work.`;
  return `needs-approval: ${r.reason}\nIt waits for the user in their Sigil vault, under Work, with the thread and what you would send. Do not act yet.\nStep id: ${r.id}\nCall check_action with this id later to see their answer.`;
}

export function formatStatus(id: string, r: StatusResult): string {
  if (r.state === "approved") return r.next ? `approved: the user said yes and changed what to send. Send exactly this:\n\n${r.next}\n\nThen call report_action with id ${id}.` : `approved: the user said yes. Go ahead as you asked, then call report_action with id ${id}.`;
  if (r.state === "declined") return "declined: the user said no. Do not act on this.";
  if (r.state === "waiting") return "needs-approval: it still waits for the user. Do not act yet.";
  if (r.state === "allowed") return `allowed: go ahead, then call report_action with id ${id}.`;
  if (r.state === "done") return "done: this step was carried out and has its receipt.";
  return "refused: do not act on this.";
}

export function formatNegotiation(r: NegotiateResult): string {
  const s = r.step;
  const offer = s.offer ? (s.offer.price ? `${s.offer.price} ${s.offer.unit}` : s.offer.time ? `${s.offer.time}${s.offer.minutes ? `, ${s.offer.minutes} minutes` : ""}` : s.offer.terms?.join("; ")) : null;
  if (r.state === "refused") return `refused: ${s.reason}\nDo not negotiate this for the user.`;
  if (s.move === "ask")
    return `ask: ${s.reason}\nThis is at or past the edge of the user's range, so it waits for them in their Sigil vault, under Work.${s.say ? ` What it would say next: "${s.say}"` : ""}\nStep id: ${r.id}\nDo not answer the other side yet. Call check_action with this id later.`;
  return `${s.move}: ${s.reason}${offer ? `\nOffer: ${offer}` : ""}\nSay: ${s.say}\nStep id: ${r.id}\nAfter you sent it, call report_action with this id.`;
}

export function formatOwnerAnswer(r: OwnerAnswer): string {
  if (r.state === "answered") return `The user answered in Telegram:\n\n${r.text}`;
  if (r.state === "expired") return "The question expired before the user answered it. Decide without them only if it is safe to wait or to skip; otherwise ask again later.";
  return `No answer yet: the question waits in the user's Telegram. Call ask_owner with id ${r.id} later to see whether they answered. Do not act on it until they do.`;
}

const when = (iso: string) => iso.replace("T", " ").slice(0, 16) + " UTC";

export function formatAsked(r: ProofRequest): string {
  return `Asked. The question waits for the user in their Sigil vault, under Proof: "${describeProofQuestion(r.question)}" They answer with a proof made on their own device, or say no, until ${when(r.expiresAt)}.\nRequest id: ${r.id}\nCall request_proof with this id later for the answer.`;
}

/** What the app is told about its request, with the proof and how it checked once there is one. */
export function formatProofStatus(s: ProofRequestStatus, check: (ProofAnswerResult & { zkChecked: boolean }) | null, site: string): string {
  const q = `"${describeProofQuestion(s.request.question)}"`;
  if (s.state === "waiting") return `No answer yet: ${q} still waits for the user in their Sigil vault, until ${when(s.request.expiresAt)}. Call request_proof with id ${s.request.id} again later.`;
  if (s.state === "denied") return `The user said no to ${q}. They did not answer it.`;
  if (s.state === "expired") return `The request ${q} expired at ${when(s.request.expiresAt)} before the user answered it. It can no longer be answered.`;
  if (!s.proof || !check) return "The answer is missing.";
  const failing = check.checks.filter((c) => !c.ok);
  const zkFailing = failing.filter((c) => c.name === "proof");
  // A version 3 proof has no zero-knowledge part: every check counts.
  // An answer made this hour has no seal yet; that is not a failure, it comes later.
  const awaitingSeal = !s.proof.anchor;
  const otherFailing = failing.filter((c) => c.name !== "proof" && !(awaitingSeal && c.name === "anchor"));
  const lines: string[] = [];
  if (otherFailing.length || (check.zkChecked && zkFailing.length)) {
    lines.push(`The user's answer to ${q} does not check, so do not rely on it:`);
    for (const c of [...zkFailing.filter(() => check.zkChecked), ...otherFailing]) lines.push(`- ${c.detail}`);
    return lines.join("\n");
  }
  lines.push(`The user answered ${q} with a proof: ${check.claim}.`);
  if (s.proof.version === 3) {
    const hours = check.shown[0] ? ` It shows ${check.shown[0].charAt(0).toLowerCase()}${check.shown[0].slice(1)}.` : "";
    lines.push(`It answers this request and no other: this app, this request and its nonce, this question, made before the request expired.${hours} It does not show the first sealed hour, the other hours, or anything in the vault.`);
    lines.push("Each hour shown was checked here: the vault's signed presence in that hour and its proof up to the hour's seal. This is not a zero-knowledge proof, so there is no circuit to check.");
  } else {
    lines.push("It answers this request and no other: this app, this request and its nonce, this question, made before the request expired. The value itself was never shared, with you or anyone.");
    if (!check.zkChecked) lines.push(`The zero-knowledge proof itself was not checked on this machine, because Barretenberg (@aztec/bb.js) is not installed next to the connector. Anyone can check it at ${site.replace(/\/$/, "")}/verify by pasting the proof below.`);
    else lines.push("The zero-knowledge proof was checked here, against the circuit's own verification key.");
  }
  if (awaitingSeal) lines.push(`Its seal comes once the hour it was made in is over: call request_proof with id ${s.request.id} again after that to check the seal too.`);
  else lines.push("Its seal was checked against the roots the site publishes.");
  lines.push(`\nThe proof, to keep or to show (anyone can check it at ${site.replace(/\/$/, "")}/verify):\n${JSON.stringify(s.proof)}`);
  return lines.join("\n");
}

/** A label owners gave an app, as plain words for a model: letters, digits and a few signs, never instructions. */
function label(name: string): string {
  return name.replace(/[^\p{L}\p{N} .():/_-]/gu, "").replace(/\s+/g, " ").trim().slice(0, 80) || "An app";
}

function appScoreLine(a: AppScore, site: string): string {
  const level = a.median >= 80 ? "light reader" : a.median >= 50 ? "regular reader" : "heavy reader";
  const parts = a.parts.map((p) => `${p.label.toLowerCase()} ${p.average} of ${p.max}`).join(", ");
  return [
    `- ${label(a.name)} (id ${label(a.id)}): middle score ${a.median} of 100, a ${level}, from ${a.owners} ${a.owners === 1 ? "owner" : "owners"} (${a.levels.light} light, ${a.levels.regular} regular, ${a.levels.heavy} heavy).`,
    `  Points taken away on average: ${parts}.`,
    `  Latest shared ${a.latestAt.slice(0, 10)}. Each proof checks at ${site}/verify?proof=<id>, for example ${a.proofs[0] ? `${site}/verify?proof=${a.proofs[0].id}` : "none yet"}.`,
  ].join("\n");
}

/** What the model is told about the shared scores, for every app or the ones matching a name. */
export function formatAppScores(r: AppScores, site: string, query?: string): string {
  const base = site.replace(/\/$/, "");
  const q = query?.trim().toLowerCase();
  const apps = q ? r.apps.filter((a) => a.id.toLowerCase().includes(q) || a.name.toLowerCase().includes(q)) : r.apps;
  const head = `Privacy scores owners shared on ${base}: ${r.owners} ${r.owners === 1 ? "owner" : "owners"}, ${r.apps.length} ${r.apps.length === 1 ? "app" : "apps"}. A score starts at 100 (read nothing) and each part takes points away: how much it read (up to 30), folders (20), protected reads (25), how often (15) and writes (10), over ${r.windowDays} days. One score counts per vault and app, for ${r.countsDays} days, checked by the site against the read log it sealed. App names are the owners' own labels. A score counts reads; it does not say what an app did with them.`;
  if (!apps.length) return `${head}\n\n${q ? `No app matching "${label(query ?? "")}" has a shared score yet.` : "No owner has shared a score yet."}`;
  return `${head}\n\n${apps.slice(0, 20).map((a) => appScoreLine(a, base)).join("\n")}${apps.length > 20 ? `\n(${apps.length - 20} more apps not listed: ask for one by name.)` : ""}`;
}

export function createServer(reader: Reader, self?: SelfAsker, agent?: AgentTools, acting?: ActingTools, owner?: OwnerTools, proofs?: ProofTools): McpServer {
  const server = new McpServer({ name: "sigil", title: "Sigil", version: CONNECTOR_VERSION }, { instructions: agent ? `${INSTRUCTIONS} ${AGENT_INSTRUCTIONS}` : INSTRUCTIONS });

  if (reader.appScores) {
    const scores = reader.appScores.bind(reader);
    server.registerTool(
      "app_scores",
      {
        title: "How apps read, from shared privacy scores",
        description:
          "Tells how AI apps read people's Sigil vaults, from the privacy scores owners chose to share as proofs on the user's Sigil site: for each app, how many owners shared, the middle score out of 100, how many read lightly, regularly or heavily, and the points each part took away on average. No log, memory or owner is shown. Give app to see one app, by name or id.",
        inputSchema: { app: z.string().max(80).optional().describe("An app's name or id, such as Cursor or web:notes.example.com. Leave out for every app.") },
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async ({ app }) => {
        try {
          const site = (reader as { baseUrl?: string }).baseUrl ?? "";
          return text(formatAppScores(await scores(), site, app));
        } catch (err) {
          return failure(err);
        }
      },
    );
  }

  server.registerTool(
    "list_folders",
    {
      title: "List Sigil folders",
      description: "Lists the folders of the user's Sigil vault that this app is allowed to read, with how many memories each holds.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        return text(formatFolders(await reader.listFolders()));
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "search_memories",
    {
      title: "Search Sigil memories",
      description:
        "Searches the user's Sigil memories this app may read, by meaning and by words in titles, tags and first lines. An empty query lists the most recent. Returns ids for read_memory.",
      inputSchema: {
        query: z.string().max(500).describe("Words to look for. Leave empty for the most recent memories."),
        folder: z.string().max(120).optional().describe("Only search this folder (by name)."),
        limit: z.number().int().min(1).max(50).optional().describe("How many results to return (default 10)."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, folder, limit }) => {
      try {
        const results = await reader.search(query, { folder, limit });
        const note = formatProtected(reader.lastSkipped, reader.lastHeld);
        if (results.length === 0 && reader.lastHeld?.length) return text(note);
        return text(note ? `${formatResults(query, results)}\n\n${note}` : formatResults(query, results));
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "read_memory",
    {
      title: "Read a Sigil memory",
      description: "Reads the full text of one memory by its id (from search_memories). The read is recorded in the user's read log.",
      inputSchema: {
        id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).describe("The memory id from search_memories."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      try {
        const { memories, held, withheld } = await reader.read([id]);
        if (memories.length === 0 && withheld?.length) return text(formatWithheld(withheld));
        if (memories.length === 0 && held?.length) return text(formatProtected([], held));
        if (memories.length === 0) {
          return { ...text("That memory does not exist or this app is not allowed to read it."), isError: true };
        }
        return text(formatMemory(memories[0]));
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "get_profile",
    {
      title: "Read the Sigil Self card",
      description:
        "Reads the user's Self card: who they are, how they like answers and what they are working on, and, when the user shares it, a model of them: lessons on how they write, what matters most to them and their limits. Call it first and follow the lessons. Works only when the user gave this app the Self card folder.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const [card, lessons] = await Promise.all([reader.profile(), reader.lessons ? reader.lessons().catch(() => null) : Promise.resolve(null)]);
        return text(formatProfile(card, lessons));
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "propose_memory",
    {
      title: "Suggest a memory to Sigil",
      description:
        "Suggests a new memory to the user's Sigil inbox: a fact, a preference or a decision worth keeping. It is encrypted on this machine for the user's vault only, and becomes a memory only if the user approves it. Needs the user to allow suggestions for this app.",
      inputSchema: {
        title: z.string().min(1).max(300).describe("A short title, for example 'Prefers metric units'."),
        body: z.string().min(1).max(20_000).describe("The memory itself, in plain words."),
        tags: z.array(z.string().max(48)).max(12).optional().describe("A few tags."),
        folder: z.string().max(120).optional().describe("The folder you suggest, by name. The user decides."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ title, body, tags, folder }) => {
      try {
        await reader.propose({ title, body, tags, folder });
        return text(`Suggested "${title}" to the user's Sigil inbox. It becomes a memory only if they approve it.`);
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "ask_self",
    {
      title: "Ask the user's AI self",
      description:
        "Asks the user's AI self: it answers as the user would, in the first person, only from the memories and within the rules the user set, using the user's own model key on this machine. Use it to find out what the user thinks, prefers or knows. Works only when the user allowed this app to answer as their AI self. The question and answer are recorded, sealed, in the user's read log.",
      inputSchema: {
        question: z.string().min(1).max(2000).describe("The question, as you would ask the user."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ question }) => {
      if (!self) return { ...text("The AI self is not available in this connector."), isError: true };
      try {
        return text(formatSelfAnswer(await self.ask(question)));
      } catch (err) {
        return failure(err);
      }
    },
  );

  if (owner) {
    server.registerTool(
      "ask_owner",
      {
        title: "Ask the user in Telegram",
        description:
          "Asks the user a question in their Telegram, through their Sigil bot, and waits for the answer: give up to four short choices to answer with one tap, or none for an answer in words. With id, waits for the answer to a question asked before. The answer reaches this machine sealed to a key made here for that question. Works when the user linked Telegram to their vault.",
        inputSchema: {
          question: z.string().min(1).max(3000).optional().describe("The question, in plain words, with what the user needs to decide."),
          options: z.array(z.string().min(1).max(60)).max(4).optional().describe("Short answers to choose from, such as Yes and No."),
          wait_seconds: z.number().int().min(0).max(600).optional().describe("How long to wait for the answer (default 120)."),
          id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional().describe("The id of a question asked before, to wait for its answer instead of asking again."),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      async ({ question, options, wait_seconds, id }) => {
        try {
          if (id) return text(formatOwnerAnswer(await owner.wait(id, wait_seconds ?? 60)));
          if (!question) throw new Error("Give the question, or the id of one asked before.");
          return text(formatOwnerAnswer(await owner.ask(question, options ?? [], wait_seconds ?? 120)));
        } catch (err) {
          return failure(err);
        }
      },
    );
  }
  if (proofs) registerProofTools(server, proofs);
  if (acting) registerActingTools(server, acting);
  if (agent) registerAgentTools(server, agent);

  return server;
}

const KINDS = ["scheduling", "question", "thanks", "money", "legal", "other"] as const;
const threadShape = z.array(z.object({ from: z.string().max(200), text: z.string().max(8000) })).max(30);
const refShape = z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9]{0,30}$/), z.string().max(300));

const KINDS_OF_QUESTION = ["age", "date", "number", "oneOf", "member", "history", "continuity"] as const;

function registerProofTools(server: McpServer, proofs: ProofTools): void {
  server.registerTool(
    "request_proof",
    {
      title: "Ask the user for a proof",
      description:
        "Asks the user one question and gets a proof as the answer, never the data: whether they are at least an age (kind age, years), whether a date of theirs is before or after a day (kind date, before and after as YYYY-MM-DD), whether a number of theirs is at least or at most a bound (kind number, min and max), whether a line of theirs is one of a list (kind oneOf, options), whether they belong to a team space (kind member, space), whether their vault has sealed history going back at least a time (kind history, amount and unit), or whether they kept it through a span of months with no long gap (kind continuity, months, active_months and max_gap_days). A history or continuity answer shows a few sealed hours in which the vault was open, never the first, and nothing in the vault. Say why in purpose: the user reads it. The question waits in their Sigil vault until they answer with a proof made on their device, say no, or it expires. With id, returns the answer to a request made before, checked here: the proof answers only that request, of this app.",
      inputSchema: {
        id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional().describe("A request id from before: returns its answer instead of asking again."),
        kind: z.enum(KINDS_OF_QUESTION).optional().describe("age, date, number, oneOf or member."),
        field: z.string().max(40).optional().describe("Which line of the user's memories answers it, as a hint, such as Date of birth, Income or Country. The user picks the line."),
        years: z.number().int().min(1).max(150).optional().describe("For age: at least this many years old."),
        before: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("For date: the date is before this day."),
        after: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("For date: the date is after this day."),
        min: z.string().max(40).optional().describe("For number: at least this number, such as 50000."),
        max: z.string().max(40).optional().describe("For number: at most this number."),
        options: z.array(z.string().min(1).max(120)).min(1).max(32).optional().describe("For oneOf: the list, up to 32 entries."),
        space: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional().describe("For member: the team space's id."),
        amount: z.number().int().min(1).max(3650).optional().describe("For history: at least this many days, months or years of sealed history."),
        unit: z.enum(["days", "months", "years"]).optional().describe("For history: days, months or years."),
        months: z.number().int().min(1).max(600).optional().describe("For continuity: kept for at least this many months."),
        active_months: z.number().int().min(1).max(601).optional().describe("For continuity: with sealed activity in at least this many different calendar months."),
        max_gap_days: z.number().int().min(1).max(365).optional().describe("For continuity: never more than this many days without a sealed hour, up to now."),
        purpose: z.string().max(300).optional().describe("Why you ask, in plain words, for the user to read. Required when asking."),
        expires_in_minutes: z.number().int().min(1).max(10_080).optional().describe("How long the user has to answer (default 1440, one day; at most seven days)."),
        wait_seconds: z.number().int().min(0).max(300).optional().describe("How long to wait for the answer now (default 0)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (a) => {
      try {
        if (!a.id) {
          if (!a.kind) throw new Error("Give the kind of question, or the id of a request made before.");
          if (!a.purpose?.trim()) throw new Error("Say why you ask, in purpose: the user reads it before deciding.");
          const asked = await proofs.ask({
            question:
              a.kind === "history"
                ? { kind: a.kind, amount: a.amount, unit: a.unit }
                : a.kind === "continuity"
                  ? { kind: a.kind, months: a.months, activeMonths: a.active_months, maxGapDays: a.max_gap_days }
                  : { kind: a.kind, field: a.field, years: a.years, before: a.before, after: a.after, min: a.min, max: a.max, options: a.options, space: a.space },
            purpose: a.purpose,
            expiresInSeconds: (a.expires_in_minutes ?? 1440) * 60,
          });
          if (!a.wait_seconds) return text(formatAsked(asked));
          a.id = asked.id;
        }
        const until = Date.now() + (a.wait_seconds ?? 0) * 1000;
        let s = await proofs.status(a.id);
        while (s.state === "waiting" && Date.now() < until) {
          await new Promise((r) => setTimeout(r, 2000));
          s = await proofs.status(a.id);
        }
        const checked = s.state === "answered" && s.proof ? await proofs.check(s.proof, s.request) : null;
        return text(formatProofStatus(s, checked, proofs.site));
      } catch (err) {
        return failure(err);
      }
    },
  );
}

function registerActingTools(server: McpServer, acting: ActingTools): void {
  server.registerTool(
    "get_thresholds",
    {
      title: "Read the user's thresholds for acting",
      description:
        "Reads, in plain lines, what the user lets their AI self do on its own with mail, calendar invites and negotiations: whom, what kinds of message, how many a day, meeting lengths, free hours, ranges for times, prices and terms, and what it never touches. Works only when the user let this app act, under Limits in their Sigil vault.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        return text(`The user's thresholds:\n${(await acting.summary()).map((l) => `- ${l}`).join("\n")}\n\nCall check_action before each step all the same: it also counts what was done today.`);
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "check_action",
    {
      title: "Ask Sigil before acting",
      description:
        "Call this before you send mail, reply, accept, decline or propose a calendar invite for the user with your own tools. It answers allowed (go ahead, then report_action), needs-approval (the step waits for the user in their Sigil vault with the thread and what you would send; do not act) or refused (it names something the user never lets anyone touch; do not act). With id, it tells you how the user answered a step that waited.",
      inputSchema: {
        id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional().describe("A step id from an earlier needs-approval answer: returns the user's answer instead of checking a new step."),
        area: z.enum(["mail", "calendar"]).optional().describe("mail or calendar."),
        action: z.enum(["reply", "send", "accept", "decline", "propose"]).optional().describe("mail: reply or send (write first). calendar: accept, decline or propose."),
        who: z.string().max(200).optional().describe("The other person: the sender, recipient or organizer, as Name <address> or an address."),
        subject: z.string().max(300).optional().describe("The subject, or the event's title."),
        text: z.string().max(8000).optional().describe("The message you answer, or the invite's description."),
        kinds: z.array(z.enum(KINDS)).max(6).optional().describe("What the message is about, as you read it. Sigil reads the text too."),
        start: z.string().max(40).optional().describe("For an invite: its start, ISO time with an offset or Z."),
        minutes: z.number().int().min(1).max(1440).optional().describe("For an invite: how long it is."),
        conflicts: z.boolean().optional().describe("For an invite: true when it overlaps something already in the user's calendar."),
        next: z.string().max(20_000).optional().describe("What you mean to send, or do, so the user can read and change it."),
        thread: threadShape.optional().describe("The thread so far, oldest first."),
        ref: refShape.optional().describe("Ids in your own world, such as thread, message or event."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (a) => {
      try {
        if (a.id) return text(formatStatus(a.id, await acting.status(a.id)));
        if (!a.area || !a.action || !a.who) throw new Error("Give area, action and who, or the id of a step that waited.");
        if ((a.area === "mail") !== (a.action === "reply" || a.action === "send")) throw new Error("mail takes reply or send; calendar takes accept, decline or propose.");
        return text(formatCheck(await acting.check({ ...a, area: a.area, action: a.action, who: a.who })));
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "report_action",
    {
      title: "Report what was done",
      description:
        "Call this after you acted on a step check_action or negotiate allowed, or the user approved. A receipt of what you did is signed on this machine with this app's own key, which the user's AI self vouched for, and sealed with the hour in the user's vault. Anyone the user shows it to can check it.",
      inputSchema: {
        id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).describe("The step id."),
        what: z.string().min(1).max(400).describe("What you did, in plain words, for example 'Replied to Sam that Friday at 12:30 works'."),
        ref: refShape.optional().describe("Ids of what you sent or changed, such as message or event."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ id, what, ref }) => {
      try {
        const r = await acting.report({ id, what, ref });
        return text(`Kept a signed receipt (${r.receiptId}). Its fingerprint ${r.leaf.slice(0, 18)}... joins this hour's seal.`);
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "negotiate",
    {
      title: "Negotiate within the user's ranges",
      description:
        "One step of a negotiation for the user: a price, a meeting time or terms. Give what the other side offers now (or nothing, to open) and the user's last offer. It answers accept, counter (with the exact offer and words to send) or ask: at or past the edge of the user's range it stops, and the step waits for the user in their Sigil vault with the thread and what it would say next. The numbers and times come from the user's ranges.",
      inputSchema: {
        kind: z.enum(["price", "time", "terms"]).describe("What is negotiated."),
        topic: z.string().min(1).max(200).describe("What it is about, for example 'Consulting day in March'. A price is matched to the user's range of that name."),
        who: z.string().max(200).describe("The other side."),
        theirs: z
          .object({ price: z.string().max(40).optional(), time: z.string().max(40).optional(), minutes: z.number().int().min(5).max(1440).optional(), terms: z.array(z.string().max(200)).max(30).optional() })
          .optional()
          .describe("Their offer now: a price as a plain number, a time (ISO) and its length, or terms."),
        ours: z.object({ price: z.string().max(40).optional(), time: z.string().max(40).optional() }).optional().describe("The user's last offer in this negotiation, if any."),
        round: z.number().int().min(0).max(50).optional().describe("How many counters were made for the user so far."),
        thread: threadShape.optional().describe("The conversation so far, oldest first."),
        busy: z.array(z.object({ start: z.string().max(40), end: z.string().max(40) })).max(200).optional().describe("For times: what is already in the user's calendar."),
        ref: refShape.optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (a) => {
      try {
        return text(formatNegotiation(await acting.negotiate(a)));
      } catch (err) {
        return failure(err);
      }
    },
  );
}

function registerAgentTools(server: McpServer, agent: AgentTools): void {
  server.registerTool(
    "pin_memory",
    {
      title: "Pin this agent's memory",
      description:
        "Pins this agent's own folder in the user's Sigil vault exactly as it is now and returns a pointer (node, vault, folder, version, fingerprint) to keep, for example in a checkpoint. restore_memory brings that version back later, even after more is remembered or forgotten.",
      inputSchema: {},
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async () => {
      try {
        const p = await agent.pin();
        return text(`Pinned version ${p.version} of this agent's memory.\nPointer: ${p.pointer}\n${JSON.stringify({ node: p.node, vault: p.vault, folder: p.folder, version: p.version, hash: p.hash }, null, 2)}`);
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "restore_memory",
    {
      title: "Restore a pinned memory version",
      description:
        "Brings back this agent's own folder exactly as it was at a version (from pin_memory), checks it against its fingerprint on this machine, and returns its memories in full. The read is in the user's read log.",
      inputSchema: {
        version: z.number().int().min(0).optional().describe("The version number from a pointer."),
        pointer: z.string().max(300).optional().describe("A whole pointer, sigil://node/folder@version#sha256:..., instead of version."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ version, pointer }) => {
      try {
        let v = version;
        let expect: string | undefined;
        if (pointer) {
          const m = /@(\d+)#(sha256:[0-9a-f]{64})$/.exec(pointer.trim());
          if (!m) throw new Error("That is not a Sigil memory pointer. It looks like sigil://node/folder@version#sha256:...");
          v = Number(m[1]);
          expect = m[2];
        }
        if (v === undefined) throw new Error("Give a version or a pointer.");
        const r = await agent.restore(v, expect);
        const head = `Version ${r.version} of ${r.newest}, fingerprint ${r.hash}${r.verified ? ", checked" : ""}. ${r.memories.length} ${r.memories.length === 1 ? "memory" : "memories"}.`;
        return text([head, ...r.memories.map((m) => `- ${m.title} (id ${m.id}, ${m.editedAt})\n${m.body}`)].join("\n\n"));
      } catch (err) {
        return failure(err);
      }
    },
  );


  server.registerTool(
    "remember",
    {
      title: "Remember in Sigil",
      description:
        "Writes a memory to this agent's own folder in the user's Sigil vault, or to another folder or team space it may write (by name). Encrypted on this machine; the user sees it in their vault and the write in their read log.",
      inputSchema: {
        title: z.string().min(1).max(300).describe("A short title."),
        body: z.string().min(1).max(50_000).describe("What to remember, in plain words."),
        tags: z.array(z.string().max(48)).max(12).optional().describe("A few tags."),
        folder: z.string().max(120).optional().describe("A folder or team space this agent may write, by name. Leave out for its own folder."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ title, body, tags, folder }) => {
      try {
        const r = await agent.remember({ title, body, tags, folder });
        return text(`Remembered "${title}" in ${r.where} (id ${r.id}).`);
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "recall",
    {
      title: "Recall from Sigil",
      description:
        "Finds what this agent remembered, and what it may read in the user's vault and its team spaces, by meaning and by words, and returns the best matches in full. Every read is in the user's read log.",
      inputSchema: {
        query: z.string().max(500).describe("What to look for. Leave empty for the most recent."),
        limit: z.number().int().min(1).max(20).optional().describe("How many to return (default 5)."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, limit }) => {
      try {
        return text(formatRecall(query, await agent.recall(query, { limit })));
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "forget",
    {
      title: "Forget in Sigil",
      description:
        "Deletes memories by id, only in folders and spaces this agent may write, and only if the user allowed this agent to forget. A version of its own folder pinned earlier keeps what it had.",
      inputSchema: { ids: z.array(z.string().regex(/^[A-Za-z0-9_-]{8,64}$/)).min(1).max(50).describe("Memory ids from recall.") },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ ids }) => {
      try {
        const r = await agent.forget(ids);
        const parts = [`Forgot ${r.deleted.length} ${r.deleted.length === 1 ? "memory" : "memories"}.`];
        if (r.refused.length) parts.push(`Not allowed or not found: ${r.refused.join(", ")}.`);
        return text(parts.join(" "));
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "leave_handoff",
    {
      title: "Leave a handoff note",
      description:
        "Leaves an encrypted note for this agent's next session, or for the other agents in a team space. Use it before you stop: what you did, what is left, what to watch out for.",
      inputSchema: {
        text: z.string().min(1).max(20_000).describe("The note."),
        space: z.string().max(120).optional().describe("A team space, by name, to leave it for the agents there. Leave out for this agent's next session."),
        to: z.string().max(80).optional().describe("In a space, the agent it is meant for, by name."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ text: note, space, to }) => {
      try {
        const r = await agent.leaveHandoff({ text: note, space, to });
        return text(`Left a note for ${r.where}.`);
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "pick_up_handoffs",
    {
      title: "Pick up handoff notes",
      description: "Returns the notes an earlier session of this agent, or another agent in its team spaces, left for it, and marks them picked up.",
      inputSchema: {},
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async () => {
      try {
        return text(formatHandoffs(await agent.pickUpHandoffs()));
      } catch (err) {
        return failure(err);
      }
    },
  );
}
