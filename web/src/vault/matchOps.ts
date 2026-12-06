// Private matching, on the owner's device: starting a match with another vault
// (by the vault code its owner handed over), answering one, the inviter's last
// step, and what each side ends up seeing: only its own items that the other
// side holds too. The lists are blinded here before they leave the device, and
// every step is encrypted between the two vaults (see @sigil/core match.ts).

import {
  AAD,
  blindItems,
  cleanMatchItems,
  decryptJson,
  encryptJson,
  matchedPlaces,
  matchKey,
  MATCH_NOTE_CHARS,
  newMatchSecret,
  openMatchStep,
  packPoints,
  parseVaultCode,
  randomId,
  reblind,
  sealMatchStep,
  sharedItems,
  unpackPoints,
  type BoxKeyPair,
  type MatchAnswer,
  type MatchFinish,
  type MatchInvite,
} from "@sigil/core";
import type { Api } from "./api";
import type { Unlocked } from "./ops";

export interface ServerMatch {
  id: string;
  role: "inviter" | "invitee";
  myKey: string;
  peerKey: string;
  invite: string;
  answer: string | null;
  finish: string | null;
  box: string | null;
  state: "invited" | "answered" | "done" | "declined" | "stopped";
  createdAt: string;
  updatedAt: string;
}

/** This side's own record of a match, under its vault key. */
export interface MatchRecord {
  v: 1;
  /** What this owner calls the other. */
  label: string;
  /** The name this owner signs with. */
  me: string;
  /** This side's list, in the order it was blinded. */
  items: string[];
  /** The inviter's secret, kept only until its last step. */
  secret?: string;
  note?: string;
}

export interface MatchView {
  id: string;
  role: "inviter" | "invitee";
  state: ServerMatch["state"];
  peerKey: string;
  /** The name the other side signed with. */
  peerName: string;
  note: string;
  /** How many items the other side brought (all a match shows of the rest of its list). */
  peerCount: number | null;
  record: MatchRecord | null;
  /** This side's items the other side holds too, once the match is done. */
  shared: string[] | null;
  createdAt: string;
  updatedAt: string;
  /** A step that did not open: it was not written by either vault. */
  broken: boolean;
}

function cleanRecord(v: unknown): MatchRecord | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  return {
    v: 1,
    label: String(o.label ?? "").slice(0, 80) || "Another vault",
    me: String(o.me ?? "").slice(0, 80),
    items: Array.isArray(o.items) ? cleanMatchItems(o.items.map(String)) : [],
    ...(typeof o.secret === "string" && /^[0-9a-f]{64}$/.test(o.secret) ? { secret: o.secret } : {}),
    ...(typeof o.note === "string" ? { note: o.note.slice(0, MATCH_NOTE_CHARS) } : {}),
  };
}

const record = async (vault: Unlocked, m: ServerMatch) => (m.box ? cleanRecord(await decryptJson(vault.key, m.box, AAD.matchOwner(m.id))) : null);

/** What this side can see of each match. Nothing here leaves the device. */
export async function openMatches(vault: Unlocked, box: BoxKeyPair | null, matches: ServerMatch[]): Promise<MatchView[]> {
  const out: MatchView[] = [];
  for (const m of matches) {
    let rec: MatchRecord | null = null;
    let broken = false;
    let peerName = "Another vault";
    let note = "";
    let peerCount: number | null = null;
    let shared: string[] | null = null;
    try {
      rec = await record(vault, m);
      if (rec?.label) peerName = rec.label;
    } catch {
      broken = true;
    }
    if (box) {
      try {
        const key = matchKey(box, m.peerKey, m.id);
        const inv = openMatchStep<MatchInvite>(key, m.id, "invite", m.invite);
        const ans = m.answer ? openMatchStep<MatchAnswer>(key, m.id, "answer", m.answer) : null;
        if (m.role === "invitee") {
          peerName = inv.from;
          note = inv.note;
          peerCount = unpackPoints(inv.points).length;
        } else {
          note = rec?.note ?? inv.note;
          if (ans) {
            peerName = rec?.label && rec.label !== "Another vault" ? rec.label : ans.from;
            peerCount = unpackPoints(ans.points).length;
          }
        }
        if (m.state === "done" && ans && m.finish && rec) {
          const fin = openMatchStep<MatchFinish>(key, m.id, "finish", m.finish);
          const Z = unpackPoints(ans.back); // the inviter's items, blinded by both
          const W = unpackPoints(fin.back); // the invitee's items, blinded by both
          shared = m.role === "inviter" ? sharedItems(rec.items, matchedPlaces(Z, W)) : sharedItems(rec.items, matchedPlaces(W, Z));
        }
      } catch {
        broken = true;
      }
    }
    out.push({ id: m.id, role: m.role, state: m.state, peerKey: m.peerKey, peerName, note, peerCount, record: rec, shared, createdAt: m.createdAt, updatedAt: m.updatedAt, broken });
  }
  return out;
}

