// Live memory, the part every write goes through: the tables, the triggers
// that note a change, whose write it is, and the limit on what an agent may
// write while it works on a wake. It imports nothing but the database, so the
// modules that write memories can use it; the rest is in live.ts.
//
// The triggers note that something changed, where, and never what: a memory's
// id and folder. They note nothing at all when no agent or app of that vault,
// space or organisation is live, so a vault that does not use this pays one
// indexed lookup per write. A new key for a space or folder writes every
// memory again without a new version, and is no change.

import { randomId } from "@sigil/core";
import type { Db } from "./db";
import { HttpError } from "./store";

type Row = Record<string, unknown>;

export function trackLive(db: Db): void {
  const at = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
  db.exec(`
-- An app that is live: its owner lets it be told of changes, or a rule can wake it. seq is the number of its last event.
CREATE TABLE IF NOT EXISTS live_apps (
  app_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  changes INTEGER NOT NULL DEFAULT 0,
  seq INTEGER NOT NULL DEFAULT 0,
  -- Events up to here are not kept any more. A subscriber behind it is told to list again.
  floor INTEGER NOT NULL DEFAULT 0,
  missed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS live_apps_by_user ON live_apps (user_id);
-- How far each subscriber of an app got.
CREATE TABLE IF NOT EXISTS live_subs (
  app_id TEXT NOT NULL,
  name TEXT NOT NULL,
  acked INTEGER NOT NULL,
  told INTEGER NOT NULL DEFAULT 0,
  -- Set when the subscriber missed something: it lists again up to here, and says so.
  resync_to INTEGER,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (app_id, name)
);
CREATE TABLE IF NOT EXISTS live_events (
  app_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  id TEXT NOT NULL,
  kind TEXT NOT NULL,
  place TEXT NOT NULL,
  org_id TEXT,
  folder_id TEXT,
  ref TEXT NOT NULL,
  version TEXT,
  at TEXT NOT NULL,
  PRIMARY KEY (app_id, seq)
) WITHOUT ROWID;
-- Changes noted by the triggers below, in the transaction that made them, until they are handed out.
CREATE TABLE IF NOT EXISTS live_raw (
  n INTEGER PRIMARY KEY,
  place TEXT NOT NULL,
  -- The vault, space or organisation it happened in.
  owner TEXT NOT NULL,
  folder_id TEXT,
  ref TEXT NOT NULL,
  kind TEXT NOT NULL,
  version TEXT,
  at TEXT NOT NULL,
  -- For a task: the member it was handed to.
  to_member TEXT,
  writer TEXT,
  chain TEXT,
  depth INTEGER NOT NULL DEFAULT 0
);
-- Whose write the current transaction is. One row; empty outside an agent's or app's write.
CREATE TABLE IF NOT EXISTS live_context (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  writer TEXT,
  chain TEXT,
  depth INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO live_context (one) VALUES (1);
-- Apps whose connections must be looked at now: revoked, paused, or woken.
CREATE TABLE IF NOT EXISTS live_signal (app_id TEXT PRIMARY KEY) WITHOUT ROWID;
-- The owner's rules. sealed holds the name and the instruction, for the owner and the agent only.
CREATE TABLE IF NOT EXISTS live_rules (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  source TEXT NOT NULL,
  source_id TEXT NOT NULL,
  org_id TEXT,
  kinds TEXT NOT NULL,
  writes TEXT NOT NULL,
  sealed TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  daily INTEGER NOT NULL,
  quiet INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS live_rules_by_user ON live_rules (user_id);
CREATE INDEX IF NOT EXISTS live_rules_by_source ON live_rules (source, source_id);
CREATE INDEX IF NOT EXISTS live_rules_by_app ON live_rules (app_id);
-- One run of a rule, from the first change to its end. A chain that was stopped is a row too, with the reason.
CREATE TABLE IF NOT EXISTS live_wakes (
  id TEXT PRIMARY KEY,
  rule_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  chain TEXT NOT NULL,
  -- 1 when the chain began outside live memory: only such changes join a wake that waits.
  fresh INTEGER NOT NULL,
  depth INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('gathering', 'held', 'ready', 'running', 'done', 'failed', 'dropped', 'stopped')),
  changes TEXT NOT NULL,
  more INTEGER NOT NULL DEFAULT 0,
  writes TEXT NOT NULL DEFAULT '[]',
  first_at INTEGER NOT NULL,
  due_at INTEGER NOT NULL,
  day TEXT,
  started_at INTEGER,
  until INTEGER,
  -- What the agent writes until then belongs to this chain.
  counts_until INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  ended_at INTEGER,
  why TEXT
);
CREATE INDEX IF NOT EXISTS live_wakes_by_app ON live_wakes (app_id, state);
CREATE INDEX IF NOT EXISTS live_wakes_by_rule ON live_wakes (rule_id, state);
CREATE INDEX IF NOT EXISTS live_wakes_by_day ON live_wakes (rule_id, day);
CREATE INDEX IF NOT EXISTS live_wakes_by_chain ON live_wakes (chain, rule_id);
CREATE INDEX IF NOT EXISTS live_wakes_by_user ON live_wakes (user_id, first_at);
CREATE INDEX IF NOT EXISTS live_wakes_due ON live_wakes (state, due_at) WHERE state IN ('gathering', 'held', 'ready', 'running');`);

  // ---- what notes a change
  const note = (place: string, row: string, owner: string, folder: string, kind: string, version: string) =>
    `INSERT INTO live_raw (place, owner, folder_id, ref, kind, version, at, writer, chain, depth)
     SELECT '${place}', ${row}.${owner}, ${row}.${folder}, ${row}.id, '${kind}', ${version}, ${at}, writer, chain, depth FROM live_context;`;
  const tables = [
    { table: "memories", place: "vault", owner: "user_id", folder: "folder_id", live: (r: string) => `EXISTS (SELECT 1 FROM live_apps WHERE user_id = ${r}.user_id)` },
    { table: "space_memories", place: "space", owner: "space_id", folder: "space_id", live: (r: string) => `EXISTS (SELECT 1 FROM space_members m JOIN live_apps l ON l.app_id = m.app_id WHERE m.space_id = ${r}.space_id)` },
    { table: "org_memories", place: "org", owner: "org_id", folder: "folder_id", live: (r: string) => `EXISTS (SELECT 1 FROM org_members m JOIN live_apps l ON l.app_id = m.app_id WHERE m.org_id = ${r}.org_id AND m.removed_at IS NULL)` },
  ];
  for (const t of tables) {
    const n = (row: string, kind: string, version: string) => note(t.place, row, t.owner, t.folder, kind, version);
    const same = `NEW.${t.folder} = OLD.${t.folder}`;
    db.exec(`
CREATE TRIGGER IF NOT EXISTS live_${t.table}_in AFTER INSERT ON ${t.table} WHEN ${t.live("NEW")} BEGIN ${n("NEW", "created", "NEW.updated_at")} END;
CREATE TRIGGER IF NOT EXISTS live_${t.table}_out AFTER DELETE ON ${t.table} WHEN ${t.live("OLD")} BEGIN ${n("OLD", "deleted", "NULL")} END;
CREATE TRIGGER IF NOT EXISTS live_${t.table}_set AFTER UPDATE OF head, body ON ${t.table} WHEN ${same} AND NEW.updated_at != OLD.updated_at AND ${t.live("NEW")} BEGIN ${n("NEW", "changed", "NEW.updated_at")} END;
CREATE TRIGGER IF NOT EXISTS live_${t.table}_move AFTER UPDATE OF ${t.folder} ON ${t.table} WHEN NOT (${same}) AND ${t.live("NEW")} BEGIN ${n("OLD", "deleted", "NULL")} ${n("NEW", "created", "NEW.updated_at")} END;`);
  }
  db.exec(`
CREATE TRIGGER IF NOT EXISTS live_handoffs_in AFTER INSERT ON handoffs WHEN NEW.space_id IS NOT NULL AND ${tables[1].live("NEW")} BEGIN
  INSERT INTO live_raw (place, owner, folder_id, ref, kind, version, at, writer, chain, depth)
  SELECT 'space', NEW.space_id, NEW.space_id, NEW.id, 'handoff', NEW.created_at, ${at}, writer, chain, depth FROM live_context;
END;
CREATE TRIGGER IF NOT EXISTS live_org_handoffs_in AFTER INSERT ON org_handoffs WHEN EXISTS (SELECT 1 FROM org_members m JOIN live_apps l ON l.app_id = m.app_id WHERE m.id = NEW.to_id) BEGIN
  INSERT INTO live_raw (place, owner, folder_id, ref, kind, version, at, to_member, writer, chain, depth)
  SELECT 'org', NEW.org_id, NULL, NEW.id, 'handoff', NEW.created_at, ${at}, NEW.to_id, writer, chain, depth FROM live_context;
END;`);

  // ---- what ends with the thing it was about, in the same step
  const gone = (row: string) => `
  DELETE FROM live_events WHERE app_id = ${row}.id;
  DELETE FROM live_subs WHERE app_id = ${row}.id;
  DELETE FROM live_rules WHERE app_id = ${row}.id OR (source = 'agent' AND source_id = ${row}.id);
  UPDATE live_wakes SET state = 'dropped', why = 'off', until = NULL WHERE app_id = ${row}.id AND state = 'running';
  DELETE FROM live_apps WHERE app_id = ${row}.id;
  INSERT OR IGNORE INTO live_signal (app_id) VALUES (${row}.id);`;
  db.exec(`
CREATE TRIGGER IF NOT EXISTS live_app_revoked AFTER UPDATE OF revoked_at ON apps WHEN NEW.revoked_at IS NOT NULL AND OLD.revoked_at IS NULL BEGIN ${gone("NEW")} END;
CREATE TRIGGER IF NOT EXISTS live_app_gone AFTER DELETE ON apps BEGIN ${gone("OLD")} DELETE FROM live_wakes WHERE app_id = OLD.id; END;
CREATE TRIGGER IF NOT EXISTS live_rule_gone AFTER DELETE ON live_rules BEGIN
  UPDATE live_wakes SET state = 'dropped', why = 'off', ended_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE rule_id = OLD.id AND state IN ('gathering', 'held', 'ready');
END;
CREATE TRIGGER IF NOT EXISTS live_folder_gone AFTER DELETE ON folders BEGIN DELETE FROM live_rules WHERE source = 'folder' AND source_id = OLD.id AND user_id = OLD.user_id; END;
CREATE TRIGGER IF NOT EXISTS live_space_gone AFTER DELETE ON spaces BEGIN DELETE FROM live_rules WHERE source = 'space' AND source_id = OLD.id; END;
CREATE TRIGGER IF NOT EXISTS live_org_folder_gone AFTER DELETE ON org_folders BEGIN DELETE FROM live_rules WHERE source = 'org' AND source_id = OLD.id; END;
CREATE TRIGGER IF NOT EXISTS live_org_gone AFTER DELETE ON orgs BEGIN DELETE FROM live_rules WHERE org_id = OLD.id; END;`);
}

