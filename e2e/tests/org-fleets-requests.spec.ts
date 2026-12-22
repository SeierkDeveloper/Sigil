// Fleets and data requests of an organisation, in real browsers and with the
// built connector. Sam makes Northwind and a fleet of two agents that share one
// folder. The agents work through MCP: one writes and hands a task over, the
// other accepts it, runs into its budget, and is stopped by a pause. Everything
// is a line under Who read what. Then a person asks to see their data, and
// another time to have it deleted: Sam's browser finds it, Sam chooses, and the
// receipt is checked on /verify by a browser that never signed in.

import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { connectMcp, createWithWallet, fitsPhone, installWallet, openTab, recordBodies, textOf } from "./helpers";

const CANARY = "CANARY-fleets-e2e-88fa";
const PERSON = "Zdenka Quillfeather";

type Card = ReturnType<Page["getByTestId"]>;

async function makeAgent(page: Page, name: string, first: boolean): Promise<string> {
  await openTab(page, "Agents");
  await page.getByRole("button", { name: first ? "Make the first agent vault" : "Make an agent vault" }).click();
  const form = page.getByRole("form", { name: "Make an agent vault" });
  await form.getByLabel("Name in your vault").fill(name);
  await form.getByRole("button", { name: "Make the agent key" }).click();
  const key = (await page.getByTestId("app-key").innerText()).trim();
  await page.getByLabel("I have copied the agent key.").check();
  await page.getByRole("button", { name: "Done" }).click();
  return key;
}

async function makeFolder(card: Card, name: string, agents: string) {
  await card.getByRole("button", { name: "New folder" }).click();
  const form = card.getByRole("form", { name: "New folder" });
  await form.getByLabel("Name of the folder").fill(name);
  await form.getByLabel("Agents").selectOption({ label: agents });
  await form.getByRole("button", { name: "Make the folder" }).click();
  await expect(card.getByTestId("org-folder").filter({ hasText: name })).toBeVisible();
}

async function writeTo(card: Card, folder: string, title: string, body: string) {
  const f = card.getByTestId("org-folder").filter({ hasText: folder });
  await f.getByRole("button", { name: "Write a memory" }).click();
  const form = f.getByRole("form", { name: `Write to ${folder}` });
  await form.getByLabel("Title").fill(title);
  await form.getByLabel("Memory").fill(body);
  await form.getByRole("button", { name: "Save to the folder" }).click();
  await expect(form).toBeHidden();
}

const section = (card: Card, name: string) => card.getByRole("button", { name, exact: true }).click();

/** Checks a receipt file on /verify, waiting for its hour to be sealed (four seconds on the test node). */
async function verify(page: Page, file: string) {
  await expect(async () => {
    await page.goto("/verify");
    await page.getByLabel("A signed file").setInputFiles(file);
    await expect(page.getByTestId("document-result")).toHaveAttribute("data-ok", "true", { timeout: 4000 });
  }).toPass({ timeout: 45_000 });
}

