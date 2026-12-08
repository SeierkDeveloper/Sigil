// Sealed reputation on the server: a verdict on a signed agreement, kept or
// broken, one per side, signed on the device and checked here, chained per
// vault, sealed in both logs; the reputation file any node checks, the public
// head, and every way a verdict is refused.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanVerdict, formatVaultCode, parseReputation, signVerdict, vaultSigningKey, verdictHash, verdictStep, verifyReputation } from "@sigil/core";
import { dumpDb, harness, signedUp, type Harness } from "./helpers";
import * as ops from "../src/vault/ops";
import * as ag from "../src/vault/agreementOps";
import * as rep from "../src/vault/reputationOps";
import { sealPending } from "../src/server/seal";
import { handleApi } from "../src/server/api";
import { setNodeFetch } from "../src/server/nodes";
import { VERDICTS_PER_HOUR } from "../src/server/reputation";

let h: Harness;
beforeEach(() => {
  h = harness();
});

type Person = Awaited<ReturnType<typeof signedUp>>;

/** An agreement drafted by `from`, signed by `to`. Returns its id. */
async function signedBetween(from: Person, to: Person, title = "The camera"): Promise<string> {
  const id = await ag.propose(from.b.api, from.vault, from.data, { code: formatVaultCode(to.data.boxPublic!), title, text: `CANARY-terms ${title}`, me: "From", them: "To" });
  const r = await ops.loadVault(to.b.api, to.vault);
  await ag.sign(to.b.api, to.vault, r.agreements.find((x) => x.id === id)!);
  return id;
}

const published = (api: ReturnType<Harness["browser"]>["api"]) => async (hours: number[]) => {
  const r = await api.post<{ roots: Record<string, string> }>("seals/roots", { hours });
  return new Map(Object.entries(r.roots).map(([k, v]) => [Number(k), v]));
};

describe("a verdict", () => {
  it("is given once per side, shows on both sides, and goes into both logs", async () => {
    const sam = await signedUp(h);
    const robin = await signedUp(h);
    const id = await signedBetween(sam, robin);
    await rep.giveVerdict(robin.b.api, robin.vault, id, "kept");
    await rep.giveVerdict(sam.b.api, sam.vault, id, "broken");

    const s = (await ops.loadVault(sam.b.api, sam.vault)).agreements[0];
    const r = (await ops.loadVault(robin.b.api, robin.vault)).agreements[0];
    expect(s.verdicts).toMatchObject({ given: { outcome: "broken", seq: 1 }, received: { outcome: "kept", seq: 1 } });
    expect(r.verdicts).toMatchObject({ given: { outcome: "kept" }, received: { outcome: "broken" } });
    for (const o of [sam, robin]) {
      const steps = (await ops.loadLog(o.b.api)).entries.filter((e) => e.kind === "agreement" && e.memoryId?.startsWith("verdict-"));
      expect(steps).toHaveLength(2);
      expect(steps.every((e) => e.appId === id && e.count === 3)).toBe(true);
    }
    // Final: a second verdict on the same agreement is refused.
    await expect(rep.giveVerdict(robin.b.api, robin.vault, id, "broken")).rejects.toMatchObject({ code: "given" });
    expect(dumpDb(h.db)).not.toContain("CANARY-terms");
  });

  it("is refused before signing, on an amended version, by a stranger, and with a forged signature or a stale head", async () => {
    const sam = await signedUp(h);
    const robin = await signedUp(h);
    const eve = await signedUp(h);
    const open = await ag.propose(sam.b.api, sam.vault, sam.data, { code: formatVaultCode(robin.data.boxPublic!), title: "Open", text: "Not signed yet.", me: "Sam", them: "Robin" });
    await expect(rep.giveVerdict(sam.b.api, sam.vault, open, "kept")).rejects.toMatchObject({ code: "not_signed" });

    const id = await signedBetween(sam, robin);
    await expect(rep.giveVerdict(eve.b.api, eve.vault, id, "broken")).rejects.toMatchObject({ status: 404 });

    // A signature by another key, and a verdict that skips the head.
    const task = await robin.b.api.get<{ agreement: string; by: string; about: string; head: { seq: number; hash: string | null } }>(`agreements/${id}/verdict`);
    const v = cleanVerdict({ ...task, outcome: "kept", seq: 1, prev: null });
    const eveKey = await vaultSigningKey(eve.vault.raw);
    await expect(robin.b.api.post(`agreements/${id}/verdict`, { verdict: v, signature: signVerdict(eveKey, verdictHash(v)) })).rejects.toMatchObject({ code: "bad_signature" });
    const robinKey = await vaultSigningKey(robin.vault.raw);
    const skipped = cleanVerdict({ ...task, outcome: "kept", seq: 2, prev: "0x" + "ab".repeat(32) });
    await expect(robin.b.api.post(`agreements/${id}/verdict`, { verdict: skipped, signature: signVerdict(robinKey, verdictHash(skipped)) })).rejects.toMatchObject({ code: "head_moved" });
    // About the wrong vault.
    const wrong = cleanVerdict({ ...task, about: eveKey.publicKey, outcome: "kept", seq: 1, prev: null });
    await expect(robin.b.api.post(`agreements/${id}/verdict`, { verdict: wrong, signature: signVerdict(robinKey, verdictHash(wrong)) })).rejects.toMatchObject({ code: "bad_verdict" });

    // Amended: the verdict goes on the latest version.
    let r = await ops.loadVault(robin.b.api, robin.vault);
    const old = r.agreements.find((x) => x.id === id)!;
    const amendment = await ag.amend(robin.b.api, robin.vault, r, old, { title: "The camera", text: "Until 1 January." });
    const s = await ops.loadVault(sam.b.api, sam.vault);
    await ag.sign(sam.b.api, sam.vault, s.agreements.find((x) => x.id === amendment)!);
    await expect(rep.giveVerdict(sam.b.api, sam.vault, id, "kept")).rejects.toMatchObject({ code: "amended" });
    await rep.giveVerdict(sam.b.api, sam.vault, amendment, "kept");
    r = await ops.loadVault(robin.b.api, robin.vault);
    expect(r.agreements.find((x) => x.id === amendment)!.verdicts?.received).toMatchObject({ outcome: "kept" });
  });
});

