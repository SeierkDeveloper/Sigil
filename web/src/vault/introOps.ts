// Introductions, on the owner's device: the card (kept under the vault key),
// the work an open vault does by itself (answering comparisons from the pool,
// starting its own, counting the answers), the owner's yes or no, and the room
// the two open once both said yes. Every list is blinded here before it leaves,
// every count is made here, and every step is encrypted between the two sides
// (see @sigil/core introduce.ts). The server ranks nothing and reads nothing.

import {
  AAD,
  boxKeyPairFromSecret,
  cleanIntroCard,
  decryptJson,
  encodeBoxPublicKey,
  encryptJson,
  finishIntro,
  flipCounts,
  formatVaultCode,
  fromBase64Url,
  introCardProblem,
  introFit,
  introKeyPair,
  introPairKey,
  introPoints,
  makeIntroAnswer,
  makeIntroQuery,
  newBoxKeyPair,
  newIntroSecret,
  openIntroStep,
  overlapCounts,
  randomId,
  rankIntros,
  readIntroRequest,
  sameCounts,
  sealIntroStep,
  toBase64Url,
  INTRO_MIN_POINTS,
  INTRO_NOTE_CHARS,
  type BoxKeyPair,
  type IntroAnswer,
  type IntroCard,
  type IntroCounts,
  type IntroOverlap,
  type IntroQuery,
  type IntroReply,
  type IntroReputation,
  type IntroRequest,
} from "@sigil/core";
import type { Api } from "./api";
import type { Unlocked } from "./ops";
import * as rooms from "./roomOps";

