// An agent in an organisation, from the agent's side: what the connector and
// the SDK use. It holds the agent's app secret, asks the node for ciphertext
// with its app key, and opens it where the agent runs.
//
// Each listing and each memory asked for counts against the agent's budget and
// its fleet's, and is a line in the organisation's read log. So nothing is
// fetched here that was not asked for, and the folders already listed are kept
// for a few minutes instead of being listed again for every question.

import { agentBoxPair } from "./agent";
import { ClientError } from "./client";
import { newNonce, isHeld, neutralise, stripHidden, clearedHash, TRUSTED_SOURCES, wrapUntrusted } from "./immune";
import { openOrgFleetMeta, openOrgFolder, openOrgFolderKey, openOrgKey, openOrgLabel, openOrgMeta, verifyOrgFleetsTag, verifyOrgMemberTag, type OrgAccess, type OrgMember, type OrgRole } from "./org";
import { openOrgHandoff, sealOrgHandoff, verifyOrgHandoff, type OrgBudget, type OrgHandoffMemory, type SignedOrgHandoff } from "./orgfleet";
import { randomBytes } from "./crypto";
import { search } from "./search";
import { looseSearch } from "./self";
import { buildMemory, decryptHead, decryptMemory, encryptMemory, type MemoryHead, type OpenFolder, type StoredMemory } from "./vault";

export type OrgAgentCall = <T>(method: "GET" | "POST", path: string, body?: unknown) => Promise<T>;

export interface OrgUsage {
  reads: number;
  writes: number;
}

/** Why the node serves an agent nothing right now. */
export type OrgStopped = "agent" | "fleet" | null;

interface WireOrg {
  id: string;
  meta: string;
  me: { id: string; sealedKey: string; stopped?: OrgStopped };
  members: { id: string; kind: "vault" | "agent"; publicKey: string; role: OrgRole; owner: string | null; tag: string; label: string }[];
  folders: { id: string; meta: string; mine: OrgAccess; sealedKey: string | null; count: number }[];
  fleets?: { id: string; meta: string; agents: string[]; folders: string[]; budget?: OrgBudget; used?: OrgUsage }[];
  fleetsTag?: string | null;
  agentBudget?: OrgBudget;
  agents?: { memberId: string; budget: OrgBudget | null; used: OrgUsage }[];
}

export interface OrgAgentFolder {
  id: string;
  name: string;
  mine: OrgAccess;
  memories: number;
}

export interface OrgAgentOrganisation {
  id: string;
  name: string;
  stopped: OrgStopped;
  folders: OrgAgentFolder[];
  /** What this agent may do in a day and did today. */
  budget: OrgBudget;
  used: OrgUsage;
  fleet: { id: string; name: string; budget: OrgBudget; used: OrgUsage; others: { id: string; name: string }[] } | null;
}

export interface OrgAgentHit {
  id: string;
  title: string;
  snippet: string;
  tags: string[];
  folder: string;
  organisation: string;
  editedAt: string;
}

export interface OrgAgentMemory extends OrgAgentHit {
  body: string;
}

export interface OrgAgentTask {
  id: string;
  organisation: string;
  from: string;
  task: string;
  memories: OrgHandoffMemory[];
  createdAt: string;
}

export interface OrgAgentSent {
  id: string;
  organisation: string;
  to: string;
  state: "waiting" | "accepted" | "declined";
  createdAt: string;
  answeredAt: string | null;
}

interface Opened {
  wire: WireOrg;
  raw: Uint8Array;
  view: OrgAgentOrganisation;
  folders: Map<string, OpenFolder>;
  labels: Map<string, string>;
}

/** How long a folder's listed titles are reused before they are asked for again, which is a read. */
export const ORG_INDEX_KEPT_MS = 5 * 60_000;

const NONE: OrgBudget = { reads: null, writes: null };

export class OrgAgent {
  private readonly pair;
  private readonly titles = new Map<string, { at: number; heads: (MemoryHead & { id: string })[] }>();
  /** Where a memory seen earlier lives. */
  private readonly where = new Map<string, { orgId: string; folderId: string }>();

  constructor(
    private readonly secret: Uint8Array,
    private readonly call: OrgAgentCall,
    /** The name written as the source of what the agent saves. */
    private readonly name: () => string = () => "An agent",
  ) {
    this.pair = agentBoxPair(secret);
  }

