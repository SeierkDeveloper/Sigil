// Privacy scores owners chose to share, and the public picture they add up to.
//
// The vault computes an app's score from the owner's read log, signs it as a
// version 4 proof of a fact and sends it here. Before counting it, the server
// computes the same score again from the entries it sealed in that vault's
// log for that app, over the same 30 days, and refuses one that differs. The
// statement's hash goes into the log as a "disclose" entry, so the proof is
// complete once the hour is sealed. A vault has one counted score per app (a
// newer one replaces the older), a signing key counts once per app, and a
// score counts once its hour is sealed, for 90 days after it was made, until
// its owner withdraws it. The public picture counts only those.
//
// What becomes public is what the owner shared: the app by the name their
// vault knows it by, the score, its parts and the 30 days it covers. Which
// vault shared it, and the log behind it, stay here as they were.

import {
  DISCLOSE_APP,
  isScoreDisclosure,
  parseDisclosure,
  scoreClaimProblem,
  scoreFrom,
  scoreSignatureHolds,
  scoreStatementHash,
  shareableScore,
  SCORE_COUNTS_DAYS,
  SCORE_PART_KEYS,
  SCORE_PART_LABEL,
  SCORE_PART_MAX,
  type ScoreDisclosure,
  type ScorePartKey,
  type ScoreShareStatus,
  type SealedEntry,
  type SharedLevel,
} from "@sigil/core";
import { tx, type Db } from "./db";
import { HttpError, logEntry, logRead } from "./store";
import { proofFor, sealPending } from "./seal";
import { getSignKey } from "./life";
import { serverConfig } from "./config";

type Row = Record<string, unknown>;
const DAY_MS = 86_400_000;
/** A statement must reach the site within this long of being made, either way. */
const FRESH_MS = 5 * 60_000;
/** Shares a vault keeps a record of beyond the ones that count, so older links can still say they were replaced or withdrawn. */
const KEEP_ENDED = 100;
export const MAX_SCORE_PROOF_BYTES = 8 * 1024;

export interface MySharedScore {
  id: string;
  appId: string;
  app: { id: string; name: string };
  score: number;
  level: SharedLevel;
  madeAt: string;
  state: "counted" | "replaced" | "withdrawn";
  endedAt: string | null;
  /** Whether its hour is sealed: it counts from then on. */
  sealed: boolean;
}

export interface ScorePartPicture {
  key: ScorePartKey;
  label: string;
  max: number;
  /** The points this part took away, on average over the owners who shared, to one decimal. */
  average: number;
}

export interface AppPicture {
  id: string;
  name: string;
  owners: number;
  median: number;
  levels: Record<SharedLevel, number>;
  parts: ScorePartPicture[];
  latestAt: string;
  /** The shared proofs behind it, newest first: anyone can check each one. */
  proofs: { id: string; score: number; level: SharedLevel; madeAt: string }[];
}

export interface ScorePicture {
  windowDays: number;
  countsDays: number;
  /** Vaults with at least one counted score. */
  owners: number;
  apps: AppPicture[];
}

const nowIso = () => new Date().toISOString();

function toMine(r: Row): MySharedScore {
  return {
    id: String(r.id),
    appId: String(r.app_id),
    app: { id: String(r.app_key), name: String(r.app_name) },
    score: Number(r.score),
    level: String(r.level) as SharedLevel,
    madeAt: String(r.made_at),
    state: String(r.state) as MySharedScore["state"],
    endedAt: r.ended_at ? String(r.ended_at) : null,
    sealed: Number(r.sealed) === 1,
  };
}

/** The same score the vault computed, from the entries this site holds for that app over the same 30 days. */
function scoreFromLog(db: Db, userId: string, appId: string, issuedAt: string) {
  const entries = (db.prepare("SELECT kind, memory_id, count, at FROM read_log WHERE user_id = ? AND app_id = ? AND at >= ? AND at <= ?").all(userId, appId, scoreFrom(issuedAt), issuedAt) as Row[]).map((r) => ({
    kind: String(r.kind),
    memoryId: r.memory_id === null ? null : String(r.memory_id),
    count: Number(r.count),
    at: String(r.at),
  }));
  const memoryFolder = new Map((db.prepare("SELECT id, folder_id FROM memories WHERE user_id = ?").all(userId) as Row[]).map((r) => [String(r.id), String(r.folder_id)]));
  const readable = Number(
    (db.prepare("SELECT COUNT(*) AS n FROM memories m JOIN grants g ON g.user_id = m.user_id AND g.folder_id = m.folder_id WHERE g.app_id = ? AND m.user_id = ?").get(appId, userId) as Row).n,
  );
  return shareableScore({ entries, memoryFolder, folders: [], readable, issuedAt });
}

function parseScore(text: string): ScoreDisclosure {
  let d;
  try {
    d = parseDisclosure(text);
  } catch (err) {
    throw new HttpError(400, (err as Error).message, "invalid");
  }
  if (!isScoreDisclosure(d)) throw new HttpError(400, "This is not a shared privacy score.", "invalid");
  return d;
}

