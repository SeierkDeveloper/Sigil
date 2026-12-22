// Requests to see or delete a person's data, on the server.
//
// The node never learns who a request is about: the name is sealed to the
// owner and admins. It serves whole folders to whoever answers, remembers what
// it served to whom, and carries out one signed text. Before it does, it checks
// every number in that text it can count itself, so a receipt cannot claim a
// folder that was never fetched, a memory that was not there or a deletion that
// did not happen:
//
//   - signed by the signing key of the vault that sends it, an owner or admin
//     now, for this request of this organisation, still open
//   - every folder of the organisation is listed, as searched or not; one
//     listed as searched was served to this member for this request, at that
//     time and with that many memories
//   - the list of memories is the one that was signed, and each one is still
//     there exactly as it was opened (the hash of its ciphertext)
//
// A deletion removes every memory on the list from the database and from the
// node's nightly copies in one transaction. If one part fails, the database is
// rolled back and there is no receipt.

import {
  DATA_RECEIPT_STEP,
  dataReceiptHash,
  MAX_ORG_REQUESTS_OPEN,
  orgManages,
  orgMemoryHash,
  orgRequestItemsHash,
  verifyDataReceipt,
  type OrgRequestItem,
  type OrgRequestKind,
} from "@sigil/core";
import { tx, type Db } from "./db";
import { HttpError } from "./store";
import { getSignKey } from "./life";
import { databaseFile, eraseInSnapshots } from "./snapshots";
import { handoffMemories } from "./orgfleets";
import { activeMembers, folders, log, needManager, sameSet, stale, toEntry, type MemberRow, type OrgLogEntry } from "./orgs";

type Row = Record<string, unknown>;
const now = () => new Date().toISOString();
const str = (v: unknown) => (v == null ? null : String(v));

type Sealed = { memberId: string; sealed: string }[];
/** By member, then by folder: when the node served it to them, and how many memories were in it. */
type Searched = Record<string, Record<string, { at: string; memories: number }>>;

interface RequestRow {
  id: string;
  kind: OrgRequestKind;
  state: "open" | "done" | "withdrawn";
  openedBy: string;
  names: Record<string, string>;
  searched: Searched;
  openedAt: string;
  closedAt: string | null;
  receipt: string | null;
  signature: string | null;
  logId: string | null;
}

function toRequest(r: Row): RequestRow {
  return {
    id: String(r.id),
    kind: r.kind as OrgRequestKind,
    state: r.state as RequestRow["state"],
    openedBy: String(r.opened_by),
    names: JSON.parse(String(r.names)) as Record<string, string>,
    searched: JSON.parse(String(r.searched)) as Searched,
    openedAt: String(r.opened_at),
    closedAt: str(r.closed_at),
    receipt: str(r.receipt),
    signature: str(r.signature),
    logId: str(r.log_id),
  };
}

function requestIn(db: Db, orgId: string, requestId: string, open = false): RequestRow {
  const r = db.prepare("SELECT * FROM org_requests WHERE id = ? AND org_id = ?").get(requestId, orgId) as Row | undefined;
  if (!r) throw new HttpError(404, "That request was not found.", "no_request");
  const q = toRequest(r);
  if (open && q.state !== "open") throw new HttpError(409, "This request was closed before.", "closed");
  return q;
}

const managers = (db: Db, orgId: string): MemberRow[] => activeMembers(db, orgId).filter((m) => m.kind === "vault" && orgManages(m.role));

/** Names are sealed to exactly the owner and admins there are. */
function names(db: Db, orgId: string, boxes: Sealed): string {
  if (!sameSet(boxes.map((b) => b.memberId), managers(db, orgId).map((m) => m.id))) throw stale();
  return JSON.stringify(Object.fromEntries(boxes.map((b) => [b.memberId, b.sealed])));
}

export function openOrgRequest(db: Db, userId: string, orgId: string, input: { id: string; kind: OrgRequestKind; names: Sealed }): void {
  tx(db, () => {
    const me = needManager(db, orgId, userId);
    if (db.prepare("SELECT 1 FROM org_requests WHERE id = ?").get(input.id)) throw new HttpError(409, "A request with this id already exists.");
    const n = db.prepare("SELECT COUNT(*) AS n FROM org_requests WHERE org_id = ? AND state = 'open'").get(orgId) as Row;
    if (Number(n.n) >= MAX_ORG_REQUESTS_OPEN) throw new HttpError(400, `Up to ${MAX_ORG_REQUESTS_OPEN} requests can be open at once.`, "too_many");
    db.prepare("INSERT INTO org_requests (id, org_id, kind, state, opened_by, names, searched, opened_at) VALUES (?, ?, ?, 'open', ?, ?, '{}', ?)").run(input.id, orgId, input.kind, me.id, names(db, orgId, input.names), now());
    log(db, orgId, me, "request", { subject: input.id });
  });
}

