// A seal's SLH-DSA signature (FIPS 205), checked against the chain: root and
// leaves are read from SigilSeal, the 96-byte message is rebuilt, and Mortise's
// SlhDsaVerifier on Robinhood Chain checks it. Reads only; needs no key.
import { createPublicClient, encodePacked, http, isAddress, isHex, parseAbi, stringToHex, type Hex } from "viem";
import { ask, bad, baseUrl, done, fail, note, ok } from "./lib";

// Robinhood Chain. The verifier has no owner and no storage, so a check is a free read call.
const CHAIN_ID = 4663;
const VERIFIER = "0x69f2f5a002ACF42e49c2e3A785576ba1c4A6A4b3";
const CONTEXT = "sigil/seal/v1";
const SEAL_ABI = parseAbi(["function sealOf(uint64 hour) view returns ((bytes32 root, uint32 leaves, uint64 sealedAt))"]);
const VERIFIER_ABI = parseAbi(["function verify(bytes pk, bytes ctx, bytes message, bytes signature) view returns (bool)"]);

type Pq = { publicKey?: string; contextHex?: string; verifier?: string; contract?: string } | null;
type Seal = { hour: number; root?: string; leaves?: number; anchorTx?: string | null; signed?: boolean; pqSignature?: string | null; pqMessage?: string | null; pqPublicKey?: string | null };

async function getJson<T>(url: string): Promise<T> {
  const r = await fetch(url).catch((e: Error) => fail(`${url} did not answer: ${e.message}`));
  const body = (await r.json().catch(() => null)) as T | null;
  if (!r.ok || body === null) fail(`${url} answered ${r.status}${body === null ? ", not JSON" : ""}.`);
  return body;
}

const base = baseUrl(await ask("SIGIL_URL", "Address of the node (https://...)"));
// The newest seals, to pick one that is both anchored and signed. The list says signed: true; older nodes gave the signature itself.
const listing = await getJson<{ mode?: string; chain?: { contract: string; rpcUrl: string } | null; pq?: Pq; seals?: Seal[] }>(`${base}/api/seals?limit=5`);
if (listing.mode !== "anchored") fail("This node does not anchor its seals, so there is nothing on chain to check.");
if (!listing.pq?.publicKey) fail("This node does not sign its seals (no pq key in /api/seals).");

// A new hour is anchored and signed a few minutes after it is sealed, so the default is the newest seal that is both.
const ready = listing.seals?.find((s) => s.anchorTx && (s.signed || s.pqSignature));
const hourText = process.env.SIGIL_SEAL_HOUR?.trim() || (ready ? String(ready.hour) : "");
if (!hourText) fail("None of the node's five newest seals is both anchored and signed yet. Set SIGIL_SEAL_HOUR to an earlier one.");
if (!/^\d{1,12}$/.test(hourText)) fail("A seal number is a whole number, up to 12 digits.");
const hour = Number(hourText);
const fromNode = await getJson<{ pq?: Pq; seal?: Seal }>(`${base}/api/seals/${hour}`);
const signature = fromNode.seal?.pqSignature as Hex | null | undefined;
if (!signature) fail(`Seal ${hour} is not signed yet; a new hour is signed a few minutes after it is sealed. Set SIGIL_SEAL_HOUR to an earlier one.`);
if (!isHex(signature) || signature.length !== 2 + 7856 * 2) fail("An SLH-DSA-SHA2-128s signature is 7,856 bytes.");

