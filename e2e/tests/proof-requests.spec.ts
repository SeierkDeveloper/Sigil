// Apps ask, you answer with a proof, in a real browser with the real connector
// over MCP: an app asks three questions with request_proof; the owner answers
// one with a proof made in the browser, says no to another, and lets the third
// expire. The app gets the answer checked (the zero-knowledge proof, that it
// answers exactly this request, and its seal), someone with no vault checks it
// on the verify page with the question and who asked, and the same proof
// replayed for another request or another app fails. The birth date never
// leaves the owner's browser.

import { expect, test } from "@playwright/test";
import { VaultClient, type ZkDisclosure } from "@sigil/core";
import { connectApp, connectMcp, createWithWallet, fitsPhone, installWallet, openTab, recordBodies, textOf, writeMemory } from "./helpers";

const BORN = "1990-04-02";
const PURPOSE = "CANARY-purpose-4b: to open an account for adults only";

test("an app asks for a proof, the owner answers with one or says no, and the proof answers that request alone", async ({ page, context, browser, baseURL }) => {
  test.setTimeout(240_000);
  await installWallet(context);
  const sent = recordBodies(page);
  await createWithWallet(page);
  await writeMemory(page, { title: "Passport", body: `Born: ${BORN}\nIncome: 87,350\nCountry: Sweden` });
  const claudeKey = await connectApp(page, { name: "Claude", folders: ["Notes"] });
  const shopKey = await connectApp(page, { name: "Shop", folders: ["Notes"] });

  // ---- the app asks, with the connector
  const mcp = await connectMcp(claudeKey, baseURL!);
  const { tools } = await mcp.listTools();
  expect(tools.map((t) => t.name)).toContain("request_proof");
  const idOf = (text: string) => /Request id: ([A-Za-z0-9_-]+)/.exec(text)![1];
  const soon = textOf(await mcp.callTool({ name: "request_proof", arguments: { kind: "oneOf", field: "Country", options: ["Norway", "Sweden"], purpose: "Nordic customers only", expires_in_minutes: 1 } }));
  const soonId = idOf(soon);
  const startedAt = Date.now();
  const asked = textOf(await mcp.callTool({ name: "request_proof", arguments: { kind: "age", field: "Born", years: 18, purpose: PURPOSE } }));
  expect(asked).toContain('Asked. The question waits for the user in their Sigil vault, under Proof: "Is the owner at least 18 years old?"');
  const ageId = idOf(asked);
  const loanId = idOf(textOf(await mcp.callTool({ name: "request_proof", arguments: { kind: "number", field: "Income", min: "50000", purpose: "A loan check" } })));
  expect(textOf(await mcp.callTool({ name: "request_proof", arguments: { id: ageId } }))).toMatch(/^No answer yet: "Is the owner at least 18 years old\?" still waits/);

  // ---- the owner sees who asks what and why, and answers in the browser
  await page.reload();
  await page.getByTestId("method-wallet").click();
  await expect(page.getByRole("heading", { name: "Your vault", exact: true })).toBeVisible();
  await openTab(page, "Proof");
  await expect(page.getByRole("tab", { name: /Proof/ }).locator(".tab-count")).toHaveText("3");
  const card = page.getByTestId("proof-request").filter({ hasText: "Is the owner at least 18 years old?" });
  await expect(card).toContainText("Claude asks");
  await expect(card.getByTestId("request-purpose")).toContainText(PURPOSE);
  await card.getByLabel("Memory").selectOption({ label: "Passport" });
  await expect(card.getByLabel("Line")).toHaveValue(/\d+/);
  await expect(card.getByTestId("request-preview")).toContainText("Born is on or before");
  await expect(card.getByTestId("request-preview")).toContainText("The date itself");
  await fitsPhone(page, "Proof requests");
  await card.getByRole("button", { name: "Answer with a proof" }).click();
  await expect(page.locator('[data-testid="proof-request-done"][data-state="answered"]')).toHaveCount(1, { timeout: 60_000 });

  const loan = page.getByTestId("proof-request").filter({ hasText: "Is Income at least 50,000?" });
  await loan.getByRole("button", { name: "Say no" }).click();
  await expect(page.locator('[data-testid="proof-request-done"][data-state="denied"]')).toHaveCount(1);
  // The answered proof is also in the owner's own list of proofs.
  await expect(page.getByTestId("proof-row").filter({ hasText: "Born is on or before" })).toHaveCount(1);

  // ---- the app gets the proof, checked on its side, once the hour is sealed
  let answer = "";
  await expect(async () => {
    answer = textOf(await mcp.callTool({ name: "request_proof", arguments: { id: ageId } }));
    expect(answer).toContain("Its seal was checked against the roots the site publishes.");
  }).toPass({ timeout: 60_000, intervals: [2000] });
  expect(answer).toContain('The user answered "Is the owner at least 18 years old?" with a proof: Born is on or before');
  expect(answer).toContain("The value itself was never shared");
  expect(answer).toContain("The zero-knowledge proof was checked here");
  expect(answer).not.toContain(BORN);
  const proofText = answer.split("/verify):\n")[1];
  const proof = JSON.parse(proofText) as ZkDisclosure;
  expect(proof.statement.request).toMatchObject({ id: ageId, appName: "Claude", purpose: PURPOSE });
  expect(textOf(await mcp.callTool({ name: "request_proof", arguments: { id: loanId } }))).toBe('The user said no to "Is Income at least 50,000?". They did not answer it.');

  // ---- anyone checks it on the verify page: the question, who asked, when, and the value never shared
  const visitorCtx = await browser.newContext();
  const visitor = await visitorCtx.newPage();
  const visitorWire = recordBodies(visitor);
  await visitor.goto("/verify#proof");
  const checker = visitor.locator(".document-checker");
  await checker.getByLabel("Or its text").fill(proofText);
  await checker.getByRole("button", { name: "Check it" }).click();
  const result = visitor.getByTestId("document-result");
  await expect(result).toHaveAttribute("data-ok", "true", { timeout: 60_000 });
  await expect(result.getByTestId("document-headline")).toContainText("Born is on or before");
  const req = result.getByTestId("document-request");
  await expect(req).toContainText("Is the owner at least 18 years old?");
  await expect(req).toContainText("Claude");
  await expect(req).toContainText(PURPOSE);
  await expect(req).toContainText("The value was never shared");
  await expect(result).toContainText("It answers the question Claude asked on");
  await fitsPhone(visitor, "Verify page, a proof that answers a request");

  // ---- replayed for another request of the same app, or for another app, the proof fails
  const claude = new VaultClient({ appKey: claudeKey, baseUrl: baseURL! });
  const again = await claude.proofs.ask({ question: { kind: "age", field: "Born", years: 18 }, purpose: "The same question again" });
  const replay = await claude.proofs.check(proof, again);
  expect(replay.ok).toBe(false);
  expect(replay.checks.find((c) => c.name === "for")).toMatchObject({ ok: false, detail: "This proof answers another request, not this one." });
  const shop = new VaultClient({ appKey: shopKey, baseUrl: baseURL! });
  const theirs = await shop.proofs.ask({ question: { kind: "age", field: "Born", years: 18 }, purpose: "Adults only" });
  const stolen = await shop.proofs.check(proof, theirs);
  expect(stolen.checks.find((c) => c.name === "for")).toMatchObject({ ok: false, detail: "This proof was made for another app." });
  await expect(shop.proofs.status(ageId)).rejects.toMatchObject({ status: 404 });

  // ---- a request that expired cannot be answered
  await expect.poll(() => Date.now() - startedAt, { timeout: 90_000, intervals: [2000] }).toBeGreaterThan(62_000);
  expect(textOf(await mcp.callTool({ name: "request_proof", arguments: { id: soonId } }))).toMatch(/expired at .* before the user answered it\. It can no longer be answered\./);
  await page.reload();
  await page.getByTestId("method-wallet").click();
  await expect(page.getByRole("heading", { name: "Your vault", exact: true })).toBeVisible();
  await openTab(page, "Proof");
  await expect(page.locator('[data-testid="proof-request-done"][data-state="expired"]')).toHaveCount(1);
  await expect(page.getByTestId("proof-request").filter({ hasText: "Nordic" })).toHaveCount(0);
  await expect(page.getByTestId("proof-request")).toHaveCount(2);

  // Every question, answer and no is in the read log; nothing readable left either browser.
  await openTab(page, "Read log");
  await expect(page.getByText("Asked you a question, to be answered with a proof under Proof").first()).toBeVisible();
  await expect(page.getByText("Received your answer to its question: a proof, never the value")).toBeVisible();
  await expect(page.getByText("You said no to its question for a proof")).toBeVisible();
  const wire = [...sent, ...visitorWire].filter((b) => b.includes(baseURL!)).join("\n");
  expect(wire).not.toContain(BORN);
  expect(wire).not.toContain("CANARY-purpose");
  await mcp.close();
  await visitorCtx.close();
});
