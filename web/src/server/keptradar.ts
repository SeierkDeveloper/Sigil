// Sigil Kept v3: the threat radar. Everything pretending to be a verified team, in one place on its page and
// its dashboard: copy tokens with its name (found hourly on the market), sites that look like its own (seen when
// someone checks a link), and X accounts that look like its own (flagged by the Sigil extension on x.com, or
// reported by the team). Each new threat is a sealed record and a notice to followers.

import { randomId } from "@sigil/core";
import type { Db } from "./db";
import { HttpError } from "./store";
import { addRecord, approvedClaim, getToken } from "./kept";
import { xHandleOf } from "./keptflow";
import { addEvent, linksOf } from "./keptwatch";

type Row = Record<string, unknown>;

export function trackKeptRadar(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS kept_threats (
      id TEXT PRIMARY KEY,
      address TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('token', 'site', 'x')),
      value TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('market', 'check', 'extension', 'team')),
      reports INTEGER NOT NULL DEFAULT 1,
      first_seen INTEGER NOT NULL,
      last_seen INTEGER NOT NULL,
      dismissed INTEGER NOT NULL DEFAULT 0,
      record_id TEXT,
      UNIQUE (address, kind, value)
    );
    CREATE INDEX IF NOT EXISTS kept_threats_by_token ON kept_threats (address, last_seen);
  `);
}

export interface KeptThreat {
  id: string;
  kind: "token" | "site" | "x";
  value: string;
  source: "market" | "check" | "extension" | "team";
  reports: number;
  firstSeen: number;
  lastSeen: number;
}

const toThreat = (r: Row): KeptThreat => ({
  id: String(r.id),
  kind: String(r.kind) as KeptThreat["kind"],
  value: String(r.value),
  source: String(r.source) as KeptThreat["source"],
  reports: Number(r.reports),
  firstSeen: Number(r.first_seen),
  lastSeen: Number(r.last_seen),
});

const LABEL: Record<KeptThreat["kind"], string> = { token: "a copy token", site: "a lookalike site", x: "a lookalike X account" };

/** Notes a threat; the first sighting writes a sealed record and tells followers. */
export function noteThreat(db: Db, address: string, kind: KeptThreat["kind"], value: string, source: KeptThreat["source"], nowMs = Date.now()): KeptThreat {
  const a = address.toLowerCase();
  const v = value.trim().toLowerCase().slice(0, 200);
  const existing = db.prepare("SELECT * FROM kept_threats WHERE address = ? AND kind = ? AND value = ?").get(a, kind, v) as Row | undefined;
  if (existing) {
    db.prepare("UPDATE kept_threats SET reports = reports + 1, last_seen = ? WHERE id = ?").run(nowMs, String(existing.id));
    return toThreat(db.prepare("SELECT * FROM kept_threats WHERE id = ?").get(String(existing.id)) as Row);
  }
  const id = randomId();
  const record = addRecord(db, a, "threat", id, { threat: id, kind, value: v, source }, nowMs);
  db.prepare("INSERT INTO kept_threats (id, address, kind, value, source, first_seen, last_seen, record_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(id, a, kind, v, source, nowMs, nowMs, record.id);
  const t = getToken(db, a);
  if (t && kind !== "token") {
    addEvent(db, a, "copycat", `threat:${id}`, `${t.name}, ${LABEL[kind]} appeared`, `${kind === "x" ? `@${v}` : v} looks like ${t.name}'s own ${kind === "x" ? "X account" : "site"} but is not on its official list.`, `/kept/${a}#radar`, nowMs);
  }
  return toThreat(db.prepare("SELECT * FROM kept_threats WHERE id = ?").get(id) as Row);
}

