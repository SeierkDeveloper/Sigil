// A legacy self that speaks in the owner's voice, in three real browsers: Sam
// writes in two folders, names Ana and Ben, writes something for each of them
// and lets the legacy self speak in his voice. Before the release each sees
// only that there are words and a voice. Sam stays away for the whole period
// (a legacy day is 25 ms on the test server), the two act together, and each
// opens their own bundle: their own words, a voice that quotes only from the
// folder they received, and answers that end up sealed in Sam's read log.
// The model provider is played by the test, so no call leaves the machine,
// and nothing readable goes through Sigil.

import { expect, test, type Page } from "@playwright/test";
import { addFolder, createWithWallet, installWallet, mockModel, openTab, recordBodies, setUpModel, writeMemory } from "./helpers";

const FAMILY = "CANARY-voice-e2e-family-5d1";
const WORK = "CANARY-voice-e2e-work-c07";
const FOR_ANA = "CANARY-voice-e2e-for-ana-9aa";
const FOR_BEN = "CANARY-voice-e2e-for-ben-3f4";
const MODEL_KEY = "sk-ant-e2e-CANARY-voice-key";

// Short sentences, no capitals, contractions: enough of Sam's own writing to count habits from.
const DIARY = [
  "walked the dog. rain again. didn't mind it.",
  "bees are fine. the hive is loud. can't wait for june.",
  "called mum. she's well. we talked for an hour.",
  "fixed the gate. it's not pretty. it holds.",
  "read all night. didn't sleep. no regrets.",
  "we planted beans. they're up already. so quick.",
  "long day. short walk. early bed.",
  "the roof leaks. i'll fix it. not today.",
  "snow came early. the car won't start. i walked instead.",
  "made soup. too much salt. ate it anyway.",
  "the neighbour waved. i waved back. that's enough for one day.",
  "wrote a little. deleted most. kept one line.",
  "the kettle broke. i boiled water in a pan. it's fine.",
  "ana came by. we didn't talk much. it was good.",
].join(" ");

async function unlock(page: Page) {
  await page.goto("/vault");
  await page.getByTestId("method-wallet").click();
  await expect(page.getByRole("heading", { name: "Your vault", exact: true })).toBeVisible();
}

async function legacyTab(page: Page) {
  await unlock(page);
  await openTab(page, "Legacy");
}