describe("a reputation", () => {
  it("chains every verdict about a vault, and its file checks in full on any node", async () => {
    const sam = await signedUp(h);
    const others = [await signedUp(h), await signedUp(h), await signedUp(h)];
    const outcomes = ["kept", "kept", "broken"] as const;
    for (const [i, o] of others.entries()) {
      const id = await signedBetween(i % 2 ? sam : o, i % 2 ? o : sam, `deal ${i}`);
      await rep.giveVerdict(o.b.api, o.vault, id, outcomes[i]);
    }
    const before = await rep.loadReputation(sam.b.api);
    expect(before.summary).toEqual({ kept: 2, broken: 1, vaults: 3 });
    expect(before.entries.map((e) => e.verdict.seq)).toEqual([1, 2, 3]);
    expect(before.unsealed).toBe(3);

    sealPending(h.db, Date.now() + 2 * 3600_000);
    const file = await rep.reputationFile(sam.b.api, sam.vault, "Sam");
    expect(file.entries.every((e) => e.seal && e.seal.memoryId === verdictStep(verdictHash(e.verdict)))).toBe(true);
    expect(JSON.stringify(file)).not.toContain("CANARY-terms");

    const visitor = h.browser().api;
    const head = async () => (await visitor.get<{ head: { seq: number; hash: string | null } }>(`reputation/head/${file.subject}`)).head;
    const result = await verifyReputation(parseReputation(JSON.stringify(file)), { published: published(visitor), periodSeconds: 3600, liveHead: head });
    expect(result.checks.map((c) => [c.name, c.ok])).toEqual([
      ["subject", true],
      ["chain", true],
      ["verdicts", true],
      ["seals", true],
      ["published", true],
      ["live", true],
    ]);
    expect(result.summary).toEqual({ kept: 2, broken: 1, vaults: 3 });

    // A newer verdict makes the old file fail its live check: nothing can be left off the end.
    const late = await signedUp(h);
    const id = await signedBetween(late, sam, "late");
    await rep.giveVerdict(late.b.api, late.vault, id, "broken");
    const again = await verifyReputation(file, { liveHead: head });
    expect(again.checks.find((c) => c.name === "live")).toMatchObject({ ok: false });
  });

  it("has a public head, open to any site, and none for a key this node does not keep", async () => {
    const sam = await signedUp(h);
    const visitor = h.browser().api;
    const key = (await rep.loadReputation(sam.b.api)).subject!;
    expect(await visitor.get(`reputation/head/${key}`)).toEqual({ head: { seq: 0, hash: null } });
    const stranger = (await vaultSigningKey(new Uint8Array(32).fill(7))).publicKey;
    await expect(visitor.get(`reputation/head/${stranger}`)).rejects.toMatchObject({ status: 404 });
  });
});

