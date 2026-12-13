import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { slh_dsa_sha2_128s as slh } from "@noble/post-quantum/slh-dsa.js";
import { SEAL_SIGNATURE_CONTEXT, fromHex, leafHash, hex32, sealMessage, toHex, utf8 } from "@sigil/core";
import { harness, type Harness } from "./helpers";
import { sealPending } from "../src/server/seal";
import { sealPublicKey, sealSigningInfo, signPendingSeals, workerSigner, type SealSigner } from "../src/server/sealsign";
import { hourOf } from "../src/server/store";

const CONTRACT = "0xA482Fcc6b0Febee91dD80E244bB56712688BddCD";
const CHAIN = 4663;
// A fixed test key, made from a fixed seed: never the key of any node.
const keys = slh.keygen(new Uint8Array(48).fill(7));
const context = utf8(SEAL_SIGNATURE_CONTEXT);

// Signs in this process, so the tests that are not about the worker stay quick.
const inline: SealSigner = async (sk, messages) => messages.map((m) => slh.sign(m, sk, { context }));

let h: Harness;

function anchored(key: string | null = "0x" + toHex(keys.secretKey)) {
  vi.stubEnv("SIGIL_ANCHOR", "on");
  vi.stubEnv("SIGIL_ANCHOR_RPC_URL", "http://127.0.0.1:9");
  vi.stubEnv("SIGIL_SEAL_CONTRACT", CONTRACT);
  vi.stubEnv("SIGIL_SEALER_KEY", "0x" + "11".repeat(32));
  vi.stubEnv("SIGIL_SEAL_PQ_KEY", key ?? "");
}

/** One entry in a finished hour, with no account needed: the immune record of that hour. */
function entryIn(db: Harness["db"], ms: number) {
  const leaf = hex32(leafHash(`entry-${ms}`));
  db.prepare("INSERT INTO immune_records (hour, record, leaf, sealed, created_at) VALUES (?, '{}', ?, 0, ?)").run(hourOf(ms), leaf, new Date(ms).toISOString());
}

const signature = (db: Harness["db"], hour: number) =>
  (db.prepare("SELECT pq_signature FROM seals WHERE hour = ?").get(hour) as { pq_signature: string | null }).pq_signature;

