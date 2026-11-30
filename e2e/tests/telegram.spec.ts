// The Telegram bot, end to end: a real node whose bot talks to the fake Bot API
// on this machine, real browsers for the vault and for the Mini App at phone
// size, and the real connector over MCP. Linking, the Mini App unlocked on a
// phone with the recovery phrase, talking to the self, sealed capture into the
// inbox, a step above the owner's limits approved from the bot, lockdown, an
// agent asking its owner, and a zero-knowledge proof shared from the bot.

import { expect, test, type Browser, type Page } from "@playwright/test";
import { connectApp, connectMcp, createWithWallet, fitsPhone, installWallet, mockModel, openTab, recordBodies, setUpModel, textOf, writeMemory } from "./helpers";
import { telegramExport } from "../../packages/core/test/fixtures/telegram";
import { botSays, linkTelegram, messages, miniAppUrl, say, setMode, state, tap, update, useWebhook, type Person } from "./telegramHelpers";

const CANARY = "CANARY-telegram-e2e-5k2";

let next = 610_000;
const person = (first: string): Person => ({ id: ++next, first_name: first, username: `${first.toLowerCase()}_e2e${next}` });

test.beforeEach(async () => {
  await useWebhook();
});

/** A phone, as the Mini App sees one: 375 pixels wide, touch. */
async function phone(browser: Browser) {
  const ctx = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  return { ctx, page: await ctx.newPage() };
}

async function unlockWithPhrase(page: Page, phrase: string) {
  await page.getByTestId("method-phrase").click();
  await page.getByLabel("Recovery phrase").fill(phrase);
  await page.getByRole("button", { name: "Unlock with phrase" }).click();
  await expect(page.getByRole("heading", { name: "Your vault", exact: true })).toBeVisible({ timeout: 30_000 });
}

test("the Mini App opens the vault on the phone, with the recovery phrase where a passkey may fail", async ({ page, context, browser }) => {
  const owner = person("Sam");
  await installWallet(context);
  const phrase = await createWithWallet(page);
  await linkTelegram(page, owner);
  await expect(page.locator(".tg-mode[data-active='true']")).toContainText("Sealed");

  const m = await phone(browser);
  await m.page.goto(miniAppUrl(owner));
  // The site's own header and footer give the screen to the vault.
  await expect(m.page.locator(".site-header")).toBeHidden();
  await expect(m.page.getByText(/Passkeys may not work inside Telegram on an iPhone or iPad: if yours does not open, use your recovery phrase/)).toBeVisible();
  await unlockWithPhrase(m.page, phrase);
  await expect(m.page.getByTestId("tg-panel")).toContainText("Opened from Telegram by Sam. Your vault is decrypted here on this phone; the server never holds its key. Mode: Sealed.");
  await fitsPhone(m.page, "Mini App");
  await openTab(m.page, "Telegram");
  await fitsPhone(m.page, "Telegram tab in the Mini App");
  await m.ctx.close();
});

test("talk to your self in the bot: answered from the whole vault in the owner's open vault, every sentence with its source", async ({ page, context }) => {
  const owner = person("Sam");
  await installWallet(context);
  await createWithWallet(page);
  await mockModel(context, (system) => {
    const n = /<memory n="(\d+)" title="Dentist"/.exec(system)?.[1];
    return n ? `Your dentist appointment is on 4 December at 9:30 [${n}].` : "NOTHING";
  });
  await setUpModel(page, { folders: ["Notes"] });
  await writeMemory(page, { title: "Dentist", body: "Dentist appointment on 4 December at 9:30." });
  await linkTelegram(page, owner);
  await setMode(page, "On your phone");
  // The vault stays open: it answers what the bot sealed.
  await say(owner, "when is the dentist?");
  const answer = await botSays(owner.id, /^Your dentist appointment is on 4 December at 9:30\. \[1\]/);
  expect(answer.text).toContain("Sources:\n1. Dentist");
  expect(answer.buttons[0][0]).toMatchObject({ text: "1. Dentist", webApp: expect.stringMatching(/\/tg\?start=m_/) });
});

