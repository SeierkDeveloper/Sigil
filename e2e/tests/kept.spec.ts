// Sigil Kept in the browser: the hourly round lists a token from a stub market,
// its page shows it as not claimed (and its namesake), a team claims it against
// a stub website, the admin signs in with the code and a passkey and approves
// the claim and a burn promise, and the next round finds the burn on a stub
// chain: the token's page shows Verified, the kept day and a link to the burn.
// The record of the approval is then checked against its seal on the verify page.

import { createServer, type Server } from "node:http";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { KEPT_ADMIN_CODE, KEPT_STUB_PORT } from "../playwright.config";

const TOKEN = "0x7e57000000000000000000000000000000000001";
const NAMESAKE = "0x7e57000000000000000000000000000000000002";
const WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73";
const WALLET = "0x7e57000000000000000000000000000000000b0b";
const BURN_TX = `0x${"b0".repeat(32)}`;
const SITE = `http://localhost:${KEPT_STUB_PORT}`;
const HEAD = 1_000_000;

const stub = { fileToken: "", head: HEAD, startedAt: Math.floor(Date.now() / 1000) };
let server: Server;

const pad = (a: string) => `0x${a.toLowerCase().replace(/^0x/, "").padStart(64, "0")}`;
const hex = (n: number | bigint) => `0x${n.toString(16)}`;
// Block n was mined (HEAD - n) seconds before the stub started: the head is "now", and the burn is today.
const blockTime = (n: number) => stub.startedAt - (HEAD - n);

function answer(path: string, body: string): { status: number; type: string; body: string } {
  const json = (v: unknown) => ({ status: 200, type: "application/json", body: JSON.stringify(v) });
  if (path.startsWith("/gecko/networks/robinhood/pools")) {
    const page = Number(new URL(path, SITE).searchParams.get("page"));
    if (page > 1) return json({ data: [], included: [] });
    const token = (address: string, name: string, symbol: string) => ({ id: `robinhood_${address}`, type: "token", attributes: { address, name, symbol } });
    return json({
      data: [
        { id: "p1", type: "pool", attributes: { address: "0xpool1", reserve_in_usd: "84000", volume_usd: { h24: "21000" } }, relationships: { base_token: { data: { id: `robinhood_${TOKEN}` } }, quote_token: { data: { id: `robinhood_${WETH}` } } } },
        { id: "p2", type: "pool", attributes: { address: "0xpool2", reserve_in_usd: "15000", volume_usd: { h24: "900" } }, relationships: { base_token: { data: { id: `robinhood_${NAMESAKE}` } }, quote_token: { data: { id: `robinhood_${WETH}` } } } },
      ],
      included: [token(TOKEN, "Kept Test Coin", "KTC"), token(NAMESAKE, "Kept Test Coin", "KTC2"), token(WETH, "WETH", "WETH")],
    });
  }
  if (path.startsWith("/dex/tokens/v1/robinhood/")) {
    return json([
      { chainId: "robinhood", pairAddress: "0xpool1", baseToken: { address: TOKEN, name: "Kept Test Coin", symbol: "KTC" }, quoteToken: { address: WETH, name: "WETH", symbol: "WETH" }, liquidity: { usd: 84000 }, volume: { h24: 21000 }, info: { socials: [{ type: "twitter", url: "https://x.com/ktc_team" }] } },
    ]);
  }
  if (path === "/rpc") {
    const { id, method, params } = JSON.parse(body) as { id: number; method: string; params: Record<string, unknown>[] };
    const ok = (result: unknown) => json({ jsonrpc: "2.0", id, result });
    if (method === "eth_blockNumber") return ok(hex(stub.head));
    if (method === "eth_getBlockByNumber") {
      const n = Number(BigInt(String(params[0])));
      return ok(n > stub.head ? null : { number: hex(n), timestamp: hex(blockTime(n)) });
    }
    if (method === "eth_call") return ok(pad("12")); // decimals(): 18
    if (method === "eth_getLogs") {
      const q = params[0] as { address: string; topics: string[]; fromBlock: string; toBlock: string };
      const at = stub.head - 10;
      const inRange = Number(BigInt(q.fromBlock)) <= at && at <= Number(BigInt(q.toBlock));
      const match = q.address.toLowerCase() === TOKEN && q.topics[1] === pad(WALLET) && q.topics[2] === pad("0xdead");
      return ok(
        inRange && match
          ? [{ address: TOKEN, topics: [q.topics[0], pad(WALLET), pad("0xdead")], data: pad((250n * 10n ** 18n).toString(16)), blockNumber: hex(at), transactionHash: BURN_TX, logIndex: "0x0" }]
          : [],
      );
    }
    return json({ jsonrpc: "2.0", id, error: { code: -32601, message: "not here" } });
  }
  // The team's own website: its file, and a homepage that names the contract.
  if (path === "/.well-known/sigil-kept.txt") return stub.fileToken ? { status: 200, type: "text/plain", body: `${stub.fileToken}\n` } : { status: 404, type: "text/plain", body: "no file" };
  if (path === "/") return { status: 200, type: "text/html", body: `<html><body><h1>Kept Test Coin</h1><footer>Contract ${TOKEN.toUpperCase().replace("0X", "0x")}</footer></body></html>` };
  return { status: 404, type: "text/plain", body: "not found" };
}

