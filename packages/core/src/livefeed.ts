// The listening side of live memory: one open connection to the node, held by
// the connector or an app with the SDK. It opens again by itself when it is
// cut, goes on from the last event the app finished with, and leaves out what
// it has handled already.
//
// The connection is an ordinary request whose answer does not end (server-sent
// events, read with fetch, because the app key travels in a header). An event
// is acknowledged only after its handler has returned, so an app that stops in
// the middle gets it again: at least once, never silently not at all.

import { cleanWakeScope, isLiveId, LIVE, LIVE_KINDS, openWakeText, WAKE_KINDS, type LiveEvent, type LiveKind, type WakeChange, type WakeKind } from "./live";

/** Parses server-sent events from text that arrives in any pieces. */
export class SseParser {
  private rest = "";

  /** The whole messages in what has arrived so far. A message larger than the limit ends the connection. */
  push(chunk: string): { event: string; data: string }[] {
    this.rest += chunk;
    const out: { event: string; data: string }[] = [];
    for (;;) {
      const end = /\r?\n\r?\n/.exec(this.rest);
      if (!end) break;
      const block = this.rest.slice(0, end.index);
      this.rest = this.rest.slice(end.index + end[0].length);
      let event = "message";
      const data: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      if (data.length) out.push({ event, data: data.join("\n") });
    }
    if (this.rest.length > 256 * 1024) throw new Error("The node sent something this client does not know.");
    return out;
  }
}

/** The app fell further behind than the node keeps, or was paused: some events are gone. List what you need again, then go on. */
export interface LiveResync {
  /** The last number this subscriber had, and the last one that was not kept. Equal when only wakes were let go. */
  after: number;
  upTo: number;
  /** Wakes that waited too long and were let go. */
  wakes: number;
}

export interface WakeNotice {
  id: string;
}

export type LiveState =
  | { state: "connecting" | "open" }
  /** Cut off, trying again after this many milliseconds. code: "network", or the node's reason, such as "app_paused" or "live_off". */
  | { state: "waiting"; code: string; retryMs: number }
  /** Over for good: the key was revoked, or close() was called. */
  | { state: "closed"; code: string };

export interface LiveFeedTransport {
  open(path: string, signal: AbortSignal): Promise<Response>;
  /** listed: the subscriber was told it missed something, and has dealt with that. */
  ack(name: string, seq: number, listed: boolean): Promise<void>;
}

export interface LiveFeedOptions {
  /** The name this subscriber keeps its place under. Two places that must each see every event use two names. */
  name?: string;
  onEvent?(e: LiveEvent): void | Promise<void>;
  onResync?(r: LiveResync): void | Promise<void>;
  onWake?(w: WakeNotice): void;
  onState?(s: LiveState): void;
  onError?(err: Error): void;
  /** For tests. */
  random?: () => number;
  minRetryMs?: number;
}

/** Reasons that do not go away by trying again. */
const FINAL = new Set(["app_revoked", "moved", "invalid"]);
/** Reasons only the owner can change: asked again once a minute. */
const OWNERS = new Set(["app_paused", "live_off", "live_many"]);

function readEvent(v: Partial<LiveEvent>): LiveEvent | null {
  if (!Number.isSafeInteger(v.seq) || !isLiveId(v.id) || !isLiveId(v.memoryId) || !LIVE_KINDS.includes(v.kind as LiveKind)) return null;
  if (v.folderId != null && !isLiveId(v.folderId)) return null;
  return {
    id: String(v.id),
    seq: Number(v.seq),
    kind: v.kind as LiveKind,
    place: v.place === "space" || v.place === "org" ? v.place : "vault",
    orgId: v.orgId != null && isLiveId(v.orgId) ? String(v.orgId) : null,
    folderId: v.folderId == null ? null : String(v.folderId),
    memoryId: String(v.memoryId),
    version: time(v.version),
    at: time(v.at) ?? "",
  };
}

export class LiveFeed {
  private readonly name: string;
  private stopped = false;
  private abort: AbortController | null = null;
  private wake: (() => void) | null = null;
  private done = 0;
  private acked = 0;
  private listed = false;
  private running: Promise<void> | null = null;

