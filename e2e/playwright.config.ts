import { defineConfig, devices } from "@playwright/test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { getContractAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";

export const PORT = 3210;
export const BASE_URL = `http://localhost:${PORT}`;
/** A second node, for restoring a bundle on another node and moving a vault between two. */
export const SECOND_PORT = 3211;
export const SECOND_URL = `http://localhost:${SECOND_PORT}`;
const dataDir = mkdtempSync(path.join(tmpdir(), "sigil-e2e-"));
const secondDir = mkdtempSync(path.join(tmpdir(), "sigil-e2e-second-"));
const chainDir = mkdtempSync(path.join(tmpdir(), "sigil-e2e-chain-"));

/**
 * A node with the registry of AI selves configured, on a local test chain
 * (anvil, from Foundry) that the tests start fresh. Nothing here reaches any
 * real chain. The registry is the first contract anvil's first test account
 * deploys, so its address is known before the test deploys it.
 */
export const CHAIN_PORT = 3212;
export const CHAIN_URL = `http://localhost:${CHAIN_PORT}`;
export const ANVIL_PORT = 8547;
export const ANVIL_RPC = `http://127.0.0.1:${ANVIL_PORT}`;
export const ANVIL_CHAIN_ID = 31337;
/** The fake Telegram Bot API the first node's bot talks to (e2e/telegram/fakeBotApi.ts). Nothing reaches Telegram. */
export const TELEGRAM_PORT = 3214;
export const TELEGRAM_API = `http://127.0.0.1:${TELEGRAM_PORT}`;
export const TELEGRAM_TEST_TOKEN = "123456789:AAe2e-token-for-the-fake-bot-api-only";
export const TELEGRAM_SECRET = "e2e-webhook-secret-0123456789";
export const TELEGRAM_BOT = "SigilTestBot";
/** Anvil's well-known first test account deploys the registry. */
export const ANVIL_DEPLOYER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
export const ANVIL_REGISTRY = getContractAddress({ from: ANVIL_DEPLOYER, nonce: 0n });
const anvil = [path.join(homedir(), ".foundry/bin/anvil"), "anvil"].find((p) => p === "anvil" || existsSync(p))!;

/** Search by meaning and voice run on tiny models kept in the repository, so no test touches the network or runs a real model. */
export const TEST_MODEL = {
  SIGIL_EMBED_MODEL: "sigil/tiny-embedder",
  SIGIL_SPEECH_MODEL: "sigil/tiny-whisper.en",
  SIGIL_MODEL_DIR: path.resolve(import.meta.dirname, "../packages/core/test/fixtures/tiny-model"),
  SIGIL_MODEL_FETCH: "off",
};

/**
 * Sigil Kept's outside world, played by a stub the Kept test starts on this port: the market
 * listings, a team's website, a chain node and GitHub. Nothing reaches the real ones.
 */
export const KEPT_STUB_PORT = 3215;
export const KEPT_STUB = `http://localhost:${KEPT_STUB_PORT}`;
export const KEPT_ADMIN_CODE = "e2e-kept-admin-code-long-and-random";

/**
 * A wallet that holds 6,200,000 tokens, for the holder path on /vault. Balances
 * come from a table on this machine (SIGIL_DEV_TOOLS, never on a hosted node);
 * every other wallet holds none. Nothing reads a chain.
 */
export const HOLDER_KEY = `0x${"4d".repeat(32)}` as const;
export const HOLDER_TOKENS = 6_200_000;

