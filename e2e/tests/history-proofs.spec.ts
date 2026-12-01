// Sealed history without the first hour, in a real browser with the real
// connector over MCP. The test node seals every four seconds; two and a half
// years of presence, signed by the vault's own key in this test (it holds the
// wallet the vault opens with), are written into past periods through the
// test-only route. The owner proves how far back the history goes from the
// Proof tab; an app asks over MCP how far back it goes and whether it was kept
// without a long gap; the owner answers both in the browser, the app gets the
// answers checked, and someone with no vault checks one on the verify page.
// No answer holds the first sealed hour, and one replayed for another request
// fails.

import { expect, request, test } from "@playwright/test";
import { generatePrivateKey } from "viem/accounts";
import { signPresence, unwrapVaultKey, VaultClient, vaultSigningKey, walletKeyMessage, walletKeys, type HistoryDisclosure } from "@sigil/core";
import { connectApp, connectMcp, createWithWallet, fitsPhone, installWallet, openTab, textOf } from "./helpers";

const PURPOSE = "Members who have kept their vault for two years";

test("an app asks for a proof of sealed history over MCP, the owner answers with a few sealed hours and never the first", async ({ page, context, browser, baseURL }) => {
  test.setTimeout(240_000);
  const wallet = await installWallet(context, generatePrivateKey());
  await createWithWallet(page);

  // ---- two and a half years of presence, about every five days, signed by this vault's key
  const api = await request.newContext({ baseURL, extraHTTPHeaders: { origin: baseURL! } });
  const keys = await walletKeys(wallet.address, await wallet.signMessage({ message: walletKeyMessage(wallet.address) }));
  const login = await api.post("/api/auth/wallet/login", { data: { address: wallet.address, authToken: keys.authToken } });
  expect(login.ok()).toBe(true);
  const signing = await vaultSigningKey(await unwrapVaultKey(keys.kek, ((await login.json()) as { keyslot: { wrappedKey: string } }).keyslot.wrappedKey, "wallet"));
  const task = (await (await api.get("/api/presence")).json()) as { origin: string; periodSeconds: number; signingKey: string };
  expect(task.signingKey).toBe(signing.publicKey);
  const items = [];
  for (let ago = 900; ago >= 2; ago -= 5) {
    const hour = Math.floor((Date.now() - ago * 86_400_000) / 1000 / task.periodSeconds);
    items.push({ hour, sig: signPresence(signing, task.origin, hour, task.periodSeconds) });
  }
  const filled = await api.post("/api/dev/presence", { data: { items } });
  expect(await filled.json()).toEqual({ recorded: items.length });
  const firstSig = items[0].sig;

  // ---- the app asks, with the connector
  const appKey = await connectApp(page, { name: "Claude", folders: ["Notes"] });
  const mcp = await connectMcp(appKey, baseURL!);
  const idOf = (text: string) => /Request id: ([A-Za-z0-9_-]+)/.exec(text)![1];
  const asked = textOf(await mcp.callTool({ name: "request_proof", arguments: { kind: "history", amount: 2, unit: "years", purpose: PURPOSE } }));
  expect(asked).toContain(`under Proof: "Does the owner's vault have sealed history going back at least 2 years?"`);
  const historyId = idOf(asked);
  const continuityId = idOf(textOf(await mcp.callTool({ name: "request_proof", arguments: { kind: "continuity", months: 24, active_months: 20, max_gap_days: 45, purpose: "One account per person" } })));

  // ---- the owner proves it themselves first, from the Proof tab
  await page.reload();
  await page.getByTestId("method-wallet").click();
  await expect(page.getByRole("heading", { name: "Your vault", exact: true })).toBeVisible();
  await openTab(page, "Proof");
  await page.getByRole("button", { name: "History length" }).click();
  await expect(page.getByLabel("At least", { exact: true })).toHaveValue("2");
  await expect(page.getByLabel("Counted in")).toHaveValue("years");
  const preview = page.getByTestId("prove-preview");
  await expect(preview).toContainText("Sealed history going back at least 2 years");
  await expect(preview).toContainText("the latest such hour, not the first");
  await expect(preview).toContainText("The first sealed hour, and how far back the history goes");
  await page.getByRole("button", { name: "Make the proof" }).click();
  const own = page.locator('[data-testid="proof-row"][data-history="true"]');
  await expect(own).toHaveCount(1);
  await expect(own).toContainText("Sealed history going back at least 2 years");
  await expect(own).toHaveAttribute("data-sealed", "true", { timeout: 30_000 });

  await page.getByRole("button", { name: "A continuous life" }).click();
  await expect(page.getByLabel("Kept for at least, in months")).toHaveValue("24");
  await expect(preview).toContainText("Kept for at least 24 months: active in at least 20 months, never more than 45 days without a sealed hour");
  await fitsPhone(page, "Proof, a continuous life");

  // ---- the app's two questions, answered from the sealed history with no memory to pick
  const historyCard = page.getByTestId("proof-request").filter({ hasText: "sealed history going back at least 2 years" });
  await expect(historyCard).toContainText("Claude asks");
  await expect(historyCard.getByTestId("request-history")).toContainText("Answered from your sealed history");
  await expect(historyCard.getByTestId("request-preview")).toContainText("Sealed history going back at least 2 years");
  await expect(historyCard.getByLabel("Memory")).toHaveCount(0);
  await historyCard.getByRole("button", { name: "Answer with a proof" }).click();
  await expect(page.locator('[data-testid="proof-request-done"][data-state="answered"]')).toHaveCount(1, { timeout: 30_000 });
  const keptCard = page.getByTestId("proof-request").filter({ hasText: "at least 24 months" });
  await expect(keptCard.getByTestId("request-preview")).toContainText("never more than 45 days without a sealed hour");
  await keptCard.getByRole("button", { name: "Answer with a proof" }).click();
  await expect(page.locator('[data-testid="proof-request-done"][data-state="answered"]')).toHaveCount(2, { timeout: 30_000 });
  await expect(page.locator('[data-testid="proof-row"][data-history="true"]')).toHaveCount(3);

  // ---- the app gets both answers, checked on its side once their hour is sealed
  const answerOf = async (id: string) => {
    let text = "";
    await expect(async () => {
      text = textOf(await mcp.callTool({ name: "request_proof", arguments: { id } }));
      expect(text).toContain("Its seal was checked against the roots the site publishes.");
    }).toPass({ timeout: 60_000, intervals: [2000] });
    return text;
  };
  const historyAnswer = await answerOf(historyId);
  expect(historyAnswer).toContain(`The user answered "Does the owner's vault have sealed history going back at least 2 years?" with a proof: Sealed history going back at least 2 years.`);
  expect(historyAnswer).toContain("It does not show the first sealed hour, the other hours, or anything in the vault.");
  expect(historyAnswer).toContain("This is not a zero-knowledge proof");
  expect(historyAnswer).not.toContain(firstSig);
  const proofText = historyAnswer.split("/verify):\n")[1];
  const proof = JSON.parse(proofText) as HistoryDisclosure;
  expect(proof.version).toBe(3);
  expect(proof.statement.request).toMatchObject({ id: historyId, appName: "Claude", purpose: PURPOSE });
  const keptAnswer = await answerOf(continuityId);
  expect(keptAnswer).toContain("with a proof: Kept for at least 24 months: active in at least 20 months, never more than 45 days without a sealed hour.");
  const kept = JSON.parse(keptAnswer.split("/verify):\n")[1]) as HistoryDisclosure;
  const witnesses = kept.statement.claim.kind === "continuity" ? kept.statement.claim.witnesses : [];
  expect(witnesses.length).toBeGreaterThanOrEqual(20);
  expect(witnesses.length).toBeLessThan(items.length / 3);
  expect(keptAnswer).not.toContain(firstSig);

  // ---- anyone checks it on the verify page: what it shows, the question, who asked
  const visitorCtx = await browser.newContext();
  const visitor = await visitorCtx.newPage();
  await visitor.goto("/verify#proof");
  const checker = visitor.locator(".document-checker");
  await checker.getByLabel("Or its text").fill(proofText);
  await checker.getByRole("button", { name: "Check it" }).click();
  const result = visitor.getByTestId("document-result");
  await expect(result).toHaveAttribute("data-ok", "true", { timeout: 30_000 });
  await expect(result).toContainText("A proof of sealed history");
  await expect(result.getByTestId("document-headline")).toContainText("Sealed history going back at least 2 years");
  await expect(result).toContainText("The first sealed hour is not shown.");
  await expect(result.getByTestId("document-parts")).toContainText("The first sealed hour, and how far back the history goes");
  const req = result.getByTestId("document-request");
  await expect(req).toContainText("Does the owner's vault have sealed history going back at least 2 years?");
  await expect(req).toContainText("Claude");
  await expect(req).toContainText("A proof from sealed history. Only the hours listed were shown, never the first");
  await fitsPhone(visitor, "Verify page, a proof of sealed history");

  // A changed hour does not pass.
  const forged = JSON.parse(proofText) as HistoryDisclosure;
  if (forged.statement.claim.kind === "history") forged.statement.claim.witness.hour += 1;
  await checker.getByLabel("Or its text").fill(JSON.stringify(forged));
  await checker.getByRole("button", { name: "Check it" }).click();
  await expect(result).toHaveAttribute("data-ok", "false");

  // ---- replayed for another request of the same app, the proof fails
  const claude = new VaultClient({ appKey, baseUrl: baseURL! });
  const again = await claude.proofs.ask({ question: { kind: "history", amount: 2, unit: "years" }, purpose: "The same question again" });
  const replay = await claude.proofs.check(proof, again);
  expect(replay.ok).toBe(false);
  expect(replay.checks.find((c) => c.name === "for")).toMatchObject({ ok: false, detail: "This proof answers another request, not this one." });

  await mcp.close();
  await api.dispose();
  await visitorCtx.close();
});
