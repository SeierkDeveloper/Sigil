// Sealed reputation across browsers: Sam and Robin sign an agreement, Robin
// says Sam kept it, Sam's reputation shows it, Sam downloads the file once the
// hour is sealed, and a visitor checks it on the verify page. A file with the
// verdict changed fails, and no text of the agreement ever travels readable.

import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { createWithWallet, installWallet, recordBodies, openTab } from "./helpers";

const TEXT = "CANARY-terms Sam designs the logo by Friday. Robin pays on delivery.";

test("a verdict on a signed agreement builds a sealed reputation that anyone can check", async ({ browser, baseURL }) => {
  const samCtx = await browser.newContext({ acceptDownloads: true });
  const robinCtx = await browser.newContext();
  await installWallet(samCtx);
  await installWallet(robinCtx);
  const sam = await samCtx.newPage();
  const robin = await robinCtx.newPage();
  const wire = [...recordBodies(sam), ...recordBodies(robin)];

  await createWithWallet(robin);
  await openTab(robin, "Folders");
  const robinCode = (await robin.getByTestId("vault-code").innerText()).trim();

  await createWithWallet(sam);
  await openTab(sam, "Agreements");
  await expect(sam.getByTestId("reputation-figures")).toContainText("0 kept");
  await sam.getByRole("button", { name: "Draft an agreement" }).click();
  const form = sam.getByRole("form", { name: "Draft an agreement" });
  await form.getByLabel("Their vault code").fill(robinCode);
  await form.getByLabel("Title").fill("The logo");
  await form.getByLabel("The agreement").fill(TEXT);
  await form.getByLabel("Your name, as you sign").fill("Sam");
  await form.getByLabel("Their name, as they sign").fill("Robin");
  await form.getByRole("button", { name: "Sign and send" }).click();

  await openTab(robin, "Agreements");
  const robinCard = robin.getByTestId("agreement-card");
  await expect(robinCard).toContainText(TEXT, { timeout: 20_000 });
  await robinCard.getByRole("button", { name: "Sign it" }).click();
  await expect(robinCard).toContainText("Signed by both");

  // Robin gives the verdict: Sam kept it. It asks once, then it is sealed for good.
  await robinCard.getByRole("button", { name: "They kept it" }).click();
  await robinCard.getByRole("button", { name: "Seal my verdict" }).click();
  await expect(robinCard.getByTestId("verdict-given")).toContainText("You said Sam kept it");
  await expect(robinCard.getByRole("button", { name: "They broke it" })).toHaveCount(0);

  // Sam sees it on the agreement and in the reputation.
  const samCard = sam.getByTestId("agreement-card");
  await expect(samCard.getByTestId("verdict-received")).toContainText("Robin said you kept it", { timeout: 20_000 });
  await openTab(sam, "Folders");
  await openTab(sam, "Agreements");
  await expect(sam.getByTestId("reputation-figures")).toContainText("1 kept");
  await expect(sam.getByTestId("reputation-figures")).toContainText("0 broken");

  // Once the hour (four seconds here) is sealed, the file carries every seal.
  await sam.waitForTimeout(9_000);
  const download = sam.waitForEvent("download");
  await sam.getByRole("button", { name: "Download your reputation" }).click();
  const text = readFileSync((await (await download).path())!, "utf8");
  const file = JSON.parse(text);
  expect(file).toMatchObject({ format: "sigil-reputation", name: "Sam", head: { seq: 1 } });
  expect(file.entries[0].seal).not.toBeNull();
  expect(text).not.toContain("CANARY-terms");

  const checker = await browser.newContext();
  const visitor = await checker.newPage();
  await visitor.goto("/verify#proof");
  await visitor.getByLabel("A signed file").setInputFiles({ name: "reputation.json", mimeType: "application/json", buffer: Buffer.from(text) });
  const result = visitor.getByTestId("document-result");
  await expect(result).toHaveAttribute("data-ok", "true");
  await expect(result.getByTestId("document-headline")).toHaveText("Sam, 1 kept, 0 broken, from 1 vault");
  // The verdict turned around after it was sealed no longer passes.
  file.entries[0].verdict.outcome = "broken";
  await visitor.getByLabel("A signed file").setInputFiles({ name: "changed.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(file)) });
  await expect(result).toHaveAttribute("data-ok", "false");

  // Both logs have the verdict.
  await openTab(robin, "Read log");
  await expect(robin.getByText("A verdict on a signed agreement was given, kept or broken").first()).toBeVisible();

  const sent = wire.filter((b) => b.includes(baseURL!)).join("\n");
  expect(sent).not.toContain("CANARY-terms");
  await samCtx.close();
  await robinCtx.close();
  await checker.close();
});
