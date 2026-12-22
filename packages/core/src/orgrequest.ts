// Requests about a person's data: someone asks an organisation to see, or to
// have deleted, what it holds about them.
//
// The node cannot read a memory, so it cannot look for anyone. An owner or
// admin fetches each folder whole (one line in the read log per folder), their
// browser opens it and looks for the name here, and they read what was found
// and choose. One step then answers the request:
//
//   see      a file for the person with the chosen memories, made in the browser
//   delete   the node deletes the chosen memories, all of them or none
//
// The receipt is the instruction. The admin's vault signs one text (Ed25519,
// the vault's signing key) that names the request, the folders searched and not
// searched, how many memories were found and chosen, and the hash of the list
// of memories chosen. The node checks every number in it that it can count
// itself, carries it out once, and writes a line to the organisation's read log
// whose subject is the hash of that signed text. The line is sealed with the
// hour. So a receipt whose hash stands in a sealed line is one the node
// carried out, and a receipt that says something else has another hash.
//
//   body      ids, counts, times and hashes. The node reads this part.
//   details   the names: the organisation, the person, the folders. Hashed
//             into the body with a random salt, sealed to the owner and the
//             admins, and handed to the person inside the receipt file.
//
// No part of a memory is in a receipt.

import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { decodeBoxPublicKey, openSealedJson, sealJson, type BoxKeyPair } from "./box";
import { DecryptError, randomBytes } from "./crypto";
import { fromBase64Url, toBase64Url, toHex, utf8 } from "./encoding";
import { canonicalJson, isSigningKey, signingFingerprint, type SigningKey } from "./life";
import { orgLogLeaf, type OrgLogFields, type OrgMember } from "./org";
import type { Memory } from "./vault";

export type OrgRequestKind = "see" | "delete";
export const ORG_REQUEST_KINDS: readonly OrgRequestKind[] = ["see", "delete"];
export const MAX_ORG_REQUESTS_OPEN = 50;
/** How many memories one answer covers. */
export const MAX_ORG_REQUEST_ITEMS = 5000;
export const DATA_RECEIPT_FORMAT = "sigil-data-receipt";

const ID = /^[A-Za-z0-9_-]{8,64}$/;
const HEX = /^[0-9a-f]{64}$/;

// ---------------------------------------------------------------- who is asked about

export interface OrgPerson {
  /** The name the request is about. */
  name: string;
  /** Other ways the person may be written: an email address, a phone number, a former name. */
  also: string[];
}

export function cleanOrgPerson(p: OrgPerson): OrgPerson {
  const line = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
  const name = line(p.name);
  if (fold(name).text.length < 2) throw new Error("Write the person's name.");
  return { name, also: [...new Set((p.also ?? []).map(line).filter((x) => fold(x).text.length >= 3))].slice(0, 20) };
}

const personContext = (orgId: string, requestId: string, memberId: string) => `org-request:${orgId}:${requestId}:${memberId}`;

/** Something about a request, sealed to each of the owner and admins. */
export function sealForManagers(orgId: string, requestId: string, managers: Pick<OrgMember, "id" | "publicKey">[], value: OrgPerson | DataReceiptDetails): { memberId: string; sealed: string }[] {
  return managers.map((m) => ({ memberId: m.id, sealed: sealJson(decodeBoxPublicKey(m.publicKey), value, personContext(orgId, requestId, m.id)) }));
}

export function openAsManager<T extends OrgPerson | DataReceiptDetails>(pair: BoxKeyPair, orgId: string, requestId: string, memberId: string, sealed: string): T {
  return openSealedJson<T>(pair, sealed, personContext(orgId, requestId, memberId));
}

// ---------------------------------------------------------------- finding them, in the browser

const WORD = /[\p{L}\p{N}]/u;
const MARK = /\p{M}/u;

/** Lower case, accents dropped, white space as one blank; `at` leads from each character back to its place in the text given. */
function fold(text: string): { text: string; at: number[] } {
  let out = "";
  const at: number[] = [];
  let i = 0;
  for (const ch of text) {
    for (const c of ch.normalize("NFKD").toLowerCase()) {
      if (MARK.test(c)) continue;
      const v = /\s/.test(c) ? " " : c;
      if (v === " " && (out === "" || out.endsWith(" "))) continue;
      out += v;
      for (let k = 0; k < v.length; k++) at.push(i);
    }
    i += ch.length;
  }
  return { text: out, at };
}

