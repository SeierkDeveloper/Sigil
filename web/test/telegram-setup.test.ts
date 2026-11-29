// The one script that sets the bot up once its token exists, run against the
// fake Bot API (no call leaves this process): the webhook with its secret, the
// seventeen commands, the menu button that opens the Mini App, the
// descriptions, and nothing secret in what it prints.

import { describe, expect, it } from "vitest";
import { FakeBotApi } from "../../e2e/telegram/fakeBotApi";
import { ALLOWED_UPDATES, COMMANDS, DESCRIPTION, SHORT_DESCRIPTION, setup } from "../../scripts/telegram-setup.mjs";

const TOKEN = "123456789:AAsetup-token-for-the-fake-bot-api-only";
const SECRET = "setup-webhook-secret-0123456789";
const ENV = { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_WEBHOOK_SECRET: SECRET, SIGIL_ORIGIN: "https://node.example" };

function run(env: Record<string, string>, fake = new FakeBotApi(TOKEN)) {
  const lines: string[] = [];
  const done = setup(env, (l) => lines.push(l), { fetch: fake.handle, sleep: async () => undefined });
  return { fake, lines, done };
}

describe("the setup script", () => {
  it("sets the webhook, the commands, the menu button and the descriptions, in that order", async () => {
    const { fake, lines, done } = run({ ...ENV, SIGIL_TELEGRAM_API: "http://127.0.0.1:9" });
    expect(await done).toBe("SigilTestBot");
    expect(fake.calls.map((c) => c.method)).toEqual(["getMe", "setWebhook", "setMyCommands", "setChatMenuButton", "setMyDescription", "setMyShortDescription", "getWebhookInfo"]);
    expect(fake.webhook).toEqual({ url: "https://node.example/api/telegram/webhook", secret: SECRET });
    expect(fake.callsOf("setWebhook")[0].params).toMatchObject({ allowed_updates: ALLOWED_UPDATES, max_connections: 40, drop_pending_updates: false });
    const commands = fake.callsOf("setMyCommands")[0].params.commands as { command: string; description: string }[];
    expect(commands.map((c) => c.command)).toEqual(["start", "ask", "catchup", "prove", "seal", "meet", "approve", "routines", "lockdown", "log", "verify", "emergency", "here", "groupmemory", "node", "privacy", "help"]);
    expect(commands).toEqual(COMMANDS);
    for (const c of commands) expect(c.description.length).toBeLessThanOrEqual(256);
    expect(fake.callsOf("setChatMenuButton")[0].params).toEqual({ menu_button: { type: "web_app", text: "Open vault", web_app: { url: "https://node.example/tg" } } });
    expect(DESCRIPTION.length).toBeLessThanOrEqual(512);
    expect(SHORT_DESCRIPTION.length).toBeLessThanOrEqual(120);
    expect(lines.join("\n")).toContain("Telegram sends updates to: https://node.example/api/telegram/webhook");
    expect(lines.join("\n")).toContain("/setinline");
    expect(lines.join("\n")).toContain("Business Mode");
    expect(lines.join("\n")).toContain("/setprivacy");
    // Never the token or the secret.
    expect(lines.join("\n")).not.toContain(TOKEN);
    expect(lines.join("\n")).not.toContain(SECRET);
  });

  it("waits and tries again when Telegram says too many requests", async () => {
    const fake = new FakeBotApi(TOKEN);
    fake.failures.push({ method: "setWebhook", status: 429, retryAfter: 2 }, { method: "setMyCommands", status: 502 });
    const { done } = run({ ...ENV, SIGIL_TELEGRAM_API: "http://127.0.0.1:9" }, fake);
    await done;
    expect(fake.callsOf("setWebhook")).toHaveLength(2);
    expect(fake.callsOf("setMyCommands")).toHaveLength(2);
  });

  it("refuses to run without a token, with a bad secret or on a plain http address", async () => {
    await expect(run({ ...ENV, TELEGRAM_BOT_TOKEN: "" }).done).rejects.toThrow(/TELEGRAM_BOT_TOKEN is not set/);
    await expect(run({ ...ENV, TELEGRAM_WEBHOOK_SECRET: "short" }).done).rejects.toThrow(/16 to 256 characters/);
    await expect(run({ ...ENV, TELEGRAM_WEBHOOK_SECRET: "has spaces in it and more" }).done).rejects.toThrow(/16 to 256 characters/);
    await expect(run({ ...ENV, SIGIL_ORIGIN: "http://node.example" }).done).rejects.toThrow(/must be an https address/);
    await expect(run({ ...ENV, SIGIL_ORIGIN: "https://node.example/vault" }).done).rejects.toThrow(/must be an https address/);
  });

  it("talks to Telegram itself unless the test address is on this machine, and refuses a wrong token there", async () => {
    const seen: string[] = [];
    const fake = new FakeBotApi(TOKEN);
    const lines: string[] = [];
    await setup({ ...ENV, SIGIL_TELEGRAM_API: "http://203.0.113.5:80" }, (l) => lines.push(l), { fetch: async (u, i) => (seen.push(u), fake.handle(u, i)), sleep: async () => undefined }).catch(() => undefined);
    expect(seen[0]).toMatch(/^https:\/\/api\.telegram\.org\/bot/);
    const wrong = new FakeBotApi("999:a-different-token-aaaaaaaaaaaaaaaaaaaaaaaa");
    await expect(run({ ...ENV, SIGIL_TELEGRAM_API: "http://127.0.0.1:9" }, wrong).done).rejects.toThrow(/Telegram refused getMe \(401\)/);
  });
});