export interface ServerCard {
  open: boolean;
  introKey: string;
  box: string;
  reputation: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ServerIntro {
  id: string;
  role: "seeker" | "candidate";
  state: "compared" | "sent" | "connected" | "withdrawn" | "closed";
  eph: string;
  peerIntroKey: string | null;
  query: string | null;
  request: string | null;
  reply: string | null;
  box: string | null;
  reputation: IntroReputation | null;
  peerKey: string | null;
  roomId: string | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** The asking side's own record, under its vault key. */
export interface SeekerRecord {
  v: 1;
  /** The fresh key this introduction is written from. */
  eph: string;
  /** The blinding secret, kept only until the answer is counted. */
  secret?: string;
  counts?: IntroCounts;
  /** The other side's lists, blinded by both, for the introduction if the owner says yes. */
  about?: string;
  seeking?: string;
  /** The line the owner sent with their yes. */
  note?: string;
  roomInvited?: boolean;
}

/** The answering side's own record: the secret, kept only until the owner answers, and the lists it was used on. */
export interface CandidateRecord {
  v: 1;
  secret?: string;
  about: string[];
  seeking: string[];
  /** What the two share, in this owner's words, kept once they said yes. */
  overlap?: IntroOverlap;
  note?: string;
}

export interface IntroView {
  id: string;
  role: ServerIntro["role"];
  state: ServerIntro["state"];
  server: ServerIntro;
  /** The fit from 0 to 100, counted on this device. */
  fit: number | null;
  counts: IntroCounts | null;
  /** A comparison too weak to show: it lapses on its own. */
  below: boolean;
  reputation: IntroReputation | null;
  /** The name and line the other side sent with their yes. */
  peerName: string | null;
  peerNote: string;
  /** What the two share, in the other side's words for a request, in this side's words once this side said yes. */
  overlap: IntroOverlap | null;
  /** For a request: whether the counts it carries are the ones this vault counted. */
  checked: boolean;
  /** The line this side sent with its own yes. */
  myNote: string;
  record: SeekerRecord | CandidateRecord | null;
  /** A step or a record did not open. */
  broken: boolean;
}

const pairs = new Map<string, Promise<BoxKeyPair>>();

/** This vault's introduction key pair, made from its vault key (the same on every device). */
export function introKeys(vault: Unlocked): Promise<BoxKeyPair> {
  const id = toBase64Url(vault.raw.slice(0, 8));
  let p = pairs.get(id);
  if (!p) {
    p = introKeyPair(vault.raw);
    pairs.set(id, p);
  }
  return p;
}

export interface CardState {
  card: IntroCard | null;
  open: boolean;
  server: ServerCard | null;
}

export async function loadCard(api: Api, vault: Unlocked): Promise<CardState> {
  const { card } = await api.get<{ card: ServerCard | null }>("intros/card");
  if (!card) return { card: null, open: false, server: null };
  return { card: cleanIntroCard(await decryptJson(vault.key, card.box, AAD.introCard())), open: card.open, server: card };
}

/** Writes the card under the vault key, and turns introductions on or off. A card is checked before it is opened to the pool. */
export async function saveCard(api: Api, vault: Unlocked, input: Omit<IntroCard, "v">, open: boolean): Promise<CardState> {
  const card = cleanIntroCard(input);
  if (open) {
    const problem = introCardProblem(card);
    if (problem) throw new Error(problem);
  }
  const keys = await introKeys(vault);
  const r = await api.put<{ card: ServerCard }>("intros/card", {
    introKey: encodeBoxPublicKey(keys.publicKey),
    box: await encryptJson(vault.key, card, AAD.introCard()),
    reputation: card.reputation,
    open,
  });
  return { card, open: r.card.open, server: r.card };
}

export async function listIntros(api: Api): Promise<{ intros: ServerIntro[]; comparing: number }> {
  return api.get<{ intros: ServerIntro[]; comparing: number }>("intros");
}

const seal = (vault: Unlocked, id: string, rec: SeekerRecord | CandidateRecord) => encryptJson(vault.key, rec, AAD.introOwner(id));

function cleanSeeker(v: unknown): SeekerRecord | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (typeof o.eph !== "string") return null;
  const c = o.counts as Record<string, unknown> | undefined;
  return {
    v: 1,
    eph: o.eph,
    ...(typeof o.secret === "string" && /^[0-9a-f]{64}$/.test(o.secret) ? { secret: o.secret } : {}),
    ...(c && typeof c === "object" ? { counts: { common: Number(c.common) || 0, found: Number(c.found) || 0, wanted: Number(c.wanted) || 0 } } : {}),
    ...(typeof o.about === "string" ? { about: o.about } : {}),
    ...(typeof o.seeking === "string" ? { seeking: o.seeking } : {}),
    ...(typeof o.note === "string" ? { note: o.note.slice(0, INTRO_NOTE_CHARS) } : {}),
    ...(o.roomInvited === true ? { roomInvited: true } : {}),
  };
}

function cleanCandidate(v: unknown): CandidateRecord | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const card = cleanIntroCard({ about: o.about, seeking: o.seeking });
  const ov = o.overlap as Record<string, unknown> | undefined;
  return {
    v: 1,
    ...(typeof o.secret === "string" && /^[0-9a-f]{64}$/.test(o.secret) ? { secret: o.secret } : {}),
    about: card.about,
    seeking: card.seeking,
    ...(ov && typeof ov === "object" ? { overlap: overlapOf(ov) } : {}),
    ...(typeof o.note === "string" ? { note: o.note.slice(0, INTRO_NOTE_CHARS) } : {}),
  };
}

const list = (v: unknown) => (Array.isArray(v) ? v.map(String).slice(0, 60) : []);
const overlapOf = (o: Record<string, unknown>): IntroOverlap => ({ common: list(o.common), found: list(o.found), wanted: list(o.wanted) });

const ephPair = (rec: SeekerRecord) => boxKeyPairFromSecret(fromBase64Url(rec.eph));

