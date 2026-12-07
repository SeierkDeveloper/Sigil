// Sigil Kept v3: proof of clean supply, and the on-chain registry.
//
// Clean supply: a verified token whose three checks all pass, read again every day. Insider tracing finds no
// linked wallets the team did not name holding a real share of the supply, the sell test shows holders can
// sell at a tax of at most 10%, and the X-ray finds no owner power still in use and no way to swap the code.
// Each time a token becomes clean, or stops being clean, Kept writes a public record that is sealed on chain
// with the hour, so "clean since" is provable and a lost mark leaves a trace.
//
// The registry: every verified token's state, its clean mark and its promise score, written to the
// KeptRegistry contract on Robinhood Chain whenever one of them changes, so any app, bot or contract reads
// Kept's answer from the chain without asking Sigil's server. Off until SIGIL_KEPT_REGISTRY and
// SIGIL_KEPT_REGISTRY_KEY are set.

import { createPublicClient, createWalletClient, defineChain, http, keccak256, stringToBytes } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Db } from "./db";
import { addRecord, approvedClaim, getMeta, getToken, KEPT_CHAIN_ID, keptConfig, setMeta } from "./kept";
import { tokenScore } from "./keptchain";
import { scanOf, sellTest, xray, type SellTest, type Xray, type SafetyDeps } from "./keptsafety";
import { insidersNow, CLEAN_INSIDER_SHARE, type InsiderDeps, type InsiderMap } from "./keptinsiders";
import { REGISTRY_ABI } from "./keptcontracts";

type Row = Record<string, unknown>;

export const MAX_CLEAN_TAX = 0.1;
/** How old a check may be when the daily verdict is made; older ones are read again first. */
export const CHECK_MAX_AGE_MS = 20 * 3_600_000;

export interface CleanVerdict {
  clean: boolean;
  /** What failed, in words; empty when clean. */
  reasons: string[];
  checks: { insiders: boolean; sell: boolean; contract: boolean };
  since: string | null;
  recordId: string | null;
  at: number;
}

export function judge(insiders: InsiderMap | null, sell: SellTest | null, x: Xray | null): Pick<CleanVerdict, "clean" | "reasons" | "checks"> {
  const reasons: string[] = [];
  const insidersOk = !!insiders && insiders.hiddenHoldsShare < CLEAN_INSIDER_SHARE;
  if (!insiders) reasons.push("The insider tracing has not run yet.");
  else if (!insidersOk) reasons.push(`Linked wallets the team did not name hold ${(insiders.hiddenHoldsShare * 100).toFixed(1)}% of the supply.`);
  const taxes = sell ? [sell.buyTax, sell.transferTax, sell.sellTax].map((v) => v ?? 0) : [];
  const sellOk = !!sell && sell.outcome === "sold" && taxes.every((t) => t <= MAX_CLEAN_TAX);
  if (!sell) reasons.push("The sell test has not run yet.");
  else if (sell.outcome !== "sold") reasons.push("The sell test did not go through.");
  else if (!sellOk) reasons.push(`The token keeps more than ${MAX_CLEAN_TAX * 100}% on a buy, transfer or sell.`);
  const live = x?.powers.filter((p) => p.live) ?? [];
  const contractOk = !!x && x.isContract && x.code !== "upgradeable" && live.length === 0;
  if (!x) reasons.push("The contract X-ray has not run yet.");
  else if (x.code === "upgradeable") reasons.push("The token's code can be replaced.");
  else if (live.length) reasons.push(`The owner can still ${live.map((p) => p.label).join(", ")}.`);
  return { clean: insidersOk && sellOk && contractOk, reasons, checks: { insiders: insidersOk, sell: sellOk, contract: contractOk } };
}

export function cleanOf(db: Db, address: string): CleanVerdict | null {
  const v = getMeta(db, `clean:${address.toLowerCase()}`);
  return v ? (JSON.parse(v) as CleanVerdict) : null;
}