  constructor(
    private readonly transport: LiveFeedTransport,
    private readonly opts: LiveFeedOptions,
  ) {
    this.name = opts.name ?? "main";
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(this.name)) throw new Error("A subscriber's name is up to 40 letters, digits, - or _.");
  }

  start(): this {
    this.running ??= this.run();
    return this;
  }

  /** Stops listening. An event being handled is finished and acknowledged first. */
  async close(): Promise<void> {
    this.stopped = true;
    this.abort?.abort();
    this.wake?.();
    await this.running;
  }

  private say(s: LiveState): void {
    this.opts.onState?.(s);
  }

  private async run(): Promise<void> {
    let failures = 0;
    let code = "closed";
    while (!this.stopped) {
      this.say({ state: "connecting" });
      const r = await this.once(() => (failures = 0));
      if (this.stopped) break;
      if (FINAL.has(r)) {
        code = r;
        break;
      }
      // Ended by the node on purpose, and well: open again at once, not all at the same moment.
      const first = this.opts.minRetryMs ?? 1000;
      let wait = r === "reconnect" ? first * 0.5 : OWNERS.has(r) ? 60_000 : Math.min(first * 2 ** failures++, 60_000);
      wait = Math.round(wait * (0.5 + (this.opts.random ?? Math.random)()));
      this.say({ state: "waiting", code: r, retryMs: wait });
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, wait);
        this.wake = () => (clearTimeout(t), resolve());
        if (this.stopped) this.wake();
      });
      this.wake = null;
    }
    this.say({ state: "closed", code });
  }

  /** One connection, until it ends. Says why it ended. */
  private async once(opened: () => void): Promise<string> {
    const abort = (this.abort = new AbortController());
    let alive = Date.now();
    const quiet = LIVE.heartbeatSeconds * 3000;
    const watch = setInterval(() => {
      if (Date.now() - alive > quiet) abort.abort();
    }, 5000);
    (watch as { unref?: () => void }).unref?.();
    try {
      const res = await this.transport.open(`live?sub=${encodeURIComponent(this.name)}`, abort.signal);
      if (!res.ok || !res.body) {
        const body = (await res.json().catch(() => ({}))) as { code?: unknown };
        return typeof body.code === "string" && /^[a-z_]{1,40}$/.test(body.code) ? body.code : `status_${res.status}`;
      }
      const reader = res.body.getReader();
      // Not every fetch ends the body with its signal.
      abort.signal.addEventListener("abort", () => void reader.cancel().catch(() => undefined), { once: true });
      if (abort.signal.aborted) return "network";
      const text = new TextDecoder();
      const parser = new SseParser();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return "network";
        alive = Date.now();
        for (const m of parser.push(text.decode(value, { stream: true }))) {
          const data = JSON.parse(m.data) as Record<string, unknown>;
          if (m.event === "hello") {
            opened();
            this.say({ state: "open" });
          } else if (m.event === "bye") {
            void reader.cancel().catch(() => undefined);
            const why = String(data.reason ?? "network");
            return /^[a-z_]{1,40}$/.test(why) ? why : "network";
          } else if (m.event === "wake") {
            if (isLiveId(data.id)) this.opts.onWake?.({ id: String(data.id) });
          } else if (m.event === "change" || m.event === "resync") {
            // Handlers may take long; what the node sends meanwhile waits, and the watch does not count that time.
            clearInterval(watch);
            const again = await this.handle(m.event, data);
            alive = Date.now();
            if (!again) {
              abort.abort();
              return "handler";
            }
            if (this.stopped) return "closed";
          }
        }
        await this.ack();
      }
    } catch (err) {
      if (!this.stopped && !abort.signal.aborted) this.opts.onError?.(err as Error);
      return "network";
    } finally {
      clearInterval(watch);
      await this.ack().catch(() => undefined);
    }
  }

  /** Hands one event over. False when the handler failed: the connection is dropped and the event comes again. */
  private async handle(kind: string, data: Record<string, unknown>): Promise<boolean> {
    try {
      if (kind === "resync") {
        const r = { after: Number(data.after) || 0, upTo: Number(data.upTo) || 0, wakes: Number(data.wakes) || 0 };
        await this.opts.onResync?.(r);
        this.done = Math.max(this.done, r.upTo);
        this.listed = true;
        return true;
      }
      const e = readEvent(data as Partial<LiveEvent>);
      if (!e) return true;
      if (e.seq > this.done) await this.opts.onEvent?.(e);
      this.done = Math.max(this.done, e.seq);
      return true;
    } catch (err) {
      this.opts.onError?.(err as Error);
      return false;
    }
  }

  private async ack(): Promise<void> {
    if (this.done <= this.acked && !this.listed) return;
    const [seq, listed] = [this.done, this.listed];
    this.listed = false;
    try {
      await this.transport.ack(this.name, seq, listed);
    } catch (err) {
      this.listed ||= listed;
      throw err;
    }
    this.acked = seq;
  }
}

