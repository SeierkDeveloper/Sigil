// Stubs for the Sigil Kept tests: market listings, a team's website, a chain
// node and a software passkey that signs WebAuthn answers like a real one.

import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";

type Json = Record<string, unknown>;

export const b64url = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest();

// ---------------------------------------------------------------- a tiny CBOR encoder (what WebAuthn needs)

function head(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  if (n < 65536) return Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
  const b = Buffer.alloc(5);
  b[0] = (major << 5) | 26;
  b.writeUInt32BE(n, 1);
  return b;
}

export function cbor(v: unknown): Buffer {
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === "string") return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (v instanceof Uint8Array) return Buffer.concat([head(2, v.length), Buffer.from(v)]);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  if (v && typeof v === "object") return cbor(new Map(Object.entries(v)));
  throw new Error("cbor: unsupported value");
}

// ---------------------------------------------------------------- a software passkey

export class SoftPasskey {
  readonly id = randomBytes(16);
  private key: KeyObject;
  private pub: { x: Buffer; y: Buffer };
  private counter = 0;

  constructor(private origin: string) {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.key = privateKey;
    const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
    this.pub = { x: Buffer.from(jwk.x, "base64url"), y: Buffer.from(jwk.y, "base64url") };
  }

  private get rpHash() {
    return sha(new URL(this.origin).hostname);
  }

  create(options: Json): Json {
    const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: options.challenge, origin: this.origin, crossOrigin: false }));
    const cose = cbor(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, this.pub.x], [-3, this.pub.y]]));
    const len = Buffer.alloc(2);
    len.writeUInt16BE(this.id.length);
    const authData = Buffer.concat([this.rpHash, Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), len, this.id, cose]);
    const attestationObject = cbor(new Map<string, unknown>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]));
    return {
      id: b64url(this.id),
      rawId: b64url(this.id),
      type: "public-key",
      response: { clientDataJSON: b64url(clientDataJSON), attestationObject: b64url(attestationObject), transports: ["internal"] },
      clientExtensionResults: {},
    };
  }

  get(options: Json): Json {
    this.counter++;
    const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: options.challenge, origin: this.origin, crossOrigin: false }));
    const count = Buffer.alloc(4);
    count.writeUInt32BE(this.counter);
    const authData = Buffer.concat([this.rpHash, Buffer.from([0x05]), count]);
    const signature = sign("sha256", Buffer.concat([authData, sha(clientDataJSON)]), this.key);
    return {
      id: b64url(this.id),
      rawId: b64url(this.id),
      type: "public-key",
      response: { clientDataJSON: b64url(clientDataJSON), authenticatorData: b64url(authData), signature: b64url(signature) },
      clientExtensionResults: {},
    };
  }
}

// ---------------------------------------------------------------- the market listings

export interface StubPool {
  pool: string;
  base: { address: string; name: string; symbol: string; coingecko?: string | null };
  quote: { address: string; name: string; symbol: string };
  reserve: number;
  volume: number;
}

export interface StubPair {
  pair: string;
  base: { address: string; name: string; symbol: string };
  quote: { address: string; name: string; symbol: string };
  liquidity: number;
  volume: number;
  websites?: string[];
  x?: string;
  image?: string;
}

/** A fetch that answers like GeckoTerminal (pools, paged by 20) and DexScreener (tokens, 30 at a time). */
/**
 * A fetch that answers like GeckoTerminal and DexScreener. The whole chain's pools, the trending and new
 * pools and each dex's pools all come from `pools` (or `dexPools` for one dex by its id), 20 a page.
 */
export function marketStub(pools: StubPool[], pairs: StubPair[], opts: { dexes?: string[]; dexPools?: Record<string, StubPool[]>; images?: Record<string, string> } = {}) {
  const calls: string[] = [];
  const f = async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(String(input));
    calls.push(url.toString());
    if (url.pathname.endsWith("/networks/robinhood/dexes")) {
      return Response.json({ data: (opts.dexes ?? []).map((id) => ({ id, type: "dex" })), links: { next: null } });
    }
    const multi = /\/networks\/robinhood\/tokens\/multi\/(.+)$/.exec(url.pathname);
    if (multi) {
      return Response.json({ data: multi[1].split(",").map((a) => ({ id: `robinhood_${a}`, type: "token", attributes: { address: a, image_url: opts.images?.[a.toLowerCase()] ?? "missing.png" } })) });
    }
    const dex = /\/networks\/robinhood\/dexes\/([^/]+)\/pools$/.exec(url.pathname);
    if (url.pathname.endsWith("/networks/robinhood/pools") || /_pools$/.test(url.pathname) || dex) {
      const source = dex ? (opts.dexPools?.[dex[1]] ?? []) : pools;
      const page = Number(url.searchParams.get("page"));
      const slice = source.slice((page - 1) * 20, page * 20);
      const tokens = new Map<string, Json>();
      for (const p of slice) {
        tokens.set(p.base.address, { id: `robinhood_${p.base.address}`, type: "token", attributes: { address: p.base.address, name: p.base.name, symbol: p.base.symbol, coingecko_coin_id: p.base.coingecko ?? null } });
        tokens.set(p.quote.address, { id: `robinhood_${p.quote.address}`, type: "token", attributes: { address: p.quote.address, name: p.quote.name, symbol: p.quote.symbol, coingecko_coin_id: null } });
      }
      return Response.json({
        data: slice.map((p) => ({
          id: `robinhood_${p.pool}`,
          type: "pool",
          attributes: { address: p.pool, name: `${p.base.symbol} / ${p.quote.symbol}`, reserve_in_usd: String(p.reserve), volume_usd: { h24: String(p.volume) } },
          relationships: { base_token: { data: { id: `robinhood_${p.base.address}` } }, quote_token: { data: { id: `robinhood_${p.quote.address}` } } },
        })),
        included: [...tokens.values()],
      });
    }
    const m = /\/tokens\/v1\/robinhood\/(.+)$/.exec(url.pathname);
    if (m) {
      const asked = new Set(m[1].split(",").map((a) => a.toLowerCase()));
      if (asked.size > 30) return new Response("too many", { status: 400 });
      return Response.json(
        pairs
          .filter((p) => asked.has(p.base.address.toLowerCase()) || asked.has(p.quote.address.toLowerCase()))
          .map((p) => ({
            chainId: "robinhood",
            pairAddress: p.pair,
            baseToken: p.base,
            quoteToken: p.quote,
            liquidity: { usd: p.liquidity },
            volume: { h24: p.volume },
            info: { imageUrl: p.image, websites: (p.websites ?? []).map((u) => ({ url: u, label: "Website" })), socials: p.x ? [{ type: "twitter", url: p.x }] : [] },
          })),
      );
    }
    return new Response("not found", { status: 404 });
  };
  return { fetch: f as typeof fetch, calls };
}

