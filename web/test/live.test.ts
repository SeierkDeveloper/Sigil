// Live memory through the real router: what an app is told and what it is not,
// where it goes on after it was away, the owner's rules, chains and their
// stops, the daily ceiling, a restart, and the ways someone could misuse it.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LIVE, MAX_CHAIN_DEPTH, parseLiveStep, SseParser, type AgentRules, type LiveEvent, type OpenFolder, type WakeScope, type WireWake } from "@sigil/core";
import { count, dumpDb, harness, ORIGIN, readerFor, signedUp, type Harness } from "./helpers";
import * as ops from "../src/vault/ops";
import * as agentOps from "../src/vault/agentOps";
import * as live from "../src/vault/liveOps";
import * as orgOps from "../src/vault/orgOps";
import { AgentMemory } from "../../connector/src/agent";
import { closeLive, connectionsOf, pumpLive } from "../src/server/livehub";
import { nextRipe, tidyLive } from "../src/server/live";
import { openDb } from "../src/server/db";
import { sealPending } from "../src/server/seal";
import { handleApi } from "../src/server/api";

const CANARY = "CANARY-live-plaintext-7b";
const ALL: AgentRules = { remember: true, recall: true, forget: true, handoff: true };
type Owner = Awaited<ReturnType<typeof signedUp>>;

let h: Harness;
const files: string[] = [];
beforeEach(() => {
  h = harness();
});
afterEach(() => {
  vi.useRealTimers();
  for (const f of files.splice(0)) for (const end of ["", "-wal", "-shm"]) rmSync(f + end, { force: true });
});

const load = (o: Owner) => ops.loadVault(o.b.api, o.vault);
const view = async (o: Owner) => live.loadLive(o.b.api, o.vault, await load(o));

async function agent(o: Owner, name: string, read: OpenFolder[], write: OpenFolder[] = [], rules = ALL) {
  const made = await agentOps.createAgent(o.b.api, o.vault, { name, kind: "other", read, write, rules });
  const reader = readerFor(h, made.appKey);
  const memory = new AgentMemory(reader);
  memory.name = () => name;
  return { ...made, name, reader, memory };
}
type Agent = Awaited<ReturnType<typeof agent>>;

async function rule(o: Owner, a: { appId: string }, scope: Partial<WakeScope> & Pick<WakeScope, "source">, more: Partial<live.RuleDraft> = {}) {
  const app = (await load(o)).apps.find((x) => x.id === a.appId)!;
  return live.saveRule(o.b.api, o.vault, app, { appId: a.appId, name: "Rule", instruction: `Do the work. ${CANARY}`, scope: { kinds: ["created", "changed", "deleted"], write: [], ...scope } as WakeScope, quiet: 0, ...more });
}

/** Reads one open connection, message by message. */
function listen(res: Response) {
  const reader = res.body!.getReader();
  const parser = new SseParser();
  const text = new TextDecoder();
  const queue: { event: string; data: Record<string, unknown> }[] = [];
  const next = async (ms = 1000): Promise<{ event: string; data: Record<string, unknown> } | null> => {
    while (!queue.length) {
      const r = await Promise.race([reader.read(), new Promise<null>((ok) => setTimeout(() => ok(null), ms))]);
      if (!r || r.done) return null;
      for (const m of parser.push(text.decode(r.value))) queue.push({ event: m.event, data: JSON.parse(m.data) });
    }
    return queue.shift()!;
  };
  return { next, close: () => reader.cancel() };
}

async function open(a: { reader: ReturnType<typeof readerFor> }, sub = "main") {
  const { authToken } = await (await import("@sigil/core")).appKeys(a.reader.appSecret);
  const res = await handleApi(new Request(`${ORIGIN}/api/connector/v1/live?sub=${sub}`, { headers: { authorization: `Bearer ${authToken}` } }), ["connector", "v1", "live"], h.db);
  if (!res.ok) throw Object.assign(new Error("refused"), { status: res.status, code: ((await res.json()) as { code: string }).code });
  // Its connection ends with the stream, or a stop of the node would wait for it.
  expect(res.headers.get("connection")).toBe("close");
  const l = listen(res);
  expect((await l.next())?.event).toBe("hello");
  return l;
}
const event = (m: { event: string; data: unknown } | null) => (m?.event === "change" ? (m.data as LiveEvent) : null);
const ack = (a: { reader: ReturnType<typeof readerFor> }, seq: number, sub = "main", listed?: boolean) => a.reader.request<{ acked: number }>("POST", "live/ack", { sub, seq, ...(listed ? { listed } : {}) });
const steps = async (o: Owner) => (await ops.loadLog(o.b.api)).entries.map((e) => ({ app: e.appId, step: parseLiveStep(e.memoryId), count: e.count })).filter((e) => e.step).reverse();
/** Lets the node hand out what was just written, as it does right after its answer. */
const settled = () => new Promise((ok) => setImmediate(ok));
const refused = (p: Promise<unknown>) => p.then(() => "ok", (e: { status?: number; code?: string }) => `${e.status} ${e.code}`);
const ready = async (a: Agent) => (await a.reader.request<{ id: string | null }>("GET", "live/wake")).id;
const start = (a: Agent, id: string, seconds = 60) => a.reader.request<WireWake>("POST", `live/wakes/${id}/start`, { seconds });
const end = (a: Agent, id: string, result = "done") => a.reader.request("POST", `live/wakes/${id}/end`, { result });

