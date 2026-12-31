// Publishing seal roots to the SigilSeal contract. OFF by default: nothing here
// runs unless SIGIL_ANCHOR=on and the contract address, an RPC URL and the
// sealer key are all set. While it is off, the site labels every seal "local".

import { createPublicClient, createWalletClient, defineChain, http, parseAbi, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Db } from "./db";
import { serverConfig } from "./config";
import { markAnchored, unanchoredSeals, type SealRow } from "./seal";

const ABI = parseAbi([
  "function sealMany(uint64[] hours_, bytes32[] roots, uint32[] leaves)",
  "struct Seal { bytes32 root; uint32 leaves; uint64 sealedAt; }",
  "function sealOf(uint64 hour) view returns (Seal)",
  "event Sealed(uint64 indexed hour, bytes32 root, uint32 leaves)",
  "error NotSealer()",
  "error ZeroRoot()",
  "error EmptySeal()",
  "error HourNotOver(uint64 hour)",
  "error AlreadySealed(uint64 hour)",
  "error LengthMismatch()",
]);

export type AnchorStatus = { mode: "local"; reason: string } | { mode: "anchored"; contract: string };

export function anchorStatus(): AnchorStatus {
  if (!serverConfig.anchorEnabled) return { mode: "local", reason: "Anchoring is switched off." };
  const { rpcUrl, contract, sealerKey } = serverConfig.anchor;
  if (!rpcUrl || !/^0x[0-9a-fA-F]{40}$/.test(contract) || !/^0x[0-9a-fA-F]{64}$/.test(sealerKey)) {
    return { mode: "local", reason: "Anchoring is switched on but not fully configured." };
  }
  if (serverConfig.sealSeconds !== 3600) return { mode: "local", reason: "Anchoring needs one-hour seals." };
  return { mode: "anchored", contract };
}

type Chain = Pick<PublicClient, "readContract" | "getBlock" | "getBlockNumber" | "getContractEvents">;

/** The transaction that published an hour, found by the second the contract wrote down. */
async function publishedIn(chain: Chain, contract: Hex, hour: number, second: bigint): Promise<Hex | null> {
  const first = async (after: bigint, low: bigint, high: bigint) => {
    while (low < high) {
      const mid = (low + high) / 2n;
      if ((await chain.getBlock({ blockNumber: mid })).timestamp >= after) high = mid;
      else low = mid + 1n;
    }
    return low;
  };
  const newest = await chain.getBlockNumber();
  const from = await first(second, 0n, newest);
  const to = await first(second + 1n, from, newest);
  const logs = await chain.getContractEvents({ address: contract, abi: ABI, eventName: "Sealed", args: { hour: BigInt(hour) }, fromBlock: from, toBlock: to });
  return logs[0]?.transactionHash ?? null;
}

/** The most hours sent in one transaction. */
const PER_TRANSACTION = 24;

/**
 * Seals that are on the chain already although this node never heard back, because its answer was lost on the way.
 * They are written down as published. What is left is returned: sending an hour twice makes the whole transaction
 * fail, so one lost answer would otherwise hold up every later hour. An hour that cannot be written down yet is passed
 * over and looked at again next time: it never stops the ones after it.
 */
export async function settlePublished(db: Db, chain: Chain, contract: Hex, seals: SealRow[], max = PER_TRANSACTION): Promise<SealRow[]> {
  const left: SealRow[] = [];
  for (const s of seals) {
    if (left.length >= max) break;
    const there = await chain.readContract({ address: contract, abi: ABI, functionName: "sealOf", args: [BigInt(s.hour)] });
    if (/^0x0*$/.test(there.root)) {
      left.push(s);
      continue;
    }
    if (there.root.toLowerCase() !== s.root.toLowerCase()) {
      console.error(`[sigil] hour ${s.hour} is on chain with another root`);
      continue;
    }
    const tx = await publishedIn(chain, contract, s.hour, there.sealedAt).catch(() => null);
    if (tx) markAnchored(db, [s.hour], tx);
    else console.error(`[sigil] hour ${s.hour} is on chain, its transaction was not found yet`);
  }
  return left;
}

let running = false;

/** Sends unpublished seals to the contract in one transaction. Returns the transaction hash, or null when there was nothing to do. */
export async function anchorPending(db: Db): Promise<string | null> {
  const status = anchorStatus();
  if (status.mode !== "anchored" || running) return null;
  // More than one transaction holds, so hours that stay unsettled never fill the whole batch.
  const waiting = unanchoredSeals(db, 500);
  if (waiting.length === 0) return null;
  running = true;
  try {
    const { rpcUrl, sealerKey } = serverConfig.anchor;
    const transport = http(rpcUrl);
    const probe = createPublicClient({ transport });
    const chainId = await probe.getChainId();
    const chain = defineChain({ id: chainId, name: "anchor", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } });
    const account = privateKeyToAccount(sealerKey as Hex);
    const wallet = createWalletClient({ account, chain, transport });
    const publicClient = createPublicClient({ chain, transport });
    const seals = await settlePublished(db, publicClient, status.contract as Hex, waiting);
    if (seals.length === 0) return null;
    const hash = await wallet.writeContract({
      address: status.contract as Hex,
      abi: ABI,
      functionName: "sealMany",
      args: [seals.map((s) => BigInt(s.hour)), seals.map((s) => s.root as Hex), seals.map((s) => s.leaves)],
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`Anchor transaction failed: ${hash}`);
    markAnchored(db, seals.map((s) => s.hour), hash);
    return hash;
  } finally {
    running = false;
  }
}
