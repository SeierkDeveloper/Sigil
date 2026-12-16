// Time capsules on the server: what a capsule's owner sealed, who it is for,
// and the one thing the node decides for the locks it keeps: whether the date
// has come, or the owner's legacy plan has been released.
//
// Everything stored here is a sealed box or an envelope under a key the node
// never holds, plus public keys, the date and times. Until a capsule is
// unlocked the node hands out neither the box with its key nor its content.
// For a capsule opened by people the node holds no box of the key at all: it
// carries the confirmers' shares, each sealed to the person it is for, and
// counts them.

import { capsuleOpenHash } from "@sigil/core";
import { tx, type Db } from "./db";
import { HttpError, logRead } from "./store";
import { getBoxKey, userByBoxKey } from "./inbox";

type Row = Record<string, unknown>;
const str = (v: unknown) => (v == null ? null : String(v));

/** The read log's app id for steps the owner takes on their own capsules, and for the node's own (a date that came). */
export const CAPSULE_OWNER = "capsule";
/** How many capsules one vault may keep sealed at a time. */
export const MAX_CAPSULES = 500;

// ---------------------------------------------------------------- the clock

let aheadMs = 0;

/**
 * The node's clock for capsules. It is the machine's clock. Only a node run for
 * tests (SIGIL_DEV_TOOLS=on with local seals, never a hosted node) can move it
 * ahead, so a test can let years pass.
 */
export function capsuleNow(): number {
  return Date.now() + aheadMs;
}

export function setCapsuleClockAhead(ms: number): void {
  aheadMs = Math.max(0, Math.floor(ms));
}

function log(db: Db, ownerId: string, who: string, step: string, capsuleId: string, count = 1): void {
  // Written under the log kind the legacy plan and recovery use, so every step is sealed with the hour like theirs.
  logRead(db, { appId: who, userId: ownerId }, "legacy", `capsule-${step}.${capsuleId}`, count, new Date());
}

// ---------------------------------------------------------------- whether a capsule is unlocked

function met(db: Db, c: Row, at: number): boolean {
  if (c.unlocked_at) return true;
  if (c.lock === "time") return c.opens_at != null && at >= Date.parse(String(c.opens_at));
  if (c.lock === "legacy") return !!db.prepare("SELECT 1 FROM legacy_plans WHERE user_id = ? AND released_at IS NOT NULL").get(String(c.user_id));
  const n = db.prepare("SELECT COUNT(*) AS n FROM capsule_confirmers WHERE capsule_id = ? AND confirmed_at IS NOT NULL").get(String(c.id)) as Row;
  return Number(n.n) >= Number(c.threshold);
}

const UNLOCK_STEP: Record<string, string> = { time: "date-came", legacy: "legacy-released", people: "confirmed-enough" };

/** Marks one capsule unlocked, once, and writes it to the owner's log. Runs inside the caller's transaction. */
function unlock(db: Db, c: Row, at: number): void {
  const r = db.prepare("UPDATE capsules SET unlocked_at = ? WHERE id = ? AND unlocked_at IS NULL").run(new Date(at).toISOString(), String(c.id));
  if (r.changes > 0) log(db, String(c.user_id), String(c.id), UNLOCK_STEP[String(c.lock)] ?? "unlocked", String(c.id));
}

/**
 * Unlocks every capsule whose date has come or whose event happened, once
 * each. An unlocked capsule stays unlocked. Runs on the server's timer and
 * before any capsule request.
 */
export function capsuleTick(db: Db, at = capsuleNow()): void {
  const waiting = db.prepare("SELECT * FROM capsules WHERE unlocked_at IS NULL AND (lock != 'time' OR opens_at <= ?)").all(new Date(at).toISOString()) as Row[];
  const due = waiting.filter((c) => met(db, c, at));
  if (due.length === 0) return;
  tx(db, () => {
    for (const c of due) unlock(db, c, at);
  });
}