  private async open(): Promise<Opened[]> {
    const r = await this.call<{ orgs: WireOrg[] }>("GET", "orgs");
    const out: Opened[] = [];
    for (const o of r.orgs) {
      try {
        const { raw } = openOrgKey(this.pair, o.id, o.me.id, o.me.sealedKey);
        const name = (await openOrgMeta(raw, o.id, o.meta)).name;
        const folders = new Map<string, OpenFolder>();
        for (const f of o.folders) if (f.sealedKey) folders.set(f.id, await openOrgFolder(f.id, f.meta, openOrgFolderKey(this.pair, o.id, f.id, o.me.id, f.sealedKey).raw));
        const labels = new Map<string, string>();
        for (const m of o.members) labels.set(m.id, stripHidden(await openOrgLabel(raw, o.id, m.id, m.label).catch(() => "A member")));
        const own = o.agents?.find((a) => a.memberId === o.me.id);
        const f = o.fleets?.find((x) => x.agents.includes(o.me.id));
        const fleet = f
          ? {
              id: f.id,
              name: stripHidden(await openOrgFleetMeta(raw, f.id, f.meta)),
              budget: f.budget ?? NONE,
              used: f.used ?? { reads: 0, writes: 0 },
              others: f.agents.filter((id) => id !== o.me.id && o.members.some((m) => m.id === id)).map((id) => ({ id, name: labels.get(id)! })),
            }
          : null;
        const view: OrgAgentOrganisation = {
          id: o.id,
          name: stripHidden(name),
          stopped: o.me.stopped ?? null,
          folders: o.folders.map((x) => ({ id: x.id, name: stripHidden(folders.get(x.id)?.name ?? "A folder that would not open"), mine: x.mine, memories: x.count })),
          budget: own?.budget ?? o.agentBudget ?? NONE,
          used: own?.used ?? { reads: 0, writes: 0 },
          fleet,
        };
        out.push({ wire: o, raw, view, folders, labels });
      } catch {
        // An organisation whose key does not open with this agent's key is left out.
      }
    }
    return out;
  }

  /** The organisations this agent is in, with the folders it may open, its fleet and what is left of its budget. Not a read: no title is in it. */
  async organisations(): Promise<OrgAgentOrganisation[]> {
    return (await this.open()).map((o) => o.view);
  }

  private pick(all: Opened[], organisation?: string): Opened[] {
    if (!all.length) throw new ClientError("This agent is not in an organisation. A member adds it under Organisations.", 404, "not_member");
    const want = organisation?.trim().toLowerCase();
    const some = want ? all.filter((o) => o.view.name.toLowerCase() === want || o.view.id === organisation) : all;
    if (!some.length) throw new ClientError(`This agent is not in an organisation called "${organisation}".`, 404, "not_member");
    return some;
  }

  private one(all: Opened[], organisation?: string): Opened {
    const some = this.pick(all, organisation);
    if (some.length > 1) throw new ClientError(`This agent is in several organisations. Name one: ${some.map((o) => o.view.name).join(", ")}.`, 400, "which");
    return some[0];
  }

  private folderNamed(o: Opened, folder: string): OrgAgentFolder {
    const want = folder.trim().toLowerCase();
    const f = o.view.folders.find((x) => x.name.toLowerCase() === want || x.id === folder);
    if (!f) throw new ClientError(`This agent opens no folder called "${folder}" in ${o.view.name}. It opens: ${o.view.folders.map((x) => x.name).join(", ") || "none"}.`, 403, "role");
    return f;
  }

  private async heads(o: Opened, folderId: string): Promise<(MemoryHead & { id: string })[]> {
    const kept = this.titles.get(folderId);
    if (kept && Date.now() - kept.at < ORG_INDEX_KEPT_MS) return kept.heads;
    const folder = o.folders.get(folderId);
    if (!folder) return [];
    const r = await this.call<{ memories: { id: string; head: string }[] }>("GET", `orgs/${o.view.id}/folders/${folderId}/index`);
    const heads: (MemoryHead & { id: string })[] = [];
    for (const m of r.memories) {
      heads.push({ ...(await decryptHead(folder, m)), id: m.id });
      this.where.set(m.id, { orgId: o.view.id, folderId });
    }
    this.titles.set(folderId, { at: Date.now(), heads });
    return heads;
  }