beforeEach(() => {
  h = harness();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("post-quantum seal signatures", { timeout: 60_000 }, () => {
  it("signs a new seal, and the signature verifies against the 96-byte message", async () => {
    anchored();
    entryIn(h.db, Date.now() - 2 * 3600_000);
    const [seal] = sealPending(h.db);
    expect(signature(h.db, seal.hour)).toBeNull();

    expect(await signPendingSeals(h.db, { chainId: CHAIN, signer: inline })).toBe(1);
    const sig = fromHex(signature(h.db, seal.hour)!);
    expect(sig.length).toBe(7856);
    const msg = sealMessage({ chainId: CHAIN, contract: CONTRACT, hour: seal.hour, root: seal.root, leaves: seal.leaves });
    expect(slh.verify(sig, msg, keys.publicKey, { context })).toBe(true);

    // One flipped bit in the message, the signature or the context and it fails.
    const bad = msg.slice();
    bad[60] ^= 1;
    expect(slh.verify(sig, bad, keys.publicKey, { context })).toBe(false);
    const badSig = sig.slice();
    badSig[100] ^= 1;
    expect(slh.verify(badSig, msg, keys.publicKey, { context })).toBe(false);
    expect(slh.verify(sig, msg, keys.publicKey, { context: utf8("sigil/seal/v2") })).toBe(false);

    // Signed once only.
    expect(await signPendingSeals(h.db, { chainId: CHAIN, signer: inline })).toBe(0);
  });

  it("the worker thread signs, checks its own signature, and the result verifies", async () => {
    const msg = sealMessage({ chainId: CHAIN, contract: CONTRACT, hour: 499191, root: "0x" + "ab".repeat(32), leaves: 3 });
    const [sig] = await workerSigner(keys.secretKey, [msg]);
    expect(slh.verify(sig, msg, keys.publicKey, { context })).toBe(true);
  });

  it("a failed signature never breaks sealing, and the hour is signed on a later round", async () => {
    anchored();
    const broken: SealSigner = async () => {
      throw new Error("signer down");
    };
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    entryIn(h.db, Date.now() - 3 * 3600_000);
    entryIn(h.db, Date.now() - 2 * 3600_000);
    const made = sealPending(h.db);
    expect(made).toHaveLength(2);
    await expect(signPendingSeals(h.db, { chainId: CHAIN, signer: broken })).resolves.toBe(0);
    expect(quiet).toHaveBeenCalled();
    quiet.mockRestore();

    // The seals are there, unchanged, and the API still answers.
    const pub = await (await h.raw("GET", "seals")).json();
    expect(pub.seals.map((s: { root: string }) => s.root)).toEqual(made.map((s) => s.root).reverse());
    expect(pub.seals.every((s: { pqSignature: string | null }) => s.pqSignature === null)).toBe(true);

    // A later hour still seals, and the next round signs every hour.
    entryIn(h.db, Date.now() - 3600_000);
    expect(sealPending(h.db)).toHaveLength(1);
    expect(await signPendingSeals(h.db, { chainId: CHAIN, signer: inline })).toBe(3);
  });

  it("a key that is not valid leaves signing off and sealing on", async () => {
    anchored("0x1234");
    entryIn(h.db, Date.now() - 2 * 3600_000);
    expect(sealPending(h.db)).toHaveLength(1);
    expect(sealPublicKey()).toBeNull();
    expect(sealSigningInfo()).toBeNull();
    expect(await signPendingSeals(h.db, { chainId: CHAIN, signer: inline })).toBe(0);
  });

  it("stays off while anchoring is off, even with a key", async () => {
    vi.stubEnv("SIGIL_SEAL_PQ_KEY", "0x" + toHex(keys.secretKey));
    entryIn(h.db, Date.now() - 2 * 3600_000);
    sealPending(h.db);
    expect(sealSigningInfo()).toBeNull();
    expect(await signPendingSeals(h.db, { chainId: CHAIN, signer: inline })).toBe(0);
  });

  it("/api/seals shows the public key, the context and each signature with its message", async () => {
    anchored();
    entryIn(h.db, Date.now() - 2 * 3600_000);
    const [seal] = sealPending(h.db);
    await signPendingSeals(h.db, { chainId: CHAIN, signer: inline });

    const pub = await (await h.raw("GET", "seals")).json();
    expect(pub.pq).toEqual({
      scheme: "SLH-DSA-SHA2-128s",
      publicKey: "0x" + toHex(keys.publicKey),
      context: "sigil/seal/v1",
      contextHex: "0x" + toHex(context),
      verifier: "0x69f2f5a002ACF42e49c2e3A785576ba1c4A6A4b3",
      chainId: CHAIN,
      contract: CONTRACT,
      message: expect.stringContaining("96 bytes"),
    });
    const row = pub.seals[0];
    const msg = sealMessage({ chainId: CHAIN, contract: CONTRACT, hour: seal.hour, root: seal.root, leaves: seal.leaves });
    expect(row.pqMessage).toBe("0x" + toHex(msg));
    expect(slh.verify(fromHex(row.pqSignature), fromHex(row.pqMessage), fromHex(pub.pq.publicKey), { context: fromHex(pub.pq.contextHex) })).toBe(true);

    const one = await (await h.raw("GET", `seals/${seal.hour}`)).json();
    expect(one.seal.pqSignature).toBe(row.pqSignature);
    expect(one.pq.publicKey).toBe(pub.pq.publicKey);

    const light = await (await h.raw("GET", "seals?signatures=off")).json();
    expect(light.seals[0]).not.toHaveProperty("pqSignature");
    expect(light.pq.publicKey).toBe(pub.pq.publicKey);
  });
});
