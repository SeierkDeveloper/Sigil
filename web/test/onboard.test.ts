// The first minute on /vault, through the real router: Alex's vault answers a
// visitor before any sign-up, from its own memories and without a model, and
// every answer is a real read-log entry that joins the hour's seal; a holder
// sees their tier after one signature, before any vault, and the vault made
// next is linked to that wallet with no second signature.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { walletKeyMessage } from "@sigil/core";
import { count, dumpDb, harness, signedUp, type Harness } from "./helpers";
import * as ops from "../src/vault/ops";
import { setBalanceReader } from "../src/server/holders";
import { bestMemories, READY_MEMORIES, READY_SELF_USER, READY_SUGGESTIONS, type ReadyAnswer } from "../src/server/readyself";
import { sealPending, publicStats } from "../src/server/seal";
import { serverConfig } from "../src/server/config";

let h: Harness;
const balances = new Map<string, number>();

beforeEach(() => {
  h = harness();
  balances.clear();
  setBalanceReader(async (a) => {
    if (balances.has("down")) throw new Error("the chain did not answer");
    return balances.get(a.toLowerCase()) ?? 0;
  });
});
afterEach(() => setBalanceReader(null));

describe("Alex's vault", () => {
  it("answers each question it offers from the memory that fits", () => {
    for (const q of READY_SUGGESTIONS) expect(bestMemories(q).length).toBeGreaterThan(0);
    expect(bestMemories("Is Alex allergic to anything?")[0].id).toBe("alex-penicillin");
    expect(bestMemories("what medicine should alex avoid")[0].id).toBe("alex-penicillin");
    expect(bestMemories("When does Alex work best?")[0].id).toBe("alex-mornings");
    expect(bestMemories("How does Alex like answers?")[0].id).toBe("alex-short-answers");
    expect(bestMemories("What could I get Alex's sister?")[0].id).toBe("alex-sister");
    expect(bestMemories("coffee order")[0].id).toBe("alex-coffee");
    expect(bestMemories("What is the capital of Peru?")).toEqual([]);
    expect(bestMemories("")).toEqual([]);
  });

  it("answers a visitor with no account, with the memory and a real log entry that is sealed with the hour", async () => {
    const before = publicStats(h.db).vaults;
    const stats0 = publicStats(h.db);
    const info = await (await h.raw("GET", "ready-self")).json();
    expect(info).toMatchObject({ name: "Alex", suggestions: READY_SUGGESTIONS });
    expect(info.memories).toHaveLength(READY_MEMORIES.length);

    const visitor = h.browser();
    const r = await visitor.api.post<ReadyAnswer>("ready-self/ask", { question: "Is Alex allergic to anything? CANARY-visitor-question" });
    expect(visitor.cookie()).toBeNull();
    expect(r.answer).toContain("penicillin");
    expect(r.sources.map((s) => s.title)).toEqual(["Allergic to penicillin"]);
    expect(r.entry).toMatchObject({ kind: "public", count: 1, memory: "Allergic to penicillin", sealed: false });
    expect(r.entry!.leaf).toMatch(/^0x[0-9a-f]{64}$/);
    expect(Date.parse(r.sealAt!)).toBe((r.entry!.hour + 1) * serverConfig.sealSeconds * 1000);
    // The read is in Alex's log; the question is kept nowhere.
    expect(count(h.db, "SELECT COUNT(*) AS n FROM read_log WHERE user_id = ?", READY_SELF_USER)).toBe(1);
    expect(dumpDb(h.db)).not.toContain("CANARY-visitor-question");
    // Alex is nobody's vault: the public count does not change.
    expect(publicStats(h.db).vaults).toBe(before);
    // Nor do its memories or a visitor's read, before or after the seal.
    expect(publicStats(h.db)).toMatchObject({ memories: stats0.memories, reads: stats0.reads });

    // Once the hour is over, the entry is in the seal, with a proof for its fingerprint.
    sealPending(h.db, (r.entry!.hour + 1) * serverConfig.sealSeconds * 1000 + 1);
    expect(publicStats(h.db)).toMatchObject({ memories: stats0.memories, reads: stats0.reads });
    const proof = await h.raw("GET", `seals/${r.entry!.hour}/proof?leaf=${r.entry!.leaf}`);
    expect(proof.status).toBe(200);
    expect((await (await h.raw("GET", "ready-self")).json()).log[0]).toMatchObject({ id: r.entry!.id, sealed: true });
  });

  it("logs nothing when no memory fits, and offers questions instead", async () => {
    const r = await h.browser().api.post<ReadyAnswer>("ready-self/ask", { question: "What is the capital of Peru?" });
    expect(r).toMatchObject({ answer: null, entry: null, sources: [] });
    expect(r.suggestions.length).toBeGreaterThan(0);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM read_log")).toBe(0);
  });

  it("is limited per visitor, and only from the site", async () => {
    const visitor = h.browser();
    for (let i = 0; i < 8; i++) await visitor.api.post("ready-self/ask", { question: "coffee" });
    await expect(visitor.api.post("ready-self/ask", { question: "coffee" })).rejects.toMatchObject({ status: 429 });
    const other = await h.raw("POST", "ready-self/ask", { body: { question: "coffee" }, headers: { "content-type": "application/json", origin: "https://elsewhere.example" } });
    expect(other.status).toBe(403);
  });
});

