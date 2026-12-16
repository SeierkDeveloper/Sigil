// Time capsules in real browsers. Sam seals a capsule for Mia that opens on a
// date, and one for himself that opens at an age: both show as locked, the
// node keeps them back, and they open only once the node's clock has passed
// the day (the test node's capsule clock is moved ahead; a hosted node has no
// such switch). Then a capsule that opens on an event: Ana and Ben are asked
// to confirm it, one confirmation opens nothing, the second does. Every
// opening is in Sam's read log, and nothing readable goes through Sigil.

import { expect, test, type Page } from "@playwright/test";
import { createWithWallet, fitsPhone, installWallet, openTab, recordBodies, writeMemory } from "./helpers";

const CANARY = "CANARY-capsule-e2e-4f7a";
const DAY = 86_400_000;

async function unlock(page: Page) {
  await page.goto("/vault");
  await page.getByTestId("method-wallet").click();
  await expect(page.getByRole("heading", { name: "Your vault", exact: true })).toBeVisible();
}

/** Moves the test node's capsule clock ahead of the machine's. Only a node run with SIGIL_DEV_TOOLS=on has this. */
async function clockAhead(page: Page, ms: number) {
  const status = await page.evaluate(async (aheadMs) => (await fetch("/api/dev/capsule-clock", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ aheadMs }) })).status, ms);
  expect(status).toBe(200);
}

async function vaultCode(page: Page): Promise<string> {
  await openTab(page, "Folders");
  return (await page.getByTestId("vault-code").innerText()).trim();
}

async function addPerson(page: Page, group: "Add a person it is for" | "Add a person to confirm", label: string, code: string) {
  const add = page.getByRole("form", { name: "New time capsule" }).getByRole("group", { name: group });
  await add.getByLabel("What you call them").fill(label);
  await add.getByLabel("Their vault code").fill(code);
  await expect(add.locator(".fingerprint")).toBeVisible();
  await add.getByRole("button", { name: `Add ${label}` }).click();
}

