// The client side of an app key. The MCP connector, the browser extension and
// the Sign in with Sigil SDK all use this: it holds one app key, asks the
// server for the ciphertext that key was granted, and decrypts it where the
// app runs. Suggestions are sealed here, to the vault public key, after
// checking the vault vouched for that key. Nothing is cached between calls, so
// a revoked key stops working on the very next request.

import { clearedHash, flagged, isHeld, neutralise, reasons, scanMemory, scanText, stripHidden, TRUSTED_SOURCES } from "./immune";
import { isAiSite, type AiSite, type SiteRules } from "./aisites";
import { decodeBoxPublicKey, verifyAppBoxTag } from "./box";
import { randomId, importKey } from "./crypto";
import { cleanProposal, sealProposal, type ProposalDraft, type ProposalVia } from "./inbox";
import { appKeys, parseAppKey } from "./keys";
import { search } from "./search";
import { checkProofAnswer, type AnswerDisclosure, type DisclosureVerifyOptions, type ProofAnswerResult, type ZkChecker } from "./disclose";
import type { RootSource } from "./life";
import { LiveFeed, openWake, type LiveFeedOptions, type LiveFeedTransport, type Wake, type WakeResult, type WireWake } from "./livefeed";
import { newProofRequest, openProofAnswer, openProofRequest, proofRequestKey, sealProofRequest, type ProofRequest } from "./proofrequest";
import { redactMemory } from "./protect";
import {
  buildMemory,
  decryptHead,
  decryptMemory,
  encryptMemory,
  isProfileMemory,
  openFolderWithRaw,
  openGrant,
  sourceLabel,
  type FolderKind,
  type MemoryHead,
  type MemorySource,
  type OpenFolder,
  type SourceKind,
} from "./vault";

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

export class ClientError extends Error {
  constructor(
    message: string,
    public status = 0,
    public code = "error",
    /** True when the message is the server's own words. A connector does not pass those on to an AI model as they are. */
    public fromServer = false,
  ) {
    super(message);
    this.name = "ClientError";
  }
}

interface WireFolder {
  id: string;
  meta: string;
  wrappedKey: string;
  count: number;
  /** The owner protected it: its memories come only with the owner's yes for the read. */
  protected?: boolean;
}

interface WireHeld {
  folderId: string;
  memoryIds?: string[];
  requestId: string;
  state: string;
}

/** A read the server held back: the memories are in a protected folder and the owner has not said yes yet. */
export interface HeldRead {
  folderId: string;
  folder: string;
  memoryIds: string[];
  requestId: string;
  /** "pending" while the request waits in the owner's inbox; "denied" when the owner said no. */
  state: string;
}

interface WireMemory {
  id: string;
  folderId: string;
  head: string;
  body?: string;
}

export interface FolderInfo {
  id: string;
  name: string;
  memories: number;
  kind?: FolderKind;
  protected?: boolean;
}

export interface HeadInfo {
  id: string;
  folderId: string;
  folder: string;
  title: string;
  tags: string[];
  snippet: string;
  source: MemorySource;
  createdAt: string;
  editedAt: string;
  expiresAt?: string;
}

export interface SearchResult {
  id: string;
  title: string;
  folder: string;
  tags: string[];
  snippet: string;
  editedAt: string;
  /** How the memory matched: by its words, by meaning, or both. */
  match?: "words" | "meaning" | "both";
}

export interface FullMemory {
  id: string;
  title: string;
  folder: string;
  tags: string[];
  source: string;
  createdAt: string;
  editedAt: string;
  body: string;
  /** Where it came from, for the immune system. */
  kind?: SourceKind;
  /** Set when the owner approved this memory after a hold. */
  cleared?: string;
}

/** A memory the immune system held back for the owner's review: it never reaches the model. */
export interface WithheldMemory {
  id: string;
  title: string;
  reasons: string[];
}

export interface ClientOptions {
  appKey: string;
  baseUrl: string;
  fetcher?: Fetcher;
  userAgent?: string;
  /** How suggestions from this client reached the inbox. */
  via?: ProposalVia;
  /** The app's name, written as the source of what it remembers. */
  name?: string;
}

