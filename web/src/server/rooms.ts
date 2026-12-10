// Encrypted rooms on the server: a chain of signed entries per room, the
// invites that go vault to vault, and who may read which stretch of the chain.
// The server checks what it can without a key: that an entry is the next link
// (its number and the hash before it), that it is signed by the vault key of a
// member, that a new epoch names exactly the members who stay plus the vaults
// its writer let in, and that only the host drops a member who did not leave.
// It never holds a room key: messages, names and invites are boxes it cannot
// open (see @sigil/core room.ts). After a member leaves, no message is taken
// until a new epoch has changed the key. Every step goes into the read log of
// every member, and so into every seal.

import { canonicalJson, cleanRoomEntry, parseEpochBody, roomEntryHash, ROOM_MAX_ENTRIES, ROOM_MAX_MEMBERS, verifyRoomEntry, type RoomEntry, type RoomEpochBody, type SignedRoomEntry } from "@sigil/core";
import { tx, type Db } from "./db";
import { HttpError, logRead } from "./store";
import { userByBoxKey } from "./inbox";

type Row = Record<string, unknown>;

export const ROOMS_PER_HOUR = 20;
export const ROOM_INVITES_PER_HOUR = 40;
export const ROOM_PAGE = 500;

export type RoomMemberState = "invited" | "accepted" | "member" | "left" | "removed" | "declined" | "withdrawn";

export interface RoomView {
  id: string;
  state: "open" | "closed";
  /** Where this vault stands in the room. */
  mine: RoomMemberState;
  host: boolean;
  /** The host's signing key. */
  hostKey: string;
  epoch: number;
  head: { seq: number; hash: string };
  /** A member left and the key has not been changed yet: the next entry must be a new epoch. */
  stale: boolean;
  myKey: string;
  /** The box key of the vault that invited this one (null for the host). */
  inviterKey: string | null;
  invite: string | null;
  /** This side's own record, under its vault key. */
  box: string | null;
  /** The first and last entry this vault may read. */
  fromSeq: number | null;
  toSeq: number | null;
  members: number;
  /** Vaults this one invited that said yes: this vault lets them in with a new epoch. */
  waiting: { boxKey: string; answer: string }[];
  /** Vaults this one invited that have not answered. */
  pending: string[];
  createdAt: string;
  updatedAt: string;
}

const boxOf = (db: Db, userId: string) => (db.prepare("SELECT public_key FROM box_keys WHERE user_id = ?").get(userId) as Row | undefined)?.public_key as string | undefined;
const signOf = (db: Db, userId: string) => (db.prepare("SELECT public_key FROM sign_keys WHERE user_id = ?").get(userId) as Row | undefined)?.public_key as string | undefined;
const isOpen = (room: Row) => room.state === "open" && room.host_id != null;

function row(db: Db, userId: string, roomId: string): { room: Row; me: Row } {
  const room = db.prepare("SELECT * FROM rooms WHERE id = ?").get(roomId) as Row | undefined;
  const me = room ? (db.prepare("SELECT * FROM room_members WHERE room_id = ? AND user_id = ?").get(roomId, userId) as Row | undefined) : undefined;
  if (!room || !me || me.state === "withdrawn") throw new HttpError(404, "That room was not found.", "no_room");
  return { room, me };
}

function view(db: Db, room: Row, me: Row): RoomView {
  const userId = String(me.user_id);
  const active = me.state === "member";
  const mine = active ? (db.prepare("SELECT box_key, answer, state FROM room_members WHERE room_id = ? AND inviter_id = ? AND state IN ('invited', 'accepted')").all(String(room.id), userId) as Row[]) : [];
  return {
    id: String(room.id),
    state: isOpen(room) ? "open" : "closed",
    mine: me.state as RoomMemberState,
    host: room.host_id === userId,
    hostKey: String(room.host_key),
    epoch: Number(room.epoch),
    head: { seq: Number(room.head_seq), hash: String(room.head_hash) },
    stale: Number(room.stale) === 1,
    myKey: String(me.box_key),
    inviterKey: me.inviter_key == null ? null : String(me.inviter_key),
    invite: me.invite == null ? null : String(me.invite),
    box: me.box == null ? null : String(me.box),
    fromSeq: me.from_seq == null ? null : Number(me.from_seq),
    toSeq: me.to_seq == null ? null : Number(me.to_seq),
    members: Number((db.prepare("SELECT COUNT(*) AS n FROM room_members WHERE room_id = ? AND state = 'member'").get(String(room.id)) as Row).n),
    waiting: mine.filter((r) => r.state === "accepted").map((r) => ({ boxKey: String(r.box_key), answer: String(r.answer) })),
    pending: mine.filter((r) => r.state === "invited").map((r) => String(r.box_key)),
    createdAt: String(room.created_at),
    updatedAt: String(me.state === "member" ? room.updated_at : me.updated_at),
  };
}