function day(offsetDays: number): string {
  const d = new Date(Date.now() + offsetDays * DAY);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

test.afterEach(async ({ browser }) => {
  // The capsule clock belongs to the node: put it back for whatever runs next.
  const ctx = await browser.newContext();
  await installWallet(ctx);
  const page = await ctx.newPage();
  await createWithWallet(page);
  await clockAhead(page, 0);
  await ctx.close();
});

test("a capsule sealed for a date and one for an age stay locked, then open once the day has come, and the opening is in the read log", async ({ browser }) => {
  test.setTimeout(240_000);
  const samCtx = await browser.newContext();
  const miaCtx = await browser.newContext();
  await installWallet(samCtx);
  await installWallet(miaCtx);
  const sam = await samCtx.newPage();
  const mia = await miaCtx.newPage();
  const samWire = recordBodies(sam);
  const miaWire = recordBodies(mia);

  await createWithWallet(mia);
  const miaCode = await vaultCode(mia);

  // Sam writes a memory and seals a capsule for Mia, with the memory inside, to open on a date.
  await createWithWallet(sam);
  await writeMemory(sam, { title: "The day you were born", body: `It snowed all morning. ${CANARY}-memory` });
  await openTab(sam, "Time capsules");
  const form = sam.getByRole("form", { name: "New time capsule" });
  await form.getByLabel("Written on the outside").fill("For the day you move out");
  await form.getByLabel("Your name, as they will see it").fill("Sam");
  await form.getByLabel("Your message").fill(`Dear Mia, the spare key is yours now. ${CANARY}`);
  await form.getByTestId("capsule-memories").locator("summary").click();
  await form.getByLabel(/The day you were born/).check();
  await addPerson(sam, "Add a person it is for", "Mia", miaCode);
  await expect(form.getByTestId("capsule-draft-person")).toContainText("Mia");
  await form.getByLabel("The date").fill(day(30));
  await form.getByLabel("The time").fill("09:00");
  await expect(form.getByTestId("capsule-opens")).toContainText("Opens on");
  await expect(form).toContainText("hands the box out only when its own clock passes the date");
  await form.getByRole("button", { name: "Seal the capsule" }).click();
  await expect(sam.getByText(/Sealed for Mia\. The key was made in this browser/)).toBeVisible();
  const first = sam.getByTestId("capsule").filter({ hasText: "For the day you move out" });
  await expect(first.getByTestId("capsule-status")).toHaveText("Locked");
  await expect(first).toContainText("For Mia. Holds a message and 1 memory.");
  await expect(first.getByTestId("capsule-when")).toContainText("Opens on");

  // A second one, for Sam himself, at an age: born ten years ago today, opens at eighteen.
  await sam.getByRole("button", { name: "Seal a new capsule" }).click();
  // A person named before is offered again, and his name is remembered.
  await expect(form.getByTestId("capsule-known-for")).toContainText("Mia");
  await expect(form.getByLabel("Your name, as they will see it")).toHaveValue("Sam");
  await form.getByLabel("Written on the outside").fill("Read this at eighteen");
  await form.getByLabel("Your message").fill(`You wanted to sail around the island. ${CANARY}-age`);
  await form.getByLabel("Myself").check();
  await form.getByRole("button", { name: "At an age" }).click();
  await form.getByLabel("Whose age").selectOption({ label: "Mine" });
  const born = new Date();
  born.setFullYear(born.getFullYear() - 10);
  await form.getByLabel("Born on").fill(day((born.getTime() - Date.now()) / DAY));
  await form.getByLabel("Opens at the age of").fill("18");
  await expect(form.getByTestId("capsule-opens")).toContainText("the day you turn 18");
  await expect(form).toContainText("Sigil does not check anyone's age");
  await form.getByRole("button", { name: "Seal the capsule" }).click();
  await expect(sam.getByText(/Sealed for yourself\./)).toBeVisible();
  const second = sam.getByTestId("capsule").filter({ hasText: "Read this at eighteen" });
  await expect(second.getByTestId("capsule-status")).toHaveText("Locked");
  await expect(second.getByTestId("capsule-when")).toContainText("the day Sam turns 18");
  // His own capsule is among the capsules for him, and closed to him too.
  const mine = sam.getByTestId("capsule-for-me").filter({ hasText: "Read this at eighteen" });
  await expect(mine.getByTestId("capsule-status")).toHaveText("Locked");
  await expect(mine).toContainText("From you, to yourself");
  await expect(mine.getByRole("button", { name: "Open the capsule" })).toHaveCount(0);
  await fitsPhone(sam, "the Time capsules tab");

  // Mia sees the outside, locked, and nothing to open. The node refuses the content.
  await unlock(mia);
  await openTab(mia, "Time capsules");
  const hers = mia.getByTestId("capsule-for-me");
  await expect(hers).toContainText("From Sam");
  await expect(hers).toContainText("For the day you move out");
  await expect(hers.getByTestId("capsule-status")).toHaveText("Locked");
  await expect(hers).toContainText("Until then nothing in it can be read, by you or by Sigil.");
  await expect(hers.getByRole("button", { name: "Open the capsule" })).toHaveCount(0);
  const refused = await mia.evaluate(async () => {
    const list = (await (await fetch("/api/capsules")).json()) as { forMe: { capsuleId: string }[] };
    return (await fetch(`/api/capsules/${list.forMe[0].capsuleId}/content`)).status;
  });
  expect(refused).toBe(403);

  // A day before the date it is still locked.
  await clockAhead(mia, 29 * DAY);
  await unlock(mia);
  await openTab(mia, "Time capsules");
  await expect(mia.getByTestId("capsule-for-me").getByTestId("capsule-status")).toHaveText("Locked");

  // The date comes: Mia opens it in her browser and reads what Sam sealed.
  await clockAhead(mia, 31 * DAY);
  await unlock(mia);
  await openTab(mia, "Time capsules");
  const ready = mia.getByTestId("capsule-for-me");
  await expect(ready.getByTestId("capsule-status")).toHaveText("Ready to open");
  await expect(ready).toContainText("The day has come");
  await ready.getByRole("button", { name: "Open the capsule" }).click();
  const view = ready.getByTestId("capsule-view");
  await expect(view.getByTestId("capsule-message")).toHaveText(`Dear Mia, the spare key is yours now. ${CANARY}`);
  await view.getByRole("button", { name: "The day you were born" }).click();
  await expect(view).toContainText(`It snowed all morning. ${CANARY}-memory`);
  await expect(ready.getByTestId("capsule-status")).toHaveText("Opened");
  // Her copy stays: after a reload she reads it again from her own vault.
  await unlock(mia);
  await openTab(mia, "Time capsules");
  await mia.getByTestId("capsule-for-me").getByRole("button", { name: "Read it again" }).click();
  await expect(mia.getByTestId("capsule-message")).toContainText("the spare key is yours now");

  // Sam's own capsule is still years away, and still closed to him.
  await unlock(sam);
  await openTab(sam, "Time capsules");
  await expect(sam.getByTestId("capsule").filter({ hasText: "For the day you move out" }).getByTestId("capsule-status")).toHaveText("Opened");
  await expect(sam.getByTestId("capsule").filter({ hasText: "For the day you move out" })).toContainText("Mia");
  await expect(sam.getByTestId("capsule").filter({ hasText: "Read this at eighteen" }).getByTestId("capsule-status")).toHaveText("Locked");
  // An opened capsule can no longer be thrown away; the locked one still can.
  await expect(sam.getByTestId("capsule").filter({ hasText: "For the day you move out" }).getByRole("button", { name: "Throw away" })).toHaveCount(0);

  // Eight years on, the birthday comes and Sam opens his own.
  await clockAhead(sam, 8 * 366 * DAY + 5 * DAY);
  await unlock(sam);
  await openTab(sam, "Time capsules");
  const own = sam.getByTestId("capsule-for-me").filter({ hasText: "Read this at eighteen" });
  await expect(own.getByTestId("capsule-status")).toHaveText("Ready to open");
  await own.getByRole("button", { name: "Open the capsule" }).click();
  await expect(own.getByTestId("capsule-message")).toHaveText(`You wanted to sail around the island. ${CANARY}-age`);

  // Every step is in Sam's read log, by name.
  await openTab(sam, "Read log");
  await expect(sam.locator(".log-row", { hasText: 'You sealed a time capsule: "For the day you move out"' })).toBeVisible();
  await expect(sam.locator(".log-row", { hasText: 'The day of a time capsule came: it can be opened now: "For the day you move out"' })).toBeVisible();
  await expect(sam.locator(".log-row", { hasText: 'A time capsule you sealed was opened by a person it was for: "For the day you move out"' })).toContainText("Mia");
  await expect(sam.locator(".log-row", { hasText: 'You opened a time capsule you sealed for yourself: "Read this at eighteen"' })).toBeVisible();

  // Nothing readable went through Sigil: not the message, not the memory, not the line on the outside.
  for (const wire of [samWire, miaWire]) {
    const sent = wire.join("\n");
    expect(sent).not.toContain(CANARY);
    expect(sent).not.toContain("move out");
    expect(sent).not.toContain("at eighteen");
  }
  await samCtx.close();
  await miaCtx.close();
});

test("a capsule that opens on an event stays locked until enough of the people asked confirm it", async ({ browser }) => {
  test.setTimeout(240_000);
  const ctxs = await Promise.all([0, 1, 2, 3].map(() => browser.newContext()));
  for (const c of ctxs) await installWallet(c);
  const [sam, mia, ana, ben] = await Promise.all(ctxs.map((c) => c.newPage()));
  const wires = [sam, mia, ana, ben].map((p) => recordBodies(p));

  const codes: string[] = [];
  for (const p of [mia, ana, ben]) {
    await createWithWallet(p);
    codes.push(await vaultCode(p));
  }
  const [miaCode, anaCode, benCode] = codes;

  await createWithWallet(sam);
  await openTab(sam, "Time capsules");
  const form = sam.getByRole("form", { name: "New time capsule" });
  await form.getByLabel("Written on the outside").fill("For when school is done");
  await form.getByLabel("Your name, as they will see it").fill("Sam");
  await form.getByLabel("Your message").fill(`You did it. ${CANARY}-event`);
  await addPerson(sam, "Add a person it is for", "Mia", miaCode);
  await form.getByRole("button", { name: "On an event" }).click();
  // Without a legacy plan that event cannot be chosen.
  await expect(form.getByRole("button", { name: "My legacy plan is released" })).toBeDisabled();
  await form.getByLabel("What has to happen").fill("Mia has finished school");
  await addPerson(sam, "Add a person to confirm", "Ana", anaCode);
  await addPerson(sam, "Add a person to confirm", "Ben", benCode);
  await expect(form.getByLabel("How many of them have to confirm")).toHaveValue("2");
  await expect(form.getByTestId("capsule-opens")).toHaveText("Opens when all 2 confirm it.");
  await expect(form).toContainText("no box of the whole key exists");
  await form.getByRole("button", { name: "Seal the capsule" }).click();
  const card = sam.getByTestId("capsule");
  await expect(card.getByTestId("capsule-status")).toHaveText("Locked");
  await expect(card.getByTestId("capsule-when")).toContainText("Mia has finished school");
  await expect(card.getByTestId("capsule-when")).toContainText("0 of 2 confirmed so far");

  // Mia sees it locked, with the event it waits for.
  await unlock(mia);
  await openTab(mia, "Time capsules");
  const hers = mia.getByTestId("capsule-for-me");
  await expect(hers.getByTestId("capsule-status")).toHaveText("Locked");
  await expect(hers.getByTestId("capsule-when")).toContainText("Mia has finished school");
  await expect(hers.getByTestId("capsule-when")).toContainText("0 of 2 confirmed so far");

  // Ana is asked, reads what to confirm and who it is for, and confirms. One is not enough.
  await unlock(ana);
  await openTab(ana, "Time capsules");
  const asked = ana.getByTestId("capsule-confirm");
  await expect(asked).toContainText("Sam asks you to confirm");
  await expect(asked).toContainText("Mia has finished school");
  await expect(asked).toContainText("A capsule for Mia opens when all 2 people asked confirm.");
  await expect(asked).toContainText("You cannot read what is inside.");
  await asked.getByRole("button", { name: "Confirm it happened" }).click();
  await asked.getByRole("button", { name: "Yes, it happened" }).click();
  await expect(asked).toContainText("You confirmed on");

  await unlock(mia);
  await openTab(mia, "Time capsules");
  await expect(mia.getByTestId("capsule-for-me").getByTestId("capsule-status")).toHaveText("Locked");
  await expect(mia.getByTestId("capsule-for-me").getByTestId("capsule-when")).toContainText("1 of 2 confirmed so far");
  // No date opens it, however far the clock moves.
  await clockAhead(mia, 50 * 366 * DAY);
  await unlock(mia);
  await openTab(mia, "Time capsules");
  await expect(mia.getByTestId("capsule-for-me").getByTestId("capsule-status")).toHaveText("Locked");
  await clockAhead(mia, 0);

  // Ben confirms too: now it opens, in Mia's browser.
  await unlock(ben);
  await openTab(ben, "Time capsules");
  await ben.getByTestId("capsule-confirm").getByRole("button", { name: "Confirm it happened" }).click();
  await ben.getByTestId("capsule-confirm").getByRole("button", { name: "Yes, it happened" }).click();
  await expect(ben.getByTestId("capsule-confirm")).toContainText("You confirmed on");

  await unlock(mia);
  await openTab(mia, "Time capsules");
  const ready = mia.getByTestId("capsule-for-me");
  await expect(ready.getByTestId("capsule-status")).toHaveText("Ready to open");
  await expect(ready).toContainText("Enough people confirmed");
  await ready.getByRole("button", { name: "Open the capsule" }).click();
  await expect(ready.getByTestId("capsule-message")).toHaveText(`You did it. ${CANARY}-event`);

  // Sam sees who confirmed and who opened, and his log has each step.
  await unlock(sam);
  await openTab(sam, "Time capsules");
  const done = sam.getByTestId("capsule");
  await expect(done.getByTestId("capsule-status")).toHaveText("Opened");
  await expect(done.getByRole("list", { name: "Who confirmed" })).toContainText("Ana");
  await expect(done.getByRole("list", { name: "Who opened it" })).toContainText("Mia");
  await openTab(sam, "Read log");
  await expect(sam.locator(".log-row", { hasText: "A person you asked confirmed the event of a time capsule (1 so far)" })).toContainText("Ana");
  await expect(sam.locator(".log-row", { hasText: "A person you asked confirmed the event of a time capsule (2 so far)" })).toContainText("Ben");
  await expect(sam.locator(".log-row", { hasText: "Enough people confirmed the event: the time capsule can be opened now" })).toBeVisible();
  await expect(sam.locator(".log-row", { hasText: "A time capsule you sealed was opened by a person it was for" })).toContainText("Mia");

  for (const wire of wires) {
    const sent = wire.join("\n");
    expect(sent).not.toContain(CANARY);
    expect(sent).not.toContain("finished school");
    expect(sent).not.toContain("school is done");
  }
  for (const c of ctxs) await c.close();
});