test("the Telegram export is read on the device, and a message in the owner's chats gets a draft in their own words, sent with one tap", async ({ page, context }) => {
  // The export's owner and one of their contacts, with Telegram's own ids, so the imported chat is the same chat.
  const owner: Person = { id: 1001, first_name: "Sam", last_name: "Rivera", username: "sam_e2e_export" };
  const maya: Person = { id: 2002, first_name: "Maya", last_name: "Lind", username: "maya_e2e" };
  await installWallet(context);
  const wire = recordBodies(page);
  await createWithWallet(page);
  await openTab(page, "Import");
  // The source picker's own option: "Telegram" is also in the menu and on the dashboard.
  await page.locator("label.import-source", { has: page.getByTestId("import-telegram") }).click();
  await expect(page.getByTestId("import-telegram")).toBeChecked();
  await page.getByTestId("import-file").setInputFiles({ name: "result.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(telegramExport())) });
  await expect(page.getByText(/How you write is measured here from \d+ messages of your own/)).toBeVisible();
  await page.getByRole("button", { name: /^Import \d+ memories/ }).click();
  await expect(page.getByText(/How I write on Telegram/).first()).toBeVisible({ timeout: 30_000 });
  // Nothing of the chats left the browser in readable form.
  expect(wire.join("\n")).not.toContain("thanks for helping me move yesterday");

  await linkTelegram(page, owner);
  await setMode(page, "On your phone");
  await update({ business_connection: { id: "biz-e2e", user: { ...owner, is_bot: false }, user_chat_id: owner.id, date: 1, is_enabled: true, rights: { can_reply: true } } });
  await botSays(owner.id, /^Your business chats are connected/);
  await update({ business_message: { message_id: 901, business_connection_id: "biz-e2e", date: Math.floor(Date.now() / 1000), chat: { id: maya.id, type: "private", first_name: "Maya", last_name: "Lind" }, from: { ...maya, is_bot: false }, text: "thank you so much for yesterday!!" } });
  // No model key: the draft is one of the owner's own replies to thanks, in their habits.
  const draft = await botSays(owner.id, /^(anytime|no worries)$/, 30_000);
  const head = (await messages(owner.id)).find((m) => m.id === draft.id - 1)!;
  expect(head.text).toMatch(/^Who is this\?\nMaya Lind \(@maya_e2e\)\./);
  expect(head.text).toContain("You have talked on Telegram since");
  expect(draft.buttons[0].map((b) => b.text)).toEqual(["Send", "Edit", "Not now"]);
  await tap(owner.id, draft.id, draft.buttons[0][0].data!, owner);
  await expect.poll(async () => (await state()).calls.filter((c) => c.method === "sendMessage" && c.params.business_connection_id === "biz-e2e").map((c) => [c.params.chat_id, c.params.text])).toEqual([[String(maya.id), draft.text]]);
});

test("sealed capture: what the owner sends lands in the inbox, sealed, and leaves the chat", async ({ page, context }) => {
  const owner = person("Sam");
  await installWallet(context);
  await createWithWallet(page);
  await linkTelegram(page, owner);
  await say(owner, `parked on level 3, spot 41 ${CANARY}`);
  await botSays(owner.id, "Sealed into your inbox. Only your vault can open it.");
  expect((await messages(owner.id)).some((m) => m.text.includes(CANARY))).toBe(false);
  await openTab(page, "Inbox");
  await expect(page.getByText(`parked on level 3, spot 41 ${CANARY}`).first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(/from Telegram/).first()).toBeVisible();
  // The bot's state on the server holds no word of it: the fake's record is the only plain copy, as in Telegram itself.
  const calls = (await state()).calls.filter((c) => JSON.stringify(c.params).includes(CANARY));
  expect(calls.map((c) => c.method)).toEqual([]);
});

test("a step above the owner's limits waits; Approve in the bot opens the vault on the phone, where the owner says yes", async ({ page, context, browser, baseURL }) => {
  const owner = person("Sam");
  await installWallet(context);
  const phrase = await createWithWallet(page);
  const appKey = await connectApp(page, { name: "Claude Desktop", folders: ["Notes"] });
  await openTab(page, "Limits");
  const inbox = page.getByRole("form", { name: "Inbox and calendar" });
  await inbox.getByLabel(/Answer mail on its own/).check();
  await inbox.getByLabel("Senders", { exact: true }).fill("sam@example.org");
  await inbox.getByRole("button", { name: "Save the thresholds" }).click();
  await expect(inbox.getByText("Thresholds saved.")).toBeVisible();
  const apps = page.getByRole("region", { name: "Apps that ask first" });
  await apps.getByLabel("May act within your limits").click();
  await expect(apps.getByLabel("May act within your limits")).toBeChecked();
  await linkTelegram(page, owner);

  const mcp = await connectMcp(appKey, baseURL!);
  const held = textOf(await mcp.callTool({ name: "check_action", arguments: { area: "mail", action: "reply", who: "Robin <robin@else.example>", subject: "Partnership", text: "Could we talk next week?", next: "Sure, next week works." } }));
  expect(held).toContain("needs-approval");
  const stepId = /Step id: ([A-Za-z0-9_-]+)/.exec(held)![1];
  const ask = await botSays(owner.id, /asks before it acts: a step with mail is past your limits and waits for your yes/);
  const approve = ask.buttons[0].find((b) => b.text === "Approve")!;
  expect(ask.buttons[0].map((b) => b.text)).toEqual(["Approve", "Deny"]);
  expect(approve.webApp).toContain(`start=act_${stepId}_y`);

  const m = await phone(browser);
  await m.page.goto(miniAppUrl(owner, new URL(approve.webApp!).searchParams.get("start")!, "android"));
  await unlockWithPhrase(m.page, phrase);
  await expect(m.page.getByTestId("tg-panel")).toContainText("To approve it, read it below in Work and say yes there.");
  const card = m.page.getByTestId("act-card").filter({ hasText: "Partnership" });
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "Approve and send" }).click();
  await expect(m.page.getByTestId("act-card").filter({ hasText: "Partnership" })).toHaveCount(0);
  await fitsPhone(m.page, "Work in the Mini App");
  expect(textOf(await mcp.callTool({ name: "check_action", arguments: { id: stepId } }))).toContain("approved");
  await mcp.close();
  await m.ctx.close();
});

