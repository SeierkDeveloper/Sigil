// Requests to see or delete a person's data, on an owner's or admin's device.
//
// The node cannot look for anyone: it holds ciphertext and never learns the
// name. So this browser fetches every folder it can open, whole, looks for the
// name here, and shows what it found and which folders it could not search. A
// person reads that and chooses. The answer is one signed text (orgrequest.ts
// in @sigil/core) that the node checks, carries out once and writes to the read
// log, and that comes back as the receipt.

import {
  assembleDataReceipt,
  checkDataReceipt,
  cleanOrgPerson,
  cleanOrgRequestItems,
  dataExportFile,
  dataFileHash,
  decryptMemory,
  matchOrgPerson,
  openAsManager,
  orgManages,
  orgMemoryHash,
  orgRequestItemsHash,
  randomId,
  sealForManagers,
  signDataReceipt,
  vaultSigningKey,
  type BoxKeyPair,
  type DataReceipt,
  type DataReceiptDetails,
  type DataReceiptFolder,
  type Memory,
  type OrgPerson,
  type OrgPersonMatch,
  type OrgRequestKind,
  type StoredMemory,
} from "@sigil/core";
import type { Api } from "./api";
import type { Unlocked } from "./ops";
import { needTrusted, type OrgLogEntry, type OrgView } from "./orgOps";

interface ServerRequest {
  id: string;
  kind: OrgRequestKind;
  state: "open" | "done" | "withdrawn";
  openedBy: string;
  openedAt: string;
  closedAt: string | null;
  sealed: string | null;
  forgotten: boolean;
  receipt: { body: string; signature: string; line: OrgLogEntry } | null;
}

export interface OrgRequestView extends Omit<ServerRequest, "sealed" | "receipt"> {
  /** Who it is about. Null when the name was not sealed to this vault, or was deleted. */
  person: OrgPerson | null;
  receipt: DataReceipt | null;
  /** How many memories were handed over or deleted, once it was answered. */
  chosen: number | null;
}

export async function loadRequests(api: Api, box: BoxKeyPair | null, org: OrgView): Promise<{ origin: string; requests: OrgRequestView[] }> {
  const r = await api.get<{ origin: string; requests: ServerRequest[] }>(`orgs/${org.id}/requests`);
  const requests = r.requests.map(({ sealed, receipt, ...q }): OrgRequestView => {
    let person: OrgPerson | null = null;
    let file: DataReceipt | null = null;
    let chosen: number | null = null;
    try {
      if (receipt) chosen = Number((JSON.parse(receipt.body) as { chosen?: unknown }).chosen) || 0;
      if (box && sealed && q.state === "open") person = openAsManager<OrgPerson>(box, org.id, q.id, org.me.id, sealed);
      if (box && sealed && receipt) {
        const details = openAsManager<DataReceiptDetails>(box, org.id, q.id, org.me.id, sealed);
        file = assembleDataReceipt(receipt.body, receipt.signature, details, { ...receipt.line, orgId: org.id });
        person = { name: details.person, also: [] };
      }
    } catch {
      // Sealed to another key, or not what was signed: shown without a name.
      person = null;
      file = null;
    }
    return { ...q, person, receipt: file, chosen };
  });
  return { origin: r.origin, requests };
}

const managersOf = (org: OrgView) => org.members.filter((m) => m.kind === "vault" && orgManages(m.role));

/** Opens a request. The person's name is sealed here to the owner and admins; the node gets an id and whether it is to see or to delete. */
export async function openRequest(api: Api, org: OrgView, kind: OrgRequestKind, person: OrgPerson): Promise<string> {
  needTrusted(org);
  const id = randomId();
  await api.post(`orgs/${org.id}/requests`, { id, kind, names: sealForManagers(org.id, id, managersOf(org), cleanOrgPerson(person)) });
  return id;
}

export async function withdrawRequest(api: Api, orgId: string, id: string): Promise<void> {
  await api.post(`orgs/${orgId}/requests/${id}/withdraw`);
}

/** Deletes the name kept with an answered request, for the owner and every admin. */
export async function forgetRequest(api: Api, orgId: string, id: string): Promise<void> {
  await api.post(`orgs/${orgId}/requests/${id}/forget`);
}

// ---------------------------------------------------------------- searching, here

export interface OrgSearchHit {
  memory: Memory;
  folderId: string;
  folder: string;
  match: OrgPersonMatch;
  hash: string;
}

export interface OrgSearchFolder {
  id: string;
  name: string;
  searched: boolean;
  /** Why it was not, in words. */
  why: string | null;
  at: string | null;
  memories: number;
  unopened: number;
}

export interface OrgSearch {
  requestId: string;
  folders: OrgSearchFolder[];
  hits: OrgSearchHit[];
}

