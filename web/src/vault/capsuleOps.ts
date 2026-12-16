// Time capsules on the device: sealing one, the outside of the capsules that
// are for this vault, a confirmer's yes, and opening. Keys are made, split,
// sealed, combined and opened here; the Api only carries sealed boxes,
// envelopes, ids, a date and times.

import {
  capsuleMemory,
  capsuleOpenProof,
  CapsuleError,
  combineCapsuleShares,
  confirmCapsule as sealConfirmation,
  DecryptError,
  newCapsulePersonId,
  openCapsuleContent,
  openCapsuleKept,
  openCapsuleKey,
  openCapsuleNote,
  openCapsulePass,
  openCapsuleRecord,
  openCapsuleShare,
  sealCapsule,
  sealCapsuleKept,
  type BoxKeyPair,
  type CapsuleContent,
  type CapsuleKept,
  type CapsuleLock,
  type CapsuleNote,
  type CapsuleOwnerRecord,
  type CapsulePerson,
  type CapsuleRecipient,
  type CapsuleSharePayload,
  type CapsuleTrigger,
} from "@sigil/core";
import type { Api } from "./api";
import type { Unlocked, VaultData } from "./ops";

// ---------------------------------------------------------------- what the server sends

export interface ServerCapsule {
  id: string;
  lock: CapsuleLock;
  opensAt: string | null;
  threshold: number | null;
  ownerBox: string;
  createdAt: string;
  unlockedAt: string | null;
  recipients: { id: string; hasVault: boolean; openedAt: string | null }[];
  confirmers: { id: string; hasVault: boolean; confirmedAt: string | null }[];
}

export interface ServerCapsuleForMe {
  capsuleId: string;
  recipientId: string;
  lock: CapsuleLock;
  note: string;
  opensAt: string | null;
  threshold: number | null;
  confirmed: number | null;
  state: "locked" | "open";
  unlockedAt: string | null;
  openedAt: string | null;
  kept: boolean;
  createdAt: string;
}

export interface ServerCapsuleToConfirm {
  capsuleId: string;
  confirmerId: string;
  share: string;
  confirmedAt: string | null;
  confirmed: number;
  threshold: number;
  unlockedAt: string | null;
  createdAt: string;
}

export interface ServerCapsules {
  /** The node's clock, which is the one that decides when a date has come. */
  now: string;
  mine: ServerCapsule[];
  forMe: ServerCapsuleForMe[];
  toConfirm: ServerCapsuleToConfirm[];
}

export const NO_CAPSULES: ServerCapsules = { now: "", mine: [], forMe: [], toConfirm: [] };

// ---------------------------------------------------------------- what the vault shows

/** A capsule this vault sealed: its outside from the owner's record, and how it stands on the node. */
export interface OwnCapsule {
  id: string;
  /** Null when the record did not open with this vault's key. */
  record: CapsuleOwnerRecord | null;
  server: ServerCapsule;
}

/** A capsule that is for this vault: its outside, read from the note sealed to this vault. */
export interface CapsuleForMe {
  capsuleId: string;
  recipientId: string;
  note: CapsuleNote | null;
  server: ServerCapsuleForMe;
}

/** A capsule whose event this vault was asked to confirm. */
export interface CapsuleToConfirm {
  capsuleId: string;
  confirmerId: string;
  /** The share payload, opened here. Null when it did not open. */
  mine: { payload: CapsuleSharePayload; share: Uint8Array } | null;
  server: ServerCapsuleToConfirm;
}

export interface CapsuleState {
  now: string;
  mine: OwnCapsule[];
  forMe: CapsuleForMe[];
  toConfirm: CapsuleToConfirm[];
  unreadable: number;
}

export const EMPTY_CAPSULES: CapsuleState = { now: "", mine: [], forMe: [], toConfirm: [], unreadable: 0 };