/** The owner's legacy plan was released just now: their capsules that wait for it unlock, even if the owner comes back later. Inside the caller's transaction. */
export function unlockLegacyCapsules(db: Db, ownerId: string): void {
  const rows = db.prepare("SELECT * FROM capsules WHERE user_id = ? AND lock = 'legacy' AND unlocked_at IS NULL").all(ownerId) as Row[];
  for (const c of rows) unlock(db, c, capsuleNow());
}

// ---------------------------------------------------------------- the owner's side

export interface CapsuleInput {
  id: string;
  lock: "time" | "legacy" | "people";
  opensAt: string | null;
  threshold: number | null;
  openHash: string;
  ownerBox: string;
  content: string;
  recipients: { id: string; publicKey: string; note: string; keyBox: string | null }[];
  confirmers: { id: string; publicKey: string; share: string }[];
}

/** Keeps a capsule sealed on the owner's device. It cannot be changed afterwards, only thrown away. */
export function saveCapsule(db: Db, userId: string, c: CapsuleInput): void {
  tx(db, () => {
    if (db.prepare("SELECT 1 FROM capsules WHERE id = ?").get(c.id)) throw new HttpError(409, "A capsule with this id already exists.", "taken");
    const mine = db.prepare("SELECT COUNT(*) AS n FROM capsules WHERE user_id = ?").get(userId) as Row;
    if (Number(mine.n) >= MAX_CAPSULES) throw new HttpError(400, `A vault keeps up to ${MAX_CAPSULES} capsules. Throw one away to seal another.`, "full");
    const distinct = (list: string[]) => new Set(list).size === list.length;
    if (!distinct(c.recipients.map((r) => r.id)) || !distinct(c.recipients.map((r) => r.publicKey))) throw new HttpError(400, "A person is listed twice.", "invalid");
    if (!distinct(c.confirmers.map((r) => r.id)) || !distinct(c.confirmers.map((r) => r.publicKey))) throw new HttpError(400, "A person is listed twice.", "invalid");
    const ownKey = getBoxKey(db, userId)?.publicKey;
    if (c.lock === "people") {
      if (c.confirmers.length < 1) throw new HttpError(400, "Add at least one person to confirm the event.", "invalid");
      if (c.threshold == null || c.threshold < 1 || c.threshold > c.confirmers.length) throw new HttpError(400, "The number of people needed must be between 1 and the number of people asked.", "invalid");
      // The key exists only as shares with the confirmers: a box of the whole key is refused.
      if (c.recipients.some((r) => r.keyBox)) throw new HttpError(400, "A capsule opened by people has no key box.", "invalid");
      if (c.confirmers.some((x) => x.publicKey === ownKey)) throw new HttpError(400, "You cannot confirm your own event. Ask someone else.", "own_vault");
      if (c.opensAt) throw new HttpError(400, "A capsule opened by people has no date.", "invalid");
    } else {
      if (c.confirmers.length || c.threshold != null) throw new HttpError(400, "Only a capsule opened by people has people who confirm.", "invalid");
      if (c.recipients.some((r) => !r.keyBox)) throw new HttpError(400, "Every person the capsule is for needs a key box.", "invalid");
      if (c.lock === "time") {
        if (!c.opensAt || !Number.isFinite(Date.parse(c.opensAt))) throw new HttpError(400, "Choose when the capsule opens.", "invalid");
        if (Date.parse(c.opensAt) <= capsuleNow()) throw new HttpError(400, "That date has already passed. Choose one that is still to come.", "past");
      } else {
        if (c.opensAt) throw new HttpError(400, "A capsule that waits for your legacy plan has no date.", "invalid");
        if (!db.prepare("SELECT 1 FROM legacy_plans WHERE user_id = ?").get(userId)) throw new HttpError(400, "You have no legacy plan yet. Make one under Legacy first, or choose another way to open the capsule.", "no_plan");
      }
    }
    const at = new Date().toISOString();
    db.prepare("INSERT INTO capsules (id, user_id, lock, opens_at, threshold, open_hash, owner_box, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      c.id,
      userId,
      c.lock,
      c.lock === "time" ? new Date(Date.parse(c.opensAt!)).toISOString() : null,
      c.lock === "people" ? c.threshold : null,
      c.openHash,
      c.ownerBox,
      c.content,
      at,
    );
    const person = db.prepare("INSERT INTO capsule_recipients (id, capsule_id, public_key, note, key_box, created_at) VALUES (?, ?, ?, ?, ?, ?)");
    for (const r of c.recipients) {
      if (db.prepare("SELECT 1 FROM capsule_recipients WHERE id = ?").get(r.id)) throw new HttpError(409, "A person's id is already in use. Seal the capsule again.", "taken");
      person.run(r.id, c.id, r.publicKey, r.note, r.keyBox, at);
    }
    const confirmer = db.prepare("INSERT INTO capsule_confirmers (id, capsule_id, public_key, share, created_at) VALUES (?, ?, ?, ?, ?)");
    for (const x of c.confirmers) {
      if (db.prepare("SELECT 1 FROM capsule_confirmers WHERE id = ?").get(x.id)) throw new HttpError(409, "A person's id is already in use. Seal the capsule again.", "taken");
      confirmer.run(x.id, c.id, x.publicKey, x.share, at);
    }
    log(db, userId, CAPSULE_OWNER, "sealed", c.id, c.recipients.length);
  });
}

