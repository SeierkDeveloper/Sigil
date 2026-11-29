// What the server keeps for the Telegram bot. Every row that holds anything a
// person wrote holds it sealed to the owner's Telegram key; what is in the
// clear is what the bot needs to route an answer (which chat, which business
// connection, which message to edit) and the owner's choices about the bot.
//
//   tg_links      a vault and the Telegram account that owns it: the private chat, the privacy mode, the Telegram key
//   tg_codes      one-time link codes, hashed
//   tg_updates    update ids already handled, for a day, so a retried update is handled once
//   tg_business   business connections (the owner's own chats, through Telegram Premium)
//   tg_contacts   a salted hash of each business chat seen, to know a first message
//   tg_items      sealed work for the owner's vault or node, with where its answer goes
//   tg_drafts     a draft shown in the bot chat: where it goes and which message holds it (the text is only in that message)
//   tg_waits      a reply the bot waits for (an edited draft, an answer to an agent): which prompt message it answers
//   tg_asks       an agent's question to its owner; the answer is kept only sealed to the agent's one-time key
//   tg_catchup    members of a group who asked the bot to keep its messages for them, sealed, to catch up
//   tg_gmem       a group's shared memory: who started it, who agreed, and whether it is on
//   tg_requests   meetings and agreements asked for from a chat, until the other person says yes or no
//   tg_app_prefs  per app: whether it may ask the owner in Telegram, its label if the owner gave one, its usual reads
//   tg_reminders  when a promise is due, and nothing about what it is
//   tg_visitors   a question asked of a public self from Telegram, until it is answered

import type { Db } from "../db";

export function trackTelegram(db: Db): void {
  // Lockdown freezes the AI self until the owner unfreezes it in the vault.
  const cols = db.prepare("PRAGMA table_info(users)").all() as { name: string }[];
  if (!cols.some((c) => c.name === "self_frozen_at")) db.exec("ALTER TABLE users ADD COLUMN self_frozen_at TEXT");
  db.exec(`
    CREATE TABLE IF NOT EXISTS tg_links (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      tg_user TEXT NOT NULL UNIQUE,
      chat_id TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'sealed' CHECK (mode IN ('sealed', 'phone', 'node')),
      public_key TEXT,
      wrapped_secret TEXT,
      node_app_id TEXT,
      node_config TEXT,
      node_state TEXT,
      node_seen_at TEXT,
      vault_seen_at TEXT,
      alerts INTEGER NOT NULL DEFAULT 1,
      seal_posts INTEGER NOT NULL DEFAULT 0,
      live_log INTEGER NOT NULL DEFAULT 0,
      log_after TEXT,
      checkins INTEGER NOT NULL DEFAULT 1,
      checkin_sent_at TEXT,
      seal_hour INTEGER,
      acts_after TEXT,
      emergency_message TEXT,
      routines TEXT NOT NULL DEFAULT '[]',
      routine_runs TEXT NOT NULL DEFAULT '{}',
      linked_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tg_codes (
      code_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tg_updates (update_id INTEGER PRIMARY KEY, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS tg_business (
      connection_id TEXT PRIMARY KEY,
      user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
      tg_user TEXT NOT NULL,
      can_reply INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tg_contacts (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      chat_hash TEXT NOT NULL,
      first_at TEXT NOT NULL,
      PRIMARY KEY (user_id, chat_hash)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS tg_items (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      box TEXT NOT NULL,
      chat TEXT,
      route TEXT,
      state TEXT NOT NULL DEFAULT 'new' CHECK (state IN ('new', 'done')),
      card_message TEXT,
      fallback_at INTEGER,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tg_items_by_user ON tg_items (user_id, state, created_at);
    CREATE INDEX IF NOT EXISTS tg_items_by_chat ON tg_items (user_id, chat, created_at);
    CREATE INDEX IF NOT EXISTS tg_items_fallback ON tg_items (state, fallback_at);
    CREATE TABLE IF NOT EXISTS tg_drafts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      connection_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      reply_to TEXT,
      message_id TEXT,
      sent_id TEXT,
      to_name TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'sent', 'dismissed')),
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tg_drafts_by_message ON tg_drafts (user_id, message_id);
    CREATE TABLE IF NOT EXISTS tg_waits (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      prompt_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('edit', 'ask', 'routine')),
      ref TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (user_id, prompt_id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS tg_asks (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      app_id TEXT NOT NULL,
      reply_key TEXT NOT NULL,
      options TEXT NOT NULL DEFAULT '[]',
      message_id TEXT,
      state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'answered', 'expired')),
      answer TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tg_asks_by_app ON tg_asks (app_id, created_at);
    CREATE TABLE IF NOT EXISTS tg_catchup (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      chat_id TEXT NOT NULL,
      since TEXT NOT NULL,
      title TEXT,
      PRIMARY KEY (user_id, chat_id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS tg_gmem (
      chat_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      state TEXT NOT NULL CHECK (state IN ('asking', 'on', 'paused')),
      agreed TEXT NOT NULL DEFAULT '[]',
      members INTEGER NOT NULL DEFAULT 0,
      message_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tg_requests (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('meet', 'seal')),
      from_user TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      to_user TEXT REFERENCES users(id) ON DELETE CASCADE,
      chat_id TEXT NOT NULL,
      box TEXT,
      state TEXT NOT NULL DEFAULT 'asked' CHECK (state IN ('asked', 'agreed', 'declined', 'started')),
      ref TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tg_requests_by_user ON tg_requests (from_user, state);
    CREATE TABLE IF NOT EXISTS tg_app_prefs (
      app_id TEXT PRIMARY KEY REFERENCES apps(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      asks INTEGER NOT NULL DEFAULT 1,
      label TEXT,
      usual INTEGER NOT NULL DEFAULT 0,
      alerted_at TEXT
    );
    CREATE TABLE IF NOT EXISTS tg_reminders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      due_at TEXT NOT NULL,
      sent INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS tg_reminders_due ON tg_reminders (sent, due_at);
    CREATE TABLE IF NOT EXISTS tg_alone (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tg_alone_by_user ON tg_alone (user_id, at);
    CREATE TABLE IF NOT EXISTS tg_visitors (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      handle TEXT NOT NULL,
      session TEXT NOT NULL,
      reply_to TEXT,
      created_at INTEGER NOT NULL
    );
  `);
}

