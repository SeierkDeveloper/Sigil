// Recovery through people you trust, in real browsers: one owner and five
// people with a vault. The owner names the five and deals; a new device with
// no way in makes a request; two yeses give it nothing; the third brings the
// vault back, with a new recovery phrase and new pieces. Then one person is
// taken out, the pieces are dealt again, that person holds nothing, and three
// of the remaining four recover it once more. No piece, no secret and no
// memory goes through Sigil in readable form.

import { expect, test, type Browser, type Page } from "@playwright/test";
import { confirmPhrase, createWithWallet, fitsPhone, installWallet, openTab, recordBodies, writeMemory } from "./helpers";

const NAMES = ["Ana", "Ben", "Cleo", "Dov", "Eli"] as const;
const CANARY = "CANARY-recovery-under-the-blue-pot";

/** A new device with nothing on it: no wallet, no session. It makes a request and shows it. */
async function newDevice(browser: Browser) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const wire = recordBodies(page);
  await page.goto("/vault/recover");
  await page.getByTestId("recover-start").click();
  const code = (await page.getByTestId("recover-code").innerText()).trim();
  const fingerprint = (await page.locator(".recover-fingerprint").innerText()).replace("Fingerprint", "").trim();
  expect(code.startsWith("sigil_recover.")).toBe(true);
  return { ctx, page, wire, code, fingerprint };
}

/** A person with a vault pastes the request, sees the same fingerprint as the new device shows, and sends their piece. */
async function sayYes(page: Page, code: string, fingerprint: string) {
  await openTab(page, "Recovery");
  const card = page.getByTestId("recovery-held");
  await expect(card).toContainText("A piece of Sam's recovery");
  await card.getByLabel("The recovery request Sam gave you").fill(code);
  await expect(card.getByTestId("recovery-yes-fingerprint")).toContainText(fingerprint);
  await card.getByRole("button", { name: "The fingerprint is the same, send my piece" }).click();
  await expect(card.getByText(/Sent, sealed to their new device/)).toBeVisible({ timeout: 20_000 });
}

/** The new device opens the vault, saves the new phrase and lands in the vault. Returns the phrase. */
async function openVault(page: Page) {
  await page.getByTestId("recover-open").click();
  await expect(page.getByRole("heading", { name: "Save your new recovery phrase" })).toBeVisible({ timeout: 30_000 });
  const list = page.getByTestId("recovery-phrase");
  const phrase = (await list.locator("li").allInnerTexts()).map((w) => w.trim()).join(" ");
  await confirmPhrase(page, phrase);
  await page.getByRole("button", { name: "Open my vault" }).click();
  await expect(page.getByRole("heading", { name: "Your vault", exact: true })).toBeVisible();
  return phrase;
}

