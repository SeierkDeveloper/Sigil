// Sigil Kept v3: insider tracing. Who really holds a token's early supply, read from the chain itself.
//
// Robinhood Chain's public node keeps no old state and has no trace methods, so this works from what it does
// keep: blocks with their transactions, and transfer logs. Kept takes the token's creator (the wallet that sent
// the transaction that made it), the wallets that bought in its first minutes, and links them when:
//   - one wallet sent ETH to two or more of them in the minutes before launch (a common funder),
//   - the creator funded them, or sent them tokens,
//   - one transaction delivered tokens to several of them at once (a bundle),
//   - they passed the token between each other.
// Linked wallets form a cluster. The answer is each cluster's share of the supply when it bought and now, so
// supply spread over many wallets shows up as the one holder it is. Read once per token, then kept.

import type { Db } from "./db";
import { approvedClaim, getToken, isAddress, keptConfig, v4PoolManager } from "./kept";
import { blockAtTime, blockTime, headBlock, readBalance, readLogs, rpcClient, TRANSFER, ZERO, DEAD, type Rpc, type RpcLog } from "./keptchain";
import { findVenue, saveScan, scanOf, v4KeyOf } from "./keptsafety";
import { walletsOf } from "./keptwatch";

type Fetch = typeof fetch;

/** How far before each early buyer's first buy the chain is read for ETH sent to it. Bundlers fund their
 *  wallets seconds before they buy; the node limits how many blocks can be read, so the windows stay short. */
export const FUNDING_WINDOW_S = 45;
/** At most this many blocks are read for funding in all. */
export const MAX_FUNDING_BLOCKS = 4_000;
/** The early window: buys in it count as early. */
export const EARLY_WINDOW_S = 300;
/** At most this many early buyers are followed (the biggest). */
export const MAX_TRACKED = 30;
/** A funder that sent ETH to more wallets than this in the window is an exchange or a bridge, not a link. */
export const MAX_FUNDER_FANOUT = 40;
/** Undisclosed linked wallets holding less than this share of the supply still count as clean. */
export const CLEAN_INSIDER_SHARE = 0.05;

export interface ChainTx {
  hash: string;
  from: string;
  to: string | null;
  value: bigint;
  block: number;
}

/** Every transaction in a range of blocks, read in batches of full blocks. */
export type BlockReader = (from: number, to: number) => Promise<ChainTx[]>;