export async function openCapsuleState(vault: Unlocked, box: BoxKeyPair | null, server: ServerCapsules): Promise<CapsuleState> {
  const out: CapsuleState = { now: server.now, mine: [], forMe: [], toConfirm: [], unreadable: 0 };
  for (const c of server.mine) {
    let record: CapsuleOwnerRecord | null = null;
    try {
      record = await openCapsuleRecord(vault.key, c.id, c.ownerBox);
    } catch {
      out.unreadable++;
    }
    out.mine.push({ id: c.id, record, server: c });
  }
  for (const f of server.forMe) {
    let note: CapsuleNote | null = null;
    if (box) {
      try {
        note = openCapsuleNote(box, { capsuleId: f.capsuleId, recipientId: f.recipientId, sealed: f.note });
      } catch {
        note = null;
      }
    }
    out.forMe.push({ capsuleId: f.capsuleId, recipientId: f.recipientId, note, server: f });
  }
  for (const t of server.toConfirm) {
    let mine: CapsuleToConfirm["mine"] = null;
    if (box) {
      try {
        mine = openCapsuleShare(box, { capsuleId: t.capsuleId, confirmerId: t.confirmerId, sealed: t.share });
      } catch {
        mine = null;
      }
    }
    out.toConfirm.push({ capsuleId: t.capsuleId, confirmerId: t.confirmerId, mine, server: t });
  }
  return out;
}

export async function loadCapsules(api: Api, vault: Unlocked, box: BoxKeyPair | null): Promise<CapsuleState> {
  return openCapsuleState(vault, box, await api.get<ServerCapsules>("capsules"));
}

// ---------------------------------------------------------------- sealing

export interface CapsuleDraft {
  owner: string;
  title: string;
  message: string;
  /** Ids of memories in this vault to copy in. */
  memoryIds: string[];
  /** True to seal it for this vault itself. */
  self: boolean;
  /** Other people it is for, by the key in their vault code. */
  people: { label: string; publicKey: string }[];
  trigger: CapsuleTrigger;
  /** For an event confirmed by people: who is asked. */
  confirmers: { label: string; publicKey: string }[];
}

/**
 * Seals a capsule on this device and hands the node what it keeps. The capsule
 * key is made and forgotten inside sealCapsule; afterwards this vault holds
 * only the outside of the capsule.
 */
export async function createCapsule(api: Api, vault: Unlocked, data: Pick<VaultData, "box" | "boxPublic" | "memories" | "folders" | "legacy">, draft: CapsuleDraft): Promise<CapsuleState & { made: string }> {
  if (!data.boxPublic) throw new CapsuleError("This vault has no public key yet. Reload the vault and try again.", "no_key");
  if (draft.trigger.kind === "legacy" && !data.legacy.plan) throw new CapsuleError("You have no legacy plan yet. Make one under Legacy first, or choose another way to open the capsule.", "no_plan");
  const folderName = new Map(data.folders.map((f) => [f.id, f.name]));
  const memories = draft.memoryIds.map((id) => {
    const m = data.memories.find((x) => x.id === id);
    if (!m) throw new CapsuleError("A chosen memory no longer exists.", "invalid");
    if (m.pending) throw new CapsuleError("Your vault is still opening that memory. Seal the capsule again in a moment.", "opening");
    return capsuleMemory(m, folderName.get(m.folderId) ?? "");
  });
  if (draft.people.some((p) => p.publicKey === data.boxPublic)) throw new CapsuleError("That is the code of this vault. To seal it for yourself, tick Myself.", "own_vault");
  const recipients: CapsuleRecipient[] = [
    ...(draft.self ? [{ id: newCapsulePersonId(), label: draft.owner.trim() || "Me", publicKey: data.boxPublic, self: true }] : []),
    ...draft.people.map((p) => ({ id: newCapsulePersonId(), label: p.label.trim().slice(0, 80) || "Someone", publicKey: p.publicKey, self: false })),
  ];
  const confirmers: CapsulePerson[] = draft.trigger.kind === "people" ? draft.confirmers.map((p) => ({ id: newCapsulePersonId(), label: p.label.trim().slice(0, 80) || "Someone", publicKey: p.publicKey })) : [];
  if (confirmers.some((c) => c.publicKey === data.boxPublic)) throw new CapsuleError("You cannot confirm your own event. Ask someone else.", "own_vault");
  const sealed = await sealCapsule(vault.key, { owner: draft.owner, title: draft.title, message: draft.message, memories, trigger: draft.trigger, recipients, confirmers });
  const server = await api.post<ServerCapsules>("capsules", sealed);
  return { ...(await openCapsuleState(vault, data.box, server)), made: sealed.id };
}