test("five people hold a piece each: three bring the vault back, two do not, and one taken out holds nothing", async ({ browser, baseURL }) => {
  test.setTimeout(420_000);
  const ctxs = await Promise.all(NAMES.map(() => browser.newContext()));
  for (const c of ctxs) await installWallet(c);
  const people = await Promise.all(ctxs.map((c) => c.newPage()));
  const [ana, ben, cleo, dov, eli] = people;
  const wires = people.map((p) => recordBodies(p));

  // Each of the five makes a vault and reads out their vault code.
  const codes: string[] = [];
  for (const p of people) {
    await createWithWallet(p);
    await openTab(p, "Folders");
    codes.push((await p.getByTestId("vault-code").innerText()).trim());
  }

  // Sam writes a memory and names the five.
  const samCtx = await browser.newContext();
  await installWallet(samCtx);
  const sam = await samCtx.newPage();
  const samWire = recordBodies(sam);
  const firstPhrase = await createWithWallet(sam);
  await writeMemory(sam, { title: "Where the spare key is", body: CANARY });
  await openTab(sam, "Recovery");
  const form = sam.getByRole("form", { name: "Recovery people" });
  await form.getByLabel("Your name, as they will see it").fill("Sam");
  const add = form.getByRole("group", { name: "Add by vault code" });
  for (const [i, name] of NAMES.entries()) {
    await add.getByLabel("What you call them").fill(name);
    await add.getByLabel("Their vault code").fill(codes[i]);
    await add.getByRole("button", { name: "Add to the list" }).click();
    await expect(form.getByTestId("recovery-draft-person")).toHaveCount(i + 1);
    // Fewer than three people cannot be dealt to.
    if (i === 1) await expect(form.getByRole("button", { name: "Add at least 3 people" })).toBeDisabled();
  }
  await fitsPhone(sam, "Recovery, choosing the people");
  await form.getByRole("button", { name: "Deal the pieces, any 3 of 5" }).click();
  const plan = sam.getByTestId("recovery-plan");
  await expect(plan.getByTestId("recovery-shape")).toHaveText("Any 3 of 5", { timeout: 20_000 });
  await expect(plan.getByTestId("recovery-person")).toHaveCount(5);
  await expect(plan).toContainText("for the first time");
  await fitsPhone(sam, "Recovery, the people who hold a piece");

  // A new device asks. Two yeses: the device has two pieces and cannot open anything.
  const one = await newDevice(browser);
  await fitsPhone(one.page, "Recover, a request shown");
  await sayYes(ana, one.code, one.fingerprint);
  await fitsPhone(ana, "Recovery, a piece held for someone");
  await sayYes(ben, one.code, one.fingerprint);
  await expect(one.page.getByTestId("recover-count")).toHaveText("2 of 3 pieces", { timeout: 20_000 });
  await expect(one.page.getByTestId("recover-open")).toBeDisabled();

  // Sam, still signed in on the old device, sees the request and who answered.
  await openTab(sam, "Memories");
  await openTab(sam, "Recovery");
  await expect(sam.getByTestId("recovery-request")).toContainText("2 of the 3 people needed said yes so far: Ana, Ben");
  await expect(sam.getByTestId("recovery-request")).toContainText(one.fingerprint);

  // The third yes: the vault opens on the new device, with the memory in it and a new phrase.
  await sayYes(cleo, one.code, one.fingerprint);
  await expect(one.page.getByTestId("recover-count")).toHaveText("3 of 3 pieces", { timeout: 20_000 });
  const secondPhrase = await openVault(one.page);
  expect(secondPhrase).not.toBe(firstPhrase);
  await openTab(one.page, "Memories");
  await one.page.locator(".memory-item-title", { hasText: "Where the spare key is" }).first().click();
  await expect(one.page.getByText(CANARY).first()).toBeVisible();
  // The pieces were dealt again on the new device: the same five, for the second time.
  await openTab(one.page, "Recovery");
  await expect(one.page.getByTestId("recovery-plan")).toContainText("for the second time", { timeout: 20_000 });
  await expect(one.page.getByTestId("recovery-person")).toHaveCount(5);
  await expect(one.page.getByTestId("recovery-request")).toHaveCount(0);

  // The old phrase opens nothing now.
  const old = await (await browser.newContext()).newPage();
  await old.goto("/vault");
  await old.getByRole("group", { name: "Create or sign in" }).getByRole("button", { name: "Sign in" }).click();
  await old.getByTestId("method-phrase").click();
  await old.getByLabel("Recovery phrase").fill(firstPhrase);
  await old.getByRole("button", { name: "Unlock with phrase" }).click();
  await expect(old.getByText("No vault opens with this recovery phrase.")).toBeVisible();
  await old.context().close();

  // Sam takes Eli out and deals again: four people, any three.
  const vault = one.page;
  await vault.getByRole("button", { name: "Change the people" }).click();
  const edit = vault.getByRole("form", { name: "Recovery people" });
  await edit.getByTestId("recovery-draft-person").nth(4).getByRole("button", { name: "Remove" }).click();
  await edit.getByRole("button", { name: "Deal again, any 3 of 4" }).click();
  await expect(vault.getByTestId("recovery-shape")).toHaveText("Any 3 of 4", { timeout: 20_000 });
  await expect(vault.getByTestId("recovery-plan")).toContainText("for the third time");
  await expect(vault.getByTestId("recovery-person")).toHaveCount(4);

  // Eli holds nothing now; Dov still holds a piece.
  await openTab(eli, "Memories");
  await openTab(eli, "Recovery");
  await expect(eli.getByRole("form", { name: "Recovery people" })).toBeVisible();
  await expect(eli.getByTestId("recovery-held")).toHaveCount(0);

  // A second new device: two of the four are not enough, three are.
  const two = await newDevice(browser);
  expect(two.code).not.toBe(one.code);
  for (const p of [dov, ana]) {
    await openTab(p, "Memories");
    await sayYes(p, two.code, two.fingerprint);
  }
  await expect(two.page.getByTestId("recover-count")).toHaveText("2 of 3 pieces", { timeout: 20_000 });
  await expect(two.page.getByTestId("recover-open")).toBeDisabled();
  await openTab(cleo, "Memories");
  await sayYes(cleo, two.code, two.fingerprint);
  await expect(two.page.getByTestId("recover-count")).toHaveText("3 of 3 pieces", { timeout: 20_000 });
  const thirdPhrase = await openVault(two.page);
  expect(thirdPhrase).not.toBe(secondPhrase);
  await openTab(two.page, "Memories");
  await expect(two.page.locator(".memory-item-title", { hasText: "Where the spare key is" }).first()).toBeVisible();

  // Every step is in Sam's read log, and each person's own steps in theirs.
  await openTab(two.page, "Read log");
  for (const line of [
    "You dealt the pieces of your recovery secret to the people you trust",
    "A device asked to recover your vault, and a first trusted person answered",
    "A trusted person sent their piece, sealed to the device that asked",
    "Your vault was opened with the rebuilt recovery secret",
    "You dealt the pieces again with a new recovery secret",
    "A person was taken out of your recovery and holds a piece of nothing",
  ]) {
    await expect(two.page.getByText(line).first()).toBeVisible();
  }
  await openTab(eli, "Read log");
  await expect(eli.getByText("Someone named you as a trusted person and dealt you a piece of their recovery").first()).toBeVisible();
  await expect(eli.getByText("A piece you held for someone's recovery was taken back").first()).toBeVisible();
  await openTab(ana, "Read log");
  await expect(ana.getByText("You sent your piece of someone's recovery, sealed to their new device").first()).toBeVisible();

  // Nothing readable went through Sigil: not the memory, not a phrase.
  const wire = [...wires.flat(), ...samWire, ...one.wire, ...two.wire].filter((b) => b.includes(baseURL!)).join("\n");
  expect(wire).toContain("/api/recovery/yes");
  expect(wire).toContain("/api/recovery/open");
  for (const plain of [CANARY, firstPhrase, secondPhrase, thirdPhrase]) expect(wire).not.toContain(plain);

  for (const c of [...ctxs, samCtx, one.ctx, two.ctx]) await c.close();
});