async function desk() {
  const o = await signedUp(h);
  const notes = await ops.addFolder(o.b.api, o.vault, "Notes");
  const secret = await ops.addFolder(o.b.api, o.vault, "Private");
  const a = await agent(o, "Reader", [notes]);
  return { o, notes, secret, a };
}

describe("being told of changes", () => {
  it("needs the owner's yes, and carries ids and never a word", async () => {
    const { o, notes, a } = await desk();
    expect(await refused(open(a))).toBe("403 live_off");
    await live.setChanges(o.b.api, a.appId, true);
    const l = await open(a);
    const m = await ops.createMemory(o.b.api, notes, { title: `Trip ${CANARY}`, body: CANARY });
    const made = event(await l.next())!;
    expect(made).toMatchObject({ seq: 1, kind: "created", place: "vault", folderId: notes.id, memoryId: m.id, orgId: null });
    expect(Object.keys(made).sort()).toEqual(["at", "folderId", "id", "kind", "memoryId", "orgId", "place", "seq", "version"]);
    await ops.updateMemory(o.b.api, [notes], m, { title: "Trip", body: "Later." });
    const changed = event(await l.next())!;
    expect(changed).toMatchObject({ seq: 2, kind: "changed", memoryId: m.id });
    expect(changed.version! >= made.version!).toBe(true);
    await ops.deleteMemories(o.b.api, [m.id]);
    expect(event(await l.next())).toMatchObject({ seq: 3, kind: "deleted", version: null });
    expect(JSON.stringify([made, changed])).not.toContain("CANARY");
    // Each telling is a line of the read log, and the lines are sealed with the hour.
    expect((await steps(o)).filter((s) => s.step!.step === "told").map((s) => [s.app, s.count])).toEqual([[a.appId, 1], [a.appId, 1], [a.appId, 1]]);
    sealPending(h.db, Date.now() + 3_600_000);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM read_log WHERE memory_id LIKE 'live-told-%' AND sealed = 0")).toBe(0);
    await l.close();
    expect(connectionsOf(h.db, a.appId)).toBe(0);
  });

  it("says nothing of a folder the app may not read, not even by a gap in the numbers", async () => {
    const { o, notes, secret, a } = await desk();
    await live.setChanges(o.b.api, a.appId, true);
    const l = await open(a);
    await ops.createMemory(o.b.api, secret, { title: "Hidden", body: "x" });
    await ops.createMemory(o.b.api, notes, { title: "Seen", body: "x" });
    await ops.createMemory(o.b.api, secret, { title: "Hidden too", body: "x" });
    await ops.createMemory(o.b.api, notes, { title: "Seen too", body: "x" });
    const got = [event(await l.next())!, event(await l.next())!];
    expect(got.map((e) => [e.seq, e.folderId])).toEqual([[1, notes.id], [2, notes.id]]);
    expect(await l.next(80)).toBeNull();
    expect(JSON.stringify(h.db.prepare("SELECT * FROM live_events WHERE app_id = ?").all(a.appId))).not.toContain(secret.id);
  });

  it("does not repeat an agent's own writes to it, and tells the others", async () => {
    const { o, notes } = await desk();
    const [w, r] = [await agent(o, "Writer", [notes], [notes]), await agent(o, "Second", [notes])];
    for (const x of [w, r]) await live.setChanges(o.b.api, x.appId, true);
    const [lw, lr] = [await open(w), await open(r)];
    const saved = await w.memory.remember({ title: "From the writer", body: "x", folder: "Notes" });
    expect(event(await lr.next())).toMatchObject({ kind: "created", memoryId: saved.id });
    expect(await lw.next(80)).toBeNull();
  });

  it("leaves protected folders out, and agents that may not recall", async () => {
    const { o, notes, a } = await desk();
    const mute = await agent(o, "Mute", [notes], [notes], { ...ALL, recall: false });
    for (const x of [a, mute]) await live.setChanges(o.b.api, x.appId, true);
    const [l, lm] = [await open(a), await open(mute)];
    h.db.prepare("INSERT INTO protected_folders (user_id, folder_id, created_at) SELECT user_id, id, created_at FROM folders WHERE id = ?").run(notes.id);
    await ops.createMemory(o.b.api, notes, { title: "x", body: "x" });
    expect(await l.next(80)).toBeNull();
    expect(await lm.next(20)).toBeNull();
  });

  it("goes on where the app left off, twice over if it never said it had it", async () => {
    const { o, notes, a } = await desk();
    await live.setChanges(o.b.api, a.appId, true);
    let l = await open(a);
    const add = (t: string) => ops.createMemory(o.b.api, notes, { title: t, body: "x" });
    await add("1");
    const first = event(await l.next())!;
    await l.close();
    // Not acknowledged: the same event comes again, with the same id.
    await add("2");
    l = await open(a);
    expect(event(await l.next())).toEqual(first);
    expect(event(await l.next())).toMatchObject({ seq: 2 });
    expect((await ack(a, 1)).acked).toBe(1);
    await l.close();
    await add("3");
    l = await open(a);
    expect([event(await l.next())!.seq, event(await l.next())!.seq]).toEqual([2, 3]);
    // Twice, backwards, and a number that was never given out.
    expect((await ack(a, 3)).acked).toBe(3);
    expect((await ack(a, 3)).acked).toBe(3);
    expect((await ack(a, 1)).acked).toBe(3);
    expect((await ack(a, 999_999)).acked).toBe(3);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM live_events")).toBe(0);
    await l.close();
    await add("4");
    expect(event(await (await open(a)).next())).toMatchObject({ seq: 4 });
  });

  it("keeps a place for each of two subscribers at once", async () => {
    const { o, notes, a } = await desk();
    await live.setChanges(o.b.api, a.appId, true);
    const [one, two] = [await open(a, "one"), await open(a, "two")];
    expect(connectionsOf(h.db, a.appId)).toBe(2);
    await ops.createMemory(o.b.api, notes, { title: "x", body: "x" });
    expect([event(await one.next())!.seq, event(await two.next())!.seq]).toEqual([1, 1]);
    await ack(a, 1, "one");
    expect(count(h.db, "SELECT COUNT(*) AS n FROM live_events")).toBe(1);
    await two.close();
    expect(event(await (await open(a, "two")).next())).toMatchObject({ seq: 1 });
    await ack(a, 1, "two");
    expect(count(h.db, "SELECT COUNT(*) AS n FROM live_events")).toBe(0);
    // The log says once that it was told, however many connections it has.
    expect((await steps(o)).filter((s) => s.step!.step === "told")).toHaveLength(2);
  });

  it("says resync when it fell behind what is kept, and until the app has listed again", async () => {
    const { o, notes, a } = await desk();
    await live.setChanges(o.b.api, a.appId, true);
    await (await open(a)).close();
    const ins = h.db.prepare("INSERT INTO live_raw (place, owner, folder_id, ref, kind, version, at) VALUES ('vault', ?, ?, ?, 'created', NULL, ?)");
    const user = String((h.db.prepare("SELECT user_id FROM apps WHERE id = ?").get(a.appId) as { user_id: string }).user_id);
    h.db.exec("BEGIN");
    for (let i = 0; i < LIVE.keepEvents + 7; i++) ins.run(user, notes.id, `memory-${i}`, new Date().toISOString());
    h.db.exec("COMMIT");
    pumpLive(h.db);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM live_events")).toBe(LIVE.keepEvents);
    let l = await open(a);
    expect(await l.next()).toEqual({ event: "resync", data: { after: 0, upTo: 7, wakes: 0 } });
    expect(event(await l.next())).toMatchObject({ seq: 8, memoryId: "memory-7" });
    await l.close();
    // It never said it listed: it is told again.
    l = await open(a);
    expect((await l.next())?.event).toBe("resync");
    await l.close();
    await ack(a, 7, "main", true);
    l = await open(a);
    expect(event(await l.next())).toMatchObject({ seq: 8 });
    await l.close();
    // The other bound is time.
    tidyLive(h.db, Date.now() + (LIVE.keepDays + 1) * 86_400_000);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM live_events")).toBe(0);
    expect(await (await open(a)).next()).toMatchObject({ event: "resync", data: { after: 7, upTo: LIVE.keepEvents + 7 } });
  });

  it("closes the connection and the queue the moment the agent is revoked", async () => {
    const { o, notes, a } = await desk();
    await live.setChanges(o.b.api, a.appId, true);
    await rule(o, a, { source: { kind: "folder", id: notes.id } }, { quiet: 600 });
    const l = await open(a);
    await ops.createMemory(o.b.api, notes, { title: "x", body: "x" });
    expect(event(await l.next())).not.toBeNull();
    await o.b.api.post(`apps/${a.appId}/revoke`, {});
    expect(await l.next()).toEqual({ event: "bye", data: { reason: "app_revoked" } });
    expect(await l.next(50)).toBeNull();
    for (const t of ["live_events", "live_subs", "live_apps", "live_rules"]) expect(count(h.db, `SELECT COUNT(*) AS n FROM ${t}`)).toBe(0);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM live_wakes WHERE state = 'gathering'")).toBe(0);
    expect(await refused(open(a))).toBe("401 app_revoked");
    await ops.createMemory(o.b.api, notes, { title: "y", body: "y" });
    expect(count(h.db, "SELECT COUNT(*) AS n FROM live_raw")).toBe(0);
  });

  it("closes it when the agent is paused, opens nothing meanwhile, and says resync after", async () => {
    const { o, notes, a } = await desk();
    await live.setChanges(o.b.api, a.appId, true);
    await rule(o, a, { source: { kind: "folder", id: notes.id } }, { quiet: 600 });
    const l = await open(a);
    await ops.createMemory(o.b.api, notes, { title: "x", body: "x" });
    await l.next();
    await live.pauseApp(o.b.api, a.appId, true);
    expect(await l.next()).toEqual({ event: "bye", data: { reason: "app_paused" } });
    expect(await refused(a.memory.recall("x"))).toBe("403 app_paused");
    expect(await refused(a.memory.remember({ title: "x", body: "x" }))).toBe("403 app_paused");
    expect(count(h.db, "SELECT COUNT(*) AS n FROM live_events")).toBe(0);
    await ops.createMemory(o.b.api, notes, { title: "While away", body: "x" });
    await live.pauseApp(o.b.api, a.appId, false);
    const again = await open(a);
    expect(await again.next()).toMatchObject({ event: "resync", data: { upTo: 1 } });
    await ops.createMemory(o.b.api, notes, { title: "After", body: "x" });
    expect(event(await again.next())).toMatchObject({ seq: 2 });
    expect((await steps(o)).map((s) => s.step!.step).filter((s) => s !== "told")).toEqual(["dropped", "paused", "resumed"]);
  });

  it("lets go of what was taken away: a folder no longer granted is not told, even when the event waited", async () => {
    const { o, notes, a } = await desk();
    await live.setChanges(o.b.api, a.appId, true);
    await (await open(a)).close();
    await ops.createMemory(o.b.api, notes, { title: "x", body: "x" });
    pumpLive(h.db);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM live_events")).toBe(1);
    const data = await load(o);
    await agentOps.updateAgent(o.b.api, o.vault, data.apps.find((x) => x.id === a.appId)!, data.agents[0], [a.folder], new Set(), ALL);
    expect(await (await open(a)).next(80)).toBeNull();
  });

  it("holds eight connections for one app and refuses the ninth", async () => {
    const { o, a } = await desk();
    await live.setChanges(o.b.api, a.appId, true);
    for (let i = 0; i < 8; i++) await open(a, `s${i}`);
    expect(await refused(open(a, "s8"))).toBe("429 live_many");
    await open(a, "s3");
    expect(connectionsOf(h.db, a.appId)).toBe(8);
  });

  it("takes a new key for a folder as no change", async () => {
    const { o, notes, a } = await desk();
    const friend = await signedUp(h);
    await ops.createMemory(o.b.api, notes, { title: "x", body: "x" });
    await ops.shareFolder(o.b.api, o.vault, notes, ops.vaultCode(friend.data)!.code, "Friend", "Owner");
    await live.setChanges(o.b.api, a.appId, true);
    const l = await open(a);
    const data = await load(o);
    const before = h.db.prepare("SELECT head FROM memories WHERE folder_id = ?").get(notes.id) as { head: string };
    await ops.revokeShare(o.b.api, o.vault, data, data.folders.find((f) => f.id === notes.id)!, data.shares.outgoing[0].id);
    expect((h.db.prepare("SELECT head FROM memories WHERE folder_id = ?").get(notes.id) as { head: string }).head).not.toBe(before.head);
    expect(await l.next(80)).toBeNull();
  });

  it("does nothing at all in a vault that does not use it", async () => {
    const { o, notes } = await desk();
    await ops.createMemory(o.b.api, notes, { title: "x", body: "x" });
    expect(count(h.db, "SELECT COUNT(*) AS n FROM live_raw")).toBe(0);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM live_wakes")).toBe(0);
  });
});