/** Serves one folder whole to be searched in the admin's browser. A read, with a line of its own that names the request. */
export function searchOrgFolder(db: Db, userId: string, orgId: string, requestId: string, folderId: string) {
  return tx(db, () => {
    const me = needManager(db, orgId, userId);
    const q = requestIn(db, orgId, requestId, true);
    if (!folders(db, orgId).some((f) => f.id === folderId)) throw new HttpError(404, "That folder was not found.", "no_folder");
    const rows = db.prepare("SELECT id, head, body FROM org_memories WHERE folder_id = ? AND org_id = ? ORDER BY id").all(folderId, orgId) as Row[];
    const line = log(db, orgId, me, "searched", { folderId, subject: requestId, count: rows.length });
    const searched = { ...q.searched, [me.id]: { ...q.searched[me.id], [folderId]: { at: line.at, memories: rows.length } } };
    db.prepare("UPDATE org_requests SET searched = ? WHERE id = ?").run(JSON.stringify(searched), requestId);
    return { at: line.at, memories: rows.map((r) => ({ id: String(r.id), folderId, head: String(r.head), body: String(r.body) })) };
  });
}

export interface AnswerInput {
  /** The signed text. */
  body: string;
  signature: string;
  items: OrgRequestItem[];
  /** The names in the receipt, sealed to the owner and admins. */
  names: Sealed;
}

/** Carries out one signed answer, once, or changes nothing. Returns the line of the read log that stands for it. */
export function answerOrgRequest(db: Db, userId: string, orgId: string, requestId: string, input: AnswerInput, origin: string): { line: OrgLogEntry; tasks: number } {
  const out = tx(db, () => {
    const me = needManager(db, orgId, userId);
    const q = requestIn(db, orgId, requestId, true);
    const b = verifyDataReceipt(input.body, input.signature);
    if (!b || b.signingKey !== getSignKey(db, userId)) throw new HttpError(400, "The answer is not signed by this vault's signing key.", "bad_signature");
    if (b.requestId !== q.id || b.orgId !== orgId || b.by !== me.id || b.kind !== q.kind || b.openedAt !== q.openedAt || b.origin !== origin) throw new HttpError(400, "The signed answer is about another request.", "invalid");

    const list = folders(db, orgId);
    if (!sameSet(b.folders.map((f) => f.id), list.map((f) => f.id))) throw new HttpError(409, "The folders of the organisation changed since the search. Search again.", "changed");
    const mine = q.searched[me.id] ?? {};
    for (const f of b.folders) {
      const served = mine[f.id];
      if (f.searched && (!served || served.at !== f.at || served.memories !== f.memories)) throw new HttpError(400, "The answer claims a search the node did not serve.", "invalid");
    }

    if (orgRequestItemsHash(input.items) !== b.items) throw new HttpError(400, "The list of memories is not the one that was signed.", "invalid");
    const row = db.prepare("SELECT head, body FROM org_memories WHERE id = ? AND folder_id = ? AND org_id = ?");
    for (const f of b.folders) if (input.items.filter((i) => i.folderId === f.id).length !== f.chosen) throw new HttpError(400, "The list of memories does not add up to the numbers that were signed.", "invalid");
    for (const i of input.items) {
      const m = row.get(i.id, i.folderId, orgId) as Row | undefined;
      if (!m || orgMemoryHash({ head: String(m.head), body: String(m.body) }) !== i.hash) throw new HttpError(409, "A memory you chose was changed or deleted since the search. Search again. Nothing was done.", "changed");
    }

    const receipt = dataReceiptHash(input.body, input.signature);
    let tasks = 0;
    if (q.kind === "delete" && input.items.length) {
      const ids = new Set(input.items.map((i) => i.id));
      const del = db.prepare("DELETE FROM org_memories WHERE id = ? AND folder_id = ? AND org_id = ?");
      for (const i of input.items) if (Number(del.run(i.id, i.folderId, orgId).changes) !== 1) throw stale();
      for (const f of b.folders) if (f.chosen) log(db, orgId, me, "deleted", { folderId: f.id, count: f.chosen, subject: requestId });
      // A task handed over with one of these memories may repeat what was in it: the sealed text goes, the row with its ids stays.
      const handoffs = (db.prepare("SELECT id, statement FROM org_handoffs WHERE org_id = ? AND sealed != ''").all(orgId) as Row[]).filter((h) => handoffMemories(String(h.statement)).some((m) => ids.has(m.id)));
      for (const h of handoffs) db.prepare("UPDATE org_handoffs SET sealed = '' WHERE id = ?").run(String(h.id));
      tasks = handoffs.length;
      if (tasks) log(db, orgId, me, "cleared", { count: tasks, subject: requestId });
      // The nightly copies last, before the commit: if one cannot be cleaned, everything above is rolled back.
      // A copy cleaned for a deletion that then failed only lacks a memory the database still has.
      const file = databaseFile(db);
      if (file) {
        try {
          eraseInSnapshots(file, [...ids], handoffs.map((h) => String(h.id)));
        } catch (err) {
          console.error("[sigil] a nightly copy could not be cleaned for a deletion", err);
          throw new HttpError(503, "The node could not remove the memories from its nightly copies, so nothing was deleted. Try again.", "copies");
        }
      }
    }
    const line = log(db, orgId, me, DATA_RECEIPT_STEP[q.kind], { subject: `${q.id}.${receipt}`, count: b.chosen });
    db.prepare("UPDATE org_requests SET state = 'done', names = ?, searched = '{}', closed_at = ?, receipt = ?, signature = ?, log_id = ? WHERE id = ?").run(names(db, orgId, input.names), line.at, input.body, input.signature, line.id, q.id);
    return { line, tasks, deleted: q.kind === "delete" && input.items.length > 0 };
  });
  if (out.deleted) {
    // Deleted pages are zeroed in the database (secure_delete); folding the write-ahead log back leaves no older copy of them in it.
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      /* the hourly upkeep does it again */
    }
  }
  return { line: out.line, tasks: out.tasks };
}

