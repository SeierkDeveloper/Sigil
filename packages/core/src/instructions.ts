// A last instruction set: what is deleted, what is kept and what is passed on
// once the owner's legacy plan is released.
//
// On the owner's device:
//
//   rules           one per folder or memory the owner decided about: delete,
//                   keep, or pass on to people named by vault code. A rule on
//                   a memory wins over the rule on its folder. Whatever has no
//                   rule is kept.
//   directive       the rules by folder id and memory id, the public keys of
//                   the people, and for each person the hash of their
//                   hand-over. No name, no title, no text. This is what the
//                   node carries out, and the owner's vault signs it (Ed25519,
//                   the vault's signing key), so the node carries out only
//                   what the owner signed.
//   hand-over       per person, sealed to their vault public key (box.ts): the
//                   keys of the folders passed on to them and copies of the
//                   single memories passed on to them. The node keeps the box
//                   back until the set is carried out, and cannot open it.
//   owner's record  the same set with names, under the vault key, so the owner
//                   can read and change it and the read log can name what was
//                   deleted after it is gone.
//
// The node stores the signed directive, sealed boxes and one envelope. It
// never holds a folder key, a copy of a memory or a name in readable form.

import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { decodeBoxPublicKey, isBoxPublicKey, openSealedJson, sealJson, type BoxKeyPair } from "./box";
import { DecryptError, decryptJson, encryptJson, randomBytes, randomId } from "./crypto";
import { fromBase64Url, toBase64Url, toHex, utf8 } from "./encoding";
import { AAD } from "./keys";
import { canonicalJson, isSigningKey, type SigningKey } from "./life";

/** How many rules one set holds: every folder of a full vault and then some single memories. */
export const MAX_INSTRUCTION_RULES = 600;
export const MAX_INSTRUCTION_HEIRS = 12;
/** How many single memories are passed on to one person as copies. A whole folder has no such limit. */
export const MAX_INSTRUCTION_COPIES = 40;
/** The longest a copied memory's text may be; longer ones are cut and marked. */
export const MAX_INSTRUCTION_COPY_BODY = 20_000;

const ID = /^[A-Za-z0-9_-]{8,64}$/;
const HEX = /^[0-9a-f]{64}$/;

export class InstructionError extends Error {
  constructor(
    message: string,
    public code: string,
  ) {
    super(message);
    this.name = "InstructionError";
  }
}

// ---------------------------------------------------------------- the rules

export type InstructionAction = "delete" | "keep" | "pass";
export type InstructionTarget = "folder" | "memory";

export interface InstructionRule {
  kind: InstructionTarget;
  /** The folder id or memory id. */
  id: string;
  action: InstructionAction;
  /** For "pass": the ids of the people it goes to. Empty otherwise. */
  to: string[];
}

/** A person something is passed on to, as the owner named them. */
export interface InstructionHeir {
  id: string;
  /** What the owner calls them. */
  label: string;
  publicKey: string;
}

const ACTIONS: readonly InstructionAction[] = ["delete", "keep", "pass"];

/** Checks the rules and returns them in the one order that is signed. Throws InstructionError with words for the owner. */
export function cleanInstructionRules(rules: readonly InstructionRule[], heirIds: readonly string[]): InstructionRule[] {
  if (!Array.isArray(rules) || rules.length === 0) throw new InstructionError("Decide about at least one folder or memory.", "empty");
  if (rules.length > MAX_INSTRUCTION_RULES) throw new InstructionError(`A set holds up to ${MAX_INSTRUCTION_RULES} decisions.`, "too_many");
  const seen = new Set<string>();
  const out: InstructionRule[] = [];
  for (const r of rules) {
    if (!r || (r.kind !== "folder" && r.kind !== "memory") || typeof r.id !== "string" || !ID.test(r.id) || !ACTIONS.includes(r.action)) throw new InstructionError("A decision in the set is not valid.", "invalid");
    const key = `${r.kind}:${r.id}`;
    if (seen.has(key)) throw new InstructionError("A folder or memory is in the set twice.", "invalid");
    seen.add(key);
    const to: string[] = [...new Set<string>(Array.isArray(r.to) ? r.to.map(String) : [])].sort();
    if (r.action === "pass") {
      if (to.length === 0) throw new InstructionError("Choose who it is passed on to.", "no_people");
      if (to.some((id) => !heirIds.includes(id))) throw new InstructionError("Something is passed on to a person who is not in the set.", "invalid");
    } else if (to.length) throw new InstructionError("Only what is passed on names people.", "invalid");
    out.push({ kind: r.kind, id: r.id, action: r.action, to });
  }
  return out.sort((a, b) => (a.kind === b.kind ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.kind === "folder" ? -1 : 1));
}

