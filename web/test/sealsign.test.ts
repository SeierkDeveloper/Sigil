import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { slh_dsa_sha2_128s as slh } from "@noble/post-quantum/slh-dsa.js";
import { SEAL_SIGNATURE_CONTEXT, fromHex, leafHash, hex32, sealMessage, toHex, utf8 } from "@sigil/core";
import { harness, type Harness } from "./helpers";
import { sealPending } from "../src/server/seal";
import { checkSealKey, sealPublicKey, sealSigningInfo, signPendingSeals, workerSigner, workerVerifier, type SealSigner } from "../src/server/sealsign";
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

/** Marks every sealed hour as published on chain, as the anchor job does once its transaction is in. */
function anchorAll(db: Harness["db"]) {
  db.prepare("UPDATE seals SET anchor_tx = ?, anchored_at = ? WHERE anchor_tx IS NULL").run("0x" + "cd".repeat(32), new Date().toISOString());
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
    anchorAll(h.db);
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
    anchorAll(h.db);
    await expect(signPendingSeals(h.db, { chainId: CHAIN, signer: broken })).resolves.toBe(0);
    expect(quiet).toHaveBeenCalled();
    quiet.mockRestore();

    // The seals are there, unchanged, and the API still answers.
    const pub = await (await h.raw("GET", "seals?signatures=on")).json();
    expect(pub.seals.map((s: { root: string }) => s.root)).toEqual(made.map((s) => s.root).reverse());
    expect(pub.seals.every((s: { pqSignature: string | null; signed: boolean }) => s.pqSignature === null && !s.signed)).toBe(true);

    // A later hour still seals, and the next round signs every hour.
    entryIn(h.db, Date.now() - 3600_000);
    expect(sealPending(h.db)).toHaveLength(1);
    anchorAll(h.db);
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
    anchorAll(h.db);
    await signPendingSeals(h.db, { chainId: CHAIN, signer: inline });

    const pub = await (await h.raw("GET", "seals?signatures=on")).json();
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
    expect(row.pqPublicKey).toBe(pub.pq.publicKey);
    expect(row.signed).toBe(true);
    expect(slh.verify(fromHex(row.pqSignature), fromHex(row.pqMessage), fromHex(pub.pq.publicKey), { context: fromHex(pub.pq.contextHex) })).toBe(true);

    const one = await (await h.raw("GET", `seals/${seal.hour}`)).json();
    expect(one.seal.pqSignature).toBe(row.pqSignature);
    expect(one.seal.pqMessage).toBe(row.pqMessage);
    expect(one.seal.pqPublicKey).toBe(pub.pq.publicKey);
    expect(one.pq.publicKey).toBe(pub.pq.publicKey);
  });

  it("only signs seals that are already anchored on chain", async () => {
    anchored();
    entryIn(h.db, Date.now() - 3 * 3600_000);
    entryIn(h.db, Date.now() - 2 * 3600_000);
    const [older, newer] = sealPending(h.db);
    // Only the older hour is on chain so far.
    h.db.prepare("UPDATE seals SET anchor_tx = ?, anchored_at = ? WHERE hour = ?").run("0x" + "cd".repeat(32), new Date().toISOString(), older.hour);

    expect(await signPendingSeals(h.db, { chainId: CHAIN, signer: inline })).toBe(1);
    expect(signature(h.db, older.hour)).not.toBeNull();
    expect(signature(h.db, newer.hour)).toBeNull();
    expect(await signPendingSeals(h.db, { chainId: CHAIN, signer: inline })).toBe(0);

    // Once its transaction is in, the next round signs it.
    anchorAll(h.db);
    expect(await signPendingSeals(h.db, { chainId: CHAIN, signer: inline })).toBe(1);
    expect(signature(h.db, newer.hour)).not.toBeNull();
  });

  it("a key that is not the expected one signs nothing, says so loudly, and sealing goes on", async () => {
    const other = slh.keygen(new Uint8Array(48).fill(9));
    anchored();
    vi.stubEnv("SIGIL_SEAL_PQ_PUBLIC_KEY", "0x" + toHex(other.publicKey));
    const loud = vi.spyOn(console, "error").mockImplementation(() => {});
    entryIn(h.db, Date.now() - 2 * 3600_000);
    const [seal] = sealPending(h.db);
    anchorAll(h.db);

    const check = await checkSealKey(h.db);
    expect(check.ok).toBe(false);
    expect(loud.mock.calls.flat().join(" ")).toMatch(/SEAL SIGNING IS OFF/);
    expect(await signPendingSeals(h.db, { chainId: CHAIN, signer: inline })).toBe(0);
    expect(signature(h.db, seal.hour)).toBeNull();
    // The public key of a rejected key is not shown, and the seals still answer.
    expect(sealSigningInfo()).toBeNull();
    const pub = await (await h.raw("GET", "seals")).json();
    expect(pub.seals[0].root).toBe(seal.root);
    entryIn(h.db, Date.now() - 3600_000);
    expect(sealPending(h.db)).toHaveLength(1);

    // With the expected key it signs.
    vi.stubEnv("SIGIL_SEAL_PQ_PUBLIC_KEY", "0x" + toHex(keys.publicKey));
    anchorAll(h.db);
    expect(await checkSealKey(h.db)).toEqual({ ok: true, publicKey: "0x" + toHex(keys.publicKey) });
    expect(await signPendingSeals(h.db, { chainId: CHAIN, signer: inline })).toBe(2);
    loud.mockRestore();
  });

  it("a secret key whose public half does not follow from its seeds signs nothing", async () => {
    const broken = keys.secretKey.slice();
    broken[63] ^= 1;
    anchored("0x" + toHex(broken));
    const loud = vi.spyOn(console, "error").mockImplementation(() => {});
    entryIn(h.db, Date.now() - 2 * 3600_000);
    sealPending(h.db);
    anchorAll(h.db);
    const check = await checkSealKey(h.db);
    expect(check).toMatchObject({ ok: false, reason: expect.stringContaining("seeds") });
    expect(await signPendingSeals(h.db, { chainId: CHAIN, signer: inline })).toBe(0);
    loud.mockRestore();
  });

  it("a new key is refused while the newest signed seal holds another, unless the new key is set as expected", async () => {
    const other = slh.keygen(new Uint8Array(48).fill(9));
    anchored();
    entryIn(h.db, Date.now() - 3 * 3600_000);
    sealPending(h.db);
    anchorAll(h.db);
    expect(await signPendingSeals(h.db, { chainId: CHAIN, signer: inline })).toBe(1);

    // The secret key is swapped: the stored key of the newest signed seal no longer matches.
    anchored("0x" + toHex(other.secretKey));
    const loud = vi.spyOn(console, "error").mockImplementation(() => {});
    entryIn(h.db, Date.now() - 2 * 3600_000);
    sealPending(h.db);
    anchorAll(h.db);
    expect(await signPendingSeals(h.db, { chainId: CHAIN, signer: inline })).toBe(0);
    expect(loud.mock.calls.flat().join(" ")).toMatch(/newest signed seal/);
    loud.mockRestore();

    // A rotation on purpose: the new key set as expected signs, and the old seal keeps its own key.
    vi.stubEnv("SIGIL_SEAL_PQ_PUBLIC_KEY", "0x" + toHex(other.publicKey));
    expect(await signPendingSeals(h.db, { chainId: CHAIN, signer: inline })).toBe(1);
    const pub = await (await h.raw("GET", "seals?signatures=on")).json();
    expect(pub.seals.map((s: { pqPublicKey: string }) => s.pqPublicKey)).toEqual(["0x" + toHex(other.publicKey), "0x" + toHex(keys.publicKey)]);
    for (const s of pub.seals) expect(slh.verify(fromHex(s.pqSignature), fromHex(s.pqMessage), fromHex(s.pqPublicKey), { context })).toBe(true);
  });

  it("the list leaves the signatures out unless asked for, and says which seals are signed", async () => {
    anchored();
    entryIn(h.db, Date.now() - 3 * 3600_000);
    entryIn(h.db, Date.now() - 2 * 3600_000);
    sealPending(h.db);
    anchorAll(h.db);
    await signPendingSeals(h.db, { chainId: CHAIN, signer: inline, limit: 1 });

    const res = await h.raw("GET", "seals");
    const text = await res.text();
    const light = JSON.parse(text);
    expect(light.pq.publicKey).toBe("0x" + toHex(keys.publicKey));
    expect(light.seals.map((s: { signed: boolean }) => s.signed)).toEqual([true, false]);
    for (const s of light.seals) {
      expect(s).not.toHaveProperty("pqSignature");
      expect(s).not.toHaveProperty("pqMessage");
      expect(s).not.toHaveProperty("pqPublicKey");
    }
    expect(text.length).toBeLessThan(3000);
    // signatures=off is still understood, and means the same.
    expect((await (await h.raw("GET", "seals?signatures=off")).json()).seals[0]).not.toHaveProperty("pqSignature");

    const full = await (await h.raw("GET", "seals?signatures=on")).json();
    expect(full.seals[0].pqSignature).toMatch(/^0x[0-9a-f]{15712}$/);
    expect(full.seals[1].pqSignature).toBeNull();
  });

  it("keeps the key and the message with each signed row, and gives them to rows signed before", async () => {
    anchored();
    entryIn(h.db, Date.now() - 4 * 3600_000);
    entryIn(h.db, Date.now() - 3 * 3600_000);
    entryIn(h.db, Date.now() - 2 * 3600_000);
    const [a, b, c] = sealPending(h.db);
    anchorAll(h.db);
    expect(await signPendingSeals(h.db, { chainId: CHAIN, signer: inline })).toBe(3);
    const stored = (hour: number) =>
      h.db.prepare("SELECT pq_public_key, pq_message FROM seals WHERE hour = ?").get(hour) as { pq_public_key: string | null; pq_message: string | null };
    const msgOf = (s: typeof a) => "0x" + toHex(sealMessage({ chainId: CHAIN, contract: CONTRACT, hour: s.hour, root: s.root, leaves: s.leaves }));
    expect(stored(c.hour)).toEqual({ pq_public_key: "0x" + toHex(keys.publicKey), pq_message: msgOf(c) });

    // Rows as they were before the key and message were kept: two signed, one with a signature that does not check out.
    h.db.prepare("UPDATE seals SET pq_public_key = NULL, pq_message = NULL").run();
    h.db.prepare("UPDATE seals SET pq_signature = ? WHERE hour = ?").run("0x" + "00".repeat(7856), a.hour);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await signPendingSeals(h.db, { chainId: CHAIN, signer: inline, verifier: workerVerifier })).toBe(0);
    quiet.mockRestore();
    expect(stored(b.hour)).toEqual({ pq_public_key: "0x" + toHex(keys.publicKey), pq_message: msgOf(b) });
    expect(stored(c.hour)).toEqual({ pq_public_key: "0x" + toHex(keys.publicKey), pq_message: msgOf(c) });
    expect(stored(a.hour)).toEqual({ pq_public_key: null, pq_message: null });

    // The API gives what is kept with the row, not what the node would build today.
    h.db.prepare("UPDATE seals SET pq_message = ? WHERE hour = ?").run("0x" + "ee".repeat(96), c.hour);
    const one = await (await h.raw("GET", `seals/${c.hour}`)).json();
    expect(one.seal.pqMessage).toBe("0x" + "ee".repeat(96));
    expect(one.seal.pqPublicKey).toBe("0x" + toHex(keys.publicKey));
  });

  it("rate-limits the seals list, and more tightly with the signatures", async () => {
    anchored();
    entryIn(h.db, Date.now() - 2 * 3600_000);
    sealPending(h.db);
    const statuses = async (path: string, n: number) => {
      const out: number[] = [];
      for (let i = 0; i < n; i++) out.push((await h.raw("GET", path)).status);
      return out;
    };
    const signedRuns = await statuses("seals?signatures=on", 31);
    expect(signedRuns.slice(0, 30).every((s) => s === 200)).toBe(true);
    expect(signedRuns[30]).toBe(429);
    // The light list shares the public limit: 240 a minute, the 31 above included.
    const light = await statuses("seals", 210);
    expect(light.slice(0, 209).every((s) => s === 200)).toBe(true);
    expect(light[209]).toBe(429);
  });
});