test("a person without a vault holds a piece with a link and a code, and the gate leads a new device to recovery", async ({ browser }) => {
  test.setTimeout(240_000);
  const ctxs = [await browser.newContext(), await browser.newContext(), await browser.newContext()];
  for (const c of ctxs) await installWallet(c);
  const [sam, ana, ben] = await Promise.all(ctxs.map((c) => c.newPage()));
  const codes: string[] = [];
  for (const p of [ana, ben]) {
    await createWithWallet(p);
    await openTab(p, "Folders");
    codes.push((await p.getByTestId("vault-code").innerText()).trim());
  }
  await createWithWallet(sam);
  await writeMemory(sam, { title: "Harbour notes", body: "CANARY-harbour" });
  await openTab(sam, "Recovery");
  const form = sam.getByRole("form", { name: "Recovery people" });
  await form.getByLabel("Your name, as they will see it").fill("Sam");
  const add = form.getByRole("group", { name: "Add by vault code" });
  for (const [i, name] of ["Ana", "Ben"].entries()) {
    await add.getByLabel("What you call them").fill(name);
    await add.getByLabel("Their vault code").fill(codes[i]);
    await add.getByRole("button", { name: "Add to the list" }).click();
  }
  await form.getByRole("button", { name: "Add with a link and a code" }).click();
  const byCode = form.getByRole("group", { name: "Add with a link and a code" });
  await byCode.getByLabel("What you call them").fill("Dov");
  await byCode.getByRole("button", { name: "Add to the list" }).click();
  // Three people: two of three is what is offered.
  await form.getByRole("button", { name: "Deal the pieces, any 2 of 3" }).click();
  const made = sam.getByTestId("recovery-code");
  await expect(made).toHaveCount(1, { timeout: 20_000 });
  const link = (await made.getByTestId("recovery-code-link").innerText()).trim();
  const code = (await made.getByTestId("recovery-code-value").innerText()).trim();
  expect(code).toMatch(/^([0-9A-HJKMNP-TV-Z]{5}-){3}[0-9A-HJKMNP-TV-Z]{5}$/);
  await fitsPhone(sam, "Recovery, a link and a code to hand over");

  // A new device finds recovery from the sign-in page.
  const deviceCtx = await browser.newContext();
  const device = await deviceCtx.newPage();
  await device.goto("/vault");
  await device.getByTestId("recover-link").click();
  await expect(device.getByRole("heading", { name: "Recover your vault" })).toBeVisible();
  await device.getByTestId("recover-start").click();
  const request = (await device.getByTestId("recover-code").innerText()).trim();
  const fingerprint = (await device.locator(".recover-fingerprint").innerText()).replace("Fingerprint", "").trim();

  // Dov has no vault: the link, the code, the request. A wrong code opens nothing.
  const dovCtx = await browser.newContext();
  const dov = await dovCtx.newPage();
  const dovWire = recordBodies(dov);
  await dov.goto(link);
  await dov.getByLabel("Your code").fill("00000-00000-00000-00000");
  await dov.getByRole("button", { name: "Open my piece" }).click();
  await expect(dov.getByText(/This link and code open nothing/)).toBeVisible({ timeout: 20_000 });
  await dov.getByLabel("Your code").fill(code.toLowerCase());
  await dov.getByRole("button", { name: "Open my piece" }).click();
  await expect(dov.getByRole("heading", { name: "You hold a piece of Sam's recovery" })).toBeVisible({ timeout: 20_000 });
  await expect(dov.getByTestId("help-piece")).toContainText("One of 3 pieces. Any 2 of them bring Sam's vault back");
  await fitsPhone(dov, "Help someone recover, a piece open");
  await dov.getByLabel("The recovery request Sam gave you").fill(request);
  await expect(dov.getByTestId("recovery-yes-fingerprint")).toContainText(fingerprint);
  await dov.getByRole("button", { name: "The fingerprint is the same, send my piece" }).click();
  await expect(dov.getByText(/Sent, sealed to their new device. 1 of the 2 people needed/)).toBeVisible({ timeout: 20_000 });
  expect(dovWire.join("\n")).not.toContain(code);
  expect(dovWire.join("\n").toUpperCase()).not.toContain(code.replace(/-/g, ""));

  // One piece is not enough; Ana's makes two.
  await expect(device.getByTestId("recover-count")).toHaveText("1 of 2 pieces", { timeout: 20_000 });
  await expect(device.getByTestId("recover-open")).toBeDisabled();
  await sayYes(ana, request, fingerprint);
  await expect(device.getByTestId("recover-count")).toHaveText("2 of 2 pieces", { timeout: 20_000 });
  await openVault(device);
  await openTab(device, "Memories");
  await expect(device.locator(".memory-item-title", { hasText: "Harbour notes" }).first()).toBeVisible();

  // Dov's code still opens Dov's piece of the new deal, with nothing handed over again.
  await dov.goto("/vault");
  await dov.goto(link);
  await dov.getByLabel("Your code").fill(code);
  await dov.getByRole("button", { name: "Open my piece" }).click();
  await expect(dov.getByRole("heading", { name: "You hold a piece of Sam's recovery" })).toBeVisible({ timeout: 20_000 });

  for (const c of [...ctxs, deviceCtx, dovCtx]) await c.close();
});
