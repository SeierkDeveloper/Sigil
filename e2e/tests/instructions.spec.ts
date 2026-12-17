// Last instructions in real browsers, with four vaults. Sam decides what
// happens to his: the diary is deleted, the recipes are passed on to Mia, one
// letter from the diary goes to her as a copy, and his notes are kept. His
// vault signs the set. Nothing happens while he is around, and Mia is told
// nothing. Then Sam stays away for the whole period of his legacy plan (a
// legacy day is 25 ms on the test node), Ana combines the shares and opens the
// plan, and the node carries the set out: the diary is gone from Sam's vault,
// the notes are untouched, and Mia opens what was passed on in her own
// browser. Every step is in Sam's read log, and nothing readable goes through
// Sigil.

import { expect, test, type Page } from "@playwright/test";
import { addFolder, createWithWallet, fitsPhone, installWallet, openTab, recordBodies, writeMemory } from "./helpers";

const CANARY = "CANARY-instructions-e2e-6c1d";

async function unlock(page: Page) {
  await page.goto("/vault");
  await page.getByTestId("method-wallet").click();
  await expect(page.getByRole("heading", { name: "Your vault", exact: true })).toBeVisible();
}

async function vaultCode(page: Page): Promise<string> {
  await openTab(page, "Folders");
  return (await page.getByTestId("vault-code").innerText()).trim();
}