describe("rules that wake an agent", () => {
  it("wakes the right agent with an instruction the node cannot read", async () => {
    const { o, notes, a } = await desk();
    const id = await rule(o, a, { source: { kind: "folder", id: notes.id }, kinds: ["created"] });
    const l = await open(a);
    const m = await ops.createMemory(o.b.api, notes, { title: "Trip", body: "x" });
    const offer = await l.next();
    expect(offer?.event).toBe("wake");
    const wake = await a.reader.takeWake(String(offer!.data.id), 60);
    expect(wake).toMatchObject({ ruleId: id, name: "Rule", instruction: `Do the work. ${CANARY}`, depth: 1, write: [], more: false, changes: [{ kind: "created", memoryId: m.id, folderId: notes.id }] });
    await a.reader.endWake(wake.id, "done");
    expect((await steps(o)).map((s) => s.step)).toEqual([{ step: "woke", depth: 1, ref: wake.id }, { step: "done", ref: wake.id }]);
    expect(dumpDb(h.db) + h.sent.join("\n")).not.toContain(CANARY);
    // No event of the feed: the owner gave the rule, not the feed.
    expect(count(h.db, "SELECT COUNT(*) AS n FROM live_events")).toBe(0);
    expect((await view(o)).rules).toMatchObject([{ id, name: "Rule", opened: true, today: 1 }]);
  });

  it("makes one wake of a burst of edits", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"], now: Date.now() });
    const { o, notes, a } = await desk();
    await rule(o, a, { source: { kind: "folder", id: notes.id } }, { quiet: 10 });
    const m = await ops.createMemory(o.b.api, notes, { title: "Draft", body: "0" });
    let cur = m;
    for (let i = 1; i <= 5; i++) {
      vi.setSystemTime(Date.now() + 4000);
      cur = await ops.updateMemory(o.b.api, [notes], cur, { title: "Draft", body: String(i) });
      expect(await ready(a)).toBeNull();
    }
    const other = await ops.createMemory(o.b.api, notes, { title: "Second", body: "x" });
    await settled();
    vi.setSystemTime(Date.now() + 9_000);
    expect(await ready(a)).toBeNull();
    vi.setSystemTime(Date.now() + 1_100);
    const id = await ready(a);
    const w = await start(a, id!);
    // Written and edited since: still one new memory.
    expect(w.changes.map((c) => [c.kind, c.memoryId])).toEqual([["created", m.id], ["created", other.id]]);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM live_wakes")).toBe(1);
  });

  it("wakes at the latest after ten minutes when the edits never pause", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"], now: Date.now() });
    const { o, notes, a } = await desk();
    await rule(o, a, { source: { kind: "folder", id: notes.id } }, { quiet: 60 });
    let m = await ops.createMemory(o.b.api, notes, { title: "Draft", body: "0" });
    let minutes = 0;
    while (!(await ready(a)) && minutes < 30) {
      vi.setSystemTime(Date.now() + 30_000);
      minutes += 0.5;
      m = await ops.updateMemory(o.b.api, [notes], m, { title: "Draft", body: String(minutes) });
    }
    expect(minutes).toBeLessThanOrEqual(10.5);
    expect(minutes).toBeGreaterThan(9);
  });

  it("holds back past the daily ceiling, loses nothing, and goes on the next day", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"], now: Date.parse("2030-05-01T10:00:00Z") });
    const { o, notes, a } = await desk();
    await rule(o, a, { source: { kind: "folder", id: notes.id } }, { daily: 2 });
    const run = async () => {
      await ops.createMemory(o.b.api, notes, { title: "x", body: "x" });
      const id = await ready(a);
      if (id) {
        await start(a, id);
        await end(a, id);
      }
      return id;
    };
    expect(await run()).not.toBeNull();
    expect(await run()).not.toBeNull();
    expect(await run()).toBeNull();
    expect(await run()).toBeNull();
    expect((await view(o)).wakes[0]).toMatchObject({ state: "held", changes: 2 });
    expect((await steps(o)).filter((s) => s.step!.step === "held")).toHaveLength(1);
    expect(nextRipe(h.db)).toBe(Date.parse("2030-05-02T00:00:00Z"));
    vi.setSystemTime(Date.parse("2030-05-02T00:00:01Z"));
    const id = await ready(a);
    expect((await start(a, id!)).changes).toHaveLength(2);
  });

  it("is the owner's to write: no app key makes, reads or changes a rule, and none goes past the agent's rights", async () => {
    const { o, notes, secret, a } = await desk();
    const id = await rule(o, a, { source: { kind: "folder", id: notes.id } });
    for (const [method, p] of [["GET", "live"], ["PUT", `live/rules/${id}`], ["DELETE", `live/rules/${id}`], ["PUT", `live/apps/${a.appId}`], ["POST", `apps/${a.appId}/pause`]] as const) {
      const { authToken } = await (await import("@sigil/core")).appKeys(a.reader.appSecret);
      expect((await h.raw(method, p, { body: method === "GET" || method === "DELETE" ? undefined : {}, headers: { authorization: `Bearer ${authToken}`, origin: ORIGIN } })).status).toBe(401);
    }
    expect(await refused(rule(o, a, { source: { kind: "folder", id: secret.id } }))).toBe("400 not_readable");
    expect(await refused(rule(o, a, { source: { kind: "folder", id: notes.id }, write: [notes.id] }))).toBe("400 too_wide");
    expect(await refused(rule(o, a, { source: { kind: "folder", id: notes.id }, write: [secret.id] }))).toBe("400 too_wide");
    expect(await refused(rule(o, a, { source: { kind: "agent", id: a.appId }, kinds: ["finished"] }))).toBe("400 invalid");
    // Another vault can neither see nor touch it.
    const other = await signedUp(h);
    expect(await refused(live.deleteRule(other.b.api, id))).toBe("404 error");
    expect((await live.loadLive(other.b.api, other.vault, other.data)).rules).toEqual([]);
    const theirs = await agent(other, "Theirs", []);
    expect(await refused(rule(other, theirs, { source: { kind: "folder", id: notes.id } }))).toBe("400 not_readable");
    expect(await refused(rule(other, theirs, { source: { kind: "folder", id: theirs.folder.id } }, { id }))).toBe("409 error");
  });

  it("does not open when the node changes what the rule covers or gives it to another agent", async () => {
    const { o, notes, a } = await desk();
    const b = await agent(o, "Other", [notes], [notes]);
    await rule(o, a, { source: { kind: "folder", id: notes.id } });
    await ops.createMemory(o.b.api, notes, { title: "x", body: "x" });
    const id = (await ready(a))!;
    h.db.prepare("UPDATE live_rules SET writes = ?").run(JSON.stringify([a.folder.id]));
    await expect(a.reader.takeWake(id, 60)).rejects.toMatchObject({ code: "bad_rule" });
    expect((await view(o)).rules[0]).toMatchObject({ opened: false, instruction: "" });
    expect((await view(o)).wakes[0]).toMatchObject({ state: "failed" });
    h.db.prepare("UPDATE live_rules SET writes = '[]', app_id = ?").run(b.appId);
    h.db.prepare("INSERT OR IGNORE INTO live_apps (app_id, user_id) SELECT id, user_id FROM apps WHERE id = ?").run(b.appId);
    await ops.createMemory(o.b.api, notes, { title: "y", body: "y" });
    await expect(b.reader.takeWake((await ready(b))!, 60)).rejects.toMatchObject({ code: "bad_rule" });
  });

  it("lets the agent write only where the rule says while it works, on every path it can write", async () => {
    const o = await signedUp(h);
    const [inbox, plan, other] = [await ops.addFolder(o.b.api, o.vault, "Inbox"), await ops.addFolder(o.b.api, o.vault, "Plan"), await ops.addFolder(o.b.api, o.vault, "Other")];
    const a = await agent(o, "Planner", [inbox], [plan, other]);
    const spaceId = await agentOps.createSpace(o.b.api, await load(o), "Team", "Owner");
    const s = (await load(o)).spaces.find((x) => x.id === spaceId)!;
    await agentOps.addAgentMember(o.b.api, o.vault, s, (await load(o)).apps.find((x) => x.id === a.appId)!, "write");
    const there = await a.memory.remember({ title: "Old", body: "x", folder: "Other" });
    await rule(o, a, { source: { kind: "folder", id: inbox.id }, write: [plan.id] });
    await ops.createMemory(o.b.api, inbox, { title: "x", body: "x" });
    const id = (await ready(a))!;
    expect((await start(a, id)).writes).toEqual([plan.id]);
    await a.memory.remember({ title: "In the plan", body: "x", folder: "Plan" });
    expect(await refused(a.memory.remember({ title: "x", body: "x", folder: "Other" }))).toBe("403 wake_scope");
    expect(await refused(a.memory.remember({ title: "x", body: "x" }))).toBe("403 wake_scope");
    expect(await refused(a.memory.remember({ title: "x", body: "x", folder: "Team" }))).toBe("403 wake_scope");
    expect(await refused(a.memory.forget([there.id]))).toBe("403 wake_scope");
    expect(await refused(a.memory.leaveHandoff({ text: "x" }))).toBe("403 wake_scope");
    expect(await refused(a.memory.leaveHandoff({ text: "x", space: "Team" }))).toBe("403 wake_scope");
    expect(count(h.db, "SELECT COUNT(*) AS n FROM memories WHERE id = ?", there.id)).toBe(1);
    // The rule never gives more than the agent has: its right to the folder was taken away meanwhile.
    const data = await load(o);
    await agentOps.updateAgent(o.b.api, o.vault, data.apps.find((x) => x.id === a.appId)!, data.agents[0], [a.folder, inbox, plan], new Set(), ALL);
    expect(await refused(a.memory.remember({ title: "x", body: "x", folder: "Plan" }))).toBe("403 read_only");
    await end(a, id);
    await a.memory.remember({ title: "Own folder again", body: "x" });
  });

  it("gives one wake at a time, takes it back when nobody reports, and lets go after three tries", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"], now: Date.now() });
    const { o, notes, a } = await desk();
    await rule(o, a, { source: { kind: "folder", id: notes.id } });
    const add = () => ops.createMemory(o.b.api, notes, { title: "x", body: "x" });
    await add();
    const first = (await ready(a))!;
    await start(a, first, 30);
    await add();
    expect(await ready(a)).toBeNull();
    expect(await refused(start(a, first))).toBe("409 wake_busy");
    vi.setSystemTime(Date.now() + 31_000);
    expect(await refused(end(a, first))).toBe("ok"); // late, but nobody else had taken it
    const second = (await ready(a))!;
    expect(second).not.toBe(first);
    for (let i = 0; i < LIVE.attempts; i++) {
      expect(await ready(a)).toBe(second);
      await start(a, second, 30);
      vi.setSystemTime(Date.now() + 31_000);
    }
    expect(await ready(a)).toBeNull();
    expect((await view(o)).wakes.find((w) => w.id === second)).toMatchObject({ state: "dropped", why: "tries" });
    // The agent hears that a wake was let go.
    expect(await (await open(a)).next()).toMatchObject({ event: "resync", data: { wakes: 1 } });
    expect(await refused(end(a, second))).toBe("409 wake_over");
    const b = await agent(o, "Stranger", [notes]);
    await rule(o, b, { source: { kind: "folder", id: notes.id } });
    expect(await refused(start(b, first))).toBe("404 wake_gone");
  });

  it("does not wake for something that is gone or closed to the agent by then", async () => {
    const { o, notes, a } = await desk();
    await rule(o, a, { source: { kind: "folder", id: notes.id }, kinds: ["created"] });
    const m = await ops.createMemory(o.b.api, notes, { title: "x", body: "x" });
    await ops.deleteMemories(o.b.api, [m.id]);
    expect(await refused(start(a, (await ready(a))!))).toBe("404 wake_gone");
    expect((await steps(o)).at(-1)!.step).toMatchObject({ step: "dropped", why: "nothing" });
  });

  it("goes on after the node was restarted", async () => {
    const file = path.join(tmpdir(), `sigil-live-${process.pid}-${Date.now()}.db`);
    files.push(file);
    h = harness(ORIGIN, file);
    const { o, notes, a } = await desk();
    await live.setChanges(o.b.api, a.appId, true);
    await rule(o, a, { source: { kind: "folder", id: notes.id } }, { quiet: 1 });
    const l = await open(a);
    await ops.createMemory(o.b.api, notes, { title: "x", body: "x" });
    await l.next();
    closeLive();
    expect(await l.next()).toEqual({ event: "bye", data: { reason: "reconnect" } });
    // Written while nobody hands anything out: the change waits in the database itself.
    h.db.prepare("INSERT INTO memories (user_id, id, folder_id, head, body, size, created_at, updated_at) SELECT user_id, 'after-the-stop', folder_id, head, body, size, created_at, updated_at FROM memories LIMIT 1").run();
    expect(count(h.db, "SELECT COUNT(*) AS n FROM live_raw")).toBe(1);
    h.db.close();
    h.db = openDb(file);
    pumpLive(h.db);
    const back = await open(a);
    expect([event(await back.next())!.memoryId, event(await back.next())!.memoryId][1]).toBe("after-the-stop");
    // The wake that was gathering comes due by the clock set at the start, with both changes.
    const offer = await back.next(3000);
    expect(offer?.event).toBe("wake");
    expect((await start(a, String(offer!.data.id))).changes).toHaveLength(2);
    await back.close();
    h.db.close();
  });

  it("drops what waited when the rule is turned off or deleted, and forgets the agent when nothing is left", async () => {
    const { o, notes, a } = await desk();
    const id = await rule(o, a, { source: { kind: "folder", id: notes.id } }, { quiet: 600 });
    await ops.createMemory(o.b.api, notes, { title: "x", body: "x" });
    pumpLive(h.db);
    await rule(o, a, { source: { kind: "folder", id: notes.id } }, { id, enabled: false });
    expect((await view(o)).wakes[0]).toMatchObject({ state: "dropped", why: "off" });
    await ops.createMemory(o.b.api, notes, { title: "y", body: "y" });
    pumpLive(h.db);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM live_wakes")).toBe(1);
    await live.deleteRule(o.b.api, id);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM live_apps")).toBe(0);
  });
});

