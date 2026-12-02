// Sharing an app's privacy score, in a real browser with the real connector
// over MCP. The test node seals every four seconds. The owner shares Cursor's
// score from the Apps tab; once its hour is sealed it shows on App scores,
// anyone checks its proof on the verify page, a changed score fails, an agent
// reads the same picture with app_scores, and once the owner withdraws it the
// picture is empty again and the old proof no longer checks.

import { expect, test } from "@playwright/test";
import { connectApp, connectMcp, createWithWallet, fitsPhone, installWallet, openTab, textOf, writeMemory } from "./helpers";

test("an owner shares an app's privacy score as a proof, it adds up on App scores, and it can be withdrawn", async ({ page, context, browser, baseURL }) => {
  test.setTimeout(180_000);
  await installWallet(context);
  await createWithWallet(page);
  await writeMemory(page, { title: "Trip CANARY-trip", body: "Rome in May." });
  await writeMemory(page, { title: "Garden", body: "Plant tomatoes." });
  const appKey = await connectApp(page, { name: "Cursor at work", kind: "cursor", folders: ["Notes"] });

  const mcp = await connectMcp(appKey, baseURL!);
  const found = textOf(await mcp.callTool({ name: "search_memories", arguments: { query: "trip" } }));
  const id = /id: ([A-Za-z0-9_-]+)/.exec(found)![1];
  expect(textOf(await mcp.callTool({ name: "read_memory", arguments: { id } }))).toContain("Rome in May.");

  // ---- the owner shares it from the app's score
  await openTab(page, "Memories");
  await openTab(page, "Apps");
  const score = page.getByTestId("privacy-score");
  await expect(score).toContainText("Privacy score 79");
  await score.getByRole("button", { name: /Privacy score/ }).click();
  const share = score.getByTestId("score-share");
  await expect(share).toContainText("Others see Cursor, the score and the points each part took away");
  await expect(share.getByLabel(/Sign with my vault's own key/)).not.toBeChecked();
  await share.getByRole("button", { name: "Share this score" }).click();
  await expect(share.getByTestId("score-shared")).toContainText("You shared a score of 79 for Cursor");
  await expect(share).toHaveAttribute("data-shared", "true");

  // ---- once its hour is sealed it counts on App scores
  const visitorCtx = await browser.newContext();
  const visitor = await visitorCtx.newPage();
  await expect(async () => {
    await visitor.goto("/scores");
    await expect(visitor.getByTestId("app-score")).toHaveCount(1, { timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  const card = visitor.getByTestId("app-score");
  await expect(card).toHaveAttribute("data-app", "cursor");
  await expect(card.getByRole("heading", { name: "Cursor" })).toBeVisible();
  await expect(card.getByTestId("app-score-median")).toHaveText("79");
  await expect(card).toContainText("Regular reader, the middle score of 1 owner");
  await expect(visitor.locator("h1")).toHaveText("How apps read, from owners who shared");
  await fitsPhone(visitor, "App scores, one app");

  // The public picture names no memory, folder or vault.
  const picture = await (await visitor.request.get("/api/scores")).text();
  expect(picture).not.toContain("CANARY-trip");
  expect(picture).not.toContain("Notes");
  expect(picture).not.toContain("Cursor at work");

  // ---- anyone checks its proof on the verify page
  await card.locator("summary").click();
  await card.getByTestId("app-score-proof").click();
  await expect(visitor).toHaveURL(/\/verify\?proof=/);
  const result = visitor.getByTestId("document-result");
  await expect(result).toHaveAttribute("data-ok", "true", { timeout: 30_000 });
  await expect(result).toContainText("A shared privacy score");
  await expect(result.getByTestId("document-headline")).toHaveText("One owner's privacy score for Cursor: 79 of 100, regular reader");
  await expect(result).toContainText("This site counts it: it checked the score against the vault's sealed read log");
  await expect(result.getByTestId("document-parts")).toContainText("The read log: which memories were read, and when");
  await expect(result.getByTestId("document-parts")).toContainText("Who the owner is");
  const proofId = new URL(visitor.url()).searchParams.get("proof")!;
  const proofText = await (await visitor.request.get(`/api/proofs/${proofId}`)).text();
  expect(proofText).not.toContain("CANARY-trip");

  // A score changed after signing does not pass.
  const forged = JSON.parse(proofText) as { statement: { claim: { score: number; level: string; parts: Record<string, number> } } };
  forged.statement.claim = { ...forged.statement.claim, score: 100, level: "light", parts: { reads: 0, folders: 0, protected: 0, often: 0, writes: 0 } };
  const checker = visitor.locator(".document-checker");
  await checker.getByLabel("Or its text").fill(JSON.stringify(forged));
  await checker.getByRole("button", { name: "Check it" }).click();
  await expect(result).toHaveAttribute("data-ok", "false");
  await expect(result).toContainText("The statement is not signed by the key it names");

  // ---- an agent reads the same picture
  const told = textOf(await mcp.callTool({ name: "app_scores", arguments: { app: "cursor" } }));
  expect(told).toContain("- Cursor (id cursor): middle score 79 of 100, a regular reader, from 1 owner");
  expect(told).toContain(`/verify?proof=${proofId}`);
  await mcp.close();

  // ---- the owner withdraws it under Proof
  await openTab(page, "Proof");
  const row = page.getByTestId("shared-score-row");
  await expect(row).toContainText("Cursor: 79 of 100, regular reader");
  await expect(row).toContainText("Counts on App scores");
  await row.getByRole("button", { name: "Withdraw" }).click();
  await expect(row).toHaveAttribute("data-state", "withdrawn");
  await expect(row).toContainText("It no longer counts");

  await visitor.goto("/scores");
  await expect(visitor.getByTestId("app-scores-empty")).toContainText("No owner has shared a score yet");
  expect((await visitor.request.get(`/api/proofs/${proofId}`)).status()).toBe(404);
  await visitor.goto("/verify#proof");
  await checker.getByLabel("Or its text").fill(proofText);
  await checker.getByRole("button", { name: "Check it" }).click();
  await expect(result).toHaveAttribute("data-ok", "false", { timeout: 30_000 });
  await expect(result).toContainText("Its owner withdrew it on");

  await visitorCtx.close();
});