/**
 * Shares a score: checks the statement, computes the score again from this
 * vault's sealed log for that app, writes the statement's hash into the log and
 * counts it, replacing the vault's earlier score for the same app.
 */
export function shareScore(db: Db, userId: string, origin: string, input: { id: string; appId: string; proof: string }, nowMs = Date.now()): MySharedScore {
  const d = parseScore(input.proof);
  const s = d.statement;
  if (d.anchor) throw new HttpError(400, "A score is shared before it is sealed: this site seals it.", "invalid");
  if (s.origin !== origin.replace(/\/$/, "")) throw new HttpError(400, "This score was made for another site.", "invalid");
  if (Number(s.periodSeconds) !== serverConfig.sealSeconds) throw new HttpError(400, "This score names another seal period than this site's.", "invalid");
  if (!scoreSignatureHolds(s, d.signature)) throw new HttpError(400, "The score is not signed by the key it names.", "invalid");
  if (s.signer !== "app" && s.signer !== "vault") throw new HttpError(400, "The score does not say which key signs it.", "invalid");
  const problem = scoreClaimProblem(s.claim, s.issuedAt);
  if (problem) throw new HttpError(400, problem, "invalid");
  const issued = Date.parse(s.issuedAt);
  if (!(Math.abs(issued - nowMs) <= FRESH_MS)) throw new HttpError(400, "The score was made too long ago, or the clock of this device is off. Make it again.", "stale");

  const app = db.prepare("SELECT revoked_at FROM apps WHERE id = ? AND user_id = ?").get(input.appId, userId) as Row | undefined;
  if (!app) throw new HttpError(404, "That app was not found.", "not_found");
  if (app.revoked_at) throw new HttpError(400, "This app was revoked. Its score can no longer be shared.", "revoked");
  const vaultKey = getSignKey(db, userId);
  if (s.signer === "vault" && s.signingKey !== vaultKey) throw new HttpError(400, "The score says it is signed by this vault's key, but it is not.", "invalid");
  if (s.signer === "app" && s.signingKey === vaultKey) throw new HttpError(400, "The score is signed by the vault's own key but says it is not.", "invalid");

  const hash = scoreStatementHash(s);
  if (db.prepare("SELECT 1 FROM shared_scores WHERE hash = ?").get(hash)) throw new HttpError(409, "This score was shared already.", "duplicate");
  if (db.prepare("SELECT 1 FROM shared_scores WHERE id = ? UNION SELECT 1 FROM disclosures WHERE id = ?").get(input.id, input.id)) throw new HttpError(409, "A proof with this id already exists.", "duplicate");
  const taken = db.prepare("SELECT 1 FROM shared_scores WHERE app_key = ? AND signing_key = ? AND state = 'counted' AND user_id != ?").get(s.claim.app.id, s.signingKey, userId);
  if (taken) throw new HttpError(409, "Another vault already counts a score signed by this key for this app.", "duplicate");

  const fromLog = scoreFromLog(db, userId, input.appId, s.issuedAt);
  const same = fromLog.score === s.claim.score && fromLog.parts.every((p) => s.claim.parts[p.key] === p.points);
  if (!same) throw new HttpError(409, "This score is not the one this site computes from your read log for this app. Reload your vault and share it again.", "score_mismatch");

  return tx(db, () => {
    const at = new Date(nowMs);
    const entry = logRead(db, { appId: DISCLOSE_APP, userId }, "disclose", hash, 1, at);
    db.prepare("UPDATE shared_scores SET state = 'replaced', ended_at = ? WHERE user_id = ? AND app_key = ? AND state = 'counted'").run(at.toISOString(), userId, s.claim.app.id);
    db.prepare(
      "INSERT INTO shared_scores (id, user_id, app_id, app_key, app_name, signing_key, hash, entry_id, proof, score, level, parts, made_at, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'counted', ?)",
    ).run(input.id, userId, input.appId, s.claim.app.id, s.claim.app.name, s.signingKey, hash, entry.id, JSON.stringify(d), s.claim.score, s.claim.level, JSON.stringify(s.claim.parts), s.issuedAt, at.toISOString());
    db.prepare(
      "DELETE FROM shared_scores WHERE user_id = ? AND state != 'counted' AND id NOT IN (SELECT id FROM shared_scores WHERE user_id = ? AND state != 'counted' ORDER BY created_at DESC LIMIT ?)",
    ).run(userId, userId, KEEP_ENDED);
    return toMine({ id: input.id, app_id: input.appId, app_key: s.claim.app.id, app_name: s.claim.app.name, score: s.claim.score, level: s.claim.level, made_at: s.issuedAt, state: "counted", ended_at: null, sealed: 0 });
  });
}

export function myScores(db: Db, userId: string): MySharedScore[] {
  return (
    db
      .prepare(
        "SELECT s.*, COALESCE(r.sealed, 0) AS sealed FROM shared_scores s LEFT JOIN read_log r ON r.id = s.entry_id WHERE s.user_id = ? AND s.state != 'replaced' ORDER BY s.created_at DESC LIMIT 200",
      )
      .all(userId) as Row[]
  ).map(toMine);
}

