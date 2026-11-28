// Zero-knowledge proofs of a fact through the server: the statement's hash is
// sealed with the hour, the proof is completed, shared by link and checked by
// someone else with the prover the browser runs, and the server never holds the
// value. The tags of team spaces, which membership proofs rest on: who may set
// them, what anyone may read, and what a new key does to an older one.

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { makeZkDisclosure, parseDisclosure, spaceProofKey, vaultSigningKey, verifyDisclosure, type ZkDisclosure } from "@sigil/core";
import { closeBb, hash, nodeZk, prove } from "../../packages/core/test/fixtures/zk";
import { dumpDb, harness, signedUp, ORIGIN, type Harness } from "./helpers";
import * as ops from "../src/vault/ops";
import * as disclose from "../src/vault/discloseOps";
import * as agents from "../src/vault/agentOps";
import { sealPending } from "../src/server/seal";

let h: Harness;
beforeEach(() => {
  h = harness();
});
afterAll(closeBb);

const engine = { hash, prove };
const sealNow = () => sealPending(h.db, Date.now() + 2 * 3600_000);
const published = (api: ReturnType<Harness["browser"]>["api"]) => async (hours: number[]) => {
  const r = await api.post<{ roots: Record<string, string> }>("seals/roots", { hours });
  return new Map(Object.entries(r.roots).map(([k, v]) => [Number(k), v]));
};
const siteTag = async (space: string, epoch: number) => {
  const r = await h.raw("GET", `spaces/${space}/proof-tag/${epoch}`);
  return r.ok ? ((await r.json()) as { tag: { tag: string; current: boolean; endedAt: string | null } }).tag : null;
};