describe("the holder path before a vault", () => {
  async function preview(tokens: number | null) {
    const account = privateKeyToAccount(generatePrivateKey());
    if (tokens == null) balances.set("down", 1);
    else balances.set(account.address.toLowerCase(), tokens);
    const b = h.browser();
    const { challengeId, message } = await b.api.post<{ challengeId: string; message: string }>("holder/preview/challenge", { address: account.address });
    const p = await b.api.post<{ tier: string | null; balance: number | null; answersPerDay: number; hasVault: boolean; linkedElsewhere: boolean; proof: string }>("holder/preview", {
      challengeId,
      address: account.address,
      signature: await account.signMessage({ message }),
    });
    return { account, b, p };
  }

  it("shows the tier after one signature, then links the vault made next without another", async () => {
    const { account, b, p } = await preview(6_000_000);
    expect(p).toMatchObject({ tier: "keeper", balance: 6_000_000, answersPerDay: 30, hasVault: false, linkedElsewhere: false });
    expect(b.cookie()).toBeNull();
    expect(count(h.db, "SELECT COUNT(*) AS n FROM holder_links")).toBe(0);

    // The vault is made with the same wallet, then the proof links it.
    const sig = await account.signMessage({ message: walletKeyMessage(account.address) });
    const { vault } = await ops.signUpWithWallet(b.api, account.address, sig);
    const status = await b.api.post<ops.HolderView>("holder/claim", { proof: p.proof });
    expect(status).toMatchObject({ linked: true, tier: "keeper", address: account.address.toLowerCase() });
    expect((await ops.loadVault(b.api, vault)).holder).toMatchObject({ tier: "keeper" });
    // A proof links once.
    await expect(b.api.post("holder/claim", { proof: p.proof })).rejects.toMatchObject({ code: "challenge" });
  });

  it("says when the wallet already opens a vault, and works with a passkey vault or no balance at all", async () => {
    const s = await signedUp(h);
    const b = h.browser();
    const { challengeId, message } = await b.api.post<{ challengeId: string; message: string }>("holder/preview/challenge", { address: s.w.address });
    expect(message).toContain("This only proves the wallet is mine. It sends nothing and costs nothing.");
    // A signature is needed: one from another wallet is refused.
    const stranger = privateKeyToAccount(generatePrivateKey());
    await expect(b.api.post("holder/preview", { challengeId, address: s.w.address, signature: await stranger.signMessage({ message }) })).rejects.toMatchObject({ code: "bad_signature" });

    const none = await preview(10);
    expect(none.p).toMatchObject({ tier: null, balance: 10, answersPerDay: 0 });
  });

  it("still gives a proof when the chain does not answer, and the tier is read again later", async () => {
    const { account, b, p } = await preview(null);
    expect(p).toMatchObject({ tier: null, balance: null });
    balances.delete("down");
    balances.set(account.address.toLowerCase(), 1_500_000);
    const sig = await account.signMessage({ message: walletKeyMessage(account.address) });
    await ops.signUpWithWallet(b.api, account.address, sig);
    expect(await b.api.post<ops.HolderView>("holder/claim", { proof: p.proof })).toMatchObject({ linked: true, tier: "bearer" });
  });

  it("needs a signed-in vault to claim, and a proof made for a holder preview", async () => {
    const { p } = await preview(2_000_000);
    const stranger = h.browser();
    await expect(stranger.api.post("holder/claim", { proof: p.proof })).rejects.toMatchObject({ status: 401 });
    const s = await signedUp(h);
    const { challengeId } = await s.b.api.post<{ challengeId: string }>("holder/challenge", { address: s.w.address });
    await expect(s.b.api.post("holder/claim", { proof: challengeId })).rejects.toMatchObject({ code: "challenge" });
  });
});
