// Encrypted rooms, on the owner's device: opening a room, inviting another
// vault by its vault code, saying yes, writing, leaving, and the work an open
// vault does by itself (letting in the vaults it invited, changing the key
// after someone left, keeping the transcript up to date). Every entry is
// signed here with the vault key and every message is encrypted here under the
// room key of its epoch; the server passes on what it cannot open (see
// @sigil/core room.ts).

import {
  AAD,
  decryptJson,
  encodeBoxPublicKey,
  encryptJson,
  makeEpoch,
  makeLeave,
  makeSay,
  openRoomStep,
  parseVaultCode,
  randomId,
  readRoom,
  roomPairKey,
  roomTranscript,
  ROOM_MAX_MEMBERS,
  ROOM_NAME_CHARS,
  ROOM_NOTE_CHARS,
  sealRoomStep,
  signRoomJoin,
  vaultSigningKey,
  verifyRoomJoin,
  type BoxKeyPair,
  type Memory,
  type RoomAnswer,
  type RoomInvite,
  type RoomMember,
  type RoomState,
  type SignedRoomEntry,
  type SigningKey,
} from "@sigil/core";
import type { Api } from "./api";
import { createMemory, findOrCreateFolder, updateMemory, type Unlocked, type VaultData } from "./ops";

export const ROOMS_FOLDER = "Rooms";
export const ROOM_REF = "room";
/** A transcript kept as one memory holds this much text; a longer one keeps its newest lines. */
const TRANSCRIPT_CHARS = 1_500_000;

export interface ServerRoom {
  id: string;
  state: "open" | "closed";
  mine: "invited" | "accepted" | "member" | "left" | "removed" | "declined" | "withdrawn";
  host: boolean;
  hostKey: string;
  epoch: number;
  head: { seq: number; hash: string };
  stale: boolean;
  myKey: string;
  inviterKey: string | null;
  invite: string | null;
  box: string | null;
  fromSeq: number | null;
  toSeq: number | null;
  members: number;
  waiting: { boxKey: string; answer: string }[];
  pending: string[];
  createdAt: string;
  updatedAt: string;
}

/** This side's own record of a room, under its vault key: where it keeps the transcript. */
export interface RoomRecord {
  v: 1;
  memoryId?: string;
  /** The last entry the kept transcript holds. */
  keptSeq?: number;
}

export interface RoomView {
  id: string;
  server: ServerRoom;
  /** This vault's signing key. */
  me: string;
  /** What the invite says, for a room this vault was invited to. */
  invite: RoomInvite | null;
  /** The room as this vault reads it, once it is in. */
  state: RoomState | null;
  record: RoomRecord | null;
  /** The invite or this vault's record did not open. */
  broken: boolean;
}

function cleanRecord(v: unknown): RoomRecord | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  return {
    v: 1,
    ...(typeof o.memoryId === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(o.memoryId) ? { memoryId: o.memoryId } : {}),
    ...(Number.isInteger(o.keptSeq) ? { keptSeq: Number(o.keptSeq) } : {}),
  };
}

async function fetchEntries(api: Api, roomId: string): Promise<SignedRoomEntry[]> {
  const out: SignedRoomEntry[] = [];
  for (;;) {
    const r = await api.get<{ entries: SignedRoomEntry[]; more: boolean }>(`rooms/${roomId}/entries?after=${out.at(-1)?.entry.seq ?? 0}`);
    out.push(...r.entries);
    if (!r.more || !r.entries.length) return out;
  }
}

// What was read last, by room and reader, so a room nobody wrote in is not fetched and checked again every few seconds.
const seen = new Map<string, { at: string; state: RoomState }>();

/** What this vault can see of one room. Nothing here leaves the device. */
export async function openRoom(api: Api, vault: Unlocked, box: BoxKeyPair, room: ServerRoom, signer?: SigningKey): Promise<RoomView> {
  const key = signer ?? (await vaultSigningKey(vault.raw));
  const view: RoomView = { id: room.id, server: room, me: key.publicKey, invite: null, state: null, record: null, broken: false };
  if (room.invite && room.inviterKey) {
    try {
      view.invite = openRoomStep<RoomInvite>(roomPairKey(box, room.inviterKey, room.id), room.id, "invite", room.invite);
    } catch {
      view.broken = true;
    }
  }
  if (room.box) {
    try {
      view.record = cleanRecord(await decryptJson(vault.key, room.box, AAD.roomOwner(room.id)));
    } catch {
      view.broken = true;
    }
  }
  if (room.fromSeq == null) return view;
  const anchor = room.inviterKey ? view.invite?.sign : key.publicKey;
  if (!anchor) return view;
  const cacheKey = `${room.id}:${key.publicKey}`;
  const at = `${room.head.seq}:${room.head.hash}:${room.fromSeq}:${room.toSeq}`;
  const had = seen.get(cacheKey);
  if (had?.at === at) view.state = had.state;
  else {
    view.state = readRoom(room.id, await fetchEntries(api, room.id), { box, sign: key.publicKey }, anchor);
    seen.set(cacheKey, { at, state: view.state });
  }
  return view;
}