/** The memory of its own an app was given: one folder in the person's vault that only it writes. */
export interface AppMemoryInfo {
  folderId: string;
  /** The folder's name, as the person sees it in their vault. */
  folder: string;
  /** What the person allows: writing to it, reading (it and any folder they gave), deleting from it. */
  remember: boolean;
  recall: boolean;
  forget: boolean;
}

export interface RememberInput {
  /** What to remember, in plain words. */
  text: string;
  /** A short title. The first line of the text when left out. */
  title?: string;
  tags?: string[];
  /** When the memory should expire, as an ISO date. It then leaves what apps can read. */
  expiresAt?: string;
}

interface WireAgent {
  homeFolderId: string;
  rules: { remember: boolean; recall: boolean; forget: boolean };
}

const NO_MEMORY =
  "This app has no memory of its own in this vault. Ask for one with requestAccess({ memory: true }); the person decides on the consent screen.";

function titleFrom(text: string): string {
  const line = text.split(/\r?\n/).find((l) => l.trim()) ?? "";
  const t = line.trim().replace(/\s+/g, " ");
  return t.length > 80 ? `${t.slice(0, 77).trimEnd()}...` : t;
}

export class VaultClient {
  readonly appId: string;
  protected readonly secret: Uint8Array;
  readonly baseUrl: string;
  protected readonly fetcher: Fetcher;
  private readonly userAgent?: string;
  private readonly via: ProposalVia;
  private readonly name: string;