test.beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const r = answer(req.url ?? "/", body);
      res.writeHead(r.status, { "content-type": r.type });
      res.end(r.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(KEPT_STUB_PORT, "127.0.0.1", resolve));
});

test.afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

async function addPasskey(context: BrowserContext, page: Page) {
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true },
  });
}

async function runRound(admin: Page) {
  await admin.getByRole("button", { name: "Run the hourly round now" }).click();
  await expect(admin.getByRole("status").filter({ hasText: /listing: / })).toBeVisible();
}

test("a token is listed, claimed, approved and its burn promise kept on the chain", async ({ page, context, browser }) => {
  // The admin signs in: the right code first registers the one passkey.
  await addPasskey(context, page);
  const admin = page;
  await admin.goto("/kept/admin");
  await admin.getByLabel("Admin code").fill("not the code");
  await admin.getByRole("button", { name: "Continue with passkey" }).click();
  await expect(admin.locator(".notice-error")).toContainText("That code is not right");
  await admin.getByLabel("Admin code").fill(KEPT_ADMIN_CODE);
  await admin.getByRole("button", { name: "Continue with passkey" }).click();
  await expect(admin.getByTestId("kept-admin")).toBeVisible();
  await runRound(admin);
  await expect(admin.getByRole("status").filter({ hasText: "listing: " })).toContainText("listing: 2 listed");

  // The public list, in another browser with no session.
  const visitor = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const v = await visitor.newPage();
  await v.goto("/kept");
  // No list of every token: a team searches for its own.
  await expect(v.locator(".kept-table")).toHaveCount(0);
  await v.getByRole("searchbox").fill("Kept Test");
  await v.getByRole("button", { name: "Search" }).click();
  const row = v.locator(".kept-table tbody tr", { hasText: "Kept Test Coin" }).first();
  await expect(row).toContainText("Not claimed yet");
  await expect(v.locator(".kept-table tbody tr")).toHaveCount(2);
  await v.getByRole("searchbox").fill("KTC2");
  await v.getByRole("button", { name: "Search" }).click();
  await expect(v.locator(".kept-table tbody tr")).toHaveCount(1);
  await v.getByRole("searchbox").fill("nothing like this");
  await v.getByRole("button", { name: "Search" }).click();
  await expect(v.getByText("No active token matches")).toBeVisible();

  // The token's page before the claim.
  await v.goto(`/kept/${TOKEN}`);
  await expect(v.getByRole("heading", { level: 1 })).toHaveText("Kept Test Coin KTC");
  await expect(v.locator(".kept-status-row")).toContainText("Not claimed yet");
  await expect(v.locator(".kept-token-note")).toContainText("1 other listed token uses this name or symbol");
  await expect(v.locator("#same")).toContainText("KTC2");
  await expect(v.locator(".kept-links")).toContainText("From the market listing");
  await expect(v.locator(".kept-facts")).toContainText("$84,000");

  // The team claims it, with a daily burn.
  await v.getByRole("link", { name: "Claim this token" }).click();
  await expect(v.getByLabel("Token contract address")).toHaveValue(TOKEN);
  await v.getByLabel("Your website").fill(SITE);
  await v.getByLabel("X handle").fill("@ktc_team");
  await v.getByRole("button", { name: "Burn", exact: true }).click();
  await v.getByLabel("Wallet").fill(WALLET);
  await v.getByLabel("At least").fill("100");
  await v.getByLabel("Every").selectOption("day");
  await v.getByRole("button", { name: "Start the claim" }).click();
  const claim = v.getByTestId("kept-claim");
  await expect(claim).toContainText("Waiting for your file");
  await expect(claim).toContainText("Your claim key");
  const fileToken = (await claim.locator(".kept-proof .code-block code").innerText()).trim();
  expect(fileToken).toMatch(/^sigil-kept-[0-9a-f]{40}$/);
  const claimKey = (await claim.locator(".kept-claim-key code").first().innerText()).trim();
  expect(claimKey).toMatch(/^[A-Za-z0-9_-]{43}$/);

  // Check before the file is there, then with it.
  await claim.getByRole("button", { name: "Check" }).click();
  await expect(claim.getByTestId("kept-checks").locator("li").first()).toHaveAttribute("data-ok", "false");
  stub.fileToken = fileToken;
  await claim.getByRole("button", { name: "Check" }).click();
  // The site and X are the ones the market listing names, so the claim is verified at once, with its burn promise.
  await expect(claim.locator(".kept-claim-state")).toHaveText("Verified");
  await admin.reload();
  await expect(admin.getByTestId("kept-admin-claim")).toHaveCount(0);
  await expect(admin.getByTestId("kept-admin-promise")).toHaveCount(0);

  // The next round reads the stub chain and finds the burn.
  await runRound(admin);
  await expect(admin.getByRole("status").filter({ hasText: "listing: " })).toContainText("promises: 1 checked");

  await v.goto(`/kept/${TOKEN}`);
  await expect(v.locator(".kept-status-row")).toContainText("Verified");
  await expect(v.locator(".kept-token-aside")).toContainText("Proven at the claim");
  // The list shows it among the verified cards.
  await v.goto("/kept");
  await expect(v.locator(".kept-vcard", { hasText: "Kept Test Coin" })).toContainText("Promises kept");
  await v.goto(`/kept/${TOKEN}`);
  const card = v.locator(".kept-promise");
  await expect(card).toContainText("Burn, every day");
  await expect(card.locator(".kept-promise-score")).toHaveText("Kept 1 of 1 day");
  const tx = card.locator(`a[href="https://robinhoodchain.blockscout.com/tx/${BURN_TX}"]`);
  await expect(tx).toBeVisible();
  await expect(v.getByText("Get your badge")).toBeVisible();
  const badge = await v.request.get(`/kept/badge/${TOKEN}.svg`);
  expect(badge.status()).toBe(200);
  expect(await badge.text()).toContain("Promises kept 1 of 1");
  expect((await v.request.get(`/kept/badge/${NAMESAKE}.svg`)).status()).toBe(404);

  // Seals run every few seconds in this test node: the claim's record gets a proof, and it checks on the verify page.
  await expect(async () => {
    await v.reload();
    await expect(v.locator(".kept-records").getByRole("link", { name: "Check the proof" }).first()).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 30_000 });
  await v.locator(".kept-records").getByRole("link", { name: "Check the proof" }).last().click();
  await expect(v.getByTestId("verifier-result")).toContainText("This fingerprint is part of the seal");

  // Kept v2: the team opens its tools with the claim key, posts a signed update, lists a link and names a wallet.
  await v.goto(`/kept/team?address=${TOKEN}`);
  await v.getByLabel("Claim key").fill("not-the-key".padEnd(43, "x"));
  await v.getByRole("button", { name: "Open your tools" }).click();
  await expect(v.locator(".notice-error")).toContainText("claim key does not belong");
  await v.getByLabel("Claim key").fill(claimKey);
  await v.getByRole("button", { name: "Open your tools" }).click();
  await expect(v.locator(".kept-team-name")).toContainText("Kept Test Coin");
  await v.getByLabel("Title").fill("Staking opens Friday");
  await v.getByRole("textbox", { name: "Update", exact: true }).fill("Stake KTC from Friday at 12:00 UTC.");
  await v.getByRole("button", { name: "Sign and post" }).click();
  await expect(v.getByRole("status").filter({ hasText: "Posted and signed" })).toBeVisible();
  const links = v.locator(".kept-team-panel", { hasText: "Official links" });
  await links.getByLabel("Kind").selectOption("discord");
  await links.getByLabel("Link").fill("https://discord.gg/KtcTeam");
  await links.getByLabel("Name").fill("Community");
  await links.getByRole("button", { name: "Add" }).click();
  await expect(links.locator(".kept-team-list")).toContainText("Community");
  const wallets = v.locator(".kept-team-panel", { hasText: "Team wallets" });
  await wallets.getByLabel("Wallet").fill(WALLET);
  await wallets.getByLabel("Name").fill("Team");
  await wallets.getByRole("button", { name: "Add" }).click();
  await expect(wallets.locator(".kept-team-list")).toContainText("Team");

  // The page shows them; anyone checks the signature in the browser, and the link on the check page.
  await v.goto(`/kept/${TOKEN}`);
  const update = v.locator(".kept-update", { hasText: "Staking opens Friday" });
  await expect(update).toContainText("Signed by the team");
  await update.getByRole("button", { name: "Check the signature" }).click();
  await expect(update.getByRole("status")).toContainText("Signature holds");
  await expect(v.locator(".kept-official")).toContainText("Community");
  await expect(v.locator(".kept-wallet")).toContainText("Team");
  await expect(v.getByRole("button", { name: "Follow KTC" })).toBeVisible();
  await expect(v.locator(".kept-watch")).toContainText("Staking opens Friday");
  const official = await (await v.request.get("/api/kept/official")).json();
  expect(official.tokens.find((t: { address: string }) => t.address === TOKEN)).toMatchObject({ symbol: "KTC", values: expect.arrayContaining(["discord.gg/KtcTeam"]) });
  await expect(v.getByRole("button", { name: "Download the card" })).toBeEnabled();
  const feed = await v.request.get(`/kept/${TOKEN}/feed.xml`);
  expect(feed.status()).toBe(200);
  expect(await feed.text()).toContain("Kept Test Coin, Staking opens Friday");
  await v.goto("/kept/check?q=" + encodeURIComponent("discord.gg/KtcTeam"));
  await expect(v.locator(".kept-check-verdict")).toHaveText("On a verified team's official list");
  await expect(v.locator(".kept-check-row")).toContainText("Kept Test Coin");
  await v.goto("/kept/check?q=" + encodeURIComponent("discord.gg/ktcteam"));
  await expect(v.locator(".kept-check-verdict")).toHaveText("Not on any verified team's list");
  await visitor.close();
});
