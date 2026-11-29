// The bot's timers: cards for items no processor answered in time, promises
// and routines that are due, unusual reads with a Revoke button, steps that
// wait for the owner's yes, the hourly seal of the owner's log, the legacy
// plan's "Still here?", answers from public selves, and tidying up. Each pass
// is short and indexed; it runs every two seconds while the bot is on.

import { nextRun, type RoutineSchedule } from "@sigil/core";
import type { Db } from "../db";
import { serverConfig } from "../config";
import { ownerPlan } from "../legacy";
import { getSeal } from "../seal";
import { tgConfig } from "./config";
import { createItem, keyboard, postDueCards, say, webApp } from "./post";
import { linkOf, toLink, type LinkRow } from "./store";
import { appLabel, liveLogTick } from "./features";
import { visitorTick } from "./groups";

type Row = Record<string, unknown>;

// ---------------------------------------------------------------- promises and routines

export async function remindersTick(db: Db, now = Date.now()): Promise<number> {
  const due = db.prepare("SELECT id, user_id FROM tg_reminders WHERE sent = 0 AND due_at <= ? LIMIT 50").all(new Date(now).toISOString()) as Row[];
  for (const r of due) {
    db.prepare("UPDATE tg_reminders SET sent = 1 WHERE id = ?").run(String(r.id));
    const link = linkOf(db, String(r.user_id));
    if (link) createItem(db, link, { kind: "reminder", promiseId: String(r.id), at: new Date(now).toISOString() }, { now });
  }
  return due.length;
}

type Timing = { id: string; schedule: Exclude<RoutineSchedule, { kind: "when" }>; action: string; on: boolean };

export async function routinesTick(db: Db, now = Date.now()): Promise<number> {
  const links = (db.prepare("SELECT * FROM tg_links WHERE routines <> '[]'").all() as Row[]).map(toLink);
  let n = 0;
  for (const link of links) {
    const runs = { ...link.routineRuns };
    let changed = false;
    for (const r of link.routines as Timing[]) {
      if (!r.on || !r.schedule) continue;
      // A routine seen for the first time runs from now on, never for times before it existed.
      if (!runs[r.id]) {
        runs[r.id] = new Date(now).toISOString();
        changed = true;
        continue;
      }
      if (nextRun(r.schedule, new Date(runs[r.id])).getTime() > now) continue;
      runs[r.id] = new Date(now).toISOString();
      changed = true;
      createItem(db, link, { kind: "routine", routineId: r.id, at: new Date(now).toISOString() }, { now });
      n++;
    }
    if (changed) db.prepare("UPDATE tg_links SET routine_runs = ? WHERE user_id = ?").run(JSON.stringify(runs), link.userId);
  }
  return n;
}

// ---------------------------------------------------------------- unusual reads

/** Memories an app may read in ten minutes before the owner hears about it, unless they said its usual is higher. */
export const UNUSUAL_READS = 25;

export async function unusualTick(db: Db, now = Date.now()): Promise<number> {
  const since = new Date(now - 600_000).toISOString();
  const hourAgo = new Date(now - 3_600_000).toISOString();
  const rows = db
    .prepare(
      `SELECT r.user_id, r.app_id, SUM(r.count) AS n FROM read_log r
       JOIN tg_links l ON l.user_id = r.user_id AND l.alerts = 1
       JOIN apps a ON a.id = r.app_id AND a.revoked_at IS NULL
       WHERE r.kind = 'read' AND r.at > ? GROUP BY r.user_id, r.app_id`,
    )
    .all(since) as Row[];
  let sent = 0;
  for (const r of rows) {
    const userId = String(r.user_id);
    const appId = String(r.app_id);
    const n = Number(r.n);
    db.prepare("INSERT OR IGNORE INTO tg_app_prefs (app_id, user_id) VALUES (?, ?)").run(appId, userId);
    const pref = db.prepare("SELECT usual, alerted_at FROM tg_app_prefs WHERE app_id = ?").get(appId) as Row;
    if (n < Math.max(UNUSUAL_READS, Number(pref.usual) + 10)) continue;
    if (pref.alerted_at && String(pref.alerted_at) > hourAgo) continue;
    db.prepare("UPDATE tg_app_prefs SET alerted_at = ? WHERE app_id = ?").run(new Date(now).toISOString(), appId);
    const link = linkOf(db, userId);
    if (!link) continue;
    const label = appLabel(db, userId, appId);
    await say(link.chatId, `Unusual reads: ${label} read ${n} memories in the last ten minutes, more than it usually does. If that was not you or something you asked for, revoke it now: its key stops working with the very next request.`, {
      reply_markup: keyboard([[{ text: `Revoke ${label}`.slice(0, 60), callback_data: `rv:${appId}` }], [{ text: "That was me", callback_data: `ok:${appId}` }]]),
    });
    sent++;
  }
  return sent;
}

