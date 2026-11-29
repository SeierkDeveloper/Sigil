// The first minute on /vault. A visitor asks Alex's vault and sees the answer,
// the memory it came from and the read-log entry, with no account. A holder
// sees their tier and what it unlocks after one signature, before any vault,
// and the vault made next carries the link. A new vault opens on bringing
// something in, with the recovery phrase offered inside it until it is saved.

import { expect, test } from "@playwright/test";
import { HOLDER_KEY } from "../playwright.config";
import { connectMcp, fitsPhone, installWallet, openTab, savePhrase, textOf } from "./helpers";

test("a visitor asks Alex's vault and sees the answer, its memory and the log entry, without signing up", async ({ page }) => {
  await page.goto("/vault");
  const alex = page.getByTestId("ready-self");
  await expect(alex).toContainText("Ask Alex's vault");
  // The sign-up stays right there, holder path first.
  await expect(page.locator("[data-testid^=method-]").first()).toHaveAttribute("data-testid", "method-holder");

  await alex.getByLabel("Your question for Alex's vault").fill("Is Alex allergic to anything?");
  await alex.getByRole("button", { name: "Ask", exact: true }).click();
  const answer = page.getByTestId("ready-answer");
  await expect(answer).toContainText("Alex is allergic to penicillin");
  await expect(page.getByTestId("ready-source")).toContainText("Allergic to penicillin");
  const entry = page.getByTestId("ready-log-entry");
  await expect(entry).toContainText("A visitor on this page");
  await expect(entry).toContainText("Allergic to penicillin");
  await expect(entry).toContainText(/0x[0-9a-f]{8}/);
  await expect(page.getByTestId("ready-seal")).toContainText("Joins the seal at");

  // The seals here close every few seconds: the entry's fingerprint is soon in one, with a proof.
  await expect(async () => {
    await entry.getByRole("button", { name: "Check the seal" }).click();
    await expect(page.getByTestId("ready-seal")).toContainText("Sealed, line", { timeout: 2_000 });
  }).toPass({ timeout: 30_000 });

  // A question it has nothing on reads nothing and logs nothing.
  await alex.getByLabel("Your question for Alex's vault").fill("What is the capital of Peru?");
  await alex.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(page.getByTestId("ready-none")).toContainText("nothing went into the log");

  // Still no account, and the way on is one button.
  expect(await (await page.request.get("/api/session")).json()).toEqual({ signedIn: false });
  await alex.getByRole("button", { name: "Is Alex allergic to anything?" }).click();
  await page.getByTestId("make-your-own").click();
  await expect(page.locator("#make-your-own")).toBeFocused();
  await fitsPhone(page, "Alex's vault with an answer");
});

test("a holder sees the tier after one signature, and the vault made next is linked", async ({ page, context }) => {
  const wallet = await installWallet(context, HOLDER_KEY);
  await page.goto("/vault");
  await page.getByTestId("method-holder").click();

  const preview = page.getByTestId("holder-preview");
  await expect(page.getByTestId("holder-tier")).toHaveText("Keeper");
  await expect(page.getByTestId("holder-balance")).toContainText("6,200,000");
  await expect(page.getByTestId("holder-perks")).toContainText("30 included AI answers a day");
  expect(wallet.signed).toHaveLength(1);
  expect(wallet.signed[0]).toContain("link this wallet to my vault as a holder");
  expect(await (await page.request.get("/api/session")).json()).toEqual({ signedIn: false });
  await fitsPhone(page, "The tier before the vault");

  await preview.getByTestId("make-with-wallet").click();
  await expect(page.getByRole("heading", { name: "Your vault", exact: true })).toBeVisible();
  // The vault key took the two signatures it always takes; the link took none more.
  expect(wallet.signed).toHaveLength(3);
  await expect(page.getByTestId("holder-welcome")).toContainText("linked as a Keeper");
  await openTab(page, "Holder");
  await expect(page.getByTestId("tier-keeper")).toHaveAttribute("data-on", "true");

  // The phrase was not a wall on the way in: it waits inside until it is saved.
  await expect(page.getByTestId("phrase-reminder")).toContainText("Save your recovery phrase");
  const phrase = await savePhrase(page);
  expect(phrase.split(" ")).toHaveLength(24);
  await page.reload();
  await page.getByTestId("method-wallet").click();
  await expect(page.getByRole("heading", { name: "Your vault", exact: true })).toBeVisible();
  await expect(page.getByTestId("phrase-reminder")).toHaveCount(0);
});

test("a new vault's first step brings something in, and a phrase not saved before a reload is made again", async ({ page, context, baseURL }) => {
  await installWallet(context);
  await page.goto("/vault");
  await page.getByTestId("method-holder").click();
  // Any wallet works: without the token the vault is the same.
  await expect(page.getByTestId("holder-tier")).toHaveText("No tier yet");
  await page.getByTestId("make-with-wallet").click();
  await expect(page.getByRole("heading", { name: "Your vault", exact: true })).toBeVisible();

  const first = page.getByTestId("guide-step-import");
  await expect(first).toHaveAttribute("data-current", "true");
  await expect(first.getByText("Import ChatGPT or Claude history")).toBeVisible();
  await expect(first.getByRole("button", { name: "Connect Claude, ChatGPT or Cursor" })).toBeVisible();
  await expect(page.getByTestId("guide-step-phrase")).toHaveCount(0);
  await expect(page.getByText("Your memories land here")).toBeVisible();
  await fitsPhone(page, "The first step inside a new vault");

  // One button to connect: the key and the exact file to paste.
  await first.getByRole("button", { name: "Connect Claude, ChatGPT or Cursor" }).click();
  await expect(page.getByTestId("guide-step-connect")).toHaveAttribute("data-current", "true");
  await page.getByRole("button", { name: "Make a key for Claude Desktop" }).click();
  const appKey = (await page.getByTestId("guide-app-key").innerText()).trim();
  const mcp = await connectMcp(appKey, baseURL!);
  try {
    expect(textOf(await mcp.callTool({ name: "list_folders", arguments: {} }))).toContain("Notes");
  } finally {
    await mcp.close();
  }

  // Reloaded before the phrase was saved: the phrase made with the vault is gone from the page, so a new one is made.
  await page.reload();
  await page.getByTestId("method-wallet").click();
  await expect(page.getByTestId("phrase-reminder-open")).toHaveText("Make my phrase");
  await savePhrase(page);
  await openTab(page, "Settings");
  await expect(page.locator(".settings .list-row-title")).toContainText(["Recovery phrase"]);
});