/** What this side can see of each introduction. Nothing here leaves the device. */
export async function openIntros(vault: Unlocked, intros: ServerIntro[]): Promise<IntroView[]> {
  const mine = await introKeys(vault);
  const out: IntroView[] = [];
  for (const s of intros) {
    const v: IntroView = { id: s.id, role: s.role, state: s.state, server: s, fit: null, counts: null, below: false, reputation: s.reputation, peerName: null, peerNote: "", overlap: null, checked: false, myNote: "", record: null, broken: false };
    try {
      if (s.role === "seeker") {
        const rec = s.box ? cleanSeeker(await decryptJson(vault.key, s.box, AAD.introOwner(s.id))) : null;
        v.record = rec;
        if (rec?.counts) {
          v.counts = rec.counts;
          v.fit = introFit(rec.counts, s.reputation);
          v.below = introPoints(rec.counts) < INTRO_MIN_POINTS;
        }
        v.myNote = rec?.note ?? "";
        if (rec && s.reply && s.peerIntroKey) {
          const reply = openIntroStep<IntroReply>(introPairKey(ephPair(rec), s.peerIntroKey, s.id), s.id, "reply", s.reply);
          v.peerName = reply.from;
          v.peerNote = reply.note;
          // The other side wrote what is shared from where it stands; turned around, it reads from here.
          v.overlap = { common: reply.shared.common, found: reply.shared.wanted, wanted: reply.shared.found };
        }
      } else {
        const rec = s.box ? cleanCandidate(await decryptJson(vault.key, s.box, AAD.introOwner(s.id))) : null;
        v.record = rec;
        const key = introPairKey(mine, s.eph, s.id);
        if (s.request) {
          const req = openIntroStep<IntroRequest>(key, s.id, "request", s.request);
          v.peerName = req.from;
          v.peerNote = req.note;
          let overlap: IntroOverlap | null = rec?.overlap ?? null;
          if (rec?.secret && s.query) overlap = readIntroRequest(openIntroStep<IntroQuery>(key, s.id, "query", s.query), req, rec, rec.secret);
          if (overlap) {
            v.overlap = overlap;
            v.counts = overlapCounts(overlap);
            v.fit = introFit(v.counts, s.reputation);
            v.checked = sameCounts(flipCounts(v.counts), req.fit);
          }
        }
        v.myNote = rec?.note ?? "";
      }
    } catch {
      v.broken = true;
    }
    out.push(v);
  }
  return out;
}

/** The suggestions to show, best first. Weak ones are left out; they lapse on their own and the other side never knows. */
export function ranked(views: IntroView[]): (IntroView & { fit: number; counts: IntroCounts; at: string })[] {
  return rankIntros(
    views.filter((v) => v.role === "seeker" && v.state === "compared" && !v.below && v.fit != null && v.counts).map((v) => ({ ...v, fit: v.fit!, counts: v.counts!, at: v.server.updatedAt })),
  );
}

// ---------------------------------------------------------------- what the open vault does by itself

/** Starts comparisons with some vaults from the pool. Each is written from a fresh key, so it names nothing of this vault. */
export async function lookInPool(api: Api, vault: Unlocked, card: IntroCard): Promise<number> {
  const { candidates } = await api.get<{ candidates: { introKey: string }[] }>("intros/candidates");
  let n = 0;
  for (const c of candidates) {
    const id = randomId();
    const eph = newBoxKeyPair();
    const secret = newIntroSecret();
    const rec: SeekerRecord = { v: 1, eph: toBase64Url(eph.secretKey), secret };
    try {
      await api.post("intros/compares", {
        id,
        toKey: c.introKey,
        eph: encodeBoxPublicKey(eph.publicKey),
        query: sealIntroStep(introPairKey(eph, c.introKey, id), id, "query", makeIntroQuery(card, secret)),
        box: await seal(vault, id, rec),
      });
      n++;
    } catch (err) {
      // Another vault's card closed in between, or this vault reached its limit for the hour.
      if ((err as { code?: string }).code === "compare_limit") break;
    }
  }
  return n;
}

