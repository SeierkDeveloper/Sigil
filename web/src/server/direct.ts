// Direct sync on the node: the list of a vault's devices that sync directly,
// the introductions it carries between them, and the one step in which a
// device hands over changes it made while the node could not be reached.
//
// The node never carries a memory from one device to another on this path. An
// introduction is two short texts sealed with a key made from the vault key:
// the node keeps each for two minutes, hands it once to the device it is for,
// and can neither read nor change it. A device entry carries a seal made with
// the vault key, so the node cannot list a device of its own.
//
// Handing changes over (flush) is open to any signed-in session of the vault, like saving a memory is: a device that
// turned direct sync off, or was taken off the list, still hands in what it wrote while it was away. It is compare and swap: every change names the
// version the device believes the node holds. When the node holds another, the
// change is not written and the device gets the node's version back, so two
// devices arriving with the same change write it once, and two different
// changes never overwrite each other unseen.

import { DIRECT_LIMITS, memoryVersionHash, randomId, type ConflictRule } from "@sigil/core";
import { tx, type Db } from "./db";
import { DEVICE_APP } from "./devices";
import { HttpError, logRead, type MemoryInput } from "./store";

type Row = Record<string, unknown>;

/** Deletions remembered per vault, and for how long. */
export const GONE_PER_VAULT = 20_000;
export const GONE_DAYS = 90;

/** Remembers which version of a memory is about to be deleted. Called by every deletion the owner's devices make. */
export function markGone(db: Db, userId: string, ids: string[], at = Date.now()): void {
  const get = db.prepare("SELECT id, folder_id, head, body FROM memories WHERE user_id = ? AND id = ?");
  const put = db.prepare("INSERT INTO memory_gone (user_id, id, vh, at) VALUES (?, ?, ?, ?) ON CONFLICT (user_id, id) DO UPDATE SET vh = excluded.vh, at = excluded.at");
  let n = 0;
  for (const id of ids) {
    const r = get.get(userId, id) as Row | undefined;
    if (!r) continue;
    put.run(userId, id, memoryVersionHash({ id: String(r.id), folderId: String(r.folder_id), head: String(r.head), body: String(r.body) }), at);
    n++;
  }
  if (!n) return;
  db.prepare("DELETE FROM memory_gone WHERE user_id = ? AND at < ?").run(userId, at - GONE_DAYS * 86400_000);
  db.prepare("DELETE FROM memory_gone WHERE user_id = ? AND id NOT IN (SELECT id FROM memory_gone WHERE user_id = ? ORDER BY at DESC LIMIT ?)").run(userId, userId, GONE_PER_VAULT);
}

/** A device counts as open while it asked within this long. */
export const PRESENT_MS = 40_000;
/** Introductions waiting for one vault at once. */
export const INTROS_WAITING = 40;
/** Changes in one flush. */
export const FLUSH_ITEMS = 200;
/** Versions that did not win, kept per vault. */
export const KEPT_PER_VAULT = 2000;

const iso = () => new Date().toISOString();

export function trackDirect(db: Db): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS direct_devices (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  -- The device's name, encrypted with the vault key and bound to its id and key.
  seal TEXT NOT NULL,
  -- The way in the device last used. When that key slot is removed, the device is removed with it.
  keyslot_id TEXT,
  created_at TEXT NOT NULL,
  seen_at INTEGER NOT NULL DEFAULT 0,
  removed_at TEXT,
  PRIMARY KEY (user_id, id)
);
CREATE TABLE IF NOT EXISTS direct_intros (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  from_device TEXT NOT NULL,
  to_device TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('offer', 'answer')),
  sealed TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS direct_intros_to ON direct_intros (user_id, to_device);
