// Private matching in two real browsers: Sam starts a match with Robin by vault
// code, Robin adds a list and says yes, Sam's open vault finishes on its own,
// and each owner sees only their own items the other holds too. Nothing
// readable of either list goes through Sigil.

import { expect, test } from "@playwright/test";
import { createWithWallet, fitsPhone, installWallet, openTab, recordBodies } from "./helpers";

test("two selves see only what they share, and Sigil never sees a list", async ({ browser, baseURL }) => {
  const samCtx = await browser.newContext();
  const robinCtx = await browser.newContext();
  await installWallet(samCtx);
  await installWallet(robinCtx);
  const sam = await samCtx.newPage();
  const robin = await robinCtx.newPage();
  const sent = [...recordBodies(sam), ...recordBodies(robin)];

  await createWithWallet(robin);
  await openTab(robin, "Folders");
  const robinCode = (await robin.getByTestId("vault-code").innerText()).trim();
  await createWithWallet(sam);

  await openTab(sam, "Match");
  await sam.getByRole("button", { name: "Match with another self" }).click();
  const form = sam.getByRole("form", { name: "Match with another self" });
  await form.getByLabel("Their vault code").fill(robinCode);
  const item = form.getByLabel("What you would match on");
  for (const t of ["Rust", "Climbing", "CANARY-stockholm", "Zero knowledge", "Looking for a designer"]) {
    await item.fill(t);
    await item.press("Enter");
  }
  await form.getByLabel("A line for them").fill("Met at the builders call");
  await form.getByLabel("What you call them").fill("Robin");
  await form.getByLabel("Your name, as they see it").fill("Sam");
  await fitsPhone(sam, "Match, the start form");
  await form.getByRole("button", { name: "Start the match" }).click();
  await expect(sam.getByTestId("match-card")).toContainText("Waiting for a yes", { timeout: 20_000 });

  await openTab(robin, "Match");
  const invite = robin.getByTestId("match-invite");
  await expect(invite).toContainText("Sam wants to see what you share", { timeout: 20_000 });
  await expect(invite).toContainText("They brought 5 items");
  await expect(invite).toContainText("Met at the builders call");
  const theirs = invite.getByLabel("What you would match on");
  for (const t of ["climbing", "zero  KNOWLEDGE", "CANARY-berlin", "Design"]) {
    await theirs.fill(t);
    await theirs.press("Enter");
  }
  await invite.getByLabel("Your name, as they see it").fill("Robin");
  await fitsPhone(robin, "Match, a match waiting");
  await invite.getByRole("button", { name: "Say yes and compare" }).click();

  // Sam's open vault takes the last step on its own; then both see only what both hold, in their own words.
  await expect(sam.getByTestId("match-shared")).toBeVisible({ timeout: 45_000 });
  await expect(sam.getByTestId("match-shared").locator("li")).toHaveText(["Climbing", "Zero knowledge"]);
  await expect(robin.getByTestId("match-shared")).toBeVisible({ timeout: 20_000 });
  await expect(robin.getByTestId("match-shared").locator("li")).toHaveText(["climbing", "zero KNOWLEDGE"]);
  await expect(sam.getByTestId("match-card")).toContainText("You share 2 things");
  await expect(sam.getByTestId("match-card")).toContainText("they brought 4");
  await fitsPhone(sam, "Match, done");

  // Nothing readable went through Sigil.
  const wire = sent.filter((b) => b.includes(baseURL!)).join("\n").toLowerCase();
  for (const plain of ["climbing", "canary-stockholm", "canary-berlin", "knowledge", "designer", "builders call"]) expect(wire, plain).not.toContain(plain);

  await openTab(robin, "Read log");
  await expect(robin.getByText("The match finished: each side sees only what both hold")).toBeVisible();
  await samCtx.close();
  await robinCtx.close();
});
