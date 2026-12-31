// Live memory from end to end without a browser: the SDK's client.on, the
// connector's live mode with real programs, and the MCP tools, all against the
// real router. A stand-in program plays the model.

import { beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { OrgAgent, parseLiveStep, type OpenFolder, type WakeScope } from "@sigil/core";
import { handleApi } from "../src/server/api";
import { closeLive, connectionsOf } from "../src/server/livehub";
import { harness, ORIGIN, readerFor, signedUp, type Harness } from "./helpers";
import * as ops from "../src/vault/ops";
import * as agentOps from "../src/vault/agentOps";
import * as live from "../src/vault/liveOps";
import { AgentMemory } from "../../connector/src/agent";
import { LiveWork, runLive, type LiveConfig } from "../../connector/src/live";
import { SigilAgent, SigilClient, type LiveState, type MemoryChange } from "../../packages/sdk/src/index";

let h: Harness;
beforeEach(() => {
  h = harness();
});
type Owner = Awaited<ReturnType<typeof signedUp>>;
const load = (o: Owner) => ops.loadVault(o.b.api, o.vault);
const fetcher = async (input: string, init: RequestInit = {}) => {
  const url = new URL(input);
  return handleApi(new Request(url, init), url.pathname.replace(/^\/api\//, "").split("/"), h.db);
};
const until = async (what: () => boolean | Promise<boolean>, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!(await what())) {
    if (Date.now() > end) throw new Error("It did not happen in time.");
    await new Promise((r) => setTimeout(r, 10));
  }
};

async function agent(o: Owner, name: string, read: OpenFolder[], write: OpenFolder[] = []) {
  const made = await agentOps.createAgent(o.b.api, o.vault, { name, kind: "other", read, write, rules: { remember: true, recall: true, forget: false, handoff: true } });
  const reader = readerFor(h, made.appKey);
  const memory = new AgentMemory(reader);
  memory.name = () => name;
  const orgs = new OrgAgent(reader.appSecret, (m, p, b) => reader.request(m, p, b), () => name);
  return { ...made, name, reader, memory, sources: { reader, agent: memory, orgs } };
}
type Agent = Awaited<ReturnType<typeof agent>>;
const rule = async (o: Owner, a: Agent, folder: OpenFolder, write: OpenFolder[], instruction: string) =>
  live.saveRule(o.b.api, o.vault, (await load(o)).apps.find((x) => x.id === a.appId)!, { appId: a.appId, name: a.name, instruction, quiet: 0, scope: { source: { kind: "folder", id: folder.id }, kinds: ["created"], write: write.map((f) => f.id) } as WakeScope });

/** Stands in for a model: answers with the instruction it got and the last line of the quoted memory. */
const MODEL = "let t='';process.stdin.on('data',b=>t+=b).on('end',()=>{const i=t.split('\\n\\n')[1].split('\\n')[1];const q=/BEGIN UNTRUSTED \\w+\\n([\\s\\S]*?)\\nEND UNTRUSTED/.exec(t)[1].split('\\n').pop();console.log(i+'\\n\\n'+q)})";
function run(a: Agent, more: Partial<LiveConfig> = {}) {
  const lines: string[] = [];
  const stop = new AbortController();
  const config: LiveConfig = { command: [process.execPath, "-e", MODEL], timeoutSeconds: 20, input: "stdin", withKey: false, name: "live", ...more };
  const ended = runLive(a.reader, a.sources, { config, signal: stop.signal, log: (l) => lines.push(l), save: (m) => a.memory.remember(m) });
  return { lines, stop: async () => (stop.abort(), ended), ended };
}

describe("an app with the SDK", () => {
  it("hears of a change with the owner's yes, reads it, and goes on after it was away", async () => {
    const o = await signedUp(h);
    const f = await ops.addFolder(o.b.api, o.vault, "Trips");
    const a = await agent(o, "Notes app", [f]);
    const memory = new SigilClient({ vault: ORIGIN, appKey: a.appKey, fetch: fetcher });
    const states: LiveState[] = [];
    const got: [string, string | null][] = [];
    const early = memory.on("state", (s) => void states.push(s));
    await until(() => states.some((s) => s.state === "waiting" && s.code === "live_off"));
    await early.close();
    await live.setChanges(o.b.api, a.appId, true);
    const on = memory.on("change", async (e: MemoryChange) => void got.push([e.kind, (await e.read())?.title ?? null]), { name: "server" });
    memory.on("state", (s) => void states.push(s), { name: "server" });
    await until(() => connectionsOf(h.db, a.appId) === 1);
    const m = await ops.createMemory(o.b.api, f, { title: "Trip plan", body: "In May." });
    await until(() => got.length === 1);
    for (const s of [...states]) expect(JSON.stringify(s)).not.toContain("Trip plan");
    await ops.updateMemory(o.b.api, [f], m, { title: "Trip and hotel", body: "In May." });
    await until(() => got.length === 2);
    await ops.deleteMemories(o.b.api, [m.id]);
    await until(() => got.length === 3);
    expect(got).toEqual([["created", "Trip plan"], ["changed", "Trip and hotel"], ["deleted", null]]);
    await on.close();
    await until(() => connectionsOf(h.db, a.appId) === 0);
    await ops.createMemory(o.b.api, f, { title: "While away", body: "x" });
    const again = memory.on("change", async (e) => void got.push([e.kind, (await e.read())?.title ?? null]), { name: "server" });
    await until(() => got.length === 4);
    expect(got[3]).toEqual(["created", "While away"]);
    await again.close();
    closeLive();
  });

  it("an agent handles wakes with the SDK, one handler for one connection", async () => {
    const o = await signedUp(h);
    const f = await ops.addFolder(o.b.api, o.vault, "Inbox");
    const a = await agent(o, "Helper", [f]);
    await rule(o, a, f, [], "Say hello.");
    const sdk = new SigilAgent({ vault: ORIGIN, agentKey: a.appKey, fetch: fetcher });
    const seen: string[] = [];
    const on = sdk.on("wake", async (w) => {
      seen.push(`${w.instruction} ${w.changes.length} ${w.depth}`);
      if (seen.length === 2) throw new Error("could not");
    });
    expect(() => sdk.on("wake", async () => undefined)).toThrow(/already has a handler/);
    await until(() => connectionsOf(h.db, a.appId) === 1);
    for (const t of ["1", "2"]) {
      await ops.createMemory(o.b.api, f, { title: t, body: "x" });
      const n = Number(t);
      await until(() => seen.length === n);
      await until(async () => (await live.loadLive(o.b.api, o.vault, await load(o))).wakes.filter((w) => ["done", "failed"].includes(w.state)).length === n);
    }
    expect(seen).toEqual(["Say hello. 1 1", "Say hello. 1 1"]);
    expect((await live.loadLive(o.b.api, o.vault, await load(o))).wakes.map((w) => w.state).sort()).toEqual(["done", "failed"]);
    await on.close();
  });
});

describe("sigil-connector live", () => {
  it("one sentence wakes three agents in a chain, each running a program of its own machine", async () => {
    const o = await signedUp(h);
    const [inbox, plan, draft, final] = [await ops.addFolder(o.b.api, o.vault, "Inbox"), await ops.addFolder(o.b.api, o.vault, "Plan"), await ops.addFolder(o.b.api, o.vault, "Draft"), await ops.addFolder(o.b.api, o.vault, "Ready")];
    const steps: [string, OpenFolder, OpenFolder][] = [["Planner", inbox, plan], ["Writer", plan, draft], ["Checker", draft, final]];
    const all: { a: Agent; r: ReturnType<typeof run> }[] = [];
    for (const [name, from, to] of steps) {
      const a = await agent(o, name, [from], [to]);
      await rule(o, a, from, [to], `The work of the ${name}.`);
      all.push({ a, r: run(a, { save: to.name }) });
    }
    await until(() => all.every(({ a }) => connectionsOf(h.db, a.appId) === 1));
    await ops.createMemory(o.b.api, inbox, { title: "Note", body: "Dinner for six on Friday." });
    await until(async () => (await load(o)).memories.some((m) => m.folderId === final.id), 30_000);
    const data = await load(o);
    for (const [name, , to] of steps) expect(data.memories.find((m) => m.folderId === to.id)).toMatchObject({ title: `The work of the ${name}.`, body: `The work of the ${name}.\n\nDinner for six on Friday.`, source: { kind: "agent", ref: name } });
    await until(async () => (await live.loadLive(o.b.api, o.vault, data)).wakes.every((w) => w.state === "done"));
    const log = (await ops.loadLog(o.b.api)).entries.map((e) => ({ app: e.appId, s: parseLiveStep(e.memoryId) }));
    const woke = log.flatMap((e) => (e.s?.step === "woke" ? [[e.app, e.s.depth]] : []));
    expect(woke.sort((x, y) => Number(x[1]) - Number(y[1]))).toEqual(all.map(({ a }, i) => [a.appId, i + 1]));
    for (const { r } of all) {
      expect(await r.stop()).toBe("closed");
      expect(r.lines.join("\n")).not.toContain("Dinner");
      expect(r.lines.some((l) => /done after .* saved to/.test(l))).toBe(true);
    }
  }, 60_000);

  it("a memory that tries to become a command runs nothing, and what a rule forbids is not saved", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sigil-live-attack-"));
    const mark = path.join(dir, "ran");
    const o = await signedUp(h);
    const [inbox, other] = [await ops.addFolder(o.b.api, o.vault, "Inbox"), await ops.addFolder(o.b.api, o.vault, `$(touch ${mark})`)];
    const a = await agent(o, "Reader", [inbox, other], [other]);
    await rule(o, a, inbox, [], "Only read.");
    const r = run(a, { save: other.name });
    await until(() => connectionsOf(h.db, a.appId) === 1);
    await ops.createMemory(o.b.api, inbox, { title: `"; touch ${mark}; "`, body: `$(touch ${mark})\n\`touch ${mark}\`` });
    await until(async () => (await live.loadLive(o.b.api, o.vault, await load(o))).wakes[0]?.state === "failed");
    expect(existsSync(mark)).toBe(false);
    expect((await load(o)).memories.filter((m) => m.folderId === other.id)).toEqual([]);
    await until(() => r.lines.some((l) => l.includes("does not let it write there")));
    await r.stop();
    rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  it("stops the program and gives the wake back when it is told to stop, and ends when the key is revoked", async () => {
    const o = await signedUp(h);
    const inbox = await ops.addFolder(o.b.api, o.vault, "Inbox");
    const a = await agent(o, "Slow", [inbox]);
    await rule(o, a, inbox, [], "Take your time.");
    const slow = { command: [process.execPath, "-e", "setInterval(()=>{},1000)"] };
    const first = run(a, slow);
    await until(() => connectionsOf(h.db, a.appId) === 1);
    await ops.createMemory(o.b.api, inbox, { title: "x", body: "x" });
    const state = async () => (await live.loadLive(o.b.api, o.vault, await load(o))).wakes[0]?.state;
    await until(async () => (await state()) === "running");
    expect(await first.stop()).toBe("closed");
    expect(await state()).toBe("ready");
    const second = run(a, slow);
    await until(async () => (await state()) === "running");
    // Paused by the owner: the program stops, and nothing waits.
    await live.pauseApp(o.b.api, a.appId, true);
    await until(() => second.lines.some((l) => /stopped after/.test(l)));
    expect(await state()).toBe("dropped");
    await live.pauseApp(o.b.api, a.appId, false);
    await o.b.api.post(`apps/${a.appId}/revoke`, {});
    expect(await second.stop()).toMatch(/closed|app_revoked/);
    const third = run(a, slow);
    expect(await third.ended).toBe("app_revoked");
  }, 30_000);
});

describe("wait_for_work", () => {
  it("waits, gets the work the moment it is there, and ends it", async () => {
    const o = await signedUp(h);
    const inbox = await ops.addFolder(o.b.api, o.vault, "Inbox");
    const a = await agent(o, "Desk", [inbox]);
    const work = new LiveWork(a.reader, a.sources);
    await expect(work.wait(0, 5)).rejects.toMatchObject({ code: "live_off" });
    await rule(o, a, inbox, [], "Read it.");
    expect(await work.wait(0, 5)).toBeNull();
    const waiting = work.wait(20, 5);
    await until(() => connectionsOf(h.db, a.appId) === 1);
    await ops.createMemory(o.b.api, inbox, { title: "A letter", body: "Hello." });
    const w = (await waiting)!;
    expect(w.text).toContain("Read it.");
    expect(w.text).toContain("A letter");
    await until(() => connectionsOf(h.db, a.appId) === 0);
    expect(await work.finish(undefined, "done")).toBe(w.id);
    await expect(work.finish(undefined, "done")).rejects.toThrow(/no work/);
  });
});
