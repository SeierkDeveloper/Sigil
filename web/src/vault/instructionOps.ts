// Last instructions on the device: writing and signing the set, taking it
// back, and, for a person something was passed on to, opening the hand-over
// and reading what is in it. Folder keys and copies of memories are sealed
// and opened here; the Api carries the signed directive, sealed boxes,
// envelopes, ids and times.

import {
  decryptMemory,
  fromBase64Url,
  InstructionError,
  newInstructionHeirId,
  openFolderWithRaw,
  openInstructionHandover,
  openInstructionKept,
  openInstructionRecord,
  previewInstructions,
  sealInstructionKept,
  sealInstructions,
  vaultSigningKey,
  verifyInstructions,
  type BoxKeyPair,
  type InstructionAction,
  type InstructionCopy,
  type InstructionDirective,
  type InstructionHandover,
  type InstructionHeir,
  type InstructionKept,
  type InstructionOwnerRecord,
  type InstructionOwnerRule,
  type InstructionPreview,
  type InstructionRule,
  type InstructionTarget,
  type Memory,
  type OpenFolder,
} from "@sigil/core";
import type { Api } from "./api";
import type { Unlocked, VaultData } from "./ops";

// ---------------------------------------------------------------- what the server sends

export type CarriedOutcome = "deleted" | "destroyed" | "emptied" | "gone" | "kept" | "passed";

export interface CarriedResult {
  at: string;
  rules: { kind: InstructionTarget; id: string; action: InstructionAction; outcome: CarriedOutcome; count: number }[];
}

export interface ServerInstructionSet {
  id: string;
  epoch: number;
  directive: string;
  signingKey: string;
  signature: string;
  ownerBox: string;
  state: "waiting" | "carried" | "refused";
  result: CarriedResult | null;
  createdAt: string;
  updatedAt: string;
  carriedAt: string | null;
  heirs: { id: string; hasVault: boolean; releasedAt: string | null; openedAt: string | null }[];
}

export interface ServerHandover {
  setId: string;
  heirId: string;
  epoch: number;
  releasedAt: string;
  openedAt: string | null;
  kept: boolean;
}

export interface ServerInstructions {
  mine: ServerInstructionSet | null;
  forMe: ServerHandover[];
}

export const NO_INSTRUCTIONS: ServerInstructions = { mine: null, forMe: [] };

// ---------------------------------------------------------------- what the vault shows

/** The set this vault signed: its record with names, how it stands on the node, and whether what the node holds is what this vault signed. */
export interface OwnInstructions {
  id: string;
  /** Null when the record did not open with this vault's key. */
  record: InstructionOwnerRecord | null;
  /** The directive the node holds, if its signature checks out against this vault's signing key. Null when it does not. */
  directive: InstructionDirective | null;
  server: ServerInstructionSet;
}

export interface InstructionState {
  mine: OwnInstructions | null;
  forMe: ServerHandover[];
  unreadable: number;
}

export const EMPTY_INSTRUCTIONS: InstructionState = { mine: null, forMe: [], unreadable: 0 };

export async function openInstructionState(vault: Unlocked, server: ServerInstructions): Promise<InstructionState> {
  const out: InstructionState = { mine: null, forMe: server.forMe, unreadable: 0 };
  if (server.mine) {
    let record: InstructionOwnerRecord | null = null;
    try {
      record = await openInstructionRecord(vault.key, server.mine.id, server.mine.ownerBox);
    } catch {
      out.unreadable++;
    }
    // The device checks for itself that the node holds the set this vault signed.
    const mineKey = (await vaultSigningKey(vault.raw)).publicKey;
    const directive = server.mine.signingKey === mineKey ? verifyInstructions(server.mine) : null;
    out.mine = { id: server.mine.id, record, directive: directive && directive.setId === server.mine.id && directive.epoch === server.mine.epoch ? directive : null, server: server.mine };
  }
  return out;
}

export async function loadInstructions(api: Api, vault: Unlocked): Promise<InstructionState> {
  return openInstructionState(vault, await api.get<ServerInstructions>("instructions"));
}

// ---------------------------------------------------------------- writing and signing

export interface InstructionDraftRule {
  kind: InstructionTarget;
  id: string;
  action: InstructionAction;
  /** For "pass": the public keys of the people it goes to. */
  to: string[];
}

export interface InstructionDraft {
  owner: string;
  rules: InstructionDraftRule[];
  /** Everyone things are passed on to, by the key in their vault code. */
  people: { label: string; publicKey: string }[];
}

type DraftData = Pick<VaultData, "boxPublic" | "memories" | "folders" | "legacy" | "instructions">;