/** Throws a capsule away: everything sealed for it is deleted. Not once someone has opened it; then it is theirs. */
export function discardCapsule(db: Db, userId: string, capsuleId: string): void {
  tx(db, () => {
    const c = db.prepare("SELECT id FROM capsules WHERE id = ? AND user_id = ?").get(capsuleId, userId) as Row | undefined;
    if (!c) throw new HttpError(404, "This capsule does not exist.", "not_found");
    if (db.prepare("SELECT 1 FROM capsule_recipients WHERE capsule_id = ? AND opened_at IS NOT NULL").get(capsuleId)) {
      throw new HttpError(409, "This capsule was already opened. What was in it stays with the person who opened it.", "opened");
    }
    db.prepare("DELETE FROM capsules WHERE id = ?").run(capsuleId);
    log(db, userId, CAPSULE_OWNER, "thrown-away", capsuleId);
  });
}

function ownerCapsules(db: Db, userId: string) {
  const rows = db.prepare("SELECT * FROM capsules WHERE user_id = ? ORDER BY created_at DESC, id").all(userId) as Row[];
  const hasVault = (key: unknown) => userByBoxKey(db, String(key)) != null;
  return rows.map((c) => ({
    id: String(c.id),
    lock: String(c.lock) as CapsuleInput["lock"],
    opensAt: str(c.opens_at),
    threshold: c.threshold == null ? null : Number(c.threshold),
    ownerBox: String(c.owner_box),
    createdAt: String(c.created_at),
    unlockedAt: str(c.unlocked_at),
    recipients: (db.prepare("SELECT id, public_key, opened_at FROM capsule_recipients WHERE capsule_id = ? ORDER BY rowid").all(String(c.id)) as Row[]).map((r) => ({
      id: String(r.id),
      hasVault: hasVault(r.public_key),
      openedAt: str(r.opened_at),
    })),
    confirmers: (db.prepare("SELECT id, public_key, confirmed_at FROM capsule_confirmers WHERE capsule_id = ? ORDER BY rowid").all(String(c.id)) as Row[]).map((x) => ({
      id: String(x.id),
      hasVault: hasVault(x.public_key),
      confirmedAt: str(x.confirmed_at),
    })),
  }));
}

// ---------------------------------------------------------------- the side of a person a capsule is for

function confirmedCount(db: Db, capsuleId: string): number {
  return Number((db.prepare("SELECT COUNT(*) AS n FROM capsule_confirmers WHERE capsule_id = ? AND confirmed_at IS NOT NULL").get(capsuleId) as Row).n);
}