export async function listRooms(api: Api): Promise<ServerRoom[]> {
  return (await api.get<{ rooms: ServerRoom[] }>("rooms")).rooms;
}

export async function openRooms(api: Api, vault: Unlocked, box: BoxKeyPair, rooms: ServerRoom[]): Promise<RoomView[]> {
  const key = await vaultSigningKey(vault.raw);
  const out: RoomView[] = [];
  for (const r of rooms) out.push(await openRoom(api, vault, box, r, key));
  return out;
}

async function fresh(api: Api, vault: Unlocked, box: BoxKeyPair, roomId: string, key: SigningKey): Promise<RoomView> {
  const room = (await listRooms(api)).find((r) => r.id === roomId);
  if (!room) throw new Error("That room was not found.");
  return openRoom(api, vault, box, room, key);
}

const place = (v: RoomView, epoch: number) => ({ room: v.id, seq: v.state!.head.seq + 1, prev: v.state!.head.hash, epoch });

/** A room that reads cleanly up to the head the server names; anything else is not written into. */
function sound(v: RoomView): RoomState {
  const s = v.state;
  if (!s || !s.member || v.server.mine !== "member") throw new Error("This vault is not in that room.");
  if (s.problem) throw new Error(`This room does not check out, so nothing is written into it. ${s.problem}`);
  if (s.head.seq !== v.server.head.seq || s.head.hash !== v.server.head.hash) throw new Error("This room does not check out: the entries do not end where the server says they do.");
  return s;
}

const moved = (err: unknown) => {
  const code = (err as { code?: string }).code;
  return code === "head_moved" || code === "room_stale";
};

/** Opens a room: epoch 1, this vault alone, with a room key only it holds so far. */
export async function createRoom(api: Api, vault: Unlocked, box: BoxKeyPair, input: { name: string; me: string }): Promise<string> {
  const key = await vaultSigningKey(vault.raw);
  const id = randomId();
  const me: RoomMember = { box: encodeBoxPublicKey(box.publicKey), sign: key.publicKey };
  const name = input.name.replace(/\s+/g, " ").trim().slice(0, ROOM_NAME_CHARS);
  if (!name) throw new Error("Give the room a name.");
  const made = makeEpoch(key, { room: id, seq: 1, prev: null, epoch: 1 }, { host: key.publicKey, roster: [me], info: { name, names: { [key.publicKey]: input.me } } });
  await api.post("rooms", made.signed);
  return id;
}

/** Invites another vault by its vault code. The invite is encrypted between the two vaults; this vault lets them in once they say yes. */
export async function inviteToRoom(api: Api, vault: Unlocked, box: BoxKeyPair, roomId: string, input: { code: string; note: string }): Promise<void> {
  const key = await vaultSigningKey(vault.raw);
  const peer = parseVaultCode(input.code);
  const v = await fresh(api, vault, box, roomId, key);
  const s = sound(v);
  if (s.roster.length + v.server.pending.length + v.server.waiting.length >= ROOM_MAX_MEMBERS) throw new Error(`A room holds ${ROOM_MAX_MEMBERS} members.`);
  const invite: RoomInvite = { v: 1, room: s.name, from: s.names[key.publicKey] ?? "Another vault", sign: key.publicKey, note: input.note.trim().slice(0, ROOM_NOTE_CHARS), size: s.roster.length };
  await api.post(`rooms/${roomId}/invites`, { toKey: peer, invite: sealRoomStep(roomPairKey(box, peer, roomId), roomId, "invite", invite) });
}

export async function withdrawInvite(api: Api, roomId: string, boxKey: string): Promise<void> {
  await api.del(`rooms/${roomId}/invites/${boxKey}`);
}