/** Runs any check older than CHECK_MAX_AGE_MS, then judges, and writes a record when the verdict changes. */
export async function checkClean(db: Db, address: string, deps: SafetyDeps & InsiderDeps = {}): Promise<CleanVerdict> {
  const token = address.toLowerCase();
  const now = deps.now ?? Date.now();
  const fresh = (kind: "sell" | "xray" | "insiders") => {
    const s = scanOf(db, token, kind);
    return s && now - s.at < CHECK_MAX_AGE_MS ? s.result : null;
  };
  const insiders = (fresh("insiders") as InsiderMap | null) ?? (await insidersNow(db, token, deps));
  const sell = (fresh("sell") as SellTest | null) ?? (await sellTest(db, token, deps));
  const x = (fresh("xray") as Xray | null) ?? (await xray(db, token, deps));
  const verdict = judge(insiders, sell, x);
  const before = cleanOf(db, token);
  let since = before?.clean && verdict.clean ? before.since : null;
  let recordId = before?.recordId ?? null;
  if (!before || before.clean !== verdict.clean) {
    const record = addRecord(db, token, verdict.clean ? "clean" : "unclean", token, {
      clean: verdict.clean,
      checks: verdict.checks,
      reasons: verdict.reasons,
      hiddenInsiderShare: insiders?.hiddenHoldsShare ?? null,
      sell: sell ? { outcome: sell.outcome, buyTax: sell.buyTax, transferTax: sell.transferTax, sellTax: sell.sellTax } : null,
      codeHash: x?.codeHash ?? null,
    }, now);
    recordId = record.id;
    if (verdict.clean) since = new Date(now).toISOString();
  }
  const out: CleanVerdict = { ...verdict, since, recordId, at: now };
  setMeta(db, `clean:${token}`, JSON.stringify(out));
  return out;
}

let cleaning = false;

/** Hourly: every verified token's verdict made again once a day, a few tokens a round. */
export async function cleanTick(db: Db, deps: SafetyDeps & InsiderDeps & { batch?: number } = {}): Promise<string | null> {
  if (!keptConfig.on || cleaning) return null;
  cleaning = true;
  try {
    const now = deps.now ?? Date.now();
    const verified = (db.prepare("SELECT address FROM kept_tokens WHERE verified = 1 AND hidden = 0").all() as Row[]).map((r) => String(r.address));
    const due = verified.filter((a) => {
      const v = cleanOf(db, a);
      return !v || now - v.at > CHECK_MAX_AGE_MS;
    });
    let done = 0;
    const errors: string[] = [];
    for (const address of due.slice(0, deps.batch ?? 4)) {
      try {
        await checkClean(db, address, deps);
        done++;
      } catch (err) {
        errors.push(`${address.slice(0, 8)}: ${(err as Error).message.slice(0, 80)}`);
      }
    }
    return `clean: ${done} judged of ${due.length} due${errors.length ? `; ${errors.join(", ")}` : ""}`;
  } finally {
    cleaning = false;
  }
}

// ---------------------------------------------------------------- the registry

export const registryConfig = {
  get address(): string | null {
    const a = process.env.SIGIL_KEPT_REGISTRY?.trim().toLowerCase() ?? "";
    return /^0x[0-9a-f]{40}$/.test(a) ? a : null;
  },
  get key(): `0x${string}` | null {
    const k = process.env.SIGIL_KEPT_REGISTRY_KEY?.trim() ?? "";
    return /^0x[0-9a-fA-F]{64}$/.test(k) ? (k as `0x${string}`) : null;
  },
};

export const robinhoodChain = defineChain({
  id: KEPT_CHAIN_ID,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [keptConfig.rpc] } },
});

/** The registry's states, as in KeptRegistry.State. */
const STATE = { unknown: 0, listed: 1, verified: 2, revoked: 3 } as const;

export interface RegistryEntry {
  token: string;
  state: number;
  clean: boolean;
  kept: number;
  decided: number;
  verifiedSince: number;
  record: `0x${string}`;
}

