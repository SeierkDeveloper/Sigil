"use client";

// Direct sync in an open vault: the engine (directEngine.ts), the connections
// (directNet.ts) and what the screens need to show.
//
// The vault's own requests go through the wrapper made here. Three of them are
// taken over while direct sync runs on this device:
//
//   GET  vault             the node's answer is compared with what this device holds
//   PUT  memories          the change is kept here, sent to connected devices, handed to the node
//   POST memories/delete   the same, for a deletion
//
// Everything else, and large batches such as an import, goes to the node as it
// always did. One tab per browser runs direct sync (a Web Lock decides which);
// other tabs of the same vault work through the node as before.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { decryptMemory, directIntroKey, encryptMemory, openFolder, type Memory, type OpenFolder, type StoredChange, type StoredMemory } from "@sigil/core";
import { ApiError, type Api } from "./api";
import * as ops from "./ops";
import { errorText } from "./context";
import { defaultDeviceName } from "./deviceOps";
import { deviceStore } from "./offline";
import { DirectEngine, vaultTag, type DirectDeviceView, type KeptVersion, type NodeDevice, type WaitingView } from "./directEngine";
import { DirectNet, rtcAvailable, type CodeShown } from "./directNet";

const FLAG = "sigil:direct";
/** More than this many memories in one request is an import or a clean-up: it goes to the node the plain way. */
const TAKE_AT_ONCE = 50;

export type DirectStatus = "starting" | "unavailable" | "other-tab" | "off" | "removed" | "on";

export interface Direct {
  status: DirectStatus;
  /** This device's id on the list, or "" while it has none. */
  me: string;
  /** Whether the node's list holds this device. Until it does, other devices do not let it in. */
  enrolled: boolean;
  devices: DirectDeviceView[];
  waiting: WaitingView[];
  kept: KeptVersion[];
  /** How many devices are connected directly right now. */
  connected: number;
  olderFromNode: number;
  /** Null until the node was asked once. */
  nodeReachable: boolean | null;
  /** A device of this vault is open elsewhere, and no direct connection to it came about. */
  notNear: boolean;
  error: string | null;
  setOn(on: boolean): Promise<void>;
  removeDevice(id: string): Promise<void>;
  showCode(): Promise<CodeShown>;
  takeAnswer(text: string): Promise<string>;
  answerCode(text: string): Promise<CodeShown & { opened: Promise<string>; from: string }>;
  cancelCode(): void;
  discardWaiting(memory: string): Promise<void>;
  discardKept(vh: string): Promise<void>;
  /** Opens a kept version for reading. Null when its folder's key has changed since. */
  openKept(k: KeptVersion): Promise<Memory | null>;
  /** Makes a kept version the one shown; the version shown until now is replaced. */
  useKept(k: KeptVersion): Promise<void>;
  /** Lays the changes that wait on this device over what the node sent. */
  lay(d: ops.VaultData): Promise<ops.VaultData>;
}

function flag(): "on" | "off" | "removed" {
  try {
    const v = window.localStorage.getItem(FLAG);
    return v === "off" || v === "removed" ? v : "on";
  } catch {
    return "on";
  }
}

function setFlag(v: "on" | "off" | "removed"): void {
  try {
    if (v === "on") window.localStorage.removeItem(FLAG);
    else window.localStorage.setItem(FLAG, v);
  } catch {
    // Not kept: the choice holds until the page is closed.
  }
}

/** Whether this browser keeps what the page stores (a private window may not). Without it nothing can wait here. */
async function persists(): Promise<boolean> {
  if (typeof indexedDB === "undefined") return false;
  const probe = `probe-${Date.now()}`;
  await deviceStore.put("direct:probe", probe);
  return (await deviceStore.get<string>("direct:probe")) === probe;
}

/** One tab per browser runs direct sync for a vault. Resolves with the way to let go, or null when another tab holds it. */
function takeLock(name: string, wait: AbortSignal | null): Promise<(() => void) | null> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks) return Promise.resolve(() => undefined);
  return new Promise((resolve) => {
    locks
      .request(name, wait ? { signal: wait } : { ifAvailable: true }, (held) => {
        if (!held) {
          resolve(null);
          return undefined;
        }
        return new Promise<void>((free) => resolve(free));
      })
      .catch(() => resolve(null));
  });
}

