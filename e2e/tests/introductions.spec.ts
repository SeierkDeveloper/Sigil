// Introductions in three real browsers: Brook, Cyd and Ada each write a card
// and turn introductions on. Ada's self compares her card with theirs, blinded,
// and ranks them by fit without a name. Nothing is sent until Ada says yes to
// the best one; Brook's vault counts the fit itself and Brook says yes; then
// both see each other's name and their two vaults open an encrypted room on
// their own. Cyd is never told anything. Nothing readable goes through Sigil.

import { expect, test, type Page } from "@playwright/test";
import { createWithWallet, fitsPhone, installWallet, openTab, recordBodies } from "./helpers";

async function writeCard(page: Page, c: { name: string; about: string; seeking: string }) {
  await openTab(page, "Introductions");
  const form = page.getByRole("form", { name: "Your introduction card" });
  await form.getByLabel("Your name, once both of you say yes").fill(c.name);
  for (const [label, text] of [
    ["What you are about", c.about],
    ["What you look for", c.seeking],
  ] as const) {
    const input = form.getByLabel(label);
    await input.fill(text);
    await input.press("Enter");
  }
  await form.getByRole("button", { name: "Save and turn introductions on" }).click();
  await expect(page.getByTestId("intro-card")).toContainText(`Your card, as ${c.name}`, { timeout: 20_000 });
}

test("a self ranks people by fit, sends nothing before a yes, and connects two who both said yes in a room", async ({ browser, baseURL }) => {
  test.setTimeout(330_000);
  const ctxs = [await browser.newContext(), await browser.newContext(), await browser.newContext()];
  for (const c of ctxs) await installWallet(c);
  const [ada, brook, cyd] = await Promise.all(ctxs.map((c) => c.newPage()));
  const sent = [ada, brook, cyd].map((p) => recordBodies(p));

  for (const p of [brook, cyd, ada]) await createWithWallet(p);
  await writeCard(brook, { name: "Brook", about: "industrial designer, sailing, LoRa radio, CANARY-ceramics", seeking: "Rust, embedded firmware" });
  await writeCard(cyd, { name: "Cyd", about: "Sailing, Rust, CANARY-woodwork", seeking: "CANARY-cellist" });
  await writeCard(ada, { name: "Ada", about: "Rust, Sailing, embedded firmware, CANARY-tromsoe", seeking: "Industrial designer, LoRa radio" });

  // Ada's self compares with the pool; the other two vaults answer on their own while open, and Ada's counts on her device.
  await ada.getByRole("button", { name: "Look in the pool now" }).click();
  const rows = ada.getByTestId("intro-suggestion");
  // Two other vaults answer on their own ticks; on a busy CI machine that can take past a minute.
  await expect(rows).toHaveCount(2, { timeout: 150_000 });
  await expect(rows.first()).toContainText("2 things you look for, 2 things they look for in you, 1 thing in common");
  await expect(rows.nth(1)).toContainText("2 things in common");
  await expect(ada.getByTestId("intro-suggestions")).not.toContainText("Brook");
  await expect(ada.getByTestId("intro-suggestions")).not.toContainText("Cyd");
  await fitsPhone(ada, "Introductions, suggestions ranked by fit");

  // Nothing has gone to anyone yet.
  for (const p of [brook, cyd]) await expect(p.getByTestId("intro-request")).toHaveCount(0);

  // Ada says yes to the best fit, with a line.
  await rows.first().getByRole("button", { name: "Introduce me" }).click();
  await rows.first().getByLabel("A line for them, sent with your name").fill("CANARY-buoy, shall we build one");
  await rows.first().getByRole("button", { name: "Send with my yes, as Ada" }).click();
  await expect(ada.getByTestId("intro-sent")).toBeVisible({ timeout: 20_000 });

  // Brook sees who asks, and what fits in Brook's own words, counted by Brook's vault.
  const req = brook.getByTestId("intro-request");
  await expect(req).toContainText("Ada would like to be introduced", { timeout: 20_000 });
  await expect(req).toContainText("CANARY-buoy, shall we build one");
  await expect(req).toContainText("The counts they sent are the same");
  await expect(req.getByRole("list", { name: "They look for, and you are" }).locator("li")).toHaveText(["industrial designer", "LoRa radio"]);
  await expect(req.getByRole("list", { name: "You look for, and they are" }).locator("li")).toHaveText(["Rust", "embedded firmware"]);
  await fitsPhone(brook, "Introductions, a request waiting");
  await req.getByLabel("A line for them, if you say yes").fill("CANARY-yes, gladly");
  await req.getByRole("button", { name: "Say yes, as Brook" }).click();

  // Both said yes: each sees the other, and the two vaults open a room on their own.
  await expect(ada.getByTestId("intro-connected")).toContainText("You and Brook", { timeout: 20_000 });
  await expect(ada.getByTestId("intro-connected")).toContainText("CANARY-yes, gladly");
  await expect(brook.getByTestId("intro-connected")).toContainText("You and Ada", { timeout: 20_000 });
  await expect(cyd.getByTestId("intro-request")).toHaveCount(0);

  await expect(brook.getByTestId("intro-connected").getByRole("button", { name: "Open the room" })).toBeVisible({ timeout: 45_000 });
  await openTab(brook, "Rooms");
  await expect(brook.getByTestId("room-members")).toContainText("Brook (you)", { timeout: 60_000 });
  await expect(brook.getByTestId("room-card")).toContainText("Ada and Brook");
  const box = brook.getByTestId("room-card").getByLabel("Say something");
  await box.fill("CANARY-hello from the introduction");
  await box.press("Enter");
  await openTab(ada, "Rooms");
  await expect(ada.getByTestId("room-line").filter({ hasText: "CANARY-hello from the introduction" })).toBeVisible({ timeout: 30_000 });

  // Nothing readable went through Sigil: no item of any card, no line, no message.
  const wire = sent.flat().filter((b) => b.includes(baseURL!)).join("\n").toLowerCase();
  expect(wire).toContain("/api/intros");
  for (const plain of ["canary-ceramics", "canary-woodwork", "canary-cellist", "canary-tromsoe", "canary-buoy", "canary-yes", "canary-hello", "industrial designer", "lora radio", "embedded firmware"]) {
    expect(wire, plain).not.toContain(plain);
  }

  await openTab(brook, "Read log");
  await expect(brook.getByText("Both said yes: the two vaults were introduced").first()).toBeVisible();
  await openTab(cyd, "Read log");
  await expect(cyd.getByText("Your self answered a comparison, blinded").first()).toBeVisible();
  await expect(cyd.getByText("Both said yes")).toHaveCount(0);
  for (const c of ctxs) await c.close();
});