test("lockdown from the bot revokes every app, ends every session and freezes the self until the vault unfreezes it", async ({ page, context, baseURL }) => {
  const owner = person("Sam");
  await installWallet(context);
  await createWithWallet(page);
  const appKey = await connectApp(page, { name: "Cursor", folders: ["Notes"] });
  await linkTelegram(page, owner);
  const mcp = await connectMcp(appKey, baseURL!);
  expect(textOf(await mcp.callTool({ name: "list_folders", arguments: {} }))).toContain("Notes");
  await say(owner, "/lockdown");
  const confirm = await botSays(owner.id, /^<b>Lockdown revokes every app and agent key of your vault<\/b>/);
  await tap(owner.id, confirm.id, "lk:y", owner);
  const done = await botSays(owner.id, /^<b>Locked down at \d\d:\d\d UTC\.<\/b>/);
  expect(done.text).toContain("1 app and agent key revoked");
  expect(done.text).toContain("Your self is frozen and answers and acts on nothing");
  expect(textOf(await mcp.callTool({ name: "list_folders", arguments: {} }))).toContain("revoked");
  await mcp.close();
  // The session ended: the vault asks to sign in again, and only then can the owner unfreeze.
  await page.reload();
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByTestId("method-wallet").click();
  await expect(page.getByRole("heading", { name: "Your vault", exact: true })).toBeVisible();
  await openTab(page, "Telegram");
  await expect(page.getByText(/Your self is frozen since/)).toBeVisible();
  await page.getByTestId("tg-unfreeze").click();
  await expect(page.getByText(/Your self is frozen since/)).toHaveCount(0);
});