/** The draft as a set of rules, with people given the ids they had in the signed set, or new ones. */
function draftRules(data: DraftData, draft: InstructionDraft): { rules: InstructionRule[]; heirs: InstructionHeir[] } {
  const before = data.instructions.mine?.record?.heirs ?? [];
  const heirs = draft.people.map((p) => ({ id: before.find((h) => h.publicKey === p.publicKey)?.id ?? newInstructionHeirId(), label: p.label.trim().slice(0, 80) || "Someone", publicKey: p.publicKey }));
  const idOf = new Map(heirs.map((h) => [h.publicKey, h.id]));
  const rules = draft.rules.map((r) => ({ kind: r.kind, id: r.id, action: r.action, to: r.action === "pass" ? r.to.flatMap((k) => (idOf.has(k) ? [idOf.get(k)!] : [])) : [] }));
  return { rules, heirs };
}

/** What the draft would do to the vault as it stands now, for the preview. */
export function previewDraft(data: DraftData, draft: InstructionDraft): InstructionPreview {
  const { rules, heirs } = draftRules(data, draft);
  const legacy = (data.legacy.record?.people ?? []).map((p) => ({ label: p.label, folderIds: p.folderIds }));
  return previewInstructions(rules, heirs, { folders: data.folders, memories: data.memories }, legacy);
}

/**
 * Signs the set with this vault's signing key, seals a hand-over for every
 * person, and hands the node what it keeps. Replaces the set before it; the
 * hand-overs of the set before are deleted on the node.
 */
export async function signInstructions(api: Api, vault: Unlocked, data: DraftData, draft: InstructionDraft): Promise<InstructionState> {
  if (!data.boxPublic) throw new InstructionError("This vault has no public key yet. Reload the vault and try again.", "no_key");
  if (!data.legacy.plan) throw new InstructionError("You have no legacy plan yet. Your last instructions are carried out when it is released, so make one under Legacy first.", "no_plan");
  if (draft.people.some((p) => p.publicKey === data.boxPublic)) throw new InstructionError("That is the code of this vault. What you keep needs no hand-over.", "own_vault");
  const { rules, heirs } = draftRules(data, draft);
  const preview = previewDraft(data, draft);
  if (preview.problems.length) throw new InstructionError(preview.problems[0], "invalid");
  const folderName = new Map(data.folders.map((f) => [f.id, f.name]));
  const named: InstructionOwnerRule[] = rules.map((r) => {
    if (r.kind === "folder") return { ...r, name: folderName.get(r.id) ?? "" };
    const m = data.memories.find((x) => x.id === r.id)!;
    return { ...r, name: m.title, folder: folderName.get(m.folderId) ?? "", ...(r.action === "pass" ? { editedAt: m.editedAt } : {}) };
  });
  const copies = rules
    .filter((r) => r.kind === "memory" && r.action === "pass")
    .map((r) => {
      const m = data.memories.find((x) => x.id === r.id)!;
      if (m.pending) throw new InstructionError("Your vault is still opening a memory you pass on. Sign again in a moment.", "opening");
      return { id: m.id, title: m.title, body: m.body, folder: folderName.get(m.folderId) ?? "", editedAt: m.editedAt };
    });
  const mine = data.instructions.mine;
  // A set that was carried out is cleared first; a waiting one is changed under its own id with the next epoch.
  const changing = mine && mine.server.state === "waiting" ? mine : null;
  const sealed = await sealInstructions(vault.key, await vaultSigningKey(vault.raw), {
    id: changing?.id,
    epoch: (changing?.server.epoch ?? 0) + 1,
    owner: draft.owner,
    rules: named,
    heirs,
    folders: data.folders.filter((f) => rules.some((r) => r.kind === "folder" && r.action === "pass" && r.id === f.id)).map((f) => ({ id: f.id, name: f.name, raw: f.raw })),
    memories: copies,
  });
  return openInstructionState(vault, await api.put<ServerInstructions>("instructions", sealed));
}

/** Takes the set back. Before it is carried out, nothing of it ever happens. */
export async function revokeInstructions(api: Api, vault: Unlocked): Promise<InstructionState> {
  return openInstructionState(vault, await api.del<ServerInstructions>("instructions"));
}

/** The signed set as a draft to change: every rule whose folder or memory is still in the vault. */
export function draftOf(data: Pick<VaultData, "folders" | "memories">, record: InstructionOwnerRecord): InstructionDraft {
  const keyOf = new Map(record.heirs.map((h) => [h.id, h.publicKey]));
  return {
    owner: record.owner,
    people: record.heirs.map((h) => ({ label: h.label, publicKey: h.publicKey })),
    rules: record.rules
      .filter((r) => (r.kind === "folder" ? data.folders.some((f) => f.id === r.id) : data.memories.some((m) => m.id === r.id)))
      .map((r) => ({ kind: r.kind, id: r.id, action: r.action, to: r.to.flatMap((id) => (keyOf.has(id) ? [keyOf.get(id)!] : [])) })),
  };
}