/** A wake as the node hands it to the agent, before the rule's text is opened. */
export interface WireWake {
  id: string;
  ruleId: string;
  scope: unknown;
  sealed: string;
  chain: string;
  depth: number;
  changes: WakeChange[];
  more: boolean;
  until: string;
  /** What of the rule's list the agent may write now, by its own rights. */
  writes: string[];
}

/** A wake, opened where the agent runs. */
export interface Wake {
  id: string;
  ruleId: string;
  /** The rule's name and what the owner asked for, in the owner's words. */
  name: string;
  instruction: string;
  /** What led to it, oldest first. Ids only: read them through the ordinary calls. */
  changes: WakeChange[];
  /** True when more changed than is listed. */
  more: boolean;
  /** Folders and spaces the agent may write while this wake is running. */
  write: string[];
  chain: string;
  /** Its place in the chain: 1 for a wake caused by a person. */
  depth: number;
  /** When the node takes the wake back if it has heard nothing. */
  until: string;
}

/** Opens a wake with the agent's own secret. Fails when the rule is not one its owner wrote for this agent, or was changed on the way. */
export async function openWake(secret: Uint8Array, w: WireWake): Promise<Wake> {
  const scope = cleanWakeScope(w.scope);
  const text = await openWakeText(secret, w.ruleId, scope, w.sealed);
  // The rest comes from the node in the clear, and is used as ids and nothing else.
  const id = (v: unknown) => (v != null && isLiveId(v) ? String(v) : null);
  const changes: WakeChange[] = [];
  for (const c of w.changes) {
    const memoryId = id(c.memoryId);
    if (!memoryId || !WAKE_KINDS.includes(c.kind as WakeKind)) continue;
    changes.push({ kind: c.kind, place: c.place === "space" || c.place === "org" ? c.place : "vault", orgId: id(c.orgId), folderId: id(c.folderId), memoryId, version: time(c.version), at: time(c.at) ?? "" });
  }
  return { id: w.id, ruleId: w.ruleId, ...text, changes, more: w.more === true, write: w.writes.filter((x) => scope.write.includes(x)), chain: id(w.chain) ?? "", depth: Number(w.depth) || 1, until: time(w.until) ?? "" };
}

const time = (v: unknown) => (typeof v === "string" && /^[0-9TZ:.+-]{10,40}$/.test(v) ? v : null);

/** How a run ended. released: it was not done, and may be given out again. */
export type WakeResult = "done" | "failed" | "released";

/** What a runner needs from the client of an agent. VaultClient has it. */
export interface WakeCalls {
  takeWake(id: string, seconds: number): Promise<Wake>;
  endWake(id: string, result: WakeResult): Promise<void>;
}

/**
 * Takes the wakes the node offers, one at a time, and reports how each ended.
 * A handler that throws counts as failed. The node offers the next one when
 * this one has ended, and offers a wake again that nobody took.
 */
export class WakeRunner {
  private current: Promise<void> | null = null;
  /** Offered while another was running: the node may say so a moment before that one's end has come back. */
  private next: string | null = null;
  private stopped = false;
  private stop = new AbortController();

  constructor(
    private readonly calls: WakeCalls,
    private readonly handler: (wake: Wake, signal: AbortSignal) => Promise<WakeResult | void>,
    private readonly opts: { seconds: number; onError?(err: Error): void },
  ) {}

  offer(id: string): void {
    if (this.stopped) return;
    if (this.current) {
      this.next = id;
      return;
    }
    this.stop = new AbortController();
    this.current = this.run(id)
      .catch((err) => this.opts.onError?.(err as Error))
      .finally(() => {
        this.current = null;
        const next = this.next;
        this.next = null;
        if (next && next !== id) this.offer(next);
      });
  }

  private async run(id: string): Promise<void> {
    let wake: Wake;
    try {
      wake = await this.calls.takeWake(id, this.opts.seconds);
    } catch (err) {
      // Another process of this agent has it, or it is over. The node says when there is one again.
      if (["wake_gone", "wake_busy"].includes(String((err as { code?: unknown }).code))) return;
      throw err;
    }
    let result: WakeResult = "done";
    try {
      result = (await this.handler(wake, this.stop.signal)) ?? "done";
    } catch (err) {
      this.opts.onError?.(err as Error);
      result = "failed";
    }
    await this.calls.endWake(id, result);
  }

  /** Tells the running handler to stop, and waits for it. The next wake is taken as before. */
  async interrupt(): Promise<void> {
    this.stop.abort();
    await this.current;
  }

  /** Takes no more, and stops the running handler. */
  async close(): Promise<void> {
    this.stopped = true;
    await this.interrupt();
  }
}