// ---------------------------------------------------------------- what waits for the owner's yes

const AREA: Record<string, string> = { mail: "mail", calendar: "a calendar invite", negotiation: "an offer" };

export async function waitingTick(db: Db, now = Date.now()): Promise<number> {
  const links = (db.prepare("SELECT * FROM tg_links").all() as Row[]).map(toLink);
  let sent = 0;
  for (const link of links) {
    const after = link.actsAfter ?? link.linkedAt;
    const posts: { text: string; rows: unknown[][] }[] = [];
    let newest = new Date(now).toISOString();
    const seen = (at: unknown) => {
      if (typeof at === "string" && at > newest) newest = at;
    };
    for (const a of db.prepare("SELECT id, app_id, area, created_at FROM acts WHERE user_id = ? AND state = 'waiting' AND created_at > ? ORDER BY created_at LIMIT 10").all(link.userId, after) as Row[]) {
      seen(a.created_at);
      const who = a.app_id ? appLabel(db, link.userId, String(a.app_id)) : "Your self";
      posts.push({ text: `${who} asks before it acts: a step with ${AREA[String(a.area)] ?? "mail"} is past your limits and waits for your yes. What it would do is sealed to your vault; open it to read it.`, rows: [[webApp("Approve", `act_${a.id}_y`), webApp("Deny", `act_${a.id}_n`)]] });
    }
    for (const d of db.prepare("SELECT id, kind, created_at FROM drafts WHERE user_id = ? AND state = 'waiting' AND created_at > ? ORDER BY created_at LIMIT 10").all(link.userId, after) as Row[]) {
      seen(d.created_at);
      const what = d.kind === "payment" ? "A payment from your self's wallet is past your limits" : d.kind === "answer" ? "An answer your self drafted" : d.kind === "plan" ? "A plan of your week" : "A reply your self drafted";
      posts.push({ text: `${what} and waits for your yes in Work. Your self key signs it only on your device.`, rows: [[webApp("Approve", `draft_${d.id}_y`), webApp("Deny", `draft_${d.id}_n`)]] });
    }
    for (const r of db.prepare("SELECT id, requester, requester_kind FROM access_requests WHERE user_id = ? AND state = 'pending' AND created_at > ? ORDER BY created_at LIMIT 5").all(link.userId, Date.parse(after)) as Row[]) {
      const who = r.requester_kind === "app" ? appLabel(db, link.userId, String(r.requester)) : r.requester_kind === "self" ? "Your self" : "Someone you gave a link";
      posts.push({ text: `${who} asks to read a protected folder. It reads nothing until you say yes, for that one read.`, rows: [[webApp("Open Inbox", "inbox")]] });
    }
    for (const a of db.prepare("SELECT id, created_at FROM agreements WHERE to_id = ? AND state = 'proposed' AND created_at > ? LIMIT 5").all(link.userId, after) as Row[]) {
      seen(a.created_at);
      posts.push({ text: "An agreement waits for your signature. Read it in your vault before you sign.", rows: [[webApp("Open Agreements", `agree_${a.id}`)]] });
    }
    for (const m of db.prepare("SELECT id, created_at FROM meets WHERE invitee_id = ? AND state = 'invited' AND created_at > ? LIMIT 5").all(link.userId, after) as Row[]) {
      seen(m.created_at);
      posts.push({ text: "Another vault's AI self invites yours to talk. Nothing is said until you say yes.", rows: [[webApp("Open Meet", `meet_${m.id}`)]] });
    }
    db.prepare("UPDATE tg_links SET acts_after = ? WHERE user_id = ?").run(newest, link.userId);
    for (const p of posts) {
      await say(link.chatId, p.text, { reply_markup: keyboard(p.rows) });
      sent++;
    }
  }
  return sent;
}

// ---------------------------------------------------------------- hourly seals