describe("a zero-knowledge proof of a hidden value", () => {
  it("is sealed, shared by link and checked elsewhere, and the server never holds the value", async () => {
    const o = await signedUp(h);
    await ops.createMemory(o.b.api, o.data.folders[0], { title: "Passport", body: "Born: 1990-04-02\nIncome: 87,350" });
    const key = await vaultSigningKey(o.vault.raw);
    const d = await makeZkDisclosure(engine, key, { origin: ORIGIN, periodSeconds: 3600 }, { kind: "date", field: "Born", value: "1990-04-02", years: 18, on: "2026-11-28" });
    let view = await disclose.keep(o.b.api, o.vault, d);
    await expect(disclose.publish(o.b.api, view)).rejects.toThrow(/not sealed yet/);
    sealNow();
    view = await disclose.complete(o.b.api, o.vault, view);
    expect(view.proof?.anchor?.kind).toBe("disclose");
    await disclose.publish(o.b.api, view);

    const visitor = h.browser();
    const text = await (await h.raw("GET", `proofs/${view.id}`)).text();
    expect(text).not.toContain("1990-04-02");
    const r = await verifyDisclosure(parseDisclosure(text), { published: published(visitor.api), zk: nodeZk });
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.zeroKnowledge).toBe(true);
    expect(r.claim).toBe("Born is on or before 28 November 2008: at least 18 years on 28 November 2026");

    // The vault opens it again from its encrypted copy.
    const data = await ops.loadVault(o.b.api, o.vault);
    expect(data.disclosures[0].proof?.version).toBe(2);
    expect(dumpDb(h.db).replace(text.replace(/"/g, '\\"'), "") + h.sent.join("\n")).not.toContain("1990-04-02");
  }, 60_000);

  it("is refused for publishing when its statement was changed after it was sealed", async () => {
    const o = await signedUp(h);
    const key = await vaultSigningKey(o.vault.raw);
    const d = await makeZkDisclosure(engine, key, { origin: ORIGIN, periodSeconds: 3600 }, { kind: "number", field: "Income", value: "87,350", min: "50000" });
    let view = await disclose.keep(o.b.api, o.vault, d);
    sealNow();
    view = await disclose.complete(o.b.api, o.vault, view);
    const forged = JSON.parse(JSON.stringify(view.proof)) as ZkDisclosure;
    if (forged.statement.claim.kind !== "range") throw new Error();
    forged.statement.claim.min = "80000";
    await expect(o.b.api.put(`disclosures/${view.id}/publish`, { proof: JSON.stringify(forged) })).rejects.toMatchObject({ status: 400 });
  }, 60_000);
});

describe("the tag of a team space", () => {
  async function team() {
    const owner = await signedUp(h);
    const friend = await signedUp(h);
    const stranger = await signedUp(h);
    let data = await ops.loadVault(owner.b.api, owner.vault);
    const spaceId = await agents.createSpace(owner.b.api, data, "CANARY-space Research", "Sam");
    data = await ops.loadVault(owner.b.api, owner.vault);
    await agents.addVaultMember(owner.b.api, data.spaces[0], ops.vaultCode(friend.data)!.code, "Robin", "write");
    await agents.acceptSpace(friend.b.api, spaceId);
    data = await ops.loadVault(owner.b.api, owner.vault);
    return { owner, friend, stranger, spaceId, space: data.spaces[0] };
  }
  const tagOf = (n: number) => "0x" + n.toString(16).padStart(64, "0");

  it("is set by a member when missing, replaced only by an admin, and read by anyone", async () => {
    const t = await team();
    expect(await siteTag(t.spaceId, 1)).toBeNull();
    await expect(t.stranger.b.api.put(`spaces/${t.spaceId}/proof-tag`, { epoch: 1, tag: tagOf(7) })).rejects.toMatchObject({ status: 403 });
    await expect(t.friend.b.api.put(`spaces/${t.spaceId}/proof-tag`, { epoch: 2, tag: tagOf(7) })).rejects.toMatchObject({ code: "stale" });
    await t.friend.b.api.put(`spaces/${t.spaceId}/proof-tag`, { epoch: 1, tag: tagOf(7) });
    expect(await siteTag(t.spaceId, 1)).toEqual({ space: t.spaceId, epoch: 1, tag: tagOf(7), current: true, endedAt: null });
    await expect(t.friend.b.api.put(`spaces/${t.spaceId}/proof-tag`, { epoch: 1, tag: tagOf(8) })).rejects.toMatchObject({ code: "tag_set" });
    await t.owner.b.api.put(`spaces/${t.spaceId}/proof-tag`, { epoch: 1, tag: tagOf(8) });
    expect((await siteTag(t.spaceId, 1))?.tag).toBe(tagOf(8));
  });

  it("ends for an older key when a removal gives the space a new one", async () => {
    const t = await team();
    await t.owner.b.api.put(`spaces/${t.spaceId}/proof-tag`, { epoch: 1, tag: tagOf(9) });
    const robin = t.space.members.find((m) => m.label === "Robin")!;
    await agents.removeMembers(t.owner.b.api, t.space, [robin.id]);
    const old = await siteTag(t.spaceId, 1);
    expect(old).toMatchObject({ tag: tagOf(9), current: false });
    expect(Date.parse(old!.endedAt!)).toBeGreaterThan(Date.now() - 60_000);
    expect(await siteTag(t.spaceId, 2)).toBeNull();
    await expect(t.friend.b.api.put(`spaces/${t.spaceId}/proof-tag`, { epoch: 2, tag: tagOf(1) })).rejects.toMatchObject({ status: 403 });
  });

  it("carries a membership proof that checks against it, and is refused for publishing once it no longer matches", async () => {
    const t = await team();
    const key = await vaultSigningKey(t.owner.vault.raw);
    const secret = await spaceProofKey(t.space.folder!.raw, t.spaceId, t.space.epoch);
    const d = await makeZkDisclosure(engine, key, { origin: ORIGIN, periodSeconds: 3600 }, { kind: "spaceMember", space: t.spaceId, label: "Research", epoch: t.space.epoch, key: secret });
    if (d.statement.claim.kind !== "spaceMember") throw new Error();
    await t.owner.b.api.put(`spaces/${t.spaceId}/proof-tag`, { epoch: 1, tag: d.statement.claim.tag });
    let view = await disclose.keep(t.owner.b.api, t.owner.vault, d);
    sealNow();
    view = await disclose.complete(t.owner.b.api, t.owner.vault, view);
    const r = await verifyDisclosure(view.proof!, { published: published(t.stranger.b.api), zk: nodeZk, spaceTag: siteTag });
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r.claim).toBe("Member of the team space Research");
    // The proof names neither the friend nor the space's name.
    expect(JSON.stringify(view.proof)).not.toContain("CANARY-space");

    await t.owner.b.api.put(`spaces/${t.spaceId}/proof-tag`, { epoch: 1, tag: tagOf(5) });
    await expect(disclose.publish(t.owner.b.api, view)).rejects.toThrow(/does not check out/);
  }, 60_000);
});
