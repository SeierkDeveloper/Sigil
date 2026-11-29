// The Telegram bot's routes, registered into the one API router:
//
//   POST telegram/webhook                 Telegram's updates, checked by the secret-token header
//   GET  telegram/config                  whether the bot is on, its username and the Mini App's address (public)
//   vault (session cookie)                the Telegram tab and the Mini App: link, mode, key, items, results, rules
//   connector/v1/telegram/... (app key)   the owner's own node: its config, items and results
//   connector/v1/ask-owner                an agent asks its owner in Telegram and waits for the answer

import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { cleanResult, isBoxPublicKey, isEnvelope, randomId, tokenHash, type ItemResult } from "@sigil/core";
import type { Db } from "../db";
import { HttpError, logRead, type AppAuth } from "../store";
import { json, readJson, siteOrigin } from "../http";
import { tierOf } from "../holders";
import { tgConfig } from "./config";
import { handleUpdate, type TgUpdate } from "./bot";
import { checkInitData } from "./initdata";
import { aloneToday, applyResult, deleteItems, getItem, groupItems, pendingFor, postNudge, rememberOrigin, sendToContact, waitForItems, say, sayHtml, keyboard, webApp } from "./post";
import { linkOf, linkByTelegram, processorOnline, type LinkRow } from "./store";
import { askOwner, askStatus, frozenAt, keepEmergencyMessage, link as linkTelegram, linkedText, lockdown, ROUTINE_LIMITS, ASK_LIMITS, unfreeze, MODE_NAME } from "./features";
import { listRequests, requestFor, startRequest } from "./groups";
import { latestSealHour } from "./watch";

type Row = Record<string, unknown>;

interface Ctx {
  req: Request;
  db: Db;
  method: string;
  path: string[];
  url: URL;
}

export interface Registrar {
  route(method: string, pattern: string, handler: (ctx: Ctx, params: string[]) => Promise<Response> | Response): void;
  userOf(ctx: Ctx): string;
  appOf(ctx: Ctx): AppAuth;
  parse<T>(schema: z.ZodType<T>, value: unknown): T;
}

const KB = 1024;
const id = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, "Invalid id");
const envelope = (max: number) => z.string().max(max).refine(isEnvelope, "Expected encrypted data");
const boxKey = z.string().refine(isBoxPublicKey, "Expected a public key");

// ---------------------------------------------------------------- work in the background, tracked for tests

const inflight = new Set<Promise<unknown>>();

export function track<T>(p: Promise<T>): Promise<T> {
  const q = p.catch((err) => {
    console.error("[sigil] telegram update failed", (err as Error).message);
  }) as Promise<T>;
  inflight.add(q);
  void q.finally(() => inflight.delete(q));
  return q;
}

/** Waits until every update in hand is handled. Tests call it after posting an update. */
export async function settled(): Promise<void> {
  while (inflight.size) await Promise.all([...inflight]);
}

function off(): never {
  throw new HttpError(404, "The Telegram bot is not set up on this node.", "telegram_off");
}