export function mergeMemories(list: Memory[], put: Memory[], removed: string[]): Memory[] {
  if (!put.length && !removed.length) return list;
  const gone = new Set([...removed, ...put.map((m) => m.id)]);
  const next = [...put, ...list.filter((m) => !gone.has(m.id))];
  next.sort((a, b) => (a.editedAt < b.editedAt ? 1 : a.editedAt > b.editedAt ? -1 : 0));
  return next;
}

type View = Omit<Direct, "error" | "setOn" | "removeDevice" | "showCode" | "takeAnswer" | "answerCode" | "cancelCode" | "discardWaiting" | "discardKept" | "openKept" | "useKept" | "lay">;

const NOTHING: View = { status: "starting", me: "", enrolled: false, devices: [], waiting: [], kept: [], connected: 0, olderFromNode: 0, nodeReachable: null, notNear: false };

/** What the screens show, read from the engine at this moment. */
function look(engine: DirectEngine | null, net: DirectNet | null): View {
  if (!engine?.ready) return NOTHING;
  const f = flag();
  const status: DirectStatus = f === "removed" ? "removed" : f === "off" ? "off" : "on";
  const devices = engine.devices();
  return {
    status,
    me: engine.me,
    enrolled: engine.enrolled(),
    devices,
    waiting: engine.waitingList(),
    kept: [...engine.keptList()],
    connected: engine.connectedCount(),
    olderFromNode: engine.olderFromNode(),
    nodeReachable: engine.nodeReachable,
    notNear: status === "on" && net?.note === "not-near" && engine.connectedCount() === 0 && devices.some((d) => !d.me && d.state === "present"),
  };
}

function mark(v: View): string {
  return JSON.stringify({ ...v, kept: v.kept.map((k) => k.vh + (k.onNode ? "n" : "")) });
}

interface Options {
  /** The folders open in this vault, as the screen holds them. */
  folders: OpenFolder[] | null;
  update(fn: (d: ops.VaultData) => ops.VaultData): void;
  /** Called when direct sync starts late (another tab let go): the vault is loaded again through it. */
  reload?(): void;
  /** The copy this vault was opened from when the node could not be reached. */
  copy?: ops.ServerVault["memories"];
  graceDays?: number;
}

