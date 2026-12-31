// Live memory's open connections. A connection is the answer to one GET that
// does not end: server-sent events, which pass through any proxy that passes
// HTTP. Every 20 seconds a line goes out on each, so a connection that died is
// noticed at both ends, and after ten minutes the node ends it and the client
// opens the next one, before a host that limits long requests cuts it.
//
// Nothing is decided here and nothing is only here: what each subscriber has,
// and which wakes wait, is in the database (live.ts). The connections of one
// process are kept on globalThis, because the server's timer and its routes
// are built as separate bundles, each with a copy of this module.

import { LIVE } from "@sigil/core";
import type { Db } from "./db";
import { assertLive, drainLive, liveBusy, nextEvents, nextRipe, openSub, readyApps, readyWake, ripen, tidyLive } from "./live";
import { HttpError, type AppAuth } from "./store";

type Row = Record<string, unknown>;

/** Connections one app may hold at once. */
export const STREAMS_PER_APP = 8;
/** Connections this node holds at once. Past it an app is asked to come back a little later. */
const nodeLimit = () => Math.max(1, Number(process.env.SIGIL_LIVE_STREAMS) || 2000);
/** Messages waiting for a slow reader before the node stops adding more. The events themselves wait in the database. */
const WAITING_MESSAGES = 4;
/** Heartbeats a reader may miss before its connection is closed. */
const STALLED = 3;

interface Stream {
  auth: AppAuth;
  name: string;
  cursor: number;
  owed: string | null;
  notice: string | null;
  openedAt: number;
  stalled: number;
  out: ReadableStreamDefaultController<Uint8Array>;
}

interface Hub {
  streams: Map<string, Set<Stream>>;
  count: number;
  db: Db;
  scheduled: boolean;
  wakeUp: ReturnType<typeof setTimeout> | null;
  beat: ReturnType<typeof setInterval> | null;
}

interface Hubs {
  files: Map<string, Hub>;
  memory: WeakMap<object, Hub>;
}

const KEY = Symbol.for("sigil.live.hubs");
const text = new TextEncoder();
const message = (event: string, data: unknown) => text.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
const BEAT = text.encode(": still here\n\n");

function hubs(): Hubs {
  const g = globalThis as unknown as Record<symbol, Hubs | undefined>;
  return (g[KEY] ??= { files: new Map(), memory: new WeakMap() });
}

const paths = new WeakMap<object, string>();

function hubOf(db: Db): Hub {
  let file = paths.get(db);
  if (file === undefined) {
    file = String((db.prepare("PRAGMA database_list").all() as Row[]).find((r) => r.name === "main")?.file ?? "");
    paths.set(db, file);
  }
  const all = hubs();
  let hub = file ? all.files.get(file) : all.memory.get(db);
  if (!hub) {
    hub = { streams: new Map(), count: 0, db, scheduled: false, wakeUp: null, beat: null };
    if (file) all.files.set(file, hub);
    else all.memory.set(db, hub);
  }
  hub.db = db;
  return hub;
}

function drop(hub: Hub, s: Stream): void {
  const set = hub.streams.get(s.auth.appId);
  if (!set?.delete(s)) return;
  hub.count--;
  if (!set.size) hub.streams.delete(s.auth.appId);
  if (!hub.count && hub.beat) {
    clearInterval(hub.beat);
    hub.beat = null;
  }
}

function end(hub: Hub, s: Stream, reason: string): void {
  drop(hub, s);
  try {
    s.out.enqueue(message("bye", { reason }));
    s.out.close();
  } catch {
    /* the other end is gone already */
  }
}

/** Why an app may have no connection now, or null. */
function closedFor(db: Db, appId: string): string | null {
  const app = db.prepare("SELECT revoked_at, paused_at FROM apps WHERE id = ?").get(appId) as Row | undefined;
  return !app || app.revoked_at ? "app_revoked" : app.paused_at ? "app_paused" : null;
}

/** Sends a connection what waits for it, as long as its reader keeps up. Nothing leaves once the app is revoked or paused. */
function feed(hub: Hub, s: Stream): void {
  try {
    const closed = closedFor(hub.db, s.auth.appId);
    if (closed) return end(hub, s, closed);
    while ((s.out.desiredSize ?? 0) > 0) {
      const n = nextEvents(hub.db, s.auth, s.name, s.cursor);
      if (n.owed && n.owed.key !== s.owed) s.out.enqueue(message("resync", n.owed.resync));
      s.owed = n.owed?.key ?? null;
      if (n.cursor === s.cursor) break;
      s.cursor = n.cursor;
      if (n.events.length) {
        const parts = n.events.map((e) => `event: change\nid: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`);
        s.out.enqueue(text.encode(parts.join("")));
      }
    }
    const wake = readyWake(hub.db, s.auth.appId);
    if (wake && wake !== s.notice) s.out.enqueue(message("wake", { id: wake }));
    s.notice = wake;
  } catch (err) {
    // Taken out of live memory while it was open, or something this connection cannot go on from.
    end(hub, s, err instanceof HttpError ? (err.code ?? "network") : "network");
  }
}