// ---------------------------------------------------------------- the directive and its signature

/** What the node reads and carries out. Ids, actions, public keys and hashes: nothing that says what a folder or memory is. */
export interface InstructionDirective {
  v: 1;
  setId: string;
  /** Goes up with every change, so an older signed set cannot be put back. */
  epoch: number;
  signedAt: string;
  rules: InstructionRule[];
  heirs: {
    id: string;
    publicKey: string;
    /** The hash of this person's sealed hand-over: the node cannot put another box in its place. */
    handover: string;
    /** The hash of a value only the opened hand-over gives: an opening is logged only when the box was really opened. */
    opened: string;
  }[];
}

export interface SignedInstructions {
  /** The directive as the exact text that was signed. */
  directive: string;
  /** The owner's vault signing key (Ed25519, base64url). */
  signingKey: string;
  signature: string;
}

function instructionMessage(directive: string): Uint8Array {
  return utf8(`sigil-last-instructions-v1\n${directive}`);
}

export function instructionHandoverHash(sealed: string): string {
  return toHex(sha256(utf8(`sigil-instructions-handover:v1:${sealed}`)));
}

export function instructionOpenHash(proof: string): string {
  return toHex(sha256(utf8(`sigil-instructions-opened:v1:${proof}`)));
}

export function signInstructions(key: SigningKey, directive: InstructionDirective): SignedInstructions {
  const text = canonicalJson(directive);
  return { directive: text, signingKey: key.publicKey, signature: toBase64Url(ed25519.sign(instructionMessage(text), key.seed)) };
}

/**
 * Checks a signed set: the signature is by the key it names over exactly this
 * text, and the text is a well-formed directive. Returns the directive, or
 * null when anything is off. Whether the key is the owner's is for the caller.
 */
