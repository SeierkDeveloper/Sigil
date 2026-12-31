// Live memory on this machine: an agent that waits for work.
//
// Two ways. In an MCP client, wait_for_work holds on until a rule of the
// owner wakes this agent, and hands the model the owner's instruction with what
// changed. And "sigil-connector live" keeps running and starts a command on
// this machine for every wake.
//
// The command is the part that must not be anybody's but the user's:
//
//   - It comes from the command line or a file the user names, never from the
//     vault, the node or a wake.
//   - It is started as a program with arguments, with no shell in between, and
//     nothing from a wake is ever among those arguments. The instruction and
//     the memories go to its standard input, or to a file only this user can
//     read whose path is in SIGIL_WAKE_FILE.
//   - One run at a time, with a time limit, after which the program and what
//     it started are stopped.
//   - It does not get the vault's key unless the user says so.
//
// A memory can be written by anyone who can get text into the vault: a mail, a
// page, another agent. So the text says which part is the owner's instruction,
// and everything read from memory is quoted as data between lines with a code
// that is new for each piece, which nothing inside can guess.

import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isHeld, LIVE, quoteForModel, stripHidden, UNTRUSTED_NOTE, WakeRunner, type LiveResync, type LiveState, type Memory, type OrgAgent, type OrgAgentMemory, type OrgAgentTask, type Wake, type WakeChange, type WakeResult } from "@sigil/core";
import type { AgentMemory } from "./agent";
import { ReaderError, type VaultReader } from "./reader";

/** All quoted text of one wake together. What does not fit is listed by id. */
const MAX_TEXT = 200_000;
const MAX_OUTPUT = 1024 * 1024;
const MAX_SAVED = 50_000;

// ---------------------------------------------------------------- what a wake says

export interface WakeSources {
  reader: Pick<VaultReader, "read">;
  agent: Pick<AgentMemory, "spaces" | "pickUpHandoffs">;
  orgs?: Pick<OrgAgent, "read" | "handoffs">;
}

const SAID: Record<WakeChange["kind"], string> = { created: "new", changed: "changed", deleted: "deleted", handoff: "handed over", finished: "another agent finished its work" };

/**
 * Reads what a wake is about, through the ordinary calls, and writes it as one
 * text: first the owner's instruction, then what changed, then the memories as
 * quoted data. Titles and the names of folders and spaces are quoted too: they
 * may be somebody else's words.
 */