const serverEnv = (port: number, dir: string) => ({
  PORT: String(port),
  SIGIL_DATA_DIR: dir,
  SIGIL_SEAL_SECONDS: "4",
  SIGIL_SEALS: "on",
  SIGIL_ANCHOR: "off",
  SIGIL_AGENT_ONLINE_SECONDS: "6",
  // A legacy day of 25 ms: a three-month period passes in about two seconds.
  SIGIL_LEGACY_DAY_MS: "25",
  // Public client ids for live sync. The providers themselves are played by the tests.
  SIGIL_GOOGLE_CLIENT_ID: "e2e-client.apps.googleusercontent.com",
  SIGIL_SLACK_CLIENT_ID: "1234.5678",
  // The two nodes run on this machine and talk to each other over localhost.
  SIGIL_NODE_ALLOW_PRIVATE: "on",
  // The immune system's public test, against the deterministic test model: no call leaves the node.
  SIGIL_IMMUNE_MODEL: "stub",
  SIGIL_KEPT_GECKO_URL: `${KEPT_STUB}/gecko`,
  SIGIL_KEPT_DEXSCREENER_URL: `${KEPT_STUB}/dex`,
  SIGIL_KEPT_GITHUB_URL: `${KEPT_STUB}/github`,
  SIGIL_KEPT_RPC: `${KEPT_STUB}/rpc`,
  SIGIL_KEPT_PACE_MS: "0",
  SIGIL_KEPT_SNAPSHOT: "off",
  // The QHooks round reads qhooks.com and the chain; the browser tests stay offline (it has its own unit tests).
  SIGIL_KEPT_QHOOKS: "off",
  SIGIL_DEV_TOOLS: "on",
  SIGIL_HOLDER_TEST_BALANCES: JSON.stringify({ [privateKeyToAccount(HOLDER_KEY).address]: HOLDER_TOKENS }),
  SIGIL_KEPT_ADMIN_CODE_HASH: `sha256:${createHash("sha256").update(KEPT_ADMIN_CODE).digest("hex")}`,
  ...TEST_MODEL,
});

export default defineConfig({
  testDir: "tests",
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: BASE_URL,
    channel: "chrome",
    headless: true,
    trace: "off",
  },
  projects: [{ name: "chrome", use: { ...devices["Desktop Chrome"], channel: "chrome", viewport: { width: 1440, height: 900 } } }],
  webServer: [
    {
      command: `node --experimental-strip-types telegram/fakeBotApi.ts --port ${TELEGRAM_PORT}`,
      cwd: import.meta.dirname,
      url: `${TELEGRAM_API}/__fake/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { SIGIL_TELEGRAM_TEST_TOKEN: TELEGRAM_TEST_TOKEN },
    },
    {
      command: `npm run start -w @sigil/web`,
      cwd: path.resolve(import.meta.dirname, ".."),
      url: `${BASE_URL}/api/status`,
      reuseExistingServer: false,
      timeout: 60_000,
      // Only this node runs the bot, against the fake Bot API on this machine; the token is a test token that cannot reach Telegram.
      env: { ...serverEnv(PORT, dataDir), SIGIL_TELEGRAM_API: TELEGRAM_API, SIGIL_TELEGRAM_TEST_TOKEN: TELEGRAM_TEST_TOKEN, TELEGRAM_WEBHOOK_SECRET: TELEGRAM_SECRET, TELEGRAM_BOT_USERNAME: TELEGRAM_BOT },
    },
    {
      command: `npm run start -w @sigil/web`,
      cwd: path.resolve(import.meta.dirname, ".."),
      url: `${SECOND_URL}/api/status`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: serverEnv(SECOND_PORT, secondDir),
    },
    {
      command: `nice ${anvil} --port ${ANVIL_PORT} --host 127.0.0.1 --chain-id ${ANVIL_CHAIN_ID} --silent`,
      port: ANVIL_PORT,
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      command: `npm run start -w @sigil/web`,
      cwd: path.resolve(import.meta.dirname, ".."),
      url: `${CHAIN_URL}/api/status`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        ...serverEnv(CHAIN_PORT, chainDir),
        SIGIL_IDENTITY_CHAIN_ID: String(ANVIL_CHAIN_ID),
        SIGIL_IDENTITY_REGISTRY: ANVIL_REGISTRY,
        SIGIL_IDENTITY_READ_RPC: ANVIL_RPC,
      },
    },
  ],
});
