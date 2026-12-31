// Live memory on the node: who is told of a change, which rule wakes which
// agent, and what became of it. livewriter.ts notes changes, livehub.ts holds
// the open connections, and this file decides, in the database only: a node
// that restarts goes on where it was.
//
// A change is handed out at most a moment after it was written, to the apps
// that may read it then, and is looked at once more when it is sent. An app
// that may not read a folder is told nothing about it, and its numbers have no
// gap: they are counted per app.
//
// A change can also belong to a rule of the owner. Changes that come close
// together become one wake. The node counts chains, daily ceilings and tries;
// the instruction it hands to the agent is a text it cannot read.

import {
  addWakeChange,
  cleanWakeScope,
  LIVE,
  liveStep,
  MAX_CHAIN_DEPTH,
  randomId,
  type ChainStop,
  type LiveEvent,
  type LiveResync,
  type WakeChange,
  type WakeDrop,
  type WakeKind,
  type WakeResult,
  type WakeScope,
  type WireWake,
} from "@sigil/core";
import { agentOf } from "./agents";
import { tx, type Db } from "./db";
import { newChain } from "./livewriter";
import { stoppedBy } from "./orgbudget";
import { accessIn, log as orgLog, need as orgNeed } from "./orgs";
import { HttpError, logRead, type AppAuth } from "./store";

type Row = Record<string, unknown>;
const str = (v: unknown) => (v == null ? null : String(v));
const iso = (at: number) => new Date(at).toISOString();
const dayOf = (at: number) => iso(at).slice(0, 10);
const DAY = 86_400_000;
/** Ended wakes stay listed for the owner this long. */
const KEEP_WAKES_DAYS = 30;
/** Edits that never pause wake an agent at least this often. */
const LONGEST_GATHERING = 600_000;
const BATCH = 500;
const WAITING = "('gathering', 'held', 'ready')";

interface RuleRow {
  id: string;
  userId: string;
  appId: string;
  scope: WakeScope;
  sealed: string;
  enabled: boolean;
  daily: number;
  quiet: number;
  createdAt: string;
  updatedAt: string;
}