export function withdrawOrgRequest(db: Db, userId: string, orgId: string, requestId: string): void {
  tx(db, () => {
    const me = needManager(db, orgId, userId);
    requestIn(db, orgId, requestId, true);
    db.prepare("UPDATE org_requests SET state = 'withdrawn', names = '{}', searched = '{}', closed_at = ? WHERE id = ?").run(now(), requestId);
    log(db, orgId, me, "withdrawn", { subject: requestId });
  });
}

/** Deletes the sealed names kept with an answered request. The receipt the person holds still checks; the organisation can no longer hand out another. */
export function forgetOrgRequest(db: Db, userId: string, orgId: string, requestId: string): void {
  tx(db, () => {
    const me = needManager(db, orgId, userId);
    const q = requestIn(db, orgId, requestId);
    if (q.state !== "done") throw new HttpError(409, "Withdraw the request instead.", "open");
    if (Object.keys(q.names).length === 0) return;
    db.prepare("UPDATE org_requests SET names = '{}' WHERE id = ?").run(requestId);
    log(db, orgId, me, "forgot", { subject: requestId });
  });
}

/** Every request of the organisation, for its owner and admins, newest first. The names are the box sealed to this member, if there was one. */
export function orgRequests(db: Db, userId: string, orgId: string) {
  const me = needManager(db, orgId, userId);
  const line = db.prepare("SELECT * FROM org_log WHERE id = ? AND org_id = ?");
  return (db.prepare("SELECT * FROM org_requests WHERE org_id = ? ORDER BY opened_at DESC, id LIMIT 200").all(orgId) as Row[]).map(toRequest).map((q) => {
    const l = q.logId ? (line.get(q.logId, orgId) as Row | undefined) : undefined;
    return {
      id: q.id,
      kind: q.kind,
      state: q.state,
      openedBy: q.openedBy,
      openedAt: q.openedAt,
      closedAt: q.closedAt,
      sealed: q.names[me.id] ?? null,
      forgotten: q.state === "done" && Object.keys(q.names).length === 0,
      receipt: q.receipt && q.signature && l ? { body: q.receipt, signature: q.signature, line: toEntry(l) } : null,
    };
  });
}