describe("chains", () => {
  /** Three folders, three agents: each reads one and writes the next, and is woken by the one it reads. */
  async function line(n: number, ring = false) {
    const o = await signedUp(h);
    const folders: OpenFolder[] = [];
    for (let i = 0; i <= n; i++) folders.push(await ops.addFolder(o.b.api, o.vault, `F${i}`));
    if (ring) folders[n] = folders[0];
    const all: Agent[] = [];
    for (let i = 0; i < n; i++) {
      const a = await agent(o, `A${i}`, [folders[i]], [folders[i + 1]]);
      await rule(o, a, { source: { kind: "folder", id: folders[i].id }, write: [folders[i + 1].id] }, { name: `R${i}` });
      all.push(a);
    }
    return { o, folders, all };
  }
  const run = async (a: Agent, to: string) => {
    const id = await ready(a);
    if (!id) return null;
    const w = await start(a, id);
    await a.memory.remember({ title: `By ${a.name}`, body: "x", folder: to });
    await end(a, id);
    return w;
  };

  it("one written sentence wakes three agents, one after the other, in one chain", async () => {
    const { o, folders, all } = await line(3);
    await ops.createMemory(o.b.api, folders[0], { title: "One sentence", body: "x" });
    const woken = [await run(all[0], "F1"), await run(all[1], "F2"), await run(all[2], "F3")];
    expect(woken.map((w) => w?.depth)).toEqual([1, 2, 3]);
    expect(new Set(woken.map((w) => w!.chain)).size).toBe(1);
    expect((await steps(o)).map((s) => [all.findIndex((a) => a.appId === s.app), s.step!.step])).toEqual([[0, "woke"], [0, "done"], [1, "woke"], [1, "done"], [2, "woke"], [2, "done"]]);
  });

  it("everything an agent writes in one run is one wake for the next, once it is done", async () => {
    const { o, folders, all } = await line(2);
    await ops.createMemory(o.b.api, folders[0], { title: "x", body: "x" });
    const id = (await ready(all[0]))!;
    await start(all[0], id);
    await all[0].memory.remember({ title: "1", body: "x", folder: "F1" });
    expect(await ready(all[1])).toBeNull();
    await all[0].memory.remember({ title: "2", body: "x", folder: "F1" });
    expect(await ready(all[1])).toBeNull();
    await end(all[0], id);
    expect((await start(all[1], (await ready(all[1]))!)).changes).toHaveLength(2);
  });

  it("stops a ring at the second time a rule would fire, and says so in the log", async () => {
    const { o, folders, all } = await line(2, true);
    await ops.createMemory(o.b.api, folders[0], { title: "x", body: "x" });
    expect(await run(all[0], "F1")).toMatchObject({ depth: 1 });
    expect(await run(all[1], "F0")).toMatchObject({ depth: 2 });
    for (const a of all) expect(await ready(a)).toBeNull();
    const stop = (await steps(o)).filter((s) => s.step!.step === "stopped");
    expect(stop).toMatchObject([{ app: all[0].appId, step: { step: "stopped", why: "twice" } }]);
    // A person writing again begins a new chain.
    await ops.createMemory(o.b.api, folders[0], { title: "y", body: "y" });
    expect(await run(all[0], "F1")).toMatchObject({ depth: 1 });
  });

  it("sees two agents that wake each other as one chain, also when an agent began it on its own", async () => {
    const { o, all } = await line(2, true);
    const data = await load(o);
    expect(data.apps).toHaveLength(2);
    await all[1].memory.remember({ title: "Unasked", body: "x", folder: "F0" });
    expect(await run(all[0], "F1")).toMatchObject({ depth: 1 });
    expect(await run(all[1], "F0")).toMatchObject({ depth: 2 });
    expect(await ready(all[0])).toBeNull();
    expect(count(h.db, "SELECT COUNT(*) AS n FROM live_wakes WHERE state = 'stopped' AND why = 'twice'")).toBe(1);
  });

  it("ends after a number of wakes in a row", async () => {
    const { o, folders, all } = await line(MAX_CHAIN_DEPTH + 1);
    await ops.createMemory(o.b.api, folders[0], { title: "x", body: "x" });
    for (let i = 0; i < MAX_CHAIN_DEPTH; i++) expect(await run(all[i], `F${i + 1}`)).toMatchObject({ depth: i + 1 });
    expect(await ready(all[MAX_CHAIN_DEPTH])).toBeNull();
    expect((await steps(o)).filter((s) => s.step!.step === "stopped")).toMatchObject([{ app: all[MAX_CHAIN_DEPTH].appId, step: { why: "depth" } }]);
  });

  it("never wakes an agent by its own write, and logs that once per chain", async () => {
    const o = await signedUp(h);
    const f = await ops.addFolder(o.b.api, o.vault, "Desk");
    const a = await agent(o, "Tidy", [], [f]);
    await rule(o, a, { source: { kind: "folder", id: f.id }, write: [f.id] });
    await a.memory.remember({ title: "On its own", body: "x", folder: "Desk" });
    expect(await ready(a)).toBeNull();
    await ops.createMemory(o.b.api, f, { title: "x", body: "x" });
    const id = (await ready(a))!;
    await start(a, id);
    for (const t of ["1", "2", "3"]) await a.memory.remember({ title: t, body: "x", folder: "Desk" });
    await end(a, id);
    await a.memory.remember({ title: "A moment after", body: "x", folder: "Desk" });
    expect(await ready(a)).toBeNull();
    expect((await steps(o)).filter((s) => s.step!.step === "stopped")).toMatchObject([{ step: { why: "own" } }]);
  });

  it("wakes an agent when another one finishes, not when it fails", async () => {
    const { o, notes, a } = await desk();
    const b = await agent(o, "Checker", [notes]);
    await rule(o, a, { source: { kind: "folder", id: notes.id } });
    await rule(o, b, { source: { kind: "agent", id: a.appId }, kinds: ["finished"] });
    for (const result of ["failed", "done"]) {
      await ops.createMemory(o.b.api, notes, { title: "x", body: "x" });
      const id = (await ready(a))!;
      await start(a, id);
      await end(a, id, result);
      const next = await ready(b);
      if (result === "failed") expect(next).toBeNull();
      else expect(await start(b, next!)).toMatchObject({ depth: 2, changes: [{ kind: "finished", memoryId: id }] });
    }
  });

  it("follows a note left in a team space", async () => {
    const o = await signedUp(h);
    const [a, b] = [await agent(o, "First", []), await agent(o, "Second", [])];
    const spaceId = await agentOps.createSpace(o.b.api, await load(o), "Team", "Owner");
    for (const x of [a, b]) {
      const d = await load(o);
      await agentOps.addAgentMember(o.b.api, o.vault, d.spaces.find((s) => s.id === spaceId)!, d.apps.find((p) => p.id === x.appId)!, "write");
    }
    await rule(o, b, { source: { kind: "space", id: spaceId }, kinds: ["handoff"] });
    await a.memory.leaveHandoff({ text: "Your turn.", space: "Team" });
    const w = await start(b, (await ready(b))!);
    expect(w.changes).toMatchObject([{ kind: "handoff", place: "space", folderId: spaceId }]);
    expect((await b.memory.pickUpHandoffs()).map((n) => n.text)).toEqual(["Your turn."]);
  });
});