export async function wakeText(wake: Wake, from: WakeSources): Promise<string> {
  const ids = (place: WakeChange["place"]) => wake.changes.filter((c) => c.place === place && (c.kind === "created" || c.kind === "changed")).map((c) => c.memoryId);
  const found = new Map<string, string>();
  const held = new Set<string>();
  const put = (id: string, where: string, title: string, body: string) => found.set(id, `${title}\n(${where})\n\n${body}`);

  const vault = ids("vault");
  for (let i = 0; i < vault.length; i += 20) {
    const r = await from.reader.read(vault.slice(i, i + 20));
    for (const m of r.memories) put(m.id, m.folder, m.title, m.body);
    for (const m of r.withheld) held.add(m.id);
  }
  const inSpaces = new Set(ids("space"));
  if (inSpaces.size) {
    for (const s of await from.agent.spaces()) {
      for (const m of s.memories as Memory[]) {
        if (!inSpaces.has(m.id)) continue;
        if (isHeld(m)) held.add(m.id);
        else put(m.id, `the space ${s.space.name}`, m.title, m.body);
      }
    }
  }
  const inOrgs = ids("org");
  for (let i = 0; from.orgs && i < inOrgs.length; i += 20) {
    const r = await from.orgs.read(inOrgs.slice(i, i + 20));
    for (const m of r.memories as OrgAgentMemory[]) put(m.id, `${m.organisation}, ${m.folder}`, m.title, m.body);
    for (const w of r.withheld) held.add(w.id);
  }
  const handed = (place: WakeChange["place"]) => new Set(wake.changes.filter((c) => c.kind === "handoff" && c.place === place).map((c) => c.memoryId));
  if (handed("space").size) for (const n of await from.agent.pickUpHandoffs()) put(n.id, n.space ? `a note in the space ${n.space}` : "a note", `From ${n.from}`, n.text);
  if (from.orgs && handed("org").size) {
    const want = handed("org");
    for (const t of (await from.orgs.handoffs()).waiting as OrgAgentTask[]) if (want.has(t.id)) put(t.id, `a task in ${t.organisation}`, `From ${t.from}`, t.task);
  }

  const list: string[] = [];
  const quoted: string[] = [];
  let used = 0;
  const all = [...wake.changes.map((c) => ({ id: c.memoryId, kind: c.kind })), ...[...found.keys()].filter((id) => !wake.changes.some((c) => c.memoryId === id)).map((id) => ({ id, kind: "handoff" as const }))];
  for (const c of all) {
    const f = found.get(c.id);
    const fits = f && used + f.length <= MAX_TEXT;
    const more = held.has(c.id) ? "held back: it seems to carry instructions for an AI, the owner can look at it" : c.kind === "deleted" || c.kind === "finished" ? "" : !f ? "not there any more, or not open to this agent" : fits ? "below" : "too long to include, read it by its id";
    list.push(`- ${c.id}: ${SAID[c.kind]}${more ? `, ${more}` : ""}`);
    if (!f || !fits) continue;
    used += f.length;
    quoted.push(`${c.id}:\n${quoteForModel(f)}`);
  }
  return [
    "A rule of the owner of this Sigil vault woke you. This is the owner's instruction:",
    `${stripHidden(wake.name)}\n${stripHidden(wake.instruction)}`,
    `What changed${wake.more ? " (more changed than is listed here)" : ""}:\n${list.join("\n") || "- nothing that is still there"}`,
    wake.write.length ? "While you work on this, you may write only where the owner's rule allows it." : "While you work on this, you may read and not write to the vault.",
    ...(quoted.length ? [UNTRUSTED_NOTE, ...quoted] : []),
  ].join("\n\n") + "\n";
}

// ---------------------------------------------------------------- in an MCP client

/** What the MCP tools need. LiveWork implements it; tests pass a stub. */
export interface LiveTools {
  wait(seconds: number, minutes: number): Promise<{ id: string; text: string } | null>;
  finish(id: string | undefined, result: WakeResult): Promise<string>;
}

export class LiveWork implements LiveTools {
  private current: string | null = null;

  constructor(
    private readonly reader: VaultReader,
    private readonly sources: WakeSources,
  ) {}

  /** The next wake, or null when none came in time. The work is this agent's for that many minutes. */
  async wait(seconds: number, minutes: number): Promise<{ id: string; text: string } | null> {
    const id = (await this.reader.nextWake()) ?? (seconds > 0 ? await this.listen(seconds * 1000) : null);
    if (!id) return null;
    const wake = await this.reader.takeWake(id, minutes * 60);
    this.current = wake.id;
    try {
      return { id: wake.id, text: await wakeText(wake, this.sources) };
    } catch (err) {
      await this.finish(wake.id, "released").catch(() => undefined);
      throw err;
    }
  }

  private listen(ms: number): Promise<string | null> {
    return new Promise((resolve, reject) => {
      const done = (fn: () => void) => {
        clearTimeout(timer);
        void feed.close();
        fn();
      };
      const feed = this.reader.liveFeed({
        name: "mcp",
        onWake: (w) => done(() => resolve(w.id)),
        onState: (s) => {
          if (s.state === "waiting" && ["app_paused", "live_off"].includes(s.code)) done(() => reject(new ReaderError("refused", 403, s.code, true)));
          if (s.state === "closed" && s.code !== "closed") done(() => reject(new ReaderError("refused", 401, s.code, true)));
        },
      });
      const timer = setTimeout(() => done(() => resolve(null)), ms);
      feed.start();
    });
  }

  async finish(id: string | undefined, result: WakeResult): Promise<string> {
    const which = id ?? this.current;
    if (!which) throw new Error("There is no work to finish. wait_for_work returns some with its id.");
    await this.reader.endWake(which, result);
    if (which === this.current) this.current = null;
    return which;
  }
}