describe("a vault that is deleted", () => {
  it("leaves the verdicts it gave and the ones about it, and the other side's list and reputation keep working", async () => {
    const sam = await signedUp(h);
    const robin = await signedUp(h);
    const kim = await signedUp(h);
    const first = await signedBetween(sam, robin, "first");
    const second = await signedBetween(kim, sam, "second");
    await rep.giveVerdict(robin.b.api, robin.vault, first, "kept");
    await rep.giveVerdict(kim.b.api, kim.vault, second, "broken");
    await rep.giveVerdict(sam.b.api, sam.vault, second, "kept");
    const kimKey = (await rep.loadReputation(kim.b.api)).subject!;

    // Robin, who judged Sam, and Kim, who judged Sam and was judged by Sam, both delete their vaults.
    await robin.b.api.del("account");
    await kim.b.api.del("account");

    const data = await ops.loadVault(sam.b.api, sam.vault);
    expect(data.agreements).toHaveLength(2);
    expect(data.agreements.find((a) => a.id === first)!.verdicts).toMatchObject({ given: null, received: { outcome: "kept", seq: 1 } });
    expect(data.agreements.find((a) => a.id === second)!.verdicts).toMatchObject({ given: { outcome: "kept" }, received: { outcome: "broken", seq: 2 } });
    // Nobody is left to judge on the first one, and it says so.
    await expect(rep.giveVerdict(sam.b.api, sam.vault, first, "kept")).rejects.toMatchObject({ status: 409, code: "no_party" });

    const state = await rep.loadReputation(sam.b.api);
    expect(state.summary).toEqual({ kept: 1, broken: 1, vaults: 2 });
    sealPending(h.db, Date.now() + 2 * 3600_000);
    const file = await rep.reputationFile(sam.b.api, sam.vault, "Sam");
    const visitor = h.browser().api;
    const result = await verifyReputation(file, {
      published: published(visitor),
      periodSeconds: 3600,
      liveHead: async () => (await visitor.get<{ head: { seq: number; hash: string | null } }>(`reputation/head/${file.subject}`)).head,
    });
    expect(result.checks.filter((c) => !c.ok)).toEqual([]);
    expect(result.ok).toBe(true);

    // The verdict about the deleted vault stays, and so does the head of its chain.
    expect(await visitor.get(`reputation/head/${kimKey}`)).toMatchObject({ head: { seq: 1 } });
    // When the last party goes too, the verdicts stay as they were written.
    await sam.b.api.del("account");
    expect((h.db.prepare("SELECT COUNT(*) AS n FROM verdicts").get() as { n: number }).n).toBe(3);
    expect(await visitor.get(`reputation/head/${file.subject}`)).toEqual({ head: file.head });
  });
});