function secretMatches(given: string | null): boolean {
  const want = tgConfig.secret;
  if (!want || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------------------------------------------------------------- shapes

const resultShape = z.custom<ItemResult>((v) => {
  const r = v as { kind?: unknown } | null;
  return !!r && typeof r === "object" && ["draft", "answer", "summary", "notice", "none"].includes(String(r.kind));
}, "Expected a result");

const timingShape = z.object({
  id,
  schedule: z.union([
    z.object({ kind: z.literal("daily"), days: z.array(z.number().int().min(0).max(6)).min(1).max(7), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), timeZone: z.string().max(64) }),
    z.object({ kind: z.literal("hourly"), every: z.number().int().min(1).max(24) }),
  ]),
  action: z.enum(["day", "week", "promises", "catchup", "ask", "remind", "checkin"]),
  on: z.boolean(),
});

function state(db: Db, userId: string, req: Request) {
  const link = linkOf(db, userId);
  const tier = tierOf(db, userId) ?? "none";
  const business = link ? (db.prepare("SELECT connection_id, can_reply, enabled, updated_at FROM tg_business WHERE user_id = ?").all(userId) as Row[]).map((r) => ({ id: String(r.connection_id), canReply: Number(r.can_reply) === 1, enabled: Number(r.enabled) === 1, updatedAt: String(r.updated_at) })) : [];
  const catchup = link ? (db.prepare("SELECT chat_id, title, since FROM tg_catchup WHERE user_id = ?").all(userId) as Row[]).map((r) => ({ chat: String(r.chat_id), title: String(r.title ?? "A group"), since: String(r.since) })) : [];
  const gmem = (db.prepare("SELECT chat_id, state, agreed, members FROM tg_gmem WHERE user_id = ?").all(userId) as Row[]).map((r) => ({ chat: String(r.chat_id), state: String(r.state), agreed: (JSON.parse(String(r.agreed)) as string[]).length, members: Number(r.members) }));
  const apps = (db.prepare("SELECT app_id, asks, label, usual FROM tg_app_prefs WHERE user_id = ?").all(userId) as Row[]).map((r) => ({ appId: String(r.app_id), asks: Number(r.asks) === 1, label: r.label == null ? null : String(r.label), usual: Number(r.usual) }));
  return {
    enabled: tgConfig.enabled,
    missing: tgConfig.missing,
    username: tgConfig.username,
    miniApp: `${siteOrigin(req)}/tg`,
    tier,
    limits: { routines: ROUTINE_LIMITS[tier], askers: ASK_LIMITS[tier], groupMemory: tier !== "none" },
    frozenAt: frozenAt(db, userId),
    link: link
      ? {
          mode: link.mode,
          modeName: MODE_NAME[link.mode],
          linkedAt: link.linkedAt,
          publicKey: link.publicKey,
          wrappedSecret: link.wrappedSecret,
          node: link.nodeAppId ? { appId: link.nodeAppId, seenAt: link.nodeSeenAt, online: processorOnline(link) === "node", state: link.nodeState } : null,
          alerts: link.alerts,
          sealPosts: link.sealPosts,
          liveLog: link.liveLog,
          checkins: link.checkins,
          emergencySent: !!link.emergencyMessage,
          routines: link.routines,
          business,
          catchup,
          gmem,
          apps,
          requests: listRequests(db, userId),
          aloneToday: aloneToday(db, userId),
        }
      : null,
  };
}

function needLink(db: Db, userId: string): LinkRow {
  const l = linkOf(db, userId);
  if (!l) throw new HttpError(409, "Telegram is not linked to this vault. Link it under Telegram first.", "not_linked");
  return l;
}

export function telegramRoutes(r: Registrar): void {
  const { route, userOf, appOf, parse } = r;

  // ---- Telegram itself

  route("POST", "telegram/webhook", async (ctx) => {
    if (!tgConfig.enabled) off();
    if (!secretMatches(ctx.req.headers.get("x-telegram-bot-api-secret-token"))) throw new HttpError(401, "Not from Telegram.", "secret");
    rememberOrigin(siteOrigin(ctx.req));
    const update = (await readJson(ctx.req, 1024 * KB)) as TgUpdate;
    // Answered at once; the update is handled right after, so Telegram never waits on a slow step.
    void track(handleUpdate(ctx.db, update));
    return json({ ok: true });
  });

  route("GET", "telegram/config", (ctx) =>
    json({ enabled: tgConfig.enabled, username: tgConfig.username, miniApp: `${siteOrigin(ctx.req)}/tg`, missing: tgConfig.enabled ? [] : tgConfig.missing }),
  );

  // ---- the vault: the Telegram tab and the Mini App

  route("GET", "telegram", (ctx) => json(state(ctx.db, userOf(ctx), ctx.req)));

  route("POST", "telegram/link-code", (ctx) => {
    const userId = userOf(ctx);
    if (!tgConfig.enabled) off();
    const code = randomId() + randomId().slice(0, 8);
    db(ctx).prepare("DELETE FROM tg_codes WHERE user_id = ?").run(userId);
    db(ctx).prepare("INSERT INTO tg_codes (code_hash, user_id, expires_at) VALUES (?, ?, ?)").run(tokenHash(code), userId, Date.now() + 15 * 60_000);
    return json({ code, link: `https://t.me/${tgConfig.username}?start=link_${code}`, expiresAt: new Date(Date.now() + 15 * 60_000).toISOString() }, 201);
  });

  // Inside Telegram: the Mini App's signed launch data names the Telegram account; the session cookie names the vault.
  route("POST", "telegram/link-miniapp", async (ctx) => {
    const userId = userOf(ctx);
    if (!tgConfig.enabled) off();
    const body = parse(z.object({ initData: z.string().max(8192) }), await readJson(ctx.req, 16 * KB));
    const init = checkInitData(body.initData, tgConfig.token!);
    if (!init) throw new HttpError(400, "Telegram's launch data did not check out. Open the Mini App from the bot again.", "init_data");
    const other = linkByTelegram(ctx.db, init.user.id);
    if (other && other.userId !== userId) throw new HttpError(409, "This Telegram account is linked to another vault. Unlink it there first.", "linked_elsewhere");
    linkTelegram(ctx.db, userId, init.user.id, init.user.id);
    const l = linkOf(ctx.db, userId)!;
    if (l.sealHour == null) ctx.db.prepare("UPDATE tg_links SET seal_hour = ? WHERE user_id = ?").run(latestSealHour(ctx.db), userId);
    await sayHtml(l.chatId, linkedText(l), { reply_markup: keyboard([[webApp("Open my vault")], [{ text: "What the bot can see", callback_data: "pv" }]]) });
    return json(state(ctx.db, userId, ctx.req));
  });

  // Who opened the Mini App, checked, so it can say whether this is the linked account.
  route("POST", "telegram/miniapp-check", async (ctx) => {
    if (!tgConfig.enabled) off();
    const body = parse(z.object({ initData: z.string().max(8192) }), await readJson(ctx.req, 16 * KB));
    const init = checkInitData(body.initData, tgConfig.token!);
    if (!init) return json({ ok: false });
    return json({ ok: true, user: { firstName: init.user.firstName }, startParam: init.startParam, linked: !!linkByTelegram(ctx.db, init.user.id) });
  });

  route("DELETE", "telegram", (ctx) => {
    const userId = userOf(ctx);
    ctx.db.prepare("DELETE FROM tg_links WHERE user_id = ?").run(userId);
    ctx.db.prepare("DELETE FROM tg_items WHERE user_id = ?").run(userId);
    ctx.db.prepare("DELETE FROM tg_business WHERE user_id = ?").run(userId);
    ctx.db.prepare("DELETE FROM tg_catchup WHERE user_id = ?").run(userId);
    ctx.db.prepare("DELETE FROM tg_drafts WHERE user_id = ?").run(userId);
    ctx.db.prepare("DELETE FROM tg_contacts WHERE user_id = ?").run(userId);
    logRead(ctx.db, { appId: "vault", userId }, "device", "telegram-unlinked", 1);
    return json({ ok: true });
  });

  route("PUT", "telegram/key", async (ctx) => {
    const userId = userOf(ctx);
    needLink(ctx.db, userId);
    const body = parse(z.object({ publicKey: boxKey, wrappedSecret: envelope(512) }), await readJson(ctx.req, 4 * KB));
    ctx.db.prepare("UPDATE tg_links SET public_key = ?, wrapped_secret = ? WHERE user_id = ?").run(body.publicKey, body.wrappedSecret, userId);
    return json({ ok: true });
  });

  route("PUT", "telegram/prefs", async (ctx) => {
    const userId = userOf(ctx);
    const l = needLink(ctx.db, userId);
    const body = parse(z.object({ mode: z.enum(["sealed", "phone", "node"]).optional(), alerts: z.boolean().optional(), sealPosts: z.boolean().optional(), liveLog: z.boolean().optional(), checkins: z.boolean().optional() }), await readJson(ctx.req, 2 * KB));
    if (body.mode === "node" && !l.nodeAppId) throw new HttpError(400, "Set up your own node first: the mode switches once it is made.", "no_node");
    const set = (col: string, v: unknown) => ctx.db.prepare(`UPDATE tg_links SET ${col} = ? WHERE user_id = ?`).run(v as string | number, userId);
    if (body.mode) set("mode", body.mode);
    if (body.alerts !== undefined) set("alerts", body.alerts ? 1 : 0);
    if (body.sealPosts !== undefined) {
      set("seal_posts", body.sealPosts ? 1 : 0);
      if (body.sealPosts) set("seal_hour", latestSealHour(ctx.db) ?? -1);
    }
    if (body.liveLog !== undefined) {
      set("live_log", body.liveLog ? 1 : 0);
      set("log_after", new Date().toISOString());
    }
    if (body.checkins !== undefined) set("checkins", body.checkins ? 1 : 0);
    if (body.mode && body.mode !== l.mode) logRead(ctx.db, { appId: "vault", userId }, "device", `telegram-mode-${body.mode}`, 1);
    return json(state(ctx.db, userId, ctx.req));
  });

  route("PUT", "telegram/routines", async (ctx) => {
    const userId = userOf(ctx);
    const l = needLink(ctx.db, userId);
    const body = parse(z.object({ timings: z.array(timingShape).max(50) }), await readJson(ctx.req, 32 * KB));
    const limit = ROUTINE_LIMITS[tierOf(ctx.db, userId) ?? "none"];
    if (body.timings.length > limit) throw new HttpError(403, `You can keep ${limit} routines${limit < 50 ? "; holders keep more" : ""}.`, "routine_limit");
    const runs = Object.fromEntries(Object.entries(l.routineRuns).filter(([k]) => body.timings.some((t) => t.id === k)));
    for (const t of body.timings) runs[t.id] ??= new Date().toISOString();
    ctx.db.prepare("UPDATE tg_links SET routines = ?, routine_runs = ? WHERE user_id = ?").run(JSON.stringify(body.timings), JSON.stringify(runs), userId);
    return json({ ok: true, limit });
  });

  route("PUT", "telegram/reminders", async (ctx) => {
    const userId = userOf(ctx);
    needLink(ctx.db, userId);
    const body = parse(z.object({ reminders: z.array(z.object({ id, dueAt: z.string().max(40) })).max(200) }), await readJson(ctx.req, 32 * KB));
    syncReminders(ctx.db, userId, body.reminders);
    return json({ ok: true });
  });

  route("PUT", "telegram/node", async (ctx) => {
    const userId = userOf(ctx);
    needLink(ctx.db, userId);
    const body = parse(z.object({ appId: id, config: envelope(256 * KB) }), await readJson(ctx.req, 300 * KB));
    const app = ctx.db.prepare("SELECT 1 FROM apps WHERE id = ? AND user_id = ? AND revoked_at IS NULL").get(body.appId, userId);
    if (!app) throw new HttpError(404, "That app was not found.", "not_found");
    ctx.db.prepare("UPDATE tg_links SET node_app_id = ?, node_config = ? WHERE user_id = ?").run(body.appId, body.config, userId);
    logRead(ctx.db, { appId: body.appId, userId }, "device", "telegram-node", 1);
    return json(state(ctx.db, userId, ctx.req));
  });

  route("DELETE", "telegram/node", (ctx) => {
    const userId = userOf(ctx);
    ctx.db.prepare("UPDATE tg_links SET node_app_id = NULL, node_config = NULL, node_state = NULL, node_seen_at = NULL, mode = CASE WHEN mode = 'node' THEN 'phone' ELSE mode END WHERE user_id = ?").run(userId);
    return json(state(ctx.db, userId, ctx.req));
  });

  route("PUT", "telegram/apps/:id", async (ctx, [appId]) => {
    const userId = userOf(ctx);
    const body = parse(z.object({ asks: z.boolean().optional(), label: z.string().max(60).nullable().optional() }), await readJson(ctx.req, 2 * KB));
    if (!ctx.db.prepare("SELECT 1 FROM apps WHERE id = ? AND user_id = ?").get(appId, userId)) throw new HttpError(404, "That app was not found.", "not_found");
    ctx.db.prepare("INSERT OR IGNORE INTO tg_app_prefs (app_id, user_id) VALUES (?, ?)").run(appId, userId);
    if (body.asks !== undefined) ctx.db.prepare("UPDATE tg_app_prefs SET asks = ? WHERE app_id = ?").run(body.asks ? 1 : 0, appId);
    // A label is what the owner chose to tell the bot to call this app; without one the bot says when it was connected.
    if (body.label !== undefined) ctx.db.prepare("UPDATE tg_app_prefs SET label = ? WHERE app_id = ?").run(body.label?.replace(/\s+/g, " ").trim() || null, appId);
    return json({ ok: true });
  });

  route("GET", "telegram/pending", (ctx) => {
    const userId = userOf(ctx);
    const l = needLink(ctx.db, userId);
    // How many wait in the inbox: an open vault reloads when what the owner sent the bot arrived there.
    const inbox = Number((ctx.db.prepare("SELECT COUNT(*) AS n FROM proposals WHERE user_id = ?").get(userId) as Row).n);
    return json({ ...pendingFor(ctx.db, l, "vault"), aloneToday: aloneToday(ctx.db, userId), inbox });
  });

  route("GET", "telegram/items/:id", (ctx, [itemId]) => {
    const userId = userOf(ctx);
    const item = getItem(ctx.db, userId, itemId);
    if (!item) throw new HttpError(404, "That is no longer waiting. It may have been answered already.", "not_found");
    const thread = item.chat ? (ctx.db.prepare("SELECT id, kind, box, chat, created_at FROM tg_items WHERE user_id = ? AND chat = ? AND kind IN ('dm', 'mine') AND id <> ? ORDER BY created_at DESC LIMIT 20").all(userId, item.chat, itemId) as Row[]).reverse().map((r) => ({ id: String(r.id), kind: String(r.kind), box: String(r.box), chat: String(r.chat), createdAt: String(r.created_at) })) : [];
    return json({ item: { id: item.id, kind: item.kind, box: item.box, chat: item.chat, createdAt: item.createdAt, state: item.state, canReply: canReplyFor(ctx.db, userId, item.route.connection) }, thread });
  });

  route("GET", "telegram/group/:chat", (ctx, [chat]) => {
    const userId = userOf(ctx);
    const kind = ctx.url.searchParams.get("kind") === "gmem" ? "gmem" : "group";
    return json({ items: groupItems(ctx.db, userId, chat, kind) });
  });

  // Recent conversations in the owner's business chats, sealed, for follow-ups: up to 30 chats, the last 20 messages of each.
  route("GET", "telegram/threads", (ctx) => {
    const userId = userOf(ctx);
    needLink(ctx.db, userId);
    const chats = (ctx.db.prepare("SELECT chat, MAX(created_at) AS last FROM tg_items WHERE user_id = ? AND kind IN ('dm', 'mine') AND chat IS NOT NULL GROUP BY chat ORDER BY last DESC LIMIT 30").all(userId) as Row[]).map((r) => String(r.chat));
    const threads: Record<string, { id: string; kind: string; box: string; createdAt: string }[]> = {};
    for (const chat of chats) {
      threads[chat] = (ctx.db.prepare("SELECT id, kind, box, created_at FROM tg_items WHERE user_id = ? AND chat = ? AND kind IN ('dm', 'mine') ORDER BY created_at DESC LIMIT 20").all(userId, chat) as Row[])
        .reverse()
        .map((r) => ({ id: String(r.id), kind: String(r.kind), box: String(r.box), createdAt: String(r.created_at) }));
    }
    return json({ threads });
  });

  // A follow-up the owner's vault found: a line saying who waits on whom, then a draft to send with one tap, in the chat it belongs to.
  route("POST", "telegram/nudge", async (ctx) => {
    const userId = userOf(ctx);
    const l = needLink(ctx.db, userId);
    if (l.mode === "sealed") throw new HttpError(409, "In Sealed mode nothing is posted in the chat.", "sealed");
    const body = parse(z.object({ chat: z.string().regex(/^[0-9a-f]{32}$/), text: z.string().min(1).max(1000), draft: z.string().min(1).max(4000), to: z.string().max(80) }), await readJson(ctx.req, 16 * KB));
    const last = ctx.db.prepare("SELECT route FROM tg_items WHERE user_id = ? AND chat = ? AND route IS NOT NULL ORDER BY created_at DESC LIMIT 1").get(userId, body.chat) as Row | undefined;
    const route = last ? (JSON.parse(String(last.route)) as Record<string, string>) : {};
    if (!route.connection || !route.chat) throw new HttpError(404, "That chat is no longer connected.", "not_found");
    await postNudge(ctx.db, l, { connection: route.connection, chat: route.chat, to: body.to, text: body.text, draft: body.draft });
    return json({ ok: true });
  });

  route("POST", "telegram/items/delete", async (ctx) => {
    const userId = userOf(ctx);
    const body = parse(z.object({ ids: z.array(id).max(2000) }), await readJson(ctx.req, 160 * KB));
    return json({ deleted: deleteItems(ctx.db, userId, body.ids) });
  });

  route("POST", "telegram/items/:id/result", async (ctx, [itemId]) => {
    const userId = userOf(ctx);
    const body = parse(z.object({ result: resultShape }), await readJson(ctx.req, 64 * KB));
    return json(await applyResult(ctx.db, userId, itemId, cleanResult(body.result)));
  });

  // The owner tapped Send in the Mini App: a reply they settled on goes to the chat the message came from.
  route("POST", "telegram/items/:id/send", async (ctx, [itemId]) => {
    const userId = userOf(ctx);
    const body = parse(z.object({ text: z.string().min(1).max(4096) }), await readJson(ctx.req, 16 * KB));
    if (frozenAt(ctx.db, userId)) throw new HttpError(423, "Your self is frozen. Unfreeze it under Telegram first.", "frozen");
    const item = getItem(ctx.db, userId, itemId);
    if (!item || item.kind !== "dm" || !item.route.connection) throw new HttpError(404, "That message is no longer here to reply to.", "not_found");
    const messageId = await sendToContact(ctx.db, userId, { connection: item.route.connection, chat: item.route.chat, text: body.text });
    ctx.db.prepare("UPDATE tg_items SET state = 'done', fallback_at = NULL WHERE id = ?").run(itemId);
    logRead(ctx.db, { appId: "telegram", userId }, "work", `sent-${itemId}`, 1);
    return json({ ok: true, messageId });
  });

  // From the vault into the owner's own chat with the bot: an answer they chose to keep there.
  route("POST", "telegram/say", async (ctx) => {
    const userId = userOf(ctx);
    const l = needLink(ctx.db, userId);
    const body = parse(z.object({ text: z.string().min(1).max(4000) }), await readJson(ctx.req, 16 * KB));
    const msg = await say(l.chatId, body.text);
    if (!msg) throw new HttpError(502, "Telegram did not take the message. Try again.", "telegram");
    return json({ ok: true });
  });

  route("POST", "telegram/emergency", async (ctx) => {
    const userId = userOf(ctx);
    const l = needLink(ctx.db, userId);
    const body = parse(z.object({ photo: z.string().max(600 * KB).regex(/^[A-Za-z0-9+/]+=*$/), caption: z.string().max(1000) }), await readJson(ctx.req, 700 * KB));
    await keepEmergencyMessage(ctx.db, l, body.photo, body.caption);
    logRead(ctx.db, { appId: "telegram", userId }, "emergency", "sent-to-telegram", 1);
    return json({ ok: true });
  });

  route("POST", "telegram/lockdown", (ctx) => {
    const userId = userOf(ctx);
    return json(lockdown(ctx.db, userId, "vault"));
  });

  route("POST", "telegram/unfreeze", (ctx) => {
    const userId = userOf(ctx);
    unfreeze(ctx.db, userId);
    return json(state(ctx.db, userId, ctx.req));
  });

  route("GET", "telegram/requests/:id", (ctx, [reqId]) => json(requestFor(ctx.db, userOf(ctx), reqId)));

  route("POST", "telegram/requests/:id/started", async (ctx, [reqId]) => {
    const userId = userOf(ctx);
    const body = parse(z.object({ ref: id }), await readJson(ctx.req, 2 * KB));
    startRequest(ctx.db, userId, reqId, body.ref);
    return json({ ok: true });
  });

  // ---- the owner's own node

  route("GET", "connector/v1/telegram", (ctx) => {
    const auth = appOf(ctx);
    const l = nodeLink(ctx.db, auth);
    ctx.db.prepare("UPDATE tg_links SET node_seen_at = ? WHERE user_id = ?").run(new Date().toISOString(), auth.userId);
    return json({ config: l.nodeConfig, state: l.nodeState, mode: l.mode, frozen: !!frozenAt(ctx.db, auth.userId), aloneToday: aloneToday(ctx.db, auth.userId) });
  });

  route("GET", "connector/v1/telegram/pending", async (ctx) => {
    const auth = appOf(ctx);
    let l = nodeLink(ctx.db, auth);
    const wait = Math.min(Math.max(Number(ctx.url.searchParams.get("wait")) || 0, 0), 25);
    let out = pendingFor(ctx.db, l, "node");
    if (!out.items.length && wait > 0) {
      await waitForItems(auth.userId, wait * 1000);
      l = nodeLink(ctx.db, auth);
      out = pendingFor(ctx.db, l, "node");
    }
    return json({ ...out, aloneToday: aloneToday(ctx.db, auth.userId), frozen: !!frozenAt(ctx.db, auth.userId) });
  });

  route("GET", "connector/v1/telegram/group/:chat", (ctx, [chat]) => {
    const auth = appOf(ctx);
    nodeLink(ctx.db, auth);
    return json({ items: groupItems(ctx.db, auth.userId, chat, ctx.url.searchParams.get("kind") === "gmem" ? "gmem" : "group") });
  });

  route("POST", "connector/v1/telegram/items/delete", async (ctx) => {
    const auth = appOf(ctx);
    nodeLink(ctx.db, auth);
    const body = parse(z.object({ ids: z.array(id).max(2000) }), await readJson(ctx.req, 160 * KB));
    return json({ deleted: deleteItems(ctx.db, auth.userId, body.ids) });
  });

  route("POST", "connector/v1/telegram/items/:id/result", async (ctx, [itemId]) => {
    const auth = appOf(ctx);
    nodeLink(ctx.db, auth);
    const body = parse(z.object({ result: resultShape }), await readJson(ctx.req, 64 * KB));
    const r = await applyResult(ctx.db, auth.userId, itemId, cleanResult(body.result));
    logRead(ctx.db, auth, "work", `telegram-${itemId}`, 1);
    return json(r);
  });

  // What the node keeps between runs (promises it tracks, the voice it learned), under its own key: the vault can open it, the server cannot.
  route("PUT", "connector/v1/telegram/state", async (ctx) => {
    const auth = appOf(ctx);
    nodeLink(ctx.db, auth);
    const body = parse(z.object({ state: envelope(512 * KB), reminders: z.array(z.object({ id, dueAt: z.string().max(40) })).max(200).optional() }), await readJson(ctx.req, 600 * KB));
    ctx.db.prepare("UPDATE tg_links SET node_state = ? WHERE user_id = ?").run(body.state, auth.userId);
    if (body.reminders) syncReminders(ctx.db, auth.userId, body.reminders);
    return json({ ok: true });
  });

  // ---- an agent asks its owner

  route("POST", "connector/v1/ask-owner", async (ctx) => {
    const auth = appOf(ctx);
    if (!tgConfig.enabled) off();
    const body = parse(z.object({ question: z.string().min(1).max(3000), options: z.array(z.string().max(60)).max(4).optional(), replyKey: boxKey }), await readJson(ctx.req, 16 * KB));
    return json(await askOwner(ctx.db, auth, { question: body.question, options: body.options ?? [], replyKey: body.replyKey }), 201);
  });

  route("GET", "connector/v1/ask-owner/:id", async (ctx, [askId]) => {
    const auth = appOf(ctx);
    const wait = Math.min(Math.max(Number(ctx.url.searchParams.get("wait")) || 0, 0), 25);
    const until = Date.now() + wait * 1000;
    let s = askStatus(ctx.db, auth, askId);
    while (s.state === "waiting" && Date.now() < until) {
      await new Promise((res) => setTimeout(res, 400));
      s = askStatus(ctx.db, auth, askId);
    }
    return json(s);
  });
}

const db = (ctx: Ctx) => ctx.db;

function nodeLink(db: Db, auth: AppAuth): LinkRow {
  const l = linkOf(db, auth.userId);
  if (!l || l.nodeAppId !== auth.appId) throw new HttpError(403, "This app is not the owner's Telegram node.", "not_node");
  return l;
}

function canReplyFor(db: Db, userId: string, connection: string | undefined): boolean {
  if (!connection) return false;
  const r = db.prepare("SELECT can_reply, enabled FROM tg_business WHERE connection_id = ? AND user_id = ?").get(connection, userId) as Row | undefined;
  return !!r && Number(r.can_reply) === 1 && Number(r.enabled) === 1;
}

/** The owner's promise reminders: only ids and times reach the server. */
function syncReminders(db: Db, userId: string, list: { id: string; dueAt: string }[]): void {
  const keep = new Set(list.map((r) => r.id));
  for (const r of db.prepare("SELECT id FROM tg_reminders WHERE user_id = ?").all(userId) as Row[]) if (!keep.has(String(r.id))) db.prepare("DELETE FROM tg_reminders WHERE id = ?").run(String(r.id));
  for (const r of list) {
    const due = new Date(r.dueAt);
    if (!Number.isFinite(due.getTime())) continue;
    db.prepare("INSERT INTO tg_reminders (id, user_id, due_at) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET due_at = excluded.due_at WHERE tg_reminders.user_id = excluded.user_id AND tg_reminders.sent = 0").run(r.id, userId, due.toISOString());
  }
}

