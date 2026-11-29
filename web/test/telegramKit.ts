// The Telegram bot under test: the real router and database, the vault's own
// code in this process, and the fake Bot API answering every call the bot makes.

import { afterEach } from "vitest";
import type { ModelCaller } from "@sigil/core";
import { FakeBotApi } from "../../e2e/telegram/fakeBotApi";
import { harness, signedUp, type Harness } from "./helpers";
import { setTelegramConfig } from "../src/server/telegram/config";
import { setBotFetch } from "../src/server/telegram/botapi";
import { settled } from "../src/server/telegram/routes";
import { telegramTick } from "../src/server/telegram/watch";
import * as tg from "../src/vault/telegramOps";
import * as ops from "../src/vault/ops";
import * as self from "../src/vault/selfOps";

export const TOKEN = "123456789:AAtest-token-for-the-fake-bot-api-only";
export const SECRET = "test-webhook-secret-0123456789";
export const BOT = "SigilTestBot";
export const OWNER_TG = { id: 555001, first_name: "Sam", last_name: "Rivera", username: "sam_r" };
export const MAYA_TG = { id: 555002, first_name: "Maya", last_name: "Lind", username: "maya_l" };

export const COPY_BANNED = /[—–→←✓✔✅•✨]|\p{Extended_Pictographic}|\baudit(ed)?\b|\bsafe\b/iu;

export interface Kit {
  h: Harness;
  fake: FakeBotApi;
  deliver(update: Record<string, unknown>): Promise<Response>;
  say(text: string, extra?: Record<string, unknown>): Promise<void>;
  tap(messageId: number, data: string, from?: { id: number; first_name: string }, chat?: number): Promise<void>;
  tick(at?: number): Promise<void>;
}

export function kit(): Kit {
  const h = harness();
  const fake = new FakeBotApi(TOKEN);
  setTelegramConfig({ token: TOKEN, secret: SECRET, username: BOT, api: "http://127.0.0.1:9", miniApp: null });
  setBotFetch(fake.handle);
  const deliver = async (update: Record<string, unknown>) => {
    const res = await h.raw("POST", "telegram/webhook", { body: update, headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": SECRET } });
    await settled();
    return res;
  };
  return {
    h,
    fake,
    deliver,
    say: async (text, extra = {}) => void (await deliver(fake.userMessage({ chat: OWNER_TG.id, from: OWNER_TG, text, ...extra }))),
    tap: async (messageId, data, from = OWNER_TG, chat = OWNER_TG.id) => void (await deliver(fake.tap(chat, messageId, data, from))),
    tick: async (at = Date.now()) => {
      await telegramTick(h.db, at);
      await settled();
    },
  };
}

afterEach(() => {
  setTelegramConfig(null);
  setBotFetch(null);
});

/** A vault linked to the bot through /start with a link code, with its Telegram key made. */
export async function linked(k: Kit, mode: tg.Mode = "phone") {
  const o = await signedUp(k.h);
  const { code } = await tg.linkCode(o.b.api);
  await k.say(`/start link_${code}`);
  let state = await tg.loadTelegram(o.b.api);
  await tg.telegramKey(o.b.api, o.vault, state);
  if (mode !== "sealed") state = await tg.setPrefs(o.b.api, { mode });
  state = await tg.loadTelegram(o.b.api);
  const data = await ops.loadVault(o.b.api, o.vault);
  return { ...o, state, data };
}

/** A model that answers what it is told to, and keeps every request. */
export function stubModel(answer: (system: string, user: string) => string, calls: { system: string; user: string }[] = []): ModelCaller {
  return {
    provider: "anthropic",
    model: "stand-in",
    async complete(req) {
      const user = req.messages.map((m) => m.content).join("\n");
      calls.push({ system: req.system, user });
      return answer(req.system, user);
    },
  };
}

/** One pass of the open vault's work, with the given model. */
export async function work(o: Awaited<ReturnType<typeof linked>>, model: ModelCaller | null = null) {
  const data = await ops.loadVault(o.b.api, o.vault);
  const state = await tg.loadTelegram(o.b.api);
  const r = await tg.telegramOnce(o.b.api, o.vault, data, state, { model });
  await settled();
  return r;
}

export { self };
