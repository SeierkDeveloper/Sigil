// The fake Telegram Bot API, driven from the tests: people write and tap in it,
// the bot's answers are read back from it. Nothing here reaches Telegram.

import { expect, type Page } from "@playwright/test";
import { createHmac } from "node:crypto";
import { BASE_URL, TELEGRAM_API, TELEGRAM_SECRET, TELEGRAM_TEST_TOKEN } from "../playwright.config";
import { openTab } from "./helpers";

export interface FakeMessage {
  chat: string;
  id: number;
  from: "bot" | "user" | "owner";
  name: string;
  text: string;
  photo: boolean;
  buttons: { text: string; data?: string; url?: string; webApp?: string; inline?: string }[][];
  forceReply: boolean;
  deleted: boolean;
  business: string | null;
}

export interface Person {
  id: number;
  first_name: string;
  last_name?: string;
  username?: string;
}

async function fake<T = unknown>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(`${TELEGRAM_API}/__fake/${path}`, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return (await r.json()) as T;
}

/** The fake sends updates to the first node's webhook, with its secret, as Telegram does. */
export async function useWebhook(): Promise<void> {
  await fake("webhook", { url: `${BASE_URL}/api/telegram/webhook`, secret: TELEGRAM_SECRET });
}

export async function say(from: Person, text: string, opts: { chat?: number; group?: string; replyTo?: number; extra?: Record<string, unknown> } = {}): Promise<void> {
  await fake("message", { chat: opts.chat ?? from.id, from, text, group: opts.group, replyTo: opts.replyTo, extra: opts.extra });
}

export async function tap(chat: number, messageId: number, data: string, from: Person): Promise<void> {
  await fake("tap", { chat, messageId, data, from });
}

export async function update(u: Record<string, unknown>): Promise<void> {
  await fake("update", { update: u });
}

export async function state(): Promise<{ calls: { method: string; params: Record<string, unknown> }[]; chats: Record<string, FakeMessage[]> }> {
  return fake("state");
}

export async function messages(chat: number): Promise<FakeMessage[]> {
  return ((await state()).chats[String(chat)] ?? []).filter((m) => !m.deleted);
}

/** Waits for a message in a chat that matches (after a message id, when given), and returns it. */
export async function botSays(chat: number, match: RegExp | string, timeout = 30_000, after = 0): Promise<FakeMessage> {
  let found: FakeMessage | undefined;
  await expect
    .poll(
      async () => {
        found = [...(await messages(chat))].reverse().find((m) => m.id > after && m.from !== "user" && (typeof match === "string" ? m.text.includes(match) : match.test(m.text)));
        return !!found;
      },
      { timeout, intervals: [250, 500, 1000] },
    )
    .toBe(true);
  return found!;
}

export function signInitData(user: Person, startParam?: string): string {
  const fields: Record<string, string> = { auth_date: String(Math.floor(Date.now() / 1000)), query_id: "AAE2e", user: JSON.stringify({ id: user.id, first_name: user.first_name, username: user.username }) };
  if (startParam) fields.start_param = startParam;
  const secret = createHmac("sha256", "WebAppData").update(TELEGRAM_TEST_TOKEN).digest();
  const check = Object.keys(fields)
    .sort()
    .map((k) => `${k}=${fields[k]}`)
    .join("\n");
  const hash = createHmac("sha256", secret).update(check).digest("hex");
  return new URLSearchParams({ ...fields, hash }).toString();
}

/** The Mini App's address as Telegram opens it, with its signed launch data after #. */
export function miniAppUrl(user: Person, start?: string, platform = "ios"): string {
  const hash = new URLSearchParams({ tgWebAppData: signInitData(user, start), tgWebAppVersion: "8.0", tgWebAppPlatform: platform });
  return `/tg${start ? `?start=${encodeURIComponent(start)}` : ""}#${hash.toString()}`;
}

/** Links the open vault to a Telegram account: a one-time link from the Telegram tab, opened as /start in the bot. */
export async function linkTelegram(page: Page, owner: Person): Promise<void> {
  await openTab(page, "Telegram");
  await page.getByTestId("tg-link-start").click();
  const href = await page.getByRole("link", { name: /^Open @/ }).getAttribute("href");
  const code = /start=link_([A-Za-z0-9_-]+)/.exec(href ?? "")![1];
  await say(owner, `/start link_${code}`);
  await botSays(owner.id, /^<b>Linked\. This chat now belongs to your vault\.<\/b>/);
  await expect(page.getByRole("heading", { name: "How private the bot is" })).toBeVisible({ timeout: 20_000 });
}

export async function setMode(page: Page, mode: "Sealed" | "On your phone"): Promise<void> {
  await openTab(page, "Telegram");
  // The mode follows the server: the radio shows it once the server has it.
  await page.getByRole("radio", { name: new RegExp(`^${mode}`) }).click();
  await expect(page.locator(".tg-mode[data-active='true']")).toContainText(mode);
}
