// One memory, every AI, with the real extension loaded in a real browser.
// The AI sites are played by small pages served to the browser under their own
// addresses (nothing reaches the real sites): a message sent on "ChatGPT" is
// saved by itself, sealed, kept from the inbox into the ChatGPT folder, allowed
// for Claude in the vault, offered in a new chat on "Claude", accepted into the
// message box, and the read shows in the log with the site it was for.

import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";
import path from "node:path";
import { connectApp, createWithWallet, installWallet, openTab, ROOT } from "./helpers";

const CANARY = "CANARY-one-memory-e2e-91c4";
const EXTENSION = path.join(ROOT, "extension/dist");

/** A stand-in for chatgpt.com: the same marks on its turns and its message box, and an answer that arrives a moment later. */
const CHATGPT = `<!doctype html><html><head><meta charset="utf-8"><title>ChatGPT</title></head><body>
<main><div id="thread"></div>
<form><div contenteditable="true" class="ProseMirror" id="prompt-textarea" style="min-height:40px;border:1px solid #888;margin-top:400px"><p><br></p></div>
<button type="button" data-testid="send-button">Send</button></form><a id="new" href="#">New chat</a></main>
<script>
const box = document.getElementById("prompt-textarea"), thread = document.getElementById("thread");
function turn(role, cls, text) {
  const a = document.createElement("article"); a.dataset.turn = role;
  a.innerHTML = '<div data-message-author-role="' + role + '"><div class="' + cls + '"></div></div><button>Copy</button>';
  a.querySelector("." + cls).textContent = text; thread.append(a);
}
box.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || e.shiftKey) return;
  e.preventDefault();
  const text = box.innerText.trim(); if (!text) return;
  box.innerHTML = "<p><br></p>";
  turn("user", "whitespace-pre-wrap", text);
  if (location.pathname === "/") history.pushState({}, "", "/c/6763f0a1-9d2c-8001-b1a2");
  setTimeout(() => { turn("assistant", "markdown", "Noted. I will keep that in mind."); document.title = "Food - ChatGPT"; }, 500);
});
document.getElementById("new").addEventListener("click", (e) => { e.preventDefault(); thread.innerHTML = ""; history.pushState({}, "", "/"); document.title = "ChatGPT"; });
</script></body></html>`;

/** A stand-in for claude.ai/new: a greeting and the message box. */
const CLAUDE = `<!doctype html><html><head><meta charset="utf-8"><title>Claude</title></head><body>
<main><div style="margin-top:420px">Good evening</div>
<fieldset><div contenteditable="true" class="ProseMirror" data-testid="chat-input" role="textbox" style="min-height:60px;width:600px;border:1px solid #888;white-space:pre-wrap"></div>
<button type="button" aria-label="Send message">Send</button></fieldset></main></body></html>`;

async function unlock(page: Page) {
  await page.goto("/vault");
  await page.getByTestId("method-wallet").click();
  await expect(page.getByRole("heading", { name: "Your vault", exact: true })).toBeVisible();
}

