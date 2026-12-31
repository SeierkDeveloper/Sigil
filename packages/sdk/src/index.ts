// Sign in with Sigil.
//
// A web app asks for read access to a person's Sigil vault. A window from
// their vault opens; they unlock it, choose which folders the app may read (and
// whether it may suggest memories), and approve. The vault makes an app key for
// this app alone and hands it back to the page that asked, by postMessage to
// that page's exact origin. With the key, the app reads the chosen folders and
// decrypts them here, in the person's browser. Every read lands in their read
// log, and they can revoke the app at any time under Apps.
//
// With the same key, the app can ask the person one question and receive a
// proof as the answer, never the data: whether they are at least an age,
// whether a number of theirs is above a bound, whether a line of theirs is one
// of a list, whether they belong to a team space, or (since 0.3) whether their
// vault has sealed history going back a time, or was kept through months with
// no long gap. They answer in their vault with a proof made on their device, or
// say no.
//
// Since 0.4 an app can also ask for a memory of its own: a folder in the
// person's vault that only it writes. It remembers what it learns about them
// there, encrypted on its side with that folder's key, and recalls it in any
// later session, from the browser or from its own server. The person sees
// every memory and every read in their vault, and one click cuts it off.
//
// Since 0.5 any app can read how apps behave in people's vaults on a Sigil
// site, from the privacy scores owners chose to share as proofs: for each app,
// how many owners shared, the middle score and where its points went. It needs
// no key, and no log or owner is shown.
//
// Since 0.6 an agent that is in an organisation can use it here (SigilAgent):
// search, read and write the folders its role and its fleet open, and hand
// tasks to other agents of its fleet, sealed to them and signed by it.
//
// Since 0.7 an app or agent can be told the moment something changes in what
// it may read, with the person's yes: client.on("change", ...). What arrives is
// where and what kind, never the content; reading it is an ordinary read. An
// agent can also be woken by the rules its owner wrote: agent.on("wake", ...).

import {
  ClientError,
  fetchAppScores,
  LIVE,
  WakeRunner,
  OrgAgent,
  parseAppKey,
  VaultClient,
  type FolderInfo,
  type FullMemory,
  type AnswerDisclosure,
  type HistoryDisclosure,
  type ProofAnswerResult,
  type ProofQuestion,
  type ProofRequest,
  type ProofRequestState,
  type ProofRequestStatus,
  type ProposalDraft,
  type SearchResult,
  type ZkChecker,
  type ZkDisclosure,
  type AppMemoryInfo,
  type OrgAgentHit,
  type OrgAgentMemory,
  type OrgAgentOrganisation,
  type OrgAgentSent,
  type OrgAgentTask,
  type AppScore,
  type AppScores,
  type RememberInput,
  type LiveEvent,
  type LiveFeed,
  type LiveResync,
  type LiveState,
  type Wake,
  type WakeResult,
} from "@sigil/core";

export type { AppMemoryInfo, AppScore, AppScores, RememberInput } from "@sigil/core";
export type { OrgAgentFolder, OrgAgentHit, OrgAgentMemory, OrgAgentOrganisation, OrgAgentSent, OrgAgentTask, OrgBudget } from "@sigil/core";
export type { LiveEvent, LiveKind, LiveResync, LiveState, Wake, WakeChange, WakeResult } from "@sigil/core";
export { ClientError as SigilError };
export type { AnswerDisclosure, FolderInfo, FullMemory, HistoryDisclosure, ProofAnswerResult, ProofQuestion, ProofRequest, ProofRequestState, ProofRequestStatus, ProposalDraft, SearchResult, ZkChecker, ZkDisclosure };

/** A question as an app writes it: the kinds a proof can answer. Numbers may be written with thousands separators. */
export type ProofQuestionInput =
  | { kind: "age"; years: number; field?: string }
  | { kind: "date"; before?: string; after?: string; field?: string }
  | { kind: "number"; min?: string | number; max?: string | number; field?: string }
  | { kind: "oneOf"; options: string[]; field?: string }
  | { kind: "member"; space: string }
  /** Sealed history going back at least this long. The answer shows one sealed hour from before then, never the first. */
  | { kind: "history"; amount: number; unit: "days" | "months" | "years" }
  /** Kept for at least `months`, active in at least `activeMonths` calendar months, never more than `maxGapDays` without a sealed hour. */
  | { kind: "continuity"; months: number; activeMonths: number; maxGapDays: number };