function wordAt(hay: string, needle: string): number {
  if (!needle) return -1;
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) {
    const before = i > 0 ? hay[i - 1] : "";
    const after = hay[i + needle.length] ?? "";
    const open = !WORD.test(needle[0]) || !WORD.test(before);
    const close = !WORD.test(needle[needle.length - 1]) || !WORD.test(after);
    if (open && close) return i;
  }
  return -1;
}

/** A number however it is spaced: digits compared without blanks, dots, dashes and brackets. Whole when no other digit touches it. */
function numberAt(hay: string, digits: string): { at: number; whole: boolean } | null {
  let run = "";
  let part: { at: number; whole: boolean } | null = null;
  const at: number[] = [];
  for (let i = 0; i < hay.length; i++) {
    if (/\d/.test(hay[i])) {
      run += hay[i];
      at.push(i);
      if (!run.endsWith(digits)) continue;
      const start = at[at.length - digits.length];
      const hit = { at: start, whole: !/\d/.test(hay[start - 1] ?? "") && !/\d/.test(hay[i + 1] ?? "") };
      if (hit.whole) return hit;
      part ??= hit;
    } else if (!/[\s().\-/+]/.test(hay[i])) {
      run = "";
      at.length = 0;
    }
  }
  return part;
}

export interface OrgPersonMatch {
  /** "exact" for the whole name or one of the other ways it is written. "possible" for one word of the name only, or a number that is part of a longer one. */
  strength: "exact" | "possible";
  /** What was found, as it was asked for. */
  term: string;
  /** The words around it. */
  excerpt: string;
}

/** Whether a memory names the person, by its title, its text, its tags and where it came from. Pictures are not looked at. */
export function matchOrgPerson(person: OrgPerson, m: Pick<Memory, "title" | "body" | "tags" | "source">): OrgPersonMatch | null {
  const raw = [m.title, m.body, m.tags.join(" "), m.tags.join(" ").replace(/-/g, " "), m.source?.ref ?? ""].join("\n");
  const hay = fold(raw);
  const excerpt = (i: number, length: number) => {
    const from = hay.at[i] ?? 0;
    const to = (hay.at[i + length - 1] ?? from) + 1;
    const a = Math.max(0, from - 60);
    const b = Math.min(raw.length, to + 60);
    return `${a > 0 ? "..." : ""}${raw.slice(a, b).replace(/\s+/g, " ").trim()}${b < raw.length ? "..." : ""}`;
  };
  let possible: OrgPersonMatch | null = null;
  for (const term of [person.name, ...person.also]) {
    const t = fold(term).text.trim();
    const digits = t.replace(/\D/g, "");
    if (digits.length >= 6 && !/\p{L}/u.test(t)) {
      const hit = numberAt(hay.text, digits);
      if (hit?.whole) return { strength: "exact", term, excerpt: excerpt(hit.at, digits.length) };
      // Inside a longer number, or written with a country code instead of the first zero: it may be another one.
      const near = hit ?? (digits.startsWith("0") && digits.length >= 7 ? numberAt(hay.text, digits.slice(1)) : null);
      if (near) possible ??= { strength: "possible", term, excerpt: excerpt(near.at, digits.length) };
      continue;
    }
    const i = wordAt(hay.text, t);
    if (i >= 0) return { strength: "exact", term, excerpt: excerpt(i, t.length) };
  }
  if (possible) return possible;
  for (const word of person.name.split(/\s+/)) {
    const t = fold(word).text.trim();
    if (t.length < 3) continue;
    const i = wordAt(hay.text, t);
    if (i >= 0) return { strength: "possible", term: word, excerpt: excerpt(i, t.length) };
  }
  return null;
}

// ---------------------------------------------------------------- the memories an answer covers

export interface OrgRequestItem {
  folderId: string;
  id: string;
  /** The hash of the ciphertext the admin's browser opened. A memory that changed since then is not the one they read. */
  hash: string;
}

export function orgMemoryHash(m: { head: string; body: string }): string {
  return toHex(sha256(utf8(`sigil-org-memory:v1:${m.head}\n${m.body}`)));
}

