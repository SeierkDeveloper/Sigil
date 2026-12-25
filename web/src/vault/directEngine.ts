// Direct sync on this device, without any browser API: what this device holds
// that the node does not yet, what it exchanges with the vault's other devices
// over an open channel, and how it hands changes to the node.
//
//   a change made here      becomes a DirectOp, is kept sealed on this device,
//                           goes to every connected device at once, and to the
//                           node as soon as the node answers
//   a change from a device  is checked, then decided by the rules in
//                           @sigil/core (direct.ts): taken, ignored, or a
//                           conflict where the version that does not win is kept
//   the node                is one more place to hand changes to. Handing over
//                           is compare and swap, so the same change arriving
//                           from two devices is written once
//
// The channel itself (WebRTC) and the screen are elsewhere (directNet.ts,
// useDirect.ts); here a channel is anything that sends and receives text, so
// two engines can be joined in a test.

import {
  compareClock,
  DIRECT_LIMITS,
  DirectError,
  directIdentityFromSeed,
  directIntroKey,
  DirectMeter,
  directTextHash,
  directTextKey,
  decryptJson,
  encryptJson,
  framesForOp,
  fromBase64Url,
  isDirectDeviceId,
  localDelete,
  localPut,
  memoryVersionHash,
  mergeNode,
  mergeOp,
  mergeRoster,
  newDirectIdentity,
  NO_STATE,
  openDirectDevice,
  parseDirectFrame,
  PartBuffer,
  sealDirectDevice,
  sha256Hex,
  signHello,
  tickClock,
  toBase64Url,
  verifyHello,
  waitsForNode,
  witnessClock,
  type ConflictRule,
  type DirectClock,
  type DirectFrame,
  type DirectIdentity,
  type DirectMemoryState,
  type DirectOp,
  type DirectRoster,
  type IntroKind,
  type Memory,
  type NodeVersion,
  type StoredChange,
  type StoredMemory,
} from "@sigil/core";
import { ApiError, type Api } from "./api";
import type { Unlocked } from "./ops";

// ---------------------------------------------------------------- what the engine needs from outside

export interface DirectStorage {
  get<T>(key: string): Promise<T | null>;
  put(key: string, value: unknown): Promise<void>;
  del(key: string): Promise<void>;
}

/** An open channel to one device. */
export interface DirectLink {
  send(text: string): void;
  close(): void;
  /** Resolves when the channel has room for more. */
  drain(): Promise<void>;
  onmessage: ((text: unknown) => void) | null;
  onclose: (() => void) | null;
}

export interface DirectHost {
  api: Api;
  vault: Unlocked;
  store: DirectStorage;
  now(): number;
  /** Opens a stored memory with the folder keys this device holds. Null when it cannot. */
  open(stored: StoredMemory): Promise<Memory | null>;
  /** Encrypts a memory for a folder this device holds the key of. Null when it does not. */
  reseal(memory: Memory, folderId: string): Promise<StoredChange | null>;
  knowsFolder(folderId: string): boolean;
  /** Memories changed on this device because of another device or the node. */
  applied(change: { put: StoredChange[]; removed: string[] }): void;
  /** Something the screen shows changed. */
  changed(): void;
}

export interface KeptVersion {
  vh: string;
  memoryId: string;
  folderId: string;
  head: string;
  body: string;
  rule: ConflictRule;
  /** The device whose version it was, or "node". */
  device: string;
  at: string;
  /** False while only this device keeps it. */
  onNode: boolean;
}

export interface DirectDeviceView {
  id: string;
  name: string;
  me: boolean;
  /** connected: a channel is open. present: open somewhere, reached through the node. away: not open. */
  state: "connected" | "present" | "away";
  /** When this device last exchanged with it directly, in milliseconds. */
  lastExchange: number | null;
  createdAt: string;
}

export interface WaitingView {
  memory: string;
  kind: "put" | "delete";
  at: number;
  /** Set when the node refused it for good. */
  refused: "folder" | "unreadable" | null;
}

interface Saved {
  v: 1;
  clock: DirectClock | null;
  metas: [string, DirectMemoryState][];
  waiting: string[];
  kept: Omit<KeptVersion, "head" | "body">[];
  refused: [string, "folder" | "unreadable"][];
  roster: { devices: [string, string][]; removed: string[] };
  entries: { id: string; publicKey: string; seal: string; createdAt: string }[];
  exchanged: [string, number][];
}

interface Peer {
  device: string;
  link: DirectLink;
  meter: DirectMeter;
  parts: PartBuffer;
  ready: boolean;
  heard: number;
  said: number;
  transcript: string;
  role: IntroKind;
  timer: ReturnType<typeof setTimeout> | null;
}

type NodeMemory = StoredMemory & { updatedAt?: string; deleteAfter?: string | null; clock?: { t: number; c: number; device: string } };

const MAX_METAS = 20_000;
const FLUSH_BATCH = 40;
const FLUSH_BYTES = 6 * 1024 * 1024;

export function vaultTag(introKey: Uint8Array): string {
  return sha256Hex(introKey).slice(0, 16);
}

export class DirectEngine {
  identity: DirectIdentity | null = null;
  introKey!: Uint8Array;
  private textKey!: Uint8Array;
  private prefix = "";
  roster: DirectRoster = { devices: new Map(), removed: new Set() };
  /** Removals another device told this one of, until the node confirms them or not. */
  private toldRemoved = new Set<string>();
  private entries: Saved["entries"] = [];
  private names = new Map<string, string>();
  private present = new Set<string>();
  private metas = new Map<string, DirectMemoryState>();
  private waiting = new Map<string, DirectOp>();
  private kept: KeptVersion[] = [];
  private refused = new Map<string, "folder" | "unreadable">();
  private held: DirectOp[] = [];
  private clock: DirectClock | null = null;
  private exchanged = new Map<string, number>();
  private node: Map<string, NodeMemory> | null = null;
  /** What the node showed the time before: the ciphertext of versions this device may have to send again. */
  private before: Map<string, NodeMemory> | null = null;
  /** Memories for which the node showed an older version than this device had seen, and this device no longer held the newer one to send again. */
  private wentBack = new Set<string>();
  private nodeVh = new Map<string, string>();
  private peers = new Map<string, Peer>();
  private strikes = new Map<string, { n: number; until: number }>();
  private chain: Promise<unknown> = Promise.resolve();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing = false;
  private closed = false;
  /** Null until the node was asked once; then whether the last try reached it. */
  nodeReachable: boolean | null = null;
  ready = false;

