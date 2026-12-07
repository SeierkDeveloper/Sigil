// Sigil Kept v3: Kept Bond. A verified team locks SIGIL in the KeptBond contract behind one of its promises.
// Kept reads every bond from the chain and shows it with the promise. When the promise breaks (a period the
// chain shows was not kept), Kept's keeper proposes the burn with the leaf of the sealed record that shows the
// break; after the contract's public two-day wait the bond is burned and SIGIL's supply drops by that much.
// A promise that runs its course gets its bond back. Off until SIGIL_KEPT_BOND is set; burning needs
// SIGIL_KEPT_BOND_KEEPER_KEY too.

import { createPublicClient, createWalletClient, decodeEventLog, encodeEventTopics, formatUnits, http, keccak256, stringToBytes } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Db } from "./db";
import { addRecord, getMeta, getToken, keptConfig, setMeta } from "./kept";
import { headBlock, readLogs, rpcClient, type Rpc } from "./keptchain";
import { robinhoodChain } from "./keptclean";
import { BOND_ABI } from "./keptcontracts";
import { addEvent } from "./keptwatch";

type Row = Record<string, unknown>;

export const SIGIL_TOKEN_ADDRESS = "0x1e786d31934fc64f450ee47e3f61b41516312f4e";

export const bondConfig = {
  get address(): string | null {
    const a = process.env.SIGIL_KEPT_BOND?.trim().toLowerCase() ?? "";
    return /^0x[0-9a-f]{40}$/.test(a) ? a : null;
  },
  get keeperKey(): `0x${string}` | null {
    const k = process.env.SIGIL_KEPT_BOND_KEEPER_KEY?.trim() ?? "";
    return /^0x[0-9a-fA-F]{64}$/.test(k) ? (k as `0x${string}`) : null;
  },
  /** The block the contract was deployed in: reading starts there. */
  get fromBlock(): number {
    const n = Number(process.env.SIGIL_KEPT_BOND_FROM ?? 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
  },
};

export function trackKeptBond(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS kept_bonds (
      id INTEGER PRIMARY KEY,
      token TEXT NOT NULL,
      team TEXT NOT NULL,
      promise_hash TEXT NOT NULL,
      promise_id TEXT,
      amount TEXT NOT NULL,
      until_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('active', 'released', 'burn_pending', 'burned')),
      burn_at INTEGER,
      evidence TEXT,
      tx TEXT NOT NULL,
      block INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS kept_bonds_by_token ON kept_bonds (token);
  `);
}

/** A promise's id as the contract holds it. */
export const promiseHash = (promiseId: string) => keccak256(stringToBytes(promiseId));

export interface KeptBondRow {
  id: number;
  token: string;
  team: string;
  promiseId: string | null;
  amount: string;
  amountText: string;
  until: number;
  state: "active" | "released" | "burn_pending" | "burned";
  burnAt: number | null;
  evidence: string | null;
  tx: string;
}

const toBond = (r: Row): KeptBondRow => ({
  id: Number(r.id),
  token: String(r.token),
  team: String(r.team),
  promiseId: r.promise_id == null ? null : String(r.promise_id),
  amount: String(r.amount),
  amountText: Number(formatUnits(BigInt(String(r.amount)), 18)).toLocaleString("en-US", { maximumFractionDigits: 0 }),
  until: Number(r.until_at),
  state: String(r.state) as KeptBondRow["state"],
  burnAt: r.burn_at == null ? null : Number(r.burn_at),
  evidence: r.evidence == null ? null : String(r.evidence),
  tx: String(r.tx),
});

export function bondsOf(db: Db, token: string): KeptBondRow[] {
  return (db.prepare("SELECT * FROM kept_bonds WHERE token = ? ORDER BY id DESC").all(token.toLowerCase()) as Row[]).map(toBond);
}

export function bondTotals(db: Db): { active: string; burned: string; count: number } {
  const rows = db.prepare("SELECT state, amount FROM kept_bonds").all() as Row[];
  let active = 0n;
  let burned = 0n;
  for (const r of rows) {
    if (r.state === "active" || r.state === "burn_pending") active += BigInt(String(r.amount));
    if (r.state === "burned") burned += BigInt(String(r.amount));
  }
  return { active: active.toString(), burned: burned.toString(), count: rows.length };
}

const EVENTS = ["Posted", "Released", "BurnProposed", "BurnCancelled", "Burned"] as const;
const TOPICS = EVENTS.map((e) => encodeEventTopics({ abi: BOND_ABI, eventName: e })[0] as string);

export interface BondDeps {
  rpc?: Rpc;
  fetch?: typeof fetch;
  now?: number;
  /** Sends a keeper transaction (tests stand in for the chain). */
  keeper?: (fn: "proposeBurn" | "executeBurn", id: number, evidence?: `0x${string}`) => Promise<string>;
}

/** Reads the contract's events since the last round into kept_bonds, then lets the keeper act. */
export async function bondTick(db: Db, deps: BondDeps = {}): Promise<string | null> {
  const address = bondConfig.address;
  if (!keptConfig.on || !address) return null;
  const now = deps.now ?? Date.now();
  const rpc = deps.rpc ?? rpcClient(keptConfig.rpc, { fetch: deps.fetch });
  const head = await headBlock(rpc);
  const from = Number(getMeta(db, "bond_block") ?? bondConfig.fromBlock - 1) + 1;
  let seen = 0;
  if (head >= from) {
    for (const topic of TOPICS) {
      await readLogs(rpc, address, [[topic]], from, head, (logs) => {
        for (const log of logs) {
          const ev = decodeEventLog({ abi: BOND_ABI, data: log.data as `0x${string}`, topics: log.topics as [`0x${string}`, ...`0x${string}`[]] }) as { eventName: string; args: Record<string, unknown> };
          applyEvent(db, ev, log.transactionHash, Number(BigInt(log.blockNumber)), now);
          seen++;
        }
      });
    }
    setMeta(db, "bond_block", String(head));
  }
  const acted = await keeperRound(db, deps, now);
  return `bonds: ${seen} events${acted ? `, keeper ${acted}` : ""}`;
}

function applyEvent(db: Db, ev: { eventName: string; args: Record<string, unknown> }, tx: string, block: number, now: number): void {
  const id = Number(ev.args.id as bigint);
  if (ev.eventName === "Posted") {
    const token = String(ev.args.token).toLowerCase();
    const hash = String(ev.args.promiseId).toLowerCase();
    const promise = (db.prepare("SELECT id FROM kept_promises WHERE address = ?").all(token) as Row[]).map((r) => String(r.id)).find((p) => promiseHash(p) === hash) ?? null;
    const ins = db
      .prepare("INSERT OR IGNORE INTO kept_bonds (id, token, team, promise_hash, promise_id, amount, until_at, state, tx, block, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)")
      .run(id, token, String(ev.args.team).toLowerCase(), hash, promise, (ev.args.amount as bigint).toString(), Number(ev.args.until as bigint) * 1000, tx.toLowerCase(), block, now);
    if (ins.changes) {
      addRecord(db, token, "bond", String(id), { bond: id, team: String(ev.args.team).toLowerCase(), promise, amount: (ev.args.amount as bigint).toString(), until: new Date(Number(ev.args.until as bigint) * 1000).toISOString(), tx: tx.toLowerCase() }, now);
      const t = getToken(db, token);
      if (t) addEvent(db, token, "update", `bond:${id}`, `${t.name} bonded SIGIL behind a promise`, `${t.name} locked ${toBond(db.prepare("SELECT * FROM kept_bonds WHERE id = ?").get(id) as Row).amountText} SIGIL behind a promise. If it breaks, the SIGIL is burned.`, `/kept/${token}#bonds`, now);
    }
    return;
  }
  const set = (sql: string, ...args: (string | number | null)[]) => db.prepare(`UPDATE kept_bonds SET ${sql}, updated_at = ? WHERE id = ?`).run(...args, now, id);
  if (ev.eventName === "Released") set("state = 'released', burn_at = NULL");
  if (ev.eventName === "BurnProposed") set("state = 'burn_pending', burn_at = ?, evidence = ?", Number(ev.args.burnAt as bigint) * 1000, String(ev.args.evidence));
  if (ev.eventName === "BurnCancelled") set("state = 'active', burn_at = NULL, evidence = NULL");
  if (ev.eventName === "Burned") {
    set("state = 'burned'");
    const b = db.prepare("SELECT * FROM kept_bonds WHERE id = ?").get(id) as Row | undefined;
    const t = b ? getToken(db, String(b.token)) : null;
    if (b && t) addEvent(db, t.address, "broken", `bond-burned:${id}`, `${t.name}'s bond was burned`, `${toBond(b).amountText} SIGIL bonded behind a broken promise was burned.`, `/kept/${t.address}#bonds`, now);
  }
}