export function cleanOrgRequestItems(value: readonly OrgRequestItem[]): OrgRequestItem[] {
  if (!Array.isArray(value) || value.length > MAX_ORG_REQUEST_ITEMS) throw new Error(`One answer covers up to ${MAX_ORG_REQUEST_ITEMS} memories.`);
  const out = value.map((x) => {
    if (!x || !ID.test(String(x.folderId)) || !ID.test(String(x.id)) || !HEX.test(String(x.hash))) throw new Error("The list of memories is not valid.");
    return { folderId: x.folderId, id: x.id, hash: x.hash };
  });
  if (new Set(out.map((x) => x.id)).size !== out.length) throw new Error("A memory is in the list twice.");
  return out.sort((a, b) => (a.id < b.id ? -1 : 1));
}

export function orgRequestItemsHash(items: readonly OrgRequestItem[]): string {
  return toHex(sha256(utf8(`sigil-org-request-items:v1\n${canonicalJson(cleanOrgRequestItems(items))}`)));
}

// ---------------------------------------------------------------- the receipt

export interface DataReceiptFolder {
  id: string;
  searched: boolean;
  /** When the node served the folder to be searched. Null when it was not. */
  at: string | null;
  /** How many memories it held then. */
  memories: number;
  /** How many of those did not open in the admin's browser, so nobody read them. */
  unopened: number;
  /** How many named the person, whole name or part of it. */
  found: number;
  /** How many the admin chose to hand over or delete. */
  chosen: number;
}

export interface DataReceiptBody {
  v: 1;
  requestId: string;
  orgId: string;
  /** The site the organisation lives on. */
  origin: string;
  kind: OrgRequestKind;
  /** The member who answered, and their vault's signing key. */
  by: string;
  signingKey: string;
  openedAt: string;
  signedAt: string;
  folders: DataReceiptFolder[];
  chosen: number;
  /** The hash of the list of chosen memories, with the hash of each one's ciphertext. */
  items: string;
  /** For a request to see: the hash of the file made for the person. */
  file: string | null;
  /** The hash of the names behind the ids. */
  details: string;
}

/** The names behind a receipt's ids. The node never sees them. */
export interface DataReceiptDetails {
  salt: string;
  organisation: string;
  person: string;
  by: string;
  folders: { id: string; name: string }[];
}

/** The line in the organisation's read log that says the node carried it out. */
export type DataReceiptLine = OrgLogFields & { hour: number };

export interface DataReceipt {
  format: typeof DATA_RECEIPT_FORMAT;
  version: 1;
  body: DataReceiptBody;
  signature: string;
  details: DataReceiptDetails;
  line: DataReceiptLine;
}

const count = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 1_000_000;
const isIso = (v: unknown): v is string => typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v));
const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;

/** True for a well-formed body whose numbers agree with each other. */
export function isDataReceiptBody(value: unknown): value is DataReceiptBody {
  if (!value || typeof value !== "object") return false;
  const b = value as DataReceiptBody;
  if (Object.keys(b).length !== 14 || b.v !== 1 || ![b.requestId, b.orgId, b.by].every((x) => typeof x === "string" && ID.test(x))) return false;
  if (!ORG_REQUEST_KINDS.includes(b.kind) || !text(b.origin, 200) || !isSigningKey(b.signingKey) || !isIso(b.openedAt) || !isIso(b.signedAt)) return false;
  if (!HEX.test(String(b.items)) || !HEX.test(String(b.details)) || !count(b.chosen)) return false;
  if (b.kind === "see" ? !HEX.test(String(b.file)) : b.file !== null) return false;
  if (!Array.isArray(b.folders) || b.folders.length > 100 || new Set(b.folders.map((f) => f?.id)).size !== b.folders.length) return false;
  let chosen = 0;
  for (const f of b.folders) {
    if (!f || Object.keys(f).length !== 7 || !ID.test(String(f.id)) || typeof f.searched !== "boolean") return false;
    if (![f.memories, f.unopened, f.found, f.chosen].every(count)) return false;
    if (f.searched ? !isIso(f.at) : f.at !== null || f.memories + f.unopened + f.found + f.chosen > 0) return false;
    if (f.chosen > f.found || f.found + f.unopened > f.memories) return false;
    chosen += f.chosen;
  }
  return chosen === b.chosen;
}