// The key the node shows for this seal, unless a key you hold yourself is given; then the two must match.
const shown = fromNode.seal?.pqPublicKey ?? fromNode.pq?.publicKey ?? listing.pq.publicKey;
const pinned = process.env.SIGIL_SEAL_PUBLIC_KEY?.trim();
const publicKey = (pinned || shown) as Hex;
if (!isHex(publicKey) || publicKey.length !== 66) fail("The public key is 0x followed by 64 hex characters.");
pinned ? (pinned.toLowerCase() === shown.toLowerCase() ? ok("public key", "the node shows the key you gave") : bad("public key", `the node shows ${shown}`)) : note(`Public key from the node: ${publicKey}. Set SIGIL_SEAL_PUBLIC_KEY to one you hold for an independent result.`);
if (fromNode.pq?.verifier && fromNode.pq.verifier.toLowerCase() !== VERIFIER.toLowerCase()) note(`The node names verifier ${fromNode.pq.verifier}; this check uses ${VERIFIER}.`);

const contract = (process.env.SIGIL_SEAL_CONTRACT?.trim() || listing.chain?.contract || fromNode.pq?.contract || "") as Hex;
const rpcUrl = process.env.SIGIL_CHAIN_RPC?.trim() || listing.chain?.rpcUrl || "";
if (!isAddress(contract)) fail("The node does not name its SigilSeal contract. Set SIGIL_SEAL_CONTRACT.");
if (!rpcUrl) fail("The node does not publish a read address (SIGIL_CHAIN_READ_RPC unset). Set SIGIL_CHAIN_RPC.");
if (!process.env.SIGIL_CHAIN_RPC?.trim()) note("Reading the chain through the address the node names; set SIGIL_CHAIN_RPC to one you choose for an independent result.");

const client = createPublicClient({ transport: http(rpcUrl) });
const chainId = await client.getChainId().catch((e: Error) => fail(`The RPC did not answer: ${e.message.split("\n")[0]}`));
if (chainId !== CHAIN_ID) fail(`The RPC is on chain ${chainId}; the verifier lives on Robinhood Chain (${CHAIN_ID}).`);
const onChain = await client.readContract({ address: contract, abi: SEAL_ABI, functionName: "sealOf", args: [BigInt(hour)] }).catch((e: Error) => fail(`sealOf failed: ${e.message.split("\n")[0]}`));
if (/^0x0{64}$/.test(onChain.root)) fail(`Seal ${hour} is not on chain yet.`);
ok("seal on chain", `${hour}, ${onChain.leaves} ${onChain.leaves === 1 ? "leaf" : "leaves"}, contract ${contract}, read through ${new URL(rpcUrl).host}`);
const same = fromNode.seal?.root?.toLowerCase() === onChain.root.toLowerCase() && fromNode.seal?.leaves === onChain.leaves;
same ? ok("the node shows the same root and leaves") : bad("node", `root ${fromNode.seal?.root} and ${fromNode.seal?.leaves} leaves, chain ${onChain.root} and ${onChain.leaves}`);

// Chain id and contract are bound in, so a signature cannot be replayed for another deployment.
const message = encodePacked(["uint256", "address", "uint64", "bytes32", "uint32"], [BigInt(chainId), contract, BigInt(hour), onChain.root, onChain.leaves]);
if (fromNode.seal?.pqMessage && fromNode.seal.pqMessage.toLowerCase() !== message.toLowerCase()) bad("message", "the node's pqMessage differs from the one rebuilt from the chain");
const check = (m: Hex) => client.readContract({ address: VERIFIER, abi: VERIFIER_ABI, functionName: "verify", args: [publicKey, stringToHex(CONTEXT), m, signature] }).catch((e: Error) => fail(`verify failed: ${e.message.split("\n")[0]}`));
if (await check(message)) {
  ok("signature", "SlhDsaVerifier returned true");
  // The verifier must also say no: the same signature over the message with its last bit flipped.
  const altered = `${message.slice(0, -1)}${(parseInt(message.slice(-1), 16) ^ 1).toString(16)}` as Hex;
  (await check(altered)) ? bad("control", "an altered message was accepted") : ok("control", "one bit changed, rejected");
} else {
  bad("signature", "SlhDsaVerifier returned false for this seal");
}
note(`Verifier ${VERIFIER}, context "${CONTEXT}".`);
done();