/** The keeper: proposes the burn of a bond whose promise broke, and carries out burns whose wait is over. */
async function keeperRound(db: Db, deps: BondDeps, now: number): Promise<number> {
  const send = deps.keeper ?? (bondConfig.keeperKey ? keeperSender(bondConfig.keeperKey) : null);
  if (!send) return 0;
  let acted = 0;
  const active = (db.prepare("SELECT * FROM kept_bonds WHERE state = 'active' AND promise_id IS NOT NULL").all() as Row[]).map(toBond);
  for (const b of active) {
    if (b.until <= now) continue;
    const broken = db
      .prepare("SELECT r.leaf FROM kept_periods pe JOIN kept_records r ON r.id = pe.record_id WHERE pe.promise_id = ? AND pe.state = 'broken' ORDER BY pe.idx LIMIT 1")
      .get(b.promiseId) as Row | undefined;
    if (!broken?.leaf) continue;
    await send("proposeBurn", b.id, `0x${String(broken.leaf).replace(/^0x/, "")}` as `0x${string}`);
    acted++;
  }
  const due = (db.prepare("SELECT * FROM kept_bonds WHERE state = 'burn_pending' AND burn_at <= ?").all(now) as Row[]).map(toBond);
  for (const b of due) {
    await send("executeBurn", b.id);
    acted++;
  }
  return acted;
}

function keeperSender(key: `0x${string}`) {
  return async (fn: "proposeBurn" | "executeBurn", id: number, evidence?: `0x${string}`) => {
    const account = privateKeyToAccount(key);
    const wallet = createWalletClient({ account, chain: robinhoodChain, transport: http(keptConfig.rpc) });
    const pub = createPublicClient({ chain: robinhoodChain, transport: http(keptConfig.rpc) });
    const hash =
      fn === "proposeBurn"
        ? await wallet.writeContract({ address: bondConfig.address as `0x${string}`, abi: BOND_ABI, functionName: "proposeBurn", args: [BigInt(id), evidence!] })
        : await wallet.writeContract({ address: bondConfig.address as `0x${string}`, abi: BOND_ABI, functionName: "executeBurn", args: [BigInt(id)] });
    await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    return hash;
  };
}

/** What the team page needs to post a bond from the team's own wallet. */
export function bondInfo(): { address: string | null; sigil: string; chainId: number; minTermDays: number; maxTermDays: number } {
  return { address: bondConfig.address, sigil: SIGIL_TOKEN_ADDRESS, chainId: robinhoodChain.id, minTermDays: 1, maxTermDays: 730 };
}
