// Sigil Kept v3: block-by-block alerts. Every few seconds Kept reads the newest blocks for transfers of the
// verified tokens and of the tokens people follow, and the moment a team wallet, a wallet found on the chain,
// or a linked insider wallet sends tokens out, followers get the notification. The five-minute watch still
// reads every wallet in full; a move seen here first is stored the same way, so it is never told twice.

import { formatUnits } from "viem";
import type { Db } from "./db";
import { getMeta, getToken, keptConfig, setMeta } from "./kept";
import { headBlock, rpcClient, TRANSFER, type Rpc, type RpcLog } from "./keptchain";
import { scanOf } from "./keptsafety";
import type { InsiderMap } from "./keptinsiders";
import { addEvent, amountText, contractCached, marketOf, sendPushes, swapped, toWallet, tokenDecimals, usdText, walletRole, type PushSender } from "./keptwatch";

type Row = Record<string, unknown>;

/** How often the newest blocks are read. */
export const LIVE_EVERY_MS = 3_000;
/** At most this many blocks a round (about a minute of chain); a node that falls further behind catches up. */
export const LIVE_MAX_BLOCKS = 600;
/** A linked insider wallet's move is told when it is at least this share of the supply. */
export const INSIDER_MIN_SHARE = 0.001;

export interface LiveDeps {
  rpc?: Rpc;
  fetch?: typeof fetch;
  now?: number;
  send?: PushSender;
}

interface Watched {
  token: string;
  wallets: Map<string, { kind: "team" | "insider"; walletId: string | null; label: string; source: string }>;
}

/** The tokens to read and, for each, the wallets whose moves out are news. */
export function watchedTokens(db: Db): Watched[] {
  const out = new Map<string, Watched>();
  const get = (token: string) => {
    let w = out.get(token);
    if (!w) {
      w = { token, wallets: new Map() };
      out.set(token, w);
    }
    return w;
  };
  const team = db
    .prepare(
      `SELECT w.* FROM kept_wallets w JOIN kept_tokens t ON t.address = w.address
       WHERE w.removed_at IS NULL AND t.verified = 1 AND t.hidden = 0
       AND EXISTS (SELECT 1 FROM kept_claims c WHERE c.id = w.claim_id AND c.state = 'approved')`,
    )
    .all() as Row[];
  for (const r of team) {
    const w = toWallet(r);
    get(w.address).wallets.set(w.wallet, { kind: "team", walletId: w.id, label: w.label, source: w.source });
  }
  // Linked wallets from the insider map of every verified or followed token.
  const tokens = db
    .prepare("SELECT address FROM kept_tokens WHERE hidden = 0 AND (verified = 1 OR address IN (SELECT DISTINCT address FROM kept_follows))")
    .all() as Row[];
  for (const r of tokens) {
    const address = String(r.address);
    const map = scanOf<InsiderMap>(db, address, "insiders")?.result;
    for (const c of map?.clusters ?? []) {
      for (const w of c.wallets) {
        const entry = get(address);
        if (!entry.wallets.has(w.address)) entry.wallets.set(w.address, { kind: "insider", walletId: null, label: w.role === "creator" ? "Creator wallet" : "Linked wallet", source: "insiders" });
      }
    }
  }
  return [...out.values()].filter((w) => w.wallets.size > 0);
}

let running = false;

