// Direct sync between a vault's own devices, in real browsers: two and three
// separate browser contexts of one vault find each other through the node,
// open a WebRTC data channel and exchange changes over it. The node's data
// routes are cut for a context to show that a change did not travel through it.
//
// The contexts run on one machine. Chrome lists only the address of the
// machine's default route to a page, hidden behind a name, unless the page may
// use the microphone; on a machine whose default route is a VPN tunnel that
// address does not lead back to the machine. So the Chrome contexts here are
// given that permission (the vault never asks for it), which makes Chrome list
// the machine's own network address. Two physical devices on one network are
// not something this suite can show.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { expect, test, webkit, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { generatePrivateKey } from "viem/accounts";
import { BASE_URL } from "../playwright.config";
import { createWithWallet, installWallet, openTab, recordBodies, writeMemory } from "./helpers";

const CANARY = "CANARY-direct-e2e-5127";
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36" };
const TABLET = { viewport: { width: 1024, height: 768 }, userAgent: "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1" };

interface Device {
  ctx: BrowserContext;
  page: Page;
}

/** Everything the node serves except what introduces two devices to each other. */
const isData = (url: URL) => url.pathname.startsWith("/api/") && !/^\/api\/(direct\/(poll|intros|devices)|direct$|session)/.test(url.pathname);
const isApi = (url: URL) => url.pathname.startsWith("/api/");
const isIntro = (url: URL) => url.pathname === "/api/direct/intros";

async function cut(d: Device, what: (url: URL) => boolean) {
  await d.ctx.route(what, (route) => route.abort("internetdisconnected"));
}

async function open(browser: Browser, key: `0x${string}`, opts: { create?: boolean; context?: Parameters<Browser["newContext"]>[0]; before?: (d: Device) => Promise<void> } = {}): Promise<Device> {
  const ctx = await browser.newContext({ baseURL: BASE_URL, // In WebKit a request can pass through the service worker, where a cut route does not reach it: no worker there.
    ...(browser.browserType().name() === "chromium" ? { permissions: ["microphone"] } : { serviceWorkers: "block" as const }), ...(opts.context ?? {}) });
  await installWallet(ctx, key);
  const page = await ctx.newPage();
  const d = { ctx, page };
  await opts.before?.(d);
  if (opts.create) await createWithWallet(page);
  else await unlock(page, true);
  return d;
}

async function unlock(page: Page, first = false) {
  await page.goto("/vault");
  if (first) await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByTestId("method-wallet").click();
  await expect(page.getByRole("heading", { name: "Your vault", exact: true })).toBeVisible();
}

const sign = (d: Device) => d.page.getByTestId("direct-sign");
const connected = (d: Device, n: number) => expect(sign(d)).toHaveAttribute("data-connected", String(n), { timeout: 45_000 });
const title = (d: Device, text: string) => d.page.locator(".memory-item-title", { hasText: text });

/** What the node holds, asked outside the page so a cut route does not stand in the way. */
async function onNode(d: Device): Promise<{ id: string; updatedAt: string }[]> {
  const r = await d.ctx.request.get("/api/vault");
  expect(r.ok()).toBe(true);
  return ((await r.json()) as { memories: { id: string; updatedAt: string }[] }).memories;
}

async function edit(d: Device, name: string, body: string) {
  await openTab(d.page, "Memories");
  await title(d, name).first().click();
  const form = d.page.getByRole("form", { name: "Edit memory" });
  await form.getByLabel("Memory", { exact: true }).fill(body);
  await form.getByRole("button", { name: "Save changes" }).click();
  await expect(form.getByRole("button", { name: "Save changes" })).toBeDisabled();
}

async function remove(d: Device, name: string) {
  await openTab(d.page, "Memories");
  await title(d, name).first().click();
  const form = d.page.getByRole("form", { name: "Edit memory" });
  await form.getByRole("button", { name: "Delete", exact: true }).click();
  await form.getByRole("button", { name: "Delete memory" }).click();
  await expect(title(d, name)).toHaveCount(0);
}

