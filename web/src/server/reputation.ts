// Sealed reputation on the server. Once an agreement is signed by both, each
// party may give one verdict on the other, kept or broken, signed on its own
// device by its vault key. The server checks the signature against the key it
// holds for that vault, that the verdict is the next link in the chain about the
// other vault, and that it judges the latest signed version. The verdict goes
// into both read logs, and so into both hourly seals; nothing changes it after.
// The head of each vault's chain is public, so a reputation file shown anywhere
// can be checked for verdicts left off the end.

import { cleanVerdict, verdictHash, verdictStep, verifyVerdictSignature, type ReputationEntry, type ReputationHead, type SealedEntry, type AgreementVerdict } from "@sigil/core";
import { randomId } from "@sigil/core";
import { tx, type Db } from "./db";
import { HttpError, logEntry, logRead } from "./store";
import { getSignKey } from "./life";
import { proofFor, sealPending } from "./seal";
import { fetchRemote, remoteOrigin } from "./nodes";

type Row = Record<string, unknown>;

export const VERDICTS_PER_HOUR = 30;

export interface VerdictView {
  hash: string;
  outcome: "kept" | "broken";
  seq: number;
  at: string;
}

export function headOf(db: Db, aboutKey: string): ReputationHead {
  const r = db.prepare("SELECT seq, hash FROM verdicts WHERE about_key = ? ORDER BY seq DESC LIMIT 1").get(aboutKey) as Row | undefined;
  return r ? { seq: Number(r.seq), hash: String(r.hash) } : { seq: 0, hash: null };
}

function agreementRow(db: Db, userId: string, id: string): Row {
  const r = db.prepare("SELECT * FROM agreements WHERE id = ? AND (from_id = ? OR to_id = ?)").get(id, userId, userId) as Row | undefined;
  if (!r) throw new HttpError(404, "That agreement was not found.", "no_agreement");
  if (r.state !== "signed" || r.to_sig == null) throw new HttpError(409, "A verdict follows an agreement both of you signed.", "not_signed");
  if (db.prepare("SELECT 1 FROM agreements WHERE previous = ? AND state = 'signed'").get(String(r.hash))) {
    throw new HttpError(409, "This agreement was amended. Give your verdict on its latest version.", "amended");
  }
  return r;
}

/** The two parties' signing keys, in the agreement's order. */
function partyKeys(db: Db, r: Row): [string, string] {
  const a = r.from_id == null ? null : getSignKey(db, String(r.from_id));
  const b = r.to_id == null ? null : getSignKey(db, String(r.to_id));
  if (!a || !b) throw new HttpError(409, "The other vault is gone, so there is nobody left to judge.", "no_party");
  return [a, b];
}

/** What the device needs to write a verdict: the agreement's hash, both keys and the head of the chain about the other vault. */
export function verdictTask(db: Db, userId: string, agreementId: string): { agreement: string; by: string; about: string; head: ReputationHead; given: VerdictView | null } {
  const r = agreementRow(db, userId, agreementId);
  const [a, b] = partyKeys(db, r);
  const mine = String(r.from_id) === userId ? a : b;
  const theirs = mine === a ? b : a;
  return { agreement: String(r.hash), by: mine, about: theirs, head: headOf(db, theirs), given: verdictBy(db, String(r.hash), mine) };
}

function verdictBy(db: Db, agreementHash: string, byKey: string): VerdictView | null {
  const r = db.prepare("SELECT hash, outcome, seq, at FROM verdicts WHERE agreement_hash = ? AND by_key = ?").get(agreementHash, byKey) as Row | undefined;
  return r ? { hash: String(r.hash), outcome: r.outcome as VerdictView["outcome"], seq: Number(r.seq), at: String(r.at) } : null;
}

/** Both verdicts on one agreement, as this vault sees them. */
export function verdictsOn(db: Db, userId: string, agreementHash: string): { given: VerdictView | null; received: VerdictView | null } {
  const mine = getSignKey(db, userId);
  if (!mine) return { given: null, received: null };
  const given = verdictBy(db, agreementHash, mine);
  const r = db.prepare("SELECT hash, outcome, seq, at FROM verdicts WHERE agreement_hash = ? AND about_key = ?").get(agreementHash, mine) as Row | undefined;
  return { given, received: r ? { hash: String(r.hash), outcome: r.outcome as VerdictView["outcome"], seq: Number(r.seq), at: String(r.at) } : null };
}