describe("in an organisation", () => {
  it("wakes an agent for a folder its role opens, writes both logs, and stops when it is paused there", async () => {
    const o = await signedUp(h);
    const a = await agent(o, "Scout", []);
    const orgId = await orgOps.createOrg(o.b.api, await load(o), "Studio", "Owner");
    const org = async () => (await load(o)).orgs[0];
    const open1 = await orgOps.createFolder(o.b.api, await org(), "Briefs", { member: "write", reader: "read", agent: "read" });
    const closed = await orgOps.createFolder(o.b.api, await org(), "Board", { member: "none", reader: "none", agent: "none" });
    await orgOps.addAgent(o.b.api, o.vault, await org(), (await load(o)).apps.find((x) => x.id === a.appId)!);
    expect(await refused(rule(o, a, { source: { kind: "org", id: closed, orgId } }))).toBe("400 not_readable");
    await rule(o, a, { source: { kind: "org", id: open1, orgId } });
    await live.setChanges(o.b.api, a.appId, true);
    const l = await open(a);
    await orgOps.saveMemory(o.b.api, await org(), closed, { title: "Secret", body: "x" });
    const m = await orgOps.saveMemory(o.b.api, await org(), open1, { title: "Brief", body: "x" });
    expect(event(await l.next())).toMatchObject({ seq: 1, place: "org", orgId, folderId: open1, memoryId: m.id });
    const w = await start(a, (await ready(a))!);
    expect(w.changes).toMatchObject([{ memoryId: m.id, orgId }]);
    await end(a, w.id);
    const org_ = h.db.prepare("SELECT step, subject FROM org_log WHERE step IN ('told', 'woken') ORDER BY at").all() as { step: string }[];
    expect(org_.map((r) => r.step).sort()).toEqual(["told", "woken"]);
    // Paused there: nothing of the organisation reaches it, and afterwards it is told to list again.
    const me = (await org()).members.find((x) => x.appId === a.appId)!;
    await o.b.api.post(`orgs/${orgId}/agents/${me.id}/pause`, { paused: true });
    await orgOps.saveMemory(o.b.api, await org(), open1, { title: "While paused", body: "x" });
    expect(await ready(a)).toBeNull();
    await o.b.api.post(`orgs/${orgId}/agents/${me.id}/pause`, { paused: false });
    let got = await l.next();
    while (got?.event === "wake") got = await l.next();
    expect(got?.event).toBe("resync");
  });
});

describe("an existing database", () => {
  it("takes the new tables without touching what is there, twice over", async () => {
    const file = path.join(tmpdir(), `sigil-live-old-${process.pid}-${Date.now()}.db`);
    files.push(file);
    h = harness(ORIGIN, file);
    const { o, notes } = await desk();
    await ops.createMemory(o.b.api, notes, { title: "Before", body: "x" });
    // As it was before this version.
    for (const r of h.db.prepare("SELECT type, name FROM sqlite_master WHERE name LIKE 'live_%' AND type IN ('trigger', 'table') ORDER BY type DESC").all() as { type: string; name: string }[]) h.db.exec(`DROP ${r.type} IF EXISTS ${r.name}`);
    h.db.exec("ALTER TABLE apps DROP COLUMN paused_at");
    h.db.close();
    openDb(file).close();
    h = harness(ORIGIN, file);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM memories WHERE folder_id = ?", notes.id)).toBe(1);
    const next = await desk();
    const a = await agent(next.o, "New", [next.notes]);
    await rule(next.o, a, { source: { kind: "folder", id: next.notes.id } });
    await ops.createMemory(next.o.b.api, next.notes, { title: "After", body: "x" });
    expect(await ready(a)).not.toBeNull();
    h.db.close();
  });
});
