// The browser wallet for Kept v3's team tools: switching to Robinhood Chain, signing a pre-claim with the
// launch wallet, and posting a Kept Bond (approve SIGIL, then post). No wallet SDK; EIP-1193 only. On a phone
// without a wallet, connectWallet opens this page in the MetaMask app.

import { encodeFunctionData, parseAbi, parseUnits, toHex } from "viem";
import { connectWallet } from "@/vault/wallet";

interface Eip1193 {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

export const CHAIN_ID = 4663;
const CHAIN_HEX = `0x${CHAIN_ID.toString(16)}`;

function friendly(err: unknown): Error {
  const e = err as { code?: number; message?: string; shortMessage?: string };
  if (e?.code === 4001) return new Error("You declined the request in your wallet.");
  if (e?.code === -32002) return new Error("Your wallet already has a request open. Check the wallet window.");
  return new Error(e?.shortMessage ?? e?.message ?? "The wallet request failed.");
}

export async function onRobinhood(provider: Eip1193): Promise<void> {
  try {
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: CHAIN_HEX }] });
  } catch (err) {
    if ((err as { code?: number }).code !== 4902) throw friendly(err);
    await provider.request({
      method: "wallet_addEthereumChain",
      params: [
        {
          chainId: CHAIN_HEX,
          chainName: "Robinhood Chain",
          nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
          rpcUrls: ["https://rpc.mainnet.chain.robinhood.com"],
          blockExplorerUrls: ["https://robinhoodchain.blockscout.com"],
        },
      ],
    });
  }
}

/** The launch wallet signs the pre-claim message; returns the signer and the signature. */
export async function signWithWallet(message: string): Promise<{ address: string; signature: string }> {
  const { provider, address } = await connectWallet();
  try {
    const signature = (await provider.request({ method: "personal_sign", params: [toHex(message), address] })) as string;
    return { address: address.toLowerCase(), signature };
  } catch (err) {
    throw friendly(err);
  }
}

async function send(provider: Eip1193, from: string, to: string, data: `0x${string}`): Promise<string> {
  try {
    return (await provider.request({ method: "eth_sendTransaction", params: [{ from, to, data }] })) as string;
  } catch (err) {
    throw friendly(err);
  }
}

async function receipt(provider: Eip1193, hash: string): Promise<void> {
  for (let i = 0; i < 120; i++) {
    const r = (await provider.request({ method: "eth_getTransactionReceipt", params: [hash] })) as { status?: string } | null;
    if (r?.status === "0x1") return;
    if (r?.status === "0x0") throw new Error("The transaction failed on chain.");
    await new Promise((res) => setTimeout(res, 1_000));
  }
  throw new Error("The transaction is taking long. Check your wallet; the bond shows here once it is in a block.");
}

const ERC20 = parseAbi(["function approve(address spender, uint256 amount) returns (bool)", "function allowance(address owner, address spender) view returns (uint256)"]);
const BOND = parseAbi(["function post(address token, bytes32 promiseId, uint256 amount, uint64 until) returns (uint256)"]);

/** Approves the bond contract for the amount (when needed) and posts the bond. Returns the post transaction. */
export async function postBond(opts: { bond: string; sigil: string; token: string; promiseHash: `0x${string}`; amount: string; until: Date; onStep?: (s: string) => void }): Promise<string> {
  const { provider, address } = await connectWallet();
  await onRobinhood(provider);
  const amount = parseUnits(opts.amount, 18);
  const allowance = BigInt(
    (await provider.request({
      method: "eth_call",
      params: [{ to: opts.sigil, data: encodeFunctionData({ abi: ERC20, functionName: "allowance", args: [address as `0x${string}`, opts.bond as `0x${string}`] }) }, "latest"],
    })) as string,
  );
  if (allowance < amount) {
    opts.onStep?.("Approve SIGIL for the bond in your wallet.");
    const h = await send(provider, address, opts.sigil, encodeFunctionData({ abi: ERC20, functionName: "approve", args: [opts.bond as `0x${string}`, amount] }));
    await receipt(provider, h);
  }
  opts.onStep?.("Post the bond in your wallet.");
  const h = await send(
    provider,
    address,
    opts.bond,
    encodeFunctionData({ abi: BOND, functionName: "post", args: [opts.token as `0x${string}`, opts.promiseHash, amount, BigInt(Math.floor(opts.until.getTime() / 1000))] }),
  );
  await receipt(provider, h);
  return h;
}