  /** Titles, tags and first lines that match, searched on this machine. Each folder listed is one read, unless it was listed a moment ago. */
  async search(query: string, opts: { organisation?: string; folder?: string; limit?: number } = {}): Promise<OrgAgentHit[]> {
    const items: (OrgAgentHit & { text: string })[] = [];
    const all = this.pick(await this.open(), opts.organisation);
    for (const o of all) {
      if (o.view.stopped) throw stoppedError(o.view.stopped);
      if (opts.folder && all.length > 1 && !o.view.folders.some((f) => f.name.toLowerCase() === opts.folder!.trim().toLowerCase() || f.id === opts.folder)) continue;
      for (const f of opts.folder ? [this.folderNamed(o, opts.folder)] : o.view.folders) {
        for (const h of await this.heads(o, f.id)) {
          const snippet = neutralise(h.snippet).text;
          items.push({ id: h.id, title: neutralise(h.title).text, snippet, tags: h.tags.map(stripHidden), folder: f.name, organisation: o.view.name, editedAt: h.editedAt, text: snippet });
        }
      }
    }
    const limit = Math.min(Math.max(opts.limit ?? 10, 1), 50);
    const strict = search(items, query, limit).map((h) => h.item);
    // A question rarely repeats the exact words: whatever shares a meaningful word follows.
    const seen = new Set(strict.map((x) => x.id));
    return [...strict, ...looseSearch(items, query).filter((x) => !seen.has(x.id))].slice(0, limit).map(({ text: _text, ...hit }) => hit);
  }

  /** Memories in full, by id. Each one served is one read. Ids that are nowhere this agent may read come back as missing. */
  async read(ids: string[]): Promise<{ memories: OrgAgentMemory[]; missing: string[]; withheld: { id: string; title: string }[] }> {
    const all = this.pick(await this.open());
    let left = [...new Set(ids)].slice(0, 20);
    const memories: OrgAgentMemory[] = [];
    const withheld: { id: string; title: string }[] = [];
    // Where the memory was last seen first; the other folders only for ids never listed here. An id a folder does not hold costs nothing.
    for (const known of [true, false]) {
      for (const o of all) {
        if (o.view.stopped) throw stoppedError(o.view.stopped);
        for (const f of o.view.folders) {
          const ask = known ? left.filter((id) => this.where.get(id)?.folderId === f.id) : left;
          const folder = o.folders.get(f.id);
          if (!ask.length || !folder) continue;
          const r = await this.call<{ found: StoredMemory[] }>("POST", `orgs/${o.view.id}/folders/${f.id}/read`, { ids: ask });
          for (const m of r.found) {
            const open = await decryptMemory(folder, m);
            left = left.filter((id) => id !== m.id);
            this.where.set(m.id, { orgId: o.view.id, folderId: f.id });
            if (isHeld(open)) {
              withheld.push({ id: open.id, title: stripHidden(open.title) });
              continue;
            }
            const plain = TRUSTED_SOURCES.includes(open.source.kind) || (!!open.cleared && open.cleared === clearedHash(open.body));
            memories.push({
              id: open.id,
              title: stripHidden(open.title),
              snippet: stripHidden(open.snippet),
              tags: open.tags,
              folder: f.name,
              organisation: o.view.name,
              editedAt: open.editedAt,
              body: plain ? stripHidden(open.body) : neutralise(open.body).text,
            });
          }
        }
      }
      if (!left.length) break;
    }
    return { memories, missing: left, withheld };
  }

  /** Saves a memory in a folder agents may write, encrypted here. One write. */
  async write(input: { title: string; body: string; tags?: string[]; folder: string; organisation?: string }): Promise<{ id: string; folder: string; organisation: string }> {
    const o = this.one(await this.open(), input.organisation);
    if (o.view.stopped) throw stoppedError(o.view.stopped);
    const f = this.folderNamed(o, input.folder);
    if (f.mine !== "write") throw new ClientError(`This agent reads "${f.name}" but does not write to it.`, 403, "read_only");
    const memory = buildMemory({ title: input.title, body: input.body, tags: input.tags, source: { kind: "agent", ref: this.name() } }, f.id);
    await this.call("POST", `orgs/${o.view.id}/folders/${f.id}/memories`, { memories: [await encryptMemory(o.folders.get(f.id)!, memory)] });
    this.titles.delete(f.id);
    this.where.set(memory.id, { orgId: o.view.id, folderId: f.id });
    return { id: memory.id, folder: f.name, organisation: o.view.name };
  }

  /** Every member's tag and the fleets' tag, checked with the organisation key before anything is sealed to another agent. */
  private async checked(o: Opened, memberId: string): Promise<OrgMember> {
    const m = o.wire.members.find((x) => x.id === memberId && x.kind === "agent");
    if (!m || !(await verifyOrgMemberTag(o.raw, o.view.id, m, m.tag)) || !(await verifyOrgFleetsTag(o.raw, o.view.id, o.wire.fleets ?? [], o.wire.fleetsTag ?? null))) {
      throw new ClientError("That agent does not carry a tag made with the organisation's key, so nothing was sent.", 0, "unverified_key");
    }
    return m;
  }