export async function sealPostsTick(db: Db): Promise<number> {
  const links = (db.prepare("SELECT * FROM tg_links WHERE seal_posts = 1").all() as Row[]).map(toLink);
  let sent = 0;
  for (const link of links) {
    const rows = db.prepare("SELECT hour, COUNT(*) AS n FROM read_log WHERE user_id = ? AND sealed = 1 AND hour > ? GROUP BY hour ORDER BY hour LIMIT 3").all(link.userId, link.sealHour ?? -1) as Row[];
    for (const r of rows) {
      const hour = Number(r.hour);
      const seal = getSeal(db, hour);
      db.prepare("UPDATE tg_links SET seal_hour = ? WHERE user_id = ?").run(hour, link.userId);
      if (!seal) continue;
      const start = new Date(hour * serverConfig.sealSeconds * 1000);
      const end = new Date((hour + 1) * serverConfig.sealSeconds * 1000);
      await say(link.chatId, `Sealed: ${start.toISOString().slice(11, 16)} to ${end.toISOString().slice(11, 16)} UTC on ${start.toISOString().slice(0, 10)}. ${Number(r.n)} ${Number(r.n) === 1 ? "line" : "lines"} of your read log are in it, under root ${seal.root.slice(0, 12)}...${seal.root.slice(-6)}. Send /verify to check them.`);
      sent++;
    }
  }
  return sent;
}

/** The latest seal, so a new link starts posting from now and not from the past. */
export function latestSealHour(db: Db): number | null {
  const r = db.prepare("SELECT MAX(hour) AS h FROM seals").get() as Row;
  return r.h == null ? null : Number(r.h);
}

// ---------------------------------------------------------------- legacy: still here?

const DAY = 86_400_000;

export async function checkinTick(db: Db, now = Date.now()): Promise<number> {
  const links = (db.prepare("SELECT * FROM tg_links WHERE checkins = 1").all() as Row[]).map(toLink);
  let sent = 0;
  for (const link of links) {
    const { plan, lastActiveAt } = ownerPlan(db, link.userId, now);
    if (!plan || !lastActiveAt || plan.releasedAt) continue;
    const away = now - Date.parse(lastActiveAt);
    const day = serverConfig.legacyDayMs;
    if (away < plan.periodDays * day * 0.25) continue;
    if (link.checkinSentAt && now - Date.parse(link.checkinSentAt) < Math.min(7 * DAY, plan.periodDays * day * 0.1) && Date.parse(link.checkinSentAt) > Date.parse(lastActiveAt)) continue;
    db.prepare("UPDATE tg_links SET checkin_sent_at = ? WHERE user_id = ?").run(new Date(now).toISOString(), link.userId);
    const daysAway = Math.floor(away / day);
    await say(link.chatId, `Still here? Your legacy plan opens to the people you named after ${plan.periodDays} days without you. The last sign of you was ${daysAway} ${daysAway === 1 ? "day" : "days"} ago.`, { reply_markup: keyboard([[{ text: "I am still here", callback_data: "ci" }]]) });
    sent++;
  }
  return sent;
}

// ---------------------------------------------------------------- tidying

export function tidyTick(db: Db, now = Date.now()): void {
  const iso = new Date(now).toISOString();
  db.prepare("DELETE FROM tg_items WHERE expires_at < ?").run(iso);
  db.prepare("DELETE FROM tg_updates WHERE at < ?").run(now - DAY);
  db.prepare("DELETE FROM tg_codes WHERE expires_at < ?").run(now);
  db.prepare("DELETE FROM tg_asks WHERE expires_at < ? AND state <> 'waiting'").run(new Date(now - DAY).toISOString());
  db.prepare("UPDATE tg_asks SET state = 'expired' WHERE state = 'waiting' AND expires_at < ?").run(iso);
  db.prepare("DELETE FROM tg_alone WHERE at < ?").run(new Date(now - 2 * DAY).toISOString());
  db.prepare("DELETE FROM tg_waits WHERE created_at < ?").run(new Date(now - 2 * DAY).toISOString());
  db.prepare("DELETE FROM tg_requests WHERE updated_at < ? AND state IN ('declined', 'started')").run(new Date(now - 30 * DAY).toISOString());
  db.prepare("DELETE FROM tg_reminders WHERE sent = 1 AND due_at < ?").run(new Date(now - 7 * DAY).toISOString());
}

// ---------------------------------------------------------------- one pass

let running = false;

/** One pass of every timer. Never two at once. */
export async function telegramTick(db: Db, now = Date.now()): Promise<void> {
  if (!tgConfig.enabled || running) return;
  running = true;
  try {
    await postDueCards(db, now);
    await remindersTick(db, now);
    await routinesTick(db, now);
    await postDueCards(db, now);
    await unusualTick(db, now);
    await waitingTick(db, now);
    await liveLogTick(db);
    await sealPostsTick(db);
    await checkinTick(db, now);
    await visitorTick(db, now);
    tidyTick(db, now);
  } catch (err) {
    console.error("[sigil] telegram timers failed", (err as Error).message);
  } finally {
    running = false;
  }
}

export type { LinkRow };