function capsulesFor(db: Db, userId: string) {
  const key = getBoxKey(db, userId)?.publicKey;
  if (!key) return [];
  const rows = db
    .prepare(
      `SELECT r.id AS rid, r.note, r.opened_at, r.kept IS NOT NULL AS has_kept, c.id, c.lock, c.opens_at, c.threshold, c.unlocked_at, c.created_at
       FROM capsule_recipients r JOIN capsules c ON c.id = r.capsule_id WHERE r.public_key = ? ORDER BY c.created_at DESC, c.id`,
    )
    .all(key) as Row[];
  return rows.map((r) => ({
    capsuleId: String(r.id),
    recipientId: String(r.rid),
    lock: String(r.lock) as CapsuleInput["lock"],
    note: String(r.note),
    opensAt: str(r.opens_at),
    threshold: r.threshold == null ? null : Number(r.threshold),
    confirmed: r.lock === "people" ? confirmedCount(db, String(r.id)) : null,
    state: r.unlocked_at ? ("open" as const) : ("locked" as const),
    unlockedAt: str(r.unlocked_at),
    openedAt: str(r.opened_at),
    kept: Number(r.has_kept) === 1,
    createdAt: String(r.created_at),
  }));
}

function myRecipient(db: Db, userId: string, capsuleId: string): { capsule: Row; person: Row } {
  const key = getBoxKey(db, userId)?.publicKey;
  const capsule = db.prepare("SELECT * FROM capsules WHERE id = ?").get(capsuleId) as Row | undefined;
  const person = capsule && key ? (db.prepare("SELECT * FROM capsule_recipients WHERE capsule_id = ? AND public_key = ?").get(capsuleId, key) as Row | undefined) : undefined;
  if (!capsule || !person) throw new HttpError(404, "There is no capsule for you with this id.", "not_recipient");
  return { capsule, person };
}

function needUnlocked(db: Db, capsule: Row): Row {
  capsuleTick(db);
  const c = db.prepare("SELECT * FROM capsules WHERE id = ?").get(String(capsule.id)) as Row;
  if (!c.unlocked_at) {
    const why =
      c.lock === "time"
        ? "This capsule is still locked: its date has not come."
        : c.lock === "legacy"
          ? "This capsule is still locked: it waits for its owner's legacy plan to be released."
          : "This capsule is still locked: not enough people have confirmed.";
    throw new HttpError(403, why, "locked");
  }
  return c;
}

/** What opens an unlocked capsule in the person's browser: the content, and the key box or the shares sealed to them. */
export function capsuleContent(db: Db, userId: string, capsuleId: string) {
  const { capsule, person } = myRecipient(db, userId, capsuleId);
  const c = needUnlocked(db, capsule);
  const passes = (db.prepare("SELECT from_id, sealed FROM capsule_passes WHERE capsule_id = ? AND to_id = ? ORDER BY created_at, rowid").all(capsuleId, String(person.id)) as Row[]).map((p) => ({
    from: String(p.from_id),
    sealed: String(p.sealed),
  }));
  return { recipientId: String(person.id), content: String(c.content), keyBox: str(person.key_box), passes };
}

/** The person opened the capsule in their browser and kept a copy under their own vault key. Written to the owner's log. */
export function markCapsuleOpened(db: Db, userId: string, capsuleId: string, kept: string, proof: string): void {
  const { capsule, person } = myRecipient(db, userId, capsuleId);
  const c = needUnlocked(db, capsule);
  // Only the capsule key gives this proof, so the log says "opened" only when it was.
  if (capsuleOpenHash(proof) !== String(c.open_hash)) throw new HttpError(403, "This capsule was not opened with its key.", "not_opened");
  tx(db, () => {
    const first = !person.opened_at;
    db.prepare("UPDATE capsule_recipients SET kept = ?, opened_at = COALESCE(opened_at, ?) WHERE id = ?").run(kept, new Date().toISOString(), String(person.id));
    if (first) log(db, String(c.user_id), String(person.id), "opened", capsuleId);
  });
}