export function dataReceiptDetailsHash(d: DataReceiptDetails): string {
  return toHex(sha256(utf8(`sigil-data-receipt-details:v1\n${canonicalJson(d)}`)));
}

const bodyMessage = (body: string) => utf8(`sigil-data-receipt-v1\n${body}`);

/** What the line in the read log carries: the hash of the signed text and its signature. */
export function dataReceiptHash(body: string, signature: string): string {
  return toHex(sha256(utf8(`sigil-data-receipt-hash:v1\n${body}\n${signature}`)));
}

export function signDataReceipt(key: SigningKey, input: Omit<DataReceiptBody, "v" | "signingKey" | "details" | "chosen">, names: Omit<DataReceiptDetails, "salt">): { body: string; signature: string; details: DataReceiptDetails } {
  const details: DataReceiptDetails = {
    salt: toHex(randomBytes(32)),
    organisation: names.organisation.slice(0, 120),
    person: names.person.slice(0, 200),
    by: names.by.slice(0, 80),
    folders: names.folders.map((f) => ({ id: f.id, name: f.name.slice(0, 120) })),
  };
  const body: DataReceiptBody = { ...input, v: 1, signingKey: key.publicKey, chosen: input.folders.reduce((n, f) => n + f.chosen, 0), details: dataReceiptDetailsHash(details) };
  if (!isDataReceiptBody(body)) throw new Error("The numbers of this receipt do not agree.");
  const text = canonicalJson(body);
  return { body: text, signature: toBase64Url(ed25519.sign(bodyMessage(text), key.seed)), details };
}

/** The signature over exactly this text and the form of the body. Null when anything is off. Whose key it is, is for the caller. */
export function verifyDataReceipt(body: string, signature: string): DataReceiptBody | null {
  try {
    const b = JSON.parse(body) as DataReceiptBody;
    if (canonicalJson(b) !== body || !isDataReceiptBody(b)) return null;
    const sig = fromBase64Url(signature);
    return sig.length === 64 && ed25519.verify(sig, bodyMessage(body), fromBase64Url(b.signingKey)) ? b : null;
  } catch {
    return null;
  }
}

/** The step of the read log that stands for each kind of answer. */
export const DATA_RECEIPT_STEP = { see: "exported", delete: "erased" } as const;

export function parseDataReceipt(value: string): DataReceipt {
  const r = JSON.parse(value) as DataReceipt;
  if (r?.format !== DATA_RECEIPT_FORMAT || r.version !== 1 || !r.body || !r.details || !r.line || typeof r.signature !== "string") throw new Error("This is not a Sigil data receipt.");
  const d = r.details;
  if (![d.salt, d.organisation, d.person, d.by].every((x) => text(x, 400)) || !Array.isArray(d.folders) || !d.folders.every((f) => f && text(f.id, 64) && text(f.name, 200))) throw new Error("The names in this receipt are damaged.");
  return r;
}

export interface DataReceiptCheck {
  name: "signature" | "names" | "line";
  ok: boolean;
  detail: string;
}