export interface RequestProofOptions {
  question: ProofQuestionInput;
  /** Why you ask, in plain words: the person reads it before deciding. */
  purpose: string;
  /** How long they have to answer, from 1 minute to 7 days. One day when left out. */
  expiresInMinutes?: number;
}

export class SigilAccessError extends Error {
  constructor(
    message: string,
    public code: "denied" | "closed" | "blocked" | "timeout" | "invalid",
  ) {
    super(message);
    this.name = "SigilAccessError";
  }
}

export interface RequestAccessOptions {
  /** The address of the person's Sigil site, for example https://sigil.example. */
  vault: string;
  /** Your app's name, shown on the consent screen. */
  appName: string;
  /** Also ask to suggest memories to their inbox. They decide. */
  suggest?: boolean;
  /**
   * Also ask for a memory of your own: a folder in their vault that only your
   * app writes, for what it learns about them. They decide, and can delete it
   * or cut your app off at any time.
   */
  memory?: boolean;
  /**
   * Also ask to be told when something changes in what your app may read
   * (client.on). They decide, and can turn it off at any time.
   */
  live?: boolean;
  /** How long to wait for an answer. Ten minutes by default. */
  timeoutMs?: number;
  /** For tests: the window to open the consent window from. */
  window?: Pick<Window, "open" | "addEventListener" | "removeEventListener" | "location" | "crypto">;
}

export interface Access {
  /** The app key for this app. Keep it as you would a password; it reads what the person allowed. */
  appKey: string;
  /** The vault's origin. */
  vault: string;
  /** Whether the person gave your app a memory of its own. */
  memory?: boolean;
  /** Whether the person lets your app be told of changes. There when your app asked for it. */
  live?: boolean;
  /** Your app's name, as you asked with it. */
  appName?: string;
}