test("a fleet hands over a task, meets its budget and a pause; a person's data is shown, deleted and proved by a receipt", async ({ browser, baseURL }) => {
  test.setTimeout(240_000);
  const ctx = await browser.newContext({ acceptDownloads: true });
  await installWallet(ctx);
  const sam = await ctx.newPage();
  const wire = recordBodies(sam);
  await createWithWallet(sam);
  const scoutKey = await makeAgent(sam, "Scout", true);
  const writerKey = await makeAgent(sam, "Writer", false);

  await openTab(sam, "Organisations");
  await sam.getByRole("button", { name: "Make an organisation" }).click();
  const make = sam.getByRole("form", { name: "New organisation" });
  await make.getByLabel("Name of the organisation").fill("Northwind");
  await make.getByLabel("Your name in it").fill("Sam");
  await make.getByRole("button", { name: "Make the organisation" }).click();
  const card = sam.getByTestId("org-card").filter({ hasText: "Northwind" });
  await expect(card.getByTestId("org-my-role")).toHaveText("Owner");
  await makeFolder(card, "Clients", "Read and write");
  await makeFolder(card, "Finance", "Read");
  await writeTo(card, "Clients", `${PERSON}, contact`, `Rings on Tuesdays. ${CANARY}`);
  await writeTo(card, "Clients", "Letter of March", `From zdenka@quill.example, about paper. ${CANARY}`);
  await writeTo(card, "Clients", "Opening hours", "Nine to five.");
  await writeTo(card, "Finance", "Refund", `Paid back to ${PERSON}. ${CANARY}`);
  await section(card, "People and agents");
  for (const name of ["Scout", "Writer"]) {
    await card.getByRole("button", { name: "Add an agent of yours" }).click();
    const add = card.getByRole("form", { name: "Add an agent" });
    await add.getByLabel("One of your agents").selectOption({ label: name });
    await add.getByRole("button", { name: "Add the agent" }).click();
    await expect(card.getByTestId("org-member").filter({ hasText: name })).toContainText("Agent of Sam");
  }

  // The fleet: two agents, one folder. They lose the other, which gets a new key.
  await section(card, "Fleets");
  await expect(card.getByText("No fleets yet.")).toBeVisible();
  await card.getByRole("button", { name: "New fleet" }).click();
  const form = card.getByRole("form", { name: "New fleet" });
  await form.getByLabel("Name of the fleet").fill("Client desk");
  await form.getByLabel("Scout").check();
  await form.getByLabel("Writer").check();
  await form.getByLabel("Clients").check();
  await expect(form.getByTestId("org-fleet-rekey")).toContainText('"Finance"');
  await form.getByRole("button", { name: "Make the fleet" }).click();
  await expect(card.getByText(/The fleet "Client desk" is ready\. "Finance" has a new key, with 1 memory encrypted again\./)).toBeVisible();
  const fleet = card.getByTestId("org-fleet").filter({ hasText: "Client desk" });
  await expect(fleet).toContainText("Shares Clients.");
  await expect(fleet.getByTestId("org-fleet-agent")).toHaveCount(2);

  // The agents, through the connector.
  const scout = await connectMcp(scoutKey, baseURL!);
  const writer = await connectMcp(writerKey, baseURL!);
  const call = async (who: typeof scout, name: string, args: Record<string, unknown> = {}) => textOf(await who.callTool({ name, arguments: args }));
  const listed = await call(scout, "list_organisations");
  expect(listed).toContain("Clients (read and write, 3 memories)");
  expect(listed).not.toContain("Finance");
  const hits = await call(scout, "search_organisation", { query: "letter of march" });
  const letter = /id: ([A-Za-z0-9_-]+) \| Northwind, Clients/.exec(hits)![1];
  expect(await call(scout, "hand_off_task", { to: "Writer", task: `Answer this letter by Friday. ${CANARY}`, memories: [letter] })).toContain("Handed to Writer in Northwind");
  const waiting = await call(writer, "check_handoffs");
  expect(waiting).toContain("Answer this letter by Friday.");
  const task = /Task ([A-Za-z0-9_-]+) from Scout/.exec(waiting)![1];
  expect(await call(writer, "answer_handoff", { id: task, accept: true })).toBe("Accepted the task from Scout.");
  expect(await call(writer, "read_organisation_memory", { ids: [letter] })).toContain("about paper");

  // A budget of one read: used already, so the next one is refused before anything is served.
  await fleet.getByRole("button", { name: "Budget of Writer" }).click();
  const budget = fleet.getByRole("form", { name: "Budget of Writer" });
  await budget.getByLabel("Reads a day").fill("1");
  await budget.getByLabel("Writes a day").fill("5");
  await budget.getByRole("button", { name: "Save the budget" }).click();
  await expect(fleet.getByTestId("org-fleet-agent").filter({ hasText: "Writer" })).toContainText("1 of 1 read and 0 of 5 writes today");
  expect(await call(writer, "read_organisation_memory", { ids: [letter] })).toContain("The budget of this agent or of its fleet");
  await fitsPhone(sam, "Organisations, fleets");

  // The task shows its state, and opens for the owner of the agent that received it.
  const row = card.getByTestId("org-handoff");
  await section(card, "Folders");
  await section(card, "Fleets");
  await expect(row).toHaveAttribute("data-state", "accepted");
  await row.getByRole("button", { name: "Open the task" }).click();
  await expect(row.getByTestId("org-handoff-task")).toContainText("Answer this letter by Friday.");

  // A pause of the whole fleet stops both at once.
  await fleet.getByRole("button", { name: "Pause the fleet" }).click();
  await expect(fleet).toHaveAttribute("data-paused", "true");
  expect(await call(scout, "write_organisation_memory", { title: "x", body: "y", folder: "Clients" })).toMatch(/paused/i);
  await fleet.getByRole("button", { name: "Resume the fleet" }).click();
  await expect(fleet).toHaveAttribute("data-paused", "false");
  expect(await call(scout, "write_organisation_memory", { title: "Call back", body: "On Monday.", folder: "Clients" })).toContain('Saved "Call back" in Clients, Northwind');

  // The trail of the fleet, filtered, sealed and checked in the browser.
  await section(card, "Who read what");
  const log = card.getByTestId("org-log");
  await log.getByLabel("Reads only").uncheck();
  await log.getByLabel("Fleet").selectOption({ label: "Client desk" });
  const rows = log.getByTestId("org-log-row");
  await expect(rows.filter({ hasText: "Scout, agent of Sam handed a task to Writer, agent of Sam with 1 memory" })).toBeVisible();
  await expect(rows.filter({ hasText: "Writer, agent of Sam accepted the task from Scout" })).toBeVisible();
  await expect(rows.filter({ hasText: 'Writer, agent of Sam was refused 1 read in "Clients": over the budget of the agent for the day' })).toBeVisible();
  await expect(rows.filter({ hasText: 'Sam paused the fleet "Client desk"' })).toBeVisible();
  await expect(rows.filter({ hasText: 'Sam resumed the fleet "Client desk"' })).toBeVisible();
  await expect(rows.filter({ hasText: "Sam set the budget of Writer, agent of Sam to 1 read and 5 writes a day" })).toBeVisible();
  const refused = rows.filter({ hasText: "was refused 1 read" });
  await expect(async () => {
    await log.getByLabel("Reads only").click();
    await log.getByLabel("Reads only").click();
    await expect(refused).toHaveAttribute("data-sealed", "true", { timeout: 1500 });
  }).toPass({ timeout: 45_000 });
  await refused.getByRole("button", { name: "Verify" }).click();
  await expect(refused.getByTestId("org-log-check")).toContainText("This line is in its hour's seal");
  await fitsPhone(sam, "Organisations, the trail of a fleet");

  // A request to see: found in the browser, chosen by hand, one file and a receipt.
  await section(card, "Data requests");
  await expect(card.getByText("No requests yet.")).toBeVisible();
  const ask = async (kind: string) => {
    await card.getByRole("button", { name: "New request" }).click();
    const f = card.getByRole("form", { name: "New data request" });
    await f.getByLabel(kind).check();
    await f.getByLabel("The person's name").fill(PERSON);
    await f.getByLabel("Other ways they are written, one per line").fill("zdenka@quill.example");
    await f.getByRole("button", { name: "Open the request" }).click();
    const open = card.locator('[data-testid="org-request"][data-state="open"]');
    await open.getByRole("button", { name: "Search the folders" }).click();
    return open;
  };
  const see = await ask("To see their data");
  await expect(see.getByTestId("org-request-coverage")).toContainText("Clients (4 memories) and Finance (1 memory)");
  await expect(see.getByTestId("org-request-hit")).toHaveCount(3);
  const makeFile = see.getByRole("button", { name: "Make the file and the receipt" });
  await expect(makeFile).toBeDisabled();
  await see.getByRole("button", { name: "Choose the 3 that name them" }).click();
  await see.getByLabel("I looked through what was found, and this is my choice").check();
  await fitsPhone(sam, "Organisations, a data request");
  await makeFile.click();
  const answered = card.getByTestId("org-request-answered");
  await expect(answered).toContainText("The file for the person is ready, with 3 memories.");
  const save = async (name: string, where = answered) => {
    const [d] = await Promise.all([sam.waitForEvent("download"), where.getByRole("button", { name }).click()]);
    const at = test.info().outputPath(d.suggestedFilename());
    await d.saveAs(at);
    return at;
  };
  const bundle = await save("Save the file");
  const seen = await save("Save the receipt");
  expect(await readFile(bundle, "utf8")).toContain("Rings on Tuesdays.");
  expect(await readFile(seen, "utf8")).not.toContain("Tuesdays");

  // Checked by someone with no account.
  const outCtx = await browser.newContext();
  const out = await outCtx.newPage();
  await verify(out, seen);
  await expect(out.getByTestId("document-headline")).toContainText(`Northwind answered a request from ${PERSON} to see their data: 3 memories handed over`);
  await expect(out.getByTestId("document-coverage")).toContainText("Clients: 4 memories, 2 found, 2 handed over");
  await out.getByLabel("The file that came with it").setInputFiles(bundle);
  await expect(out.getByTestId("document-file-check")).toContainText("This is the file the receipt was made for");

  // A request to delete: the memories go, for everyone and for the agents.
  await openTab(sam, "Memories");
  await openTab(sam, "Organisations");
  await section(card, "Data requests");
  const erase = await ask("To have their data deleted");
  await expect(erase.getByTestId("org-request-hit")).toHaveCount(3);
  await erase.getByTestId("org-request-hit").filter({ hasText: "Refund" }).getByRole("button", { name: "Read it whole" }).click();
  await expect(erase.getByTestId("org-request-hit").filter({ hasText: "Refund" })).toContainText("Paid back to");
  await erase.getByLabel(`${PERSON}, contact`).check();
  await erase.getByLabel("Letter of March").check();
  await erase.getByLabel("I looked through what was found, and this is my choice").check();
  await erase.getByRole("button", { name: "Delete 2 memories and make the receipt" }).click();
  await expect(answered).toContainText("2 memories deleted, with the sealed text of 1 task.");
  const gone = await save("Save the receipt");
  await verify(out, gone);
  await expect(out.getByTestId("document-headline")).toContainText("to have their data deleted: 2 memories deleted");
  await expect(out.getByTestId("document-coverage")).toContainText("Finance: 1 memory, 1 found, 0 deleted");
  await fitsPhone(out, "Verify, a receipt for a data request");
  // A receipt that claims more does not pass.
  const forged = JSON.parse(await readFile(gone, "utf8"));
  forged.body.chosen = 3;
  await out.locator("#doc-text").fill(JSON.stringify(forged));
  await out.locator(".document-checker").getByRole("button", { name: "Check it" }).click();
  await expect(out.getByTestId("document-result")).toHaveAttribute("data-ok", "false");
  const left = await call(scout, "read_organisation_memory", { ids: [letter] });
  expect(left).toContain("Not found in any folder this agent may read");
  await section(card, "Folders");
  await expect(card.getByTestId("org-folder").filter({ hasText: "Clients" }).getByTestId("org-folder-rule")).toContainText("2 memories.");

  // Nothing readable went through Sigil: no memory, no task, no name.
  expect(wire.join("\n")).not.toContain(CANARY);
  expect(wire.join("\n")).not.toContain("Quillfeather");
  await scout.close();
  await writer.close();
  await outCtx.close();
  await ctx.close();
});