/** Fetches every folder this vault opens and looks for the person in this browser. Each folder fetched is a line in the read log. */
export async function searchPerson(api: Api, org: OrgView, request: OrgRequestView, onProgress: (done: number, of: number) => void = () => undefined): Promise<OrgSearch> {
  if (!request.person) throw new Error("The name in this request is not sealed to your vault, so your browser cannot look for it.");
  const folders: OrgSearchFolder[] = [];
  const hits: OrgSearchHit[] = [];
  let n = 0;
  for (const f of org.folders) {
    onProgress(n++, org.folders.length);
    const row: OrgSearchFolder = { id: f.id, name: f.name, searched: false, why: null, at: null, memories: 0, unopened: 0 };
    folders.push(row);
    if (!f.folder) {
      row.why = "Its key did not open with your vault key.";
      continue;
    }
    const got = await api.post<{ at: string; memories: StoredMemory[] }>(`orgs/${org.id}/requests/${request.id}/search`, { folderId: f.id });
    row.searched = true;
    row.at = got.at;
    row.memories = got.memories.length;
    for (const m of got.memories) {
      let memory: Memory;
      try {
        memory = await decryptMemory(f.folder, m);
      } catch {
        row.unopened++;
        continue;
      }
      const match = matchOrgPerson(request.person, memory);
      if (match) hits.push({ memory, folderId: f.id, folder: f.name, match, hash: orgMemoryHash({ head: m.head, body: m.body! }) });
    }
  }
  onProgress(n, org.folders.length);
  hits.sort((a, b) => (a.match.strength === b.match.strength ? 0 : a.match.strength === "exact" ? -1 : 1));
  return { requestId: request.id, folders, hits };
}

// ---------------------------------------------------------------- answering, once

export interface OrgAnswer {
  receipt: DataReceipt;
  /** For a request to see: the page made for the person. It exists only here. */
  file: { name: string; html: string } | null;
  /** Handed-over tasks whose sealed text was deleted along with the memories they named. */
  tasks: number;
}

const slug = (v: string) =>
  v
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "person";

export const receiptFileName = (r: DataReceipt) => `sigil-receipt-${r.body.kind === "see" ? "data" : "deletion"}-${slug(r.details.organisation)}-${r.body.signedAt.slice(0, 10)}.json`;

/** Signs the answer with this vault's signing key and sends it. The node carries it out whole, once, or changes nothing. */
export async function answerRequest(api: Api, vault: Unlocked, org: OrgView, origin: string, request: OrgRequestView, search: OrgSearch, chosen: ReadonlySet<string>): Promise<OrgAnswer> {
  needTrusted(org);
  if (!request.person || search.requestId !== request.id) throw new Error("Search the folders for this request first.");
  const picked = search.hits.filter((h) => chosen.has(h.memory.id));
  if (picked.length !== chosen.size) throw new Error("A memory you chose is not among the ones found. Search the folders again.");
  const items = cleanOrgRequestItems(picked.map((h) => ({ folderId: h.folderId, id: h.memory.id, hash: h.hash })));
  const signedAt = new Date().toISOString();
  const folders: DataReceiptFolder[] = search.folders.map((f) => ({
    id: f.id,
    searched: f.searched,
    at: f.at,
    memories: f.memories,
    unopened: f.unopened,
    found: search.hits.filter((h) => h.folderId === f.id).length,
    chosen: picked.filter((h) => h.folderId === f.id).length,
  }));
  const file =
    request.kind === "see"
      ? {
          name: `${slug(org.name)}-data-${slug(request.person.name)}-${signedAt.slice(0, 10)}.html`,
          html: dataExportFile({ organisation: org.name, person: request.person.name, madeAt: signedAt, memories: picked.map((h) => ({ ...h.memory, folder: h.folder })), notSearched: search.folders.filter((f) => !f.searched).map((f) => f.name) }),
        }
      : null;
  const me = org.members.find((m) => m.id === org.me.id);
  const signed = signDataReceipt(
    await vaultSigningKey(vault.raw),
    { requestId: request.id, orgId: org.id, origin, kind: request.kind, by: org.me.id, openedAt: request.openedAt, signedAt, folders, items: orgRequestItemsHash(items), file: file ? dataFileHash(file.html) : null },
    { organisation: org.name, person: request.person.name, by: me?.label ?? "", folders: search.folders.map((f) => ({ id: f.id, name: f.name })) },
  );
  const r = await api.post<{ line: OrgLogEntry; tasks: number }>(`orgs/${org.id}/requests/${request.id}/answer`, {
    body: signed.body,
    signature: signed.signature,
    items,
    names: sealForManagers(org.id, request.id, managersOf(org), signed.details),
  });
  const receipt = assembleDataReceipt(signed.body, signed.signature, signed.details, { ...r.line, orgId: org.id });
  if (!checkDataReceipt(receipt).ok) throw new Error("The node answered with a line that is not about this receipt. Look at the read log before you rely on it.");
  return { receipt, file, tasks: r.tasks };
}