/** Hands out what happened since the last time, and sets the clock for the next wake that comes due. */
export function pumpLive(db: Db, at = Date.now()): void {
  const hub = hubOf(db);
  drainLive(db, at);
  ripen(db, at);
  const signals = (db.prepare("SELECT app_id FROM live_signal").all() as Row[]).map((r) => String(r.app_id));
  if (signals.length) db.prepare("DELETE FROM live_signal").run();
  for (const id of signals) for (const s of [...(hub.streams.get(id) ?? [])]) feed(hub, s);
  if (hub.wakeUp) clearTimeout(hub.wakeUp);
  hub.wakeUp = null;
  const next = nextRipe(db, at);
  if (next === null) return;
  hub.wakeUp = setTimeout(() => safely(hub), Math.min(Math.max(next - Date.now(), 5), 3_600_000));
  hub.wakeUp.unref?.();
}

function safely(hub: Hub): void {
  try {
    pumpLive(hub.db);
  } catch (err) {
    // Everything is still in the database; the next request or heartbeat tries again.
    if ((hub.db as { isOpen?: boolean }).isOpen !== false) console.error("[sigil] live memory: handing out changes failed", err);
  }
}

/** Runs after every request and every timer that may have written something. Two lookups when nothing did. */
export function nudgeLive(db: Db): void {
  const hub = hubOf(db);
  if (hub.scheduled || !liveBusy(db)) return;
  hub.scheduled = true;
  // After the answer to the write itself has left.
  setImmediate(() => {
    hub.scheduled = false;
    safely(hub);
  });
}

function heartbeat(hub: Hub): void {
  safely(hub);
  const now = Date.now();
  const waiting = new Set(readyApps(hub.db));
  for (const [appId, set] of [...hub.streams]) {
    for (const s of [...set]) {
      if (now - s.openedAt > LIVE.streamMinutes * 60_000) {
        end(hub, s, "reconnect");
        continue;
      }
      if ((s.out.desiredSize ?? 0) <= 0) {
        if (++s.stalled >= STALLED) end(hub, s, "reconnect");
        continue;
      }
      s.stalled = 0;
      try {
        s.out.enqueue(BEAT);
      } catch {
        drop(hub, s);
        continue;
      }
      // A wake nobody took is offered again.
      if (waiting.has(appId)) {
        s.notice = null;
        feed(hub, s);
      }
    }
  }
}

/** How many connections an app holds on this node. */
export function connectionsOf(db: Db, appId: string): number {
  return hubOf(db).streams.get(appId)?.size ?? 0;
}

/** Opens a connection for one subscriber of an app and goes on from the last event it acknowledged. */
export function openLive(db: Db, auth: AppAuth, name: string): Response {
  const hub = hubOf(db);
  assertLive(db, auth);
  const mine = hub.streams.get(auth.appId);
  if (mine && mine.size >= STREAMS_PER_APP) {
    // One of the same name is most likely the one that was cut and is not noticed yet.
    const same = [...mine].find((s) => s.name === name);
    if (!same) throw new HttpError(429, `An app may hold ${STREAMS_PER_APP} live connections at once.`, "live_many");
    end(hub, same, "reconnect");
  }
  if (hub.count >= nodeLimit()) throw new HttpError(503, "This node holds as many live connections as it can. Try again in a little while.", "live_full");
  const { cursor, changes } = openSub(db, auth, name);
  let stream: Stream;
  const body = new ReadableStream<Uint8Array>(
    {
      start(out) {
        stream = { auth, name, cursor, owed: null, notice: null, openedAt: Date.now(), stalled: 0, out };
        const set = hub.streams.get(auth.appId) ?? new Set();
        set.add(stream);
        hub.streams.set(auth.appId, set);
        hub.count++;
        if (!hub.beat) {
          hub.beat = setInterval(() => heartbeat(hub), LIVE.heartbeatSeconds * 1000);
          hub.beat.unref?.();
        }
        out.enqueue(message("hello", { appId: auth.appId, changes, heartbeat: LIVE.heartbeatSeconds }));
        feed(hub, stream);
      },
      pull() {
        if (hub.streams.get(auth.appId)?.has(stream)) feed(hub, stream);
      },
      cancel() {
        drop(hub, stream);
      },
    },
    new CountQueuingStrategy({ highWaterMark: WAITING_MESSAGES }),
  );
  return new Response(body, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      // no-transform: a proxy or the server's own compression would hold lines back to pack them.
      "cache-control": "no-store, no-transform",
      "x-accel-buffering": "no",
      // Closed with the stream: a connection kept for reuse would hold up a stop of the node for seconds.
      connection: "close",
    },
  });
}

/** Ends every connection of this process, so a stop does not wait for them. The clients come back to the next one. */
export function closeLive(): void {
  for (const hub of hubs().files.values()) for (const set of [...hub.streams.values()]) for (const s of [...set]) end(hub, s, "reconnect");
}

/** At start and with every round of the server's timer: what waited through a restart goes on, old rows go out. */
export function liveTick(db: Db): void {
  tidyLive(db);
  safely(hubOf(db));
}