  constructor(private host: DirectHost) {}

  // ---------------------------------------------------------------- opening and closing

  /** One thing at a time: everything that changes what this device holds waits its turn. */
  private run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** Reads what this device kept from last time. With `create`, a device that has no key for direct sync yet makes one. */
  async open(create: boolean): Promise<boolean> {
    this.introKey = await directIntroKey(this.host.vault.raw);
    this.textKey = await directTextKey(this.host.vault.raw);
    this.prefix = `direct:${vaultTag(this.introKey)}`;
    const sealedId = await this.host.store.get<string>(`${this.prefix}:id`);
    if (sealedId) {
      try {
        const v = await decryptJson<{ id: string; seed: string }>(this.host.vault.key, sealedId, "sigil:direct:identity");
        this.identity = directIdentityFromSeed(v.id, fromBase64Url(v.seed));
      } catch {
        this.identity = null;
      }
    }
    if (!this.identity) {
      if (!create) return false;
      this.identity = newDirectIdentity();
      await this.host.store.put(`${this.prefix}:id`, await encryptJson(this.host.vault.key, { id: this.identity.id, seed: toBase64Url(this.identity.seed) }, "sigil:direct:identity"));
    }
    const sealed = await this.host.store.get<string>(`${this.prefix}:state`);
    if (sealed) {
      try {
        const s = await decryptJson<Saved>(this.host.vault.key, sealed, "sigil:direct:state");
        this.clock = s.clock;
        this.metas = new Map(s.metas);
        this.refused = new Map(s.refused);
        this.roster = { devices: new Map(s.roster.devices), removed: new Set(s.roster.removed) };
        this.entries = s.entries ?? [];
        this.exchanged = new Map(s.exchanged);
        for (const memory of s.waiting) {
          const box = await this.host.store.get<string>(`${this.prefix}:op:${memory}`);
          if (!box) continue;
          try {
            this.waiting.set(memory, await decryptJson<DirectOp>(this.host.vault.key, box, "sigil:direct:op"));
          } catch {
            // A change that no longer opens with this vault key is not this vault's.
          }
        }
        for (const k of s.kept) {
          const box = await this.host.store.get<string>(`${this.prefix}:kept:${k.vh}`);
          if (!box) continue;
          try {
            const c = await decryptJson<{ head: string; body: string }>(this.host.vault.key, box, "sigil:direct:kept");
            this.kept.push({ ...k, head: c.head, body: c.body });
          } catch {
            // As above.
          }
        }
      } catch {
        // Unreadable state is started again; the changes it listed are gone with it only if their boxes are unreadable too.
      }
    }
    await this.nameDevices();
    this.ready = true;
    return true;
  }

  /** Forgets this device's key for direct sync. Changes that wait stay, and go to the node as before. */
  async forgetIdentity(): Promise<void> {
    this.closePeers("off");
    this.identity = null;
    await this.host.store.del(`${this.prefix}:id`);
  }

  /** A new key for direct sync on this device, after the old one was forgotten or removed. */
  async renewIdentity(): Promise<void> {
    this.closePeers("off");
    this.identity = newDirectIdentity();
    await this.host.store.put(`${this.prefix}:id`, await encryptJson(this.host.vault.key, { id: this.identity.id, seed: toBase64Url(this.identity.seed) }, "sigil:direct:identity"));
  }

  /** Closes every channel to another device; direct sync was turned off here. */
  disconnect(): void {
    this.closePeers("off");
  }

  /** True once the node's list holds this device. */
  enrolled(): boolean {
    return !!this.identity && this.roster.devices.has(this.me) && !this.roster.removed.has(this.me);
  }

  close(): void {
    this.closed = true;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.closePeers("closed");
  }

  private closePeers(why: string): void {
    for (const p of [...this.peers.values()]) this.drop(p, why);
  }

  private async persist(): Promise<void> {
    if (this.metas.size > MAX_METAS) {
      // The oldest memories nothing waits for are forgotten first.
      const idle = [...this.metas].filter(([id, m]) => !this.waiting.has(id) && !waitsForNode(m)).sort((a, b) => (a[1].clock?.t ?? 0) - (b[1].clock?.t ?? 0));
      for (const [id] of idle.slice(0, this.metas.size - MAX_METAS)) this.metas.delete(id);
    }
    const s: Saved = {
      v: 1,
      clock: this.clock,
      metas: [...this.metas],
      waiting: [...this.waiting.keys()],
      kept: this.kept.map(({ head: _h, body: _b, ...k }) => k),
      refused: [...this.refused],
      roster: { devices: [...this.roster.devices], removed: [...this.roster.removed] },
      entries: this.entries,
      exchanged: [...this.exchanged],
    };
    await this.host.store.put(`${this.prefix}:state`, await encryptJson(this.host.vault.key, s, "sigil:direct:state"));
  }

  private async setWaiting(memory: string, op: DirectOp | null): Promise<void> {
    if (op) {
      this.waiting.set(memory, op);
      await this.host.store.put(`${this.prefix}:op:${memory}`, await encryptJson(this.host.vault.key, op, "sigil:direct:op"));
    } else if (this.waiting.delete(memory)) {
      await this.host.store.del(`${this.prefix}:op:${memory}`);
    }
  }

