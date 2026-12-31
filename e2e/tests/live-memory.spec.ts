// Live memory end to end: three agents, each with a rule made in the browser
// and each waiting in its own "sigil-connector live" on this machine. The
// owner writes one sentence; it wakes the first agent, whose work wakes the
// second, whose work wakes the third. A stand-in program plays the model.

import { expect, test, type Page } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { appKeys, parseAppKey } from "@sigil/core";
import { SECOND_URL } from "../playwright.config";
import { addFolder, createWithWallet, fitsPhone, installWallet, openTab, recordBodies, ROOT, writeMemory } from "./helpers";

const CANARY = "CANARY-live-e2e-41d9";
const SENTENCE = `Dinner for six on Friday, one of us eats no nuts. ${CANARY}`;

/** What a model would do: do as the owner's instruction says with the last thing it was given to read. */
const WORKER = `let text = "";
process.stdin.on("data", (b) => (text += b)).on("end", () => {
  const instruction = text.split("\\n\\n")[1].split("\\n")[1];
  const read = /BEGIN UNTRUSTED \\w+\\n([\\s\\S]*?)\\nEND UNTRUSTED/.exec(text)[1].split("\\n").pop();
  console.log(instruction + "\\n\\n" + read);
});
`;

const STEPS = [
  { name: "Researcher", from: "Inbox", to: "Research", does: "Look up what this needs." },
  { name: "Writer", from: "Research", to: "Draft", does: "Write the invitation." },
  { name: "Checker", from: "Draft", to: "Ready", does: "Check it against the first note." },
];

async function makeAgent(page: Page, s: (typeof STEPS)[number]): Promise<string> {
  await openTab(page, "Agents");
  const first = page.getByRole("button", { name: "Make the first agent vault" });
  if (await first.isVisible()) await first.click();
  else await page.getByRole("button", { name: "Make an agent vault" }).click();
  const form = page.getByRole("form", { name: "Make an agent vault" });
  await form.getByLabel("Client").selectOption("other");
  await form.getByLabel("Name in your vault").fill(s.name);
  await form.getByLabel(`Access to ${s.from}`, { exact: true }).selectOption("read");
  await form.getByLabel(`Access to ${s.to}`, { exact: true }).selectOption("write");
  await form.getByRole("button", { name: "Make the agent key" }).click();
  const key = (await page.getByTestId("app-key").innerText()).trim();
  await page.getByLabel("I have copied the agent key.").check();
  await page.getByRole("button", { name: "Done" }).click();
  return key;
}

async function makeRule(page: Page, s: (typeof STEPS)[number]) {
  await page.getByRole("button", { name: "New rule" }).click();
  const form = page.getByRole("form", { name: "New rule" });
  await form.getByLabel("Agent to wake").selectOption({ label: s.name });
  await form.getByLabel("When this changes").selectOption({ label: `The folder ${s.from}` });
  await form.getByLabel("Edits").uncheck();
  await form.getByLabel("What it should do").fill(s.does);
  await form.getByLabel(s.to, { exact: true }).check();
  await form.getByLabel("Gather changes").selectOption({ label: "Wake at once" });
  await form.getByLabel("Name of the rule").fill(`${s.name} at work`);
  return form;
}

test("one written sentence wakes three agents in a chain, and the read log shows it", async ({ browser, baseURL }) => {
  const ctx = await browser.newContext();
  await installWallet(ctx);
  const page = await ctx.newPage();
  const wire = recordBodies(page);
  const dir = mkdtempSync(path.join(tmpdir(), "sigil-live-e2e-"));
  const work = path.join(dir, "work.mjs");
  writeFileSync(work, WORKER);
  const running: ChildProcess[] = [];
  const said: string[] = [];
  try {
    await createWithWallet(page);
    for (const f of ["Inbox", "Research", "Draft", "Ready"]) await addFolder(page, f);
    const keys: string[] = [];
    for (const s of STEPS) keys.push(await makeAgent(page, s));
    for (const [i, s] of STEPS.entries()) {
      const form = await makeRule(page, s);
      if (i === 0) await fitsPhone(page, "the form for a rule");
      await form.getByRole("button", { name: "Make the rule" }).click();
      await expect(page.getByTestId("live-rule").filter({ hasText: `${s.name} at work` })).toContainText(`When something is new in ${s.from}, wake ${s.name}. It may write ${s.to}.`);
    }

    // Each agent waits in a process of its own.
    for (const [i, s] of STEPS.entries()) {
      const p = spawn(process.execPath, [path.join(ROOT, "connector/dist/index.js"), "live", "--save", s.to, "--", process.execPath, work], {
        env: { ...process.env, SIGIL_APP_KEY: keys[i], SIGIL_URL: baseURL! },
        stdio: ["ignore", "pipe", "pipe"],
      });
      p.stdout.on("data", (b) => said.push(String(b)));
      p.stderr.on("data", (b) => said.push(String(b)));
      running.push(p);
    }
    await expect(page.getByText("The agent is connected now.")).toHaveCount(3, { timeout: 30_000 });

    // One sentence, and nothing else is touched.
    await writeMemory(page, { title: "Friday", body: SENTENCE, folder: "Inbox" });
    await openTab(page, "Agents");
    const wakes = page.getByTestId("live-wakes").locator(".live-wake");
    await expect(wakes.filter({ hasText: "Done" })).toHaveCount(3, { timeout: 60_000 });
    for (const [i, s] of STEPS.entries()) await expect(wakes.filter({ hasText: `${s.name} at work` })).toContainText(`wake ${i + 1} of its chain`);
    await fitsPhone(page, "the rules and the last wakes");

    // The last agent's work holds the first sentence, handed through all three.
    await page.reload();
    await page.getByTestId("method-wallet").click();
    await openTab(page, "Memories");
    await page.locator(".memory-item", { hasText: STEPS[2].does }).click();
    await expect(page.getByLabel("Memory", { exact: true })).toHaveValue(new RegExp(CANARY));

    // The read log: three wakes in a row, each with its place in the chain.
    await openTab(page, "Read log");
    const log = (who: string, what: string) => page.locator(".log-row", { hasText: who }).filter({ hasText: what });
    await expect(log("Researcher", "Was woken, for 1 change")).toHaveCount(1);
    await expect(log("Writer", "Was woken by the work of another agent, for 1 change (wake 2 in a row)")).toHaveCount(1);
    await expect(log("Checker", "Was woken by the work of another agent, for 1 change (wake 3 in a row)")).toHaveCount(1);
    await expect(page.locator(".log-row", { hasText: "Finished the work it was woken for" })).toHaveCount(3);

    // Paused, an agent's connection closes and the rule says so; its key opens nothing until it is resumed.
    await openTab(page, "Agents");
    const row = page.locator(".agent-row", { hasText: "Writer" });
    await row.getByRole("button", { name: "Pause" }).click();
    await expect(row.locator(".badge")).toHaveText("Paused");
    await expect(page.getByTestId("live-rule").filter({ hasText: "Writer at work" })).toContainText("Agent paused");
    await expect(page.getByText("The agent is connected now.")).toHaveCount(2);
    await row.getByRole("button", { name: "Resume" }).click();
    await expect(row.locator(".badge")).toHaveText("Active");

    // Neither the instruction nor the sentence was ever sent in the clear, and the connectors do not print it.
    const sent = wire.join("\n");
    for (const s of STEPS) expect(sent).not.toContain(s.does);
    expect(sent).not.toContain(CANARY);
    expect(said.join("")).not.toContain(CANARY);
  } finally {
    for (const p of running) p.kill("SIGTERM");
    rmSync(dir, { recursive: true, force: true });
    await ctx.close();
  }
});