test("a message on one AI is saved by itself and offered in a new chat on another, inside what the vault allows", async ({ baseURL }) => {
  test.setTimeout(240_000);
  let context: BrowserContext;
  try {
    context = await chromium.launchPersistentContext("", {
      channel: "chromium",
      headless: true,
      baseURL,
      viewport: { width: 1440, height: 900 },
      args: [`--disable-extensions-except=${EXTENSION}`, `--load-extension=${EXTENSION}`],
    });
  } catch (err) {
    test.skip(true, `This browser cannot load an unpacked extension: ${(err as Error).message.split("\n")[0]}`);
    return;
  }
  try {
    await context.route("https://chatgpt.com/**", (route) => route.fulfill({ contentType: "text/html", body: CHATGPT }));
    await context.route("https://claude.ai/**", (route) => route.fulfill({ contentType: "text/html", body: CLAUDE }));
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
    const extensionId = new URL(worker.url()).host;

    // A vault, and a key for the extension that may suggest and read Notes.
    await installWallet(context);
    const vault = context.pages()[0] ?? (await context.newPage());
    await createWithWallet(vault);
    const appKey = await connectApp(vault, { kind: "extension", name: "Browser extension", folders: ["Notes"], suggest: true });

    // Pair in the extension's own options; the box for automatic saving stays ticked.
    const options = await context.newPage();
    await options.goto(`chrome-extension://${extensionId}/options.html`);
    await options.getByLabel("Address of your Sigil site").fill(baseURL!);
    await options.getByLabel("App key").fill(appKey);
    await options.getByRole("button", { name: "Pair", exact: true }).click();
    await expect(options.locator("#note")).toContainText("Paired");
    await expect(options.getByLabel("What to save on ChatGPT")).toHaveValue("both");
    await expect(options.getByLabel("Offer memories in new chats on Claude")).toBeChecked();
    await expect(options.locator("#sites tr").nth(1).locator(".see")).toHaveText("Notes");

    // On ChatGPT: say something. No button is pressed anywhere.
    const chatgpt = await context.newPage();
    await chatgpt.goto("https://chatgpt.com/");
    await expect(chatgpt.locator("#sigil-auto")).toBeVisible();
    await chatgpt.locator("#prompt-textarea").click();
    await chatgpt.keyboard.type(`I am allergic to peanuts. ${CANARY}`);
    await chatgpt.keyboard.press("Enter");
    await expect(chatgpt.locator('[data-message-author-role="assistant"]')).toBeVisible();
    // The answer settles, then leaving the chat sends what was said.
    await chatgpt.waitForTimeout(9000);
    await chatgpt.locator("#new").click();

    // In the vault: it waits in the inbox under ChatGPT, sealed, and Keep all puts it in the ChatGPT folder.
    await expect(async () => {
      await unlock(vault);
      await expect(vault.getByRole("tab", { name: /Inbox/ })).toContainText("1", { timeout: 3000 });
    }).toPass({ timeout: 45_000 });
    await vault.getByRole("tab", { name: /Inbox/ }).click();
    const card = vault.getByTestId("proposal");
    await expect(card).toContainText("from the browser extension");
    await expect(card.getByLabel("Memory", { exact: true })).toHaveValue(`### You\n\nI am allergic to peanuts. ${CANARY}\n\n### ChatGPT\n\nNoted. I will keep that in mind.`);
    await vault.getByTestId("inbox-sites").getByRole("button", { name: /ChatGPT 1/ }).click();
    await vault.getByTestId("keep-all").getByRole("button", { name: "Keep all in the ChatGPT folder" }).click();
    await expect(vault.getByText("Nothing waiting")).toBeVisible();

    // Claude may see the ChatGPT folder and nothing else; ChatGPT keeps what the key held.
    await openTab(vault, "Apps");
    const row = vault.locator(".app-row").filter({ has: vault.locator(".list-row-title", { hasText: "Browser extension" }) });
    await row.getByRole("button", { name: "AIs and folders" }).click();
    const editor = row.getByTestId("site-editor");
    await editor.getByLabel("Claude may see ChatGPT").check();
    await editor.getByLabel("Claude may see Notes").uncheck();
    await editor.getByRole("button", { name: "Save what each AI may see" }).click();
    await expect(row.getByTestId("site-rules").locator('[data-site="claude"]')).toContainText("ChatGPT");
    await expect(row.getByTestId("site-rules").locator('[data-site="claude"]')).not.toContainText("Notes");

    // A new chat on Claude: the chip offers the memory; nothing is in the message box until Add is pressed.
    const claude = await context.newPage();
    await claude.goto("https://claude.ai/new");
    const chip = claude.locator("#sigil-context");
    await expect(chip).toBeVisible({ timeout: 20_000 });
    const box = claude.getByTestId("chat-input");
    await expect(box).toHaveText("");
    // The chip keeps its parts to itself (a closed shadow root), so the button is pressed where it is drawn: bottom left.
    const frame = (await chip.boundingBox())!;
    await claude.mouse.click(frame.x + 60, frame.y + frame.height - 24);
    await expect(box).toContainText("[From my Sigil memory]");
    await expect(box).toContainText(`I am allergic to peanuts. ${CANARY}`);
    await expect(box).toContainText("(ChatGPT)");

    // The read is in the log, with the site it was for.
    await unlock(vault);
    await openTab(vault, "Read log");
    await expect(vault.getByTestId("log-site").first()).toContainText("for a chat on Claude");
    await expect(vault.locator(".log-row").filter({ has: vault.getByTestId("log-site") }).first()).toContainText("Browser extension");
  } finally {
    await context.close();
  }
});
