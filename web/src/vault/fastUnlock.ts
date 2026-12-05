// A fast unlock for a large vault: heads first, bodies as you read.
//
//   1. The server sends every memory's head without its body (GET
//      vault?heads=1). Titles, tags, dates and first lines are enough to draw
//      every list, so the vault opens at once.
//   2. This device keeps an index of the heads it has opened, encrypted with
//      the vault key as one envelope. Next time only heads changed since then
//      come from the server (&since=...), and the rest are read from the index:
//      one decryption instead of one per memory.
//   3. Bodies follow in pages (POST vault/bodies), decrypted on this device in
//      the background, and at once for a memory the owner opens. Until a body
//      is in, the memory is `pending`: it shows its first lines, and nothing
//      may save it (encryptMemory refuses).
//
// A vault below FAST_UNLOCK_AT memories opens the way it always has: everything
// in one answer. The index holds only what the server already holds encrypted,
// and it is unreadable without the vault key.

import { decryptHeadOnly, openBody, type Memory, type MemoryHead } from "@sigil/core";
import type { Api } from "./api";
import { deviceStore } from "./offline";
import { decodeVault, type ServerVault, type Unlocked, type VaultData } from "./ops";

/** From this many memories a vault opens heads first. */
export const FAST_UNLOCK_AT = 5000;
/** Bodies asked for in one request (the server allows up to 500). */
export const BODY_PAGE = 500;

const INDEX_AAD = "sigil:head-index:v1";

/** Where the index is kept: this device's IndexedDB, or a stand-in in tests and the performance check. */
type IndexStore = { get<T>(key: string): Promise<T | null>; put(key: string, value: unknown): Promise<void>; del(key: string): Promise<void> };
let store: IndexStore = deviceStore;
export function setIndexStore(s: IndexStore): void {
  store = s;
}

interface HeadIndex {
  /** The newest updatedAt the index holds: the server sends only heads changed after it. */
  since: string;
  /** id -> [updatedAt, folderId, head] */
  heads: Record<string, [string, string, MemoryHead]>;
}