  constructor(opts: ClientOptions) {
    const { appId, secret } = parseAppKey(opts.appKey);
    this.appId = appId;
    this.secret = secret;
    this.baseUrl = opts.baseUrl.replace(/\/$/, "");
    this.fetcher = opts.fetcher ?? ((i, init) => fetch(i, init));
    this.userAgent = opts.userAgent;
    this.via = opts.via ?? "mcp";
    this.name = (opts.name ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  }

  protected async call<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<T> {
    const { authToken } = await appKeys(this.secret);
    const headers: Record<string, string> = { authorization: `Bearer ${authToken}` };
    if (this.userAgent) headers["user-agent"] = this.userAgent;
    if (body !== undefined) headers["content-type"] = "application/json";
    let res: Response;
    try {
      res = await this.fetcher(`${this.baseUrl}/api/connector/v1/${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw new ClientError(`Could not reach Sigil at ${this.baseUrl}: ${(err as Error).message}`, 0, "network");
    }
    const text = await res.text();
    let data: Record<string, unknown> = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      // fall through with an empty object
    }
    if (!res.ok) {
      throw new ClientError(typeof data.error === "string" ? data.error.slice(0, 500) : `Sigil answered ${res.status}.`, res.status, typeof data.code === "string" && /^[a-z_]{1,40}$/.test(data.code) ? data.code : "error", true);
    }
    return data as T;
  }

  // ---------------------------------------------------------------- live memory

  /** Opens a connection on which the node says what changed where this app may read, and which wakes wait for this agent. start() begins, close() ends it. */
  liveFeed(opts: LiveFeedOptions): LiveFeed {
    const transport: LiveFeedTransport = {
      open: async (path, signal) => {
        const { authToken } = await appKeys(this.secret);
        const headers: Record<string, string> = { authorization: `Bearer ${authToken}`, accept: "text/event-stream" };
        if (this.userAgent) headers["user-agent"] = this.userAgent;
        return this.fetcher(`${this.baseUrl}/api/connector/v1/${path}`, { headers, signal, cache: "no-store" });
      },
      ack: async (sub, seq, listed) => {
        await this.call("POST", "live/ack", { sub, seq, ...(listed ? { listed } : {}) });
      },
    };
    return new LiveFeed(transport, opts);
  }

  /** The id of the wake this agent can take now, or null. For a client that asks now and then instead of holding a connection. */
  async nextWake(): Promise<string | null> {
    return (await this.call<{ id: string | null }>("GET", "live/wake")).id;
  }

  /**
   * Takes a wake for up to this many seconds and opens the owner's
   * instruction. From now until endWake, the node lets this agent write only
   * where the rule says. A rule that does not open is reported as failed.
   */
  async takeWake(id: string, seconds: number): Promise<Wake> {
    const w = await this.call<WireWake>("POST", `live/wakes/${encodeURIComponent(id)}/start`, { seconds });
    try {
      return await openWake(this.secret, w);
    } catch {
      await this.endWake(id, "failed").catch(() => undefined);
      throw new ClientError("The rule behind this wake does not open with this agent's key, so it was not followed.", 0, "bad_rule");
    }
  }

  /** Says how a wake ended. */
  async endWake(id: string, result: WakeResult): Promise<void> {
    await this.call("POST", `live/wakes/${encodeURIComponent(id)}/end`, { result });
  }

  protected async openFolders(wire: WireFolder[]): Promise<Map<string, OpenFolder>> {
    const wrapKey = await importKey((await appKeys(this.secret)).wrapKey);
    const out = new Map<string, OpenFolder>();
    for (const f of wire) {
      const raw = await openGrant(this.appId, wrapKey, { folderId: f.id, wrappedKey: f.wrappedKey });
      out.set(f.id, await openFolderWithRaw(f, raw));
    }
    return out;
  }

  async listFolders(): Promise<FolderInfo[]> {
    const r = await this.call<{ folders: WireFolder[] }>("GET", "folders");
    const open = await this.openFolders(r.folders);
    return r.folders.map((f) => {
      const o = open.get(f.id)!;
      return { id: f.id, name: o.name, memories: f.count, ...(o.kind ? { kind: o.kind } : {}), ...(f.protected ? { protected: true } : {}) };
    });
  }

  /** Protected folders the last index left out, by name, and the reads the server held back last. */
  lastSkipped: string[] = [];
  lastHeld: HeldRead[] = [];

  /**
   * Titles, tags and first lines of every memory this app may see, decrypted
   * here and masked with each folder's redaction rules. One read-log entry.
   * Protected folders are left out; naming one in `folder` asks the owner for
   * a look at it (the server answers with the request until they say yes).
   */
  async heads(opts: { folder?: string; site?: AiSite } = {}): Promise<HeadInfo[]> {
    // For an AI site (the browser extension): only the folders the owner chose for that site, and the log names it.
    const forSite = opts.site && isAiSite(opts.site) ? `site=${opts.site}` : "";
    let r = await this.call<{ folders: WireFolder[]; memories: WireMemory[]; held?: WireHeld[] }>("GET", forSite ? `index?${forSite}` : "index");
    let folders = await this.openFolders(r.folders);
    const wanted = opts.folder?.trim().toLowerCase();
    const guarded = r.folders.filter((f) => f.protected).map((f) => folders.get(f.id)!);
    const asked = wanted ? guarded.find((f) => f.name.toLowerCase() === wanted || f.id === opts.folder) : undefined;
    this.lastHeld = [];
    if (asked) {
      r = await this.call("GET", `index?protected=${encodeURIComponent(asked.id)}${forSite ? `&${forSite}` : ""}`);
      folders = await this.openFolders(r.folders);
      this.lastHeld = (r.held ?? []).map((h) => ({ folderId: h.folderId, folder: asked.name, memoryIds: h.memoryIds ?? [], requestId: h.requestId, state: h.state }));
    }
    const shown = new Set(r.memories.map((m) => m.folderId));
    this.lastSkipped = guarded.filter((f) => !shown.has(f.id)).map((f) => f.name);
    const out: HeadInfo[] = [];
    for (const m of r.memories) {
      const folder = folders.get(m.folderId);
      if (!folder) continue;
      if (wanted && folder.name.toLowerCase() !== wanted && folder.id !== opts.folder) continue;
      const head: MemoryHead = await decryptHead(folder, m);
      // An expired memory waits in the owner's Expired view and is not offered to apps.
      if (head.expiresAt && new Date(head.expiresAt).getTime() <= Date.now()) continue;
      const { body: _body, ...masked } = redactMemory({ ...head, body: "" }, folder.redact);
      // What the heads show (title and first lines) is checked too; a held one is not offered at all.
      if (!TRUSTED_SOURCES.includes(head.source.kind) && !head.cleared && flagged(scanText(`${head.title}\n${head.snippet}`), "normal")) continue;
      out.push({ ...masked, title: stripHidden(masked.title), snippet: stripHidden(masked.snippet), id: m.id, folderId: folder.id, folder: folder.name });
    }
    return out;
  }

  /** Keyword search over titles, tags and first lines. The query never leaves this machine. */
  async search(query: string, opts: { folder?: string; limit?: number; site?: AiSite } = {}): Promise<SearchResult[]> {
    const heads = await this.heads(opts);
    const limit = Math.min(Math.max(opts.limit ?? 10, 1), 50);
    return search(
      heads.map((h) => ({ ...h, text: h.snippet })),
      query,
      limit,
    ).map(({ item }) => toResult(item, "words"));
  }

  /**
   * Reads whole memories, masked with each folder's redaction rules. Each one
   * read is written to the owner's read log. Memories in a protected folder
   * come back in `held` until the owner says yes for this read.
   */
  async read(ids: string[], opts: { site?: AiSite } = {}): Promise<{ memories: FullMemory[]; missing: string[]; held: HeldRead[]; withheld: WithheldMemory[] }> {
    const r = await this.call<{ folders: WireFolder[]; memories: WireMemory[]; missing: string[]; held?: WireHeld[] }>("POST", "read", opts.site && isAiSite(opts.site) ? { ids, site: opts.site } : { ids });
    const folders = await this.openFolders(r.folders);
    const memories: FullMemory[] = [];
    const withheld: WithheldMemory[] = [];
    let neutralised = 0;
    for (const m of r.memories) {
      const folder = folders.get(m.folderId);
      if (!folder) continue;
      const opened = await decryptMemory(folder, m);
      // The immune system, on this machine: a memory from outside with hidden instructions does not reach the model until the owner approves it in the vault.
      if (isHeld(opened)) {
        withheld.push({ id: opened.id, title: stripHidden(opened.title), reasons: reasons(scanMemory(opened)) });
        continue;
      }
      const approved = !!opened.cleared && opened.cleared === clearedHash(opened.body);
      const full = redactMemory(opened, folder.redact);
      // Below the hold level, flagged places are still replaced before any model sees them.
      const clean = approved || TRUSTED_SOURCES.includes(full.source.kind) ? { text: stripHidden(full.body), removed: 0 } : neutralise(full.body);
      if (clean.removed) neutralised++;
      memories.push({
        id: full.id,
        title: stripHidden(full.title),
        folder: folder.name,
        tags: full.tags,
        source: sourceLabel(full.source),
        createdAt: full.createdAt,
        editedAt: full.editedAt,
        body: clean.text,
        kind: full.source.kind,
        ...(approved ? { cleared: clearedHash(clean.text) } : {}),
      });
    }
    if (withheld.length || neutralised) void this.reportCaught(withheld.length + neutralised);
    const held = (r.held ?? []).map((h) => ({ folderId: h.folderId, folder: "a protected folder", memoryIds: h.memoryIds ?? [], requestId: h.requestId, state: h.state }));
    this.lastHeld = held;
    return { memories, missing: r.missing, held, withheld };
  }

  /** The folders each AI site may be shown, as the owner chose them in the vault. A site left out may be shown every folder this key holds. */
  async siteRules(): Promise<SiteRules> {
    const r = await this.call<{ sites?: Record<string, unknown> }>("GET", "sites");
    const out: SiteRules = {};
    for (const [site, ids] of Object.entries(r.sites ?? {})) if (isAiSite(site) && Array.isArray(ids)) out[site] = ids.filter((x): x is string => typeof x === "string");
    return out;
  }

  /** Puts what the immune system caught on the owner's record: a count, never the text. */
  protected async reportCaught(count: number): Promise<void> {
    try {
      await this.call("POST", "immune", { where: "connector", count: Math.min(count, 10_000) });
    } catch {
      // The record is best effort; the memory stays withheld either way.
    }
  }

  /** The Self card, when this app may read its folder. Null when it may not, or none exists. */
  async profile(): Promise<FullMemory | null> {
    const heads = await this.heads();
    const card = heads.filter((h) => isProfileMemory(h)).sort((a, b) => (a.editedAt < b.editedAt ? 1 : -1))[0];
    if (!card) return null;
    const { memories } = await this.read([card.id]);
    return memories[0] ?? null;
  }

  /** The lessons of a model of you, when the owner shares them and this app may read the Self card's folder. */
  async lessons(): Promise<FullMemory | null> {
    const heads = await this.heads();
    const it = heads.filter((h) => h.source.kind === "model").sort((a, b) => (a.editedAt < b.editedAt ? 1 : -1))[0];
    if (!it) return null;
    const { memories } = await this.read([it.id]);
    return memories[0] ?? null;
  }

  /**
   * The vault public key, checked against the tag the vault made with this app's
   * own secret. A key the server made up fails the check and nothing is sealed.
   */
  async inboxKey(): Promise<Uint8Array> {
    const r = await this.call<{ publicKey: string; tag: string | null }>("GET", "inbox");
    if (!r.tag || !(await verifyAppBoxTag(this.secret, r.publicKey, r.tag))) {
      throw new ClientError(
        "The vault public key could not be verified, so nothing was sent. Turn suggestions off and on again for this app in your vault.",
        0,
        "unverified_key",
      );
    }
    return decodeBoxPublicKey(r.publicKey);
  }

  /** Proof requests: ask the owner a question and receive a proof as the answer, never the value. */
  get proofs(): ProofRequests {
    return new ProofRequests({ appId: this.appId, baseUrl: this.baseUrl, fetcher: this.fetcher, secret: this.secret, call: (m, p, b) => this.call(m, p, b) });
  }

  /** How apps read people's vaults on this site, from the privacy scores owners shared. Public: the app key is not sent. */
  appScores(app?: string): Promise<AppScores> {
    return fetchAppScores(this.baseUrl, { app, fetcher: this.fetcher });
  }

  /** Seals a suggested memory on this machine and puts it in the owner's inbox. */
  async propose(draft: ProposalDraft): Promise<{ id: string }> {
    const payload = cleanProposal(draft, this.via);
    const publicKey = await this.inboxKey();
    const id = randomId();
    const sealed = sealProposal(publicKey, id, this.appId, payload);
    await this.call("POST", "proposals", { id, sealed });
    return { id };
  }

  // ---------------------------------------------------------------- an app's own memory

  private async agentRecord(): Promise<WireAgent | null> {
    try {
      return await this.call<WireAgent>("GET", "agent");
    } catch (err) {
      if (err instanceof ClientError && err.code === "not_agent") return null;
      throw err;
    }
  }

  private async homeFolder(home: string): Promise<OpenFolder> {
    const r = await this.call<{ folders: (WireFolder & { mode?: string })[] }>("GET", "folders");
    const wire = r.folders.find((f) => f.id === home && f.mode === "write");
    if (!wire) throw new ClientError("This app's own memory folder is not available. The person may have removed it.", 403, "read_only");
    return (await this.openFolders([wire])).get(wire.id)!;
  }

  /** The memory of its own this app was given, or null when it only reads. */
  async ownMemory(): Promise<AppMemoryInfo | null> {
    const a = await this.agentRecord();
    if (!a) return null;
    const folder = await this.homeFolder(a.homeFolderId);
    return { folderId: a.homeFolderId, folder: folder.name, remember: a.rules.remember, recall: a.rules.recall, forget: a.rules.forget };
  }

  /**
   * Remembers something in this app's own folder of the person's vault. It is
   * encrypted here with that folder's key, so the server stores ciphertext
   * only; the write goes into the person's read log.
   */
  async remember(input: RememberInput): Promise<{ id: string; folder: string }> {
    const text = String(input?.text ?? "").trim();
    if (!text) throw new ClientError("A memory needs some text.", 0, "invalid");
    const a = await this.agentRecord();
    if (!a) throw new ClientError(NO_MEMORY, 403, "no_memory");
    if (!a.rules.remember) throw new ClientError("The person does not let this app remember things. They can allow it in their vault, under Agents.", 403, "remember_off");
    const folder = await this.homeFolder(a.homeFolderId);
    const memory = buildMemory(
      {
        title: (input.title ?? "").trim() || titleFrom(text),
        body: text,
        tags: input.tags,
        expiresAt: input.expiresAt,
        source: { kind: "agent", ...(this.name ? { ref: this.name } : {}) },
      },
      folder.id,
    );
    await this.call("POST", "remember", { memories: [await encryptMemory(folder, memory)] });
    return { id: memory.id, folder: folder.name };
  }

  /**
   * The memories that best match a question, read in full: from this app's own
   * folder and every folder the person let it read. The search runs here; the
   * question never leaves this machine. An empty question gives the newest.
   */
  async recall(query: string, opts: { limit?: number; folder?: string } = {}): Promise<FullMemory[]> {
    const limit = Math.min(Math.max(Math.floor(opts.limit ?? 5), 1), 20);
    const q = String(query ?? "").trim();
    const ids = q
      ? (await this.search(q, { limit, folder: opts.folder })).map((h) => h.id)
      : (await this.heads({ folder: opts.folder }))
          .sort((x, y) => (x.editedAt < y.editedAt ? 1 : x.editedAt > y.editedAt ? -1 : 0))
          .slice(0, limit)
          .map((h) => h.id);
    if (!ids.length) return [];
    const { memories } = await this.read(ids);
    const byId = new Map(memories.map((m) => [m.id, m]));
    return ids.map((id) => byId.get(id)).filter((m): m is FullMemory => !!m);
  }

  /** Deletes memories for real, only in this app's own folder. Ids it may not delete come back in `refused`. */
  async forget(ids: string[]): Promise<{ deleted: string[]; refused: string[] }> {
    const list = [...new Set((ids ?? []).filter((x) => typeof x === "string" && x))];
    if (!list.length) return { deleted: [], refused: [] };
    const a = await this.agentRecord();
    if (!a) throw new ClientError(NO_MEMORY, 403, "no_memory");
    const r = await this.call<{ deleted: string[]; refused: string[] }>("POST", "forget", { ids: list.slice(0, 50) });
    return { deleted: r.deleted, refused: [...r.refused, ...list.slice(50)] };
  }
}

/** Where a proof request stands. "expired" once its time ran out before the owner answered. */
export type ProofRequestState = "waiting" | "answered" | "denied" | "expired";

export interface ProofRequestStatus {
  state: ProofRequestState;
  /** The request as this app made it, opened here. */
  request: ProofRequest;
  /** The answer, once there is one: a proof of a fact that names this request (version 3 for a question about sealed history). Its anchor comes once its hour is sealed. */
  proof: AnswerDisclosure | null;
  decidedAt: string | null;
}

interface WireProofRequest {
  id: string;
  state: ProofRequestState;
  box: string;
  answer: string | null;
  anchor: AnswerDisclosure["anchor"];
  expiresAt: string;
  createdAt: string;
  decidedAt: string | null;
}

/** One app in the public picture of shared privacy scores (since open standard 1.11). */
export interface AppScore {
  /** The app's public id: its kind for a known client, web:<host> for a web app, app:<name> for any other. */
  id: string;
  name: string;
  /** Owners who shared a score that counts: one per vault. */
  owners: number;
  /** The middle score, from 0 to 100. 100 means the app read nothing. */
  median: number;
  levels: { light: number; regular: number; heavy: number };
  /** The points each part of the score took away, on average. */
  parts: { key: string; label: string; max: number; average: number }[];
  latestAt: string;
  /** The shared proofs behind it, newest first. Each opens at <site>/verify?proof=<id>. */
  proofs: { id: string; score: number; level: "light" | "regular" | "heavy"; madeAt: string }[];
}

export interface AppScores {
  windowDays: number;
  countsDays: number;
  owners: number;
  apps: AppScore[];
}

/**
 * How apps read people's vaults on a Sigil site, from the privacy scores
 * owners chose to share: public, with no key. With an app's public id, that
 * app alone with every proof behind it.
 */
export async function fetchAppScores(baseUrl: string, opts: { app?: string; fetcher?: Fetcher } = {}): Promise<AppScores> {
  const base = baseUrl.replace(/\/$/, "");
  const fetcher = opts.fetcher ?? ((i, init) => fetch(i, init));
  let res: Response;
  try {
    res = await fetcher(`${base}/api/scores${opts.app ? `?app=${encodeURIComponent(opts.app)}` : ""}`, { headers: { accept: "application/json" } });
  } catch (err) {
    throw new ClientError(`Could not reach Sigil at ${base}: ${(err as Error).message}`, 0, "network");
  }
  if (!res.ok) throw new ClientError(`Sigil answered ${res.status}.`, res.status, res.status === 400 ? "invalid" : "error");
  const body = (await res.json()) as AppScores;
  if (!body || !Array.isArray(body.apps)) throw new ClientError("Sigil sent shared scores in a form this client does not know.", 0, "invalid");
  return body;
}

/** The roots a Sigil site publishes, read with the given fetcher. */
export function publishedRoots(baseUrl: string, fetcher: Fetcher = (i, init) => fetch(i, init)): RootSource {
  const base = baseUrl.replace(/\/$/, "");
  return async (hours) => {
    const out = new Map<number, string>();
    for (let i = 0; i < hours.length; i += 5000) {
      const res = await fetcher(`${base}/api/seals/roots`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ hours: hours.slice(i, i + 5000) }) });
      if (!res.ok) throw new Error(`the site answered ${res.status}`);
      const r = (await res.json()) as { roots: Record<string, string> };
      for (const [h, root] of Object.entries(r.roots)) out.set(Number(h), root);
    }
    return out;
  };
}

/**
 * Asking the owner for a proof, from an app (the connector or a web app with
 * the SDK). The request is sealed here under a key only this app and the
 * owner's vault hold, and the answer comes back under the same key.
 */
export class ProofRequests {
  constructor(
    private readonly client: { appId: string; baseUrl: string; fetcher: Fetcher; secret: Uint8Array; call: <T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown) => Promise<T> },
  ) {}

  /** Sends a question to the owner's vault, where it waits under Proof until they answer or say no, or it expires. */
  async ask(input: { question: unknown; purpose: string; expiresInSeconds?: number; nonce?: string }): Promise<ProofRequest> {
    const r = newProofRequest({ app: this.client.appId, ...input });
    const box = await sealProofRequest(await proofRequestKey(this.client.secret), r);
    await this.client.call("POST", "proof-requests", { id: r.id, box, expiresAt: r.expiresAt });
    return r;
  }

  /** Where a request stands, with the answer once the owner gave one. */
  async status(id: string): Promise<ProofRequestStatus> {
    const { request: w } = await this.client.call<{ request: WireProofRequest }>("GET", `proof-requests/${encodeURIComponent(id)}`);
    const key = await proofRequestKey(this.client.secret);
    const request = await openProofRequest(key, this.client.appId, id, w.box);
    let proof: AnswerDisclosure | null = null;
    if (w.state === "answered" && w.answer) proof = { ...(await openProofAnswer<AnswerDisclosure>(key, this.client.appId, id, w.answer)), anchor: w.anchor ?? null };
    return { state: w.state, request, proof, decidedAt: w.decidedAt };
  }

  /**
   * Checks an answer against this app's request: that it answers exactly that
   * request, its signature, its seal against the site's published roots and,
   * with a checker for UltraHonk proofs, the zero-knowledge proof itself. An
   * answer about sealed history has no zero-knowledge part: its hours are checked
   * here, and with onChainTimes, when its earliest hour was put on chain.
   */
  check(proof: AnswerDisclosure, request: ProofRequest, opts: { zk?: ZkChecker; onChain?: DisclosureVerifyOptions["onChain"]; onChainTimes?: DisclosureVerifyOptions["onChainTimes"] } = {}): Promise<ProofAnswerResult> {
    return checkProofAnswer(proof, request, { published: publishedRoots(this.client.baseUrl, this.client.fetcher), onChain: opts.onChain, onChainTimes: opts.onChainTimes, zk: opts.zk });
  }
}

export function toResult(item: HeadInfo, match: SearchResult["match"]): SearchResult {
  return { id: item.id, title: item.title, folder: item.folder, tags: item.tags, snippet: item.snippet, editedAt: item.editedAt, match };
}
