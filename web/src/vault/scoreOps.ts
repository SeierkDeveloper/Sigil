// Sharing an app's privacy score, from the owner's device. The score is
// computed here from the vault's own read log of that app over the last 30
// days, signed as a proof (version 4 of proofs of a fact) with a key this
// vault makes for that app alone, or with the vault's own key if the owner
// chooses, and sent to the site. The site computes the same score from the
// log it sealed, and counts it only if the two agree. Nothing of the log goes
// with it: not the memories or folders read, not when.

import {
  makeScoreDisclosure,
  randomId,
  scoreAppFor,
  scoreClaimFor,
  scoreFrom,
  scoreSigningKey,
  shareableScore,
  vaultSigningKey,
  type ScoreApp,
  type ScoreSigner,
  type SharedLevel,
} from "@sigil/core";
import { scoreAnchor } from "@/lib/scores";
import type { Api } from "./api";
import { siteBase } from "./discloseOps";
import type { AppView, LogEntryView, Unlocked, VaultData } from "./ops";

/** A score this vault shared, as the site keeps it. Replaced ones are left out. */
export interface SharedScoreView {
  id: string;
  /** The connected app it was checked against. */
  appId: string;
  app: ScoreApp;
  score: number;
  level: SharedLevel;
  madeAt: string;
  state: "counted" | "replaced" | "withdrawn";
  endedAt: string | null;
  /** Whether its hour is sealed: it counts from then on. */
  sealed: boolean;
}

/** A shared score counts for this many days after it was made. */
export const COUNTS_DAYS = 90;

const PAGE = 1000;

/** Every log entry of one app from the start of the window, page by page, newest first. */
async function windowLog(api: Api, appId: string, issuedAt: string): Promise<LogEntryView[]> {
  const from = scoreFrom(issuedAt);
  const out: LogEntryView[] = [];
  let before: string | undefined;
  for (let page = 0; page < 200; page++) {
    const q = `log?app=${encodeURIComponent(appId)}&limit=${PAGE}${before ? `&before=${encodeURIComponent(before)}` : ""}`;
    const { entries } = await api.get<{ entries: LogEntryView[] }>(q);
    out.push(...entries);
    if (entries.length < PAGE || entries[entries.length - 1].at < from) break;
    before = entries[entries.length - 1].at;
  }
  return out;
}

/** The app as every vault names it, or null with the reason when it has no name to share it under. */
export function publicApp(app: Pick<AppView, "name" | "kind">): { app: ScoreApp | null; problem: string | null } {
  try {
    return { app: scoreAppFor(app), problem: null };
  } catch (err) {
    return { app: null, problem: (err as Error).message };
  }
}

/** Whether a shared score counts now on the site: sealed, still counted, and made in the last 90 days. */
export function counts(s: SharedScoreView, now = Date.now()): boolean {
  return s.state === "counted" && s.sealed && Date.parse(s.madeAt) + COUNTS_DAYS * 86_400_000 >= now;
}

/**
 * Computes the app's score from this vault's log, signs it and shares it. The
 * site refuses a score that is not the one it computes from the log it sealed.
 * Returns this vault's shared scores as the site now keeps them.
 */
export async function shareScore(
  api: Api,
  vault: Unlocked,
  data: Pick<VaultData, "memories">,
  app: AppView,
  signer: ScoreSigner,
  /** The site's address and seal period: this browser's, unless given (the tests run in Node). */
  deps: { base?: { origin: string; periodSeconds: number } } = {},
): Promise<SharedScoreView[]> {
  const pub = scoreAppFor(app);
  // The moment the score is made comes first: every entry up to it is already in the log the site holds.
  const issuedAt = new Date().toISOString();
  const entries = await windowLog(api, app.id, issuedAt);
  const granted = new Set(app.folderIds);
  const score = shareableScore({
    entries,
    memoryFolder: new Map(data.memories.map((m) => [m.id, m.folderId])),
    folders: [],
    readable: data.memories.filter((m) => granted.has(m.folderId)).length,
    issuedAt,
  });
  const claim = scoreClaimFor(pub, score, issuedAt);
  const key = signer === "vault" ? await vaultSigningKey(vault.raw) : await scoreSigningKey(vault.raw, pub);
  const d = makeScoreDisclosure(key, { ...(deps.base ?? (await siteBase())), issuedAt }, signer, claim);
  await api.post("scores", { id: randomId(), appId: app.id, proof: JSON.stringify(d) });
  return (await api.get<{ scores: SharedScoreView[] }>("scores/mine")).scores;
}

/** This vault's shared scores as the site keeps them now. */
export async function myScores(api: Api): Promise<SharedScoreView[]> {
  return (await api.get<{ scores: SharedScoreView[] }>("scores/mine")).scores;
}

/** Takes a shared score back: it stops counting at once and its link stops working. */
export async function withdrawScore(api: Api, id: string): Promise<SharedScoreView[]> {
  return (await api.del<{ scores: SharedScoreView[] }>(`scores/mine/${id}`)).scores;
}

/** The address of a score on the public page, and of its proof on the verify page. */
export function scoreLinks(origin: string, s: Pick<SharedScoreView, "id" | "app">): { picture: string; proof: string } {
  const base = origin.replace(/\/$/, "");
  return { picture: `${base}/scores#${scoreAnchor(s.app.id)}`, proof: `${base}/verify?proof=${s.id}` };
}
