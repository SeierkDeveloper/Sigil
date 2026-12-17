// Last instructions on the server: the set an owner signed, the hand-overs
// sealed for the people they named, and carrying the set out when the owner's
// legacy plan is released.
//
// What is stored here is the signed directive (folder ids, memory ids, what
// happens to each, public keys and hashes), one sealed box per person and the
// owner's record under their vault key. The node reads the directive, because
// it is the one that carries it out. It holds no folder key, no copy of a
// memory and no name. Until a set is carried out it hands a person nothing,
// not even that they are named.
//
// Carrying out happens once, in the same transaction that marks the legacy
// plan released (legacy.ts), and only for a directive whose signature still
// checks out against the vault's signing key.

import { instructionHandoverHash, instructionOpenHash, verifyInstructions, type InstructionAction, type InstructionDirective, type InstructionTarget, type StoredMemory } from "@sigil/core";
import { tx, type Db } from "./db";
import { HttpError, logRead } from "./store";
import { getBoxKey, userByBoxKey } from "./inbox";
import { getSignKey } from "./life";

type Row = Record<string, unknown>;
const str = (v: unknown) => (v == null ? null : String(v));

/** The read log's app id for steps the owner takes on their own set. Steps the node takes carry the set's id, a person's steps their id in the set. */
export const INSTRUCTIONS_OWNER = "instructions";

function log(db: Db, ownerId: string, who: string, step: string, setId: string, ref: string | null = null, count = 1, at = new Date()): void {
  // Written under the log kind the legacy plan, recovery and capsules use, so every step is sealed with the hour like theirs.
  logRead(db, { appId: who, userId: ownerId }, "legacy", `instructions-${step}.${setId}${ref ? `.${ref}` : ""}`, count, at);
}

function setOf(db: Db, userId: string): Row | undefined {
  return db.prepare("SELECT * FROM instruction_sets WHERE user_id = ?").get(userId) as Row | undefined;
}

// ---------------------------------------------------------------- the owner's side

export interface InstructionsInput {
  id: string;
  epoch: number;
  directive: string;
  signingKey: string;
  signature: string;
  ownerBox: string;
  heirs: { id: string; publicKey: string; handover: string }[];
}

/**
 * Keeps a set the owner signed on their device, replacing the one before
 * whole. The node checks the signature against the vault's own signing key,
 * that every hand-over is the one the directive names, and that everything in
 * the set is in the vault. A change always comes with a higher epoch.
 */