function members(db: Db, roomId: string): Row[] {
  return db.prepare("SELECT * FROM room_members WHERE room_id = ? AND state = 'member'").all(roomId) as Row[];
}

function logAll(db: Db, roomId: string, userIds: Iterable<string>, step: string, count = 0, at = new Date()): void {
  for (const userId of new Set(userIds)) logRead(db, { appId: roomId, userId }, "meet", `room-${step}`, count, at);
}

export function listRooms(db: Db, userId: string): RoomView[] {
  const rows = db
    .prepare("SELECT m.* FROM room_members m JOIN rooms r ON r.id = m.room_id WHERE m.user_id = ? AND m.hidden = 0 AND m.state != 'withdrawn' ORDER BY r.created_at DESC LIMIT 100")
    .all(userId) as Row[];
  return rows.map((me) => view(db, db.prepare("SELECT * FROM rooms WHERE id = ?").get(String(me.room_id)) as Row, me));
}

export function getRoom(db: Db, userId: string, roomId: string): RoomView {
  const { room, me } = row(db, userId, roomId);
  return view(db, room, me);
}

/** The stretch of the chain this vault may read: from the epoch that admitted it to the entry that ended its time, if any. */
export function roomEntries(db: Db, userId: string, roomId: string, after = 0): { entries: SignedRoomEntry[]; head: { seq: number; hash: string }; more: boolean } {
  const { room, me } = row(db, userId, roomId);
  if (me.from_seq == null) throw new HttpError(403, "This vault is not in that room yet.", "not_member");
  const from = Math.max(Number(me.from_seq), Math.floor(after) + 1);
  const to = me.to_seq == null ? ROOM_MAX_ENTRIES + 1 : Number(me.to_seq);
  const rows = db.prepare("SELECT body, signature FROM room_entries WHERE room_id = ? AND seq >= ? AND seq <= ? ORDER BY seq LIMIT ?").all(roomId, from, to, ROOM_PAGE + 1) as Row[];
  return {
    entries: rows.slice(0, ROOM_PAGE).map((r) => ({ entry: JSON.parse(String(r.body)) as RoomEntry, signature: String(r.signature) })),
    head: { seq: Number(room.head_seq), hash: String(room.head_hash) },
    more: rows.length > ROOM_PAGE,
  };
}

/** The entry as signed: in its canonical form, by the key it names, and that key the caller's own vault key. */
function checked(db: Db, userId: string, roomId: string, input: SignedRoomEntry): { entry: RoomEntry; hash: string } {
  let entry: RoomEntry;
  try {
    entry = cleanRoomEntry(input.entry);
  } catch (err) {
    throw new HttpError(400, (err as Error).message, "bad_entry");
  }
  if (canonicalJson(entry) !== canonicalJson(input.entry) || entry.room !== roomId) throw new HttpError(400, "That entry is not in its signed form.", "bad_entry");
  if (entry.by !== signOf(db, userId)) throw new HttpError(403, "An entry is signed by the vault that sends it.", "not_yours");
  if (!verifyRoomEntry({ entry, signature: input.signature })) throw new HttpError(400, "The entry's signature does not check out.", "bad_signature");
  return { entry, hash: roomEntryHash(entry) };
}