test("a last instruction set is signed, changed, carried out when the legacy plan is released, and what was deleted, kept and passed on is as the owner decided", async ({ browser }) => {
  test.setTimeout(240_000);
  const samCtx = await browser.newContext();
  const anaCtx = await browser.newContext();
  const miaCtx = await browser.newContext();
  for (const ctx of [samCtx, anaCtx, miaCtx]) await installWallet(ctx);
  let sam = await samCtx.newPage();
  const ana = await anaCtx.newPage();
  const mia = await miaCtx.newPage();
  const wires = [recordBodies(sam), recordBodies(ana), recordBodies(mia)];

  await createWithWallet(ana);
  const anaCode = await vaultCode(ana);
  await createWithWallet(mia);
  const miaCode = await vaultCode(mia);

  // Sam's vault: notes, a diary and recipes.
  await createWithWallet(sam);
  await addFolder(sam, "Diary");
  await addFolder(sam, "Recipes");
  await writeMemory(sam, { title: "Todo", body: `Call the plumber. ${CANARY}-todo` });
  await writeMemory(sam, { title: "March", body: `It rained all month. ${CANARY}-march`, folder: "Diary" });
  await writeMemory(sam, { title: "A letter to Mia", body: `Dear Mia, keep baking. ${CANARY}-letter`, folder: "Diary" });
  await writeMemory(sam, { title: "Bread", body: `Flour, water, salt. ${CANARY}-bread`, folder: "Recipes" });

  // Without a legacy plan there is nothing to carry the set out.
  await openTab(sam, "Last instructions");
  await expect(sam.getByText("Your last instructions wait for your legacy plan")).toBeVisible();
  await sam.getByRole("button", { name: "Make a legacy plan" }).click();
  const plan = sam.getByRole("form", { name: "Legacy plan" });
  await plan.getByLabel("Your name, as they will see it").fill("Sam");
  await plan.getByLabel("Release after this long without a sign of you").selectOption({ label: "6 months" });
  await plan.locator(".legacy-add").getByLabel("What you call them").fill("Ana");
  await plan.getByLabel("Their vault code").fill(anaCode);
  await expect(plan.locator(".legacy-add .fingerprint")).toBeVisible();
  await plan.getByRole("button", { name: "Add Ana" }).click();
  await plan.getByRole("button", { name: "Seal the plan" }).click();
  await expect(sam.getByTestId("legacy-due")).toBeVisible();

  // Sam writes the set.
  await openTab(sam, "Last instructions");
  const form = sam.getByRole("form", { name: "Last instructions" });
  await expect(form.getByLabel("Your name, as they will see it")).toHaveValue("Sam");
  const add = form.getByRole("group", { name: "Add a person to pass things on to" });
  await add.getByLabel("What you call them").fill("Mia");
  await add.getByLabel("Their vault code").fill(miaCode);
  await expect(add.locator(".fingerprint")).toBeVisible();
  await add.getByRole("button", { name: "Add Mia" }).click();
  await expect(form.getByTestId("instruction-person")).toContainText("Mia");

  await form.getByRole("group", { name: "What happens to Diary" }).getByRole("button", { name: "Delete" }).click();
  await form.getByRole("group", { name: "What happens to Recipes" }).getByRole("button", { name: "Pass on" }).click();
  // With one person in the list, passing on means passing on to her.
  await expect(form.getByRole("group", { name: "Pass Recipes on to" }).getByLabel("Mia")).toBeChecked();
  await form.getByRole("group", { name: "What happens to Notes" }).getByRole("button", { name: "Keep" }).click();
  const diary = form.getByTestId("instruction-folder").filter({ hasText: "Diary" });
  await diary.getByTestId("instruction-memories").locator("summary").click();
  await diary.getByLabel("What happens to A letter to Mia").selectOption({ label: "Pass on a copy" });

  // The preview says what the set comes to before anything is signed.
  const preview = form.getByTestId("instruction-preview");
  await expect(preview.getByTestId("instruction-deleted")).toContainText("Diary");
  await expect(preview.getByTestId("instruction-deleted")).toContainText("2 memories, the folder and its key");
  await expect(preview.getByTestId("instruction-deleted")).toContainText("Deleting cannot be undone.");
  await expect(preview.getByTestId("instruction-passed")).toContainText("To Mia");
  await expect(preview.getByTestId("instruction-passed")).toContainText("Recipes (1 memory today). 1 copy: A letter to Mia");
  await expect(preview.getByTestId("instruction-kept")).toContainText("Notes");
  await expect(preview).toContainText('"A letter to Mia" is passed on as a copy; the original is deleted with its folder "Diary".');
  await expect(form).toContainText("carries out nothing of a set that does not carry it");
  await fitsPhone(sam, "Last instructions, the editor");

  await form.getByRole("button", { name: "Sign and seal" }).click();
  await expect(sam.getByText(/Signed by your vault and kept by the node, with a sealed hand-over for Mia\./)).toBeVisible();
  const set = sam.getByTestId("instruction-set");
  await expect(set.getByTestId("instruction-status")).toHaveText("Waiting");
  await expect(set).toContainText("it carries your vault's signature");
  await expect(set.getByTestId("instruction-deleted")).toContainText("Diary");

  // He changes his mind about one thing and signs again: the notes need no decision of their own.
  await set.getByRole("button", { name: "Change the set" }).click();
  await expect(form.getByRole("group", { name: "What happens to Diary" }).getByRole("button", { name: "Delete" })).toHaveAttribute("aria-pressed", "true");
  // Mia is already in the list; Ana, named in the legacy plan, is offered as someone he named before.
  await expect(form.getByTestId("instruction-person")).toContainText("Mia");
  await expect(form.getByTestId("instruction-known")).toContainText("Ana");
  await expect(form.getByTestId("instruction-known")).not.toContainText("Mia");
  await form.getByRole("group", { name: "What happens to Notes" }).getByRole("button", { name: "Keep" }).click();
  await expect(form.getByTestId("instruction-kept")).toContainText("1 folder you did not decide about is kept too.");
  await form.getByRole("button", { name: "Sign the changes" }).click();
  await expect(set).toContainText("changed 1 time");
  await fitsPhone(sam, "Last instructions, the signed set");

  // Mia is told nothing before the day.
  await unlock(mia);
  await openTab(mia, "Last instructions");
  await expect(mia.getByRole("heading", { name: "Last instructions" })).toBeVisible();
  await expect(mia.getByTestId("handover")).toHaveCount(0);
  await expect(mia.getByText("Passed on to you")).toHaveCount(0);

  // Sam goes away for the whole period. Ana asks for a release, combines the shares and opens the plan.
  await sam.close();
  await ana.waitForTimeout(6000);
  await unlock(ana);
  await openTab(ana, "Legacy");
  const release = ana.getByTestId("legacy-release");
  await release.getByRole("button", { name: "Ask for a release" }).click();
  await expect(release).toContainText("1 of 1 in hand");
  await release.getByRole("button", { name: "Combine and open" }).click();
  await expect(ana.getByTestId("legacy-viewer")).toBeVisible();
  // Ana is a trusted person in the plan. Nothing was passed on to her by the set.
  await openTab(ana, "Last instructions");
  await expect(ana.getByTestId("handover")).toHaveCount(0);

  // Passed on: Mia opens her hand-over in her own browser.
  await unlock(mia);
  await openTab(mia, "Last instructions");
  const handover = mia.getByTestId("handover");
  await expect(handover.getByTestId("handover-status")).toHaveText("Ready to open");
  await handover.getByRole("button", { name: "Open it" }).click();
  const view = handover.getByTestId("handover-view");
  await expect(handover).toContainText("From Sam");
  await view.getByRole("button", { name: "Bread" }).click();
  await expect(view).toContainText(`Flour, water, salt. ${CANARY}-bread`);
  await view.getByRole("button", { name: "A letter to Mia" }).click();
  await expect(view).toContainText(`Dear Mia, keep baking. ${CANARY}-letter`);
  await expect(view).toContainText("A copy from Diary");
  // The rest of the diary was not passed on, and is gone.
  await expect(view).not.toContainText("March");
  await expect(handover.getByTestId("handover-status")).toHaveText("Opened");
  await fitsPhone(mia, "Last instructions, a hand-over");
  // Her copy stays: after a reload she reads it again.
  await unlock(mia);
  await openTab(mia, "Last instructions");
  await mia.getByTestId("handover").getByRole("button", { name: "Read it" }).click();
  await expect(mia.getByTestId("handover-view")).toContainText("A letter to Mia");

  // Sam comes back and sees what was done.
  sam = await samCtx.newPage();
  wires.push(recordBodies(sam));
  await unlock(sam);
  // Deleted: the diary and both memories in it. Kept: the notes. Passed on: the recipes are still his too.
  await openTab(sam, "Memories");
  await expect(sam.locator(".memory-item-title", { hasText: "Todo" })).toBeVisible();
  await expect(sam.locator(".memory-item-title", { hasText: "Bread" })).toBeVisible();
  await expect(sam.locator(".memory-item-title", { hasText: "March" })).toHaveCount(0);
  await expect(sam.locator(".memory-item-title", { hasText: "A letter to Mia" })).toHaveCount(0);
  await openTab(sam, "Folders");
  await expect(sam.locator(".list-row-title", { hasText: "Recipes" })).toBeVisible();
  await expect(sam.locator(".list-row-title", { hasText: "Diary" })).toHaveCount(0);

  await openTab(sam, "Last instructions");
  const carried = sam.getByTestId("instruction-set");
  await expect(carried.getByTestId("instruction-status")).toHaveText("Carried out");
  await expect(carried.getByTestId("instruction-outcome").filter({ hasText: "Diary" })).toContainText("deleted with 2 memories; the folder and its key are gone");
  await expect(carried.getByTestId("instruction-outcome").filter({ hasText: "Recipes" })).toContainText("passed on to 1 person");
  await expect(carried.getByRole("list", { name: "Who opened their hand-over" })).toContainText("Mia");
  await expect(carried.getByRole("list", { name: "Who opened their hand-over" })).toContainText("Opened");
  await expect(carried).toContainText("What was deleted stays deleted.");

  // Every step is in Sam's read log, by name.
  await openTab(sam, "Read log");
  await expect(sam.locator(".log-row", { hasText: "You signed your last instructions (4 decisions)" })).toBeVisible();
  await expect(sam.locator(".log-row", { hasText: "You changed your last instructions and signed them again (3 decisions)" })).toBeVisible();
  await expect(sam.locator(".log-row", { hasText: 'Your last instructions: the folder "Diary" was deleted with 2 memories, and every copy of its key the node held' })).toBeVisible();
  await expect(sam.locator(".log-row", { hasText: "Your last instructions: a hand-over was released to Mia" })).toBeVisible();
  await expect(sam.locator(".log-row", { hasText: "Your legacy plan was released: your last instructions were carried out (3 decisions)" })).toBeVisible();
  await expect(sam.locator(".log-row", { hasText: "A person opened what your last instructions passed on to them" })).toContainText("Mia");
  await expect(sam.locator(".log-row", { hasText: "A person read a folder your last instructions passed on to them" }).first()).toContainText("Mia");

  // Nothing readable went through Sigil: no memory, no folder name, no person's name.
  for (const wire of wires) {
    const sent = wire.join("\n");
    expect(sent).not.toContain(CANARY);
    expect(sent).not.toContain("Diary");
    expect(sent).not.toContain("Recipes");
  }
  await samCtx.close();
  await anaCtx.close();
  await miaCtx.close();
});