  /** Hands a task to another agent of the same fleet, sealed to it and signed here. The memories are named, not copied. One write. */
  async handOff(input: { to: string; task: string; memories?: string[]; organisation?: string }): Promise<{ id: string; to: string; organisation: string }> {
    const all = await this.open();
    const inFleet = all.filter((x) => x.view.fleet);
    const o = this.one(!input.organisation && inFleet.length ? inFleet : all, input.organisation);
    if (o.view.stopped) throw stoppedError(o.view.stopped);
    if (!o.view.fleet) throw new ClientError("This agent is not in a fleet. Agents hand tasks to each other inside a fleet.", 403, "fleet");
    const want = input.to.trim().toLowerCase();
    const matches = o.view.fleet.others.filter((x) => x.id === input.to || x.name.toLowerCase() === want);
    if (matches.length !== 1) {
      const names = o.view.fleet.others.map((x) => `${x.name} (${x.id})`).join(", ") || "none";
      throw new ClientError(matches.length ? `Several agents are called "${input.to}". Name one by its id: ${names}.` : `There is no agent called "${input.to}" in this fleet. The others in it: ${names}.`, 404, "no_agent");
    }
    const to = await this.checked(o, matches[0].id);
    const memories: OrgHandoffMemory[] = [];
    for (const id of new Set(input.memories ?? [])) {
      const at = this.where.get(id);
      if (!at || at.orgId !== o.view.id) throw new ClientError(`Search or read the memory ${id} first, so the handoff can name its folder.`, 404, "not_found");
      memories.push({ folderId: at.folderId, id });
    }
    const { id, ...signed } = sealOrgHandoff(this.secret, { orgId: o.view.id, from: o.wire.me.id, to, task: input.task, memories });
    await this.call("POST", `orgs/${o.view.id}/handoffs`, signed);
    return { id, to: matches[0].name, organisation: o.view.name };
  }

  /** Tasks other agents handed to this one, each checked to come from the agent it names, and how the ones it sent stand. */
  async handoffs(): Promise<{ waiting: OrgAgentTask[]; sent: OrgAgentSent[]; refused: number }> {
    const waiting: OrgAgentTask[] = [];
    const sent: OrgAgentSent[] = [];
    let refused = 0;
    for (const o of await this.open()) {
      if (o.view.stopped || !o.view.fleet) continue;
      const r = await this.call<{ waiting: (SignedOrgHandoff & { id: string })[]; sent: { id: string; to: string; state: OrgAgentSent["state"]; createdAt: string; answeredAt: string | null }[] }>("GET", `orgs/${o.view.id}/handoffs`);
      for (const h of r.waiting) {
        try {
          const s = verifyOrgHandoff(h);
          if (!s || s.id !== h.id || s.orgId !== o.view.id || s.to !== o.wire.me.id) throw new Error("not this agent's");
          const from = await this.checked(o, s.from);
          const { task } = openOrgHandoff(this.secret, from.publicKey, h);
          for (const m of s.memories) this.where.set(m.id, { orgId: o.view.id, folderId: m.folderId });
          waiting.push({ id: s.id, organisation: o.view.name, from: o.labels.get(s.from)!, task: neutralise(task).text, memories: s.memories, createdAt: s.createdAt });
        } catch {
          // Not signed by the agent it names, or changed on the way: it is counted and never shown.
          refused++;
        }
      }
      for (const s of r.sent) sent.push({ id: s.id, organisation: o.view.name, to: o.labels.get(s.to) ?? "An agent that left", state: s.state, createdAt: s.createdAt, answeredAt: s.answeredAt });
    }
    return { waiting, sent, refused };
  }

  /** Accepts or declines a task, once. */
  async answer(id: string, accept: boolean): Promise<OrgAgentTask> {
    const task = (await this.handoffs()).waiting.find((t) => t.id === id);
    if (!task) throw new ClientError("No task with that id waits for this agent.", 404, "not_found");
    const o = this.one(await this.open(), task.organisation);
    await this.call("POST", `orgs/${o.view.id}/handoffs/${id}/answer`, { answer: accept ? "accepted" : "declined" });
    return task;
  }
}

function stoppedError(by: "agent" | "fleet"): ClientError {
  return new ClientError(by === "fleet" ? "This agent's fleet is paused. The owner or an admin of the organisation resumes it." : "This agent is paused in the organisation. The one who paused it resumes it.", 403, "paused");
}

/** Text from an organisation as quoted data for a model, which it cannot close early. */
export function quoteForModel(value: string): string {
  return wrapUntrusted(value, newNonce(randomBytes), { neutralise: false }).text;
}