/** Says yes to an invite: this vault's name and signing key go to the vault that invited it, with a proof signed by that key. */
export async function acceptRoom(api: Api, vault: Unlocked, box: BoxKeyPair, room: ServerRoom, input: { me: string }): Promise<void> {
  if (!room.inviterKey) throw new Error("This room has no invite to answer.");
  const key = await vaultSigningKey(vault.raw);
  const answer: RoomAnswer = { v: 1, name: input.me.replace(/\s+/g, " ").trim().slice(0, ROOM_NAME_CHARS) || "A member", sign: key.publicKey, proof: signRoomJoin(key, room.id, room.myKey) };
  await api.post(`rooms/${room.id}/accept`, { answer: sealRoomStep(roomPairKey(box, room.inviterKey, room.id), room.id, "answer", answer) });
}

export async function declineRoom(api: Api, roomId: string): Promise<void> {
  await api.post(`rooms/${roomId}/decline`);
}

export async function removeRoom(api: Api, roomId: string): Promise<void> {
  await api.del(`rooms/${roomId}`);
}

/**
 * A new epoch, when one is due: the vaults this one invited that said yes come
 * in, members who left go, and (for the host) `drop` is removed. The room key
 * is made new and sealed only to the roster that results. Returns whether an
 * epoch was written.
 */
async function turn(api: Api, box: BoxKeyPair, key: SigningKey, v: RoomView, drop?: string): Promise<boolean> {
  const s = sound(v);
  const names: Record<string, string> = { ...s.names };
  const roster = s.roster.filter((m) => !s.leavers.includes(m.sign) && m.sign !== drop);
  let joined = 0;
  for (const w of v.server.waiting) {
    if (roster.length >= ROOM_MAX_MEMBERS) break;
    try {
      const ans = openRoomStep<RoomAnswer>(roomPairKey(box, w.boxKey, v.id), v.id, "answer", w.answer);
      // The joiner's signing key counts only with its own proof over this room and the box key the invite went to.
      if (!verifyRoomJoin(ans.sign, v.id, w.boxKey, ans.proof) || roster.some((m) => m.sign === ans.sign || m.box === w.boxKey)) continue;
      roster.push({ box: w.boxKey, sign: ans.sign });
      names[ans.sign] = ans.name;
      joined++;
    } catch {
      // An answer that does not open was not written by the vault that was invited: it is left out.
    }
  }
  if (!joined && roster.length === s.roster.length) return false;
  const made = makeEpoch(key, place(v, s.epoch + 1), { host: s.host, roster, info: { name: s.name, names } });
  await api.post(`rooms/${v.id}/entries`, made.signed);
  return true;
}

/** Runs `write` on the room as it stands now; when another entry came first, reads again and signs once more. */
async function write<T>(api: Api, vault: Unlocked, box: BoxKeyPair, roomId: string, fn: (v: RoomView, key: SigningKey) => Promise<T>): Promise<T> {
  const key = await vaultSigningKey(vault.raw);
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(await fresh(api, vault, box, roomId, key), key);
    } catch (err) {
      if (!moved(err) || attempt >= 4) throw err;
    }
  }
}

/** Says one thing in a room. If the key is due to change (someone left, or someone this vault invited said yes), it changes first. */
export async function say(api: Api, vault: Unlocked, box: BoxKeyPair, roomId: string, text: string): Promise<void> {
  await write(api, vault, box, roomId, async (v, key) => {
    let s = sound(v);
    if (v.server.stale || v.server.waiting.length) {
      if (await turn(api, box, key, v)) {
        v = await fresh(api, vault, box, roomId, key);
        s = sound(v);
      }
    }
    await api.post(`rooms/${roomId}/entries`, makeSay(key, place(v, s.epoch), s.key!, text));
  });
}

/** Leaves a room with a signed entry. The members who stay change the key; the host's leave closes the room for everyone. */
export async function leaveRoom(api: Api, vault: Unlocked, box: BoxKeyPair, roomId: string, data?: Pick<VaultData, "folders" | "memories" | "thinking">): Promise<Kept | null> {
  await write(api, vault, box, roomId, async (v, key) => {
    if (v.server.mine !== "member") throw new Error("This vault is not in that room.");
    const s = v.state;
    const whole = !!s && !s.problem && s.head.seq === v.server.head.seq && s.head.hash === v.server.head.hash;
    // A room that does not check out can still be left: a leave says only that this vault goes, so it follows the head the server names.
    const at = whole ? place(v, s.epoch) : { room: v.id, seq: v.server.head.seq + 1, prev: v.server.head.hash, epoch: v.server.epoch };
    await api.post(`rooms/${roomId}/entries`, makeLeave(key, at));
  });
  if (!data) return null;
  // The one who goes takes the transcript along: everything it could read, its own leave included.
  const after = await fresh(api, vault, box, roomId, await vaultSigningKey(vault.raw));
  return after.state?.lines.length ? keepTranscript(api, vault, data, after) : null;
}