/**
 * What changed in the vault since the set was signed, that the owner should
 * sign again for: a folder or memory in the set is gone, or a single memory
 * passed on as a copy was written again afterwards.
 */
export function staleness(data: Pick<VaultData, "folders" | "memories">, record: InstructionOwnerRecord): { gone: InstructionOwnerRule[]; edited: InstructionOwnerRule[] } {
  const gone: InstructionOwnerRule[] = [];
  const edited: InstructionOwnerRule[] = [];
  for (const r of record.rules) {
    if (r.kind === "folder") {
      if (!data.folders.some((f) => f.id === r.id)) gone.push(r);
      continue;
    }
    const m = data.memories.find((x) => x.id === r.id);
    if (!m) gone.push(r);
    else if (r.action === "pass" && r.editedAt && m.editedAt > r.editedAt) edited.push(r);
  }
  return { gone, edited };
}

// ---------------------------------------------------------------- receiving

/**
 * Opens a hand-over in this browser with this vault's own key, keeps a copy
 * under the vault key, and shows the node it was opened, which goes into the
 * owner's read log.
 */
export async function openHandover(api: Api, vault: Unlocked, box: BoxKeyPair, h: ServerHandover): Promise<InstructionKept> {
  const r = await api.get<{ heirId: string; epoch: number; handover: string }>(`instructions/handovers/${h.setId}`);
  const handover = openInstructionHandover(box, { setId: h.setId, epoch: r.epoch, heirId: r.heirId, sealed: r.handover });
  const kept: InstructionKept = { v: 1, setId: h.setId, handover, openedAt: new Date().toISOString() };
  await api.post(`instructions/handovers/${h.setId}/opened`, { kept: await sealInstructionKept(vault.key, kept), proof: handover.proof });
  return kept;
}

/** The copy this vault kept of a hand-over it opened. */
export async function readKeptHandover(api: Api, vault: Unlocked, setId: string): Promise<InstructionKept> {
  const r = await api.get<{ kept: string }>(`instructions/handovers/${setId}/kept`);
  return openInstructionKept(vault.key, setId, r.kept);
}

export interface PassedOn {
  folders: OpenFolder[];
  /** The memories of the folders passed on whole, as they stand on the node now. */
  memories: Memory[];
  /** The single memories passed on as copies. */
  copies: InstructionCopy[];
}

/** The folders passed on whole, decrypted here with the keys from the hand-over, and the copies it carries. */
export async function loadPassedOn(api: Api, handover: InstructionHandover): Promise<PassedOn> {
  const keys = new Map(handover.folders.map((f) => [f.id, fromBase64Url(f.key)]));
  const folders: OpenFolder[] = [];
  const memories: Memory[] = [];
  if (keys.size) {
    const r = await api.get<{ folders: { id: string; meta: string }[]; memories: { id: string; folderId: string; head: string; body: string }[] }>(`instructions/handovers/${handover.setId}/folders`);
    for (const f of r.folders) {
      const raw = keys.get(f.id);
      if (!raw) continue;
      try {
        folders.push(await openFolderWithRaw(f, raw));
      } catch {
        // A folder whose key does not fit stays closed.
      }
    }
    const byId = new Map(folders.map((f) => [f.id, f]));
    for (const m of r.memories) {
      const f = byId.get(m.folderId);
      if (!f) continue;
      try {
        memories.push(await decryptMemory(f, m));
      } catch {
        // Left out: it was written under a key this hand-over does not hold.
      }
    }
    memories.sort((a, b) => (a.editedAt < b.editedAt ? 1 : -1));
  }
  return { folders, memories, copies: handover.memories };
}

// ---------------------------------------------------------------- words

/** The set a read log line is about, the step, and the folder, memory or person it names: `instructions-<step>.<set id>[.<ref>]`. */
export function parseInstructionStep(memoryId: string | null): { step: string; setId: string; ref: string | null } | null {
  const m = /^instructions-([a-z-]+)\.([A-Za-z0-9_-]{8,64})(?:\.([A-Za-z0-9_-]{8,64}))?$/.exec(memoryId ?? "");
  return m ? { step: m[1], setId: m[2], ref: m[3] ?? null } : null;
}

const ACTION_WORDS: Record<InstructionAction, string> = { delete: "Deleted", keep: "Kept", pass: "Passed on" };

export function actionWord(a: InstructionAction): string {
  return ACTION_WORDS[a];
}