export interface StartInput {
  code: string;
  label: string;
  me: string;
  note: string;
  items: string[];
}

/** Starts a match: this side's list is blinded with a fresh secret, which stays in its own record until the last step. */
export async function startMatch(api: Api, vault: Unlocked, box: BoxKeyPair, input: StartInput): Promise<string> {
  const peerKey = parseVaultCode(input.code);
  const items = cleanMatchItems(input.items);
  if (!items.length) throw new Error("Add at least one thing to match on.");
  const id = randomId();
  const secret = newMatchSecret();
  const note = input.note.trim().slice(0, MATCH_NOTE_CHARS);
  const rec = cleanRecord({ label: input.label, me: input.me, items, secret, note })!;
  const invite: MatchInvite = { v: 1, from: input.me.trim().slice(0, 80) || "Another vault", note, points: packPoints(blindItems(items, secret)) };
  await api.post("matches", {
    id,
    toKey: peerKey,
    invite: sealMatchStep(matchKey(box, peerKey, id), id, "invite", invite),
    box: await encryptJson(vault.key, rec, AAD.matchOwner(id)),
  });
  return id;
}

/** Says yes with this side's list: the inviter's list is blinded again and this side's is blinded with a secret that is thrown away at once. */
export async function answerMatch(api: Api, vault: Unlocked, box: BoxKeyPair, m: ServerMatch, input: { label: string; me: string; items: string[] }): Promise<void> {
  const items = cleanMatchItems(input.items);
  if (!items.length) throw new Error("Add at least one thing to match on.");
  const key = matchKey(box, m.peerKey, m.id);
  const inv = openMatchStep<MatchInvite>(key, m.id, "invite", m.invite);
  const secret = newMatchSecret();
  const answer: MatchAnswer = {
    v: 1,
    from: input.me.trim().slice(0, 80) || "Another vault",
    back: packPoints(reblind(unpackPoints(inv.points), secret)),
    points: packPoints(blindItems(items, secret)),
  };
  const rec = cleanRecord({ label: input.label || inv.from, me: input.me, items })!;
  await api.post(`matches/${m.id}/answer`, { answer: sealMatchStep(key, m.id, "answer", answer), box: await encryptJson(vault.key, rec, AAD.matchOwner(m.id)) });
}

/** The inviter's last step, done on its own while the vault is open: the other list blinded again, and the secret dropped from the record. */
export async function finishMatch(api: Api, vault: Unlocked, box: BoxKeyPair, m: ServerMatch): Promise<boolean> {
  if (m.role !== "inviter" || m.state !== "answered" || !m.answer || !m.box) return false;
  const rec = await record(vault, m);
  if (!rec?.secret) return false;
  const key = matchKey(box, m.peerKey, m.id);
  const ans = openMatchStep<MatchAnswer>(key, m.id, "answer", m.answer);
  const finish: MatchFinish = { v: 1, back: packPoints(reblind(unpackPoints(ans.points), rec.secret)) };
  const { secret: _dropped, ...kept } = rec;
  await api.post(`matches/${m.id}/finish`, { finish: sealMatchStep(key, m.id, "finish", finish), box: await encryptJson(vault.key, { ...kept, label: rec.label === "Another vault" ? ans.from : rec.label }, AAD.matchOwner(m.id)) });
  return true;
}

/** Finishes every match that waits for this vault's last step. Returns how many it finished. */
export async function finishWaiting(api: Api, vault: Unlocked, box: BoxKeyPair): Promise<number> {
  const { matches } = await api.get<{ matches: ServerMatch[] }>("matches/waiting");
  let n = 0;
  for (const m of matches) if (await finishMatch(api, vault, box, m)) n++;
  return n;
}

export async function declineMatch(api: Api, id: string): Promise<void> {
  await api.post(`matches/${id}/decline`);
}

export async function stopMatch(api: Api, id: string): Promise<void> {
  await api.post(`matches/${id}/stop`);
}

export async function removeMatch(api: Api, id: string): Promise<void> {
  await api.del(`matches/${id}`);
}