/** Answers the comparisons waiting for this vault, with a fresh secret for each, kept under its vault key until its owner answers or it lapses. */
export async function answerWaiting(api: Api, vault: Unlocked, card: IntroCard): Promise<number> {
  const { compares } = await api.get<{ compares: { id: string; eph: string; query: string }[] }>("intros/compares/waiting");
  const mine = await introKeys(vault);
  let n = 0;
  for (const c of compares) {
    try {
      const key = introPairKey(mine, c.eph, c.id);
      const q = openIntroStep<IntroQuery>(key, c.id, "query", c.query);
      const secret = newIntroSecret();
      const answer: IntroAnswer = makeIntroAnswer(q, card, secret);
      const rec: CandidateRecord = { v: 1, secret, about: card.about, seeking: card.seeking };
      await api.post(`intros/compares/${c.id}/answer`, { answer: sealIntroStep(key, c.id, "answer", answer), box: await seal(vault, c.id, rec) });
      n++;
    } catch {
      // A query that does not open was not written to this vault's key: it is left to lapse.
    }
  }
  return n;
}

/** Counts every answered comparison this vault asked for, and drops the secret it no longer needs. */
export async function finishWaiting(api: Api, vault: Unlocked): Promise<number> {
  const { compares } = await api.get<{ compares: { id: string; eph: string; peerIntroKey: string; answer: string; box: string }[] }>("intros/compares/finish");
  let n = 0;
  for (const c of compares) {
    try {
      const rec = cleanSeeker(await decryptJson(vault.key, c.box, AAD.introOwner(c.id)));
      if (!rec?.secret) continue;
      const ans = openIntroStep<IntroAnswer>(introPairKey(ephPair(rec), c.peerIntroKey, c.id), c.id, "answer", c.answer);
      const done = finishIntro(ans, rec.secret);
      const { secret: _dropped, ...kept } = rec;
      // Strong or weak, it is finished the same way, so the server learns nothing of the fit.
      await api.post(`intros/compares/${c.id}/finish`, { box: await seal(vault, c.id, { ...kept, counts: done.counts, about: done.about, seeking: done.seeking }) });
      n++;
    } catch {
      // Tried again at the next tick; an answer that never opens lapses with the comparison.
    }
  }
  return n;
}

// ---------------------------------------------------------------- the owners' yes and no

/** The owner's yes: their name and line go to the other vault with the counts and the points it checks them by. */
export async function sendIntro(api: Api, vault: Unlocked, view: IntroView, card: IntroCard, note: string): Promise<void> {
  const rec = view.record as SeekerRecord | null;
  if (view.role !== "seeker" || view.state !== "compared" || !rec?.counts || !rec.about || !rec.seeking || !view.server.peerIntroKey) throw new Error("This suggestion cannot be sent.");
  const line = note.replace(/\s+/g, " ").trim().slice(0, INTRO_NOTE_CHARS);
  const request: IntroRequest = { v: 1, from: card.name, note: line, fit: rec.counts, about: rec.about, seeking: rec.seeking };
  const key = introPairKey(ephPair(rec), view.server.peerIntroKey, view.id);
  await api.post(`intros/${view.id}/send`, { request: sealIntroStep(key, view.id, "request", request), box: await seal(vault, view.id, { ...rec, note: line }) });
}

/** The other owner's yes: their name, a line and what the two share go back, and the secret is dropped. */
export async function acceptIntro(api: Api, vault: Unlocked, view: IntroView, card: IntroCard, note: string): Promise<void> {
  const rec = view.record as CandidateRecord | null;
  if (view.role !== "candidate" || view.state !== "sent" || !view.overlap || !rec) throw new Error("This introduction cannot be answered.");
  const line = note.replace(/\s+/g, " ").trim().slice(0, INTRO_NOTE_CHARS);
  const reply: IntroReply = { v: 1, from: card.name, note: line, shared: view.overlap };
  const key = introPairKey(await introKeys(vault), view.server.eph, view.id);
  const { secret: _dropped, ...kept } = rec;
  await api.post(`intros/${view.id}/accept`, { reply: sealIntroStep(key, view.id, "reply", reply), box: await seal(vault, view.id, { ...kept, overlap: view.overlap, note: line }) });
}