export function useDirect(base: Api, vault: ops.Unlocked, opts: Options): { api: Api; direct: Direct } {
  const [mode, setMode] = useState<"starting" | "unavailable" | "other-tab" | "ready">("starting");
  const [view, setView] = useState<View>(NOTHING);
  const [error, setError] = useState<string | null>(null);
  const engineRef = useRef<DirectEngine | null>(null);
  const netRef = useRef<DirectNet | null>(null);
  const started = useRef<Promise<void>>(Promise.resolve());
  const folders = useRef(new Map<string, OpenFolder>());
  const optsRef = useRef(opts);
  const applying = useRef<Promise<void>>(Promise.resolve());
  const enrolTried = useRef(0);
  const tickRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    optsRef.current = opts;
  });

  // Folders made or changed on the screen are known to the engine at once.
  const shown = opts.folders;
  useEffect(() => {
    if (!shown) return;
    for (const f of shown) folders.current.set(f.id, f);
    void engineRef.current?.foldersChanged();
  }, [shown]);

  const open = useCallback(async (s: StoredMemory): Promise<Memory | null> => {
    const f = folders.current.get(s.folderId);
    if (!f) return null;
    try {
      return await decryptMemory(f, s);
    } catch {
      return null;
    }
  }, []);

  const enrol = useCallback(async (engine: DirectEngine): Promise<void> => {
    if (engine.enrolled() || Date.now() - enrolTried.current < 20_000) return;
    enrolTried.current = Date.now();
    try {
      if (!engine.identity) await engine.renewIdentity();
      await engine.enrol(defaultDeviceName());
      setError(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 0) engine.nodeReachable = false;
      else if (err instanceof ApiError && err.code === "direct_removed") {
        // This device's key was removed while it was away: it stays off until its owner turns it on again.
        setFlag("removed");
        netRef.current?.stop();
        await engine.forgetIdentity();
      } else if (!(err instanceof ApiError && err.status === 401)) setError(errorText(err));
    }
  }, []);

  useEffect(() => {
    let alive = true;
    let release: (() => void) | null = null;
    let timer = 0;
    let bumpTimer = 0;
    const waitLock = new AbortController();
    const bump = () => {
      if (!alive || bumpTimer) return;
      bumpTimer = window.setTimeout(() => {
        bumpTimer = 0;
        if (!alive) return;
        const next = look(engineRef.current, netRef.current);
        // The same picture again (most checks change nothing) does not draw the vault again.
        setView((prev) => (mark(prev) === mark(next) ? prev : next));
      }, 80);
    };
    tickRef.current = bump;
    const engine = new DirectEngine({
      api: base,
      vault,
      store: deviceStore,
      now: () => Date.now(),
      open,
      reseal: async (m, folderId) => {
        const f = folders.current.get(folderId);
        return f ? ((await encryptMemory(f, { ...m, folderId })) as StoredChange) : null;
      },
      knowsFolder: (id) => folders.current.has(id),
      applied: (c) => {
        // One after another, so two changes to the same memory land in the order they were decided.
        applying.current = applying.current.then(async () => {
          const put = (await Promise.all(c.put.map((s) => open(s)))).filter((m): m is Memory => !!m);
          if (alive) optsRef.current.update((d) => ({ ...d, memories: mergeMemories(d.memories, put, c.removed) }));
        });
      },
      changed: bump,
    });
    let done: () => void = () => undefined;
    started.current = new Promise<void>((r) => (done = r));

    const begin = async () => {
      await engine.open(true);
      if (!alive) return;
      if (optsRef.current.copy) engine.prime(optsRef.current.copy);
      const net = new DirectNet(engine, base, {
        origin: window.location.origin,
        changed: () => {
          if (net.removed && flag() !== "removed") setFlag("removed");
          if (flag() === "on" && engine.nodeReachable && !engine.enrolled()) void enrol(engine);
          bump();
        },
        visible: () => document.visibilityState === "visible",
      });
      engineRef.current = engine;
      netRef.current = net;
      setMode("ready");
      bump();
      if (flag() === "on") {
        // Not waited for: with the node away the vault still opens.
        void enrol(engine).then(() => alive && flag() === "on" && net.start());
      }
      timer = window.setInterval(() => {
        engine.tick();
        if (flag() === "on" && !engine.enrolled()) void enrol(engine);
      }, 5000);
    };

    void (async () => {
      try {
        if (!(await persists())) {
          setMode("unavailable");
          return;
        }
        const name = `sigil-direct-${vaultTag(await directIntroKey(vault.raw))}`;
        release = await takeLock(name, null);
        if (!alive) return;
        if (release) {
          await begin();
          return;
        }
        setMode("other-tab");
        void takeLock(name, waitLock.signal).then(async (free) => {
          if (!free) return;
          if (!alive) return free();
          release = free;
          await begin();
          optsRef.current.reload?.();
        });
      } catch {
        setMode("unavailable");
      } finally {
        done();
      }
    })();

    const online = () => {
      netRef.current?.wake();
      engine.kick(0);
    };
    const seen = () => {
      if (document.visibilityState === "visible") online();
    };
    window.addEventListener("online", online);
    document.addEventListener("visibilitychange", seen);
    return () => {
      alive = false;
      waitLock.abort();
      window.clearInterval(timer);
      window.clearTimeout(bumpTimer);
      window.removeEventListener("online", online);
      document.removeEventListener("visibilitychange", seen);
      netRef.current?.stop();
      engine.close();
      if (engineRef.current === engine) {
        engineRef.current = null;
        netRef.current = null;
      }
      release?.();
    };
  }, [base, vault, open, enrol]);

  const api = useMemo<Api>(() => {
    const running = () => (engineRef.current?.ready ? engineRef.current : null);
    return {
      patch: base.patch,
      del: base.del,
      async get<T>(path: string): Promise<T> {
        if (path !== "vault") return base.get<T>(path);
        await started.current;
        const engine = running();
        if (!engine) return base.get<T>(path);
        const raw = await engine.sync(async () => {
          const r = await base.get<ops.ServerVault>("vault");
          // The folders are known before the node's memories are compared with this device's.
          const seen = new Set<string>();
          for (const f of r.folders) {
            seen.add(f.id);
            try {
              folders.current.set(f.id, await openFolder(vault.key, f));
            } catch {
              // A folder this key does not open is left out, as everywhere.
            }
          }
          for (const id of [...folders.current.keys()]) if (!seen.has(id)) folders.current.delete(id);
          return r;
        });
        void engine.foldersChanged();
        // Versions the vault's other devices kept at the node.
        void base
          .get<{ kept: Omit<KeptVersion, "onNode">[] }>("direct/kept")
          .then((k) => engine.takeKept(k.kept))
          .catch(() => undefined);
        return raw as T;
      },
      async put<T>(path: string, body?: unknown): Promise<T> {
        const engine = running();
        const list = path === "memories" ? (body as { memories?: StoredChange[] } | undefined)?.memories : undefined;
        if (!engine || !list || list.length > TAKE_AT_ONCE || !engine.canTake(list)) return base.put<T>(path, body);
        await engine.save(list);
        return { saved: list.length } as T;
      },
      async post<T>(path: string, body?: unknown): Promise<T> {
        const engine = running();
        const ids = path === "memories/delete" ? (body as { ids?: string[] } | undefined)?.ids : undefined;
        if (!engine || !ids || ids.length > TAKE_AT_ONCE) return base.post<T>(path, body);
        const done = new Set(await engine.remove(ids));
        // What this device never held, it cannot delete on its own: the node is asked.
        const rest = ids.filter((id) => !done.has(id));
        const more = rest.length ? (await base.post<{ deleted: number }>(path, { ids: rest })).deleted : 0;
        return { deleted: done.size + more } as T;
      },
    };
  }, [base, vault]);

  const lay = useCallback(
    async (d: ops.VaultData): Promise<ops.VaultData> => {
      for (const f of d.folders) folders.current.set(f.id, f);
      const engine = engineRef.current;
      if (!engine?.ready) return d;
      const put: Memory[] = [];
      const removed: string[] = [];
      for (const op of engine.overlay()) {
        const m = op.stored ? await open(op.stored) : null;
        if (m) put.push(m);
        else if (!op.stored) removed.push(op.memory);
      }
      void engine.foldersChanged();
      engine.kick();
      return put.length || removed.length ? { ...d, memories: mergeMemories(d.memories, put, removed) } : d;
    },
    [open],
  );

  const actions = useMemo(
    () => ({
      async setOn(on: boolean) {
        const e = engineRef.current;
        const n = netRef.current;
        if (!e || !n) return;
        setError(null);
        setFlag(on ? "on" : "off");
        if (on) {
          n.removed = false;
          enrolTried.current = 0;
          await enrol(e);
          if (flag() === "on") {
            n.start();
            n.wake();
          }
        } else {
          n.stop();
          e.disconnect();
        }
        tickRef.current();
      },
      async removeDevice(id: string) {
        const e = engineRef.current;
        if (!e) return;
        const r = await base.del<{ devices: NodeDevice[] }>(`direct/devices/${id}`);
        if (id === e.me) {
          setFlag("off");
          netRef.current?.stop();
          await e.forgetIdentity();
        }
        const open = e.devices().filter((d) => d.state !== "away" && d.id !== id);
        await e.takeRoster(r.devices, open.map((d) => d.id));
        tickRef.current();
      },
      showCode: () => need(netRef.current).showCode(),
      takeAnswer: async (text: string) => {
        const id = await need(netRef.current).takeAnswer(text);
        return engineRef.current?.devices().find((d) => d.id === id)?.name ?? "The other device";
      },
      answerCode: (text: string) => need(netRef.current).answerCode(text),
      cancelCode: () => netRef.current?.cancelCode(),
      discardWaiting: async (memory: string) => engineRef.current?.discardWaiting(memory),
      discardKept: async (vh: string) => engineRef.current?.discardKept(vh),
      openKept: (k: KeptVersion) => open({ id: k.memoryId, folderId: k.folderId, head: k.head, body: k.body }),
      async useKept(k: KeptVersion) {
        const folder = folders.current.get(k.folderId);
        const m = await open({ id: k.memoryId, folderId: k.folderId, head: k.head, body: k.body });
        if (!folder || !m) throw new Error("This version cannot be opened any more. Its folder is gone, or the folder's key changed since.");
        const next = { ...m, editedAt: new Date().toISOString() };
        await api.put("memories", { memories: [await ops.storedForSave(folder, next, optsRef.current.graceDays)] });
        optsRef.current.update((d) => ({ ...d, memories: mergeMemories(d.memories, [next], []) }));
        await engineRef.current?.discardKept(k.vh);
      },
      lay,
    }),
    [api, base, enrol, lay, open],
  );

  const direct = useMemo<Direct>(() => ({ ...view, status: mode !== "ready" ? mode : view.status, error, ...actions }), [view, mode, error, actions]);
  return { api, direct };
}

function need(net: DirectNet | null): DirectNet {
  if (!net || !rtcAvailable()) throw new Error("This browser cannot open a direct connection.");
  return net;
}