export function verifyInstructions(signed: SignedInstructions): InstructionDirective | null {
  try {
    if (!signed || typeof signed.directive !== "string" || !isSigningKey(signed.signingKey)) return null;
    const sig = fromBase64Url(String(signed.signature ?? ""));
    if (sig.length !== 64 || !ed25519.verify(sig, instructionMessage(signed.directive), fromBase64Url(signed.signingKey))) return null;
    const d = JSON.parse(signed.directive) as InstructionDirective;
    // One text per directive: a reordered or padded copy is not the signed one.
    if (canonicalJson(d) !== signed.directive) return null;
    if (d.v !== 1 || typeof d.setId !== "string" || !ID.test(d.setId) || !Number.isInteger(d.epoch) || d.epoch < 1 || typeof d.signedAt !== "string" || Number.isNaN(Date.parse(d.signedAt))) return null;
    if (!Array.isArray(d.heirs) || d.heirs.length > MAX_INSTRUCTION_HEIRS) return null;
    for (const h of d.heirs) if (!h || typeof h.id !== "string" || !ID.test(h.id) || !isBoxPublicKey(h.publicKey) || !HEX.test(String(h.handover)) || !HEX.test(String(h.opened))) return null;
    if (new Set(d.heirs.map((h) => h.id)).size !== d.heirs.length || new Set(d.heirs.map((h) => h.publicKey)).size !== d.heirs.length) return null;
    const rules = cleanInstructionRules(d.rules, d.heirs.map((h) => h.id));
    if (canonicalJson(rules) !== canonicalJson(d.rules)) return null;
    // Every person in the set receives something.
    if (d.heirs.some((h) => !rules.some((r) => r.to.includes(h.id)))) return null;
    return d;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- what a person receives

/** A single memory passed on: a copy, as it was when the owner signed. */
export interface InstructionCopy {
  id: string;
  title: string;
  body: string;
  /** The folder it was copied from, by name. */
  folder: string;
  /** When the memory was last written, as the owner's vault had it. */
  writtenAt: string;
}

export interface InstructionHandover {
  v: 1;
  setId: string;
  epoch: number;
  heirId: string;
  owner: string;
  /** What the owner calls this person. */
  label: string;
  /** Folders passed on whole: the key opens the folder as it stands on the node when the set is carried out. */
  folders: { id: string; name: string; key: string }[];
  memories: InstructionCopy[];
  /** Shown to the node, hashed in the signed directive, when the box is opened. */
  proof: string;
  signedAt: string;
}

function handoverContext(setId: string, epoch: number, heirId: string): string {
  return `instructions-handover:${setId}:${epoch}:${heirId}`;
}

const iso = (v: unknown) => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : "");

function cleanCopy(m: InstructionCopy): InstructionCopy {
  return {
    id: String(m?.id ?? ""),
    title: String(m?.title ?? "").slice(0, 300),
    body: String(m?.body ?? "").slice(0, MAX_INSTRUCTION_COPY_BODY + 60),
    folder: String(m?.folder ?? "").slice(0, 120),
    writtenAt: iso(m?.writtenAt),
  };
}

function cleanHandover(h: InstructionHandover, ref: { setId: string; epoch: number; heirId: string }): InstructionHandover {
  return {
    v: 1,
    setId: ref.setId,
    epoch: ref.epoch,
    heirId: ref.heirId,
    owner: String(h.owner ?? "").slice(0, 80),
    label: String(h.label ?? "").slice(0, 80),
    folders: (Array.isArray(h.folders) ? h.folders : [])
      .filter((f) => {
        try {
          return f && typeof f.id === "string" && ID.test(f.id) && typeof f.key === "string" && fromBase64Url(f.key).length === 32;
        } catch {
          return false;
        }
      })
      .map((f) => ({ id: f.id, name: String(f.name ?? "").slice(0, 120), key: f.key })),
    memories: (Array.isArray(h.memories) ? h.memories : []).slice(0, MAX_INSTRUCTION_COPIES).map(cleanCopy),
    proof: String(h.proof ?? ""),
    signedAt: iso(h.signedAt),
  };
}

export function sealInstructionHandover(publicKey: string, h: InstructionHandover): string {
  return sealJson(decodeBoxPublicKey(publicKey), h, handoverContext(h.setId, h.epoch, h.heirId));
}

export function openInstructionHandover(pair: BoxKeyPair, ref: { setId: string; epoch: number; heirId: string; sealed: string }): InstructionHandover {
  const h = openSealedJson<InstructionHandover>(pair, ref.sealed, handoverContext(ref.setId, ref.epoch, ref.heirId));
  if (h.setId !== ref.setId || h.epoch !== ref.epoch || h.heirId !== ref.heirId) throw new DecryptError("This hand-over belongs to another set.");
  return cleanHandover(h, ref);
}

/** A memory as it is passed on: a copy, cut to the longest length a hand-over carries. */
export function instructionCopy(m: { id: string; title: string; body: string; editedAt?: string }, folder: string): InstructionCopy {
  const body = String(m.body ?? "");
  return cleanCopy({
    id: m.id,
    title: m.title,
    body: body.length > MAX_INSTRUCTION_COPY_BODY ? `${body.slice(0, MAX_INSTRUCTION_COPY_BODY)}\n[cut here when the instructions were signed]` : body,
    folder,
    writtenAt: m.editedAt ?? "",
  });
}

// ---------------------------------------------------------------- the owner's record

/** A rule as the owner wrote it: with the name of what it is about, as it was when they signed. */
export interface InstructionOwnerRule extends InstructionRule {
  /** The folder's name or the memory's title. */
  name: string;
  /** For a memory: the name of its folder. */
  folder?: string;
  /** For a memory passed on: when it was last written, so the vault can tell the copy went stale. */
  editedAt?: string;
}

/** What the owner's vault keeps about the set, under the vault key. No folder key and no copy of a memory. */
export interface InstructionOwnerRecord {
  v: 1;
  id: string;
  epoch: number;
  owner: string;
  rules: InstructionOwnerRule[];
  heirs: InstructionHeir[];
  signedAt: string;
}

export async function sealInstructionRecord(vaultKey: CryptoKey, r: InstructionOwnerRecord): Promise<string> {
  return encryptJson(vaultKey, r, AAD.instructionsOwner(r.id));
}

export async function openInstructionRecord(vaultKey: CryptoKey, setId: string, envelope: string): Promise<InstructionOwnerRecord> {
  const r = await decryptJson<InstructionOwnerRecord>(vaultKey, envelope, AAD.instructionsOwner(setId));
  if (r.id !== setId) throw new DecryptError("This record belongs to another set.");
  const heirs = (Array.isArray(r.heirs) ? r.heirs : []).filter((h) => h && typeof h.id === "string" && isBoxPublicKey(h.publicKey)).map((h) => ({ id: h.id, label: String(h.label ?? "").slice(0, 80), publicKey: h.publicKey }));
  const rules = (Array.isArray(r.rules) ? r.rules : [])
    .filter((x) => x && (x.kind === "folder" || x.kind === "memory") && typeof x.id === "string" && ACTIONS.includes(x.action))
    .map((x) => ({
      kind: x.kind,
      id: x.id,
      action: x.action,
      to: (Array.isArray(x.to) ? x.to.map(String) : []).filter((id) => heirs.some((h) => h.id === id)),
      name: String(x.name ?? "").slice(0, 300),
      ...(x.folder ? { folder: String(x.folder).slice(0, 120) } : {}),
      ...(x.editedAt ? { editedAt: String(x.editedAt) } : {}),
    }));
  return { v: 1, id: setId, epoch: Number(r.epoch) || 1, owner: String(r.owner ?? "").slice(0, 80), rules, heirs, signedAt: iso(r.signedAt) };
}

// ---------------------------------------------------------------- signing and sealing a set

export interface InstructionInput {
  /** Left out, a new id is made. */
  id?: string;
  /** One more than the set it replaces; 1 for a first set. */
  epoch: number;
  owner: string;
  rules: InstructionOwnerRule[];
  heirs: InstructionHeir[];
  /** The key and name of every folder that is passed on. */
  folders: { id: string; name: string; raw: Uint8Array }[];
  /** Every single memory that is passed on, opened, to be copied. */
  memories: { id: string; title: string; body: string; folder: string; editedAt?: string }[];
  /** The time on the owner's device, for tests. */
  now?: number;
}

export interface SealedInstructions extends SignedInstructions {
  id: string;
  epoch: number;
  ownerBox: string;
  heirs: { id: string; publicKey: string; handover: string }[];
}

/**
 * Seals a hand-over for every person, writes the directive that names their
 * hashes, and signs it with the vault's signing key. What comes back is safe
 * to hand to the node.
 */
export async function sealInstructions(vaultKey: CryptoKey, signer: SigningKey, input: InstructionInput): Promise<SealedInstructions> {
  const id = input.id ?? randomId();
  const owner = input.owner.trim().slice(0, 80);
  if (!owner) throw new InstructionError("Say your name, as the people you pass things on to will see it.", "invalid");
  if (!Number.isInteger(input.epoch) || input.epoch < 1) throw new InstructionError("The set has no valid version.", "invalid");
  if (input.heirs.length > MAX_INSTRUCTION_HEIRS) throw new InstructionError(`Things are passed on to up to ${MAX_INSTRUCTION_HEIRS} people.`, "too_many");
  if (input.heirs.some((h) => !isBoxPublicKey(h.publicKey) || !ID.test(h.id))) throw new InstructionError("A person in the list has no usable vault key.", "invalid");
  if (new Set(input.heirs.map((h) => h.id)).size !== input.heirs.length) throw new InstructionError("A person is listed twice.", "invalid");
  if (new Set(input.heirs.map((h) => h.publicKey)).size !== input.heirs.length) throw new InstructionError("The same vault is listed twice.", "invalid");
  const rules = cleanInstructionRules(input.rules, input.heirs.map((h) => h.id));
  // People nothing is passed on to are left out of the set.
  const heirs = input.heirs.filter((h) => rules.some((r) => r.to.includes(h.id))).map((h) => ({ id: h.id, label: h.label.trim().slice(0, 80) || "Someone", publicKey: h.publicKey }));
  const signedAt = new Date(input.now ?? Date.now()).toISOString();

  const sealedHeirs: InstructionDirective["heirs"] = [];
  const boxes: SealedInstructions["heirs"] = [];
  for (const h of heirs) {
    const mine = rules.filter((r) => r.to.includes(h.id));
    const folders = mine
      .filter((r) => r.kind === "folder")
      .map((r) => {
        const f = input.folders.find((x) => x.id === r.id);
        if (!f || f.raw.length !== 32) throw new InstructionError("A folder that is passed on could not be opened. Reload the vault and try again.", "no_folder");
        return { id: f.id, name: f.name.slice(0, 120), key: toBase64Url(f.raw) };
      });
    const memories = mine
      .filter((r) => r.kind === "memory")
      .map((r) => {
        const m = input.memories.find((x) => x.id === r.id);
        if (!m) throw new InstructionError("A memory that is passed on no longer exists.", "no_memory");
        return instructionCopy(m, m.folder);
      });
    if (memories.length > MAX_INSTRUCTION_COPIES) throw new InstructionError(`Up to ${MAX_INSTRUCTION_COPIES} single memories are passed on to one person. Pass on a whole folder instead.`, "too_many");
    const proof = toBase64Url(randomBytes(32));
    const handover = sealInstructionHandover(h.publicKey, { v: 1, setId: id, epoch: input.epoch, heirId: h.id, owner, label: h.label, folders, memories, proof, signedAt });
    sealedHeirs.push({ id: h.id, publicKey: h.publicKey, handover: instructionHandoverHash(handover), opened: instructionOpenHash(proof) });
    boxes.push({ id: h.id, publicKey: h.publicKey, handover });
  }

  const signed = signInstructions(signer, { v: 1, setId: id, epoch: input.epoch, signedAt, rules, heirs: sealedHeirs });
  const named = new Map(input.rules.map((r) => [`${r.kind}:${r.id}`, r]));
  const ownerBox = await sealInstructionRecord(vaultKey, {
    v: 1,
    id,
    epoch: input.epoch,
    owner,
    rules: rules.map((r) => {
      const n = named.get(`${r.kind}:${r.id}`);
      return { ...r, name: String(n?.name ?? "").slice(0, 300), ...(n?.folder ? { folder: n.folder.slice(0, 120) } : {}), ...(n?.editedAt ? { editedAt: n.editedAt } : {}) };
    }),
    heirs,
    signedAt,
  });
  return { id, epoch: input.epoch, ...signed, ownerBox, heirs: boxes };
}

// ---------------------------------------------------------------- after it was carried out

/** What a person keeps in their own vault once they opened their hand-over, under their vault key. */
export interface InstructionKept {
  v: 1;
  setId: string;
  handover: InstructionHandover;
  openedAt: string;
}

export async function sealInstructionKept(vaultKey: CryptoKey, kept: InstructionKept): Promise<string> {
  return encryptJson(vaultKey, kept, AAD.instructionsKept(kept.setId));
}

export async function openInstructionKept(vaultKey: CryptoKey, setId: string, envelope: string): Promise<InstructionKept> {
  const k = await decryptJson<InstructionKept>(vaultKey, envelope, AAD.instructionsKept(setId));
  if (k.setId !== setId) throw new DecryptError("This record belongs to another set.");
  return { v: 1, setId, handover: cleanHandover(k.handover, { setId, epoch: Number(k.handover?.epoch) || 1, heirId: String(k.handover?.heirId ?? "") }), openedAt: iso(k.openedAt) };
}

export function newInstructionHeirId(): string {
  return randomId();
}

// ---------------------------------------------------------------- what will happen

/** The vault as the rules are read against it: its folders and which memory is in which. */
export interface InstructionVault {
  folders: { id: string; name: string }[];
  memories: { id: string; folderId: string; title: string }[];
}

export interface InstructionPreview {
  /** Folders whose rule is delete: how many memories go, how many stay because they have a rule of their own, and whether the folder and its key go too. */
  deletedFolders: { id: string; name: string; memories: number; spared: number; destroyed: boolean }[];
  /** Single memories deleted by their own rule, in a folder that stays. */
  deletedMemories: { id: string; title: string; folder: string }[];
  /** Per person: the folders they will read and the single memories they get a copy of. */
  passed: { heir: InstructionHeir; folders: { id: string; name: string; memories: number }[]; memories: { id: string; title: string }[] }[];
  /** Folders and single memories the owner said to keep. */
  keptFolders: { id: string; name: string; memories: number }[];
  keptMemories: { id: string; title: string; folder: string }[];
  /** Folders with no rule: kept as they are. */
  untouched: number;
  /** How many memories have their ciphertext destroyed in all. */
  memoriesDeleted: number;
  /** Rules about a folder or memory that is no longer in the vault. */
  missing: InstructionRule[];
  /** What stops the set from being signed, in words for the owner. */
  problems: string[];
  /** What the owner should know before signing. */
  notes: string[];
}

/**
 * Works out what a set will do to the vault as it stands now. The node works
 * the same way against the vault as it stands on the day: a rule on a memory
 * wins over the rule on its folder, and whatever has no rule is kept.
 * `legacy` is who the owner's legacy plan gives which folders to.
 */
export function previewInstructions(rules: readonly InstructionRule[], heirs: readonly InstructionHeir[], vault: InstructionVault, legacy: { label: string; folderIds: string[] }[] = []): InstructionPreview {
  const folderName = new Map(vault.folders.map((f) => [f.id, f.name]));
  const inFolder = new Map<string, { id: string; folderId: string; title: string }[]>();
  for (const m of vault.memories) inFolder.set(m.folderId, [...(inFolder.get(m.folderId) ?? []), m]);
  const memory = new Map(vault.memories.map((m) => [m.id, m]));
  const folderRule = new Map(rules.filter((r) => r.kind === "folder").map((r) => [r.id, r]));
  const memoryRule = new Map(rules.filter((r) => r.kind === "memory").map((r) => [r.id, r]));
  const out: InstructionPreview = { deletedFolders: [], deletedMemories: [], passed: [], keptFolders: [], keptMemories: [], untouched: 0, memoriesDeleted: 0, missing: [], problems: [], notes: [] };
  const quote = (s: string) => `"${s}"`;

  for (const r of rules) if (r.kind === "folder" ? !folderName.has(r.id) : !memory.has(r.id)) out.missing.push(r);
  if (out.missing.length) out.problems.push(`${out.missing.length === 1 ? "One decision is" : `${out.missing.length} decisions are`} about something that is no longer in your vault. Remove ${out.missing.length === 1 ? "it" : "them"} from the set.`);

  let foldersLeft = vault.folders.length;
  for (const f of vault.folders) {
    const rule = folderRule.get(f.id);
    const mine = inFolder.get(f.id) ?? [];
    if (!rule) {
      out.untouched++;
    } else if (rule.action === "keep") {
      out.keptFolders.push({ id: f.id, name: f.name, memories: mine.length });
    } else if (rule.action === "delete") {
      const spared = mine.filter((m) => memoryRule.get(m.id)?.action === "keep").length;
      // The node never leaves a vault without a folder: the last one is emptied and stays.
      const destroyed = spared === 0 && foldersLeft > 1;
      if (destroyed) foldersLeft--;
      out.deletedFolders.push({ id: f.id, name: f.name, memories: mine.length - spared, spared, destroyed });
      out.memoriesDeleted += mine.length - spared;
      if (spared) out.notes.push(`${quote(f.name)} is emptied but not destroyed: ${spared === 1 ? "a memory" : `${spared} memories`} in it you chose to keep still ${spared === 1 ? "needs" : "need"} its key.`);
      else if (!destroyed) out.notes.push(`${quote(f.name)} is emptied but stays as an empty folder: a vault always keeps one folder.`);
      for (const p of legacy) if (p.folderIds.includes(f.id)) out.notes.push(`Your legacy plan gives ${quote(f.name)} to ${p.label}. It will be deleted here, so ${p.label} will find nothing in it.`);
    }
  }

  for (const r of rules) {
    if (r.kind !== "memory") continue;
    const m = memory.get(r.id);
    if (!m) continue;
    const parent = folderRule.get(m.folderId)?.action;
    const folder = folderName.get(m.folderId) ?? "";
    if (r.action === "delete") {
      if (parent !== "delete") {
        out.deletedMemories.push({ id: m.id, title: m.title, folder });
        out.memoriesDeleted++;
      }
    } else if (r.action === "keep") {
      out.keptMemories.push({ id: m.id, title: m.title, folder });
      if (parent === "pass") out.problems.push(`${quote(m.title)} is kept, but its folder ${quote(folder)} is passed on, and the folder's key opens everything in it. Move the memory to another folder, or change one of the two decisions.`);
    } else if (parent === "delete") {
      out.notes.push(`${quote(m.title)} is passed on as a copy; the original is deleted with its folder ${quote(folder)}.`);
    }
  }

  for (const h of heirs) {
    const folders = rules.filter((r) => r.kind === "folder" && r.action === "pass" && r.to.includes(h.id) && folderName.has(r.id)).map((r) => ({ id: r.id, name: folderName.get(r.id)!, memories: (inFolder.get(r.id) ?? []).filter((m) => memoryRule.get(m.id)?.action !== "delete").length }));
    const memories = rules.filter((r) => r.kind === "memory" && r.action === "pass" && r.to.includes(h.id) && memory.has(r.id)).map((r) => ({ id: r.id, title: memory.get(r.id)!.title }));
    if (folders.length || memories.length) out.passed.push({ heir: h, folders, memories });
    if (memories.length > MAX_INSTRUCTION_COPIES) out.problems.push(`Up to ${MAX_INSTRUCTION_COPIES} single memories are passed on to one person. For ${h.label}, pass on a whole folder instead.`);
  }
  for (const r of rules) if (r.action === "pass" && r.to.length === 0) out.problems.push(`Choose who ${quote(r.kind === "folder" ? (folderName.get(r.id) ?? "a folder") : (memory.get(r.id)?.title ?? "a memory"))} is passed on to.`);
  if (rules.length === 0) out.problems.push("Decide about at least one folder or memory.");
  return out;
}
