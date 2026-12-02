// Sign in with Sigil end to end: a web app on another origin opens the vault's
// consent window, the owner unlocks and allows one folder, and the app reads it,
// decrypting in its own page. The app shows up under Apps and in the read log.

import { expect, test } from "@playwright/test";
import type { Server } from "node:http";
import { createWithWallet, installWallet, writeMemory, openTab } from "./helpers";

// Its own port: 3210-3212 are the test nodes and 3214 the fake Telegram Bot API (see playwright.config.ts).
const EXAMPLE_PORT = 3213;
let example: Server;

test.beforeAll(async () => {
  const { startExample } = await import("../../examples/hello-sigil/serve.mjs");
  example = await startExample(EXAMPLE_PORT);
});
test.afterAll(async () => {
  await new Promise((r) => example?.close(r));
});

test("a web app asks, the owner allows one folder, the app reads it", async ({ page, context, baseURL }) => {
  await installWallet(context);
  await createWithWallet(page);
  await writeMemory(page, { title: "Launch plan", body: "Ship on a Tuesday." });

  const app = await context.newPage();
  await app.goto(`http://127.0.0.1:${EXAMPLE_PORT}/`);
  await app.getByLabel("Address of your Sigil site").fill(baseURL!);
  const [popup] = await Promise.all([app.waitForEvent("popup"), app.getByRole("button", { name: "Sign in with Sigil" }).click()]);

  // The consent window: unlock, then choose.
  await popup.getByTestId("method-wallet").click();
  await expect(popup.getByRole("heading", { name: "Hello Sigil asks to read your vault" })).toBeVisible();
  await expect(popup.locator(".consent-origin")).toContainText(`http://127.0.0.1:${EXAMPLE_PORT}`);
  await expect(popup.getByRole("button", { name: "Allow" })).toBeDisabled();
  await popup.getByLabel("Notes", { exact: true }).check();
  await popup.getByRole("button", { name: "Allow reading Notes" }).click();
  await popup.waitForEvent("close");

  // The app reads what it was given.
  await expect(app.locator("#who")).toContainText(`Connected to the vault at ${baseURL}`);
  await expect(app.locator("#folders")).toContainText("Notes (1)");
  await app.getByLabel("Search them").fill("tuesday");
  await app.getByRole("button", { name: "Launch plan" }).click();
  await expect(app.locator("#memory")).toContainText("Ship on a Tuesday.");

  // The vault lists it as a web app, and its reads are on the record.
  await page.reload();
  await page.getByTestId("method-wallet").click();
  await openTab(page, "Apps");
  await expect(page.locator(".app-row", { hasText: `Hello Sigil (127.0.0.1:${EXAMPLE_PORT})` })).toContainText("Web app");
  await openTab(page, "Read log");
  await expect(page.locator(".log-row", { hasText: 'Read "Launch plan"' })).toContainText("Hello Sigil");

  // Revoke it, and the app's next read fails.
  await openTab(page, "Apps");
  const row = page.locator(".app-row", { hasText: "Hello Sigil" });
  await row.getByRole("button", { name: "Revoke" }).click();
  await page.getByRole("button", { name: "Revoke access" }).click();
  await app.reload();
  await expect(app.locator("#status")).toContainText("revoked");
});

test("a denied request hands nothing over", async ({ page, context, baseURL }) => {
  await installWallet(context);
  await createWithWallet(page);
  const app = await context.newPage();
  await app.goto(`http://127.0.0.1:${EXAMPLE_PORT}/`);
  await app.getByLabel("Address of your Sigil site").fill(baseURL!);
  const [popup] = await Promise.all([app.waitForEvent("popup"), app.getByRole("button", { name: "Sign in with Sigil" }).click()]);
  await popup.getByTestId("method-wallet").click();
  await popup.getByRole("button", { name: "Deny" }).click();
  await expect(app.locator("#status")).toContainText("did not allow access");
  await page.reload();
  await page.getByTestId("method-wallet").click();
  await openTab(page, "Apps");
  await expect(page.getByText("No apps connected yet")).toBeVisible();
});

test("a web app asks for a memory of its own, remembers in it, and the owner sees and revokes it", async ({ page, context, baseURL }) => {
  await installWallet(context);
  await createWithWallet(page);

  const app = await context.newPage();
  await app.goto(`http://127.0.0.1:${EXAMPLE_PORT}/`);
  await app.getByLabel("Address of your Sigil site").fill(baseURL!);
  await app.getByLabel("Also ask for a memory of its own").check();
  const [popup] = await Promise.all([app.waitForEvent("popup"), app.getByRole("button", { name: "Sign in with Sigil" }).click()]);

  // The consent window asks for a memory, on by default, and needs no folder ticked.
  await popup.getByTestId("method-wallet").click();
  await expect(popup.getByRole("heading", { name: "Hello Sigil asks to remember you" })).toBeVisible();
  await expect(popup.getByTestId("consent-memory").getByRole("checkbox")).toBeChecked();
  await popup.getByRole("button", { name: "Allow a memory of its own" }).click();
  await popup.waitForEvent("close");

  // The app remembers, and recalls it from the vault.
  await expect(app.locator("#own")).toBeVisible();
  await app.getByLabel("Remember something").fill("Prefers short answers in the morning.");
  await app.getByRole("button", { name: "Remember" }).click();
  await expect(app.locator("#remembered")).toContainText("Prefers short answers in the morning.");

  // The owner sees it under Agents, the memory in its folder, and the write on the record.
  await page.reload();
  await page.getByTestId("method-wallet").click();
  await openTab(page, "Agents");
  const row = page.locator(".agent-row", { hasText: `Hello Sigil (127.0.0.1:${EXAMPLE_PORT})` });
  await expect(row).toBeVisible();
  await openTab(page, "Read log");
  await expect(page.locator(".log-row", { hasText: 'Remembered "Prefers short answers in the morning."' })).toBeVisible();

  // Revoked, the app's next call fails.
  await openTab(page, "Agents");
  await row.getByRole("button", { name: "Revoke" }).click();
  await row.getByRole("button", { name: "Revoke" }).click();
  await app.reload();
  await expect(app.locator("#status")).toContainText("revoked");
});
