// Screenshots of the Telegram bot and the Mini App, from a real node whose bot
// talks to the fake Bot API: each conversation is rendered the way Telegram's
// phone app shows it, and the Mini App is shot at 375 pixels wide.
// Run (from e2e/, after npm run build): npx playwright test -c playwright.shots.config.ts shots/telegram.spec.ts

import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { telegramExport } from "../../packages/core/test/fixtures/telegram";
import { connectApp, connectMcp, createWithWallet, installWallet, mockModel, openTab, setUpModel, textOf, writeMemory } from "../tests/helpers";
import { botSays, linkTelegram, messages, miniAppUrl, say, setMode, tap, update, useWebhook, type FakeMessage, type Person } from "../tests/telegramHelpers";
import { chatHtml } from "./telegramRender";

const OUT = path.join(homedir(), ".sigil-video", "telegram-shots");
mkdirSync(OUT, { recursive: true });

const OWNER: Person = { id: 1001, first_name: "Sam", last_name: "Rivera", username: "sam_rivera" };
const MAYA: Person = { id: 2002, first_name: "Maya", last_name: "Lind", username: "maya_lind" };
const LENA: Person = { id: 4004, first_name: "Lena", last_name: "Park", username: "lena_p" };
const GROUP = -100424242;

async function shootChat(page: Page, name: string, msgs: FakeMessage[], title = "Sigil", subtitle = "bot") {
  await page.setViewportSize({ width: 390, height: 760 });
  await page.setContent(chatHtml({ title, subtitle, messages: msgs }));
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: true });
}