test("a legacy self answers two people in the owner's voice, each from what was left for them alone", async ({ browser }) => {
  test.setTimeout(300_000);
  const [samCtx, anaCtx, benCtx] = await Promise.all([browser.newContext(), browser.newContext(), browser.newContext()]);
  for (const c of [samCtx, anaCtx, benCtx]) await installWallet(c);
  let sam = await samCtx.newPage();
  const ana = await anaCtx.newPage();
  const ben = await benCtx.newPage();
  const wires = [recordBodies(sam), recordBodies(ana), recordBodies(ben)];

  // Ana and Ben make a vault each and read out their codes.
  const codes: string[] = [];
  for (const p of [ana, ben]) {
    await createWithWallet(p);
    await openTab(p, "Folders");
    codes.push((await p.getByTestId("vault-code").innerText()).trim());
  }

  // Sam writes in two folders and sets up the AI self.
  await createWithWallet(sam);
  await addFolder(sam, "Work");
  await writeMemory(sam, { title: "Diary", body: DIARY });
  await writeMemory(sam, { title: "The bees", body: `the summer house is where we kept the bees. ${FAMILY} i loved it there.` });
  await writeMemory(sam, { title: "Handover", body: `the handover notes are in the grey folder. ${WORK} ask the others.`, folder: "Work" });
  await setUpModel(sam, { key: MODEL_KEY, name: "Sam's AI self", folders: ["Notes", "Work"] });

  // The plan: Ana receives Notes, Ben receives Work, both may talk to the AI self, and it takes both of them.
  await openTab(sam, "Legacy");
  const form = sam.getByRole("form", { name: "Legacy plan" });
  await form.getByLabel("Your name, as they will see it").fill("Sam");
  await form.getByLabel("Release after this long without a sign of you").selectOption({ label: "3 months" });
  for (const [i, name] of ["Ana", "Ben"].entries()) {
    if (!(await form.locator(".legacy-add").isVisible())) await form.getByRole("button", { name: "Add by vault code" }).click();
    await form.locator(".legacy-add").getByLabel("What you call them").fill(name);
    await form.getByLabel("Their vault code").fill(codes[i]);
    await expect(form.locator(".legacy-add .fingerprint")).toBeVisible();
    await form.getByRole("button", { name: `Add ${name}` }).click();
  }
  const cards = form.locator(".legacy-person-card");
  await expect(cards).toHaveCount(2);
  const gets = [
    { card: cards.nth(0), name: "Ana", folder: "Notes", not: "Work", words: `Dear Ana,\n\nthe hive is yours now. ${FOR_ANA} look after it.\n\nWith love,\nSam` },
    { card: cards.nth(1), name: "Ben", folder: "Work", not: "Notes", words: `Ben, the office keys are in the drawer. ${FOR_BEN} thank you for everything.` },
  ];
  for (const g of gets) {
    await g.card.getByLabel(g.folder, { exact: true }).check();
    await g.card.getByLabel(g.not, { exact: true }).uncheck();
    await g.card.getByLabel(/May talk to your AI self/).check();
    await g.card.getByLabel(`Words you leave for ${g.name}`).fill(g.words);
  }
  await form.getByLabel("People needed to open it").selectOption({ label: "2 of 2" });

  // The voice is on for a new plan, and Sam sees what the legacy self will be told, counted in this browser.
  await expect(form.getByLabel(/My legacy self speaks in my voice/)).toBeChecked();
  const preview = form.getByTestId("legacy-voice-preview");
  await expect(preview).toContainText("Writes short sentences");
  await expect(preview).toContainText("Starts sentences without a capital letter.");
  await expect(preview).toContainText("Uses contractions");
  await form.getByLabel(/Leave my model key/).check();
  await form.getByRole("button", { name: "Seal the plan" }).click();
  await expect(sam.getByTestId("legacy-due")).toBeVisible();
  await expect(sam.locator(".legacy-person").first()).toContainText("which speaks in your voice");
  await expect(sam.locator(".legacy-person").first()).toContainText("You wrote them something.");

  // Before any release: each sees that there are words and a voice, and nothing of what they say.
  for (const p of [ana, ben]) {
    await legacyTab(p);
    const named = p.locator(".legacy-trusted-plan");
    await expect(named).toContainText("which speaks in their voice");
    await expect(named).toContainText("Sam wrote something for you");
    await expect(named).toContainText("Nothing can be opened while Sam is active");
    await expect(p.getByTestId("legacy-words")).toHaveCount(0);
    for (const secret of [FOR_ANA, FOR_BEN, FAMILY, WORK]) await expect(p.locator("body")).not.toContainText(secret);
  }

  // Sam goes away for the whole period.
  await sam.close();
  await ana.waitForTimeout(3500);

  // It takes both: each asks, each passes their share to the other, each opens their own bundle.
  for (const p of [ana, ben]) {
    await legacyTab(p);
    await p.getByTestId("legacy-release").getByRole("button", { name: "Ask for a release" }).click();
    await expect(p.getByTestId("legacy-release").getByRole("button", { name: "Ask for a release" })).toHaveCount(0);
  }
  for (const p of [ana, ben]) {
    await legacyTab(p);
    await p.getByTestId("legacy-release").getByRole("button", { name: "Pass my share" }).click();
    await expect(p.getByTestId("legacy-release")).toContainText("Passed.");
  }

  const asks = [
    { page: ana, mine: FOR_ANA, theirs: FOR_BEN, folder: FAMILY, other: WORK, memory: "The bees", question: "What about the bees?", reply: "the hive is yours now. look after it [1]." },
    { page: ben, mine: FOR_BEN, theirs: FOR_ANA, folder: WORK, other: FAMILY, memory: "Handover", question: "Where are the keys?", reply: "in the drawer. thank you [1]." },
  ];
  for (const a of asks) {
    const p = a.page;
    await legacyTab(p);
    const release = p.getByTestId("legacy-release");
    await expect(release).toContainText("2 of 2 in hand");
    await release.getByRole("button", { name: "Combine and open" }).click();
    const viewer = p.getByTestId("legacy-viewer");

    // Their own words, exactly as written, and the folder left to them. Not the other person's words or folder.
    await expect(viewer.getByTestId("legacy-words")).toContainText(a.mine);
    await expect(viewer.getByTestId("legacy-words")).toContainText("Nothing here was written by an AI.");
    await viewer.getByRole("button", { name: a.memory }).click();
    await expect(viewer).toContainText(a.folder);
    await expect(viewer).not.toContainText(a.theirs);
    await expect(viewer).not.toContainText(a.other);

    // Told plainly, before the first question, that it is an AI in Sam's voice.
    await expect(viewer.locator(".legacy-self .eyebrow")).toHaveText("Legacy mode");
    await expect(viewer.getByTestId("legacy-in-voice")).toContainText("It writes the way Sam wrote");
    await expect(viewer.getByTestId("legacy-in-voice")).toContainText("It is an AI and not Sam");

    // The provider is played by the test. The prompt carries the voice, this person's words and folder, and nothing of the other's.
    const calls = await mockModel(p, () => a.reply);
    await viewer.getByLabel("Your question").fill(a.question);
    await viewer.getByRole("button", { name: "Ask", exact: true }).click();
    await expect(viewer.locator(".chat-turn").last()).toContainText(a.reply);
    expect(calls).toHaveLength(1);
    const system = calls[0].system;
    expect(system).toContain("legacy mode");
    expect(system).toContain("<voice>");
    expect(system).toContain("Writes short sentences");
    expect(system).toContain("say plainly that you are an AI speaking in their voice");
    expect(system).toContain(a.mine);
    expect(system).not.toContain(a.theirs);
    expect(system).not.toContain(a.other);
  }

  // Sam comes back: the plan closes, and both answers are in the read log, sealed to Sam's vault and marked as given in his voice.
  sam = await samCtx.newPage();
  wires.push(recordBodies(sam));
  await unlock(sam);
  await expect(sam.getByText(/While you were away your legacy plan reached the end of its period/)).toBeVisible();
  await openTab(sam, "Read log");
  const asked = sam.locator(".log-row", { hasText: "Your AI self answered a question in legacy mode" });
  await expect(asked).toHaveCount(2);
  const notes: string[] = [];
  for (const i of [0, 1]) {
    const row = asked.nth(i);
    await row.getByRole("button", { name: "Show the question and answer" }).click();
    await expect(row.getByTestId("ask-note")).toContainText("Answered in your voice, as your plan allows.");
    await expect(row.getByTestId("ask-note")).toContainText("what you wrote for them");
    notes.push(await row.getByTestId("ask-note").innerText());
  }
  expect(notes.join("\n")).toContain("What about the bees?");
  expect(notes.join("\n")).toContain("Where are the keys?");

  // Nothing readable reached Sigil: no memory, no words for anyone, no question, no answer, no model key.
  for (const wire of wires) {
    const sigil = wire.filter((w) => !w.includes("api.anthropic.com")).join("\n");
    for (const secret of [FAMILY, WORK, FOR_ANA, FOR_BEN, MODEL_KEY, "What about the bees?", "Where are the keys?", "the hive is yours now", "walked the dog"]) expect(sigil).not.toContain(secret);
  }
  await Promise.all([samCtx.close(), anaCtx.close(), benCtx.close()]);
});