/** The host removes a member: a new epoch without them, and a new key they never get. */
export async function removeMember(api: Api, vault: Unlocked, box: BoxKeyPair, roomId: string, sign: string): Promise<void> {
  await write(api, vault, box, roomId, async (v, key) => {
    if (!v.server.host) throw new Error("Only the host removes a member.");
    if (sign === key.publicKey) throw new Error("The host closes the room instead of removing itself.");
    await turn(api, box, key, v, sign);
  });
}

/** Keeps the transcript as one encrypted memory in the Rooms folder (made the first time), and brings it up to date after that. */
export async function keepTranscript(api: Api, vault: Unlocked, data: Pick<VaultData, "folders" | "memories" | "thinking">, v: RoomView): Promise<Kept> {
  if (!v.state || !v.state.lines.length) throw new Error("There is nothing to keep yet.");
  const t = roomTranscript(v.state, v.me);
  const body = t.body.length > TRANSCRIPT_CHARS ? `${t.body.slice(0, t.body.indexOf("\n"))}\n\nThe newest lines of a long room.\n${t.body.slice(-TRANSCRIPT_CHARS)}` : t.body;
  const { folder, created } = await findOrCreateFolder(api, vault, data.folders, ROOMS_FOLDER);
  const have = v.record?.memoryId ? data.memories.find((m) => m.id === v.record!.memoryId && !m.pending) : undefined;
  const memory = have
    ? await updateMemory(api, created ? [...data.folders, folder] : data.folders, have, { title: t.title, body }, data.thinking.graceDays)
    : await createMemory(api, folder, { title: t.title, body, tags: ["room"], source: { kind: "note", ref: ROOM_REF } }, data.thinking.graceDays);
  const record: RoomRecord = { v: 1, memoryId: memory.id, keptSeq: v.state.head.seq };
  await api.put(`rooms/${v.id}/box`, { box: await encryptJson(vault.key, record, AAD.roomOwner(v.id)) });
  return { memory, folder, created };
}

export interface Kept {
  memory: Memory;
  folder: VaultData["folders"][number];
  created: boolean;
}

/** The vault's data with a kept transcript in it: its memory, and the Rooms folder the first time. */
export function applyKept<T extends Pick<VaultData, "folders" | "memories">>(d: T, k: Kept): T {
  return {
    ...d,
    folders: d.folders.some((f) => f.id === k.folder.id) ? d.folders : [...d.folders, k.folder],
    memories: d.memories.some((m) => m.id === k.memory.id) ? d.memories.map((m) => (m.id === k.memory.id ? k.memory : m)) : [k.memory, ...d.memories],
  };
}

export interface Tended {
  /** How many rooms got a new epoch from this vault. */
  turned: number;
  /** Transcripts brought up to date in this vault. */
  kept: Kept[];
}

/**
 * The work an open vault does on its own: lets in the vaults it invited that
 * said yes, changes the key of a room someone left, and brings every
 * transcript it keeps up to date.
 */
export async function tendRooms(api: Api, vault: Unlocked, box: BoxKeyPair, data?: Pick<VaultData, "folders" | "memories" | "thinking">): Promise<Tended> {
  const key = await vaultSigningKey(vault.raw);
  const out: Tended = { turned: 0, kept: [] };
  for (const room of await listRooms(api)) {
    try {
      let v: RoomView | null = null;
      if (room.mine === "member" && room.state === "open" && (room.stale || room.waiting.length)) {
        v = await openRoom(api, vault, box, room, key);
        try {
          if (await turn(api, box, key, v)) {
            out.turned++;
            v = await fresh(api, vault, box, room.id, key);
          }
        } catch (err) {
          if (!moved(err)) throw err;
          // Another member's vault changed the key first.
          v = await fresh(api, vault, box, room.id, key);
        }
      }
      if (data && room.box && room.fromSeq != null) {
        v ??= await openRoom(api, vault, box, room, key);
        if (v.record?.memoryId && v.state && !v.state.problem && v.state.head.seq > (v.record.keptSeq ?? 0)) {
          const kept = await keepTranscript(api, vault, data, v);
          out.kept.push(kept);
          data = applyKept(data, kept);
        }
      }
    } catch {
      // One room that does not check out does not stop the others; it shows its problem in the tab.
    }
  }
  return out;
}
