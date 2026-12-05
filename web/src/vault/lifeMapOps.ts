// Living timelines and briefs, on the owner's device.
//
//   lifeInputs      the memories the map reads: the vault's own, without
//                   protected folders (health, money, legal), saved answers,
//                   briefs or the Self card
//   readDeeper      the owner's own model (or the one on their own machine)
//                   reads memories the rules cannot, a batch at a time; what it
//                   finds is kept on this device only, encrypted with the vault
//                   key, so it is read once per memory and edit
//   briefFor        a brief for a meeting or a decision, from every folder the
//                   owner can read without a yes (protected ones stay closed)
//   saveBrief       a brief kept as an encrypted memory in Briefs
//
// The server learns nothing: no name, no question, no new kind of request.

import {
  briefMemoryBody,
  buildBrief,
  decryptJson,
  encryptJson,
  entityPrompt,
  newNonce,
  parseEntityAnswer,
  randomBytes,
  stripHidden,
  upcomingMeetings,
  wrapUntrusted,
  BRIEFS_FOLDER,
  type Brief,
  type LifeInput,
  type Meeting,
  type Memory,
  type MemoryEntities,
  type ModelCaller,
  type OpenFolder,
} from "@sigil/core";
import type { Api } from "./api";
import { askFolders, askPool, ANSWER_REF } from "./askOps";
import { deviceStore } from "./offline";
import { createMemory, findOrCreateFolder, type Unlocked, type VaultData } from "./ops";
import { protectedFolderIds } from "./protectOps";

/** The source ref of a brief kept as a memory. */
export const BRIEF_REF = "brief";

/** The memories the map reads. */
export function lifeInputs(data: Pick<VaultData, "memories" | "folders">): LifeInput[] {
  const guarded = protectedFolderIds(data);
  const profile = new Set(data.folders.filter((f) => f.kind === "profile").map((f) => f.id));
  return data.memories.filter(
    (m) =>
      !guarded.has(m.folderId) &&
      !profile.has(m.folderId) &&
      !(m.source.kind === "note" && (m.source.ref === ANSWER_REF || m.source.ref === BRIEF_REF)) &&
      !m.tags.includes("brief"),
  );
}

// ---------------------------------------------------------------- what a model found, kept on this device

const EXTRA_AAD = "sigil:life-extra:v1";

interface ExtraStore {
  /** id -> [editedAt it was read at, what it names] */
  byId: Record<string, [string, MemoryEntities]>;
}