/** Copy tokens the market watch found, plus every noted threat. */
export function threatsOf(db: Db, address: string): KeptThreat[] {
  const a = address.toLowerCase();
  const noted = (db.prepare("SELECT * FROM kept_threats WHERE address = ? AND dismissed = 0 ORDER BY last_seen DESC LIMIT 100").all(a) as Row[]).map(toThreat);
  const copies = (db.prepare("SELECT ref, at FROM kept_events WHERE address = ? AND kind = 'copycat' AND ref NOT LIKE 'threat:%' ORDER BY at DESC LIMIT 50").all(a) as Row[]).map((r) => {
    const copy = String(r.ref).split(":")[1] ?? "";
    return { id: `copy:${copy}`, kind: "token" as const, value: copy, source: "market" as const, reports: 1, firstSeen: Number(r.at), lastSeen: Number(r.at) };
  });
  return [...noted, ...copies.filter((c) => !noted.some((n) => n.kind === "token" && n.value === c.value))].sort((x, y) => y.lastSeen - x.lastSeen);
}

// ---------------------------------------------------------------- lookalike handles

const HOMOGLYPHS: Record<string, string> = { "0": "o", "1": "l", i: "l", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b", vv: "w", rn: "m" };
const DECOR = /(official|real|team|support|help|xyz|app|hq|labs?|finance|dao|token|coin)/g;

/** The skeleton of a handle: lower case, look-alike letters folded, separators and common decorations dropped. */
export function handleSkeleton(h: string): string {
  let s = h.toLowerCase().replace(/[^a-z0-9]/g, "");
  for (const [from, to] of Object.entries(HOMOGLYPHS)) s = s.split(from).join(to);
  return s;
}

function distance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 3;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

/** Whether `candidate` passes for `official` at a glance without being it. */
export function looksLikeHandle(candidate: string, official: string): boolean {
  const c = candidate.toLowerCase().replace(/^@/, "");
  const o = official.toLowerCase().replace(/^@/, "");
  if (!c || c === o) return false;
  const sc = handleSkeleton(c);
  const so = handleSkeleton(o);
  if (sc === so) return true;
  // Decorations come off before the letters are folded ("official" folds to something else).
  const bare = (h: string) => handleSkeleton(h.replace(/[^a-z0-9]/g, "").replace(DECOR, ""));
  if (bare(c).length >= 4 && bare(c) === bare(o)) return true;
  return so.length >= 5 && distance(sc, so) <= (so.length >= 9 ? 2 : 1);
}

/** Every verified token's official X handles (its claim's, and any X links its team added). */
export function officialHandles(db: Db): { address: string; name: string; handles: string[] }[] {
  const rows = db.prepare("SELECT address FROM kept_tokens WHERE verified = 1 AND hidden = 0").all() as Row[];
  return rows.flatMap((r) => {
    const address = String(r.address);
    const claim = approvedClaim(db, address);
    const t = getToken(db, address);
    if (!claim || !t) return [];
    const extra = linksOf(db, address)
      .filter((l) => l.kind === "x")
      .map((l) => xHandleOf(l.value) ?? "")
      .filter(Boolean);
    return [{ address, name: t.name, handles: [...new Set([claim.xHandle.toLowerCase(), ...extra.map((h) => h.toLowerCase())])] }];
  });
}

/** A report of an X account (from the extension or a team): noted against the token whose handle it imitates. */
export function reportHandle(db: Db, input: { handle: unknown; address?: unknown; source: "extension" | "team" }, nowMs = Date.now()): { token: string | null; threat: KeptThreat | null } {
  const handle = xHandleOf(String(input.handle ?? ""));
  if (!handle) throw new HttpError(400, "That is not an X handle.", "invalid");
  const lower = handle.toLowerCase();
  const all = officialHandles(db);
  if (all.some((o) => o.handles.includes(lower))) return { token: null, threat: null }; // an official account
  const target = input.address ? all.find((o) => o.address === String(input.address).toLowerCase()) : all.find((o) => o.handles.some((h) => looksLikeHandle(lower, h)));
  if (!target) return { token: null, threat: null };
  if (input.source === "extension" && !target.handles.some((h) => looksLikeHandle(lower, h))) return { token: null, threat: null };
  return { token: target.address, threat: noteThreat(db, target.address, "x", lower, input.source, nowMs) };
}

/** A team dismisses something on its radar that is not a threat (a fan account, say). */
export function dismissThreat(db: Db, address: string, id: string): void {
  db.prepare("UPDATE kept_threats SET dismissed = 1 WHERE id = ? AND address = ?").run(id, address.toLowerCase());
}