export function batchBlockReader(url: string, f: Fetch = fetch, batch = 25): BlockReader {
  return async (from, to) => {
    const out: ChainTx[] = [];
    for (let at = from; at <= to; at += batch) {
      const end = Math.min(to, at + batch - 1);
      const body = [];
      for (let n = at; n <= end; n++) body.push({ jsonrpc: "2.0", id: n, method: "eth_getBlockByNumber", params: [`0x${n.toString(16)}`, true] });
      let rows: { result?: { transactions?: { hash: string; from: string; to: string | null; value: string }[] }; id: number }[] = [];
      for (let attempt = 0; attempt < 4; attempt++) {
        const res = await f(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
        if (res.ok) {
          rows = await res.json();
          if (Array.isArray(rows) && !rows.some((r) => (r as { error?: unknown }).error)) break;
        }
        await new Promise((r) => setTimeout(r, 750 * 2 ** attempt));
      }
      for (const row of Array.isArray(rows) ? rows : []) {
        for (const t of row.result?.transactions ?? []) {
          const value = BigInt(t.value ?? "0x0");
          if (value === 0n) continue;
          out.push({ hash: t.hash, from: String(t.from).toLowerCase(), to: t.to ? String(t.to).toLowerCase() : null, value, block: row.id });
        }
      }
    }
    return out;
  };
}

export interface InsiderWallet {
  address: string;
  role: "creator" | "funder" | "early" | "receiver";
  /** Share of the supply it got in the early window. */
  boughtShare: number;
  /** Share of the supply it holds now. */
  holdsShare: number;
  /** Named by the team on its Kept page (disclosed). */
  disclosed: boolean;
}

export interface InsiderLink {
  a: string;
  b: string;
  kind: "funded" | "creator_funded" | "creator_sent" | "bundle" | "passed";
  tx: string;
}

export interface InsiderCluster {
  wallets: InsiderWallet[];
  links: InsiderLink[];
  boughtShare: number;
  holdsShare: number;
  disclosed: boolean;
}

export interface InsiderMap {
  creator: string | null;
  launchBlock: number | null;
  earlyBuyers: number;
  clusters: InsiderCluster[];
  /** What linked wallets the team did not name hold now, as a share of the supply. */
  hiddenHoldsShare: number;
  /** Wallets that bought in the very same block as at least two others in the first seconds. */
  sameBlock: { block: number; wallets: number }[];
  note: string | null;
  /** When the links were traced (the balances may be newer). */
  tracedAt?: number;
  at: number;
}

export interface InsiderDeps {
  rpc?: Rpc;
  fetch?: Fetch;
  blocks?: BlockReader;
  now?: number;
  span?: number;
  log?: (step: string) => void;
}

const share = (part: bigint, whole: bigint) => (whole > 0n ? Number((part * 1_000_000n) / whole) / 1_000_000 : 0);
const addrOf = (topic: string | undefined) => `0x${(topic ?? "").slice(-40)}`.toLowerCase();
const amountOf = (log: RpcLog) => BigInt(log.data === "0x" ? 0 : log.data);

class Union {
  private parent = new Map<string, string>();
  find(a: string): string {
    const p = this.parent.get(a);
    if (!p || p === a) {
      this.parent.set(a, a);
      return a;
    }
    const root = this.find(p);
    this.parent.set(a, root);
    return root;
  }
  join(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(ra, rb);
  }
}

export async function traceInsiders(db: Db, address: string, deps: InsiderDeps = {}): Promise<InsiderMap> {
  const token = address.toLowerCase();
  const now = deps.now ?? Date.now();
  const f = deps.fetch ?? fetch;
  const rpc = deps.rpc ?? rpcClient(keptConfig.rpc, { fetch: f });
  const blocks = deps.blocks ?? batchBlockReader(keptConfig.rpc, f);
  const empty = (note: string): InsiderMap => ({ creator: null, launchBlock: null, earlyBuyers: 0, clusters: [], hiddenHoldsShare: 0, sameBlock: [], note, at: now });

  const t0 = Date.now();
  const step = (name: string) => deps.log?.(`${name} ${Date.now() - t0}ms`);
  const venue = await findVenue(token, f);
  if (!venue?.createdAt) {
    const r = empty("No pool with a known start time, so there is no launch to trace yet.");
    saveScan(db, token, "insiders", r, true, now);
    return r;
  }
  const head = await headBlock(rpc);
  const times = new Map<number, number>();
  const launch = Math.min(await blockAtTime(rpc, venue.createdAt, head, times), head);
  const perSecond = Math.max(1, (head - launch) / Math.max(1, ((await blockTime(rpc, head, times)) - (await blockTime(rpc, launch, times))) / 1000));
  step("launch");
  const supply = BigInt(await rpc.call<string>("eth_call", [{ to: token, data: "0x18160ddd" }, "latest"]));
  const isContract = new Map<string, boolean>();
  const contract = async (a: string) => {
    if (a === ZERO || a === DEAD) return true;
    const known = isContract.get(a);
    if (known !== undefined) return known;
    const code = await rpc.call<string>("eth_getCode", [a, "latest"]);
    const yes = typeof code === "string" && code !== "0x" && code !== "0x0";
    isContract.set(a, yes);
    return yes;
  };
  const skip = new Set([ZERO, DEAD, token, v4PoolManager(), venue.pool]);
  if (venue.kind === 4) {
    const key = await v4KeyOf(db, rpc, venue.pair, venue.createdAt).catch(() => null);
    if (key?.hooks) skip.add(key.hooks);
  }

  // The creator: who sent the first mint.
  let creator: string | null = null;
  await readLogs(rpc, token, [[TRANSFER, `0x${ZERO.slice(2).padStart(64, "0")}`]], Math.max(0, launch - Math.round(perSecond * 3 * 86_400)), Math.min(head, launch + Math.round(perSecond * 3_600)), async (logs) => {
    if (creator || !logs[0]) return;
    const first = [...logs].sort((a, b) => Number(BigInt(a.blockNumber) - BigInt(b.blockNumber)))[0];
    const t = await rpc.call<{ from?: string } | null>("eth_getTransactionByHash", [first.transactionHash]);
    if (t?.from && isAddress(t.from)) creator = t.from.toLowerCase();
  }, deps.span);

  step("creator");
  // The early window: who got tokens from a contract (a pool, a curve, a router) in the first minutes.
  const early = new Map<string, { amount: bigint; block: number }>();
  const byTx = new Map<string, Set<string>>();
  const earlyEnd = Math.min(head, launch + Math.round(perSecond * EARLY_WINDOW_S));
  await readLogs(rpc, token, [[TRANSFER]], launch, earlyEnd, async (logs) => {
    for (const log of logs) {
      const from = addrOf(log.topics[1]);
      const to = addrOf(log.topics[2]);
      if (from === to || skip.has(to)) continue;
      if (!(await contract(from)) || (await contract(to))) continue;
      const block = Number(BigInt(log.blockNumber));
      const e = early.get(to) ?? { amount: 0n, block };
      e.amount += amountOf(log);
      e.block = Math.min(e.block, block);
      early.set(to, e);
      const set = byTx.get(log.transactionHash) ?? new Set<string>();
      set.add(to);
      byTx.set(log.transactionHash, set);
    }
  }, deps.span);

  step("early");
  const tracked = [...early].sort((a, b) => (b[1].amount > a[1].amount ? 1 : b[1].amount < a[1].amount ? -1 : 0)).slice(0, MAX_TRACKED);
  const trackedSet = new Set(tracked.map(([w]) => w));
  const links: InsiderLink[] = [];
  const u = new Union();
  const roles = new Map<string, InsiderWallet["role"]>();
  for (const [w] of tracked) roles.set(w, "early");
  if (creator) roles.set(creator, "creator");

  // Bundles: one transaction delivering tokens to two or more tracked wallets.
  for (const [hash, set] of byTx) {
    const ws = [...set].filter((w) => trackedSet.has(w));
    for (let i = 1; i < ws.length; i++) {
      links.push({ a: ws[0], b: ws[i], kind: "bundle", tx: hash });
      u.join(ws[0], ws[i]);
    }
  }

  // ETH sent to the tracked wallets (and the creator) in the seconds before each one's first buy.
  const targets = new Set([...trackedSet, ...(creator ? [creator] : [])]);
  const lead = Math.round(perSecond * FUNDING_WINDOW_S);
  const windows = tracked.map(([, e]) => [Math.max(0, e.block - lead), e.block] as [number, number]).sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const w of windows) {
    const lastW = merged[merged.length - 1];
    if (lastW && w[0] <= lastW[1] + 1) lastW[1] = Math.max(lastW[1], w[1]);
    else merged.push([...w]);
  }
  let budget = MAX_FUNDING_BLOCKS;
  const funding: ChainTx[] = [];
  for (const [from, to] of merged) {
    if (budget <= 0) break;
    const end = Math.min(to, from + budget - 1);
    budget -= end - from + 1;
    for (const t of await blocks(from, end)) if (t.to && targets.has(t.to) && t.from !== t.to) funding.push(t);
  }
  const fanout = new Map<string, Set<string>>();
  for (const t of funding) {
    const s = fanout.get(t.from) ?? new Set<string>();
    s.add(t.to as string);
    fanout.set(t.from, s);
  }
  for (const [funder, funded] of fanout) {
    if (funded.size > MAX_FUNDER_FANOUT) continue;
    const isCreator = funder === creator;
    if (!isCreator && funded.size < 2) continue;
    if (await contract(funder)) continue;
    if (!roles.has(funder)) roles.set(funder, "funder");
    for (const w of funded) {
      const t = funding.find((x) => x.from === funder && x.to === w);
      links.push({ a: funder, b: w, kind: isCreator ? "creator_funded" : "funded", tx: t?.hash ?? "" });
      u.join(funder, w);
    }
  }

  // Tokens sent by the creator, and passed between tracked wallets, from launch until now.
  const senders = [...(creator ? [creator] : []), ...tracked.map(([w]) => w)];
  for (const sender of senders) {
    await readLogs(rpc, token, [[TRANSFER, `0x${sender.slice(2).padStart(64, "0")}`]], launch, head, async (logs) => {
      for (const log of logs) {
        const to = addrOf(log.topics[2]);
        if (to === sender || skip.has(to) || to === DEAD) continue;
        const fromCreator = sender === creator;
        // An early buyer passing tokens on: to another early buyer, or a real amount (0.1% of the supply or more)
        // to a fresh wallet, the way supply is spread out after a launch.
        if (!fromCreator && !trackedSet.has(to) && amountOf(log) * 1000n < supply) continue;
        if (await contract(to)) continue;
        if (!roles.has(to)) roles.set(to, "receiver");
        links.push({ a: sender, b: to, kind: fromCreator ? "creator_sent" : "passed", tx: log.transactionHash });
        u.join(sender, to);
      }
    }, deps.span);
  }

  step("senders");
  // Same-block buys in the first seconds, shown as a note: snipers often land together without being one.
  const blockCounts = new Map<number, number>();
  for (const [, e] of tracked) if (e.block <= launch + perSecond * 10) blockCounts.set(e.block, (blockCounts.get(e.block) ?? 0) + 1);
  const sameBlock = [...blockCounts].filter(([, n]) => n >= 3).map(([block, wallets]) => ({ block, wallets }));

  // Clusters: groups of two or more linked wallets, or anything linked to the creator.
  const disclosedSet = new Set<string>();
  const t = getToken(db, token);
  if (t?.verified && approvedClaim(db, token)) for (const w of walletsOf(db, token)) disclosedSet.add(w.wallet);
  const groups = new Map<string, Set<string>>();
  for (const l of links) {
    for (const w of [l.a, l.b]) {
      const root = u.find(w);
      const g = groups.get(root) ?? new Set<string>();
      g.add(w);
      groups.set(root, g);
    }
  }
  const clusters: InsiderCluster[] = [];
  let hidden = 0;
  for (const [root, members] of groups) {
    if (members.size < 2) continue;
    const wallets: InsiderWallet[] = [];
    let held = 0n;
    let bought = 0n;
    for (const w of members) {
      const bal = await readBalance(rpc, token, w);
      const got = early.get(w)?.amount ?? 0n;
      held += bal;
      bought += got;
      wallets.push({ address: w, role: roles.get(w) ?? "receiver", boughtShare: share(got, supply), holdsShare: share(bal, supply), disclosed: disclosedSet.has(w) });
    }
    const clusterLinks = links.filter((l) => u.find(l.a) === root);
    const disclosed = wallets.some((w) => w.disclosed || w.role === "creator");
    hidden += wallets.filter((w) => !w.disclosed).reduce((s, w) => s + w.holdsShare, 0);
    wallets.sort((a, b) => b.holdsShare - a.holdsShare);
    clusters.push({ wallets, links: clusterLinks, boughtShare: share(bought, supply), holdsShare: share(held, supply), disclosed });
  }
  clusters.sort((a, b) => b.holdsShare - a.holdsShare);
  step("clusters");
  const map: InsiderMap = {
    creator,
    launchBlock: launch,
    earlyBuyers: early.size,
    clusters,
    hiddenHoldsShare: Math.round(hidden * 1_000_000) / 1_000_000,
    sameBlock,
    note: clusters.length ? null : "No linked wallets found among the creator and the early buyers.",
    tracedAt: now,
    at: now,
  };
  saveScan(db, token, "insiders", map, map.hiddenHoldsShare < CLEAN_INSIDER_SHARE, now);
  return map;
}

