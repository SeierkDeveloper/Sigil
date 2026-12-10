// An encrypted room in three real browsers: Sam opens a room and invites Robin
// and Kim by vault code, each says yes and is let in by Sam's open vault with a
// new key, all three talk, Kim keeps the transcript and leaves, the key changes
// and Kim reads nothing that is said after. Nothing readable goes through Sigil.

import { expect, test, type Page } from "@playwright/test";
import { createWithWallet, fitsPhone, installWallet, openTab, recordBodies } from "./helpers";

async function say(page: Page, text: string) {
  const box = page.getByTestId("room-card").getByLabel("Say something");
  await box.fill(text);
  await box.press("Enter");
  await expect(page.getByTestId("room-line").filter({ hasText: text })).toBeVisible({ timeout: 30_000 });
}

test("three selves meet in a room, the key changes when one leaves, and each keeps the transcript", async ({ browser, baseURL }) => {
  test.setTimeout(240_000);
  const ctxs = [await browser.newContext(), await browser.newContext(), await browser.newContext()];
  for (const c of ctxs) await installWallet(c);
  const [sam, robin, kim] = await Promise.all(ctxs.map((c) => c.newPage()));
  const sent = [sam, robin, kim].map((p) => recordBodies(p));
  kim.on("dialog", (d) => void d.accept());

  const codes: string[] = [];
  for (const p of [robin, kim]) {
    await createWithWallet(p);
    await openTab(p, "Folders");
    codes.push((await p.getByTestId("vault-code").innerText()).trim());
  }
  await createWithWallet(sam);

  // Sam opens the room and writes before anyone else is in.
  await openTab(sam, "Rooms");
  await expect(sam.getByText("No rooms yet")).toBeVisible();
  await sam.getByRole("button", { name: "Open a room" }).click();
  const form = sam.getByRole("form", { name: "Open a room" });
  await form.getByLabel("Room name").fill("Quay crew");
  await form.getByLabel("Your name, as the others see it").fill("Sam");
  await form.getByRole("button", { name: "Open the room" }).click();
  const samCard = sam.getByTestId("room-card");
  await expect(samCard).toContainText("Quay crew", { timeout: 20_000 });
  await expect(samCard.getByTestId("room-members")).toHaveText("Sam (you), host");
  await say(sam, "CANARY-lighthouse, written before anyone came in");

  // Each invite goes vault to vault; the invited owner says yes, and Sam's open vault lets them in with a new key.
  const names = ["Robin", "Kim"];
  for (const [i, page] of [robin, kim].entries()) {
    await samCard.getByRole("button", { name: "Invite a vault" }).click();
    const invite = sam.getByRole("form", { name: "Invite a vault" });
    await invite.getByLabel("Their vault code").fill(codes[i]);
    await invite.getByLabel("A line for them").fill("Planning the harbour-works");
    await invite.getByRole("button", { name: "Send the invite" }).click();
    await expect(samCard.getByTestId("room-pending")).toContainText("no answer yet", { timeout: 20_000 });

    await openTab(page, "Rooms");
    const card = page.getByTestId("room-invite");
    await expect(card).toContainText("Sam invites you to Quay crew", { timeout: 20_000 });
    await expect(card).toContainText("Planning the harbour-works");
    await card.getByLabel("Your name, as the others see it").fill(names[i]);
    if (i === 0) await fitsPhone(page, "Rooms, an invite waiting");
    await card.getByRole("button", { name: "Say yes and join" }).click();
    await expect(page.getByTestId("room-members")).toContainText(`${names[i]} (you)`, { timeout: 45_000 });
    await expect(samCard.getByTestId("room-members")).toContainText(names[i], { timeout: 20_000 });
    if (i === 0) await say(robin, "Robin here, CANARY-breakwater");
  }
  await expect(samCard.getByTestId("room-members").locator("li")).toHaveText(["Sam (you), host", "Robin", "Kim"]);

  // All three talk. A joiner reads nothing from before its own epoch.
  await say(robin, "Welcome Kim, CANARY-mooring");
  await say(kim, "Kim here, CANARY-driftwood");
  await expect(sam.getByTestId("room-line")).toHaveCount(4, { timeout: 20_000 });
  await expect(robin.getByTestId("room-line").filter({ hasText: "CANARY-driftwood" })).toBeVisible({ timeout: 20_000 });
  await expect(robin.getByTestId("room-card")).not.toContainText("CANARY-lighthouse");
  await expect(kim.getByTestId("room-card")).not.toContainText("CANARY-breakwater");
  await expect(kim.getByTestId("room-card")).not.toContainText("CANARY-lighthouse");
  await fitsPhone(sam, "Rooms, a room with three members");

  // Kim keeps the transcript, then leaves. Sam's next message changes the key first.
  await kim.getByTestId("room-card").getByRole("button", { name: "Keep the transcript" }).click();
  await expect(kim.getByTestId("room-card").getByRole("button", { name: "Open the transcript" })).toBeVisible({ timeout: 20_000 });
  await kim.getByTestId("room-card").getByRole("button", { name: "Leave the room" }).click();
  await expect(kim.getByTestId("room-card")).toContainText("You left", { timeout: 20_000 });
  await expect(samCard.getByTestId("room-event").filter({ hasText: "Kim left" })).toBeVisible({ timeout: 20_000 });
  await say(sam, "Only two now, CANARY-anchorage");
  await expect(robin.getByTestId("room-line").filter({ hasText: "CANARY-anchorage" })).toBeVisible({ timeout: 20_000 });
  await expect(samCard.getByTestId("room-members").locator("li")).toHaveText(["Sam (you), host", "Robin"]);
  await expect(samCard).toContainText("The room key is number 4");

  // Kim's vault stays open on the room and still reads nothing that came after.
  await kim.waitForTimeout(7000);
  await expect(kim.getByTestId("room-card")).not.toContainText("CANARY-anchorage");
  await expect(kim.getByTestId("room-card")).toContainText("CANARY-driftwood");

  // Each member holds the transcript: Kim's is a memory in Kim's own vault, with the leave in it.
  await kim.getByTestId("room-card").getByRole("button", { name: "Open the transcript" }).click();
  await expect(kim.getByText("Kim: Kim here, CANARY-driftwood").first()).toBeVisible({ timeout: 20_000 });
  await expect(kim.getByText("Kim left").first()).toBeVisible();
  await robin.getByTestId("room-card").getByRole("button", { name: "Keep the transcript" }).click();
  await expect(robin.getByTestId("room-card").getByRole("button", { name: "Open the transcript" })).toBeVisible({ timeout: 20_000 });
  await robin.getByTestId("room-card").getByRole("button", { name: "Open the transcript" }).click();
  await expect(robin.getByText("Sam: Only two now, CANARY-anchorage").first()).toBeVisible({ timeout: 20_000 });

  // Nothing readable went through Sigil.
  const wire = sent.flat().filter((b) => b.includes(baseURL!)).join("\n").toLowerCase();
  expect(wire).toContain("/api/rooms");
  for (const plain of ["canary-lighthouse", "canary-breakwater", "canary-mooring", "canary-driftwood", "canary-anchorage", "quay crew", "harbour-works"]) expect(wire, plain).not.toContain(plain);

  await openTab(robin, "Read log");
  await expect(robin.getByText("A message was written in a room, encrypted between the members").first()).toBeVisible();
  await expect(robin.getByText("A room's key was changed after a member left").first()).toBeVisible();
  for (const c of ctxs) await c.close();
});
