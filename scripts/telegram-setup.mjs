#!/usr/bin/env node
// Sets the Sigil Telegram bot up once its token exists: the webhook (with its
// secret), the command list, the menu button that opens the Mini App, and the
// bot's descriptions, all through the Bot API. Run it once on the machine that
// has the token in its environment, after the site is deployed:
//
//   TELEGRAM_BOT_TOKEN=... TELEGRAM_WEBHOOK_SECRET=... SIGIL_ORIGIN=https://... npm run telegram:setup
//
//   TELEGRAM_BOT_TOKEN       the token @BotFather gave
//   TELEGRAM_WEBHOOK_SECRET  16 to 256 characters of A-Z a-z 0-9 _ -; the same value the server has
//   SIGIL_ORIGIN             the site's public address, https
//   TELEGRAM_MINIAPP_NAME    optional: the Mini App's short name from /newapp, for t.me/<bot>/<name> links
//   SIGIL_TELEGRAM_API       tests only: a stand-in for the Bot API on this machine
//
// It never prints the token or the secret. Some settings are made only in
// @BotFather; it lists them at the end.

import { pathToFileURL } from "node:url";

export const COMMANDS = [
  ["start", "Link your vault and see what this bot does"],
  ["ask", "Ask your self, answered from your whole vault"],
  ["catchup", "Catch me up on a group"],
  ["prove", "Share a proof of a fact without showing the data"],
  ["seal", "Seal an agreement from a chat"],
  ["meet", "Let two selves find a meeting time"],
  ["approve", "What waits for your yes"],
  ["routines", "Your routines"],
  ["lockdown", "Lock everything now"],
  ["log", "Your live read log"],
  ["verify", "Check the latest seal"],
  ["emergency", "Your medical card and its code"],
  ["here", "Tell your legacy plan you are still here"],
  ["groupmemory", "Keep a group's history in a shared memory"],
  ["node", "Your own node"],
  ["privacy", "What this bot can and cannot see"],
  ["help", "How to use this bot"],
].map(([command, description]) => ({ command, description }));

export const ALLOWED_UPDATES = [
  "message",
  "edited_message",
  "callback_query",
  "inline_query",
  "business_connection",
  "business_message",
  "edited_business_message",
  "deleted_business_messages",
  "my_chat_member",
];

export const DESCRIPTION =
  "Your AI self in Telegram. It drafts replies in your words from your own encrypted memory, answers from your whole vault with sources, keeps what you send sealed, and can lock everything with one command. The bot never holds your vault key. Your vault opens only on your phone or on a node you run yourself. Bot chats are not end-to-end encrypted, so send /privacy to see exactly what it can and cannot see.";

export const SHORT_DESCRIPTION = "Your AI self in Telegram. The bot never holds your vault key.";

export const INLINE_PLACEHOLDER = "Ask your self, or type proof";

const TOKEN = /^\d{5,15}:[A-Za-z0-9_-]{30,64}$/;
const SECRET = /^[A-Za-z0-9_-]{16,256}$/;
const LOCAL = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;

export class SetupError extends Error {}