/** The owner takes a score back: it stops counting at once, its link stops working, and the withdrawal goes into the log. */
export function withdrawScore(db: Db, userId: string, id: string): void {
  tx(db, () => {
    const r = db.prepare("SELECT state FROM shared_scores WHERE id = ? AND user_id = ?").get(id, userId) as Row | undefined;
    if (!r) throw new HttpError(404, "That shared score was not found.", "not_found");
    if (r.state === "withdrawn") return;
    db.prepare("UPDATE shared_scores SET state = 'withdrawn', ended_at = ? WHERE id = ?").run(nowIso(), id);
    logRead(db, { appId: DISCLOSE_APP, userId }, "disclose", `withdrawn-${id}`, 1);
  });
}

/** Where this site stands on a shared score, by its statement's hash. Null when it holds none. */
export function scoreStatus(db: Db, hash: string, nowMs = Date.now()): ScoreShareStatus | null {
  const r = db.prepare("SELECT state, ended_at, made_at FROM shared_scores WHERE hash = ?").get(hash.toLowerCase()) as Row | undefined;
  if (!r) return null;
  const until = Date.parse(String(r.made_at)) + SCORE_COUNTS_DAYS * DAY_MS;
  if (r.state === "counted" && until < nowMs) return { state: "expired", endedAt: new Date(until).toISOString() };
  return { state: String(r.state) as ScoreShareStatus["state"], endedAt: r.ended_at ? String(r.ended_at) : null };
}

/** A shared score's proof by its link, with its sealed entry once its hour is over. Null once withdrawn, or when there is none. */
export function sharedScoreProof(db: Db, id: string): string | null {
  const r = db.prepare("SELECT user_id, entry_id, proof FROM shared_scores WHERE id = ? AND state != 'withdrawn'").get(id) as Row | undefined;
  if (!r) return null;
  const text = String(r.proof);
  const d = JSON.parse(text) as ScoreDisclosure;
  if (d.anchor) return text;
  sealPending(db);
  const entry = logEntry(db, String(r.user_id), String(r.entry_id));
  const p = entry ? proofFor(db, entry) : null;
  if (!entry || !p) return text;
  const anchor: SealedEntry = { id: entry.id, appId: entry.appId, kind: entry.kind, memoryId: entry.memoryId, count: entry.count, at: entry.at, salt: entry.salt, hour: p.hour, index: p.index, proof: p.proof, root: p.root };
  const done = JSON.stringify({ ...d, anchor });
  db.prepare("UPDATE shared_scores SET proof = ? WHERE id = ?").run(done, id);
  return done;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

/**
 * The public picture: for each app, the scores that count (sealed, made in the
 * last 90 days, not replaced or withdrawn), one per vault. With an app's id,
 * that app alone, with every proof behind it.
 */
export function scorePicture(db: Db, opts: { app?: string; nowMs?: number } = {}): ScorePicture {
  sealPending(db);
  const since = new Date((opts.nowMs ?? Date.now()) - SCORE_COUNTS_DAYS * DAY_MS).toISOString();
  const rows = db
    .prepare(
      `SELECT s.id, s.user_id, s.app_key, s.app_name, s.score, s.level, s.parts, s.made_at FROM shared_scores s JOIN read_log r ON r.id = s.entry_id
       WHERE s.state = 'counted' AND r.sealed = 1 AND s.made_at >= ?${opts.app ? " AND s.app_key = ?" : ""} ORDER BY s.made_at DESC, s.id`,
    )
    .all(...(opts.app ? [since, opts.app] : [since])) as Row[];
  const byApp = new Map<string, Row[]>();
  for (const r of rows) byApp.set(String(r.app_key), [...(byApp.get(String(r.app_key)) ?? []), r]);
  const apps: AppPicture[] = [...byApp.entries()].map(([id, list]) => {
    const scores = list.map((r) => Number(r.score));
    const parts = list.map((r) => JSON.parse(String(r.parts)) as Record<ScorePartKey, number>);
    const levels: Record<SharedLevel, number> = { light: 0, regular: 0, heavy: 0 };
    for (const r of list) levels[String(r.level) as SharedLevel]++;
    return {
      id,
      name: String(list[0].app_name),
      owners: list.length,
      median: median(scores),
      levels,
      parts: SCORE_PART_KEYS.map((k) => ({ key: k, label: SCORE_PART_LABEL[k], max: SCORE_PART_MAX[k], average: Math.round((parts.reduce((s, p) => s + (p[k] ?? 0), 0) / parts.length) * 10) / 10 })),
      latestAt: String(list[0].made_at),
      proofs: list.slice(0, opts.app ? 500 : 24).map((r) => ({ id: String(r.id), score: Number(r.score), level: String(r.level) as SharedLevel, madeAt: String(r.made_at) })),
    };
  });
  apps.sort((a, b) => b.owners - a.owners || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return { windowDays: 30, countsDays: SCORE_COUNTS_DAYS, owners: new Set(rows.map((r) => String(r.user_id))).size, apps };
}