export function saveInstructions(db: Db, userId: string, input: InstructionsInput): void {
  tx(db, () => {
    const signKey = getSignKey(db, userId);
    if (!signKey) throw new HttpError(400, "This vault has no signing key yet. Reload the vault and try again.", "no_sign_key");
    const d = input.signingKey === signKey ? verifyInstructions(input) : null;
    if (!d) throw new HttpError(400, "The set is not signed by this vault's signing key.", "bad_signature");
    if (d.setId !== input.id || d.epoch !== input.epoch) throw new HttpError(400, "The signed set does not match what was sent with it.", "invalid");

    const plan = db.prepare("SELECT released_at FROM legacy_plans WHERE user_id = ?").get(userId) as Row | undefined;
    if (!plan) throw new HttpError(400, "You have no legacy plan yet. Your last instructions are carried out when it is released, so make one under Legacy first.", "no_plan");
    if (plan.released_at) {
      throw new HttpError(409, "Your legacy plan was released while you were away. Seal it again under Legacy first, so your instructions wait for a new release.", "plan_released");
    }

    const old = setOf(db, userId);
    if (old && String(old.state) !== "waiting") throw new HttpError(409, "The set you signed before was already carried out. Clear it before you write a new one.", "carried");
    if (old && String(old.id) !== input.id) throw new HttpError(409, "This vault already has a set of last instructions. Reload the vault and change that one.", "stale");
    if (old && input.epoch <= Number(old.epoch)) throw new HttpError(409, "The set changed on another device. Reload the vault and try again.", "stale");
    if (!old && db.prepare("SELECT 1 FROM instruction_sets WHERE id = ?").get(input.id)) throw new HttpError(409, "A set with this id already exists.", "taken");

    // The boxes sent are the ones the owner signed for, one per person, and none is for the owner's own vault.
    const ownKey = getBoxKey(db, userId)?.publicKey;
    if (input.heirs.length !== d.heirs.length) throw new HttpError(400, "The set names other people than the hand-overs sent with it.", "invalid");
    for (const h of d.heirs) {
      const box = input.heirs.find((x) => x.id === h.id);
      if (!box || box.publicKey !== h.publicKey || instructionHandoverHash(box.handover) !== h.handover) throw new HttpError(400, "A hand-over is not the one the signed set names.", "invalid");
      if (h.publicKey === ownKey) throw new HttpError(400, "That is this vault's own code. What you keep needs no hand-over.", "own_vault");
    }

    const folderOk = db.prepare("SELECT 1 FROM folders WHERE user_id = ? AND id = ?");
    const memoryFolder = db.prepare("SELECT folder_id FROM memories WHERE user_id = ? AND id = ?");
    const passed = new Set(d.rules.filter((r) => r.kind === "folder" && r.action === "pass").map((r) => r.id));
    for (const r of d.rules) {
      if (r.kind === "folder") {
        if (!folderOk.get(userId, r.id)) throw new HttpError(400, "A folder in the set is no longer in your vault. Reload the vault and take it out.", "gone");
        continue;
      }
      const m = memoryFolder.get(userId, r.id) as Row | undefined;
      if (!m) throw new HttpError(400, "A memory in the set is no longer in your vault. Reload the vault and take it out.", "gone");
      // The key of a folder passed on opens everything in it: a memory to keep back cannot stay there.
      if (r.action === "keep" && passed.has(String(m.folder_id))) throw new HttpError(400, "A memory you keep is in a folder you pass on. Move it to another folder, or change one of the two decisions.", "kept_in_passed");
    }

    const at = new Date().toISOString();
    if (old) {
      db.prepare("UPDATE instruction_sets SET epoch = ?, directive = ?, signing_key = ?, signature = ?, owner_box = ?, updated_at = ? WHERE id = ?").run(input.epoch, input.directive, input.signingKey, input.signature, input.ownerBox, at, input.id);
      db.prepare("DELETE FROM instruction_heirs WHERE set_id = ?").run(input.id);
    } else {
      db.prepare("INSERT INTO instruction_sets (id, user_id, epoch, directive, signing_key, signature, owner_box, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        input.id,
        userId,
        input.epoch,
        input.directive,
        input.signingKey,
        input.signature,
        input.ownerBox,
        at,
        at,
      );
    }
    const ins = db.prepare("INSERT INTO instruction_heirs (id, set_id, public_key, handover, open_hash, folder_ids, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
    for (const h of d.heirs) {
      if (db.prepare("SELECT 1 FROM instruction_heirs WHERE id = ?").get(h.id)) throw new HttpError(409, "A person's id is already in use. Sign the set again.", "taken");
      const folders = d.rules.filter((r) => r.kind === "folder" && r.action === "pass" && r.to.includes(h.id)).map((r) => r.id);
      ins.run(h.id, input.id, h.publicKey, input.heirs.find((x) => x.id === h.id)!.handover, h.opened, JSON.stringify(folders), at);
    }
    log(db, userId, INSTRUCTIONS_OWNER, old ? "changed" : "written", input.id, null, d.rules.length);
  });
}

/**
 * Takes the set back: the directive and every hand-over are deleted. Before
 * the set is carried out nothing of it ever happens. Afterwards what was
 * deleted stays deleted, and the people stop reading the folders passed on.
 */
export function revokeInstructions(db: Db, userId: string): void {
  tx(db, () => {
    const s = setOf(db, userId);
    if (!s) throw new HttpError(404, "There is no set of last instructions to take back.", "not_found");
    db.prepare("DELETE FROM instruction_sets WHERE id = ?").run(String(s.id));
    log(db, userId, INSTRUCTIONS_OWNER, String(s.state) === "waiting" ? "revoked" : "cleared", String(s.id));
  });
}

function ownerInstructions(db: Db, userId: string) {
  const s = setOf(db, userId);
  if (!s) return null;
  const heirs = (db.prepare("SELECT id, public_key, released_at, opened_at FROM instruction_heirs WHERE set_id = ? ORDER BY rowid").all(String(s.id)) as Row[]).map((h) => ({
    id: String(h.id),
    hasVault: userByBoxKey(db, String(h.public_key)) != null,
    releasedAt: str(h.released_at),
    openedAt: str(h.opened_at),
  }));
  return {
    id: String(s.id),
    epoch: Number(s.epoch),
    directive: String(s.directive),
    signingKey: String(s.signing_key),
    signature: String(s.signature),
    ownerBox: String(s.owner_box),
    state: String(s.state) as "waiting" | "carried" | "refused",
    result: s.result ? (JSON.parse(String(s.result)) as CarriedResult) : null,
    createdAt: String(s.created_at),
    updatedAt: String(s.updated_at),
    carriedAt: str(s.carried_at),
    heirs,
  };
}

// ---------------------------------------------------------------- carrying the set out

export type CarriedOutcome =
  /** A single memory's ciphertext was deleted. */
  | "deleted"
  /** A folder's memories, the folder itself and every wrapped copy of its key the node held were deleted. */
  | "destroyed"
  /** A folder's memories were deleted; the folder stays because a kept memory needs it, or because it is the vault's last folder. */
  | "emptied"
  /** The folder or memory was no longer in the vault. */
  | "gone"
  | "kept"
  | "passed";

export interface CarriedResult {
  at: string;
  rules: { kind: InstructionTarget; id: string; action: InstructionAction; outcome: CarriedOutcome; count: number }[];
}

/**
 * The owner's legacy plan was released just now: their last instructions are
 * carried out, once. Runs inside the caller's transaction, so the release and
 * everything done here are written together or not at all.
 *
 * A rule on a memory wins over the rule on its folder. Deleting is a real
 * delete of the rows (the database overwrites deleted content with zeros,
 * secure_delete), and for a folder also of the folder row with the folder key
 * wrapped for the owner, of every copy of that key wrapped for an app or sealed
 * for another vault, and of the folder's earlier versions.
 */
export function carryOutInstructions(db: Db, ownerId: string, at = new Date()): void {
  const s = setOf(db, ownerId);
  if (!s || String(s.state) !== "waiting") return;
  const setId = String(s.id);
  const stamp = at.toISOString();
  const signKey = getSignKey(db, ownerId);
  const d: InstructionDirective | null = signKey && signKey === String(s.signing_key) ? verifyInstructions({ directive: String(s.directive), signingKey: String(s.signing_key), signature: String(s.signature) }) : null;
  if (!d || d.setId !== setId || d.epoch !== Number(s.epoch)) {
    // A set that is not what the owner signed is not carried out, in any part.
    db.prepare("UPDATE instruction_sets SET state = 'refused', carried_at = ? WHERE id = ?").run(stamp, setId);
    log(db, ownerId, setId, "refused", setId, null, 1, at);
    return;
  }

  const result: CarriedResult = { at: stamp, rules: [] };
  const done = (r: InstructionDirective["rules"][number], outcome: CarriedOutcome, count: number) => result.rules.push({ kind: r.kind, id: r.id, action: r.action, outcome, count });
  const keepMemory = new Set(d.rules.filter((r) => r.kind === "memory" && r.action === "keep").map((r) => r.id));
  const deleteMemory = db.prepare("DELETE FROM memories WHERE user_id = ? AND id = ?");
  // Earlier versions of a memory in an agent's folder hold its ciphertext too.
  const deleteVersions = db.prepare("DELETE FROM memory_history WHERE user_id = ? AND memory_id = ? AND deleted = 0");

  // 1. Single memories with a rule of their own.
  for (const r of d.rules) {
    if (r.kind !== "memory" || r.action !== "delete") continue;
    const gone = Number(deleteMemory.run(ownerId, r.id).changes);
    deleteVersions.run(ownerId, r.id);
    done(r, gone ? "deleted" : "gone", gone);
    if (gone) log(db, ownerId, setId, "deleted", setId, r.id, 1, at);
  }

  // 2. Folders: everything in them except what has a keep rule of its own, then the folder and its key.
  for (const r of d.rules) {
    if (r.kind !== "folder" || r.action !== "delete") continue;
    if (!db.prepare("SELECT 1 FROM folders WHERE user_id = ? AND id = ?").get(ownerId, r.id)) {
      done(r, "gone", 0);
      continue;
    }
    const inside = (db.prepare("SELECT id FROM memories WHERE user_id = ? AND folder_id = ?").all(ownerId, r.id) as Row[]).map((m) => String(m.id));
    let deleted = 0;
    for (const id of inside) {
      if (keepMemory.has(id)) continue;
      deleted += Number(deleteMemory.run(ownerId, id).changes);
      deleteVersions.run(ownerId, id);
    }
    const left = Number((db.prepare("SELECT COUNT(*) AS n FROM memories WHERE user_id = ? AND folder_id = ?").get(ownerId, r.id) as Row).n);
    const folders = Number((db.prepare("SELECT COUNT(*) AS n FROM folders WHERE user_id = ?").get(ownerId) as Row).n);
    if (left === 0 && folders > 1) {
      // The folder row holds the folder key wrapped for the owner; grants, shares, the protected mark and sync sources go with it (ON DELETE CASCADE).
      db.prepare("DELETE FROM folders WHERE user_id = ? AND id = ?").run(ownerId, r.id);
      db.prepare("DELETE FROM memory_history WHERE user_id = ? AND folder_id = ?").run(ownerId, r.id);
      db.prepare("DELETE FROM folder_versions WHERE user_id = ? AND folder_id = ?").run(ownerId, r.id);
      db.prepare("DELETE FROM memory_pins WHERE user_id = ? AND folder_id = ?").run(ownerId, r.id);
      done(r, "destroyed", deleted);
      log(db, ownerId, setId, "deleted", setId, r.id, deleted, at);
    } else {
      done(r, "emptied", deleted);
      log(db, ownerId, setId, "emptied", setId, r.id, deleted, at);
    }
  }

  // 3. What is passed on: each person's box is no longer kept back.
  for (const h of d.heirs) {
    const mine = d.rules.filter((r) => r.to.includes(h.id));
    db.prepare("UPDATE instruction_heirs SET released_at = ? WHERE id = ? AND set_id = ?").run(stamp, h.id, setId);
    log(db, ownerId, setId, "passed", setId, h.id, mine.length, at);
  }
  for (const r of d.rules) if (r.action === "pass") done(r, "passed", r.to.length);

  // 4. What is kept stays sealed, exactly as it is.
  const kept = d.rules.filter((r) => r.action === "keep");
  for (const r of kept) done(r, "kept", 0);
  if (kept.length) log(db, ownerId, setId, "kept", setId, null, kept.length, at);

  db.prepare("UPDATE instruction_sets SET state = 'carried', carried_at = ?, result = ? WHERE id = ?").run(stamp, JSON.stringify(result), setId);
  log(db, ownerId, setId, "carried-out", setId, null, d.rules.length, at);
}

// ---------------------------------------------------------------- the side of a person something is passed on to

function instructionsFor(db: Db, userId: string) {
  const key = getBoxKey(db, userId)?.publicKey;
  if (!key) return [];
  // Nothing is shown before the set is carried out: a person is not told they are named.
  const rows = db
    .prepare(
      `SELECT h.id AS hid, h.released_at, h.opened_at, h.kept IS NOT NULL AS has_kept, s.id, s.epoch
       FROM instruction_heirs h JOIN instruction_sets s ON s.id = h.set_id WHERE h.public_key = ? AND h.released_at IS NOT NULL ORDER BY h.released_at DESC, s.id`,
    )
    .all(key) as Row[];
  return rows.map((r) => ({ setId: String(r.id), heirId: String(r.hid), epoch: Number(r.epoch), releasedAt: String(r.released_at), openedAt: str(r.opened_at), kept: Number(r.has_kept) === 1 }));
}

function myHandover(db: Db, userId: string, setId: string): { set: Row; heir: Row } {
  const key = getBoxKey(db, userId)?.publicKey;
  const set = db.prepare("SELECT * FROM instruction_sets WHERE id = ?").get(setId) as Row | undefined;
  const heir = set && key ? (db.prepare("SELECT * FROM instruction_heirs WHERE set_id = ? AND public_key = ? AND released_at IS NOT NULL").get(setId, key) as Row | undefined) : undefined;
  // The same answer whether there is no such set, it names someone else, or it has not been carried out.
  if (!set || !heir) throw new HttpError(404, "Nothing was passed on to you under this id.", "not_heir");
  return { set, heir };
}

/** The box sealed to this person, once the set is carried out. */
export function handoverFor(db: Db, userId: string, setId: string) {
  const { set, heir } = myHandover(db, userId, setId);
  return { heirId: String(heir.id), epoch: Number(set.epoch), handover: String(heir.handover) };
}

/** The person opened their hand-over in their browser and kept a copy under their own vault key. Written to the owner's log. */
export function markHandoverOpened(db: Db, userId: string, setId: string, kept: string, proof: string): void {
  const { set, heir } = myHandover(db, userId, setId);
  // Only the opened box gives this value, and its hash is in the directive the owner signed.
  if (instructionOpenHash(proof) !== String(heir.open_hash)) throw new HttpError(403, "This hand-over was not opened.", "not_opened");
  tx(db, () => {
    const first = !heir.opened_at;
    db.prepare("UPDATE instruction_heirs SET kept = ?, opened_at = COALESCE(opened_at, ?) WHERE id = ?").run(kept, new Date().toISOString(), String(heir.id));
    if (first) log(db, String(set.user_id), String(heir.id), "opened", setId, String(heir.id));
  });
}

/** The copy a person kept of their hand-over, under their own vault key. */
export function keptHandover(db: Db, userId: string, setId: string) {
  const { set, heir } = myHandover(db, userId, setId);
  if (!heir.kept) throw new HttpError(404, "You have not opened this hand-over yet.", "not_opened");
  return { heirId: String(heir.id), epoch: Number(set.epoch), kept: String(heir.kept), openedAt: str(heir.opened_at) };
}

/**
 * The folders passed on to a person whole, as they stand now, for the keys in
 * their hand-over. A memory the owner said to keep is left out even if it was
 * moved into such a folder later. Every reading is in the owner's log.
 */
export function handoverFolders(db: Db, userId: string, setId: string) {
  const { set, heir } = myHandover(db, userId, setId);
  if (!heir.opened_at) throw new HttpError(403, "Open your hand-over first.", "not_opened");
  const ownerId = String(set.user_id);
  const d = JSON.parse(String(set.directive)) as InstructionDirective;
  const held = new Set(d.rules.filter((r) => r.kind === "memory" && r.action === "keep").map((r) => r.id));
  const folder = db.prepare("SELECT id, meta FROM folders WHERE user_id = ? AND id = ?");
  const mems = db.prepare("SELECT id, folder_id, head, body FROM memories WHERE user_id = ? AND folder_id = ? ORDER BY updated_at DESC, id");
  const folders: { id: string; meta: string }[] = [];
  const memories: StoredMemory[] = [];
  for (const id of JSON.parse(String(heir.folder_ids)) as string[]) {
    const f = folder.get(ownerId, id) as Row | undefined;
    if (!f) continue;
    folders.push({ id: String(f.id), meta: String(f.meta) });
    for (const m of mems.all(ownerId, id) as Row[]) if (!held.has(String(m.id))) memories.push({ id: String(m.id), folderId: String(m.folder_id), head: String(m.head), body: String(m.body) });
  }
  if (folders.length) log(db, ownerId, String(heir.id), "read", setId, String(heir.id), memories.length);
  return { folders, memories };
}

// ---------------------------------------------------------------- everything a vault shows

export function instructionViews(db: Db, userId: string) {
  return { mine: ownerInstructions(db, userId), forMe: instructionsFor(db, userId) };
}