/** The index is kept per vault, under a name derived from the vault key that says nothing about the vault. */
async function indexName(vault: Unlocked): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array([...new TextEncoder().encode("sigil-head-index"), ...vault.raw])));
  return `heads:${[...digest.slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Heads per envelope: one envelope of 100,000 heads would be tens of megabytes, too large to check and decode in one piece. */
const INDEX_PART = 2000;

interface StoredIndex {
  since: string;
  /** Each part is { heads } for up to INDEX_PART memories, AES-GCM with the vault key, kept as bytes (no base64 to decode). */
  parts: { iv: Uint8Array; data: ArrayBuffer }[];
}

const enc = new TextEncoder();
const dec = new TextDecoder();

async function sealPart(vault: Unlocked, value: unknown, i: number): Promise<StoredIndex["parts"][number]> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(`${INDEX_AAD}:${i}`) }, vault.key, enc.encode(JSON.stringify(value)));
  return { iv, data };
}

async function openPart<T>(vault: Unlocked, part: StoredIndex["parts"][number], i: number): Promise<T> {
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(part.iv), additionalData: enc.encode(`${INDEX_AAD}:${i}`) }, vault.key, part.data);
  return JSON.parse(dec.decode(plain)) as T;
}

/** The index as stored, not yet opened: its `since` lets the server's answer be fetched while the parts decrypt. */
async function storedIndex(vault: Unlocked): Promise<StoredIndex | null> {
  const stored = await store.get<StoredIndex>(await indexName(vault));
  if (!stored || typeof stored !== "object" || !Array.isArray(stored.parts) || typeof stored.since !== "string") return null;
  return stored;
}

async function openIndex(vault: Unlocked, stored: StoredIndex): Promise<HeadIndex | null> {
  try {
    const parts = await Promise.all(stored.parts.map((p, i) => openPart<Pick<HeadIndex, "heads">>(vault, p, i)));
    const heads: HeadIndex["heads"] = {};
    for (const part of parts) Object.assign(heads, part.heads);
    return { since: stored.since, heads };
  } catch {
    return null;
  }
}

async function writeIndex(vault: Unlocked, memories: Memory[], updated: Map<string, string>): Promise<void> {
  let since = "";
  const entries: [string, [string, string, MemoryHead]][] = [];
  for (const m of memories) {
    const at = updated.get(m.id);
    if (!at) continue;
    const { id: _id, folderId, body: _b, image: _i, pending: _p, ...head } = m;
    entries.push([m.id, [at, folderId, head as MemoryHead]]);
    if (at > since) since = at;
  }
  if (!since) return;
  const parts: StoredIndex["parts"] = [];
  for (let i = 0; i < entries.length; i += INDEX_PART) parts.push(await sealPart(vault, { heads: Object.fromEntries(entries.slice(i, i + INDEX_PART)) }, parts.length));
  await store.put(await indexName(vault), { since, parts } satisfies StoredIndex);
}

/** Forgets this device's index (the owner locks for good, or signs out). */
export async function forgetIndex(vault: Unlocked): Promise<void> {
  await store.del(await indexName(vault));
}

export interface FastUnlock {
  data: VaultData;
  /** When each memory last changed on the server: the bodies loader and the index use it. */
  updated: Map<string, string>;
  /** The server's answer, heads only. Kept so a complete copy for offline reading can be made once the bodies are in. */
  raw: ServerVault;
  /** Settles once this device's index holds the heads just opened. */
  indexed: Promise<void>;
  /** How the unlock went, for the performance check and the vault's own note. */
  stats: { memories: number; fromIndex: number; decrypted: number; ms: number; steps: Record<string, number> };
}

/** True when this vault is big enough to open heads first. */
export function wantsFastUnlock(memoryCount: number): boolean {
  return memoryCount >= FAST_UNLOCK_AT;
}

/**
 * Opens a vault heads first. Every memory comes back `pending` with its first
 * lines; loadBodies brings in the rest. Heads the index already holds are not
 * decrypted again.
 */
export async function loadVaultFast(api: Api, vault: Unlocked, opts: { useIndex?: boolean } = {}): Promise<FastUnlock> {
  const t0 = performance.now();
  const steps: Record<string, number> = {};
  const mark = (name: string, from: number) => (steps[name] = Math.round(performance.now() - from));
  let t = performance.now();
  const stored = opts.useIndex === false ? null : await storedIndex(vault);
  // The server's answer and this device's index are read side by side.
  const [index, fetched] = await Promise.all([
    stored ? openIndex(vault, stored).then((x) => (mark("index", t), x)) : Promise.resolve(null),
    api.get<ServerVault>(`vault?heads=1${stored ? `&since=${encodeURIComponent(stored.since)}` : ""}`).then((x) => (mark("fetch", t), x)),
  ]);
  let raw = fetched;
  // An index that could not be opened was asked for by its time: ask again for every head.
  if (stored && !index) raw = await api.get<ServerVault>("vault?heads=1");
  // An index that misses a head the server left out cannot be trusted: ask again for every head.
  if (index && raw.memories.some((m) => !m.head && !index.heads[m.id])) raw = await api.get<ServerVault>("vault?heads=1");

  // Folders are opened by decodeVault; the memories are opened here from their heads.
  t = performance.now();
  const shell = await decodeVault({ ...raw, memories: [] }, vault, api, { memories: [], unreadable: 0, opening: undefined });
  mark("shell", t);
  t = performance.now();
  const byFolder = new Map(shell.folders.map((f) => [f.id, f]));
  const updated = new Map<string, string>();
  const memories: Memory[] = [];
  let unreadable = 0;
  let fromIndex = 0;
  let decrypted = 0;
  const toOpen: (typeof raw.memories)[number][] = [];
  for (const m of raw.memories) {
    updated.set(m.id, m.updatedAt);
    const cached = index?.heads[m.id];
    if (!m.head && cached && cached[0] === m.updatedAt && byFolder.has(m.folderId)) {
      memories.push({ ...cached[2], id: m.id, folderId: m.folderId, body: cached[2].snippet, pending: true });
      fromIndex++;
    } else toOpen.push(m);
  }
  const BATCH = 512;
  for (let i = 0; i < toOpen.length; i += BATCH) {
    const opened = await Promise.all(
      toOpen.slice(i, i + BATCH).map(async (m) => {
        const folder = byFolder.get(m.folderId);
        try {
          if (!folder || !m.head) throw new Error("missing");
          return await decryptHeadOnly(folder, m);
        } catch {
          return null;
        }
      }),
    );
    for (const m of opened) {
      if (m) {
        memories.push(m);
        decrypted++;
      } else unreadable++;
    }
  }
  memories.sort((a, b) => (a.editedAt < b.editedAt ? 1 : a.editedAt > b.editedAt ? -1 : 0));
  mark("memories", t);
  const data: VaultData = {
    ...shell,
    memories,
    unreadable: shell.unreadable + unreadable,
    ...(memories.length ? { opening: { left: memories.length, total: memories.length } } : {}),
  };
  const ms = Math.round(performance.now() - t0);
  // Kept current for the next unlock; the owner does not wait for it.
  // Kept current for the next unlock, after the vault is on screen, and only when something changed since.
  const changed = !index || decrypted > 0 || unreadable > 0 || Object.keys(index.heads).length !== memories.length;
  const indexed = changed
    ? new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() => writeIndex(vault, memories, updated)).catch((err) => console.warn("The fast-open index was not saved:", err))
    : Promise.resolve();
  return { data, updated, raw, indexed, stats: { memories: memories.length, fromIndex, decrypted, ms, steps } };
}

export interface BodyPage {
  /** Memories now complete. */
  memories: Memory[];
  /** Their body envelopes as the server sent them, for a complete offline copy. */
  envelopes: { id: string; body: string }[];
}

/**
 * Fetches and decrypts bodies, a page at a time, the ids asked for first
 * (`first`), then the rest newest first. Stops when `signal` aborts. A body
 * that changed since its head was read is skipped: the next reload brings both.
 */
export async function loadBodies(
  api: Api,
  folders: VaultData["folders"],
  pending: Memory[],
  updated: Map<string, string>,
  onPage: (page: BodyPage) => void,
  opts: { signal?: AbortSignal; first?: () => string[]; pageSize?: number } = {},
): Promise<void> {
  const byFolder = new Map(folders.map((f) => [f.id, f]));
  const left = new Map(pending.map((m) => [m.id, m]));
  const size = opts.pageSize ?? BODY_PAGE;
  while (left.size && !opts.signal?.aborted) {
    const urgent = (opts.first?.() ?? []).filter((id) => left.has(id));
    const ids = [...urgent, ...[...left.keys()].filter((id) => !urgent.includes(id))].slice(0, size);
    const r = await api.post<{ bodies: { id: string; body: string; updatedAt: string }[] }>("vault/bodies", { ids });
    const done: Memory[] = [];
    const envelopes: { id: string; body: string }[] = [];
    await Promise.all(
      r.bodies.map(async (b) => {
        const m = left.get(b.id);
        const folder = m ? byFolder.get(m.folderId) : undefined;
        if (!m || !folder || b.updatedAt !== updated.get(b.id)) return;
        try {
          done.push(await openBody(folder, m, b.body));
          envelopes.push({ id: b.id, body: b.body });
        } catch {
          /* counted as left: the vault shows it with its first lines */
        }
      }),
    );
    for (const id of ids) left.delete(id);
    if (opts.signal?.aborted) return;
    onPage({ memories: done, envelopes });
  }
}

/** The memories with the complete ones put in place, and how many are still opening. */
export function mergeBodies(data: VaultData, done: Memory[]): VaultData {
  if (!done.length) return data;
  const byId = new Map(done.map((m) => [m.id, m]));
  let left = 0;
  const memories = data.memories.map((m) => {
    const full = m.pending ? byId.get(m.id) : undefined;
    if (full) return full;
    if (m.pending) left++;
    return m;
  });
  const { opening: _o, ...rest } = data;
  return { ...rest, memories, ...(left ? { opening: { left, total: data.opening?.total ?? memories.length } } : {}) };
}

/** Bodies a memory that is still opening must have before it is shown whole. */
export function stillOpening(data: Pick<VaultData, "memories">): Memory[] {
  return data.memories.filter((m) => m.pending);
}