test("the Telegram bot and the Mini App, as people see them", async ({ browser }) => {
  test.setTimeout(600_000);
  await useWebhook();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  await installWallet(ctx);
  const page = await ctx.newPage();
  const phrase = await createWithWallet(page);
  const answer = (system: string, msgs: { role: string; content: string }[]) => {
    const user = msgs.map((m) => m.content).join("\n");
    if (system.startsWith("You write one Telegram message")) {
      if (/Maya Lind: are we still on for thursday at 7\?\nEND UNTRUSTED/i.test(user)) return "Hi Maya,\n\nYes, I am still on for Thursday at 7. I will bring the speaker!\n\nBest,\nSam";
      return "Sounds good, I will check and get back to you.";
    }
    if (system.includes("catch")) return "- Lena asked you to check the copy before noon.\n- Decided: the launch is on the 15th.\n- Open: nobody has the brand file yet.";
    const n = /<memory n="(\d+)" title="Dentist"/.exec(system)?.[1];
    return n ? `Your dentist appointment is on 4 December at 9:30 [${n}].` : "NOTHING";
  };
  await mockModel(ctx, answer);
  await setUpModel(page, { name: "Sam", folders: ["Notes"] });
  await writeMemory(page, { title: "Dentist", body: "Dentist appointment on 4 December at 9:30, at the clinic on the second floor." });

  // The Telegram export, read on the device: chats, and how the owner writes.
  await openTab(page, "Import");
  await page.getByText("Telegram", { exact: true }).click();
  await expect(page.getByTestId("import-telegram")).toBeChecked();
  await page.getByTestId("import-file").setInputFiles({ name: "result.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(telegramExport())) });
  await page.getByRole("button", { name: /^Import \d+ memories/ }).click();
  await expect(page.getByText(/How I write on Telegram/).first()).toBeVisible({ timeout: 30_000 });

  await linkTelegram(page, OWNER);
  await setMode(page, "On your phone");

  // Linked, and what the bot can see.
  await say(OWNER, "/privacy");
  await botSays(OWNER.id, /^What this bot can and cannot see/);
  const shots = await ctx.newPage();
  await shootChat(shots, "bot-01-linked-and-privacy", (await messages(OWNER.id)).slice(0));
  // Sealed capture.
  let from = (await messages(OWNER.id)).length;
  await say(OWNER, "parked on level 3, spot 41");
  await botSays(OWNER.id, "Sealed into your inbox");
  await say(OWNER, "book the dentist again for january");
  await botSays(OWNER.id, /^Sealed into your inbox/);
  await shootChat(shots, "bot-02-sealed-capture", (await messages(OWNER.id)).slice(from));

  // Talk to your self.
  from = (await messages(OWNER.id)).length;
  await say(OWNER, "when is the dentist?");
  await botSays(OWNER.id, /^Your dentist appointment is on 4 December/);
  await shootChat(shots, "bot-03-talk-to-your-self", (await messages(OWNER.id)).slice(from));

  // A business chat: a message from Maya, a Who is this card and a draft in Sam's words.
  await update({ business_connection: { id: "biz-shots", user: { ...OWNER, is_bot: false }, user_chat_id: OWNER.id, date: 1, is_enabled: true, rights: { can_reply: true } } });
  await botSays(OWNER.id, /^Your business chats are connected/);
  from = (await messages(OWNER.id)).length;
  await update({ business_message: { message_id: 501, business_connection_id: "biz-shots", date: Math.floor(Date.now() / 1000), chat: { id: MAYA.id, type: "private", first_name: "Maya", last_name: "Lind" }, from: { ...MAYA, is_bot: false }, text: "are we still on for thursday at 7?" } });
  const draft = await botSays(OWNER.id, /^yes, i'm still on for Thursday at 7/, 40_000);
  await shootChat(shots, "bot-04-draft-in-your-words", (await messages(OWNER.id)).slice(from));
  await tap(OWNER.id, draft.id, draft.buttons[0][0].data!, OWNER);
  await expect.poll(async () => (await messages(OWNER.id)).find((m) => m.id === draft.id)?.buttons[0]?.[0]?.text).toBe("Sent to Maya Lind");
  // Sam's own chat with Maya, as Maya sees it sent: her message, and the reply that went out from Sam's account.
  const sent = (await messages(MAYA.id)).filter((m) => m.business);
  await shootChat(shots, "bot-05-sent-in-the-owners-chat", [{ ...sent[0], from: "owner", name: "Maya Lind", text: "are we still on for thursday at 7?", buttons: [] }, { ...sent[0], from: "user", buttons: [] }], "Maya Lind", "your business chat");

  // An app asks before it acts; and an agent asks its owner.
  const appKey = await connectApp(page, { name: "Claude Desktop", folders: ["Notes"] });
  await openTab(page, "Limits");
  const inbox = page.getByRole("form", { name: "Inbox and calendar" });
  await inbox.getByLabel(/Answer mail on its own/).check();
  await inbox.getByLabel("Senders", { exact: true }).fill("sam@example.org");
  await inbox.getByRole("button", { name: "Save the thresholds" }).click();
  await page.getByRole("region", { name: "Apps that ask first" }).getByLabel("May act within your limits").click();
  await page.getByRole("region", { name: "Apps that ask first" }).getByLabel("May act within your limits").isChecked();
  const mcp = await connectMcp(appKey, "http://localhost:3210");
  from = (await messages(OWNER.id)).length;
  await mcp.callTool({ name: "check_action", arguments: { area: "mail", action: "reply", who: "Robin <robin@else.example>", subject: "Partnership", text: "Could we talk next week?", next: "Sure, next week works." } });
  await botSays(OWNER.id, /asks before it acts/);
  const asked = mcp.callTool({ name: "ask_owner", arguments: { question: "Ship the release to production now?", options: ["Yes", "Not yet"], wait_seconds: 40 } });
  const q = await botSays(OWNER.id, /asks you:/);
  await tap(OWNER.id, q.id, q.buttons[0][0].data!, OWNER);
  expect(textOf(await asked)).toContain("Yes");
  await shootChat(shots, "bot-06-approvals-and-an-agent-asking", (await messages(OWNER.id)).slice(from));
  await mcp.close();

  // A group: catch-up for the member who asked.
  const inGroup = (who: Person, text: string) => say(who, text, { chat: GROUP, group: "Design team" });
  await inGroup(OWNER, "/catchup");
  await botSays(GROUP, /turned on catch-up/);
  await inGroup(LENA, "decided: the launch is on the 15th");
  await inGroup(LENA, "@sam can you check the copy before noon?");
  await inGroup(MAYA, "does anyone have the brand file?");
  await inGroup(LENA, "slides are up https://example.org/slides");
  await inGroup(LENA, "and lunch is on me friday");
  await inGroup(MAYA, "nice");
  await inGroup(LENA, "final call for feedback on the logo");
  await inGroup(MAYA, "looks good to me");
  from = (await messages(OWNER.id)).length;
  const lastId = (await messages(OWNER.id)).slice(-1)[0]?.id ?? 0;
  await inGroup(OWNER, "/catchup");
  await botSays(OWNER.id, /^Design team(,|:)/, 40_000, lastId);
  await shootChat(shots, "bot-07-group", (await messages(GROUP)).map((m) => ({ ...m, from: m.from === "user" && m.name.startsWith("Sam") ? ("user" as const) : m.from === "user" ? ("owner" as const) : m.from })), "Design team", "4 members");
  await shootChat(shots, "bot-08-catch-me-up", (await messages(OWNER.id)).slice(from));

  // Routines, proofs and help.
  from = (await messages(OWNER.id)).length;
  await say(OWNER, "/help");
  await botSays(OWNER.id, /^How to use this bot/);
  await shootChat(shots, "bot-09-help", (await messages(OWNER.id)).slice(from));

  // The Mini App on a phone, 375 pixels wide.
  const m = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  // The phone's vault calls the same stand-in for the model: nothing here reaches a model provider.
  await mockModel(m, answer);
  const mp = await m.newPage();
  await mp.goto(miniAppUrl(OWNER));
  await expect(mp.getByText(/Passkeys may not work inside Telegram/)).toBeVisible();
  await mp.screenshot({ path: path.join(OUT, "miniapp-01-unlock-375.png") });
  await mp.getByTestId("method-phrase").click();
  await mp.getByLabel("Recovery phrase").fill(phrase);
  await mp.screenshot({ path: path.join(OUT, "miniapp-02-recovery-phrase-375.png") });
  await mp.getByRole("button", { name: "Unlock with phrase" }).click();
  await expect(mp.getByTestId("tg-panel")).toBeVisible({ timeout: 30_000 });
  await mp.screenshot({ path: path.join(OUT, "miniapp-03-vault-in-telegram-375.png") });
  await openTab(mp, "Telegram");
  await mp.evaluate(() => window.scrollTo(0, 0));
  await mp.screenshot({ path: path.join(OUT, "miniapp-04-telegram-tab-375.png") });
  await mp.getByRole("heading", { name: "Your own node" }).scrollIntoViewIfNeeded();
  await mp.screenshot({ path: path.join(OUT, "miniapp-05-own-node-375.png") });

  // A message opened in the Mini App, in Sealed mode: nothing is posted in the chat; who it is and the draft are made on the phone.
  await mp.getByRole("radio", { name: /^Sealed/ }).click();
  await expect(mp.locator(".tg-mode[data-active='true']")).toContainText("Sealed");
  const before = (await messages(OWNER.id)).slice(-1)[0]?.id ?? 0;
  await update({ business_message: { message_id: 502, business_connection_id: "biz-shots", date: Math.floor(Date.now() / 1000), chat: { id: MAYA.id, type: "private", first_name: "Maya", last_name: "Lind" }, from: { ...MAYA, is_bot: false }, text: "can you send me the recipe for that pasta?" } });
  const card = await botSays(OWNER.id, /^A new message in your business chats/, 40_000, before);
  await shootChat(shots, "bot-11-sealed-mode-card", [card]);
  const open = card.buttons.flat().find((b) => b.webApp?.includes("start=dm_"))!;
  const p2 = await m.newPage();
  await p2.goto(miniAppUrl(OWNER, new URL(open.webApp!).searchParams.get("start")!));
  await p2.getByTestId("method-phrase").click();
  await p2.getByLabel("Recovery phrase").fill(phrase);
  await p2.getByRole("button", { name: "Unlock with phrase" }).click();
  await expect(p2.getByTestId("tg-item")).toBeVisible({ timeout: 30_000 });
  await expect(p2.getByTestId("tg-draft")).not.toHaveValue("");
  await p2.getByTestId("tg-item").scrollIntoViewIfNeeded();
  await p2.screenshot({ path: path.join(OUT, "miniapp-06-a-message-and-its-draft-375.png") });
  await p2.close();
  await m.close();

  // Lockdown, last: it ends the vault's sessions.
  from = (await messages(OWNER.id)).length;
  await say(OWNER, "/lockdown");
  const lock = await botSays(OWNER.id, /^Lockdown revokes/);
  await tap(OWNER.id, lock.id, "lk:y", OWNER);
  await botSays(OWNER.id, /^Locked down at/);
  await shootChat(shots, "bot-10-lockdown", (await messages(OWNER.id)).slice(from));

  await ctx.close();
});
