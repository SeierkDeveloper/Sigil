// Zero-knowledge proofs of a fact, made in the vault and checked by someone
// with no vault in another browser: a date before a day, a number at least a
// threshold, a line that is one of a list and membership of a team space. The
// values stay on the owner's device: they are not in the proof, its link, the
// page that checks it or any request either browser sends. A changed proof
// does not pass, and each form fits a phone.

import { expect, test, type Page } from "@playwright/test";
import { createWithWallet, fitsPhone, installWallet, openTab, recordBodies, writeMemory } from "./helpers";

const SECRET = "CANARY-zk-passport-Z9911";
const HIDDEN = ["1990-04-02", "87,350", "87350", SECRET];

async function makeProof(page: Page, title: RegExp | string): Promise<{ link: string; id: string }> {
  const prove = page.locator("#prove");
  await prove.getByRole("button", { name: "Make the proof" }).click();
  const row = page.getByTestId("proof-row").filter({ hasText: title });
  await expect(row).toHaveAttribute("data-zk", "true", { timeout: 60_000 });
  await expect(prove.getByText(/Proved on this device in [\d.]+ seconds/)).toBeVisible();
  await expect(row).toHaveAttribute("data-sealed", "true", { timeout: 30_000 });
  await row.getByRole("button", { name: "Make a share link" }).click();
  const link = (await row.getByTestId("proof-link").innerText()).trim();
  expect(link).toMatch(/\/verify\?proof=[A-Za-z0-9_-]+$/);
  return { link, id: link.split("proof=")[1] };
}

test("zero-knowledge proofs of a date, a number, a list and a team space, checked in another browser with the values hidden", async ({ browser, baseURL }) => {
  const ctx = await browser.newContext();
  await installWallet(ctx);
  const page = await ctx.newPage();
  const wire = recordBodies(page);
  await createWithWallet(page);
  await writeMemory(page, { title: "Passport", body: `Born: 1990-04-02\nIncome: 87,350\nCountry: Sweden\nNumber: ${SECRET}` });

  // A team space to prove membership of.
  await openTab(page, "Agents");
  await page.getByRole("button", { name: "New space" }).click();
  const form = page.getByRole("form", { name: "New space" });
  await form.getByLabel("Name of the space").fill("Research");
  await form.getByLabel("Your name in it").fill("Sam");
  await form.getByRole("button", { name: "Make the space" }).click();
  await expect(page.locator(".space-card", { hasText: "Research" })).toBeVisible();

  await openTab(page, "Proof");
  const prove = page.locator("#prove");

  // A date before a day.
  await prove.getByRole("button", { name: "A date or an age" }).click();
  await prove.getByLabel("Memory").selectOption({ label: "Passport" });
  await prove.getByRole("button", { name: "Before a day" }).click();
  await prove.getByLabel("Day").fill("2000-01-01");
  await expect(prove.getByTestId("prove-preview")).toContainText("Born is before 1 January 2000");
  await expect(prove.getByTestId("prove-preview")).toContainText("The date itself");
  await fitsPhone(page, "Proof tab, a date");
  const date = await makeProof(page, "Born is before 1 January 2000");

  // A number at least a threshold.
  await prove.getByRole("button", { name: "A number" }).click();
  await prove.getByLabel("Memory").selectOption({ label: "Passport" });
  await expect(prove.getByLabel("Field")).toHaveValue(/\d+/);
  await prove.getByLabel("Number").fill("50000");
  await expect(prove.getByTestId("prove-preview")).toContainText("Income is at least 50,000");
  await fitsPhone(page, "Proof tab, a number");
  const number = await makeProof(page, "Income is at least 50,000");

  // A claim the value does not meet is refused before any proof is made.
  await prove.getByLabel("Number").fill("90000");
  await prove.getByRole("button", { name: "Make the proof" }).click();
  await expect(prove.getByRole("alert")).toContainText("That claim would not be true");

  // One of a list.
  await prove.getByRole("button", { name: "One of a list" }).click();
  await prove.getByLabel("Memory").selectOption({ label: "Passport" });
  await prove.getByLabel("Field").selectOption({ label: "Country" });
  await prove.getByLabel("The list").fill("Norway\nSweden\nDenmark");
  await expect(prove.getByTestId("prove-preview")).toContainText("Which of the 3 it is");
  await fitsPhone(page, "Proof tab, one of a list");
  const list = await makeProof(page, "Country is one of Norway, Sweden or Denmark");

  // A member of the team space.
  await prove.getByRole("button", { name: "A team space" }).click();
  await prove.getByLabel("Team space").selectOption({ label: "Research" });
  await expect(prove.getByTestId("prove-preview")).toContainText("Which member of the space this vault is");
  await fitsPhone(page, "Proof tab, a team space");
  const member = await makeProof(page, "Member of the team space Research");

  // Someone with no vault opens each link.
  const visitorCtx = await browser.newContext({ acceptDownloads: true });
  const visitor = await visitorCtx.newPage();
  const visitorWire = recordBodies(visitor);
  const result = visitor.getByTestId("document-result");
  for (const [p, headline, hidden] of [
    [date, "Born is before 1 January 2000", "The date itself"],
    [number, "Income is at least 50,000", "The number itself"],
    [list, "Country is one of Norway, Sweden or Denmark", "Which of the 3 it is"],
    [member, "Member of the team space Research", "Which member of the space this vault is"],
  ] as const) {
    await visitor.goto(p.link);
    await expect(result).toHaveAttribute("data-ok", "true", { timeout: 60_000 });
    await expect(result).toContainText("A zero-knowledge proof of a fact");
    await expect(result.getByTestId("document-headline")).toHaveText(headline);
    await expect(result.getByTestId("document-parts")).toContainText(hidden);
    await expect(result).toContainText("The zero-knowledge proof holds for this claim");
    for (const h of HIDDEN) await expect(visitor.locator("body")).not.toContainText(h);
    // The shared proof itself, as the link serves it.
    const text = await (await visitor.request.get(`${baseURL}/api/proofs/${p.id}`)).text();
    for (const h of HIDDEN) expect(text).not.toContain(h);
    expect(p.link).not.toMatch(/1990|87350|CANARY/);
  }

  // A proof with one byte changed does not pass.
  const proofText = await (await visitor.request.get(`${baseURL}/api/proofs/${number.id}`)).text();
  const forged = JSON.parse(proofText) as { proof: { bytes: string } };
  const at = 400;
  forged.proof.bytes = forged.proof.bytes.slice(0, at) + (forged.proof.bytes[at] === "A" ? "B" : "A") + forged.proof.bytes.slice(at + 1);
  await visitor.goto("/verify#proof");
  await visitor.getByLabel("A signed file").setInputFiles({ name: "forged.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(forged)) });
  await expect(result).toHaveAttribute("data-ok", "false", { timeout: 60_000 });
  await expect(result).toContainText("does not hold for this claim");

  // Four proofs in the vault's list, each a zero-knowledge proof.
  await expect(page.locator('[data-testid="proof-row"][data-zk="true"]')).toHaveCount(4);

  const sent = [...wire, ...visitorWire].filter((b) => b.includes(baseURL!)).join("\n");
  for (const h of HIDDEN) expect(sent, h).not.toContain(h);
  await ctx.close();
  await visitorCtx.close();
});