// ---------------------------------------------------------------- sigil-connector live

export interface LiveConfig {
  /** The program and its arguments. */
  command: string[];
  /** Seconds one run may take. */
  timeoutSeconds: number;
  /** How the program gets the text. */
  input: "stdin" | "file";
  /** A folder or team space in which what the program prints is saved as a memory, when the rule allows it. */
  save?: string;
  /** Lets the program have SIGIL_APP_KEY and SIGIL_URL. */
  withKey: boolean;
  /** The name this machine keeps its place under. */
  name: string;
}

export const LIVE_USAGE = "sigil-connector live [--timeout SECONDS] [--save FOLDER] [--file] [--with-key] [--name NAME] -- PROGRAM [ARGUMENTS], or sigil-connector live --config FILE";

function clean(v: Record<string, unknown>, from: string): LiveConfig {
  const bad = (what: string): never => {
    throw new Error(`${from}: ${what}`);
  };
  const known = ["command", "timeoutSeconds", "input", "save", "withKey", "name"];
  for (const k of Object.keys(v)) if (!known.includes(k)) bad(`"${k}" is not a setting. There are: ${known.join(", ")}.`);
  const command = v.command;
  if (!Array.isArray(command) || !command.length || command.some((c) => typeof c !== "string" || c.includes("\0")) || !command[0]) return bad('command is a list: the program, then each argument on its own, such as ["node", "work.mjs"].');
  const timeoutSeconds = v.timeoutSeconds ?? 600;
  if (!Number.isInteger(timeoutSeconds) || Number(timeoutSeconds) < 5 || Number(timeoutSeconds) > 3600) bad("the time limit is 5 to 3600 seconds.");
  if (v.input !== undefined && v.input !== "stdin" && v.input !== "file") bad('input is "stdin" or "file".');
  if (v.save !== undefined && (typeof v.save !== "string" || !v.save.trim())) bad("save is the name of a folder.");
  if (v.withKey !== undefined && typeof v.withKey !== "boolean") bad("withKey is true or false.");
  if (v.name !== undefined && !/^[A-Za-z0-9_-]{1,40}$/.test(String(v.name))) bad("a name is up to 40 letters, digits, - or _.");
  return {
    command: command as string[],
    timeoutSeconds: Number(timeoutSeconds),
    input: v.input === "file" ? "file" : "stdin",
    ...(v.save ? { save: String(v.save).trim() } : {}),
    withKey: v.withKey === true,
    name: v.name === undefined ? "live" : String(v.name),
  };
}