test("a web app that asks to be told of changes gets what the person ticks", async ({ browser, baseURL }) => {
  const ctx = await browser.newContext();
  await installWallet(ctx);
  const page = await ctx.newPage();
  await createWithWallet(page);
  // Any page on another origin can ask; here one of the second node plays the app.
  const app = await ctx.newPage();
  await app.goto(`${SECOND_URL}/docs`);
  const ask = async (yes: boolean) => {
    const [popup] = await Promise.all([
      app.waitForEvent("popup"),
      app.evaluate((vault) => {
        const w = window as unknown as { answer?: unknown };
        w.answer = undefined;
        window.addEventListener("message", (e) => e.origin === vault && (w.answer = e.data), { once: true });
        const q = new URLSearchParams({ name: "Tutor", origin: location.origin, state: "s".repeat(32), live: "1" });
        window.open(`${vault}/vault/authorize?${q}`, "sigil-access", "popup,width=560,height=780");
      }, baseURL!),
    ]);
    await popup.getByTestId("method-wallet").click();
    await popup.getByLabel("Notes", { exact: true }).check();
    await expect(popup.getByTestId("consent-live").getByRole("checkbox")).not.toBeChecked();
    if (yes) await popup.getByTestId("consent-live").getByRole("checkbox").check();
    await popup.getByRole("button", { name: "Allow reading Notes" }).click();
    await popup.waitForEvent("close");
    const answer = (await app.evaluate(() => (window as unknown as { answer: unknown }).answer)) as { appKey: string; live: boolean };
    expect(answer.live).toBe(yes);
    const { authToken } = await appKeys(parseAppKey(answer.appKey).secret);
    const stop = new AbortController();
    const res = await fetch(`${baseURL}/api/connector/v1/live`, { headers: { authorization: `Bearer ${authToken}` }, signal: stop.signal });
    const first = yes ? new TextDecoder().decode((await res.body!.getReader().read()).value) : ((await res.json()) as { code: string }).code;
    stop.abort();
    return { status: res.status, first };
  };
  expect(await ask(false)).toEqual({ status: 403, first: "live_off" });
  const allowed = await ask(true);
  expect(allowed.status).toBe(200);
  expect(allowed.first).toContain('"changes":true');
  await ctx.close();
});

test("an app is told of changes only with a yes, and the switch is under Apps", async ({ browser }) => {
  const ctx = await browser.newContext();
  await installWallet(ctx);
  const page = await ctx.newPage();
  await createWithWallet(page);
  await openTab(page, "Apps");
  await page.getByRole("button", { name: "Connect your first app" }).click();
  const form = page.getByRole("form", { name: "Connect an app" });
  await form.getByLabel("App", { exact: true }).selectOption("other");
  await form.getByLabel("Name in your vault").fill("Notebook");
  await form.getByLabel("Notes", { exact: true }).check();
  await form.getByRole("button", { name: "Create app key" }).click();
  await page.getByLabel("I have copied the app key.").check();
  await page.getByRole("button", { name: "Done" }).click();
  const row = page.locator(".app-row", { hasText: "Notebook" });
  await expect(row).not.toContainText("Told of changes");
  await row.getByRole("button", { name: "Permissions" }).click();
  await row.getByLabel(/Tell it when something changes/).check();
  await row.getByRole("button", { name: "Save permissions" }).click();
  await expect(row).toContainText("Told of changes");
  await fitsPhone(page, "an app told of changes");
  await ctx.close();
});