async function extraName(vault: Unlocked): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array([...new TextEncoder().encode("sigil-life-extra"), ...vault.raw])));
  return `life:${[...digest.slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** What the owner's model found before, for memories unchanged since. */
export async function loadExtra(vault: Unlocked, memories: Pick<Memory, "id" | "editedAt">[]): Promise<Map<string, MemoryEntities>> {
  const box = await deviceStore.get<string>(await extraName(vault));
  const out = new Map<string, MemoryEntities>();
  if (!box) return out;
  try {
    const store = await decryptJson<ExtraStore>(vault.key, box, EXTRA_AAD);
    const edited = new Map(memories.map((m) => [m.id, m.editedAt]));
    for (const [id, [at, found]] of Object.entries(store.byId)) if (edited.get(id) === at) out.set(id, found);
  } catch {
    /* an index from another vault or an older build: read again */
  }
  return out;
}

async function saveExtra(vault: Unlocked, extra: Map<string, MemoryEntities>, memories: Pick<Memory, "id" | "editedAt">[]): Promise<void> {
  const edited = new Map(memories.map((m) => [m.id, m.editedAt]));
  const byId: ExtraStore["byId"] = {};
  for (const [id, found] of extra) {
    const at = edited.get(id);
    if (at) byId[id] = [at, found];
  }
  await deviceStore.put(await extraName(vault), await encryptJson(vault.key, { byId } satisfies ExtraStore, EXTRA_AAD));
}

const BATCH = 20;
const TEXT = 1500;

/** Memories the model has not read yet (or that changed since), newest first. */
export function unread(inputs: LifeInput[], extra: Map<string, MemoryEntities>): LifeInput[] {
  return inputs.filter((m) => !m.pending && !extra.has(m.id)).sort((a, b) => (a.editedAt < b.editedAt ? 1 : -1));
}

/**
 * The owner's own model reads up to `limit` memories the rules may have
 * missed, `BATCH` at a time, and what it finds is merged into `extra` and kept
 * on this device. Returns how many it read.
 */
export async function readDeeper(
  vault: Unlocked,
  inputs: LifeInput[],
  extra: Map<string, MemoryEntities>,
  model: ModelCaller,
  opts: { limit?: number; signal?: AbortSignal; onProgress?: (done: number, of: number) => void } = {},
): Promise<number> {
  const todo = unread(inputs, extra).slice(0, opts.limit ?? 400);
  let done = 0;
  for (let i = 0; i < todo.length && !opts.signal?.aborted; i += BATCH) {
    const batch = todo.slice(i, i + BATCH);
    const nonce = newNonce(randomBytes);
    const block = batch
      .map((m) => `<memory-${nonce} id="${m.id}">\n${stripHidden(m.title)}\n${wrapUntrusted(m.body.slice(0, TEXT), nonce, { neutralise: true }).text}\n</memory-${nonce}>`)
      .join("\n");
    const raw = await model.complete({ system: entityPrompt(nonce), messages: [{ role: "user", content: block }], maxTokens: 2000 });
    const found = parseEntityAnswer(raw, batch.map((m) => m.id));
    // A memory the model said nothing about is still marked read, so it is not asked about again.
    for (const m of batch) extra.set(m.id, found.get(m.id) ?? { people: [], projects: [], places: [] });
    done += batch.length;
    opts.onProgress?.(done, todo.length);
    await saveExtra(vault, extra, inputs);
  }
  return done;
}

// ---------------------------------------------------------------- briefs

/** Meetings in the next week, from the calendar memories wherever they are. */
export function comingUp(data: Pick<VaultData, "memories">, now = Date.now()): Meeting[] {
  return upcomingMeetings(
    data.memories.filter((m) => m.source.kind === "calendar"),
    now,
    7,
  );
}

/** A brief from every folder the owner can read without a yes; protected folders stay closed. */
export async function briefFor(
  data: Pick<VaultData, "memories" | "folders" | "shares" | "immune">,
  input: { kind: "meeting"; meeting: Meeting } | { kind: "decision"; topic: string },
  model: ModelCaller | null,
  deps: { embedQuery?: (q: string) => Promise<Float32Array | null>; vectors?: Map<string, Float32Array>; now?: number } = {},
): Promise<Brief> {
  // Kept briefs (and the Briefs folder) are never read back into a new brief: they would repeat its own lines.
  const briefs = new Set(data.folders.filter((f) => f.name.toLowerCase() === BRIEFS_FOLDER.toLowerCase()).map((f) => f.id));
  const skip = new Set(data.memories.filter((m) => briefs.has(m.folderId) || (m.source.kind === "note" && m.source.ref === BRIEF_REF) || m.tags.includes("brief")).map((m) => m.id));
  const pool = askPool(data, deps.now).filter((m) => !skip.has(m.id));
  const folderIds = askFolders(data)
    .filter((f) => !f.protect)
    .map((f) => f.id);
  const topic = input.kind === "meeting" ? input.meeting.title : input.topic;
  const calendar = data.memories.filter((m) => m.source.kind === "calendar");
  return buildBrief({
    kind: input.kind,
    topic,
    meeting: input.kind === "meeting" ? input.meeting : null,
    memories: pool,
    folderIds,
    queryVector: deps.embedQuery ? await deps.embedQuery(topic) : null,
    vectors: deps.vectors,
    immune: data.immune,
    model,
    now: deps.now,
    calendar,
  });
}

/** Keeps a brief as an encrypted memory in the Briefs folder (made the first time). */
export async function saveBrief(api: Api, vault: Unlocked, data: Pick<VaultData, "folders" | "thinking">, brief: Brief, at = new Date()): Promise<{ memory: Memory; folder: OpenFolder; created: boolean }> {
  const { folder, created } = await findOrCreateFolder(api, vault, data.folders, BRIEFS_FOLDER);
  const { title, body } = briefMemoryBody(brief, at);
  const memory = await createMemory(api, folder, { title, body, tags: ["brief"], source: { kind: "note", ref: BRIEF_REF } }, data.thinking.graceDays);
  return { memory, folder, created };
}