/** Everything about a receipt that can be checked from the file alone, and the leaf to look for in its hour's seal. */
export function checkDataReceipt(r: DataReceipt): { ok: boolean; checks: DataReceiptCheck[]; leaf: string } {
  const checks: DataReceiptCheck[] = [];
  const body = canonicalJson(r.body);
  const signed = verifyDataReceipt(body, r.signature) !== null;
  checks.push({ name: "signature", ok: signed, detail: signed ? `Signed by the vault that answered the request, with the key ${signingFingerprint(r.body.signingKey)}.` : "The signature does not match the receipt: it was changed, or never signed." });
  const names = dataReceiptDetailsHash(r.details) === r.body.details && canonicalJson(r.details.folders.map((f) => f.id).sort()) === canonicalJson((Array.isArray(r.body.folders) ? r.body.folders : []).map((f) => f.id).sort());
  checks.push({ name: "names", ok: names, detail: names ? "The names of the organisation, the person and the folders are the ones that were signed." : "The names in this receipt are not the ones that were signed." });
  const l = r.line;
  const line =
    l.orgId === r.body.orgId &&
    l.memberId === r.body.by &&
    l.actor === "vault" &&
    l.step === DATA_RECEIPT_STEP[r.body.kind] &&
    l.count === r.body.chosen &&
    l.subject === `${r.body.requestId}.${dataReceiptHash(body, r.signature)}`;
  checks.push({ name: "line", ok: line, detail: line ? `The node wrote this receipt to the organisation's read log when it carried it out, on ${l.at.slice(0, 16).replace("T", " ")} UTC.` : "The line of the read log in this file is not about this receipt." });
  return { ok: checks.every((c) => c.ok), checks, leaf: orgLogLeaf(l) };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What a receipt says, in plain words. */
export function describeDataReceipt(r: DataReceipt): { headline: string; searched: string[]; notSearched: string[] } {
  const name = (id: string) => r.details.folders.find((f) => f.id === id)?.name ?? "a folder";
  const did =
    r.body.kind === "see"
      ? `${r.details.organisation} answered a request from ${r.details.person} to see their data: ${plural(r.body.chosen, "memory", "memories")} handed over`
      : `${r.details.organisation} answered a request from ${r.details.person} to have their data deleted: ${plural(r.body.chosen, "memory", "memories")} deleted`;
  return {
    headline: did,
    searched: r.body.folders
      .filter((f) => f.searched)
      .map((f) => `${name(f.id)}: ${plural(f.memories, "memory", "memories")}, ${f.found} found, ${f.chosen} ${r.body.kind === "see" ? "handed over" : "deleted"}${f.unopened ? `, ${f.unopened} did not open and ${f.unopened === 1 ? "was" : "were"} not searched` : ""}`),
    notSearched: r.body.folders.filter((f) => !f.searched).map((f) => name(f.id)),
  };
}

// ---------------------------------------------------------------- the file for the person

const escape = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The chosen memories as one page that opens in any browser, with nothing loaded from anywhere. */
export function dataExportFile(input: { organisation: string; person: string; madeAt: string; memories: (Pick<Memory, "title" | "body" | "tags" | "createdAt" | "editedAt" | "image"> & { folder: string })[]; notSearched: string[] }): string {
  const day = (v: string) => escape(String(v).slice(0, 10));
  const items = input.memories
    .map(
      (m) => `<article>
<h2>${escape(m.title)}</h2>
<p class="meta">Folder: ${escape(m.folder)}. Written ${day(m.createdAt)}, last changed ${day(m.editedAt)}.${m.tags.length ? ` Tags: ${escape(m.tags.join(", "))}.` : ""}</p>
<div class="text">${escape(m.body)}</div>${m.image ? `\n<img alt="Picture kept with this memory" src="data:${escape(m.image.type)};base64,${escape(m.image.data)}">` : ""}
</article>`,
    )
    .join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<title>${escape(`What ${input.organisation} holds about ${input.person}`)}</title>
<style>body{font:16px/1.6 Georgia,serif;max-width:44rem;margin:3rem auto;padding:0 1.25rem;color:#111;background:#fff}h1,h2{font-weight:400;line-height:1.25}article{border-top:1px solid #bbb;padding:1.25rem 0}.meta{color:#555;font-size:.9rem}.text{white-space:pre-wrap;overflow-wrap:anywhere}img{max-width:100%}</style>
</head>
<body>
<h1>${escape(`What ${input.organisation} holds about ${input.person}`)}</h1>
<p>Made on ${day(input.madeAt)} in answer to a request to see this data. ${escape(plural(input.memories.length, "memory", "memories"))} chosen by the person who answered it.${input.notSearched.length ? ` Folders that were not searched: ${escape(input.notSearched.join(", "))}.` : ""} The receipt that came with this file holds its fingerprint.</p>
${items || "<p>Nothing was chosen to hand over.</p>"}
</body>
</html>
`;
}

export function dataFileHash(file: string | Uint8Array): string {
  return toHex(sha256(typeof file === "string" ? utf8(file) : file));
}

/** For the owner and admins: a receipt built again from what the node keeps and the names sealed to them. */
export function assembleDataReceipt(body: string, signature: string, details: DataReceiptDetails, line: DataReceiptLine): DataReceipt {
  const b = verifyDataReceipt(body, signature);
  if (!b) throw new DecryptError("The node returned a receipt that is not signed.");
  const { id, orgId, memberId, actor, step, folderId, subject, count, at, salt, hour } = line;
  return { format: DATA_RECEIPT_FORMAT, version: 1, body: b, signature, details, line: { id, orgId, memberId, actor, step, folderId, subject, count, at, salt, hour } };
}