/** Reads what follows "live" on the command line. Everything after -- is the program, exactly as written. */
export function readLiveArgs(args: string[]): LiveConfig {
  const cut = args.indexOf("--");
  const flags = cut < 0 ? args : args.slice(0, cut);
  const v: Record<string, unknown> = cut < 0 ? {} : { command: args.slice(cut + 1) };
  let file: string | undefined;
  for (let i = 0; i < flags.length; i++) {
    const value = () => {
      const x = flags[++i];
      if (x === undefined || x.startsWith("--")) throw new Error(`${flags[i - 1]} needs a value. ${LIVE_USAGE}`);
      return x;
    };
    if (flags[i] === "--config") file = value();
    else if (flags[i] === "--timeout") v.timeoutSeconds = Number(value());
    else if (flags[i] === "--save") v.save = value();
    else if (flags[i] === "--name") v.name = value();
    else if (flags[i] === "--file") v.input = "file";
    else if (flags[i] === "--with-key") v.withKey = true;
    else throw new Error(`"${flags[i]}" is not an option of live. ${LIVE_USAGE}`);
  }
  if (!file) {
    if (cut < 0) throw new Error(`Name the program to run for each wake. ${LIVE_USAGE}`);
    return clean(v, "live");
  }
  if (Object.keys(v).length) throw new Error("With --config, every setting is in the file.");
  // Whoever can write this file decides what runs here.
  if (process.platform !== "win32") {
    const s = statSync(file);
    if (s.mode & 0o022) throw new Error(`${file} can be changed by other users of this computer. Run chmod go-w on it first.`);
    if (process.getuid && s.uid !== process.getuid() && s.uid !== 0) throw new Error(`${file} belongs to another user of this computer.`);
  }
  const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${file} is not a settings file.`);
  return clean(parsed as Record<string, unknown>, file);
}

export interface RunOutcome {
  /** ok: ended with code 0. */
  end: "ok" | "code" | "timeout" | "stopped" | "missing";
  code: number | null;
  output: string;
  ms: number;
}

/** Runs the user's program once with this text. Nothing of the text is in its arguments or environment. */
export function runCommand(config: LiveConfig, text: string, wakeId: string, signal: AbortSignal, env: NodeJS.ProcessEnv = process.env): Promise<RunOutcome> {
  const began = Date.now();
  const own = {} as NodeJS.ProcessEnv;
  for (const [k, v] of Object.entries(env)) if (config.withKey || !k.toUpperCase().startsWith("SIGIL_")) own[k] = v;
  own.SIGIL_WAKE_ID = wakeId;
  let dir: string | null = null;
  if (config.input === "file") {
    dir = mkdtempSync(path.join(tmpdir(), "sigil-wake-"));
    chmodSync(dir, 0o700);
    own.SIGIL_WAKE_FILE = path.join(dir, "wake.txt");
    writeFileSync(own.SIGIL_WAKE_FILE, text, { mode: 0o600, flag: "wx" });
  }
  const tidy = () => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  };
  return new Promise((resolve) => {
    const posix = process.platform !== "win32";
    // Its own process group, so what it starts is stopped with it.
    const child = spawn(config.command[0], config.command.slice(1), { shell: false, detached: posix, windowsHide: true, env: own, stdio: ["pipe", config.save ? "pipe" : "inherit", "inherit"] });
    let end: RunOutcome["end"] | null = null;
    let force: ReturnType<typeof setTimeout> | undefined;
    const kill = (how: NodeJS.Signals) => {
      try {
        if (posix && child.pid) process.kill(-child.pid, how);
        else child.kill(how);
      } catch {
        /* it is gone */
      }
    };
    const stop = (why: "timeout" | "stopped") => {
      if (end) return;
      end = why;
      kill("SIGTERM");
      force = setTimeout(() => kill("SIGKILL"), 3000);
    };
    const limit = setTimeout(() => stop("timeout"), config.timeoutSeconds * 1000);
    const onAbort = () => stop("stopped");
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout?.on("data", (b: Buffer) => {
      if (size < MAX_OUTPUT) chunks.push(b);
      size += b.length;
    });
    // A program that does not read its input closes it early. That is its choice.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(config.input === "stdin" ? text : "");
    let over = false;
    const finish = (code: number | null, missing = false) => {
      if (over) return;
      over = true;
      clearTimeout(limit);
      clearTimeout(force);
      signal.removeEventListener("abort", onAbort);
      // Whatever it left running belongs to this run and ends with it.
      if (posix) kill("SIGKILL");
      tidy();
      resolve({ end: missing ? "missing" : (end ?? (code === 0 ? "ok" : "code")), code, output: Buffer.concat(chunks).subarray(0, MAX_OUTPUT).toString("utf8"), ms: Date.now() - began });
    };
    child.on("error", () => finish(null, true));
    // "exit" and not "close": something it left running may hold the output open. What it printed gets a second to arrive.
    child.on("exit", (code) => {
      if (!child.stdout || child.stdout.readableEnded) return finish(code);
      const wait = setTimeout(() => finish(code), 1000);
      child.stdout.once("end", () => (clearTimeout(wait), finish(code)));
    });
  });
}

export interface LiveRunOptions {
  config: LiveConfig;
  signal: AbortSignal;
  log: (line: string) => void;
  /** Saves what the program printed. */
  save?: (input: { title: string; body: string; folder: string }) => Promise<unknown>;
  env?: NodeJS.ProcessEnv;
}

/** Keeps the connection and runs the command for each wake, until the signal, or until the key is revoked. Resolves with the reason. */
export async function runLive(reader: VaultReader, sources: WakeSources, opts: LiveRunOptions): Promise<string> {
  const { config, log } = opts;
  const handle = async (wake: Wake, signal: AbortSignal): Promise<WakeResult> => {
    let text: string;
    try {
      text = await wakeText(wake, sources);
    } catch (err) {
      // Nothing was started yet: it can be tried again.
      log(`wake ${wake.id}: what changed could not be read, given back. ${liveProblem(err as Error)}`);
      return "released";
    }
    // Told to stop while it was reading: nothing is started any more.
    if (signal.aborted) return "released";
    log(`wake ${wake.id}: ${wake.changes.length} ${wake.changes.length === 1 ? "change" : "changes"}, step ${wake.depth} of its chain, starting ${path.basename(config.command[0])}`);
    const r = await runCommand(config, text, wake.id, signal, opts.env);
    const took = `after ${(r.ms / 1000).toFixed(1)} s`;
    if (r.end === "stopped") {
      log(`wake ${wake.id}: stopped ${took}, given back`);
      return "released";
    }
    if (r.end !== "ok") {
      log(`wake ${wake.id}: ${r.end === "missing" ? `${config.command[0]} could not be started` : r.end === "timeout" ? `stopped ${took}: the time limit is ${config.timeoutSeconds} s` : `ended with code ${r.code ?? "none"} ${took}`}`);
      return "failed";
    }
    const said = stripHidden(r.output).trim();
    if (config.save && opts.save && said) {
      const first = said.split("\n", 1)[0].replace(/^#+\s*/, "").trim();
      await opts.save({ title: first.length > 80 ? `${first.slice(0, 77).trimEnd()}...` : first || "A result", body: said.slice(0, MAX_SAVED), folder: config.save });
      log(`wake ${wake.id}: done ${took}, saved to ${config.save}`);
    } else log(`wake ${wake.id}: done ${took}`);
    return "done";
  };
  // The node takes a wake back when it hears nothing: a minute more than the run itself may take.
  const runner = new WakeRunner(reader, handle, { seconds: Math.min(config.timeoutSeconds + 60, LIVE.maxRunSeconds), onError: (err) => log(liveProblem(err)) });
  let last = "";
  const once = (line: string) => {
    if (line !== last) log(line);
    last = line;
  };
  return new Promise((resolve) => {
    const stop = () => {
      // The running program is stopped and its wake given back before the connection goes.
      void runner.close().then(() => feed.close());
    };
    const feed = reader.liveFeed({
      name: config.name,
      onWake: (w) => runner.offer(w.id),
      onResync: (r: LiveResync) => {
        if (r.wakes) log(`${r.wakes} ${r.wakes === 1 ? "wake was" : "wakes were"} let go while this agent was away. The vault shows which, under Agents.`);
      },
      onState: (s: LiveState) => {
        // Paused by the owner: what is running stops too.
        if (s.state === "waiting" && s.code === "app_paused") void runner.interrupt();
        if (s.state === "open") once("connected, waiting for wakes");
        else if (s.state === "waiting" && s.code !== "reconnect") once(s.code === "live_off" ? "no rule wakes this agent yet. Make one in the vault, under Agents. Looking again every minute" : s.code === "app_paused" ? "this agent is paused in the vault. Looking again every minute" : "not connected, trying again");
        else if (s.state === "closed") {
          opts.signal.removeEventListener("abort", stop);
          void runner.close().then(() => resolve(s.code));
        }
      },
      onError: (err) => once(liveProblem(err)),
    });
    opts.signal.addEventListener("abort", stop, { once: true });
    if (opts.signal.aborted) stop();
    else feed.start();
  });
}

/** An error as a line of the log: never the node's own words. */
function liveProblem(err: Error): string {
  if (!(err instanceof ReaderError)) return err.message;
  if (err.code === "wake_scope" || err.code === "read_only") return "nothing was saved: the rule that woke this agent does not let it write there";
  return err.fromServer ? `the node refused (${err.code})` : err.message;
}