/** What the registry should hold for every token Kept has a verdict on. */
export function registryEntries(db: Db): RegistryEntry[] {
  const rows = db.prepare("SELECT address, verified FROM kept_tokens WHERE hidden = 0 AND (verified = 1 OR address IN (SELECT address FROM kept_claims WHERE state = 'revoked'))").all() as Row[];
  const out: RegistryEntry[] = [];
  for (const r of rows) {
    const address = String(r.address);
    const verified = Number(r.verified) === 1;
    const claim = verified ? approvedClaim(db, address) : null;
    const score = tokenScore(db, address);
    const clean = cleanOf(db, address);
    const leaf = (db.prepare("SELECT leaf FROM kept_records WHERE address = ? ORDER BY created_at DESC, id DESC LIMIT 1").get(address) as Row | undefined)?.leaf;
    out.push({
      token: address,
      state: verified ? STATE.verified : STATE.revoked,
      clean: verified && !!clean?.clean,
      kept: Math.min(65_535, score.kept),
      decided: Math.min(65_535, score.decided),
      verifiedSince: claim?.decidedAt ? Math.floor(Date.parse(claim.decidedAt) / 1000) : 0,
      record: (leaf ? `0x${String(leaf).replace(/^0x/, "")}` : `0x${"0".repeat(64)}`) as `0x${string}`,
    });
  }
  return out;
}

const entryHash = (e: RegistryEntry) => keccak256(stringToBytes(`${e.state}|${e.clean}|${e.kept}|${e.decided}|${e.verifiedSince}`));

/** The entries that changed since the last write (the record leaf alone changing is not a reason to write). */
export function registryChanges(db: Db): RegistryEntry[] {
  const pushed = JSON.parse(getMeta(db, "registry_pushed") ?? "{}") as Record<string, string>;
  return registryEntries(db).filter((e) => pushed[e.token] !== entryHash(e));
}

export interface RegistryDeps {
  send?: (entries: RegistryEntry[]) => Promise<string>;
  now?: number;
}

/** Writes the changed entries to the registry, up to 40 a transaction. */
export async function registryTick(db: Db, deps: RegistryDeps = {}): Promise<string | null> {
  const address = registryConfig.address;
  const key = registryConfig.key;
  if (!keptConfig.on || ((!address || !key) && !deps.send)) return null;
  const changes = registryChanges(db).slice(0, 40);
  if (!changes.length) return "registry: up to date";
  const send =
    deps.send ??
    (async (entries: RegistryEntry[]) => {
      const account = privateKeyToAccount(key!);
      const wallet = createWalletClient({ account, chain: robinhoodChain, transport: http(keptConfig.rpc) });
      const pub = createPublicClient({ chain: robinhoodChain, transport: http(keptConfig.rpc) });
      const hash = await wallet.writeContract({
        address: address as `0x${string}`,
        abi: REGISTRY_ABI,
        functionName: "setStatuses",
        args: [
          entries.map((e) => e.token as `0x${string}`),
          entries.map((e) => ({ state: e.state, clean: e.clean, kept: e.kept, decided: e.decided, verifiedSince: BigInt(e.verifiedSince), updatedAt: 0n, record: e.record })),
        ],
      });
      const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
      if (receipt.status !== "success") throw new Error(`registry write ${hash} failed`);
      return hash;
    });
  const hash = await send(changes);
  const pushed = JSON.parse(getMeta(db, "registry_pushed") ?? "{}") as Record<string, string>;
  for (const e of changes) pushed[e.token] = entryHash(e);
  setMeta(db, "registry_pushed", JSON.stringify(pushed));
  setMeta(db, "registry_tx", hash);
  setMeta(db, "registry_at", String(deps.now ?? Date.now()));
  return `registry: ${changes.length} written in ${hash}`;
}

/** Reads one token's entry back from the contract (what an app sees). */
export async function readRegistry(token: string, f: typeof fetch = fetch): Promise<{ state: number; clean: boolean; kept: number; decided: number; updatedAt: number } | null> {
  const address = registryConfig.address;
  if (!address) return null;
  const pub = createPublicClient({ chain: robinhoodChain, transport: http(keptConfig.rpc, { fetchFn: f }) });
  const s = (await pub.readContract({ address: address as `0x${string}`, abi: REGISTRY_ABI, functionName: "statusOf", args: [token as `0x${string}`] })) as {
    state: number;
    clean: boolean;
    kept: number;
    decided: number;
    updatedAt: bigint;
  };
  return { state: Number(s.state), clean: s.clean, kept: Number(s.kept), decided: Number(s.decided), updatedAt: Number(s.updatedAt) };
}

export { getToken };