test("an agent asks its owner in Telegram over MCP, and gets the answer sealed to its own key", async ({ page, context, baseURL }) => {
  const owner = person("Sam");
  await installWallet(context);
  await createWithWallet(page);
  const appKey = await connectApp(page, { name: "Claude Code", folders: ["Notes"] });
  await linkTelegram(page, owner);
  const mcp = await connectMcp(appKey, baseURL!);
  const tools = (await mcp.listTools()).tools.map((t) => t.name);
  expect(tools).toContain("ask_owner");
  const asked = mcp.callTool({ name: "ask_owner", arguments: { question: `Ship the release to production now? ${CANARY}`, options: ["Yes", "Not yet"], wait_seconds: 40 } });
  const q = await botSays(owner.id, /asks you:\n\nShip the release to production now\?/);
  expect(q.buttons.map((r) => r[0].text)).toEqual(["Yes", "Not yet", "Answer in words"]);
  await tap(owner.id, q.id, q.buttons[1][0].data!, owner);
  expect(textOf(await asked)).toBe("The user answered in Telegram:\n\nNot yet");
  await mcp.close();
});

test("a zero-knowledge proof is shared from the bot into any chat and checked in another browser, with the value in nothing sent", async ({ page, context, browser }) => {
  const owner = person("Sam");
  await installWallet(context);
  await createWithWallet(page);
  await writeMemory(page, { title: "Salary", body: "Income: 87,350" });
  await openTab(page, "Proof");
  const prove = page.locator("#prove");
  await prove.getByRole("button", { name: "A number" }).click();
  await prove.getByLabel("Memory").selectOption({ label: "Salary" });
  await prove.getByLabel("Number").fill("50000");
  await prove.getByRole("button", { name: "Make the proof" }).click();
  const row = page.getByTestId("proof-row").filter({ hasText: "Income is at least 50,000" });
  await expect(row).toHaveAttribute("data-zk", "true", { timeout: 60_000 });
  await expect(row).toHaveAttribute("data-sealed", "true", { timeout: 30_000 });
  await row.getByRole("button", { name: "Make a share link" }).click();
  const link = (await row.getByTestId("proof-link").innerText()).trim();
  await linkTelegram(page, owner);

  await say(owner, "/prove");
  const list = await botSays(owner.id, /^Your shared proofs\./);
  expect(list.buttons[0][0]).toMatchObject({ text: "Share: Income is at least 50,000", inline: expect.stringMatching(/^proof /) });
  // Tapping Share opens Telegram's chat picker with the inline query; the bot answers it.
  await update({ inline_query: { id: "iq-e2e-1", from: { ...owner, is_bot: false }, query: list.buttons[0][0].inline!, offset: "" } });
  let article: { input_message_content: { message_text: string } } | undefined;
  await expect
    .poll(async () => {
      const call = (await state()).calls.filter((c) => c.method === "answerInlineQuery" && c.params.inline_query_id === "iq-e2e-1").pop();
      article = (call?.params.results as typeof article[] | undefined)?.[0];
      return !!article;
    })
    .toBe(true);
  const text = article!.input_message_content.message_text;
  expect(text).toBe(`Income is at least 50,000\n\nProved with Sigil. Check it here: ${link}`);
  expect(text).not.toMatch(/87[,.]?350/);

  const other = await browser.newContext();
  const visitor = await other.newPage();
  await visitor.goto(link);
  const result = visitor.getByTestId("document-result");
  await expect(result).toHaveAttribute("data-ok", "true", { timeout: 60_000 });
  await expect(result).toContainText("The zero-knowledge proof holds for this claim");
  await expect(visitor.locator("body")).not.toContainText("87,350");
  await other.close();
});