/** The copy a person kept of a capsule they opened, under their own vault key. */
export function keptCapsule(db: Db, userId: string, capsuleId: string) {
  const { person } = myRecipient(db, userId, capsuleId);
  if (!person.kept) throw new HttpError(404, "You have not opened this capsule yet.", "not_opened");
  return { recipientId: String(person.id), kept: String(person.kept), openedAt: str(person.opened_at) };
}

// ---------------------------------------------------------------- the side of a person asked to confirm

function capsulesToConfirm(db: Db, userId: string) {
  const key = getBoxKey(db, userId)?.publicKey;
  if (!key) return [];
  const rows = db
    .prepare(
      `SELECT x.id AS xid, x.share, x.confirmed_at, c.id, c.threshold, c.unlocked_at, c.created_at
       FROM capsule_confirmers x JOIN capsules c ON c.id = x.capsule_id WHERE x.public_key = ? ORDER BY c.created_at DESC, c.id`,
    )
    .all(key) as Row[];
  return rows.map((r) => ({
    capsuleId: String(r.id),
    confirmerId: String(r.xid),
    share: String(r.share),
    confirmedAt: str(r.confirmed_at),
    confirmed: confirmedCount(db, String(r.id)),
    threshold: Number(r.threshold),
    unlockedAt: str(r.unlocked_at),
    createdAt: String(r.created_at),
  }));
}

/**
 * A person the owner asked says the event happened. Their browser opened their
 * share and sealed it again to every person the capsule is for; the node keeps
 * those boxes and counts the confirmation. It cannot be taken back.
 */
export function confirmCapsule(db: Db, userId: string, capsuleId: string, passes: { to: string; sealed: string }[]): void {
  const key = getBoxKey(db, userId)?.publicKey;
  tx(db, () => {
    const c = db.prepare("SELECT * FROM capsules WHERE id = ? AND lock = 'people'").get(capsuleId) as Row | undefined;
    const me = c && key ? (db.prepare("SELECT * FROM capsule_confirmers WHERE capsule_id = ? AND public_key = ?").get(capsuleId, key) as Row | undefined) : undefined;
    if (!c || !me) throw new HttpError(404, "Nobody asked you to confirm a capsule with this id.", "not_confirmer");
    if (me.confirmed_at) throw new HttpError(409, "You already confirmed this.", "confirmed");
    const recipients = (db.prepare("SELECT id FROM capsule_recipients WHERE capsule_id = ?").all(capsuleId) as Row[]).map((r) => String(r.id));
    const to = passes.map((p) => p.to);
    if (new Set(to).size !== to.length || to.length !== recipients.length || !recipients.every((r) => to.includes(r))) {
      throw new HttpError(400, "A confirmation carries your share for every person the capsule is for.", "invalid");
    }
    const at = new Date().toISOString();
    const ins = db.prepare("INSERT INTO capsule_passes (capsule_id, from_id, to_id, sealed, created_at) VALUES (?, ?, ?, ?, ?)");
    for (const p of passes) ins.run(capsuleId, String(me.id), p.to, p.sealed, at);
    db.prepare("UPDATE capsule_confirmers SET confirmed_at = ? WHERE id = ?").run(at, String(me.id));
    log(db, String(c.user_id), String(me.id), "confirmed", capsuleId, confirmedCount(db, capsuleId));
    if (met(db, c, capsuleNow())) unlock(db, c, capsuleNow());
  });
}

// ---------------------------------------------------------------- everything a vault shows

export function capsuleViews(db: Db, userId: string) {
  capsuleTick(db);
  return { now: new Date(capsuleNow()).toISOString(), mine: ownerCapsules(db, userId), forMe: capsulesFor(db, userId), toConfirm: capsulesToConfirm(db, userId) };
}