export async function declineIntro(api: Api, id: string): Promise<void> {
  await api.post(`intros/${id}/decline`);
}

export async function withdrawIntro(api: Api, id: string): Promise<void> {
  await api.post(`intros/${id}/withdraw`);
}

export async function dismissIntro(api: Api, id: string): Promise<void> {
  await api.post(`intros/${id}/dismiss`);
}

export async function removeIntro(api: Api, id: string): Promise<void> {
  await api.del(`intros/${id}`);
}

// ---------------------------------------------------------------- the room, once both said yes

/**
 * Brings the two into one encrypted room once both said yes. The vault that
 * asked opens it and invites the other by the vault code it now may see; the
 * other's vault says yes to that one invite on its own, because its owner
 * already did. Returns how many steps it took.
 */
export async function connectRooms(api: Api, vault: Unlocked, box: BoxKeyPair, views: IntroView[], card: IntroCard): Promise<number> {
  let n = 0;
  let roomList: rooms.ServerRoom[] | null = null;
  for (const v of views) {
    if (v.state !== "connected" || !v.server.peerKey || v.broken) continue;
    try {
      if (v.role === "seeker") {
        const rec = v.record as SeekerRecord | null;
        if (!rec || rec.roomInvited) continue;
        let roomId = v.server.roomId;
        if (!roomId) {
          roomId = await rooms.createRoom(api, vault, box, { name: `${card.name} and ${v.peerName ?? "a new contact"}`, me: card.name });
          await api.post(`intros/${v.id}/room`, { roomId });
          n++;
        }
        try {
          await rooms.inviteToRoom(api, vault, box, roomId, { code: formatVaultCode(v.server.peerKey), note: "From your introduction" });
        } catch (err) {
          if (!/already/.test((err as Error).message)) throw err;
        }
        await api.put(`intros/${v.id}/box`, { box: await seal(vault, v.id, { ...rec, roomInvited: true }) });
        n++;
      } else if (v.server.roomId) {
        roomList ??= await rooms.listRooms(api);
        const room = roomList.find((r) => r.id === v.server.roomId);
        // Only the one invite from the vault this owner said yes to, into the room the introduction names.
        if (room && room.mine === "invited" && room.inviterKey === v.server.peerKey) {
          await rooms.acceptRoom(api, vault, box, room, { me: card.name });
          n++;
        }
      }
    } catch {
      // Tried again at the next tick.
    }
  }
  return n;
}

export interface IntroTended {
  answered: number;
  finished: number;
  /** Whether it looked in the pool this time. */
  looked: boolean;
  asked: number;
  rooms: number;
}

/**
 * The work an open vault does on its own: answers comparisons from the pool,
 * counts the ones it asked for, looks for more when it has none in progress,
 * and brings two who both said yes into a room. It never sends an
 * introduction and never says yes or no: only the owner does.
 */
export async function tendIntros(api: Api, vault: Unlocked, box: BoxKeyPair | null, opts: { look?: boolean } = {}): Promise<IntroTended> {
  const out: IntroTended = { answered: 0, finished: 0, looked: false, asked: 0, rooms: 0 };
  const state = await loadCard(api, vault);
  // A vault that never made a card takes no part: one small request, and nothing more.
  if (!state.server) return out;
  if (state.card && state.open) out.answered = await answerWaiting(api, vault, state.card);
  out.finished = await finishWaiting(api, vault);
  const { intros, comparing } = await listIntros(api);
  if (opts.look && state.card && state.open && comparing === 0) {
    out.looked = true;
    out.asked = await lookInPool(api, vault, state.card);
  }
  if (box && state.card && intros.some((i) => i.state === "connected")) out.rooms = await connectRooms(api, vault, box, await openIntros(vault, intros), state.card);
  return out;
}