/** The full trace is read again after this long; in between only the linked wallets' balances are. */
export const RETRACE_MS = 7 * 86_400_000;

/** Re-reads what each linked wallet holds now, keeping the links (the launch's history does not change). */
export async function refreshInsiderHoldings(db: Db, address: string, deps: InsiderDeps = {}): Promise<InsiderMap | null> {
  const token = address.toLowerCase();
  const prev = scanOf<InsiderMap>(db, token, "insiders");
  if (!prev) return null;
  const now = deps.now ?? Date.now();
  const rpc = deps.rpc ?? rpcClient(keptConfig.rpc, { fetch: deps.fetch });
  const supply = BigInt(await rpc.call<string>("eth_call", [{ to: token, data: "0x18160ddd" }, "latest"]));
  const disclosedSet = new Set<string>();
  const t = getToken(db, token);
  if (t?.verified && approvedClaim(db, token)) for (const w of walletsOf(db, token)) disclosedSet.add(w.wallet);
  let hidden = 0;
  for (const c of prev.result.clusters) {
    for (const w of c.wallets) {
      w.holdsShare = share(await readBalance(rpc, token, w.address), supply);
      w.disclosed = disclosedSet.has(w.address);
    }
    c.holdsShare = Math.round(c.wallets.reduce((s, w) => s + w.holdsShare, 0) * 1_000_000) / 1_000_000;
    c.disclosed = c.wallets.some((w) => w.disclosed || w.role === "creator");
    hidden += c.wallets.filter((w) => !w.disclosed).reduce((s, w) => s + w.holdsShare, 0);
  }
  prev.result.clusters.sort((a, b) => b.holdsShare - a.holdsShare);
  const map: InsiderMap = { ...prev.result, hiddenHoldsShare: Math.round(hidden * 1_000_000) / 1_000_000, at: now, tracedAt: prev.result.tracedAt ?? prev.result.at };
  saveScan(db, token, "insiders", map, map.hiddenHoldsShare < CLEAN_INSIDER_SHARE, now);
  return map;
}

/** A trace when the last one is a week old, otherwise fresh balances on the links already found. */
export async function insidersNow(db: Db, address: string, deps: InsiderDeps = {}): Promise<InsiderMap> {
  const prev = scanOf<InsiderMap>(db, address, "insiders");
  const now = deps.now ?? Date.now();
  if (prev && now - (prev.result.tracedAt ?? prev.result.at) < RETRACE_MS) return (await refreshInsiderHoldings(db, address, deps)) ?? (await traceInsiders(db, address, deps));
  return traceInsiders(db, address, deps);
}

export function insiderLine(m: InsiderMap): string {
  if (m.note && !m.clusters.length) return m.note;
  const pct = (v: number) => `${(v * 100).toLocaleString("en-US", { maximumFractionDigits: v < 0.1 ? 1 : 0 })}%`;
  const total = m.clusters.reduce((s, c) => s + c.holdsShare, 0);
  const wallets = m.clusters.reduce((s, c) => s + c.wallets.length, 0);
  return `${m.clusters.length} group${m.clusters.length === 1 ? "" : "s"} of linked wallets (${wallets} wallets) hold ${pct(total)} of the supply now.`;
}

export { scanOf };