type Row = Record<string, unknown>;

export interface LinkRow {
  userId: string;
  tgUser: string;
  chatId: string;
  mode: "sealed" | "phone" | "node";
  publicKey: string | null;
  wrappedSecret: string | null;
  nodeAppId: string | null;
  nodeConfig: string | null;
  nodeState: string | null;
  nodeSeenAt: string | null;
  vaultSeenAt: string | null;
  alerts: boolean;
  sealPosts: boolean;
  liveLog: boolean;
  logAfter: string | null;
  checkins: boolean;
  checkinSentAt: string | null;
  sealHour: number | null;
  actsAfter: string | null;
  emergencyMessage: string | null;
  routines: unknown[];
  routineRuns: Record<string, string>;
  linkedAt: string;
}

const s = (v: unknown) => (v == null ? null : String(v));

export function toLink(r: Row): LinkRow {
  const json = <T>(v: unknown, d: T): T => {
    try {
      return v == null ? d : (JSON.parse(String(v)) as T);
    } catch {
      return d;
    }
  };
  return {
    userId: String(r.user_id),
    tgUser: String(r.tg_user),
    chatId: String(r.chat_id),
    mode: (["sealed", "phone", "node"].includes(String(r.mode)) ? String(r.mode) : "sealed") as LinkRow["mode"],
    publicKey: s(r.public_key),
    wrappedSecret: s(r.wrapped_secret),
    nodeAppId: s(r.node_app_id),
    nodeConfig: s(r.node_config),
    nodeState: s(r.node_state),
    nodeSeenAt: s(r.node_seen_at),
    vaultSeenAt: s(r.vault_seen_at),
    alerts: Number(r.alerts) === 1,
    sealPosts: Number(r.seal_posts) === 1,
    liveLog: Number(r.live_log) === 1,
    logAfter: s(r.log_after),
    checkins: Number(r.checkins) === 1,
    checkinSentAt: s(r.checkin_sent_at),
    sealHour: r.seal_hour == null ? null : Number(r.seal_hour),
    actsAfter: s(r.acts_after),
    emergencyMessage: s(r.emergency_message),
    routines: json<unknown[]>(r.routines, []),
    routineRuns: json<Record<string, string>>(r.routine_runs, {}),
    linkedAt: String(r.linked_at),
  };
}

export function linkOf(db: Db, userId: string): LinkRow | null {
  const r = db.prepare("SELECT * FROM tg_links WHERE user_id = ?").get(userId) as Row | undefined;
  return r ? toLink(r) : null;
}

export function linkByTelegram(db: Db, tgUser: string): LinkRow | null {
  const r = db.prepare("SELECT * FROM tg_links WHERE tg_user = ?").get(tgUser) as Row | undefined;
  return r ? toLink(r) : null;
}

/** Seconds a processor counts as online after it last checked in: the owner's node polls every few seconds, an open vault every three. */
export const NODE_ONLINE_MS = 90_000;
export const VAULT_ONLINE_MS = 15_000;

export function processorOnline(l: Pick<LinkRow, "nodeSeenAt" | "vaultSeenAt" | "nodeAppId">, now = Date.now()): "node" | "vault" | null {
  if (l.nodeAppId && l.nodeSeenAt && now - Date.parse(l.nodeSeenAt) < NODE_ONLINE_MS) return "node";
  if (l.vaultSeenAt && now - Date.parse(l.vaultSeenAt) < VAULT_ONLINE_MS) return "vault";
  return null;
}