// ---------------------------------------------------------------- whose write it is

/** The chain an agent's writes belong to now: of the wake it works on, or of the last one while that still counts. */
export function chainOf(db: Db, appId: string, at = Date.now()): { chain: string; depth: number } | null {
  const r = db.prepare("SELECT chain, depth FROM live_wakes WHERE app_id = ? AND counts_until > ? ORDER BY started_at DESC LIMIT 1").get(appId, at) as Row | undefined;
  return r ? { chain: String(r.chain), depth: Number(r.depth) } : null;
}

/**
 * Runs an app's write so that what the triggers note names the app and its
 * chain. Call it inside the transaction of the write: when that is rolled
 * back, so is this. The node looks the chain up; the app is not asked.
 */
export function asWriter<T>(db: Db, appId: string, fn: () => T): T {
  if (!db.prepare("SELECT 1 FROM live_apps LIMIT 1").get()) return fn();
  // A write outside any wake begins a chain of its own, so two agents that wake each other are still seen as one chain.
  const c = chainOf(db, appId) ?? { chain: null, depth: 0 };
  db.prepare("UPDATE live_context SET writer = ?, chain = ?, depth = ?").run(appId, c.chain, c.depth);
  const out = fn();
  db.prepare("UPDATE live_context SET writer = NULL, chain = NULL, depth = 0").run();
  return out;
}

export const newChain = () => randomId();

// ---------------------------------------------------------------- the limit while a wake runs

/**
 * While an agent works on a wake it writes only where the rule says, and only
 * what its own rights allow, which the caller checks as always. targets are the
 * ids of the folders, spaces or organisation it is about to write.
 */
export function assertWakeWrites(db: Db, appId: string, targets: string[], at = Date.now()): void {
  const r = db.prepare("SELECT writes FROM live_wakes WHERE app_id = ? AND state = 'running' AND until > ?").get(appId, at) as Row | undefined;
  if (!r) return;
  const may = new Set(JSON.parse(String(r.writes)) as string[]);
  if (targets.every((t) => may.has(t))) return;
  throw new HttpError(403, "The rule that woke this agent does not let it write there. Its owner sets that in their vault, under Agents.", "wake_scope");
}