export async function discardCapsule(api: Api, capsuleId: string): Promise<void> {
  await api.del(`capsules/${capsuleId}`);
}

// ---------------------------------------------------------------- confirming

/** Says the event happened: this vault's share, sealed again to every person the capsule is for. It cannot be taken back. */
export async function confirmEvent(api: Api, t: CapsuleToConfirm): Promise<void> {
  if (!t.mine) throw new CapsuleError("Your share of this capsule could not be opened with your vault key.", "no_share");
  await api.post(`capsules/${t.capsuleId}/confirm`, { passes: sealConfirmation(t.mine.payload, t.mine.share) });
}

// ---------------------------------------------------------------- opening

/**
 * Opens an unlocked capsule in this browser: the key comes out of the box the
 * node kept back, or out of the confirmers' shares; the content is decrypted
 * here, a copy is kept under this vault's own key, and the node is shown that
 * the capsule was opened, which goes into the owner's read log.
 */
export async function openCapsule(api: Api, vault: Unlocked, box: BoxKeyPair, c: CapsuleForMe): Promise<CapsuleKept> {
  if (!c.note) throw new CapsuleError("This capsule's note could not be opened with your vault key.", "no_note");
  const r = await api.get<{ recipientId: string; content: string; keyBox: string | null; passes: { from: string; sealed: string }[] }>(`capsules/${c.capsuleId}/content`);
  let key: Uint8Array;
  if (c.note.opens.kind === "people") {
    const shares: Uint8Array[] = [];
    for (const p of r.passes) {
      try {
        shares.push(openCapsulePass(box, c.note, c.recipientId, p.from, p.sealed));
      } catch {
        // A share that was changed, or comes from someone the owner did not ask, is left out.
      }
    }
    key = await combineCapsuleShares(shares, c.note.opens.threshold);
  } else {
    if (!r.keyBox) throw new CapsuleError("The key of this capsule is missing.", "no_key");
    key = openCapsuleKey(box, { capsuleId: c.capsuleId, recipientId: c.recipientId, sealed: r.keyBox });
  }
  let content: CapsuleContent;
  try {
    content = await openCapsuleContent(key, c.capsuleId, r.content);
  } catch (err) {
    key.fill(0);
    if (err instanceof DecryptError && c.note.opens.kind === "people") throw new CapsuleError("The shares that came in do not open this capsule. One of them may have been changed.", "mismatch");
    throw err;
  }
  const proof = capsuleOpenProof(key, c.capsuleId);
  key.fill(0);
  const kept: CapsuleKept = { v: 1, capsuleId: c.capsuleId, content, openedAt: new Date().toISOString() };
  await api.post(`capsules/${c.capsuleId}/opened`, { kept: await sealCapsuleKept(vault.key, kept), proof });
  return kept;
}

/** The copy this vault kept of a capsule it opened. */
export async function readKept(api: Api, vault: Unlocked, capsuleId: string): Promise<CapsuleKept> {
  const r = await api.get<{ kept: string }>(`capsules/${capsuleId}/kept`);
  return openCapsuleKept(vault.key, capsuleId, r.kept);
}

// ---------------------------------------------------------------- words

/** The capsule a read log line is about, and the step: `capsule-<step>.<capsule id>`. */
export function parseCapsuleStep(memoryId: string | null): { step: string; capsuleId: string } | null {
  const m = /^capsule-([a-z-]+)\.([A-Za-z0-9_-]{8,64})$/.exec(memoryId ?? "");
  return m ? { step: m[1], capsuleId: m[2] } : null;
}

/** How a capsule a vault sealed stands, in a few words. */
export function ownStatus(c: OwnCapsule): "locked" | "unlocked" | "opened" {
  if (c.server.recipients.some((r) => r.openedAt)) return "opened";
  return c.server.unlockedAt ? "unlocked" : "locked";
}
