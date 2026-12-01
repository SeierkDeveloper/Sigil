// Apps ask, the owner answers with a proof, through the server: an app with an
// app key asks a question, the owner's vault opens it and answers with a proof
// made with the prover the browser runs, the app reads the answer and checks
// it, and the server never holds the question, the purpose or the value. A
// refused request, an expired one, and a proof replayed for another request or
// another app.

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeProofQuestion, encryptJson, importKey, randomBytes, signPresence, vaultSigningKey, type ZkDisclosure } from "@sigil/core";
import { closeBb, hash, nodeZk, prove } from "../../packages/core/test/fixtures/zk";
import { count, dumpDb, harness, readerFor, signedUp, ORIGIN, type Harness } from "./helpers";
import * as ops from "../src/vault/ops";
import * as disclose from "../src/vault/discloseOps";
import { sealPending } from "../src/server/seal";
import { recordPresence } from "../src/server/life";
import { hourOf } from "../src/server/store";

let h: Harness;
beforeEach(() => {
  h = harness();
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(closeBb);

const deps = { engine: { hash, prove }, base: { origin: ORIGIN, periodSeconds: 3600 } };
const PURPOSE = "CANARY-purpose: to open an account for adults only";
const BORN = "1990-04-02";
/** Some ciphertext the server cannot tell from a real sealed box. */
const someEnvelope = async () => encryptJson(await importKey(randomBytes(32)), { x: 1 }, "test");

async function setup() {
  const o = await signedUp(h);
  await ops.createMemory(o.b.api, o.data.folders[0], { title: "Passport", body: `Born: ${BORN}\nIncome: 87,350\nCountry: Sweden` });
  const claude = await ops.connectApp(o.b.api, o.vault, { name: "Claude", kind: "claude-desktop" }, []);
  const other = await ops.connectApp(o.b.api, o.vault, { name: "Shop", kind: "other" }, []);
  return { o, claude: readerFor(h, claude.appKey), shop: readerFor(h, other.appKey), claudeId: claude.appId, shopId: other.appId };
}

async function requestView(o: Awaited<ReturnType<typeof signedUp>>, id: string) {
  const data = await ops.loadVault(o.b.api, o.vault);
  return { data, view: data.proofRequests.find((r) => r.id === id)! };
}

describe("a proof request", () => {
  it("is asked by an app, answered in the vault with a proof, read and checked by the app, and the server holds nothing of it", async () => {
    const { o, claude, claudeId } = await setup();
    const asked = await claude.proofs.ask({ question: { kind: "age", field: "Date of birth", years: 18 }, purpose: PURPOSE });

    // The vault opens it: who asks, what and why, in plain words.
    let { data, view } = await requestView(o, asked.id);
    expect(view).toMatchObject({ appId: claudeId, appName: "Claude", appActive: true, state: "waiting", problem: null });
    expect(view.request).toEqual(asked);
    expect(describeProofQuestion(view.request!.question)).toBe("Is the owner at least 18 years old?");
    expect(count(h.db, "SELECT COUNT(*) AS n FROM read_log WHERE kind = 'disclose' AND app_id = ? AND memory_id = ?", claudeId, `asked-${asked.id}`)).toBe(1);

    // Before the owner answers, the app learns only that it waits.
    expect((await claude.proofs.status(asked.id)).state).toBe("waiting");

    const out = await disclose.answerRequest(o.b.api, o.vault, data.apps, view, { field: "Born", value: BORN }, undefined, deps);
    expect(out.request.state).toBe("answered");
    expect(out.disclosure.proof?.version).toBe(2);
    ({ data, view } = await requestView(o, asked.id));
    expect(view.state).toBe("answered");
    // The proof is kept with the owner's other proofs.
    expect(data.disclosures.map((d) => d.id)).toContain(view.disclosureId);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM read_log WHERE kind = 'disclose' AND app_id = ? AND memory_id = ?", claudeId, `answered-${asked.id}`)).toBe(1);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM read_log WHERE kind = 'disclose' AND app_id = 'vault'")).toBe(1);

    // The app reads the answer: a proof that names its request. Its seal comes once the hour is over.
    let status = await claude.proofs.status(asked.id);
    expect(status.state).toBe("answered");
    expect(status.proof?.statement.request).toMatchObject({ id: asked.id, app: claudeId, appName: "Claude", nonce: asked.nonce });
    expect(status.proof?.anchor).toBeNull();
    let checked = await claude.proofs.check(status.proof!, asked, { zk: nodeZk });
    expect(checked.pendingSeal).toBe(true);
    expect(checked.checks.filter((c) => !c.ok).map((c) => c.name)).toEqual(["anchor"]);

    sealPending(h.db, Date.now() + 2 * 3600_000);
    status = await claude.proofs.status(asked.id);
    expect(status.proof?.anchor?.kind).toBe("disclose");
    checked = await claude.proofs.check(status.proof!, asked, { zk: nodeZk });
    expect(checked.checks.filter((c) => !c.ok)).toEqual([]);
    expect(checked.ok).toBe(true);
    expect(checked.request).toMatchObject({ appName: "Claude", question: "Is the owner at least 18 years old?" });
    expect(JSON.stringify(status.proof)).not.toContain(BORN);

    // The server holds the request and the answer sealed: no purpose, no question, no birth date.
    const stored = dumpDb(h.db) + h.sent.join("\n");
    expect(stored).not.toContain("CANARY-purpose");
    expect(stored).not.toContain("Date of birth");
    expect(stored).not.toContain(BORN);

    // An answered request cannot be answered or refused again; it can be removed, and the proof stays.
    await expect(o.b.api.post(`proof-requests/${asked.id}/deny`, {})).rejects.toMatchObject({ status: 409 });
    await disclose.removeRequest(o.b.api, asked.id);
    ({ data } = await requestView(o, asked.id));
    expect(data.proofRequests).toEqual([]);
    expect(data.disclosures).toHaveLength(1);
  }, 60_000);

  it("about sealed history is answered from the vault's sealed presence, with a few hours and never the first", async () => {
    const { o, claude } = await setup();
    // The vault was open about every five days for two and a half years, each hour sealed once it was over.
    const key = await vaultSigningKey(o.vault.raw);
    const userId = String((h.db.prepare("SELECT user_id FROM sign_keys WHERE public_key = ?").get(key.publicKey) as { user_id: string }).user_id);
    const sigs: string[] = [];
    for (let ago = 900; ago >= 1; ago -= 5) {
      const at = new Date(Date.now() - ago * 86_400_000);
      const hour = hourOf(at.getTime());
      sigs.push(signPresence(key, ORIGIN, hour, 3600));
      recordPresence(h.db, userId, ORIGIN, hour, sigs[sigs.length - 1], at);
    }
    sealPending(h.db);
    const asked = await claude.proofs.ask({ question: { kind: "continuity", months: 24, activeMonths: 20, maxGapDays: 45 }, purpose: "One account per person" });
    const { data, view } = await requestView(o, asked.id);
    expect(describeProofQuestion(view.request!.question)).toBe("Has the owner kept their vault for at least 24 months, active in at least 20 different months, never more than 45 days without a sealed hour?");
    const out = await disclose.answerRequest(o.b.api, o.vault, data.apps, view, { history: true });
    expect(out.disclosure.proof?.version).toBe(3);
    sealPending(h.db, Date.now() + 2 * 3600_000);
    const status = await claude.proofs.status(asked.id);
    const checked = await claude.proofs.check(status.proof!, asked);
    expect(checked.checks.filter((c) => !c.ok)).toEqual([]);
    expect(checked.claim).toBe("Kept for at least 24 months: active in at least 20 months, never more than 45 days without a sealed hour");
    const text = JSON.stringify(status.proof);
    expect(text).not.toContain(sigs[0]);
    expect(sigs.filter((sig) => text.includes(sig)).length).toBeLessThan(sigs.length / 3);

    // A line of a memory does not answer it, and a question it cannot meet is refused on the device.
    const more = await claude.proofs.ask({ question: { kind: "history", amount: 5, unit: "years" }, purpose: "Founding members only" });
    const next = await requestView(o, more.id);
    await expect(disclose.answerRequest(o.b.api, o.vault, next.data.apps, next.view, { field: "Born", value: BORN }, undefined, deps)).rejects.toThrow(/sealed presence, not a line/);
    await expect(disclose.answerRequest(o.b.api, o.vault, next.data.apps, next.view, { history: true })).rejects.toThrow(/does not reach back 5 years yet/);
    expect((await claude.proofs.status(more.id)).state).toBe("waiting");
  }, 60_000);

  it("is refused by the owner: the app learns no, and the refusal is in the read log", async () => {
    const { o, claude, claudeId } = await setup();
    const asked = await claude.proofs.ask({ question: { kind: "number", field: "Income", min: "50000" }, purpose: "A loan check" });
    const { view } = await requestView(o, asked.id);
    await expect(o.b.api.del(`proof-requests/${asked.id}`)).rejects.toMatchObject({ status: 409 });
    expect((await disclose.denyRequest(o.b.api, view)).state).toBe("denied");
    const status = await claude.proofs.status(asked.id);
    expect(status).toMatchObject({ state: "denied", proof: null });
    expect(count(h.db, "SELECT COUNT(*) AS n FROM read_log WHERE kind = 'disclose' AND app_id = ? AND memory_id = ?", claudeId, `denied-${asked.id}`)).toBe(1);
    const data = (await requestView(o, asked.id)).data;
    await expect(disclose.answerRequest(o.b.api, o.vault, data.apps, { ...view, state: "waiting" }, { field: "Income", value: "87,350" }, undefined, deps)).rejects.toMatchObject({ status: 409 });
  }, 60_000);

  it("cannot be answered once it has expired", async () => {
    const { o, claude } = await setup();
    const asked = await claude.proofs.ask({ question: { kind: "age", years: 18 }, purpose: "Quick check", expiresInSeconds: 60 });
    const before = await requestView(o, asked.id);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 2 * 60_000);
    const { data, view } = await requestView(o, asked.id);
    expect(view.state).toBe("expired");
    await expect(disclose.answerRequest(o.b.api, o.vault, data.apps, before.view, { field: "Born", value: BORN }, undefined, deps)).rejects.toThrow(/expired/);
    // Straight to the server, with a proof made before: refused there too.
    const box = await someEnvelope();
    await expect(o.b.api.post(`proof-requests/${asked.id}/answer`, { disclosure: { id: "disclosure-0001", hash: `0x${"ab".repeat(32)}`, box }, answer: box })).rejects.toMatchObject({ status: 409 });
    await expect(o.b.api.post(`proof-requests/${asked.id}/deny`, {})).rejects.toMatchObject({ status: 409 });
    expect((await claude.proofs.status(asked.id)).state).toBe("expired");
    // An expired request can be removed.
    await disclose.removeRequest(o.b.api, asked.id);
  }, 60_000);

  it("answers one request of one app: replayed for another request or another app, the proof fails", async () => {
    const { o, claude, shop } = await setup();
    const first = await claude.proofs.ask({ question: { kind: "oneOf", field: "Country", options: ["Norway", "Sweden", "Denmark"] }, purpose: "Nordic customers only" });
    const { data, view } = await requestView(o, first.id);
    await disclose.answerRequest(o.b.api, o.vault, data.apps, view, { field: "Country", value: "Sweden" }, undefined, deps);
    sealPending(h.db, Date.now() + 2 * 3600_000);
    const proof = (await claude.proofs.status(first.id)).proof as ZkDisclosure;
    expect((await claude.proofs.check(proof, first, { zk: nodeZk })).ok).toBe(true);

    // The same question asked again by the same app: the old proof is not the answer.
    const again = await claude.proofs.ask({ question: first.question, purpose: "Nordic customers only" });
    const replay = await claude.proofs.check(proof, again, { zk: nodeZk });
    expect(replay.ok).toBe(false);
    expect(replay.checks.find((c) => c.name === "for")).toMatchObject({ ok: false, detail: "This proof answers another request, not this one." });

    // Another app that got hold of it: made for another app.
    const theirs = await shop.proofs.ask({ question: first.question, purpose: "Nordic customers only" });
    const stolen = await shop.proofs.check(proof, theirs, { zk: nodeZk });
    expect(stolen.ok).toBe(false);
    expect(stolen.checks.find((c) => c.name === "for")).toMatchObject({ ok: false, detail: "This proof was made for another app." });

    // And it cannot read the other app's request at all.
    await expect(shop.proofs.status(first.id)).rejects.toMatchObject({ status: 404 });
  }, 60_000);

  it("is checked by the server only for its expiry and how many wait, and a disconnected app's request can only be refused", async () => {
    const { o, claude, claudeId } = await setup();
    // The routes an app key may call: too soon or too far ahead is refused.
    const box = await someEnvelope();
    const send = (expiresAt: string) => claude.request("POST", "proof-requests", { id: `req-${Math.random().toString(36).slice(2, 12)}`, box, expiresAt });
    await expect(send(new Date(Date.now() + 5_000).toISOString())).rejects.toMatchObject({ status: 400 });
    await expect(send(new Date(Date.now() + 9 * 86_400_000).toISOString())).rejects.toMatchObject({ status: 400 });

    const asked = await claude.proofs.ask({ question: { kind: "age", years: 21 }, purpose: "Age check" });
    await ops.revokeApp(o.b.api, claudeId);
    const { data, view } = await requestView(o, asked.id);
    expect(view.appActive).toBe(false);
    await expect(disclose.answerRequest(o.b.api, o.vault, data.apps, view, { field: "Born", value: BORN }, undefined, deps)).rejects.toThrow(/disconnected/);
    expect((await disclose.denyRequest(o.b.api, view)).state).toBe("denied");
  }, 60_000);
});