-- Versions of a memory that did not win when two devices changed it. Ciphertext under the folder key, like the memory itself.
CREATE TABLE IF NOT EXISTS memory_kept (
  user_id TEXT NOT NULL,
  vh TEXT NOT NULL,
  memory_id TEXT NOT NULL,
  folder_id TEXT NOT NULL,
  head TEXT NOT NULL,
  body TEXT NOT NULL,
  size INTEGER NOT NULL,
  rule TEXT NOT NULL,
  device TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (user_id, vh),
  FOREIGN KEY (user_id, folder_id) REFERENCES folders(user_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS memory_kept_by_memory ON memory_kept (user_id, memory_id);
-- Which version of a memory was deleted, by its fingerprint. A device that still holds exactly that version and
-- arrives later is told it is gone, and does not bring it back. Written again, the memory loses the mark.
CREATE TABLE IF NOT EXISTS memory_gone (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  vh TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (user_id, id)
);
-- The clock and the device of the change a memory's current version came from, as the device that handed it over
-- said. Used only to pick between two changes made apart; a row for another version than the current one is ignored.
CREATE TABLE IF NOT EXISTS memory_clock (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  vh TEXT NOT NULL,
  t INTEGER NOT NULL,
  c INTEGER NOT NULL,
  device TEXT NOT NULL,
  PRIMARY KEY (user_id, id)
);
CREATE TRIGGER IF NOT EXISTS memory_clock_gone AFTER DELETE ON memories BEGIN
  DELETE FROM memory_clock WHERE user_id = OLD.user_id AND id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS memory_back AFTER INSERT ON memories BEGIN
  DELETE FROM memory_gone WHERE user_id = NEW.user_id AND id = NEW.id;
END;
-- A way in that is removed takes the devices that used it off the list, in the same step that ends their sessions.
CREATE TRIGGER IF NOT EXISTS direct_keyslot_gone AFTER DELETE ON keyslots BEGIN
  UPDATE direct_devices SET removed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE keyslot_id = OLD.id AND removed_at IS NULL;
  DELETE FROM direct_intros WHERE user_id = OLD.user_id;
END;
-- A memory that is deleted takes its kept versions with it, whichever way it is deleted.
CREATE TRIGGER IF NOT EXISTS memory_kept_gone AFTER DELETE ON memories BEGIN
  DELETE FROM memory_kept WHERE user_id = OLD.user_id AND memory_id = OLD.id;
END;
-- An open vault notices a kept version like any other change.
CREATE TRIGGER IF NOT EXISTS memory_kept_in AFTER INSERT ON memory_kept BEGIN
  INSERT INTO vault_changes (user_id, n) VALUES (NEW.user_id, 1) ON CONFLICT (user_id) DO UPDATE SET n = n + 1;
END;
CREATE TRIGGER IF NOT EXISTS memory_kept_out AFTER DELETE ON memory_kept BEGIN
  INSERT INTO vault_changes (user_id, n) VALUES (OLD.user_id, 1) ON CONFLICT (user_id) DO UPDATE SET n = n + 1;
END;`);
}

// ---------------------------------------------------------------- the device list

export interface DirectDeviceRow {
  id: string;
  publicKey: string;
  seal: string;
  createdAt: string;
  /** When the device last asked the node, in milliseconds. 0 when never. */
  seenAt: number;
  removedAt: string | null;
}

export function listDirectDevices(db: Db, userId: string): DirectDeviceRow[] {
  return (db.prepare("SELECT id, public_key, seal, created_at, seen_at, removed_at FROM direct_devices WHERE user_id = ? ORDER BY created_at, id").all(userId) as Row[]).map((r) => ({
    id: String(r.id),
    publicKey: String(r.public_key),
    seal: String(r.seal),
    createdAt: String(r.created_at),
    seenAt: Number(r.seen_at),
    removedAt: r.removed_at == null ? null : String(r.removed_at),
  }));
}

function device(db: Db, userId: string, id: string): { removed: boolean; keyslotId: string | null } | null {
  const r = db.prepare("SELECT removed_at, keyslot_id FROM direct_devices WHERE user_id = ? AND id = ?").get(userId, id) as Row | undefined;
  return r ? { removed: r.removed_at != null, keyslotId: r.keyslot_id == null ? null : String(r.keyslot_id) } : null;
}

const REMOVED = () => new HttpError(410, "This device was removed from direct sync. It still opens the vault through Sigil.", "direct_removed");

/**
 * The device the request speaks for: on the list, not removed, and opened
 * with a way in that still exists. A session opened with another key slot than
 * the one the device used before moves the device to that slot.
 */
function liveDevice(db: Db, userId: string, id: string, keyslotId: string | null): void {
  const d = device(db, userId, id);
  if (!d) throw new HttpError(404, "This device has not turned direct sync on.", "direct_unknown");
  if (d.removed) throw REMOVED();
  if (keyslotId && d.keyslotId !== keyslotId) db.prepare("UPDATE direct_devices SET keyslot_id = ? WHERE user_id = ? AND id = ?").run(keyslotId, userId, id);
}

/** A device turns direct sync on. Its entry can be made only with the vault key; the node checks its form and keeps it. */
export function enrolDirectDevice(db: Db, userId: string, keyslotId: string | null, d: { id: string; publicKey: string; seal: string }): void {
  tx(db, () => {
    const before = db.prepare("SELECT user_id, public_key, removed_at FROM direct_devices WHERE id = ?").get(d.id) as Row | undefined;
    if (before) {
      if (String(before.user_id) !== userId) throw new HttpError(409, "Make a new device key and try again.", "taken");
      if (before.removed_at != null) throw REMOVED();
      // The key never changes under an id.
      if (String(before.public_key) !== d.publicKey) throw new HttpError(409, "This device is already on the list with another key.", "taken");
      db.prepare("UPDATE direct_devices SET seal = ?, keyslot_id = COALESCE(?, keyslot_id) WHERE user_id = ? AND id = ?").run(d.seal, keyslotId, userId, d.id);
      return;
    }
    const n = db.prepare("SELECT COUNT(*) AS n FROM direct_devices WHERE user_id = ? AND removed_at IS NULL").get(userId) as Row;
    if (Number(n.n) >= DIRECT_LIMITS.devices) throw new HttpError(400, `A vault can have up to ${DIRECT_LIMITS.devices} devices that sync directly. Remove one first.`);
    // Removed devices are kept as ids only, so the others learn of the removal. The oldest go once there are many.
    db.prepare("DELETE FROM direct_devices WHERE user_id = ? AND removed_at IS NOT NULL AND id NOT IN (SELECT id FROM direct_devices WHERE user_id = ? AND removed_at IS NOT NULL ORDER BY removed_at DESC LIMIT 200)").run(userId, userId);
    db.prepare("INSERT INTO direct_devices (user_id, id, public_key, seal, keyslot_id, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(userId, d.id, d.publicKey, d.seal, keyslotId, iso());
    logRead(db, { appId: DEVICE_APP, userId }, "device", `direct-on-${d.id}`, 1);
  });
}

/** Takes a device off the list. Its id stays, marked removed, so every other device refuses it from then on. */
export function removeDirectDevice(db: Db, userId: string, id: string): void {
  tx(db, () => {
    const d = device(db, userId, id);
    if (!d) throw new HttpError(404, "That device was not found.");
    if (d.removed) return;
    db.prepare("UPDATE direct_devices SET removed_at = ? WHERE user_id = ? AND id = ?").run(iso(), userId, id);
    db.prepare("DELETE FROM direct_intros WHERE user_id = ? AND (from_device = ? OR to_device = ?)").run(userId, id, id);
    logRead(db, { appId: DEVICE_APP, userId }, "device", `direct-off-${id}`, 1);
  });
}

// ---------------------------------------------------------------- introductions

function cleanIntros(db: Db, at: number): void {
  db.prepare("DELETE FROM direct_intros WHERE expires_at < ?").run(at);
}

/** One device hands the node a sealed introduction for another device of the same vault. */
export function postIntro(db: Db, userId: string, keyslotId: string | null, p: { from: string; to: string; kind: "offer" | "answer"; sealed: string }, at = Date.now()): { id: string; expiresAt: string } {
  return tx(db, () => {
    cleanIntros(db, at);
    liveDevice(db, userId, p.from, keyslotId);
    if (p.from === p.to) throw new HttpError(400, "A device does not introduce itself to itself.", "invalid");
    const to = device(db, userId, p.to);
    if (!to) throw new HttpError(404, "The other device has not turned direct sync on.", "direct_unknown");
    if (to.removed) throw new HttpError(410, "The other device was removed from direct sync.", "direct_removed");
    const n = db.prepare("SELECT COUNT(*) AS n FROM direct_intros WHERE user_id = ?").get(userId) as Row;
    if (Number(n.n) >= INTROS_WAITING) throw new HttpError(429, "Too many introductions are waiting. Try again in a moment.", "rate_limited");
    // One waiting introduction of a kind between two devices: a new one replaces the old.
    db.prepare("DELETE FROM direct_intros WHERE user_id = ? AND from_device = ? AND to_device = ? AND kind = ?").run(userId, p.from, p.to, p.kind);
    const id = randomId();
    const expires = at + DIRECT_LIMITS.introSeconds * 1000;
    db.prepare("INSERT INTO direct_intros (id, user_id, from_device, to_device, kind, sealed, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(id, userId, p.from, p.to, p.kind, p.sealed, at, expires);
    return { id, expiresAt: new Date(expires).toISOString() };
  });
}

export interface DirectPoll {
  devices: DirectDeviceRow[];
  /** The other devices of this vault that asked the node a moment ago. */
  present: string[];
  /** Introductions for this device. Each is handed over once. */
  intros: { id: string; from: string; kind: "offer" | "answer"; sealed: string }[];
}

/**
 * Asked every few seconds by a device with direct sync on: who else is open,
 * and is there an introduction for me. Writes one number (when this device
 * last asked) and, like vault/changes, does not count as the owner being active.
 */
export function pollDirect(db: Db, userId: string, keyslotId: string | null, deviceId: string, at = Date.now()): DirectPoll {
  return tx(db, () => {
    cleanIntros(db, at);
    liveDevice(db, userId, deviceId, keyslotId);
    db.prepare("UPDATE direct_devices SET seen_at = ? WHERE user_id = ? AND id = ?").run(at, userId, deviceId);
    const rows = db.prepare("SELECT id, from_device, kind, sealed FROM direct_intros WHERE user_id = ? AND to_device = ? ORDER BY created_at").all(userId, deviceId) as Row[];
    if (rows.length) db.prepare("DELETE FROM direct_intros WHERE user_id = ? AND to_device = ?").run(userId, deviceId);
    const devices = listDirectDevices(db, userId);
    return {
      devices,
      present: devices.filter((d) => d.id !== deviceId && !d.removedAt && at - d.seenAt < PRESENT_MS).map((d) => d.id),
      intros: rows.map((r) => ({ id: String(r.id), from: String(r.from_device), kind: r.kind as "offer" | "answer", sealed: String(r.sealed) })),
    };
  });
}

// ---------------------------------------------------------------- handing changes over

export interface FlushItem {
  id: string;
  /** The version the device believes the node holds. Null when it believes the node holds none. */
  expect: string | null;
  /** The memory to store, or null to delete it. */
  put: MemoryInput | null;
  /** The clock of the change on the device that made it, and that device. */
  clock?: { t: number; c: number };
  device?: string;
}

export interface NodeClock {
  t: number;
  c: number;
  device: string;
}

export type FlushResult =
  /** Written. */
  | { id: string; result: "ok"; vh: string | null }
  /** The node already held exactly this: nothing was written. */
  | { id: string; result: "same"; vh: string | null }
  /** The node holds another version than the device expected: nothing was written, and here it is. */
  | { id: string; result: "conflict"; current: (MemoryInput & { updatedAt: string; clock?: NodeClock }) | null }
  /** Exactly this version was deleted on the node: it is not written again. */
  | { id: string; result: "gone" }
  /** The change cannot be stored, and waiting will not help. */
  | { id: string; result: "refused"; reason: "folder" };

export interface KeptInput {
  vh: string;
  memoryId: string;
  folderId: string;
  head: string;
  body: string;
  rule: ConflictRule;
  device: string;
  at: string;
}

function current(db: Db, userId: string, id: string): (MemoryInput & { updatedAt: string }) | null {
  const r = db.prepare("SELECT id, folder_id, head, body, updated_at, delete_after FROM memories WHERE user_id = ? AND id = ?").get(userId, id) as Row | undefined;
  return r ? { id: String(r.id), folderId: String(r.folder_id), head: String(r.head), body: String(r.body), updatedAt: String(r.updated_at), deleteAfter: r.delete_after == null ? null : String(r.delete_after) } : null;
}

/**
 * Writes the changes whose expected version is the one the node holds, and
 * returns the node's version for the rest. All in one transaction, so nothing
 * another device writes can slip between the check and the write.
 */
export function flushDirect(db: Db, userId: string, items: FlushItem[], kept: KeptInput[]): { results: FlushResult[]; kept: number; held: string[] } {
  return tx(db, () => {
    const folderOk = db.prepare("SELECT 1 FROM folders WHERE user_id = ? AND id = ?");
    const upsert = db.prepare(`
      INSERT INTO memories (user_id, id, folder_id, head, body, size, created_at, updated_at, delete_after)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (user_id, id) DO UPDATE SET folder_id = excluded.folder_id, head = excluded.head,
        body = excluded.body, size = excluded.size, updated_at = excluded.updated_at, delete_after = excluded.delete_after`);
    const del = db.prepare("DELETE FROM memories WHERE user_id = ? AND id = ?");
    const gone = db.prepare("SELECT vh FROM memory_gone WHERE user_id = ? AND id = ?");
    const stamp = db.prepare("INSERT INTO memory_clock (user_id, id, vh, t, c, device) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (user_id, id) DO UPDATE SET vh = excluded.vh, t = excluded.t, c = excluded.c, device = excluded.device");
    const withClock = (cur: MemoryInput & { updatedAt: string }, vh: string) => {
      const clock = clockOf(db, userId, cur.id, vh);
      return clock ? { ...cur, clock } : cur;
    };
    const at = iso();
    const results: FlushResult[] = [];
    for (const item of items) {
      const cur = current(db, userId, item.id);
      const curVh = cur ? memoryVersionHash(cur) : null;
      if (!item.put) {
        if (!cur) results.push({ id: item.id, result: "same", vh: null });
        else if (curVh === item.expect) {
          markGone(db, userId, [item.id]);
          del.run(userId, item.id);
          results.push({ id: item.id, result: "ok", vh: null });
        } else results.push({ id: item.id, result: "conflict", current: withClock(cur, curVh!) });
        continue;
      }
      if (item.put.id !== item.id) throw new HttpError(400, "A change names one memory and carries another.", "invalid");
      if (!item.put.body) throw new HttpError(400, "A memory was sent without its body.", "invalid");
      const vh = memoryVersionHash(item.put);
      if (curVh === vh) {
        results.push({ id: item.id, result: "same", vh });
        continue;
      }
      if (curVh !== item.expect) {
        results.push({ id: item.id, result: "conflict", current: cur ? withClock(cur, curVh!) : null });
        continue;
      }
      // The node holds none, and the last thing it knew of this memory is that this very version was deleted.
      if (!cur && (gone.get(userId, item.id) as Row | undefined)?.vh === vh) {
        results.push({ id: item.id, result: "gone" });
        continue;
      }
      // A folder that no longer exists: the change stays on the device, which shows it to its owner.
      if (!folderOk.get(userId, item.put.folderId)) {
        results.push({ id: item.id, result: "refused", reason: "folder" });
        continue;
      }
      upsert.run(userId, item.id, item.put.folderId, item.put.head, item.put.body, item.put.head.length + item.put.body.length, at, at, item.put.deleteAfter ?? null);
      if (item.clock && item.device) stamp.run(userId, item.id, vh, item.clock.t, item.clock.c, item.device);
      results.push({ id: item.id, result: "ok", vh });
    }
    const added = keepVersions(db, userId, kept);
    // Which of the versions handed in the node now holds, so the device knows what it still keeps alone.
    const has = db.prepare("SELECT 1 FROM memory_kept WHERE user_id = ? AND vh = ?");
    return { results, kept: added, held: kept.filter((k) => has.get(userId, k.vh)).map((k) => k.vh) };
  });
}

// ---------------------------------------------------------------- versions that did not win

function keepVersions(db: Db, userId: string, kept: KeptInput[]): number {
  if (!kept.length) return 0;
  const folderOk = db.prepare("SELECT 1 FROM folders WHERE user_id = ? AND id = ?");
  const memoryOk = db.prepare("SELECT 1 FROM memories WHERE user_id = ? AND id = ?");
  const perMemory = db.prepare("SELECT COUNT(*) AS n FROM memory_kept WHERE user_id = ? AND memory_id = ?");
  const total = db.prepare("SELECT COUNT(*) AS n FROM memory_kept WHERE user_id = ?");
  const insert = db.prepare("INSERT OR IGNORE INTO memory_kept (user_id, vh, memory_id, folder_id, head, body, size, rule, device, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  let n = 0;
  for (const k of kept) {
    if (memoryVersionHash({ id: k.memoryId, folderId: k.folderId, head: k.head, body: k.body }) !== k.vh) throw new HttpError(400, "A kept version does not match its fingerprint.", "invalid");
    // Kept only beside a memory that exists, in a folder that exists, and never more than the limits: the device keeps the rest itself.
    if (!folderOk.get(userId, k.folderId) || !memoryOk.get(userId, k.memoryId)) continue;
    if (Number((perMemory.get(userId, k.memoryId) as Row).n) >= DIRECT_LIMITS.keptPerMemory) continue;
    if (Number((total.get(userId) as Row).n) >= KEPT_PER_VAULT) continue;
    n += Number(insert.run(userId, k.vh, k.memoryId, k.folderId, k.head, k.body, k.head.length + k.body.length, k.rule, k.device, k.at).changes);
  }
  return n;
}

export interface KeptRow extends KeptInput {
  size: number;
}

export function listKept(db: Db, userId: string): KeptRow[] {
  return (db.prepare("SELECT vh, memory_id, folder_id, head, body, size, rule, device, at FROM memory_kept WHERE user_id = ? ORDER BY at DESC, vh LIMIT ?").all(userId, KEPT_PER_VAULT) as Row[]).map((r) => ({
    vh: String(r.vh),
    memoryId: String(r.memory_id),
    folderId: String(r.folder_id),
    head: String(r.head),
    body: String(r.body),
    size: Number(r.size),
    rule: r.rule as ConflictRule,
    device: String(r.device),
    at: String(r.at),
  }));
}

/** The owner discards a kept version, or has put it back as the memory. */
export function dropKept(db: Db, userId: string, vh: string): boolean {
  return Number(db.prepare("DELETE FROM memory_kept WHERE user_id = ? AND vh = ?").run(userId, vh).changes) > 0;
}

/** The fingerprint of every memory the node holds for this vault: what a device compares its own against. */
export function versionsOf(db: Db, userId: string, ids: string[]): { versions: Record<string, string | null>; clocks: Record<string, NodeClock> } {
  const versions: Record<string, string | null> = {};
  const clocks: Record<string, NodeClock> = {};
  for (const id of ids) {
    const cur = current(db, userId, id);
    const vh = cur ? memoryVersionHash(cur) : null;
    versions[id] = vh;
    const clock = vh ? clockOf(db, userId, id, vh) : null;
    if (clock) clocks[id] = clock;
  }
  return { versions, clocks };
}

/** The clock the node was told for a memory's version, when it is the version it holds. */
function clockOf(db: Db, userId: string, id: string, vh: string): NodeClock | null {
  const r = db.prepare("SELECT vh, t, c, device FROM memory_clock WHERE user_id = ? AND id = ?").get(userId, id) as Row | undefined;
  return r && String(r.vh) === vh ? { t: Number(r.t), c: Number(r.c), device: String(r.device) } : null;
}