function toRule(r: Row): RuleRow {
  const kind = r.source as WakeScope["source"]["kind"];
  return {
    id: String(r.id),
    userId: String(r.user_id),
    appId: String(r.app_id),
    scope: {
      source: kind === "org" ? { kind, id: String(r.source_id), orgId: String(r.org_id) } : { kind, id: String(r.source_id) },
      kinds: JSON.parse(String(r.kinds)) as WakeKind[],
      write: JSON.parse(String(r.writes)) as string[],
    },
    sealed: String(r.sealed),
    enabled: Number(r.enabled) === 1,
    daily: Number(r.daily),
    quiet: Number(r.quiet),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

// ---------------------------------------------------------------- what an app may be told

type Where = { place: string; owner: string; folderId: string | null; kind: string; to?: string | null };

function orgMember(db: Db, orgId: string, appId: string): { id: string } | null {
  const r = db.prepare("SELECT id FROM org_members WHERE org_id = ? AND app_id = ? AND kind = 'agent' AND removed_at IS NULL AND accepted_at IS NOT NULL").get(orgId, appId) as Row | undefined;
  return r ? { id: String(r.id) } : null;
}

/** Whether this app may read where the change happened, now. The same questions the read routes ask. */
function mayKnow(db: Db, app: AppAuth, w: Where): boolean {
  if (w.place === "agent") return true;
  const agent = agentOf(db, app.appId);
  if (agent && !(w.kind === "handoff" ? agent.rules.handoff : agent.rules.recall)) return false;
  if (w.place === "vault") {
    return (
      w.owner === app.userId &&
      !!db
        .prepare(
          `SELECT 1 FROM grants g WHERE g.app_id = ? AND g.user_id = ? AND g.folder_id = ?
           AND NOT EXISTS (SELECT 1 FROM protected_folders p WHERE p.user_id = g.user_id AND p.folder_id = g.folder_id)`,
        )
        .get(app.appId, app.userId, w.folderId)
    );
  }
  if (!agent) return false;
  if (w.place === "space") return !!db.prepare("SELECT 1 FROM space_members WHERE space_id = ? AND app_id = ? AND kind = 'agent'").get(w.owner, app.appId);
  const me = orgMember(db, w.owner, app.appId);
  if (!me || stoppedBy(db, w.owner, { id: me.id, appId: app.appId })) return false;
  if (w.kind === "handoff") return w.to === undefined || w.to === me.id;
  // A key row exists exactly for the members whose role may read the folder.
  return !!db.prepare("SELECT 1 FROM org_folder_keys WHERE folder_id = ? AND member_id = ?").get(w.folderId, me.id);
}

const whereOf = (userId: string, c: { place: string; orgId: string | null; folderId: string | null; kind: string }): Where => ({
  place: c.kind === "finished" ? "agent" : c.place,
  owner: c.place === "org" ? String(c.orgId) : c.place === "space" ? String(c.folderId) : userId,
  folderId: c.folderId,
  kind: c.kind,
});

/** What an app may write by its own rights, out of a rule's list. */
function writableOf(db: Db, app: AppAuth, ids: string[]): string[] {
  const agent = agentOf(db, app.appId);
  if (!agent) return [];
  return ids.filter((id) => {
    if (db.prepare("SELECT 1 FROM grants WHERE app_id = ? AND user_id = ? AND folder_id = ? AND mode = 'write'").get(app.appId, app.userId, id)) return true;
    const s = db.prepare("SELECT role FROM space_members WHERE space_id = ? AND app_id = ? AND kind = 'agent'").get(id, app.appId) as Row | undefined;
    if (s) return s.role !== "read";
    if (orgMember(db, id, app.appId)) return agent.rules.handoff;
    const f = db.prepare("SELECT org_id FROM org_folders WHERE id = ?").get(id) as Row | undefined;
    if (!f) return false;
    try {
      const me = orgNeed(db, String(f.org_id), { kind: "agent", auth: app });
      return accessIn(db, String(f.org_id), id, me).access === "write";
    } catch {
      return false;
    }
  });
}

// ---------------------------------------------------------------- handing changes out

const signal = (db: Db, appId: string) => db.prepare("INSERT OR IGNORE INTO live_signal (app_id) VALUES (?)").run(appId);

/** Whether anything waits to be handed out. Two lookups; it runs after every request. */
export function liveBusy(db: Db): boolean {
  return !!db.prepare("SELECT 1 FROM live_raw LIMIT 1").get() || !!db.prepare("SELECT 1 FROM live_signal LIMIT 1").get();
}

interface RawRow {
  place: string;
  owner: string;
  folderId: string | null;
  ref: string;
  kind: WakeKind;
  version: string | null;
  at: string;
  to: string | null;
  writer: string | null;
  chain: string | null;
  depth: number;
}

/** Hands out what the triggers noted: events for the apps that may read the place, wakes for the rules that wait for it. */
export function drainLive(db: Db, at = Date.now()): void {
  while (db.prepare("SELECT 1 FROM live_raw LIMIT 1").get()) {
    tx(db, () => {
      const rows = db.prepare("SELECT * FROM live_raw ORDER BY n LIMIT ?").all(BATCH) as Row[];
      const known = new Map<string, AppAuth[]>();
      for (const r of rows) {
        const c: RawRow = {
          place: String(r.place),
          owner: String(r.owner),
          folderId: str(r.folder_id),
          ref: String(r.ref),
          kind: r.kind as WakeKind,
          version: str(r.version),
          at: String(r.at),
          to: str(r.to_member),
          writer: str(r.writer),
          chain: str(r.chain),
          depth: Number(r.depth),
        };
        const key = [c.place, c.owner, c.folderId, c.kind === "handoff", c.to].join("/");
        if (!known.has(key)) known.set(key, audience(db, c));
        for (const app of known.get(key)!) {
          if (c.kind !== "finished" && app.appId !== c.writer) append(db, app, c);
          for (const rule of rulesFor(db, app, c)) wakeFor(db, rule, c, at);
        }
      }
      const last = rows.at(-1);
      if (last) db.prepare("DELETE FROM live_raw WHERE n <= ?").run(Number(last.n));
    });
  }
}

/** The live apps that may read where this happened. A paused app hears nothing. */
function audience(db: Db, c: RawRow): AppAuth[] {
  const rows = (
    c.place === "space"
      ? db.prepare("SELECT l.app_id, l.user_id FROM live_apps l JOIN space_members m ON m.app_id = l.app_id JOIN apps a ON a.id = l.app_id WHERE m.space_id = ? AND a.revoked_at IS NULL AND a.paused_at IS NULL").all(c.owner)
      : c.place === "org"
        ? db.prepare("SELECT l.app_id, l.user_id FROM live_apps l JOIN org_members m ON m.app_id = l.app_id JOIN apps a ON a.id = l.app_id WHERE m.org_id = ? AND m.removed_at IS NULL AND a.revoked_at IS NULL AND a.paused_at IS NULL").all(c.owner)
        : db.prepare("SELECT l.app_id, l.user_id FROM live_apps l JOIN apps a ON a.id = l.app_id WHERE l.user_id = ? AND a.revoked_at IS NULL AND a.paused_at IS NULL").all(c.owner)
  ) as Row[];
  const where: Where = { place: c.place, owner: c.owner, folderId: c.folderId, kind: c.kind, to: c.to };
  return rows.map((r) => ({ appId: String(r.app_id), userId: String(r.user_id) })).filter((a) => mayKnow(db, a, where));
}

/** Writes one event to an app's queue. An app nobody ever listened for has none; a queue past its bound loses its oldest, and remembers that it did. */
function append(db: Db, app: AppAuth, c: RawRow): void {
  const l = db.prepare("SELECT seq, floor FROM live_apps WHERE app_id = ? AND changes = 1").get(app.appId) as Row | undefined;
  if (!l || !db.prepare("SELECT 1 FROM live_subs WHERE app_id = ? LIMIT 1").get(app.appId)) return;
  const seq = Number(l.seq) + 1;
  const floor = Math.max(Number(l.floor), seq - LIVE.keepEvents);
  db.prepare("INSERT INTO live_events (app_id, seq, id, kind, place, org_id, folder_id, ref, version, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    app.appId,
    seq,
    randomId(),
    c.kind,
    c.place,
    c.place === "org" ? c.owner : null,
    c.folderId,
    c.ref,
    c.version,
    c.at,
  );
  db.prepare("UPDATE live_apps SET seq = ?, floor = ? WHERE app_id = ?").run(seq, floor, app.appId);
  if (floor > Number(l.floor)) db.prepare("DELETE FROM live_events WHERE app_id = ? AND seq <= ?").run(app.appId, floor);
  signal(db, app.appId);
}

// ---------------------------------------------------------------- rules and wakes

function rulesFor(db: Db, app: AppAuth, c: RawRow): RuleRow[] {
  const [source, id] = c.kind === "finished" ? ["agent", c.writer] : c.place === "org" ? (c.kind === "handoff" ? ["tasks", c.owner] : ["org", c.folderId]) : [c.place === "space" ? "space" : "folder", c.folderId];
  return (db.prepare("SELECT * FROM live_rules WHERE source = ? AND source_id = ? AND app_id = ? AND enabled = 1 ORDER BY created_at, id").all(source, id, app.appId) as Row[]).map(toRule).filter((r) => r.scope.kinds.includes(c.kind));
}

function line(db: Db, w: { appId: string; userId: string }, step: Parameters<typeof liveStep>[0], count = 1): void {
  logRead(db, { appId: w.appId, userId: w.userId }, "handoff", liveStep(step), count);
}

function wakeFor(db: Db, rule: RuleRow, c: RawRow, at: number): void {
  const change: WakeChange = {
    kind: c.kind,
    place: c.place === "space" || c.place === "org" ? c.place : "vault",
    orgId: c.place === "org" ? c.owner : null,
    folderId: c.folderId,
    memoryId: c.ref,
    version: c.version,
    at: c.at,
  };
  if (c.writer === rule.appId) {
    // Its own writing. Inside a chain this is a chain that ends here, and the log says so.
    if (c.chain) stopChain(db, rule, change, c.chain, c.depth, "own", at);
    return;
  }
  const waiting = (
    c.chain
      ? db.prepare(`SELECT * FROM live_wakes WHERE rule_id = ? AND chain = ? AND state IN ${WAITING} LIMIT 1`).get(rule.id, c.chain)
      : db.prepare(`SELECT * FROM live_wakes WHERE rule_id = ? AND fresh = 1 AND state IN ${WAITING} LIMIT 1`).get(rule.id)
  ) as Row | undefined;
  if (waiting) {
    const { list, dropped } = addWakeChange(JSON.parse(String(waiting.changes)) as WakeChange[], change);
    const due = Math.min(at + rule.quiet * 1000, Number(waiting.first_at) + Math.max(LONGEST_GATHERING, rule.quiet * 1000));
    db.prepare("UPDATE live_wakes SET changes = ?, more = MAX(more, ?), due_at = CASE state WHEN 'gathering' THEN ? ELSE due_at END, depth = MAX(depth, ?) WHERE id = ?").run(JSON.stringify(list), dropped ? 1 : 0, due, c.depth + 1, String(waiting.id));
    return;
  }
  if (c.chain) {
    if (db.prepare("SELECT 1 FROM live_wakes WHERE rule_id = ? AND chain = ? AND state != 'stopped' LIMIT 1").get(rule.id, c.chain)) return stopChain(db, rule, change, c.chain, c.depth, "twice", at);
    if (c.depth + 1 > MAX_CHAIN_DEPTH) return stopChain(db, rule, change, c.chain, c.depth, "depth", at);
  }
  const quiet = c.kind === "finished" ? 0 : rule.quiet * 1000;
  db.prepare("INSERT INTO live_wakes (id, rule_id, app_id, user_id, chain, fresh, depth, state, changes, first_at, due_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'gathering', ?, ?, ?)").run(
    randomId(),
    rule.id,
    rule.appId,
    rule.userId,
    c.chain ?? newChain(),
    c.chain ? 0 : 1,
    c.depth + 1,
    JSON.stringify([change]),
    at,
    at + quiet,
  );
  const n = Number((db.prepare(`SELECT COUNT(*) AS n FROM live_wakes WHERE app_id = ? AND state IN ${WAITING}`).get(rule.appId) as Row).n);
  if (n > LIVE.wakesWaiting) {
    const oldest = db.prepare(`SELECT * FROM live_wakes WHERE app_id = ? AND state IN ${WAITING} ORDER BY first_at, rowid LIMIT 1`).get(rule.appId) as Row;
    dropWake(db, oldest, "many", at);
  }
}

/** Notes that a chain was stopped: once for each rule and reason, however many changes would have gone on. */
function stopChain(db: Db, rule: RuleRow, change: WakeChange, chain: string, depth: number, why: ChainStop, at: number): void {
  if (db.prepare("SELECT 1 FROM live_wakes WHERE rule_id = ? AND chain = ? AND state = 'stopped' AND why = ?").get(rule.id, chain, why)) return;
  const id = randomId();
  db.prepare("INSERT INTO live_wakes (id, rule_id, app_id, user_id, chain, fresh, depth, state, changes, first_at, due_at, ended_at, why) VALUES (?, ?, ?, ?, ?, 0, ?, 'stopped', ?, ?, ?, ?, ?)").run(id, rule.id, rule.appId, rule.userId, chain, depth + 1, JSON.stringify([change]), at, at, at, why);
  line(db, rule, { step: "stopped", why, ref: id });
}

/** Lets a wake go. When it waited too long or too many waited, the agent is told that it missed one. */
function dropWake(db: Db, w: Row, why: WakeDrop, at: number): void {
  db.prepare("UPDATE live_wakes SET state = 'dropped', why = ?, ended_at = ?, until = NULL WHERE id = ?").run(why, at, String(w.id));
  line(db, { appId: String(w.app_id), userId: String(w.user_id) }, { step: "dropped", why, ref: String(w.id) });
  if (why !== "old" && why !== "many" && why !== "tries") return;
  db.prepare("UPDATE live_apps SET missed = missed + 1 WHERE app_id = ?").run(String(w.app_id));
  db.prepare("UPDATE live_subs SET resync_to = COALESCE(resync_to, acked) WHERE app_id = ?").run(String(w.app_id));
  signal(db, String(w.app_id));
}

// A chain goes on when the agent before it is done, so everything that agent wrote in one run is one wake.
const NOT_HELD_BACK = "NOT EXISTS (SELECT 1 FROM live_wakes c WHERE c.chain = g.chain AND c.depth = g.depth - 1 AND c.state = 'running' AND c.until > ?)";

/** Moves every wake whose time has come: quiet time over, ceiling of a new day, a run that never reported back, a wait that was too long. */
export function ripen(db: Db, at = Date.now()): void {
  const today = dayOf(at);
  const due = () =>
    db
      .prepare(
        `SELECT g.* FROM live_wakes g WHERE (g.state = 'gathering' AND g.due_at <= ? AND ${NOT_HELD_BACK})
           OR (g.state = 'held' AND (SELECT COUNT(*) FROM live_wakes d WHERE d.rule_id = g.rule_id AND d.day = ?) < (SELECT daily FROM live_rules r WHERE r.id = g.rule_id))
           OR (g.state = 'running' AND g.until <= ?) OR (g.state IN ${WAITING} AND g.first_at <= ?)
         ORDER BY g.first_at, g.rowid LIMIT ?`,
      )
      .all(at, at, today, at, at - LIVE.keepDays * DAY, BATCH) as Row[];
  if (!due().length) return;
  tx(db, () => {
    for (const w of due()) {
      const app = { appId: String(w.app_id), userId: String(w.user_id) };
      if (w.state === "running") {
        if (Number(w.attempts) >= LIVE.attempts) dropWake(db, w, "tries", at);
        else db.prepare("UPDATE live_wakes SET state = 'ready', until = NULL WHERE id = ?").run(String(w.id));
        signal(db, app.appId);
        continue;
      }
      if (Number(w.first_at) <= at - LIVE.keepDays * DAY) {
        dropWake(db, w, "old", at);
        continue;
      }
      const rule = db.prepare("SELECT daily FROM live_rules WHERE id = ?").get(String(w.rule_id)) as Row | undefined;
      if (!rule) {
        dropWake(db, w, "off", at);
        continue;
      }
      const used = Number((db.prepare("SELECT COUNT(*) AS n FROM live_wakes WHERE rule_id = ? AND day = ?").get(String(w.rule_id), today) as Row).n);
      if (used >= Number(rule.daily)) {
        if (w.state === "gathering") {
          db.prepare("UPDATE live_wakes SET state = 'held' WHERE id = ?").run(String(w.id));
          line(db, app, { step: "held", ref: String(w.id) });
        }
        continue;
      }
      db.prepare("UPDATE live_wakes SET state = 'ready', day = ? WHERE id = ?").run(today, String(w.id));
      signal(db, app.appId);
    }
  });
}

/** When ripen has something to do next, or null. */
export function nextRipe(db: Db, at = Date.now()): number | null {
  const r = db
    .prepare(
      `SELECT (SELECT MIN(g.due_at) FROM live_wakes g WHERE g.state = 'gathering' AND ${NOT_HELD_BACK}) AS due,
              (SELECT MIN(until) FROM live_wakes WHERE state = 'running') AS until,
              EXISTS (SELECT 1 FROM live_wakes WHERE state = 'held') AS held`,
    )
    .get(at) as Row;
  const times = [r.due, r.until].filter((v) => v != null).map(Number);
  if (Number(r.held)) times.push((Math.floor(at / DAY) + 1) * DAY);
  return times.length ? Math.min(...times) : null;
}

/** Old rows out: events past their days, wakes that ended long ago. Runs with the hourly upkeep. */
export function tidyLive(db: Db, at = Date.now()): void {
  tx(db, () => {
    const old = db.prepare("SELECT app_id, MAX(seq) AS seq FROM live_events WHERE at < ? GROUP BY app_id").all(iso(at - LIVE.keepDays * DAY)) as Row[];
    for (const o of old) {
      db.prepare("DELETE FROM live_events WHERE app_id = ? AND seq <= ?").run(String(o.app_id), Number(o.seq));
      db.prepare("UPDATE live_apps SET floor = MAX(floor, ?) WHERE app_id = ?").run(Number(o.seq), String(o.app_id));
      signal(db, String(o.app_id));
    }
    db.prepare("DELETE FROM live_wakes WHERE state IN ('done', 'failed', 'dropped', 'stopped') AND first_at < ? AND counts_until < ?").run(at - KEEP_WAKES_DAYS * DAY, at);
  });
}

// ---------------------------------------------------------------- the agent's or app's side

/** The app's own row, or the reason it is not live. */
export function assertLive(db: Db, auth: AppAuth): { seq: number; floor: number; changes: boolean; missed: number } {
  const r = db.prepare("SELECT seq, floor, changes, missed FROM live_apps WHERE app_id = ?").get(auth.appId) as Row | undefined;
  if (!r) throw new HttpError(403, "The owner has not let this app be told of changes. They can turn it on in their vault.", "live_off");
  return { seq: Number(r.seq), floor: Number(r.floor), changes: Number(r.changes) === 1, missed: Number(r.missed) };
}

/**
 * Opens a subscriber's place, or makes it: a new one begins now. Where an app
 * was told things before, a new subscriber is told to list first, because
 * nothing says it was not here before.
 */
export function openSub(db: Db, auth: AppAuth, name: string, at = Date.now()): { cursor: number; changes: boolean } {
  return tx(db, () => {
    const app = assertLive(db, auth);
    const s = db.prepare("SELECT acked FROM live_subs WHERE app_id = ? AND name = ?").get(auth.appId, name) as Row | undefined;
    if (s) {
      db.prepare("UPDATE live_subs SET seen_at = ? WHERE app_id = ? AND name = ?").run(at, auth.appId, name);
      return { cursor: Number(s.acked), changes: app.changes };
    }
    const n = Number((db.prepare("SELECT COUNT(*) AS n FROM live_subs WHERE app_id = ?").get(auth.appId) as Row).n);
    // The one heard from longest ago makes room. If it comes back it is new here, and is told to list again.
    if (n >= LIVE.subscribers) db.prepare("DELETE FROM live_subs WHERE app_id = ? AND name = (SELECT name FROM live_subs WHERE app_id = ? ORDER BY seen_at, name LIMIT 1)").run(auth.appId, auth.appId);
    const behind = app.seq > 0 || app.missed > 0;
    db.prepare("INSERT INTO live_subs (app_id, name, acked, told, resync_to, seen_at) VALUES (?, ?, 0, ?, ?, ?)").run(auth.appId, name, app.seq, behind ? app.seq : null, at);
    return { cursor: 0, changes: app.changes };
  });
}

/**
 * The next events after a place, as many as one message carries, and what the
 * subscriber must be told it missed first. owed stays the same until the
 * subscriber says it listed again, so a connection tells it once. What the app
 * may no longer read is left out.
 */
export function nextEvents(db: Db, auth: AppAuth, name: string, cursor: number, limit = 100): { events: LiveEvent[]; cursor: number; owed: { key: string; resync: LiveResync } | null } {
  const app = assertLive(db, auth);
  const s = db.prepare("SELECT resync_to, told FROM live_subs WHERE app_id = ? AND name = ?").get(auth.appId, name) as Row | undefined;
  const to = s?.resync_to == null ? null : Number(s.resync_to);
  const from = Math.max(cursor, app.floor, to ?? 0);
  const owed = to !== null || app.floor > cursor ? { key: `${from === cursor ? to : from}/${app.missed}`, resync: { after: Math.min(cursor, from), upTo: from, wakes: app.missed } } : null;
  const rows = db.prepare("SELECT * FROM live_events WHERE app_id = ? AND seq > ? ORDER BY seq LIMIT ?").all(auth.appId, from, limit) as Row[];
  const events = rows
    .map((r) => ({
      id: String(r.id),
      seq: Number(r.seq),
      kind: r.kind as LiveEvent["kind"],
      place: r.place as LiveEvent["place"],
      orgId: str(r.org_id),
      folderId: str(r.folder_id),
      memoryId: String(r.ref),
      version: str(r.version),
      at: String(r.at),
    }))
    .filter((e) => mayKnow(db, auth, whereOf(auth.userId, e)));
  const fresh = events.filter((e) => e.seq > Number(s?.told ?? 0));
  if (fresh.length) {
    tx(db, () => {
      db.prepare("UPDATE live_subs SET told = ? WHERE app_id = ? AND name = ?").run(fresh.at(-1)!.seq, auth.appId, name);
      line(db, auth, { step: "told", seq: fresh.at(-1)!.seq }, fresh.length);
      const places = new Map<string, number>();
      for (const e of fresh) if (e.place === "org") places.set(`${e.orgId}/${e.folderId ?? ""}`, (places.get(`${e.orgId}/${e.folderId ?? ""}`) ?? 0) + 1);
      for (const [key, count] of places) {
        const [orgId, folderId] = key.split("/");
        const me = orgMember(db, orgId, auth.appId);
        if (me) orgLog(db, orgId, { id: me.id, kind: "agent" }, "told", { folderId: folderId || null, count });
      }
    });
  }
  return { events, cursor: rows.length ? Number(rows.at(-1)!.seq) : from, owed };
}

/**
 * The subscriber has everything up to seq. Saying it twice changes nothing; a
 * number never given out counts as the last one that was. listed: it was told
 * that it missed something, and has listed again.
 */
export function ackLive(db: Db, auth: AppAuth, name: string, seq: number, listed = false, at = Date.now()): number {
  return tx(db, () => {
    const app = assertLive(db, auth);
    const s = db.prepare("SELECT acked, resync_to FROM live_subs WHERE app_id = ? AND name = ?").get(auth.appId, name) as Row | undefined;
    if (!s) throw new HttpError(404, "No subscriber with this name. Open the connection first.", "no_subscriber");
    const acked = Math.max(Number(s.acked), Math.min(seq, app.seq));
    db.prepare("UPDATE live_subs SET acked = ?, seen_at = ? WHERE app_id = ? AND name = ?").run(acked, at, auth.appId, name);
    if (listed && s.resync_to != null && acked >= Number(s.resync_to)) {
      db.prepare("UPDATE live_subs SET resync_to = NULL WHERE app_id = ? AND name = ?").run(auth.appId, name);
      if (!db.prepare("SELECT 1 FROM live_subs WHERE app_id = ? AND resync_to IS NOT NULL").get(auth.appId)) db.prepare("UPDATE live_apps SET missed = 0 WHERE app_id = ?").run(auth.appId);
    }
    db.prepare("DELETE FROM live_events WHERE app_id = ? AND seq <= (SELECT MIN(acked) FROM live_subs WHERE app_id = ?)").run(auth.appId, auth.appId);
    return acked;
  });
}

/** The wake this agent can take now: the oldest that is ready, when it works on none. */
export function readyWake(db: Db, appId: string, at = Date.now()): string | null {
  if (db.prepare("SELECT 1 FROM live_wakes WHERE app_id = ? AND state = 'running' AND until > ?").get(appId, at)) return null;
  const r = db.prepare("SELECT id FROM live_wakes WHERE app_id = ? AND state = 'ready' ORDER BY first_at, rowid LIMIT 1").get(appId) as Row | undefined;
  return r ? String(r.id) : null;
}

/** Agents with a wake to take, for the reminder with each heartbeat. */
export function readyApps(db: Db): string[] {
  return (db.prepare("SELECT DISTINCT app_id FROM live_wakes WHERE state = 'ready'").all() as Row[]).map((r) => String(r.app_id));
}

const stillThere = (db: Db, userId: string, c: WakeChange): boolean => {
  if (c.kind === "deleted" || c.kind === "finished") return true;
  if (c.kind === "handoff") return !!(c.place === "org" ? db.prepare("SELECT 1 FROM org_handoffs WHERE id = ? AND state = 'waiting'").get(c.memoryId) : db.prepare("SELECT 1 FROM handoffs WHERE id = ?").get(c.memoryId));
  if (c.place === "vault") return !!db.prepare("SELECT 1 FROM memories WHERE user_id = ? AND id = ? AND folder_id = ?").get(userId, c.memoryId, c.folderId);
  if (c.place === "space") return !!db.prepare("SELECT 1 FROM space_memories WHERE id = ? AND space_id = ?").get(c.memoryId, c.folderId);
  return !!db.prepare("SELECT 1 FROM org_memories WHERE id = ? AND folder_id = ?").get(c.memoryId, c.folderId);
};

/**
 * An agent takes a wake, for a time after which the node gives it out again.
 * One at a time for each agent. What it may no longer read, and what is gone,
 * is not in the list; when nothing is left there is no wake.
 */
export function startWake(db: Db, auth: AppAuth, id: string, seconds: number, at = Date.now()): WireWake & { writes: string[] } {
  const gone = () => new HttpError(404, "This wake is over, or was never this agent's.", "wake_gone");
  const out = tx(db, () => {
    const w = db.prepare("SELECT * FROM live_wakes WHERE id = ? AND app_id = ?").get(id, auth.appId) as Row | undefined;
    if (!w || (w.state !== "ready" && w.state !== "running")) throw gone();
    if (db.prepare("SELECT 1 FROM live_wakes WHERE app_id = ? AND state = 'running' AND until > ?").get(auth.appId, at)) throw new HttpError(409, "This agent works on a wake already. One at a time.", "wake_busy");
    if (w.state === "running") throw gone(); // its time is over; ripen gives it out again
    const r = db.prepare("SELECT * FROM live_rules WHERE id = ? AND enabled = 1").get(String(w.rule_id)) as Row | undefined;
    if (!r) throw gone();
    const rule = toRule(r);
    const changes = (JSON.parse(String(w.changes)) as WakeChange[]).filter((c) => mayKnow(db, auth, whereOf(auth.userId, c)) && stillThere(db, auth.userId, c));
    if (!changes.length) {
      dropWake(db, w, "nothing", at);
      return null;
    }
    const until = at + seconds * 1000;
    const writes = writableOf(db, auth, rule.scope.write);
    db.prepare("UPDATE live_wakes SET state = 'running', started_at = ?, until = ?, counts_until = ?, attempts = attempts + 1, writes = ? WHERE id = ?").run(at, until, until + LIVE.chainMinutes * 60_000, JSON.stringify(writes), id);
    line(db, auth, { step: "woke", depth: Number(w.depth), ref: id }, changes.length);
    const s = rule.scope.source;
    const orgId = s.kind === "org" ? s.orgId! : s.kind === "tasks" ? s.id : null;
    const me = orgId ? orgMember(db, orgId, auth.appId) : null;
    if (orgId && me) orgLog(db, orgId, { id: me.id, kind: "agent" }, "woken", { folderId: s.kind === "org" ? s.id : null, subject: id, count: changes.length });
    return { id, ruleId: rule.id, scope: rule.scope, sealed: rule.sealed, chain: String(w.chain), depth: Number(w.depth), changes, more: Number(w.more) === 1, until: iso(until), writes };
  });
  if (!out) throw gone();
  return out;
}

/** The agent says how its run ended. What waited for it goes on at once. */
export function finishWake(db: Db, auth: AppAuth, id: string, result: WakeResult, at = Date.now()): void {
  tx(db, () => {
    const w = db.prepare("SELECT * FROM live_wakes WHERE id = ? AND app_id = ? AND state = 'running'").get(id, auth.appId) as Row | undefined;
    if (!w) throw new HttpError(409, "This wake is not running. Its time may have run out.", "wake_over");
    db.prepare("UPDATE live_wakes SET state = ?, until = NULL, counts_until = ?, ended_at = ? WHERE id = ?").run(result === "released" ? "ready" : result, at + LIVE.chainMinutes * 60_000, result === "released" ? null : at, id);
    if (result === "released" && Number(w.attempts) >= LIVE.attempts) dropWake(db, w, "tries", at);
    else if (result !== "released") line(db, auth, { step: result, ref: id });
    if (result === "done") {
      db.prepare("INSERT INTO live_raw (place, owner, folder_id, ref, kind, version, at, writer, chain, depth) VALUES ('agent', ?, NULL, ?, 'finished', NULL, ?, ?, ?, ?)").run(auth.userId, id, iso(at), auth.appId, String(w.chain), Number(w.depth));
    }
    db.prepare("UPDATE live_wakes SET due_at = MIN(due_at, ?) WHERE chain = ? AND depth = ? AND state = 'gathering'").run(at, String(w.chain), Number(w.depth) + 1);
    signal(db, auth.appId);
  });
}

// ---------------------------------------------------------------- the owner's side

function ownApp(db: Db, userId: string, appId: string): Row {
  const r = db.prepare("SELECT * FROM apps WHERE id = ? AND user_id = ?").get(appId, userId) as Row | undefined;
  if (!r) throw new HttpError(404, "That app was not found.");
  if (r.revoked_at) throw new HttpError(400, "This app was revoked.");
  return r;
}

/** An app stays live while its owner lets it hear of changes or a rule can wake it. After that nothing about it is kept. */
function settle(db: Db, appId: string): void {
  const r = db.prepare("SELECT changes, EXISTS (SELECT 1 FROM live_rules WHERE app_id = live_apps.app_id) AS rules FROM live_apps WHERE app_id = ?").get(appId) as Row | undefined;
  if (!r || Number(r.changes) || Number(r.rules)) return;
  for (const t of ["live_events", "live_subs", "live_apps"]) db.prepare(`DELETE FROM ${t} WHERE app_id = ?`).run(appId);
  signal(db, appId);
}

const enrol = (db: Db, userId: string, appId: string) => db.prepare("INSERT OR IGNORE INTO live_apps (app_id, user_id) VALUES (?, ?)").run(appId, userId);

/** The owner's yes, or its end, for one app or agent to be told of changes in what it may read. */
export function setChanges(db: Db, userId: string, appId: string, on: boolean): void {
  tx(db, () => {
    ownApp(db, userId, appId);
    if (on) enrol(db, userId, appId);
    const was = db.prepare("SELECT changes, seq FROM live_apps WHERE app_id = ?").get(appId) as Row | undefined;
    if (!was || Number(was.changes) === (on ? 1 : 0)) return;
    db.prepare("UPDATE live_apps SET changes = ? WHERE app_id = ?").run(on ? 1 : 0, appId);
    db.prepare("DELETE FROM live_events WHERE app_id = ?").run(appId);
    // Between off and on it heard nothing: a subscriber from before lists again.
    db.prepare("UPDATE live_subs SET resync_to = ? WHERE app_id = ?").run(Number(was.seq), appId);
    settle(db, appId);
    signal(db, appId);
  });
}

/** Stops an app or agent, or lets it go on. Stopped, its key opens nothing, its connections close and what waited for it is let go. */
export function pauseApp(db: Db, userId: string, appId: string, paused: boolean, at = Date.now()): void {
  tx(db, () => {
    const a = ownApp(db, userId, appId);
    if (!!a.paused_at === paused) return;
    db.prepare("UPDATE apps SET paused_at = ? WHERE id = ?").run(paused ? iso(at) : null, appId);
    if (paused) {
      for (const w of db.prepare(`SELECT * FROM live_wakes WHERE app_id = ? AND state IN ('gathering', 'held', 'ready', 'running')`).all(appId) as Row[]) dropWake(db, w, "paused", at);
      db.prepare("DELETE FROM live_events WHERE app_id = ?").run(appId);
      db.prepare("UPDATE live_subs SET resync_to = (SELECT seq FROM live_apps WHERE app_id = live_subs.app_id) WHERE app_id = ?").run(appId);
    }
    line(db, { appId, userId }, { step: paused ? "paused" : "resumed" });
    signal(db, appId);
  });
}

export function isPaused(db: Db, appId: string): boolean {
  return (db.prepare("SELECT paused_at FROM apps WHERE id = ?").get(appId) as Row | undefined)?.paused_at != null;
}

/** An agent was paused or resumed in an organisation: what waited there is let go, and it is told that it missed something. Call it inside the transaction. */
export function orgPauseLive(db: Db, orgId: string, appId: string, at = Date.now()): void {
  if (!db.prepare("SELECT 1 FROM live_apps WHERE app_id = ?").get(appId)) return;
  for (const w of db.prepare(`SELECT w.* FROM live_wakes w JOIN live_rules r ON r.id = w.rule_id WHERE w.app_id = ? AND w.state IN ${WAITING} AND (r.org_id = ? OR (r.source = 'tasks' AND r.source_id = ?))`).all(appId, orgId, orgId) as Row[]) dropWake(db, w, "paused", at);
  db.prepare("DELETE FROM live_events WHERE app_id = ? AND org_id = ?").run(appId, orgId);
  db.prepare("UPDATE live_subs SET resync_to = (SELECT seq FROM live_apps WHERE app_id = live_subs.app_id) WHERE app_id = ?").run(appId);
  signal(db, appId);
}

export interface RuleInput {
  id: string;
  appId: string;
  scope: unknown;
  sealed: string;
  enabled: boolean;
  daily: number;
  quiet: number;
}

/** Makes or changes a rule. Only the owner's own session gets here: no app key can. */
export function saveRule(db: Db, userId: string, input: RuleInput, at = Date.now()): void {
  let scope: WakeScope;
  try {
    scope = cleanWakeScope(input.scope);
  } catch (err) {
    throw new HttpError(400, (err as Error).message, "invalid");
  }
  tx(db, () => {
    ownApp(db, userId, input.appId);
    const auth = { appId: input.appId, userId };
    if (!agentOf(db, input.appId)) throw new HttpError(400, "A rule wakes an agent. Apps that are not agents can be told of changes instead.", "not_agent");
    const s = scope.source;
    if (s.kind === "agent") {
      if (s.id === input.appId) throw new HttpError(400, "An agent is not woken by itself.", "invalid");
      if (agentOf(db, s.id)?.userId !== userId) throw new HttpError(404, "That agent was not found.");
    } else {
      const where: Where =
        s.kind === "folder" ? { place: "vault", owner: userId, folderId: s.id, kind: "changed" } : s.kind === "space" ? { place: "space", owner: s.id, folderId: s.id, kind: "changed" } : s.kind === "org" ? { place: "org", owner: s.orgId!, folderId: s.id, kind: "changed" } : { place: "org", owner: s.id, folderId: null, kind: "handoff" };
      const orgPaused = s.kind === "org" || s.kind === "tasks" ? orgMember(db, where.owner, input.appId) : null;
      if (!mayKnow(db, auth, where) && !(orgPaused && stoppedBy(db, where.owner, { id: orgPaused.id, appId: input.appId }))) throw new HttpError(400, "This agent may not read that, so a change there cannot wake it. Protected folders wake no one.", "not_readable");
    }
    if (writableOf(db, auth, scope.write).length !== scope.write.length) throw new HttpError(400, "A rule cannot let an agent write where it may not write already.", "too_wide");
    const old = db.prepare("SELECT * FROM live_rules WHERE id = ?").get(input.id) as Row | undefined;
    if (old && (String(old.user_id) !== userId || String(old.app_id) !== input.appId)) throw new HttpError(409, "A rule with this id already exists.");
    if (!old && Number((db.prepare("SELECT COUNT(*) AS n FROM live_rules WHERE user_id = ?").get(userId) as Row).n) >= LIVE.rules) throw new HttpError(400, `A vault keeps up to ${LIVE.rules} rules.`, "too_many");
    const orgId = s.kind === "org" ? s.orgId! : s.kind === "tasks" ? s.id : null;
    db.prepare(
      `INSERT INTO live_rules (id, user_id, app_id, source, source_id, org_id, kinds, writes, sealed, enabled, daily, quiet, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET source = excluded.source, source_id = excluded.source_id, org_id = excluded.org_id, kinds = excluded.kinds, writes = excluded.writes, sealed = excluded.sealed,
         enabled = excluded.enabled, daily = excluded.daily, quiet = excluded.quiet, updated_at = excluded.updated_at`,
    ).run(input.id, userId, input.appId, s.kind, s.id, orgId, JSON.stringify(scope.kinds), JSON.stringify(scope.write), input.sealed, input.enabled ? 1 : 0, input.daily, input.quiet, iso(at), iso(at));
    enrol(db, userId, input.appId);
    // What waited for the rule as it was is let go when it is turned off or waits for something else now.
    if (old && (!input.enabled || String(old.source) !== s.kind || String(old.source_id) !== s.id)) {
      for (const w of db.prepare(`SELECT * FROM live_wakes WHERE rule_id = ? AND state IN ${WAITING}`).all(input.id) as Row[]) dropWake(db, w, "off", at);
    }
    signal(db, input.appId);
  });
}

export function deleteRule(db: Db, userId: string, id: string, at = Date.now()): void {
  tx(db, () => {
    const r = db.prepare("SELECT app_id FROM live_rules WHERE id = ? AND user_id = ?").get(id, userId) as Row | undefined;
    if (!r) throw new HttpError(404, "That rule was not found.");
    for (const w of db.prepare(`SELECT * FROM live_wakes WHERE rule_id = ? AND state IN ${WAITING}`).all(id) as Row[]) dropWake(db, w, "off", at);
    db.prepare("DELETE FROM live_rules WHERE id = ?").run(id);
    settle(db, String(r.app_id));
  });
}

/** What the owner sees: which apps are live, the rules with today's count, and the last wakes and stopped chains. */
export function liveView(db: Db, userId: string, online: (appId: string) => number, at = Date.now()) {
  const today = dayOf(at);
  const apps = (db.prepare("SELECT a.id, a.paused_at, l.changes, (SELECT MAX(seen_at) FROM live_subs s WHERE s.app_id = a.id) AS seen FROM apps a LEFT JOIN live_apps l ON l.app_id = a.id WHERE a.user_id = ? AND a.revoked_at IS NULL ORDER BY a.created_at").all(userId) as Row[]).map((r) => ({
    appId: String(r.id),
    changes: Number(r.changes ?? 0) === 1,
    pausedAt: str(r.paused_at),
    connections: online(String(r.id)),
    seenAt: r.seen == null ? null : iso(Number(r.seen)),
  }));
  const rules = (db.prepare("SELECT * FROM live_rules WHERE user_id = ? ORDER BY created_at, id").all(userId) as Row[]).map(toRule).map(({ userId: _, ...r }) => ({
    ...r,
    today: Number((db.prepare("SELECT COUNT(*) AS n FROM live_wakes WHERE rule_id = ? AND day = ?").get(r.id, today) as Row).n),
  }));
  const wakes = (db.prepare("SELECT * FROM live_wakes WHERE user_id = ? ORDER BY first_at DESC, rowid DESC LIMIT 60").all(userId) as Row[]).map((w) => ({
    id: String(w.id),
    ruleId: String(w.rule_id),
    appId: String(w.app_id),
    chain: String(w.chain),
    depth: Number(w.depth),
    state: String(w.state),
    why: str(w.why),
    changes: (JSON.parse(String(w.changes)) as WakeChange[]).length,
    more: Number(w.more) === 1,
    firstAt: iso(Number(w.first_at)),
    startedAt: w.started_at == null ? null : iso(Number(w.started_at)),
    endedAt: w.ended_at == null ? null : iso(Number(w.ended_at)),
  }));
  return { apps, rules, wakes };
}