describe("the limits", () => {
  it("a vault gives thirty verdicts an hour, counted over the hour just past", async () => {
    const sam = await signedUp(h);
    const robin = await signedUp(h);
    const id = await signedBetween(sam, robin);
    const robinKey = (await rep.loadReputation(robin.b.api)).subject!;
    const robinId = (h.db.prepare("SELECT user_id FROM sign_keys WHERE public_key = ?").get(robinKey) as { user_id: string }).user_id;
    const fill = (n: number, at: string) => {
      const add = h.db.prepare(
        "INSERT INTO verdicts (id, agreement_id, agreement_hash, by_id, about_id, by_key, about_key, outcome, seq, prev, hash, body, agreement, signature, at) VALUES (?, 'a', ?, ?, NULL, ?, ?, 'kept', 1, NULL, ?, '{}', '{}', 's', ?)",
      );
      for (let i = 0; i < n; i++) add.run(`fill-${at}-${i}`, `0xa-${at}-${i}`, robinId, robinKey, `other-${at}-${i}`, `0xh-${at}-${i}`, at);
    };
    // Verdicts from more than an hour ago do not count.
    fill(VERDICTS_PER_HOUR, new Date(Date.now() - 3601_000).toISOString());
    fill(VERDICTS_PER_HOUR - 1, new Date(Date.now() - 60_000).toISOString());
    await rep.giveVerdict(robin.b.api, robin.vault, id, "kept");
    const next = await signedBetween(robin, sam, "next");
    await expect(rep.giveVerdict(robin.b.api, robin.vault, next, "kept")).rejects.toMatchObject({ status: 429, code: "limit" });
    // The limit is the giver's own: Sam still gives his.
    await rep.giveVerdict(sam.b.api, sam.vault, next, "broken");
  });

  it("the head answers any site, and the vault's own routes answer only this one", async () => {
    const sam = await signedUp(h);
    const key = (await rep.loadReputation(sam.b.api)).subject!;
    const from = { origin: "https://another.example" };
    const head = await h.raw("GET", `reputation/head/${key}`, { headers: from });
    expect(head.status).toBe(200);
    expect(head.headers.get("access-control-allow-origin")).toBe("*");
    const preflight = await h.raw("OPTIONS", `reputation/head/${key}`, { headers: { ...from, "access-control-request-method": "GET" } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    const stranger = (await vaultSigningKey(new Uint8Array(32).fill(9))).publicKey;
    const none = await h.raw("GET", `reputation/head/${stranger}`, { headers: from });
    expect(none.status).toBe(404);
    expect(none.headers.get("access-control-allow-origin")).toBe("*");
    expect((await h.raw("GET", "reputation/head/not-a-key", { headers: from })).status).toBe(400);
    // The reputation itself is the owner's: no cookie, no answer, and no open door.
    const own = await h.raw("GET", "reputation", { headers: from });
    expect(own.status).toBe(401);
    expect(own.headers.get("access-control-allow-origin")).toBeNull();
    const cookie = `sigil_session=${sam.b.cookie()}`;
    const cross = await h.raw("GET", "reputation", { headers: { cookie, "sec-fetch-site": "cross-site" } });
    expect(cross.status).toBe(403);
    // Behind a proxy the file names the address the world uses.
    const mine = await h.raw("GET", "reputation", { headers: { cookie, "x-forwarded-host": "node.example.org", "x-forwarded-proto": "https" } });
    expect(((await mine.json()) as { node: string }).node).toBe("https://node.example.org");
  });
});

describe("a file kept on another node", () => {
  const OLD = "https://old.example";
  const NEW = "https://new.example";
  afterEach(() => setNodeFetch(null));

  it("is checked from this node, which asks that node for its head and its seals", async () => {
    const old = harness(OLD);
    const here = harness(NEW);
    setNodeFetch(async (input, init) => {
      const url = new URL(input);
      if (url.origin !== OLD) throw new Error("unreachable");
      return handleApi(new Request(url, init as RequestInit), url.pathname.replace(/^\/api\//, "").split("/"), old.db);
    });
    const sam = await signedUp(old);
    const robin = await signedUp(old);
    const id = await signedBetween(sam, robin);
    await rep.giveVerdict(robin.b.api, robin.vault, id, "kept");
    sealPending(old.db, Date.now() + 2 * 3600_000);
    const file = await rep.reputationFile(sam.b.api, sam.vault, "Sam");
    expect(file.node).toBe(OLD);

    const visitor = here.browser().api;
    const ask = (hours: number[]) => visitor.post<{ node: string; head: { seq: number; hash: string | null } | null; roots: Record<string, string> }>("reputation/remote", { node: file.node, key: file.subject, hours });
    const result = await verifyReputation(file, {
      published: async (hours) => new Map(Object.entries((await ask(hours)).roots).map(([k, v]) => [Number(k), v])),
      liveHead: async () => (await ask([])).head,
    });
    expect(result.checks.map((c) => [c.name, c.ok])).toEqual([
      ["subject", true],
      ["chain", true],
      ["verdicts", true],
      ["seals", true],
      ["published", true],
      ["live", true],
    ]);
    // A vault that node does not keep has no head there; a node that cannot be reached, or sits on a private network, is not asked.
    const stranger = (await vaultSigningKey(new Uint8Array(32).fill(5))).publicKey;
    expect(await visitor.post("reputation/remote", { node: OLD, key: stranger, hours: [] })).toMatchObject({ node: OLD, head: null, roots: {} });
    await expect(visitor.post("reputation/remote", { node: "https://gone.example", key: file.subject, hours: [] })).rejects.toMatchObject({ status: 502 });
    await expect(visitor.post("reputation/remote", { node: "http://localhost:3000", key: file.subject, hours: [] })).rejects.toMatchObject({ status: 400 });
    await expect(visitor.post("reputation/remote", { node: "http://10.0.0.7", key: file.subject, hours: [] })).rejects.toMatchObject({ status: 400 });
  });
});