  private async keep(k: Omit<KeptVersion, "onNode">): Promise<void> {
    if (this.kept.some((x) => x.vh === k.vh)) return;
    const perMemory = this.kept.filter((x) => x.memoryId === k.memoryId);
    // Past the limit the oldest kept version of this one memory makes room; the limit is per memory and written down.
    if (perMemory.length >= DIRECT_LIMITS.keptPerMemory) await this.forgetKept(perMemory[perMemory.length - 1].vh);
    this.kept.unshift({ ...k, onNode: false });
    await this.host.store.put(`${this.prefix}:kept:${k.vh}`, await encryptJson(this.host.vault.key, { head: k.head, body: k.body }, "sigil:direct:kept"));
  }

  private async forgetKept(vh: string): Promise<void> {
    this.kept = this.kept.filter((k) => k.vh !== vh);
    await this.host.store.del(`${this.prefix}:kept:${vh}`);
  }

  // ---------------------------------------------------------------- the device list

  get me(): string {
    return this.identity?.id ?? "";
  }

  private async nameDevices(): Promise<void> {
    for (const e of this.entries) {
      if (this.names.has(e.id)) continue;
      try {
        this.names.set(e.id, (await openDirectDevice(this.host.vault.key, e)).name);
      } catch {
        // An entry the vault key does not open was not made by a device of this vault: it is not let in.
        this.roster.devices.delete(e.id);
      }
    }
  }

  /** Puts this device on the node's list under a name. */
  async enrol(name: string): Promise<void> {
    if (!this.identity) throw new Error("This device has no key for direct sync.");
    const entry = await sealDirectDevice(this.host.vault.key, this.identity, name);
    const r = await this.host.api.put<{ devices: NodeDevice[] }>(`direct/devices/${this.identity.id}`, { publicKey: entry.publicKey, seal: entry.seal });
    this.nodeReachable = true;
    await this.takeRoster(r.devices, []);
  }

  /** The node's list, taken into what this device knows. A device whose entry the vault key does not open is left out. */
  async takeRoster(devices: NodeDevice[], present: string[]): Promise<void> {
    const opened: NodeDevice[] = [];
    for (const d of devices) {
      if (d.removedAt) {
        opened.push(d);
        continue;
      }
      try {
        this.names.set(d.id, (await openDirectDevice(this.host.vault.key, d)).name);
        opened.push(d);
      } catch {
        // Not sealed with this vault's key: the node, or someone at the node, made it up.
      }
    }
    this.roster = mergeRoster(this.roster, opened.map((d) => ({ id: d.id, publicKey: d.publicKey, removed: !!d.removedAt })));
    // The node has spoken: what other devices said about removals is replaced by what it says.
    this.toldRemoved.clear();
    this.entries = opened.filter((d) => !d.removedAt && this.roster.devices.has(d.id)).map((d) => ({ id: d.id, publicKey: d.publicKey, seal: d.seal, createdAt: d.createdAt }));
    this.present = new Set(present.filter((id) => this.roster.devices.has(id)));
    for (const p of [...this.peers.values()]) if (!this.allowed(p.device)) this.drop(p, "removed");
    await this.persist();
    this.host.changed();
  }

  /** True for a device this one may talk to right now. */
  allowed(device: string): boolean {
    return device !== this.me && this.roster.devices.has(device) && !this.roster.removed.has(device) && !this.toldRemoved.has(device);
  }

  /** The list for checking an introduction: what the node said, less what other devices reported removed. */
  rosterNow(): DirectRoster {
    return { devices: this.roster.devices, removed: new Set([...this.roster.removed, ...this.toldRemoved]) };
  }

  blocked(device: string): boolean {
    const s = this.strikes.get(device);
    return !!s && s.n >= DIRECT_LIMITS.strikes && s.until > this.host.now();
  }

  connected(device: string): boolean {
    return !!this.peers.get(device)?.ready;
  }

  peerCount(): number {
    return this.peers.size;
  }

  // ---------------------------------------------------------------- changes made on this device

  private nodeVersion(id: string): string | null | undefined {
    if (!this.node) return undefined;
    const m = this.node.get(id);
    if (!m) return null;
    if (!m.body) return undefined;
    let vh = this.nodeVh.get(id);
    if (!vh) {
      vh = memoryVersionHash(m);
      this.nodeVh.set(id, vh);
    }
    return vh;
  }