/** Sets the bot up. Returns the bot's username. Every line it writes goes through log. */
export async function setup(env, log = (line) => console.log(line), opts = {}) {
  const fetcher = opts.fetch ?? ((url, init) => fetch(url, init));
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const token = (env.TELEGRAM_BOT_TOKEN ?? "").trim();
  const secret = (env.TELEGRAM_WEBHOOK_SECRET ?? "").trim();
  const origin = (env.SIGIL_ORIGIN ?? "").trim().replace(/\/$/, "");
  const testApi = (env.SIGIL_TELEGRAM_API ?? "").trim().replace(/\/$/, "");
  const api = LOCAL.test(testApi) ? testApi : "https://api.telegram.org";
  const local = api !== "https://api.telegram.org";
  const app = (env.TELEGRAM_MINIAPP_NAME ?? "").trim();

  if (!token) throw new SetupError("TELEGRAM_BOT_TOKEN is not set. Copy the token @BotFather gave into the environment of this command.");
  if (!TOKEN.test(token)) throw new SetupError("TELEGRAM_BOT_TOKEN does not look like a bot token (digits, a colon, then letters and digits).");
  if (!SECRET.test(secret)) throw new SetupError("TELEGRAM_WEBHOOK_SECRET must be 16 to 256 characters of letters, digits, _ and -, the same value the server has.");
  if (!origin) throw new SetupError("SIGIL_ORIGIN is not set. Use the site's public address, such as https://example.org.");
  if (!/^https:\/\/[^\s/]+$/.test(origin) && !(local && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin))) {
    throw new SetupError("SIGIL_ORIGIN must be an https address with no path: Telegram only sends updates and opens Mini Apps over https.");
  }
  if (app && !/^[A-Za-z0-9_]{3,30}$/.test(app)) throw new SetupError("TELEGRAM_MINIAPP_NAME is the Mini App's short name from /newapp: 3 to 30 letters, digits or _.");

  const mask = (text) => String(text).split(token).join("<token>").split(secret).join("<secret>");
  const say = (line) => log(mask(line));

  const call = async (method, params = {}) => {
    for (let attempt = 0; attempt < 5; attempt++) {
      let res;
      try {
        res = await fetcher(`${api}/bot${token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(params) });
      } catch {
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      let body = {};
      try {
        body = await res.json();
      } catch {
        body = {};
      }
      if (res.ok && body.ok) return body.result;
      const status = body.error_code ?? res.status;
      if (status === 429) {
        await sleep(Math.min(Math.max(Number(body.parameters?.retry_after) || 1, 1), 60) * 1000);
        continue;
      }
      if (status >= 500) {
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      throw new SetupError(mask(`Telegram refused ${method} (${status}): ${body.description ?? "no reason given"}`));
    }
    throw new SetupError(`Telegram did not answer ${method} after five tries. Try again in a while.`);
  };

  const me = await call("getMe");
  const username = String(me?.username ?? "");
  say(`Bot: @${username}`);
  if (!/bot$/i.test(username)) throw new SetupError(`The bot's username @${username} does not end in "bot". Check the token.`);

  const webhook = `${origin}/api/telegram/webhook`;
  await call("setWebhook", { url: webhook, secret_token: secret, allowed_updates: ALLOWED_UPDATES, drop_pending_updates: false, max_connections: 40 });
  say(`Webhook: ${webhook} (with the secret)`);
  await call("setMyCommands", { commands: COMMANDS });
  say(`Commands: ${COMMANDS.length} set`);
  await call("setChatMenuButton", { menu_button: { type: "web_app", text: "Open vault", web_app: { url: `${origin}/tg` } } });
  say(`Menu button: Open vault, ${origin}/tg`);
  await call("setMyDescription", { description: DESCRIPTION });
  await call("setMyShortDescription", { short_description: SHORT_DESCRIPTION });
  say("Descriptions: set");
  const info = await call("getWebhookInfo");
  say(`Telegram sends updates to: ${info?.url || "(nothing yet)"}`);
  if (info?.last_error_message) say(`Telegram's last delivery error: ${info.last_error_message}`);

  say("");
  say("Set on the server too: TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET (the same value) and TELEGRAM_BOT_USERNAME=" + username + (app ? `, TELEGRAM_MINIAPP_NAME=${app}` : "") + ".");
  say("");
  say("Still to do in @BotFather (the Bot API cannot set these):");
  say(`- /setinline, pick @${username}, placeholder: ${INLINE_PLACEHOLDER}`);
  say(`- Bot Settings, Business Mode: turn it on, so people with Telegram Premium can connect their chats`);
  say(`- /setprivacy, pick @${username}, Disable: so catch-up and group memory see group messages`);
  say(`- Optional: /newapp for a t.me/${username}/<name> link to the Mini App, with the URL ${origin}/tg; then set TELEGRAM_MINIAPP_NAME`);
  say("- /setdomain is not needed: the bot uses no Login Widget");
  return username;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  setup(process.env).catch((err) => {
    console.error(err instanceof SetupError ? err.message : `The setup failed: ${err?.message ?? err}`);
    process.exit(1);
  });
}
