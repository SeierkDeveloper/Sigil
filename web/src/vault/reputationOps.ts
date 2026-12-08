// Sealed reputation on the owner's device. A verdict on a signed agreement is
// written and signed here, as the next link in the chain about the other vault;
// the server only checks it. The reputation file is put together here from the
// verdicts about this vault and signed by this vault's key, so it can be shown
// on any node and checked by anyone.

import {
  cleanVerdict,
  signReputation,
  signVerdict,
  summarizeReputation,
  vaultSigningKey,
  verdictHash,
  type ReputationEntry,
  type ReputationFile,
  type ReputationHead,
  type ReputationSummary,
  type VerdictOutcome,
} from "@sigil/core";
import type { Api } from "./api";
import type { Unlocked } from "./ops";

interface Task {
  agreement: string;
  by: string;
  about: string;
  head: ReputationHead;
}

/** Gives this vault's verdict on a signed agreement: kept or broken. It is sealed and never changes. */
export async function giveVerdict(api: Api, vault: Unlocked, agreementId: string, outcome: VerdictOutcome): Promise<void> {
  const key = await vaultSigningKey(vault.raw);
  for (let attempt = 0; attempt < 3; attempt++) {
    const task = await api.get<Task>(`agreements/${agreementId}/verdict`);
    if (task.by !== key.publicKey) throw new Error("This vault's signing key is not the one the agreement names.");
    const verdict = cleanVerdict({ agreement: task.agreement, by: task.by, about: task.about, outcome, seq: task.head.seq + 1, prev: task.head.hash, at: new Date().toISOString() });
    try {
      await api.post(`agreements/${agreementId}/verdict`, { verdict, signature: signVerdict(key, verdictHash(verdict)) });
      return;
    } catch (err) {
      // Another verdict about the same vault landed first: read the new head and sign again.
      if ((err as { code?: string }).code !== "head_moved" || attempt === 2) throw err;
    }
  }
}

export interface ReputationState {
  subject: string | null;
  head: ReputationHead;
  entries: ReputationEntry[];
  node: string;
  summary: ReputationSummary;
  unsealed: number;
}

export async function loadReputation(api: Api): Promise<ReputationState> {
  const r = await api.get<{ subject: string | null; head: ReputationHead; entries: ReputationEntry[]; node: string }>("reputation");
  return { ...r, summary: summarizeReputation(r.entries), unsealed: r.entries.filter((e) => !e.seal).length };
}

/** The portable file: every verdict about this vault, in order, signed by this vault's key. */
export async function reputationFile(api: Api, vault: Unlocked, name: string): Promise<ReputationFile> {
  const r = await loadReputation(api);
  const key = await vaultSigningKey(vault.raw);
  if (r.subject && r.subject !== key.publicKey) throw new Error("This vault's signing key is not the one the node holds.");
  return signReputation(key, {
    format: "sigil-reputation",
    version: 1,
    subject: key.publicKey,
    name: name.replace(/\s+/g, " ").trim().slice(0, 80),
    node: r.node,
    head: r.head,
    entries: r.entries,
    issuedAt: new Date().toISOString(),
  });
}