export function giveVerdict(db: Db, userId: string, agreementId: string, input: { verdict: AgreementVerdict; signature: string }, at = new Date()): VerdictView {
  return tx(db, () => {
    const task = verdictTask(db, userId, agreementId);
    let v: AgreementVerdict;
    try {
      v = cleanVerdict(input.verdict);
    } catch (err) {
      throw new HttpError(400, (err as Error).message, "bad_verdict");
    }
    if (v.agreement !== task.agreement || v.by !== task.by || v.about !== task.about) throw new HttpError(400, "The verdict does not name this agreement and its two vaults.", "bad_verdict");
    if (task.given) throw new HttpError(409, "You already gave your verdict on this agreement. It is sealed and stays as it is.", "given");
    if (v.seq !== task.head.seq + 1 || v.prev !== task.head.hash) throw new HttpError(409, "Another verdict about this vault came first. Try again.", "head_moved");
    const hash = verdictHash(v);
    if (!verifyVerdictSignature(task.by, hash, input.signature)) throw new HttpError(400, "Your signature does not check out.", "bad_signature");
    const recent = db.prepare("SELECT COUNT(*) AS n FROM verdicts WHERE by_id = ? AND at > ?").get(userId, new Date(at.getTime() - 3600_000).toISOString()) as Row;
    if (Number(recent.n) >= VERDICTS_PER_HOUR) throw new HttpError(429, `A vault may give ${VERDICTS_PER_HOUR} verdicts an hour.`, "limit");
    const r = agreementRow(db, userId, agreementId);
    const aboutId = String(r.from_id) === userId ? r.to_id : r.from_id;
    const parties = partyKeys(db, r);
    const agreement = { hash: String(r.hash), parties, signatures: [String(r.from_sig), String(r.to_sig)] };
    db.prepare(
      `INSERT INTO verdicts (id, agreement_id, agreement_hash, by_id, about_id, by_key, about_key, outcome, seq, prev, hash, body, agreement, signature, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(randomId(), agreementId, v.agreement, userId, aboutId == null ? null : String(aboutId), v.by, v.about, v.outcome, v.seq, v.prev, hash, JSON.stringify(v), JSON.stringify(agreement), input.signature, at.toISOString());
    for (const u of [userId, aboutId]) if (u != null) logRead(db, { appId: agreementId, userId: String(u) }, "agreement", verdictStep(hash), 3, at);
    return { hash, outcome: v.outcome, seq: v.seq, at: at.toISOString() };
  });
}

/** Every verdict about this vault, in chain order, each with its sealed entry in this vault's log once its hour is sealed. */
export function reputationEntries(db: Db, userId: string): { subject: string | null; head: ReputationHead; entries: ReputationEntry[] } {
  const subject = getSignKey(db, userId);
  if (!subject) return { subject: null, head: { seq: 0, hash: null }, entries: [] };
  sealPending(db);
  const rows = db.prepare("SELECT * FROM verdicts WHERE about_key = ? ORDER BY seq").all(subject) as Row[];
  const entries = rows.map((r): ReputationEntry => {
    const e = db.prepare("SELECT id FROM read_log WHERE user_id = ? AND kind = 'agreement' AND memory_id = ?").get(userId, verdictStep(String(r.hash))) as Row | undefined;
    const entry = e ? logEntry(db, userId, String(e.id)) : null;
    const p = entry ? proofFor(db, entry) : null;
    const seal: SealedEntry | null =
      entry && p ? { id: entry.id, appId: entry.appId, kind: entry.kind, memoryId: entry.memoryId, count: entry.count, at: entry.at, salt: entry.salt, hour: p.hour, index: p.index, proof: p.proof, root: p.root } : null;
    return { verdict: JSON.parse(String(r.body)) as AgreementVerdict, signature: String(r.signature), agreement: JSON.parse(String(r.agreement)), seal };
  });
  return { subject, head: headOf(db, subject), entries };
}

/** The public head of a vault's chain, by its signing key. Null when this node keeps no such vault and holds no verdict about it. */
export function publicHead(db: Db, signingKey: string): ReputationHead | null {
  const head = headOf(db, signingKey);
  if (head.seq > 0) return head;
  return db.prepare("SELECT 1 FROM sign_keys WHERE public_key = ?").get(signingKey) ? head : null;
}

/**
 * What another node says about a vault it keeps: the head of the chain about it and the roots it publishes for the given
 * hours. A verify page reads its own node only, so a file kept on another node is checked through this: two open routes
 * of that node, asked from here. Nothing about the file is sent but the subject's key and the hours of its seals.
 */
export async function remoteReputation(node: string, signingKey: string, hours: number[]): Promise<{ node: string; head: ReputationHead | null; roots: Record<string, string> }> {
  const origin = remoteOrigin(node);
  const limit = 4 * 1024 * 1024;
  const read = async (res: Response, what: string): Promise<Record<string, unknown>> => {
    if (!res.ok) throw new HttpError(502, `The other node answered ${res.status} when asked for ${what}.`, "unreachable");
    try {
      const v: unknown = await res.json();
      if (v && typeof v === "object") return v as Record<string, unknown>;
    } catch {
      // Falls through: an answer that is not JSON is no answer.
    }
    throw new HttpError(502, `The other node's answer for ${what} could not be read.`, "unreachable");
  };
  const headRes = await fetchRemote(`${origin}/api/reputation/head/${encodeURIComponent(signingKey)}`, {}, limit);
  let head: ReputationHead | null = null;
  if (headRes.status !== 404) {
    const h = (await read(headRes, "the head")).head as Partial<ReputationHead> | undefined;
    if (!h || !Number.isInteger(h.seq) || (h.hash !== null && typeof h.hash !== "string")) throw new HttpError(502, "The other node's answer for the head could not be read.", "unreachable");
    head = { seq: Number(h.seq), hash: h.hash ?? null };
  }
  const roots: Record<string, string> = {};
  if (hours.length) {
    const res = await fetchRemote(`${origin}/api/seals/roots`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ hours }) }, limit);
    const got = (await read(res, "its seals")).roots;
    if (got && typeof got === "object") for (const [h, root] of Object.entries(got)) if (/^\d{1,12}$/.test(h) && typeof root === "string" && root.length <= 80) roots[h] = root;
  }
  return { node: origin, head, roots };
}