function append(db: Db, entry: RoomEntry, hash: string, signature: string): void {
  db.prepare("INSERT INTO room_entries (room_id, seq, hash, epoch, kind, by_key, body, signature, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(entry.room, entry.seq, hash, entry.epoch, entry.kind, entry.by, JSON.stringify(entry), signature, entry.at);
}

function epochBody(entry: RoomEntry): RoomEpochBody {
  try {
    return parseEpochBody(entry.body);
  } catch (err) {
    throw new HttpError(400, (err as Error).message, "bad_entry");
  }
}

/** Opens a room with its first entry: epoch 1, the host alone. */
export function openRoom(db: Db, userId: string, input: SignedRoomEntry, at = new Date()): RoomView {
  return tx(db, () => {
    const roomId = String(input.entry?.room ?? "");
    const box = boxOf(db, userId);
    const sign = signOf(db, userId);
    if (!box || !sign) throw new HttpError(409, "Your vault has no keys yet. Reload it and try again.", "no_keys");
    const { entry, hash } = checked(db, userId, roomId, input);
    if (db.prepare("SELECT 1 FROM rooms WHERE id = ?").get(roomId)) throw new HttpError(409, "A room with this id already exists.");
    const recent = db.prepare("SELECT COUNT(*) AS n FROM rooms WHERE host_id = ? AND created_at > ?").get(userId, new Date(at.getTime() - 3600_000).toISOString()) as Row;
    if (Number(recent.n) >= ROOMS_PER_HOUR) throw new HttpError(429, `A vault may open ${ROOMS_PER_HOUR} rooms an hour.`, "room_limit");
    const body = entry.kind === "epoch" ? epochBody(entry) : null;
    if (!body || entry.seq !== 1 || entry.epoch !== 1 || body.host !== sign || body.roster.length !== 1 || body.roster[0].box !== box || body.roster[0].sign !== sign) {
      throw new HttpError(400, "A room opens with its host alone.", "bad_entry");
    }
    const t = at.toISOString();
    db.prepare("INSERT INTO rooms (id, host_id, host_key, epoch, head_seq, head_hash, stale, state, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, 0, 'open', ?, ?)").run(roomId, userId, sign, hash, t, t);
    db.prepare("INSERT INTO room_members (room_id, user_id, box_key, sign_key, state, from_seq, created_at, updated_at) VALUES (?, ?, ?, ?, 'member', 1, ?, ?)").run(roomId, userId, box, sign, t, t);
    append(db, entry, hash, input.signature);
    logAll(db, roomId, [userId], "opened", 0, at);
    return getRoom(db, userId, roomId);
  });
}

/** A member invites another vault by the box key in its vault code. The invite is a box only the two vaults can open. */
export function inviteToRoom(db: Db, userId: string, roomId: string, input: { toKey: string; invite: string }, at = new Date()): RoomView {
  return tx(db, () => {
    const { room, me } = row(db, userId, roomId);
    if (me.state !== "member") throw new HttpError(403, "Only a member invites to a room.", "not_member");
    if (!isOpen(room)) throw new HttpError(409, "This room is closed.", "closed");
    const peer = userByBoxKey(db, input.toKey);
    if (!peer) throw new HttpError(404, "No vault on this site has that vault code.", "no_vault");
    if (peer === userId) throw new HttpError(400, "That is your own vault code.", "self");
    const have = db.prepare("SELECT state FROM room_members WHERE room_id = ? AND user_id = ?").get(roomId, peer) as Row | undefined;
    if (have && (have.state === "member" || have.state === "invited" || have.state === "accepted")) {
      throw new HttpError(409, have.state === "member" ? "That vault is already in the room." : "That vault is already invited.", "already");
    }
    const taken = db.prepare("SELECT COUNT(*) AS n FROM room_members WHERE room_id = ? AND state IN ('member', 'invited', 'accepted')").get(roomId) as Row;
    if (Number(taken.n) >= ROOM_MAX_MEMBERS) throw new HttpError(409, `A room holds ${ROOM_MAX_MEMBERS} members.`, "room_full");
    const recent = db.prepare("SELECT COUNT(*) AS n FROM room_members WHERE inviter_id = ? AND created_at > ?").get(userId, new Date(at.getTime() - 3600_000).toISOString()) as Row;
    if (Number(recent.n) >= ROOM_INVITES_PER_HOUR) throw new HttpError(429, `A vault may send ${ROOM_INVITES_PER_HOUR} room invites an hour.`, "invite_limit");
    const t = at.toISOString();
    db.prepare("DELETE FROM room_members WHERE room_id = ? AND user_id = ?").run(roomId, peer);
    db.prepare("INSERT INTO room_members (room_id, user_id, box_key, state, inviter_id, inviter_key, invite, created_at, updated_at) VALUES (?, ?, ?, 'invited', ?, ?, ?, ?, ?)").run(roomId, peer, input.toKey, userId, String(me.box_key), input.invite, t, t);
    logAll(db, roomId, [userId, peer], "invited", 0, at);
    return view(db, room, me);
  });
}

/** The invited vault says yes. Its answer is a box for the vault that invited it, which lets it in with a new epoch. */
export function acceptRoom(db: Db, userId: string, roomId: string, input: { answer: string }, at = new Date()): RoomView {
  return tx(db, () => {
    const { room, me } = row(db, userId, roomId);
    if (me.state !== "invited") throw new HttpError(409, "This invite was already answered.", "answered");
    if (!isOpen(room)) throw new HttpError(409, "This room is closed.", "closed");
    if (!signOf(db, userId)) throw new HttpError(409, "Your vault has no signing key yet. Reload it and try again.", "no_keys");
    db.prepare("UPDATE room_members SET state = 'accepted', answer = ?, updated_at = ? WHERE room_id = ? AND user_id = ?").run(input.answer, at.toISOString(), roomId, userId);
    logAll(db, roomId, [userId, String(me.inviter_id)], "accepted", 0, at);
    return getRoom(db, userId, roomId);
  });
}

export function declineRoom(db: Db, userId: string, roomId: string, at = new Date()): void {
  tx(db, () => {
    const { me } = row(db, userId, roomId);
    if (me.state !== "invited" && me.state !== "accepted") throw new HttpError(409, "This invite was already answered.", "answered");
    db.prepare("UPDATE room_members SET state = 'declined', answer = NULL, hidden = 1, updated_at = ? WHERE room_id = ? AND user_id = ?").run(at.toISOString(), roomId, userId);
    logAll(db, roomId, [userId, String(me.inviter_id)], "declined", 0, at);
  });
}

/** The vault that invited takes an invite back before the other is let in. */
export function withdrawInvite(db: Db, userId: string, roomId: string, boxKey: string, at = new Date()): void {
  tx(db, () => {
    row(db, userId, roomId);
    const r = db.prepare("SELECT user_id FROM room_members WHERE room_id = ? AND box_key = ? AND inviter_id = ? AND state IN ('invited', 'accepted')").get(roomId, boxKey, userId) as Row | undefined;
    if (!r) throw new HttpError(404, "That invite was not found.", "no_invite");
    db.prepare("UPDATE room_members SET state = 'withdrawn', answer = NULL, updated_at = ? WHERE room_id = ? AND user_id = ?").run(at.toISOString(), roomId, String(r.user_id));
    logAll(db, roomId, [userId, String(r.user_id)], "withdrawn", 0, at);
  });
}

/** The next entry of a room: a message, a leave, or a new epoch. */
export function addRoomEntry(db: Db, userId: string, roomId: string, input: SignedRoomEntry, at = new Date()): RoomView {
  return tx(db, () => {
    const { room, me } = row(db, userId, roomId);
    if (me.state !== "member") throw new HttpError(403, "Only a member writes in a room.", "not_member");
    if (!isOpen(room)) throw new HttpError(409, "This room is closed.", "closed");
    const { entry, hash } = checked(db, userId, roomId, input);
    if (entry.by !== me.sign_key) throw new HttpError(403, "An entry is signed by the key the roster names.", "not_yours");
    if (entry.seq !== Number(room.head_seq) + 1 || entry.prev !== room.head_hash) throw new HttpError(409, "Another entry came first. Read the room again and sign once more.", "head_moved");
    const t = at.toISOString();
    const everyone = members(db, roomId).map((m) => String(m.user_id));

    if (entry.kind === "epoch") {
      const body = epochBody(entry);
      if (entry.epoch !== Number(room.epoch) + 1 || body.host !== room.host_key) throw new HttpError(400, "A new epoch follows the last one and keeps the host.", "bad_epoch");
      const now = members(db, roomId);
      const stays = new Set<string>();
      const admitted: { userId: string; sign: string }[] = [];
      for (const m of body.roster) {
        const uid = userByBoxKey(db, m.box);
        const r = uid ? (db.prepare("SELECT * FROM room_members WHERE room_id = ? AND user_id = ?").get(roomId, uid) as Row | undefined) : undefined;
        if (uid && r?.state === "member" && r.sign_key === m.sign) stays.add(uid);
        else if (uid && r?.state === "accepted" && r.inviter_id === userId && signOf(db, uid) === m.sign) admitted.push({ userId: uid, sign: m.sign });
        else throw new HttpError(400, "A new epoch names the members who stay and the vaults its writer let in, nobody else.", "bad_roster");
      }
      const dropped = now.filter((m) => !stays.has(String(m.user_id))).map((m) => String(m.user_id));
      if (dropped.length && room.host_id !== userId) throw new HttpError(403, "Only the host removes a member.", "not_host");
      if (dropped.includes(userId) || !stays.has(userId)) throw new HttpError(400, "A new epoch keeps its writer and the host.", "bad_roster");
      for (const uid of dropped) db.prepare("UPDATE room_members SET state = 'removed', to_seq = ?, updated_at = ? WHERE room_id = ? AND user_id = ?").run(entry.seq, t, roomId, uid);
      for (const a of admitted) db.prepare("UPDATE room_members SET state = 'member', sign_key = ?, from_seq = ?, to_seq = NULL, hidden = 0, updated_at = ? WHERE room_id = ? AND user_id = ?").run(a.sign, entry.seq, t, roomId, a.userId);
      db.prepare("UPDATE rooms SET epoch = ?, stale = 0 WHERE id = ?").run(entry.epoch, roomId);
      const all = [...everyone, ...admitted.map((a) => a.userId)];
      // One line per epoch in each log: who came in, who was removed, or the key alone changing after a leave.
      if (admitted.length) logAll(db, roomId, all, "joined", admitted.length, at);
      else if (dropped.length) logAll(db, roomId, all, "removed", dropped.length, at);
      else logAll(db, roomId, all, "rotated", 0, at);
    } else {
      if (entry.epoch !== Number(room.epoch)) throw new HttpError(409, "The room's key changed. Read the room again and sign once more.", "head_moved");
      if (entry.kind === "leave") {
        db.prepare("UPDATE room_members SET state = 'left', to_seq = ?, updated_at = ? WHERE room_id = ? AND user_id = ?").run(entry.seq, t, roomId, userId);
        if (room.host_id === userId) {
          db.prepare("UPDATE rooms SET state = 'closed' WHERE id = ?").run(roomId);
          db.prepare("UPDATE room_members SET state = 'withdrawn', answer = NULL, updated_at = ? WHERE room_id = ? AND state IN ('invited', 'accepted')").run(t, roomId);
          logAll(db, roomId, everyone, "closed", 0, at);
        } else {
          db.prepare("UPDATE rooms SET stale = 1 WHERE id = ?").run(roomId);
          db.prepare("UPDATE room_members SET state = 'withdrawn', answer = NULL, updated_at = ? WHERE room_id = ? AND inviter_id = ? AND state IN ('invited', 'accepted')").run(t, roomId, userId);
          logAll(db, roomId, everyone, "left", 0, at);
        }
      } else {
        if (Number(room.stale) === 1) throw new HttpError(409, "A member left. The room's key changes before the next message.", "room_stale");
        logAll(db, roomId, everyone, "said", 1, at);
      }
    }
    append(db, entry, hash, input.signature);
    db.prepare("UPDATE rooms SET head_seq = ?, head_hash = ?, updated_at = ? WHERE id = ?").run(entry.seq, hash, t, roomId);
    if (entry.seq >= ROOM_MAX_ENTRIES) db.prepare("UPDATE rooms SET state = 'closed' WHERE id = ?").run(roomId);
    return getRoom(db, userId, roomId);
  });
}

/** This side's own record of a room (where it keeps the transcript), under its vault key. */
export function setRoomBox(db: Db, userId: string, roomId: string, box: string, at = new Date()): void {
  tx(db, () => {
    const { me } = row(db, userId, roomId);
    if (me.from_seq == null) throw new HttpError(403, "This vault is not in that room yet.", "not_member");
    const first = me.box == null;
    db.prepare("UPDATE room_members SET box = ? WHERE room_id = ? AND user_id = ?").run(box, roomId, userId);
    if (first) logAll(db, roomId, [userId], "kept", 0, at);
  });
}

/** The owner takes a room they are no longer in off their list. A closed room goes once everyone has. */
export function removeRoom(db: Db, userId: string, roomId: string, at = new Date()): void {
  tx(db, () => {
    const { room, me } = row(db, userId, roomId);
    if (isOpen(room) && (me.state === "member" || me.state === "invited" || me.state === "accepted")) {
      throw new HttpError(409, me.state === "member" ? "Leave the room before removing it." : "Answer the invite before removing it.", "open_room");
    }
    db.prepare("UPDATE room_members SET hidden = 1, updated_at = ? WHERE room_id = ? AND user_id = ?").run(at.toISOString(), roomId, userId);
    const left = db.prepare("SELECT COUNT(*) AS n FROM room_members WHERE room_id = ? AND hidden = 0 AND state != 'withdrawn'").get(roomId) as Row;
    if (!isOpen(room) && Number(left.n) === 0) db.prepare("DELETE FROM rooms WHERE id = ?").run(roomId);
  });
}