// ---------------------------------------------------------------- a team's website

export function siteStub(pages: Record<string, { status?: number; body?: string; location?: string }>) {
  const asked: string[] = [];
  const f = async (input: string): Promise<Response> => {
    asked.push(input);
    const page = pages[input];
    if (!page) return new Response("not found", { status: 404 });
    return new Response(page.body ?? "", { status: page.status ?? 200, headers: page.location ? { location: page.location } : {} });
  };
  return { fetch: f, asked };
}

// ---------------------------------------------------------------- a chain node

export interface StubLog {
  address: string;
  from: string;
  to: string;
  amount: bigint;
  block: number;
  tx: string;
}

const pad = (a: string) => `0x${a.toLowerCase().replace(/^0x/, "").padStart(64, "0")}`;
export const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/**
 * Answers JSON-RPC: block n is at genesis + n seconds; eth_getLogs refuses
 * ranges over maxRange blocks (as the public node does) and filters by address
 * and every topic; eth_call answers decimals() and balanceOf().
 */
export function chainStub(opts: { head: number; genesisMs: number; logs: StubLog[]; maxRange?: number; decimals?: number; balances?: Record<string, bigint>; contracts?: string[]; txFrom?: Record<string, string>; supply?: bigint; receipts?: Record<string, string[]> }) {
  const ranges: [number, number][] = [];
  const state = { head: opts.head };
  const f = async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const { id, method, params } = JSON.parse(String(init?.body)) as { id: number; method: string; params: Json[] };
    const ok = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "eth_blockNumber") return ok(`0x${state.head.toString(16)}`);
    if (method === "eth_getBlockByNumber") {
      const n = Number(BigInt(String(params[0])));
      if (n > state.head) return ok(null);
      return ok({ number: `0x${n.toString(16)}`, timestamp: `0x${Math.floor(opts.genesisMs / 1000 + n).toString(16)}` });
    }
    if (method === "eth_getLogs") {
      const q = params[0] as { address: string; topics: (string | null)[]; fromBlock: string; toBlock: string };
      const from = Number(BigInt(q.fromBlock));
      const to = Number(BigInt(q.toBlock));
      if (to - from + 1 > (opts.maxRange ?? Infinity)) return Response.json({ jsonrpc: "2.0", id, error: { code: -32602, message: `query spans ${to - from + 1} blocks` } });
      ranges.push([from, to]);
      const out = opts.logs
        .filter((l) => l.block >= from && l.block <= to && l.address.toLowerCase() === q.address.toLowerCase())
        .map((l, i) => ({ l, i, topics: [TRANSFER, pad(l.from), pad(l.to)] }))
        .filter(({ topics }) => q.topics.every((t, i) => t === null || t === undefined || t.toLowerCase() === topics[i]))
        .map(({ l, i, topics }) => ({ address: l.address, topics, data: pad(l.amount.toString(16)), blockNumber: `0x${l.block.toString(16)}`, transactionHash: l.tx, logIndex: `0x${i.toString(16)}` }));
      return ok(out);
    }
    if (method === "eth_getCode") return ok((opts.contracts ?? []).map((a) => a.toLowerCase()).includes(String(params[0]).toLowerCase()) ? "0x6080" : "0x");
    if (method === "eth_getTransactionReceipt") {
      const topics = opts.receipts?.[String(params[0]).toLowerCase()] ?? [];
      return ok({ transactionHash: params[0], logs: topics.map((t0) => ({ topics: [t0] })) });
    }
    if (method === "eth_getTransactionByHash") {
      const from = opts.txFrom?.[String(params[0]).toLowerCase()];
      return ok(from ? { hash: params[0], from } : null);
    }
    if (method === "eth_call") {
      const data = String((params[0] as { data: string }).data);
      if (data === "0x18160ddd") return ok(pad((opts.supply ?? 0n).toString(16)));
      if (data === "0x313ce567") return ok(pad((opts.decimals ?? 18).toString(16)));
      if (data.startsWith("0x70a08231")) {
        const who = `0x${data.slice(-40)}`;
        return ok(pad((opts.balances?.[who] ?? 0n).toString(16)));
      }
      return Response.json({ jsonrpc: "2.0", id, error: { code: 3, message: "execution reverted" } });
    }
    return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } });
  };
  return { fetch: f as typeof fetch, ranges, state };
}