test("two devices: changes made on one arrive on the other while the node's data routes are cut, and the node gets each once", async ({ browser }) => {
  const key = generatePrivateKey();
  const laptop = await open(browser, key, { create: true });
  await writeMemory(laptop.page, { title: "Ferry times", body: "Weekdays every half hour." });
  await writeMemory(laptop.page, { title: "Spare key", body: "With the neighbour on the left." });
  const phone = await open(browser, key, { context: PHONE });
  await expect(title(phone, "Ferry times")).toBeVisible();

  // The two find each other through the node and connect directly.
  await connected(laptop, 1);
  await connected(phone, 1);
  await openTab(laptop.page, "Devices");
  const panel = laptop.page.getByTestId("direct-panel");
  await expect(panel.locator(".direct-row")).toHaveCount(2);
  await expect(panel.locator(".direct-row[data-state='connected']")).toContainText("Android, Chrome");
  await expect(panel.locator(".direct-row[data-state='connected']")).toContainText("Connected directly");
  await expect(panel.locator(".direct-row[data-this='true']")).toContainText("This device");
  await expect(panel.getByTestId("direct-waiting")).toContainText("Nothing waits on this device.");

  // The node no longer takes or gives memories, for either device. Introductions are not needed any more.
  const before = await onNode(laptop);
  expect(before).toHaveLength(2);
  const wire = recordBodies(laptop.page);
  await cut(laptop, isData);
  await cut(phone, isData);

  // Add, edit and delete on the laptop. Each arrives on the phone over the direct connection.
  await writeMemory(laptop.page, { title: "Garden plan", body: `Beans along the fence. ${CANARY}` });
  await expect(title(phone, "Garden plan")).toBeVisible();
  await edit(laptop, "Ferry times", "Weekdays every twenty minutes.");
  await remove(laptop, "Spare key");
  await expect(title(phone, "Spare key")).toHaveCount(0);
  await openTab(phone.page, "Memories");
  await title(phone, "Ferry times").first().click();
  await expect(phone.page.getByRole("form", { name: "Edit memory" }).getByLabel("Memory", { exact: true })).toHaveValue("Weekdays every twenty minutes.");
  await phone.page.getByRole("form", { name: "Edit memory" }).getByRole("button", { name: "Close" }).click();

  // Both say what waits, and the node has seen none of it.
  await expect(sign(laptop)).toHaveAttribute("data-waiting", "3");
  await expect(sign(laptop)).toContainText("3 changes waiting on this device");
  await expect(sign(phone)).toHaveAttribute("data-waiting", "3");
  expect((await onNode(laptop)).map((m) => m.id).sort()).toEqual(before.map((m) => m.id).sort());
  await expect(title(laptop, "Garden plan").first()).toBeVisible();
  await expect(laptop.page.getByTestId("waiting-chip")).toHaveCount(2);

  // The phone reaches the node first and hands everything over. The laptop, back later, finds it there: nothing twice.
  await phone.ctx.unroute(isData);
  await expect(sign(phone)).toHaveAttribute("data-waiting", "0", { timeout: 30_000 });
  const after = await onNode(phone);
  // Two of the three it held: one was deleted, one is new.
  expect(after).toHaveLength(2);
  expect(after.filter((m) => before.some((b) => b.id === m.id))).toHaveLength(1);
  await laptop.ctx.unroute(isData);
  await expect(sign(laptop)).toHaveAttribute("data-waiting", "0", { timeout: 30_000 });
  const settled = await onNode(laptop);
  expect(settled.map((m) => `${m.id} ${m.updatedAt}`).sort()).toEqual(after.map((m) => `${m.id} ${m.updatedAt}`).sort());

  // A fresh load from the node shows the same three changes, once each.
  await unlock(laptop.page);
  await expect(title(laptop, "Garden plan")).toHaveCount(1);
  await expect(title(laptop, "Ferry times")).toHaveCount(1);
  await expect(title(laptop, "Spare key")).toHaveCount(0);

  // Nothing readable left the laptop on the way to the node.
  expect(wire.join("\n")).not.toContain(CANARY);
  expect(wire.join("\n")).not.toContain("Garden plan");

  // The phone's Devices screen fits a 390 wide screen.
  await openTab(phone.page, "Devices");
  await expect(phone.page.getByTestId("direct-panel")).toBeVisible();
  expect(await phone.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await laptop.ctx.close();
  await phone.ctx.close();
});

test("three devices: one change reaches the other two directly, and a device taken off the list is refused", async ({ browser }) => {
  const key = generatePrivateKey();
  const laptop = await open(browser, key, { create: true });
  const phone = await open(browser, key, { context: PHONE });
  const tablet = await open(browser, key, { context: TABLET });
  for (const d of [laptop, phone, tablet]) await connected(d, 2);

  await cut(laptop, isData);
  await cut(phone, isData);
  await cut(tablet, isData);
  await writeMemory(laptop.page, { title: "Reading list", body: "The long one first." });
  await expect(title(phone, "Reading list")).toBeVisible();
  await expect(title(tablet, "Reading list")).toBeVisible();
  expect(await onNode(laptop)).toHaveLength(0);
  // Its sign says so first: a count read before the page has drawn it would be the zero from before the change.
  await expect(sign(laptop)).toHaveAttribute("data-waiting", "1");
  for (const d of [laptop, phone, tablet]) await d.ctx.unroute(isData);
  await expect(sign(laptop)).toHaveAttribute("data-waiting", "0", { timeout: 30_000 });
  expect(await onNode(laptop)).toHaveLength(1);

  // The laptop takes the phone off the list. The laptop drops it at once; the tablet and the phone hear of it.
  await openTab(laptop.page, "Devices");
  const row = laptop.page.getByTestId("direct-panel").locator(".direct-row", { hasText: "Android, Chrome" });
  await row.getByTestId("direct-remove").click();
  await row.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(laptop.page.getByTestId("direct-panel").locator(".direct-row")).toHaveCount(2);
  await connected(laptop, 1);
  await connected(tablet, 1);
  await openTab(phone.page, "Devices");
  await expect(phone.page.getByTestId("direct-panel")).toHaveAttribute("data-status", "removed", { timeout: 30_000 });
  await expect(phone.page.getByTestId("direct-panel")).toHaveAttribute("data-connected", "0");
  await expect(phone.page.getByTestId("direct-panel")).toContainText("This device was removed from direct sync on another device.");
  await expect(phone.page.getByTestId("direct-switch")).not.toBeChecked();

  // What the laptop writes now reaches the tablet directly and not the phone.
  await cut(laptop, isData);
  await cut(tablet, isData);
  await writeMemory(laptop.page, { title: "After the removal", body: "Only for devices still on the list." });
  await expect(title(tablet, "After the removal")).toBeVisible();
  await openTab(phone.page, "Memories");
  await phone.page.waitForTimeout(3000);
  await expect(title(phone, "After the removal")).toHaveCount(0);
  for (const d of [laptop, phone, tablet]) await d.ctx.close();
});

test("two devices change the same memory apart: the later change is shown, the other is kept and can be read", async ({ browser }) => {
  const key = generatePrivateKey();
  // These two never get introduced, so each works on its own until the node is back.
  const laptop = await open(browser, key, { create: true, before: (d) => cut(d, isIntro) });
  await writeMemory(laptop.page, { title: "Packing list", body: "Boots." });
  const phone = await open(browser, key, { context: PHONE, before: (d) => cut(d, isIntro) });
  await expect(title(phone, "Packing list")).toBeVisible();

  await cut(laptop, isData);
  await cut(phone, isData);
  await edit(laptop, "Packing list", "Boots. Written on the laptop.");
  await phone.page.waitForTimeout(1200);
  await edit(phone, "Packing list", "Boots. Written on the phone, a little later.");
  await expect(sign(laptop)).toHaveAttribute("data-waiting", "1");
  await expect(sign(phone)).toHaveAttribute("data-waiting", "1");

  // The laptop reaches the node first. The phone's change is the later one: it is shown, and the laptop's is kept.
  await laptop.ctx.unroute(isData);
  await expect(sign(laptop)).toHaveCount(0, { timeout: 30_000 });
  await phone.ctx.unroute(isData);
  await expect(sign(phone)).toHaveCount(0, { timeout: 30_000 });
  expect(await onNode(phone)).toHaveLength(1);

  for (const d of [phone, laptop]) {
    await unlock(d.page);
    await expect(title(d, "Packing list")).toHaveCount(1);
    await expect(d.page.locator(".memory-item", { hasText: "Packing list" })).toContainText("Other version kept");
    await title(d, "Packing list").click();
    const form = d.page.getByRole("form", { name: "Edit memory" });
    await expect(form.getByLabel("Memory", { exact: true })).toHaveValue("Boots. Written on the phone, a little later.");
    const kept = form.getByTestId("kept-versions");
    await expect(kept).toContainText("One other version is kept");
    await expect(kept).toContainText("Changed on two devices at once.");
    await kept.getByTestId("kept-read").click();
    await expect(kept.getByTestId("kept-text")).toContainText("Boots. Written on the laptop.");
  }

  // The owner decides: the kept version is put away, on the node too.
  await laptop.page.getByTestId("kept-discard").click();
  await expect(laptop.page.getByTestId("kept-versions")).toHaveCount(0);
  const kept = await laptop.ctx.request.get("/api/direct/kept");
  expect(((await kept.json()) as { kept: unknown[] }).kept).toHaveLength(0);
  await laptop.ctx.close();
  await phone.ctx.close();
});

test("with the node away, two devices connect by a code and its answer, and nothing else leaves them", async ({ browser }) => {
  const key = generatePrivateKey();
  const laptop = await open(browser, key, { create: true, before: (d) => cut(d, isIntro) });
  const phone = await open(browser, key, { context: PHONE, before: (d) => cut(d, isIntro) });
  await openTab(laptop.page, "Devices");
  await openTab(phone.page, "Devices");
  // Each has reached the node once and knows the other is on the list.
  await expect(laptop.page.getByTestId("direct-panel").locator(".direct-row")).toHaveCount(2, { timeout: 45_000 });
  await expect(phone.page.getByTestId("direct-panel").locator(".direct-row")).toHaveCount(2, { timeout: 45_000 });

  // The node is gone for both.
  await cut(laptop, isApi);
  await cut(phone, isApi);
  const sent: string[] = [];
  for (const d of [laptop, phone]) d.page.on("request", (r) => void (new URL(r.url()).pathname.startsWith("/api/direct/intros") ? sent.push(r.url()) : undefined));

  await laptop.page.getByTestId("direct-show-code").click();
  await expect(laptop.page.getByRole("img", { name: "Code for the other device" })).toBeVisible();
  const code = await laptop.page.getByTestId("direct-code-text").inputValue();
  expect(code).toMatch(/^o\.d1\./);
  expect(code.length).toBeLessThan(1400);

  await phone.page.getByTestId("direct-read-code").click();
  await phone.page.getByTestId("direct-code-input").fill(code);
  await phone.page.getByTestId("direct-code-go").click();
  await expect(phone.page.getByRole("img", { name: "Answer for the first device" })).toBeVisible();
  const answer = await phone.page.getByTestId("direct-answer-text").inputValue();
  expect(answer).toMatch(/^a\.d1\./);
  expect(await phone.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await laptop.page.getByTestId("direct-code-input").fill(answer);
  await laptop.page.getByTestId("direct-code-go").click();
  await expect(laptop.page.getByTestId("direct-code-done")).toContainText("Connected directly to Android, Chrome.");
  await expect(phone.page.getByTestId("direct-code-done")).toContainText("Connected directly to");
  await connected(laptop, 1);
  await connected(phone, 1);
  expect(sent).toEqual([]);

  // A memory written now arrives on the other device; the node, when asked from outside, has never seen it.
  await writeMemory(laptop.page, { title: "Cabin notes", body: "Wood is under the stairs." });
  await openTab(phone.page, "Memories");
  await expect(title(phone, "Cabin notes")).toBeVisible();
  expect(await onNode(laptop)).toHaveLength(0);

  // The node comes back: it gets the memory once.
  await laptop.ctx.unroute(isApi);
  await phone.ctx.unroute(isApi);
  await expect(sign(laptop)).toHaveAttribute("data-waiting", "0", { timeout: 30_000 });
  await expect(sign(phone)).toHaveAttribute("data-waiting", "0", { timeout: 30_000 });
  expect(await onNode(laptop)).toHaveLength(1);
  await laptop.ctx.close();
  await phone.ctx.close();
});

test("the switch: turned off, a device connects to no other device and still saves through the node", async ({ browser }) => {
  const key = generatePrivateKey();
  const laptop = await open(browser, key, { create: true });
  const phone = await open(browser, key, { context: PHONE });
  await connected(laptop, 1);
  await openTab(phone.page, "Devices");
  // The switch follows what the device did, a moment after the press.
  await phone.page.getByTestId("direct-switch").click();
  await expect(phone.page.getByTestId("direct-switch")).not.toBeChecked();
  await expect(phone.page.getByTestId("direct-panel")).toHaveAttribute("data-status", "off");
  await expect(sign(laptop)).toHaveCount(0, { timeout: 30_000 });
  await writeMemory(phone.page, { title: "Through the node", body: "As before." });
  expect(await onNode(phone)).toHaveLength(1);
  // Turned on again, the two connect again.
  await openTab(phone.page, "Devices");
  await phone.page.getByTestId("direct-switch").click();
  await expect(phone.page.getByTestId("direct-switch")).toBeChecked();
  await connected(phone, 1);
  await connected(laptop, 1);
  await laptop.ctx.close();
  await phone.ctx.close();
});

// WebKit (the engine Safari is built on), where this machine has a build of it. Everything but the last hop is shown
// in any case: the device's key and list entry, the code and its answer made and checked in WebKit, changes waiting
// and reaching the node once. Whether the two then connect depends on the machine: WebKit only offers the address of
// the default route, and through a VPN tunnel that does not lead back to the same machine. The test says which it was.
function webkitPath(): string | null {
  if (existsSync(webkit.executablePath())) return webkit.executablePath();
  const cache = path.join(homedir(), "Library/Caches/ms-playwright");
  const other = ["webkit-2413"].map((d) => path.join(cache, d, "pw_run.sh")).find((p) => existsSync(p));
  return other ?? null;
}

test("WebKit: a code and its answer are made and checked, a connection that does not come about fails quietly, and changes still reach the node once", async () => {
  const exe = webkitPath();
  test.skip(!exe, "This machine has no WebKit build for Playwright.");
  const browser = await webkit.launch({ executablePath: exe! });
  try {
    const key = generatePrivateKey();
    const one = await open(browser, key, { create: true, before: (d) => cut(d, isIntro) });
    const two = await open(browser, key, { context: { viewport: { width: 390, height: 844 } }, before: (d) => cut(d, isIntro) });
    await openTab(one.page, "Devices");
    await openTab(two.page, "Devices");
    await expect(one.page.getByTestId("direct-panel")).toHaveAttribute("data-status", "on");
    await expect(one.page.getByTestId("direct-panel").locator(".direct-row")).toHaveCount(2, { timeout: 45_000 });
    await expect(two.page.getByTestId("direct-panel").locator(".direct-row")).toHaveCount(2, { timeout: 45_000 });

    await one.page.getByTestId("direct-show-code").click();
    const code = await one.page.getByTestId("direct-code-text").inputValue();
    expect(code).toMatch(/^o\.d1\./);
    await two.page.getByTestId("direct-read-code").click();
    await two.page.getByTestId("direct-code-input").fill(code);
    await two.page.getByTestId("direct-code-go").click();
    const answer = await two.page.getByTestId("direct-answer-text").inputValue();
    expect(answer).toMatch(/^a\.d1\./);
    await one.page.getByTestId("direct-code-input").fill(answer);
    await one.page.getByTestId("direct-code-go").click();

    // Either the two connect, or the first device says within seconds that they could not reach each other.
    const done = one.page.getByTestId("direct-code-done");
    const failed = one.page.getByText("The two devices could not reach each other.");
    await expect(done.or(failed)).toBeVisible({ timeout: 30_000 });
    const direct = await done.isVisible();
    test.info().annotations.push({ type: "webkit direct connection", description: direct ? "came about on this machine" : "did not come about on this machine" });
    console.log(`WebKit direct connection: ${direct ? "came about" : "did not come about"} on this machine`);

    // With the node's data routes cut, a memory waits on the device that wrote it.
    await cut(one, isData);
    await cut(two, isData);
    await writeMemory(one.page, { title: "Tide table", body: "High water at six." });
    await expect(sign(one)).toHaveAttribute("data-waiting", "1");
    expect(await onNode(one)).toHaveLength(0);
    if (direct) await expect(title(two, "Tide table")).toBeVisible();
    await one.ctx.unroute(isData);
    await two.ctx.unroute(isData);
    await expect(sign(one)).toHaveCount(direct ? 1 : 0, { timeout: 30_000 });
    if (direct) await expect(sign(one)).toHaveAttribute("data-waiting", "0", { timeout: 30_000 });
    expect(await onNode(one)).toHaveLength(1);
    // The other device has it from the node at its next look.
    await unlock(two.page);
    await expect(title(two, "Tide table")).toHaveCount(1);
  } finally {
    await browser.close();
  }
});