/** One round: the blocks since the last round, every watched move out turned into an event and pushed at once. */
export async function liveTick(db: Db, deps: LiveDeps = {}): Promise<{ blocks: number; events: number } | null> {
  if (!keptConfig.on || running) return null;
  running = true;
  try {
    const rpc = deps.rpc ?? rpcClient(keptConfig.rpc, { fetch: deps.fetch, retries: 1 });
    const now = deps.now ?? Date.now();
    const head = await headBlock(rpc);
    const last = Number(getMeta(db, "live_block") ?? head - 1);
    if (head <= last) return { blocks: 0, events: 0 };
    const from = Math.max(last + 1, head - LIVE_MAX_BLOCKS + 1);
    const watched = watchedTokens(db);
    let events = 0;
    if (watched.length) {
      const byToken = new Map(watched.map((w) => [w.token, w]));
      const logs = await rpc.call<RpcLog[]>("eth_getLogs", [{ address: [...byToken.keys()], topics: [TRANSFER], fromBlock: `0x${from.toString(16)}`, toBlock: `0x${head.toString(16)}` }]);
      const contracts = new Map<string, boolean>();
      for (const log of logs) {
        const tokenAddr = log.address.toLowerCase();
        const w = byToken.get(tokenAddr);
        const sender = `0x${log.topics[1]?.slice(-40) ?? ""}`.toLowerCase();
        const to = `0x${log.topics[2]?.slice(-40) ?? ""}`.toLowerCase();
        const who = w?.wallets.get(sender);
        if (!w || !who || sender === to) continue;
        const token = getToken(db, tokenAddr);
        if (!token) continue;
        const amount = BigInt(log.data === "0x" ? 0 : log.data);
        const decimals = await tokenDecimals(db, rpc, tokenAddr);
        const block = Number(BigInt(log.blockNumber));
        const logIndex = Number(BigInt(log.logIndex));
        const txHash = log.transactionHash.toLowerCase();
        const market = marketOf(db, tokenAddr);
        const pools = new Set(market?.pools ?? []);
        const viaContract = pools.has(to) || (await contractCached(rpc, to, contracts));
        const trade = viaContract && (await swapped(rpc, txHash)) ? "sell" : null;
        const usd = trade && market?.priceUsd ? Number(formatUnits(amount, decimals)) * market.priceUsd : null;
        if (who.kind === "team" && who.walletId) {
          const ins = db
            .prepare("INSERT OR IGNORE INTO kept_moves (wallet_id, tx, log_index, block, at, dir, other, amount, kind, usd) VALUES (?, ?, ?, ?, ?, 'out', ?, ?, ?, ?)")
            .run(who.walletId, txHash, logIndex, block, now, to, amount.toString(), trade, usd);
          if (!ins.changes) continue;
          const label = who.source === "chain" ? `${who.label} (found on chain)` : who.label;
          addEvent(
            db,
            tokenAddr,
            "move",
            `${who.walletId}:${txHash}:${logIndex}`,
            trade ? `${token.name}, ${walletRole(who)} sold ${token.symbol}` : `${token.name}, ${walletRole(who)} sent ${token.symbol}`,
            trade
              ? `${label} sold ${amountText(amount.toString(), decimals)} ${token.symbol}${usd ? `, about ${usdText(usd)}` : ""}, just now.`
              : `${label} sent ${amountText(amount.toString(), decimals)} ${token.symbol} to ${to.slice(0, 6)}...${to.slice(-4)}, just now.`,
            `/kept/${tokenAddr}#insiders`,
            now,
          );
          events++;
        } else {
          const supply = BigInt(await rpc.call<string>("eth_call", [{ to: tokenAddr, data: "0x18160ddd" }, "latest"]));
          if (supply > 0n && Number((amount * 1_000_000n) / supply) / 1_000_000 < INSIDER_MIN_SHARE) continue;
          const before = db.prepare("SELECT 1 FROM kept_events WHERE kind = 'move' AND ref = ?").get(`insider:${sender}:${txHash}:${logIndex}`);
          if (before) continue;
          addEvent(
            db,
            tokenAddr,
            "move",
            `insider:${sender}:${txHash}:${logIndex}`,
            trade ? `${token.name}, an insider wallet sold ${token.symbol}` : `${token.name}, an insider wallet moved ${token.symbol}`,
            `${who.label} ${sender.slice(0, 6)}...${sender.slice(-4)}, linked to the launch, ${trade ? "sold" : "sent"} ${amountText(amount.toString(), decimals)} ${token.symbol}${usd ? `, about ${usdText(usd)}` : ""}, just now.`,
            `/kept/${tokenAddr}#insiders`,
            now,
          );
          events++;
        }
      }
    }
    setMeta(db, "live_block", String(head));
    setMeta(db, "live_at", String(now));
    if (events) await sendPushes(db, deps.send, now);
    return { blocks: head - from + 1, events };
  } finally {
    running = false;
  }
}

/** How far behind the chain the live watch is, for the status page. */
export function liveState(db: Db): { block: number | null; at: number | null } {
  const b = getMeta(db, "live_block");
  const a = getMeta(db, "live_at");
  return { block: b ? Number(b) : null, at: a ? Number(a) : null };
}