  /** What this device holds for a memory before a change: what it kept, else what the node last showed. */
  private async baseFor(ids: string[]): Promise<void> {
    const unknown: string[] = [];
    for (const id of ids) {
      if (this.metas.has(id)) continue;
      const vh = this.nodeVersion(id);
      if (vh === undefined) unknown.push(id);
      else if (vh) this.metas.set(id, { ...NO_STATE, vh, onNode: vh, folder: this.node!.get(id)!.folderId, clock: { t: Date.parse(this.node!.get(id)!.updatedAt ?? "") || 0, c: 0 }, device: "node" });
    }
    if (!unknown.length) return;
    // A vault opened titles first: the node is asked which versions it holds. Offline, the change is made on nothing known,
    // and the rules decide when the node is reached.
    try {
      const r = await this.host.api.post<{ versions: Record<string, string | null> }>("direct/versions", { ids: unknown });
      for (const id of unknown) {
        const vh = r.versions[id];
        if (vh) this.metas.set(id, { ...NO_STATE, vh, onNode: vh, folder: this.node?.get(id)?.folderId ?? null, clock: { t: 0, c: 0 }, device: "node" });
      }
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 0)) throw err;
    }
  }

  private async textOf(stored: StoredMemory): Promise<string | null> {
    const m = await this.host.open(stored);
    return m ? directTextHash(this.textKey, m) : null;
  }

  /** How much waits on this device. */
  private waitingBytes(): number {
    let n = 0;
    for (const op of this.waiting.values()) n += (op.stored?.head.length ?? 0) + (op.stored?.body.length ?? 0);
    return n;
  }

  /** Whether this device can take these changes on. When it cannot, they go the plain way through the node. */
  canTake(stored: StoredChange[]): boolean {
    const bytes = stored.reduce((n, s) => n + s.head.length + s.body.length, 0);
    return this.ready && !!this.identity && stored.every((s) => s.head.length + s.body.length <= DIRECT_LIMITS.opBytes) && this.waiting.size + stored.length <= DIRECT_LIMITS.waitingOps && this.waitingBytes() + bytes <= DIRECT_LIMITS.waitingBytes;
  }

  /**
   * Saves memories: kept here, sent to connected devices, handed to the node.
   * Resolves once they are safe on this device and the node was tried. Throws
   * what the node answered when it refused (signed out, a folder that is gone);
   * a node that cannot be reached is not an error here.
   */
  async save(stored: StoredChange[]): Promise<void> {
    const ops = await this.run(async () => {
      await this.baseFor(stored.map((s) => s.id));
      const made: DirectOp[] = [];
      for (const s of stored) {
        this.clock = tickClock(this.clock, this.host.now());
        const r = localPut(this.metas.get(s.id), { device: this.me, clock: this.clock, stored: s, text: await this.textOf(s) });
        this.metas.set(s.id, r.state);
        this.refused.delete(s.id);
        await this.setWaiting(s.id, r.op);
        made.push(r.op);
      }
      await this.persist();
      return made;
    });
    this.host.changed();
    for (const op of ops) this.broadcast(op, null);
    await this.flushNow(ops.map((o) => o.memory));
  }

  /** Deletes memories, the same way. Returns the ones this device knew of; the rest it cannot delete on its own. */
  async remove(ids: string[]): Promise<string[]> {
    const done: string[] = [];
    const ops = await this.run(async () => {
      await this.baseFor(ids);
      const made: DirectOp[] = [];
      for (const id of ids) {
        const prev = this.metas.get(id);
        if (!prev || prev.vh === null) continue;
        done.push(id);
        if (prev.deleted) continue;
        this.clock = tickClock(this.clock, this.host.now());
        const r = localDelete(prev, { device: this.me, clock: this.clock, memory: id });
        this.metas.set(id, r.state);
        this.refused.delete(id);
        // A memory made here that never reached the node: nothing is left to hand over, but other devices may hold it.
        await this.setWaiting(id, r.op);
        made.push(r.op);
        for (const k of this.kept.filter((x) => x.memoryId === id)) await this.forgetKept(k.vh);
      }
      await this.persist();
      return made;
    });
    this.host.changed();
    for (const op of ops) this.broadcast(op, null);
    await this.flushNow(ops.map((o) => o.memory));
    return done;
  }

  // ---------------------------------------------------------------- the node

  /**
   * Fetches the vault from the node and compares it with what this device
   * holds. No change is handed to the node while the answer is on its way, so
   * the answer is never older than what this device believes the node holds.
   */
  async sync<T extends { memories: NodeMemory[] }>(fetch: () => Promise<T>): Promise<T> {
    while (this.flushing) await new Promise((r) => setTimeout(r, 20));
    this.flushing = true;
    try {
      const raw = await fetch();
      await this.absorb(raw.memories);
      return raw;
    } finally {
      this.flushing = false;
    }
  }

  /** The node's answer for the whole vault: what it holds is compared with what this device holds. Use sync() unless nothing can be in flight. */
  async absorb(memories: NodeMemory[]): Promise<void> {
    const change = { put: [] as StoredChange[], removed: [] as string[] };
    if (!this.ready) return;
    await this.run(async () => {
      this.before = this.node;
      this.node = new Map(memories.map((m) => [m.id, m]));
      this.nodeVh.clear();
      this.nodeReachable = true;
      const full = memories.every((m) => !!m.body);
      if (!full) return;
      for (const [id, meta] of [...this.metas]) {
        if (this.refused.has(id)) continue;
        const m = this.node.get(id) ?? null;
        await this.meetNode(id, meta, m && m.body ? (m as NodeMemory & { body: string }) : null, change);
      }
      await this.persist();
    });
    if (change.put.length || change.removed.length) this.host.applied(change);
    this.host.changed();
    this.kick();
  }

  /** What this device last kept of the node's answer (the copy for offline reading), before the node is asked again. */
  prime(memories: NodeMemory[]): void {
    if (!this.node) this.node = new Map(memories.map((m) => [m.id, m]));
  }

  /** How many memories the node showed in an older version than this device had seen, without this device being able to send the newer one. */
  olderFromNode(): number {
    return this.wentBack.size;
  }

  private async nodeView(m: (NodeMemory & { body: string }) | null): Promise<NodeVersion | null> {
    if (!m) return null;
    const view: NodeVersion = { vh: memoryVersionHash(m), folder: m.folderId, text: await this.textOf(m), at: Date.parse(m.updatedAt ?? "") || this.host.now() };
    return m.clock ? { ...view, clock: { t: m.clock.t, c: m.clock.c }, device: m.clock.device } : view;
  }

  /** The clock of the change the node's version came from, asked when two changes made apart have to be told apart. */
  private async nodeClock(id: string, vh: string): Promise<{ t: number; c: number; device: string } | null> {
    try {
      const r = await this.host.api.post<{ versions: Record<string, string | null>; clocks?: Record<string, { t: number; c: number; device: string }> }>("direct/versions", { ids: [id] });
      return r.versions[id] === vh ? (r.clocks?.[id] ?? null) : null;
    } catch {
      return null;
    }
  }

  /** One memory, this device and the node. Returns the version to expect on the node when this device's has to go there. */
  private async meetNode(id: string, meta: DirectMemoryState, m: (NodeMemory & { body: string }) | null, change: { put: StoredChange[]; removed: string[] }): Promise<void> {
    let node = await this.nodeView(m);
    let step = mergeNode(meta, node, id);
    if (step.action === "conflict" && node && !node.clock) {
      // The whole vault comes without clocks: this one is asked for, so the later change wins and not the one that reached the node last.
      const clock = await this.nodeClock(id, node.vh);
      if (clock) {
        node = { ...node, clock: { t: clock.t, c: clock.c }, device: clock.device };
        step = mergeNode(meta, node, id);
      }
    }
    const mine = this.waiting.get(id) ?? null;
    switch (step.action) {
      case "settled":
        this.metas.set(id, step.state);
        // A saved memory the node holds needs no keeping. A deletion is kept a while for devices that were not connected (tick).
        if (mine && mine.vh === step.state.vh && mine.kind === "put") await this.setWaiting(id, null);
        return;
      case "adopt":
        this.metas.set(id, step.state);
        await this.setWaiting(id, null);
        change.put.push(asChange(m!));
        return;
      case "drop":
        this.metas.set(id, step.state);
        await this.setWaiting(id, null);
        change.removed.push(id);
        return;
      case "push":
      case "push-delete":
        // The node holds what this device expected, or an older version of its own line: the change goes to it.
        this.metas.set(id, { ...step.state, onNode: step.expect });
        if (!mine) {
          // This device took its version from the node earlier. When it still holds that ciphertext, it sends it again.
          const had = this.before?.get(id);
          if (had?.body && memoryVersionHash(had) === meta.vh && this.canTake([asChange(had as NodeMemory & { body: string })])) {
            const again: DirectOp = { v: 1, id: `n${meta.vh!.slice(0, 31)}`, memory: id, kind: "put", device: this.me, clock: meta.clock ?? { t: 0, c: 0 }, vh: meta.vh!, base: meta.seen.slice(0, DIRECT_LIMITS.lineage), folder: had.folderId, text: meta.text, from: null, stored: asChange(had as NodeMemory & { body: string }) };
            await this.setWaiting(id, again);
            change.put.push(again.stored!);
            return;
          }
          // Otherwise the node's word stands, and the owner is told that it showed something older.
          if (step.expect !== null || m) this.wentBack.add(id);
          if (m) {
            this.metas.set(id, { ...NO_STATE, vh: node!.vh, onNode: node!.vh, folder: node!.folder, text: node!.text, clock: { t: node!.at, c: 0 }, device: "node", seen: step.state.seen });
            change.put.push(asChange(m));
          } else {
            this.metas.delete(id);
            change.removed.push(id);
          }
        }
        return;
      case "conflict": {
        const r = step.result;
        const at = new Date(this.host.now()).toISOString();
        if (r.winner === "theirs") {
          if (r.keep === "ours" && mine?.stored) await this.keep({ vh: mine.vh, memoryId: id, folderId: mine.stored.folderId, head: mine.stored.head, body: mine.stored.body, rule: r.rule, device: mine.device, at });
          this.metas.set(id, { ...r.state, onNode: node!.vh });
          await this.setWaiting(id, null);
          change.put.push(asChange(m!));
          if (r.moveTo) await this.moveHere(id, asChange(m!), r.moveTo, change);
        } else {
          if (r.keep === "theirs") await this.keep({ vh: node!.vh, memoryId: id, folderId: m!.folderId, head: m!.head, body: m!.body, rule: r.rule, device: step.op.device, at });
          // This device's version stays and goes to the node, which is known to hold the other one.
          this.metas.set(id, { ...r.state, onNode: node!.vh });
          if (r.moveTo && mine?.stored) await this.moveHere(id, mine.stored, r.moveTo, change);
        }
        return;
      }
    }
  }

  /** The text that stays is saved again in the folder the other side moved the memory to. */
  private async moveHere(id: string, stored: StoredChange, folderId: string, change: { put: StoredChange[]; removed: string[] }): Promise<void> {
    const memory = await this.host.open(stored);
    const again = memory ? await this.host.reseal({ ...memory, folderId }, folderId) : null;
    if (!again) return;
    this.clock = tickClock(this.clock, this.host.now());
    const r = localPut(this.metas.get(id), { device: this.me, clock: this.clock, stored: again, text: memory ? directTextHash(this.textKey, memory) : null });
    this.metas.set(id, r.state);
    await this.setWaiting(id, r.op);
    change.put.push(again);
    this.broadcast(r.op, null);
  }

  /** Asks for a flush soon. Called after anything that may have left something to hand over. */
  kick(delay = 250): void {
    if (this.closed || this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flushNow().catch(() => undefined);
    }, delay);
  }

  /** What still has to go to the node. */
  private due(): DirectOp[] {
    return [...this.waiting.values()].filter((op) => {
      const meta = this.metas.get(op.memory);
      return !!meta && meta.vh === op.vh && waitsForNode(meta) && !this.refused.has(op.memory);
    });
  }

  /**
   * Hands waiting changes to the node. With `must`, an answer from the node
   * that refuses one of those memories is thrown to whoever saved it.
   */
  async flushNow(must: string[] = []): Promise<void> {
    if (!this.ready || this.closed) return;
    if (this.flushing) {
      if (!must.length) return;
      // A save waits for the flush under way, then runs its own.
      while (this.flushing) await new Promise((r) => setTimeout(r, 20));
    }
    this.flushing = true;
    const change = { put: [] as StoredChange[], removed: [] as string[] };
    let failure: unknown = null;
    try {
      for (let round = 0; round < 6; round++) {
        const due = this.due();
        const keptDue = this.kept.filter((k) => !k.onNode).slice(0, 20);
        if (!due.length && !keptDue.length) break;
        const batch: DirectOp[] = [];
        let bytes = 0;
        for (const op of due) {
          const size = (op.stored?.head.length ?? 0) + (op.stored?.body.length ?? 0);
          if (batch.length && (batch.length >= FLUSH_BATCH || bytes + size > FLUSH_BYTES)) break;
          batch.push(op);
          bytes += size;
        }
        const body = {
          device: this.me || undefined,
          items: batch.map((op) => ({ id: op.memory, expect: plainVersion(this.metas.get(op.memory)!.onNode), put: op.stored, ...(op.stored && isDirectDeviceId(op.device) ? { clock: op.clock, device: op.device } : {}) })),
          kept: keptDue.map(({ onNode: _o, ...k }) => k),
        };
        let r: FlushAnswer;
        try {
          r = await this.host.api.post<FlushAnswer>("direct/flush", body);
          this.nodeReachable = true;
        } catch (err) {
          if (err instanceof ApiError && err.status === 0) this.nodeReachable = false;
          failure = err;
          break;
        }
        let progressed = keptDue.length > 0;
        await this.run(async () => {
          for (const k of keptDue) {
            const mine = this.kept.find((x) => x.vh === k.vh);
            // Held by the node now. One the node did not take (its memory is not there yet, or a limit) stays on this device and is offered again later.
            if (mine && r.held.includes(k.vh)) mine.onNode = true;
          }
          for (const res of r.results) {
            const op = batch.find((b) => b.memory === res.id);
            const meta = this.metas.get(res.id);
            if (!op || !meta) continue;
            if (res.result === "ok" || res.result === "same") {
              progressed = true;
              this.metas.set(res.id, { ...meta, onNode: op.kind === "delete" ? null : op.vh });
              // Unless this device changed it again while the node was answering: then the newer change still waits.
              if (meta.vh === op.vh) await this.setWaiting(res.id, null);
            } else if (res.result === "gone") {
              // Exactly this version was deleted on the node while this device was away: it goes here too.
              progressed = true;
              this.metas.set(res.id, { ...NO_STATE, seen: [meta.vh!, ...meta.seen].slice(0, DIRECT_LIMITS.seen) });
              await this.setWaiting(res.id, null);
              change.removed.push(res.id);
            } else if (res.result === "refused") {
              progressed = true;
              this.refused.set(res.id, res.reason);
            } else if (res.result === "conflict") {
              progressed = true;
              const cur = res.current && res.current.body ? (res.current as NodeMemory & { body: string }) : null;
              if (this.node) {
                if (cur) this.node.set(res.id, cur);
                else this.node.delete(res.id);
                this.nodeVh.delete(res.id);
              }
              await this.meetNode(res.id, meta, cur, change);
            }
          }
          await this.persist();
        });
        if (!progressed) break;
      }
    } finally {
      this.flushing = false;
    }
    if (change.put.length || change.removed.length) this.host.applied(change);
    this.host.changed();
    if (failure) {
      if (failure instanceof ApiError && failure.status === 0) return;
      throw failure;
    }
    const refused = must.find((id) => this.refused.get(id) === "folder");
    if (refused) throw new ApiError(400, "A memory points at a folder that does not exist.", "invalid");
  }

  /** The owner gives up a change the node refused, or puts a kept version away. */
  async discardWaiting(memory: string): Promise<void> {
    const change = { put: [] as StoredChange[], removed: [] as string[] };
    await this.run(async () => {
      await this.setWaiting(memory, null);
      this.refused.delete(memory);
      const m = this.node?.get(memory);
      if (m?.body) {
        const vh = memoryVersionHash(m);
        this.metas.set(memory, { ...NO_STATE, vh, onNode: vh, folder: m.folderId, device: "node", clock: { t: 0, c: 0 }, seen: this.metas.get(memory)?.seen ?? [] });
        change.put.push(asChange(m as NodeMemory & { body: string }));
      } else {
        this.metas.delete(memory);
        change.removed.push(memory);
      }
      await this.persist();
    });
    this.host.applied(change);
    this.host.changed();
  }

  async discardKept(vh: string): Promise<void> {
    const k = this.kept.find((x) => x.vh === vh);
    if (!k) return;
    if (k.onNode) {
      try {
        await this.host.api.del(`direct/kept/${vh}`);
      } catch (err) {
        if (!(err instanceof ApiError && (err.status === 0 || err.status === 404))) throw err;
        if (err.status === 0) throw err;
      }
    }
    await this.run(async () => {
      await this.forgetKept(vh);
      await this.persist();
    });
    this.host.changed();
  }

  /** Takes in the versions the node keeps (made by this vault's other devices). */
  async takeKept(rows: Omit<KeptVersion, "onNode">[]): Promise<void> {
    await this.run(async () => {
      const onNode = new Set(rows.map((r) => r.vh));
      for (const k of this.kept) if (k.onNode && !onNode.has(k.vh)) await this.forgetKept(k.vh);
      for (const r of rows) {
        const mine = this.kept.find((k) => k.vh === r.vh);
        if (mine) mine.onNode = true;
        else {
          await this.keep(r);
          const added = this.kept.find((k) => k.vh === r.vh);
          if (added) added.onNode = true;
        }
      }
      await this.persist();
    });
    this.host.changed();
  }

  // ---------------------------------------------------------------- other devices

  /**
   * A channel to another device is open. Each side signs the two introductions
   * that led to it; nothing else is read from the channel before that.
   */
  attach(link: DirectLink, device: string, role: IntroKind, transcript: string): void {
    if (!this.identity || !this.allowed(device) || this.blocked(device) || this.peers.size >= DIRECT_LIMITS.peers) {
      link.close();
      return;
    }
    const old = this.peers.get(device);
    if (old) this.drop(old, "replaced");
    const peer: Peer = { device, link, meter: new DirectMeter(this.host.now), parts: new PartBuffer(this.host.now), ready: false, heard: this.host.now(), said: this.host.now(), transcript, role, timer: null };
    this.peers.set(device, peer);
    link.onmessage = (raw) => void this.heard(peer, raw);
    link.onclose = () => this.drop(peer, "closed", false);
    peer.timer = setTimeout(() => {
      if (!peer.ready) this.drop(peer, "hello");
    }, DIRECT_LIMITS.helloMs);
    this.say(peer, { t: "hello", device: this.me, sig: signHello(this.identity, transcript, role), removed: [...this.roster.removed].slice(0, 200) });
  }

  private say(peer: Peer, frame: DirectFrame): void {
    try {
      peer.link.send(JSON.stringify(frame));
      peer.said = this.host.now();
    } catch {
      this.drop(peer, "send");
    }
  }

  private drop(peer: Peer, why: string, tell = true): void {
    if (this.peers.get(peer.device) !== peer) return;
    this.peers.delete(peer.device);
    if (peer.timer) clearTimeout(peer.timer);
    peer.link.onmessage = null;
    peer.link.onclose = null;
    if (tell) {
      try {
        peer.link.send(JSON.stringify({ t: "bye", why } satisfies DirectFrame));
      } catch {
        // Already closed.
      }
    }
    try {
      peer.link.close();
    } catch {
      // Already closed.
    }
    this.host.changed();
  }

  private strike(device: string): void {
    const s = this.strikes.get(device) ?? { n: 0, until: 0 };
    s.n++;
    s.until = this.host.now() + DIRECT_LIMITS.strikeMinutes * 60_000;
    this.strikes.set(device, s);
  }

  private async heard(peer: Peer, raw: unknown): Promise<void> {
    if (this.peers.get(peer.device) !== peer) return;
    try {
      peer.meter.frame();
      const f = parseDirectFrame(raw);
      peer.heard = this.host.now();
      if (!peer.ready) {
        const other: IntroKind = peer.role === "offer" ? "answer" : "offer";
        if (f.t !== "hello" || f.device !== peer.device || !verifyHello(this.rosterNow(), peer.device, peer.transcript, other, f.sig)) throw new DirectError("hello");
        peer.ready = true;
        if (peer.timer) clearTimeout(peer.timer);
        // A removal the other device knows of holds here until the node says otherwise. It cannot remove this device or itself.
        for (const id of f.removed) if (id !== this.me && id !== peer.device && this.roster.devices.has(id)) this.toldRemoved.add(id);
        for (const p of [...this.peers.values()]) if (!this.allowed(p.device)) this.drop(p, "removed");
        this.exchanged.set(peer.device, this.host.now());
        this.say(peer, { t: "have", ops: this.haveList() });
        void this.persist();
        this.host.changed();
        return;
      }
      switch (f.t) {
        case "hello":
          throw new DirectError("frame");
        case "have": {
          const want = f.ops.filter((o) => this.lacks(o.memory, o.vh)).map((o) => o.id);
          if (want.length) this.say(peer, { t: "want", ids: want });
          // What the other device did not list, it may lack: it asks for what it wants from this device's own list.
          return;
        }
        case "want": {
          const byId = new Map([...this.waiting.values()].map((op) => [op.id, op]));
          for (const id of f.ids) {
            const op = byId.get(id);
            if (op) await this.sendOp(peer, op);
          }
          return;
        }
        case "op":
          peer.meter.op();
          await this.receive(f.op, peer);
          return;
        case "part": {
          const op = peer.parts.add(f);
          if (op) {
            peer.meter.op();
            await this.receive(op, peer);
          }
          return;
        }
        case "ping":
          return;
        case "bye":
          this.drop(peer, "bye", false);
          return;
      }
    } catch (err) {
      if (err instanceof DirectError) this.strike(peer.device);
      this.drop(peer, err instanceof DirectError ? err.code : "error");
    }
  }

  private haveList(): { id: string; memory: string; vh: string }[] {
    return [...this.waiting.values()].slice(0, DIRECT_LIMITS.listIds).map((op) => ({ id: op.id, memory: op.memory, vh: op.vh }));
  }

  private lacks(memory: string, vh: string): boolean {
    const meta = this.metas.get(memory);
    if (meta && (meta.vh === vh || meta.seen.includes(vh))) return false;
    return this.nodeVersion(memory) !== vh;
  }

  private async sendOp(peer: Peer, op: DirectOp): Promise<void> {
    let frames: string[];
    try {
      frames = framesForOp(op);
    } catch {
      return;
    }
    for (const f of frames) {
      if (this.peers.get(peer.device) !== peer) return;
      await peer.link.drain();
      try {
        peer.link.send(f);
        peer.said = this.host.now();
      } catch {
        this.drop(peer, "send");
        return;
      }
    }
    this.exchanged.set(peer.device, this.host.now());
  }

  private broadcast(op: DirectOp, except: string | null): void {
    for (const p of this.peers.values()) if (p.ready && p.device !== except) void this.sendOp(p, op);
  }

  /** A change from another device: decided by the rules, kept, shown, passed on. */
  private async receive(op: DirectOp, peer: Peer): Promise<void> {
    if (op.device === this.me) return;
    const change = { put: [] as StoredChange[], removed: [] as string[] };
    let pass = false;
    let back: DirectOp | null = null;
    await this.run(async () => {
      // A change for a folder this device has not seen from the node waits: a peer cannot make a folder appear.
      if (op.kind === "put" && !this.host.knowsFolder(op.folder!)) {
        if (this.held.length < 200 && !this.held.some((h) => h.id === op.id)) this.held.push(op);
        return;
      }
      const fresh = !this.metas.has(op.memory);
      if (fresh) await this.baseFor([op.memory]);
      // Not more than this device keeps, whoever sends it.
      if (!this.waiting.has(op.memory) && !this.canTake(op.stored ? [op.stored] : [])) return;
      this.clock = witnessClock(this.clock, op.clock, this.host.now());
      const prev = this.metas.get(op.memory);
      const mine = this.waiting.get(op.memory) ?? null;
      const r = mergeOp(prev, op);
      const at = new Date(this.host.now()).toISOString();
      if (r.action === "ignore") {
        // The other device holds something this one already replaced: it gets this device's version back.
        if (r.reason === "old" && mine) back = mine;
        // The node got this very version a moment before this device heard of it: nothing waits, and it is shown.
        if (fresh && op.stored && prev?.vh === op.vh) change.put.push(op.stored);
        return;
      }
      this.metas.set(op.memory, r.state);
      if (r.action === "take") {
        await this.setWaiting(op.memory, op);
        if (op.stored) change.put.push(op.stored);
        else change.removed.push(op.memory);
        pass = true;
      } else if (r.winner === "theirs") {
        const held = mine?.stored ?? this.currentStored(op.memory, prev);
        if (r.keep === "ours" && held && prev?.vh) await this.keep({ vh: prev.vh, memoryId: op.memory, folderId: held.folderId, head: held.head, body: held.body, rule: r.rule, device: prev.device ?? this.me, at });
        await this.setWaiting(op.memory, op);
        if (op.stored) change.put.push(op.stored);
        pass = true;
        if (r.moveTo && op.stored) await this.moveHere(op.memory, op.stored, r.moveTo, change);
      } else {
        if (r.keep === "theirs" && op.stored) await this.keep({ vh: op.vh, memoryId: op.memory, folderId: op.stored.folderId, head: op.stored.head, body: op.stored.body, rule: r.rule, device: op.device, at });
        const held = mine?.stored ?? this.currentStored(op.memory, prev);
        if (r.moveTo && held) await this.moveHere(op.memory, held, r.moveTo, change);
        else if (mine) back = mine;
        else if (held && prev) {
          // This device's version came from the node and was never a waiting change: it becomes one, so the other device gets it.
          const again: DirectOp = { v: 1, id: `n${prev.vh!.slice(0, 31)}`, memory: op.memory, kind: "put", device: prev.device === "node" ? this.me : (prev.device ?? this.me), clock: prev.clock ?? { t: 0, c: 0 }, vh: prev.vh!, base: [], folder: held.folderId, text: prev.text, from: null, stored: held };
          back = again;
        }
      }
      this.exchanged.set(peer.device, this.host.now());
      await this.persist();
    });
    if (change.put.length || change.removed.length) this.host.applied(change);
    this.host.changed();
    if (pass) this.broadcast(op, peer.device);
    if (back && this.peers.get(peer.device) === peer) void this.sendOp(peer, back);
    this.kick();
  }

  /** The ciphertext of the version this device holds, when it is the node's. */
  private currentStored(memory: string, meta: DirectMemoryState | undefined): StoredChange | null {
    const m = this.node?.get(memory);
    if (!m?.body || !meta?.vh || this.nodeVersion(memory) !== meta.vh) return null;
    return asChange(m as NodeMemory & { body: string });
  }

  /** The folders changed: changes that waited for a folder are looked at again. */
  async foldersChanged(): Promise<void> {
    if (!this.held.length) return;
    const again = this.held.splice(0);
    for (const op of again) {
      const peer = this.peers.get(op.device) ?? [...this.peers.values()][0];
      if (peer) await this.receive(op, peer);
      else this.held.push(op);
    }
  }

  /** Every few seconds: keep channels alive, close silent ones, try the node again. */
  tick(): void {
    const now = this.host.now();
    for (const p of [...this.peers.values()]) {
      if (now - p.heard > DIRECT_LIMITS.idleMs) this.drop(p, "idle");
      else if (p.ready && now - p.said > 20_000) this.say(p, { t: "ping" });
    }
    // A deletion of something the node never held is kept two weeks for devices that were not connected, then let go.
    for (const op of [...this.waiting.values()]) {
      const meta = this.metas.get(op.memory);
      if (op.kind === "delete" && meta && !waitsForNode(meta) && now - op.clock.t > 14 * 86400_000) void this.setWaiting(op.memory, null);
    }
    if (this.due().length || this.kept.some((k) => !k.onNode)) this.kick(0);
  }

  // ---------------------------------------------------------------- what the screen shows

  devices(): DirectDeviceView[] {
    return this.entries
      .filter((e) => this.roster.devices.has(e.id) && !this.roster.removed.has(e.id))
      .map((e) => ({
        id: e.id,
        name: this.names.get(e.id) ?? "A device",
        me: e.id === this.me,
        state: this.connected(e.id) ? ("connected" as const) : this.present.has(e.id) ? ("present" as const) : ("away" as const),
        lastExchange: this.exchanged.get(e.id) ?? null,
        createdAt: e.createdAt,
      }))
      .sort((a, b) => Number(b.me) - Number(a.me) || (a.createdAt < b.createdAt ? -1 : 1));
  }

  waitingList(): WaitingView[] {
    return [...this.waiting.values()]
      .filter((op) => {
        const meta = this.metas.get(op.memory);
        return !!meta && meta.vh === op.vh && (waitsForNode(meta) || this.refused.has(op.memory));
      })
      .map((op) => ({ memory: op.memory, kind: op.kind, at: op.clock.t, refused: this.refused.get(op.memory) ?? null }))
      .sort((a, b) => b.at - a.at);
  }

  /** Changes kept here that the node does not hold, to lay over what the node sent. Newest clock last. */
  overlay(): DirectOp[] {
    return [...this.waiting.values()]
      .filter((op) => {
        const meta = this.metas.get(op.memory);
        return !!meta && meta.vh === op.vh;
      })
      .sort((a, b) => compareClock(a.clock, a.device, b.clock, b.device));
  }

  keptList(): KeptVersion[] {
    return this.kept;
  }

  connectedCount(): number {
    return [...this.peers.values()].filter((p) => p.ready).length;
  }
}

export interface NodeDevice {
  id: string;
  publicKey: string;
  seal: string;
  createdAt: string;
  seenAt: number;
  removedAt: string | null;
}

interface FlushAnswer {
  results: (
    | { id: string; result: "ok" | "same"; vh: string | null }
    | { id: string; result: "conflict"; current: NodeMemory | null }
    | { id: string; result: "gone" }
    | { id: string; result: "refused"; reason: "folder" }
  )[];
  kept: number;
  held: string[];
}

/** A deletion is not a version the node can hold. */
function plainVersion(vh: string | null): string | null {
  return vh && /^[0-9a-f]{64}$/.test(vh) ? vh : null;
}

function asChange(m: NodeMemory & { body: string }): StoredChange {
  return { id: m.id, folderId: m.folderId, head: m.head, body: m.body, ...(m.deleteAfter ? { deleteAfter: m.deleteAfter } : {}) };
}
