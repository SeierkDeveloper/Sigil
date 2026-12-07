// Sigil Kept v3's clocks and the check queue.
//
// The sell test and the X-ray take seconds, so a token page asks for them and gets them. Insider tracing reads
// minutes of chain and runs from a queue, one token at a time, in the background; the page shows it is being
// traced and fills in when it is done. Then the jobs: block-by-block alerts every few seconds, pre-claimed
// launch wallets every fifteen, the queue every thirty, bonds every two minutes, the registry every ten, the
// code of listed tokens every ten, and the clean verdicts every hour. SIGIL_KEPT_V3=off stops all of them.

import type { Db } from "./db";
import { getToken, isAddress, keptConfig } from "./kept";
import { codeTick, scanOf, sellTest, xray, SCAN_TTL_MS, type SellTest, type Xray } from "./keptsafety";
import { insidersNow, type InsiderMap } from "./keptinsiders";
import { checkClean, cleanOf, cleanTick, registryTick } from "./keptclean";
import { liveTick, LIVE_EVERY_MS } from "./keptlive";
import { prelaunchTick } from "./keptprelaunch";
import { bondTick } from "./keptbond";

type Row = Record<string, unknown>;

export const v3On = () => keptConfig.on && (process.env.SIGIL_KEPT_V3 ?? "on").toLowerCase() !== "off";

export function trackKeptQueue(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS kept_scan_queue (
      address TEXT PRIMARY KEY,
      requested_at INTEGER NOT NULL,
      started_at INTEGER
    );
  `);
}

/** Puts a token's insider tracing in the queue. Returns its place (1 = next). */
export function requestTrace(db: Db, address: string, nowMs = Date.now()): number {
  const a = address.toLowerCase();
  db.prepare("INSERT OR IGNORE INTO kept_scan_queue (address, requested_at) VALUES (?, ?)").run(a, nowMs);
  return queuePlace(db, a);
}

export function queuePlace(db: Db, address: string): number {
  const me = db.prepare("SELECT rowid, requested_at FROM kept_scan_queue WHERE address = ?").get(address.toLowerCase()) as Row | undefined;
  if (!me) return 0;
  return Number(
    (db.prepare("SELECT COUNT(*) AS n FROM kept_scan_queue WHERE requested_at < ? OR (requested_at = ? AND rowid <= ?)").get(Number(me.requested_at), Number(me.requested_at), Number(me.rowid)) as Row).n,
  );
}

let queueBusy = false;

/** The oldest request: traced (or its balances refreshed), and judged when the token is verified. */
export async function queueTick(db: Db): Promise<string | null> {
  if (!v3On() || queueBusy) return null;
  const next = db.prepare("SELECT address FROM kept_scan_queue ORDER BY requested_at LIMIT 1").get() as Row | undefined;
  if (!next) return null;
  queueBusy = true;
  const address = String(next.address);
  db.prepare("UPDATE kept_scan_queue SET started_at = ? WHERE address = ?").run(Date.now(), address);
  try {
    const map = await insidersNow(db, address);
    if (getToken(db, address)?.verified) await checkClean(db, address);
    return `traced ${address.slice(0, 10)}: ${map.clusters.length} groups`;
  } catch (err) {
    return `trace of ${address.slice(0, 10)} failed: ${(err as Error).message.slice(0, 120)}`;
  } finally {
    db.prepare("DELETE FROM kept_scan_queue WHERE address = ?").run(address);
    queueBusy = false;
  }
}

/** The quick checks, read again when older than SCAN_TTL_MS; insider tracing queued when it is missing or old. */
export async function checksFor(db: Db, address: string, opts: { run?: boolean; nowMs?: number } = {}) {
  const a = address.toLowerCase();
  if (!isAddress(a)) throw new Error("Not an address.");
  const now = opts.nowMs ?? Date.now();
  let sell = scanOf<SellTest>(db, a, "sell");
  let x = scanOf<Xray>(db, a, "xray");
  if (opts.run) {
    if (!sell || now - sell.at > SCAN_TTL_MS) sell = { result: await sellTest(db, a, { now }), ok: true, at: now };
    if (!x || now - x.at > SCAN_TTL_MS) x = { result: await xray(db, a, { now }), ok: true, at: now };
  }
  const insiders = scanOf<InsiderMap>(db, a, "insiders");
  if (opts.run && (!insiders || now - insiders.at > 24 * 3_600_000)) requestTrace(db, a, now);
  return { sell: sell?.result ?? null, xray: x?.result ?? null, insiders: insiders?.result ?? null, tracing: queuePlace(db, a), clean: cleanOf(db, a) };
}

// ---------------------------------------------------------------- the clocks

function every(ms: number, name: string, fn: () => Promise<string | null | unknown>, log = true): void {
  let busy = false;
  // A node that is down fails every round: say so once every ten minutes, not every few seconds.
  let lastError = 0;
  const t = setInterval(() => {
    if (busy || !v3On()) return;
    busy = true;
    fn()
      .then((r) => {
        if (log && typeof r === "string" && r) console.log(`[sigil] kept ${name}: ${r}`);
      })
      .catch((err) => {
        if (Date.now() - lastError < 600_000) return;
        lastError = Date.now();
        console.error(`[sigil] kept ${name} failed`, (err as Error).message);
      })
      .finally(() => {
        busy = false;
      });
  }, ms);
  t.unref?.();
}

let started = false;

export function startKeptV3(getDb: () => Db): void {
  if (started || !v3On()) return;
  started = true;
  every(LIVE_EVERY_MS, "live", () => liveTick(getDb()).then((r) => (r?.events ? `${r.events} alerts from ${r.blocks} blocks` : null)), true);
  every(15_000, "prelaunch", () => prelaunchTick(getDb()), false);
  every(30_000, "queue", () => queueTick(getDb()));
  every(120_000, "bonds", () => bondTick(getDb()), false);
  every(600_000, "registry", () => registryTick(getDb()));
  every(600_000, "codes", () => codeTick(getDb()).then((n) => (n ? `${n} token codes read` : null)));
  every(3_600_000, "clean", () => cleanTick(getDb()));
  console.log("[sigil] kept v3 clocks on");
}