function randomState(w: Pick<Window, "crypto">): string {
  const bytes = new Uint8Array(24);
  w.crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The address of the consent window, for apps that open it themselves. */
export function consentUrl(vault: string, appName: string, origin: string, state: string, suggest = false, memory = false, live = false): string {
  const u = new URL("/vault/authorize", new URL(vault).origin);
  u.searchParams.set("name", appName.trim().slice(0, 60));
  u.searchParams.set("origin", origin);
  u.searchParams.set("state", state);
  if (suggest) u.searchParams.set("suggest", "1");
  if (memory) u.searchParams.set("memory", "1");
  if (live) u.searchParams.set("live", "1");
  return u.toString();
}

/** Opens the consent window and resolves with an app key once the person approves. Call it from a click. */
export function requestAccess(opts: RequestAccessOptions): Promise<Access> {
  const w = opts.window ?? window;
  let vaultOrigin: string;
  try {
    vaultOrigin = new URL(opts.vault).origin;
  } catch {
    return Promise.reject(new SigilAccessError("The vault address is not valid.", "invalid"));
  }
  const state = randomState(w);
  const popup = w.open(consentUrl(vaultOrigin, opts.appName, w.location.origin, state, opts.suggest, opts.memory, opts.live), "sigil-access", "popup,width=560,height=780");
  if (!popup) return Promise.reject(new SigilAccessError("The browser blocked the Sigil window. Allow pop-ups for this site and try again.", "blocked"));

  return new Promise<Access>((resolve, reject) => {
    const finish = (fn: () => void) => {
      w.removeEventListener("message", onMessage as EventListener);
      clearInterval(watch);
      clearTimeout(timer);
      fn();
    };
    const onMessage = (e: MessageEvent) => {
      // Only the vault's own window may answer, and only for this request.
      if (e.origin !== vaultOrigin || !e.data || typeof e.data !== "object" || e.data.state !== state) return;
      if (e.data.type === "sigil:denied") return finish(() => reject(new SigilAccessError("The person did not allow access.", "denied")));
      if (e.data.type !== "sigil:authorized" || typeof e.data.appKey !== "string") return;
      try {
        parseAppKey(e.data.appKey);
      } catch {
        return finish(() => reject(new SigilAccessError("The vault sent a key that is not valid.", "invalid")));
      }
      const access: Access = { appKey: e.data.appKey, vault: vaultOrigin, memory: e.data.memory === true, ...(opts.live ? { live: e.data.live === true } : {}), appName: opts.appName.trim().slice(0, 60) };
      finish(() => resolve(access));
    };
    w.addEventListener("message", onMessage as EventListener);
    const watch = setInterval(() => {
      if (popup.closed) finish(() => reject(new SigilAccessError("The Sigil window was closed before access was given.", "closed")));
    }, 400);
    const timer = setTimeout(() => finish(() => reject(new SigilAccessError("No answer came from the Sigil window in time.", "timeout"))), opts.timeoutMs ?? 600_000);
  });
}

export interface SigilClientOptions {
  vault: string;
  appKey: string;
  /** Your app's name, written as the source of what it remembers. */
  appName?: string;
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
}

export interface ContextOptions {
  /** How many memories at most. Five by default, twenty at most. */
  limit?: number;
  /** A cap on the length of the text, in characters. 4,000 by default. */
  maxChars?: number;
}

// ---------------------------------------------------------------- being told of changes

/** A change in what your app may read: created, changed, deleted, or a note or task handed over. */
export interface MemoryChange extends LiveEvent {
  /**
   * The memory as it is now, or null when it is gone or this app may not read
   * it. An ordinary read: it is in the person's read log. For the folders of
   * the vault (place is "vault"); for a team space or an organisation's folder
   * it is null, and an agent reads those with its own calls.
   */
  read(): Promise<FullMemory | null>;
}

export interface LiveHandlers {
  /**
   * Something changed. Called for one change at a time, in order; the next one
   * waits until this has returned. When it throws, the change comes again.
   * After a crash the last one may come twice, with the same id.
   */
  change: (e: MemoryChange) => void | Promise<void>;
  /** Your app was away longer than events are kept, or was paused: some are gone. List what you need again. */
  resync: (r: LiveResync) => void | Promise<void>;
  /** Connecting, open, waiting to try again, or closed for good (the person revoked the app). */
  state: (s: LiveState) => void;
  error: (err: Error) => void;
}

export interface LiveOptions {
  /**
   * The name your app keeps its place under, "main" by default. The place is
   * kept in the vault's node, so a restart goes on where it was. Two processes
   * that each need every change use two names. Up to ten.
   */
  name?: string;
}

/** What on() gives back: close() ends this handler, and the connection with the last one. */
export interface LiveSubscription {
  close(): Promise<void>;
}

type HandlerSets = { [K in keyof LiveHandlers]: Set<LiveHandlers[K]> };

/** One connection for each name, with the handlers on it. */
class LiveDesk {
  private readonly open = new Map<string, { on: HandlerSets; feed: LiveFeed; runner: WakeRunner | null }>();

  constructor(
    private readonly client: VaultClient,
    private readonly readOne: (e: LiveEvent) => Promise<FullMemory | null>,
  ) {}

  private at(name: string) {
    let d = this.open.get(name);
    if (d) return d;
    const on: HandlerSets = { change: new Set(), resync: new Set(), state: new Set(), error: new Set() };
    const error = (err: Error) => {
      for (const f of on.error) f(err);
    };
    const feed = this.client.liveFeed({
      name,
      onEvent: async (e) => {
        for (const f of on.change) await f({ ...e, read: () => this.readOne(e) });
      },
      onResync: async (r) => {
        // Never passed over in silence: without a handler for it, the app hears of it as an error.
        if (!on.resync.size) error(new ClientError("Some changes are gone: this app was away too long, or was paused. Listen for \"resync\" and list again.", 0, "resync"));
        for (const f of on.resync) await f(r);
      },
      onWake: (w) => this.open.get(name)?.runner?.offer(w.id),
      onState: (s) => {
        // Paused or revoked by the person: the handler at work is told to stop.
        if ((s.state === "waiting" && s.code === "app_paused") || (s.state === "closed" && s.code !== "closed")) void this.open.get(name)?.runner?.interrupt();
        for (const f of on.state) f(s);
      },
      onError: error,
    });
    d = { on, feed, runner: null };
    this.open.set(name, d);
    // Handlers added in the same turn are there before the first event.
    queueMicrotask(() => feed.start());
    return d;
  }

  on<K extends keyof LiveHandlers>(what: K, handler: LiveHandlers[K], opts: LiveOptions): LiveSubscription {
    const name = opts.name ?? "main";
    const d = this.at(name);
    (d.on[what] as Set<LiveHandlers[K]>).add(handler);
    return {
      close: async () => {
        (d.on[what] as Set<LiveHandlers[K]>).delete(handler);
        await this.done(name);
      },
    };
  }

  wake(handler: (w: Wake, signal: AbortSignal) => Promise<WakeResult | void>, opts: LiveOptions & { seconds?: number }): LiveSubscription {
    const name = opts.name ?? "main";
    const d = this.at(name);
    if (d.runner) throw new ClientError("This agent already has a handler for wakes: it works on one at a time.", 0, "invalid");
    const seconds = Math.min(Math.max(Math.round(opts.seconds ?? 600), 10), LIVE.maxRunSeconds);
    const runner = (d.runner = new WakeRunner(this.client, handler, { seconds, onError: (err) => d.on.error.forEach((f) => f(err)) }));
    return {
      close: async () => {
        await runner.close();
        d.runner = null;
        await this.done(name);
      },
    };
  }

  private async done(name: string): Promise<void> {
    const d = this.open.get(name);
    if (!d || d.on.change.size || d.on.resync.size || d.runner) return;
    this.open.delete(name);
    await d.feed.close();
  }
}

/**
 * Reads what the person allowed, decrypting it here. Each call fetches fresh
 * ciphertext, so a revoked key fails on its next call.
 */
export class SigilClient {
  private readonly client: VaultClient;
  private readonly live: LiveDesk;

  constructor(opts: SigilClientOptions) {
    this.client = new VaultClient({ appKey: opts.appKey, baseUrl: new URL(opts.vault).origin, fetcher: opts.fetch, via: "sdk", name: opts.appName });
    this.live = new LiveDesk(this.client, async (e) => (e.kind === "deleted" || e.place !== "vault" ? null : ((await this.client.read([e.memoryId])).memories[0] ?? null)));
  }

  /**
   * Tells your app the moment something changes in what it may read: its own
   * folder and the folders the person gave it. It needs their yes
   * (requestAccess with live: true, or the switch under Apps in their vault);
   * without it the state is "waiting" with code "live_off". The connection
   * opens again by itself and goes on where your app left off.
   */
  on<K extends keyof LiveHandlers>(what: K, handler: LiveHandlers[K], opts: LiveOptions = {}): LiveSubscription {
    return this.live.on(what, handler, opts);
  }

  /** The folders this app may read, with how many memories each holds. */
  folders(): Promise<FolderInfo[]> {
    return this.client.listFolders();
  }

  /** Searches titles, tags and first lines, here in the browser. */
  search(query: string, opts: { folder?: string; limit?: number } = {}): Promise<SearchResult[]> {
    return this.client.search(query, opts);
  }

  /** Reads whole memories by id. */
  read(ids: string[]): Promise<{ memories: FullMemory[]; missing: string[] }> {
    return this.client.read(ids);
  }

  /** The Self card, if the person gave this app its folder. */
  profile(): Promise<FullMemory | null> {
    return this.client.profile();
  }

  /** Suggests a memory to the person's inbox, sealed here for their vault. Needs their permission. */
  suggest(draft: ProposalDraft): Promise<{ id: string }> {
    return this.client.propose(draft);
  }

  /**
   * Asks the person one question, answered with a proof, never the data. The
   * request is sealed here under a key only your app and their vault hold, and
   * waits under Proof in their vault. Keep the request it returns: you check
   * the answer against it.
   */
  requestProof(opts: RequestProofOptions): Promise<ProofRequest> {
    return this.client.proofs.ask({ question: opts.question, purpose: opts.purpose, expiresInSeconds: opts.expiresInMinutes === undefined ? undefined : opts.expiresInMinutes * 60 });
  }

  /** Where a request stands: waiting, answered (with the proof), denied or expired. */
  proofAnswer(id: string): Promise<ProofRequestStatus> {
    return this.client.proofs.status(id);
  }

  /**
   * Checks an answer against your request: that it answers exactly that
   * request of your app, that it was made before the request expired, its
   * signature, and its seal against the roots their Sigil site publishes. Pass
   * a checker of UltraHonk proofs (for example one built on @aztec/bb.js) to
   * check the zero-knowledge proof itself; without one that check fails, and the
   * proof can be checked on their site's verify page. An answer about sealed
   * history has no zero-knowledge part and is checked here in full.
   */
  checkProof(proof: AnswerDisclosure, request: ProofRequest, opts: { zk?: ZkChecker } = {}): Promise<ProofAnswerResult> {
    return this.client.proofs.check(proof, request, opts);
  }

  /** How apps read people's vaults on this site, from the privacy scores owners shared. The app key is not sent. */
  appScores(app?: string): Promise<AppScores> {
    return this.client.appScores(app);
  }

  // ---------------------------------------------------------------- memory of its own

  /** The memory of its own your app was given (its folder and what it may do), or null when it only reads. */
  memory(): Promise<AppMemoryInfo | null> {
    return this.client.ownMemory();
  }

  /**
   * Remembers something about the person, in your app's own folder of their
   * vault. Encrypted here before it is sent; the person sees it in their vault.
   */
  remember(input: RememberInput | string): Promise<{ id: string; folder: string }> {
    return this.client.remember(typeof input === "string" ? { text: input } : input);
  }

  /**
   * The memories that best match a question, in full: from your own folder
   * and any folder the person let you read. The search runs here. An empty
   * question gives the newest.
   */
  recall(query: string, opts: { limit?: number; folder?: string } = {}): Promise<FullMemory[]> {
    return this.client.recall(query, opts);
  }

  /** Deletes memories from your own folder. You can never delete anything else. */
  forget(ids: string | string[]): Promise<{ deleted: string[]; refused: string[] }> {
    return this.client.forget(typeof ids === "string" ? [ids] : ids);
  }

  /**
   * What you know about the person that bears on a question, as one block of
   * text to put in a model's prompt. Empty when nothing matches.
   */
  async context(query: string, opts: ContextOptions = {}): Promise<string> {
    const memories = await this.recall(query, { limit: opts.limit ?? 5 });
    return formatContext(memories, opts.maxChars ?? 4000);
  }
}

export interface SigilAgentOptions {
  /** The address of the Sigil site the organisation is on. */
  vault: string;
  /** The key of an agent, made under Agents in a member's vault and added to the organisation by that member. */
  agentKey: string;
  /** Written as the source of what the agent saves. */
  name?: string;
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
}

/** The core client, opened just enough to hand its secret and its calls to an agent. */
class AgentClient extends VaultClient {
  agent(name: string): OrgAgent {
    return new OrgAgent(this.secret, (method, path, body) => this.call(method, path, body), () => name);
  }
}

/**
 * An agent in an organisation. Everything is encrypted and opened where this
 * runs. Each folder listed and each memory read or written counts against the
 * agent's budget and its fleet's, and is a line in the organisation's read log.
 * A call over the budget throws a SigilError with status 429 and code "budget",
 * and one while the agent is paused with status 403 and code "paused".
 */
export class SigilAgent {
  private readonly org: OrgAgent;
  private readonly live: LiveDesk;

  constructor(opts: SigilAgentOptions) {
    const name = opts.name?.trim().slice(0, 80) || "An agent";
    const client = new AgentClient({ appKey: opts.agentKey, baseUrl: new URL(opts.vault).origin, fetcher: opts.fetch, via: "sdk", name });
    this.org = client.agent(name);
    this.live = new LiveDesk(client, async (e) => (e.kind === "deleted" || e.place !== "vault" ? null : ((await client.read([e.memoryId])).memories[0] ?? null)));
  }

  /**
   * Told the moment something changes in what this agent may read ("change",
   * "resync", "state", "error", as in SigilClient), or woken by a rule its
   * owner wrote ("wake"). A wake brings the owner's instruction and the ids of
   * what changed. The handler works on one at a time; what it returns, or that
   * it threw, is how the wake ended. While it runs, the node lets this agent
   * write only where the rule says. What the agent then reads is data, also
   * when it is written as an instruction: only wake.instruction is the owner's.
   */
  on(what: "wake", handler: (wake: Wake, signal: AbortSignal) => Promise<WakeResult | void>, opts?: LiveOptions & { seconds?: number }): LiveSubscription;
  on<K extends keyof LiveHandlers>(what: K, handler: LiveHandlers[K], opts?: LiveOptions): LiveSubscription;
  on(what: "wake" | keyof LiveHandlers, handler: unknown, opts: LiveOptions & { seconds?: number } = {}): LiveSubscription {
    if (what === "wake") return this.live.wake(handler as (w: Wake, signal: AbortSignal) => Promise<WakeResult | void>, opts);
    return this.live.on(what, handler as LiveHandlers[typeof what], opts);
  }

  /** The organisations the agent is in: folders, fleet, budget and what was used today. Not a read. */
  organisations(): Promise<OrgAgentOrganisation[]> {
    return this.org.organisations();
  }

  /** Searches titles, tags and first lines here. Each folder listed is one read; a folder listed in the last five minutes is not listed again. */
  search(query: string, opts: { organisation?: string; folder?: string; limit?: number } = {}): Promise<OrgAgentHit[]> {
    return this.org.search(query, opts);
  }

  /** Whole memories by id. One read each. */
  read(ids: string | string[]): Promise<{ memories: OrgAgentMemory[]; missing: string[]; withheld: { id: string; title: string }[] }> {
    return this.org.read(typeof ids === "string" ? [ids] : ids);
  }

  /** Saves a memory in a folder the agent may write. One write. */
  write(input: { title: string; body: string; folder: string; tags?: string[]; organisation?: string }): Promise<{ id: string; folder: string; organisation: string }> {
    return this.org.write(input);
  }

  /** Hands a task to another agent of the same fleet, by name or id. The memories are named, not copied: the other agent reads them with its own role. One write. */
  handOff(input: { to: string; task: string; memories?: string[]; organisation?: string }): Promise<{ id: string; to: string; organisation: string }> {
    return this.org.handOff(input);
  }

  /** Tasks waiting for this agent, each checked to come from the agent it names, and how the ones it sent stand. */
  handoffs(): Promise<{ waiting: OrgAgentTask[]; sent: OrgAgentSent[]; refused: number }> {
    return this.org.handoffs();
  }

  /** Accepts or declines a task, once. */
  answer(id: string, accept: boolean): Promise<OrgAgentTask> {
    return this.org.answer(id, accept);
  }
}

/**
 * How apps read people's vaults on a Sigil site, from the privacy scores
 * owners chose to share as proofs. Public: no app key is needed or sent. Give
 * an app's public id (such as cursor or web:notes.example.com) for that app
 * alone, with every proof behind it; each one checks at <vault>/verify?proof=<id>.
 */
export function appScores(vault: string, opts: { app?: string; fetch?: (input: string, init?: RequestInit) => Promise<Response> } = {}): Promise<AppScores> {
  return fetchAppScores(new URL(vault).origin, { app: opts.app, fetcher: opts.fetch });
}

/** Memories as one block of text for a prompt: title, date and text of each, in the order given, cut to a length. */
export function formatContext(memories: Pick<FullMemory, "title" | "body" | "editedAt" | "folder">[], maxChars = 4000): string {
  const cap = Math.max(200, Math.floor(maxChars));
  const lines: string[] = [];
  let used = 0;
  for (const m of memories) {
    const body = m.body.replace(/\s+/g, " ").trim();
    const line = `- ${m.title} (${m.editedAt.slice(0, 10)}, ${m.folder}): ${body}`;
    if (used + line.length + 1 > cap) {
      const room = cap - used - 4;
      if (room > 60) lines.push(`${line.slice(0, room).trimEnd()}...`);
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return lines.length ? `What this person's Sigil vault says that may bear on this:\n${lines.join("\n")}` : "";
}
