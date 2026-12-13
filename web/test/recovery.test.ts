// Recovery through trusted people, between real vaults on the test server: one
// owner, five trusted people (three with a vault, two with a code), any three
// bring the vault back on a new device, two do not, a changed piece is left
// out, a person taken out holds nothing, and pieces from before a new deal
// open nothing. The server never holds a piece, a code or a key it can use.

import { beforeEach, describe, expect, it } from "vitest";
import { combineRecoveryPieces, fromBase64Url, newBoxKeyPair, newRecoveryRequest, recoveryKeys, returnPiece, sealJson, toBase64Url, type RecoveryPiece } from "@sigil/core";
import { dumpDb, harness, signedUp, ORIGIN, type Harness } from "./helpers";
import * as ops from "../src/vault/ops";
import * as recovery from "../src/vault/recoveryOps";

let h: Harness;
beforeEach(() => {
  h = harness();
});

type Person = Awaited<ReturnType<typeof signedUp>>;
const userOf = (p: Person) => String((h.db.prepare("SELECT user_id FROM box_keys WHERE public_key = ?").get(p.data.boxPublic!) as { user_id: string }).user_id);
const steps = (p: Person) =>
  (h.db.prepare("SELECT memory_id FROM read_log WHERE user_id = ? AND kind = 'legacy' AND memory_id LIKE 'recovery-%' ORDER BY at, rowid").all(userOf(p)) as { memory_id: string }[]).map((x) => x.memory_id.replace("recovery-", ""));
const stateOf = (p: Person) => recovery.loadRecovery(p.b.api, p.vault, p.data.box);

/** Sam's vault with one memory in it, and five trusted people: Ana, Ben and Cleo with a vault, Dov and Eli with a code. */
async function dealt(threshold = 3) {
  const sam = await signedUp(h);
  await ops.createMemory(sam.b.api, sam.data.folders[0], { title: "Where the spare key is", body: "CANARY-under-the-blue-pot" });
  const [ana, ben, cleo] = [await signedUp(h), await signedUp(h), await signedUp(h)];
  const holders = [
    recovery.newVaultHolder("Ana", ana.data.boxPublic!),
    recovery.newVaultHolder("Ben", ben.data.boxPublic!),
    recovery.newVaultHolder("Cleo", cleo.data.boxPublic!),
    recovery.newCodeHolder("Dov"),
    recovery.newCodeHolder("Eli"),
  ];
  const made = await recovery.deal(sam.b.api, sam.vault, sam.data.box, await stateOf(sam), { owner: "Sam", threshold, holders }, ORIGIN);
  const [dov, eli] = made.codes;
  return { sam, ana, ben, cleo, dov, eli, holders, state: made.state };
}

/** A yes from a person with a vault, the way their open vault sends it. */
async function yes(p: Person, code: string) {
  const held = (await stateOf(p)).held[0];
  return recovery.sayYes(p.b.api, held, recovery.readRequestCode(code));
}

/** A yes from a person with a link and a code, on a browser that was never signed in. */
async function yesWithCode(c: recovery.NewCode, code: string) {
  const api = h.browser().api;
  return recovery.sayYesWithCode(api, await recovery.openWithCode(api, c.link, c.code), recovery.readRequestCode(code));
}

describe("recovery through trusted people", () => {
  it("deals five pieces, each to one person, and leaves the server with nothing it can open", async () => {
    const { sam, ana, ben, cleo, dov, eli, state } = await dealt();
    expect(state.plan).toMatchObject({ epoch: 1, threshold: 3, requests: [] });
    expect(state.plan!.holders.map((x) => [x.kind, x.hasVault])).toEqual([["vault", true], ["vault", true], ["vault", true], ["code", false], ["code", false]]);
    expect(state.record).toMatchObject({ owner: "Sam", threshold: 3, epoch: 1 });
    expect(state.record!.holders.map((x) => x.label)).toEqual(["Ana", "Ben", "Cleo", "Dov", "Eli"]);
    expect([dov.label, eli.label]).toEqual(["Dov", "Eli"]);
    expect(dov.code).toMatch(/^([0-9A-HJKMNP-TV-Z]{5}-){3}[0-9A-HJKMNP-TV-Z]{5}$/);
    expect(dov.link).toBe(`${ORIGIN}/recover/help#hold=${dov.holderId}`);

    // Each person with a vault sees the piece they hold, opened on their device, and who it is for.
    const pieces: RecoveryPiece[] = [];
    for (const p of [ana, ben, cleo]) {
      const held = (await stateOf(p)).held;
      expect(held).toHaveLength(1);
      expect(held[0].piece).toMatchObject({ owner: "Sam", threshold: 3, total: 5, epoch: 1 });
      pieces.push(held[0].piece!);
    }
    // Each person with a code opens theirs with the link and the code, and nobody else's.
    const api = h.browser().api;
    const dovPiece = (await recovery.openWithCode(api, dov.link, dov.code)).piece;
    expect(dovPiece).toMatchObject({ owner: "Sam", label: "Dov", holderId: dov.holderId });
    pieces.push(dovPiece, (await recovery.openWithCode(api, eli.link, eli.code.toLowerCase().replace(/-/g, " "))).piece);
    await expect(recovery.openWithCode(api, dov.link, eli.code)).rejects.toThrow(/open nothing/);
    await expect(recovery.openWithCode(api, `${ORIGIN}/recover/help#hold=holder-who-is-not`, dov.code)).rejects.toThrow(/open nothing/);
    // Sam holds no piece, and a vault outside the five holds none.
    expect((await stateOf(sam)).held).toEqual([]);
    expect((await stateOf(await signedUp(h))).held).toEqual([]);

    // The database holds no piece, no code, no code key and no vault key, and neither did anything sent.
    const everything = `${dumpDb(h.db)}\n${h.sent.join("\n")}`;
    for (const p of pieces) expect(everything).not.toContain(p.share);
    for (const secret of [dov.code, eli.code, toBase64Url(sam.vault.raw), ...state.record!.holders.map((x) => x.codeKey).filter(Boolean)]) expect(everything).not.toContain(secret as string);
    expect(everything).not.toContain("CANARY");

    // The three pieces rebuild a secret whose token the server knows only as a hash.
    const r = await combineRecoveryPieces(pieces.slice(0, 3).map((p) => ({ holderId: p.holderId, share: fromBase64Url(p.share) })), pieces[0]);
    const keys = await recoveryKeys(r.secret, state.plan!.id, 1);
    expect(everything).not.toContain(`"auth_hash":"${keys.authToken}"`);
    expect(dumpDb(h.db)).not.toContain(keys.authToken);

    expect(steps(sam)).toEqual(["dealt"]);
    expect(steps(ana)).toEqual(["named"]);
  });

  it("brings the vault back on a new device with three yeses, not with two, and deals again at once", async () => {
    const { sam, ana, ben, cleo, dov, eli } = await dealt();
    const device = h.browser();
    const pending = await recovery.startRequest(device.api, false);
    const { code } = recovery.requestCodeOf(pending);
    expect(await recovery.checkRequest(device.api, pending)).toMatchObject({ state: "open", have: 0, need: null, ready: false });

    expect(await yes(ana, code)).toEqual({ approved: 1, threshold: 3 });
    expect(await yesWithCode(dov, code)).toEqual({ approved: 2, threshold: 3 });
    // Saying yes twice counts once.
    expect(await yes(ana, code)).toEqual({ approved: 2, threshold: 3 });

    // Two pieces: the new device has them, opened, and they give nothing.
    expect(await recovery.checkRequest(device.api, pending)).toMatchObject({ have: 2, need: 3, ready: false });
    await expect(recovery.finishRecovery(device.api, pending, ORIGIN)).rejects.toMatchObject({ code: "too_few", have: 2, need: 3 });
    expect(device.cookie()).toBeNull();
    // Sam, still signed in elsewhere, sees who asked and how far it is.
    const seen = (await stateOf(sam)).plan!.requests;
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ id: pending.id, publicKey: pending.publicKey });
    expect(seen[0].approved).toHaveLength(2);
    // The others who hold a piece see the request too, and whether they answered.
    expect((await stateOf(ana)).held[0].requests[0]).toMatchObject({ id: pending.id, mine: true });
    expect((await stateOf(ben)).held[0].requests[0]).toMatchObject({ id: pending.id, mine: false });

    // The third yes.
    expect(await yesWithCode(eli, code)).toEqual({ approved: 3, threshold: 3 });
    expect(await recovery.checkRequest(device.api, pending)).toMatchObject({ have: 3, need: 3, owner: "Sam", ready: true });
    const back = await recovery.finishRecovery(device.api, pending, ORIGIN);
    expect(toBase64Url(back.vault.raw)).toBe(toBase64Url(sam.vault.raw));
    expect(back.dealtAgain).toBe(true);
    const data = await ops.loadVault(device.api, back.vault);
    expect(data.memories.map((m) => m.body)).toEqual(["CANARY-under-the-blue-pot"]);

    // Rotated: the old phrase opens nothing, the new one does.
    await expect(ops.signInWithPhrase(h.browser().api, sam.phrase)).rejects.toThrow(/No vault opens/);
    expect(back.phrase).not.toBe(sam.phrase);
    expect(toBase64Url((await ops.signInWithPhrase(h.browser().api, back.phrase)).raw)).toBe(toBase64Url(sam.vault.raw));

    // Dealt again: a new epoch, the same five people, and the codes handed over before still open the new pieces.
    const now = await recovery.loadRecovery(device.api, back.vault, data.box);
    expect(now.plan).toMatchObject({ epoch: 2, threshold: 3, requests: [] });
    expect(now.plan!.lastOpenedAt).not.toBeNull();
    expect(now.record!.holders.map((x) => x.label)).toEqual(["Ana", "Ben", "Cleo", "Dov", "Eli"]);
    const dovNow = await recovery.openWithCode(h.browser().api, dov.link, dov.code);
    expect(dovNow.piece).toMatchObject({ epoch: 2, owner: "Sam" });
    expect((await stateOf(cleo)).held[0].piece).toMatchObject({ epoch: 2 });

    // The request is done: nothing more can be read through it or added to it.
    expect(await recovery.checkRequest(device.api, pending)).toMatchObject({ state: "done", have: 0 });
    await expect(yes(ben, code)).rejects.toThrow(/closed or has run out/);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM recovery_returns").get()).toEqual({ n: 0 });

    expect(steps(sam)).toEqual(["dealt", "asked", "yes", "yes", "yes", "opened", "dealt-again"]);
    expect(steps(ana)).toEqual(["named", "gave"]);
    expect(steps(ben)).toEqual(["named"]);
  });

  it("makes the pieces from before a new deal open nothing", async () => {
    const { sam, ana, ben, cleo, state } = await dealt();
    const old = await Promise.all([ana, ben, cleo].map(async (p) => (await stateOf(p)).held[0].piece!));
    const oldSecret = (await combineRecoveryPieces(old.map((p) => ({ holderId: p.holderId, share: fromBase64Url(p.share) })), old[0])).secret;
    const oldKeys = await recoveryKeys(oldSecret, state.plan!.id, 1);
    const oldSlot = String((h.db.prepare("SELECT wrapped_key FROM recovery_plans").get() as { wrapped_key: string }).wrapped_key);

    await recovery.dealAgain(sam.b.api, sam.vault, sam.data.box, await stateOf(sam), ORIGIN);

    // The three old pieces still combine, to a secret the server no longer knows a token for, under any epoch.
    const fresh = h.browser();
    await expect(fresh.api.post("recovery/open", { lookupId: oldKeys.lookupId, authToken: oldKeys.authToken })).rejects.toThrow(/No vault opens with these pieces/);
    const asNew = await recoveryKeys(oldSecret, state.plan!.id, 2);
    await expect(fresh.api.post("recovery/open", { lookupId: asNew.lookupId, authToken: asNew.authToken })).rejects.toThrow(/No vault opens/);
    expect(fresh.cookie()).toBeNull();
    // The old slot is gone from the database, and the new one is another envelope under another key.
    expect(dumpDb(h.db)).not.toContain(oldSlot);
    // Old pieces sent to a new request are refused by the new device: they do not fit the new commitments.
    const pending = await recovery.startRequest(fresh.api, false);
    const newAna = (await stateOf(ana)).held[0];
    for (const [i, p] of [ana, ben, cleo].entries()) {
      await p.b.api.post("recovery/yes", { planId: newAna.planId, holderId: old[i].holderId, requestId: pending.id, publicKey: pending.publicKey, sealed: returnPiece({ ...old[i], epoch: 2 }, pending.id, pending.publicKey) });
    }
    expect(await recovery.checkRequest(fresh.api, pending)).toMatchObject({ have: 0, ready: false, rejected: 3 });
    await expect(recovery.finishRecovery(fresh.api, pending, ORIGIN)).rejects.toMatchObject({ code: "too_few" });
  });

  it("takes a person out and deals again: they hold nothing, a request left open closes, and three of the new five recover", async () => {
    const { sam, ana, ben, cleo, dov, eli, state } = await dealt();
    const device = h.browser();
    const first = await recovery.startRequest(device.api, false);
    await yes(ben, recovery.requestCodeOf(first).code);
    await yesWithCode(eli, recovery.requestCodeOf(first).code);

    // Ben and Eli are taken out; Fay comes in with a vault and Gil with a code.
    const fay = await signedUp(h);
    const kept = state.record!.holders.filter((x) => x.label !== "Ben" && x.label !== "Eli");
    const next = await recovery.deal(sam.b.api, sam.vault, sam.data.box, await stateOf(sam), { owner: "Sam", threshold: 3, holders: [...kept, recovery.newVaultHolder("Fay", fay.data.boxPublic!), recovery.newCodeHolder("Gil")] }, ORIGIN);
    expect(next.state.plan).toMatchObject({ epoch: 2, requests: [] });
    expect(next.codes.map((c) => c.label)).toEqual(["Gil"]);
    const gil = next.codes[0];

    // The request from before the new deal is closed, with what came back for it.
    expect(await recovery.checkRequest(device.api, first)).toMatchObject({ state: "cancelled", have: 0 });
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM recovery_returns").get()).toEqual({ n: 0 });

    // Ben holds nothing now, and neither Ben's vault nor Eli's code can answer a request.
    expect((await stateOf(ben)).held).toEqual([]);
    const pending = await recovery.startRequest(device.api, false);
    const { code } = recovery.requestCodeOf(pending);
    const benOld = state.plan!.holders[1].id;
    const junk = sealJson(fromBase64Url(pending.publicKey), { hello: "from Ben" }, "anything");
    await expect(ben.b.api.post("recovery/yes", { planId: state.plan!.id, holderId: benOld, requestId: pending.id, publicKey: pending.publicKey, sealed: junk })).rejects.toThrow(/You hold no piece/);
    await expect(recovery.openWithCode(h.browser().api, eli.link, eli.code)).rejects.toThrow(/open nothing/);
    // Ben cannot answer as someone else either.
    await expect(ben.b.api.post("recovery/yes", { planId: state.plan!.id, holderId: state.plan!.holders[0].id, requestId: pending.id, publicKey: pending.publicKey, sealed: junk })).rejects.toThrow(/You hold no piece/);

    // Two of the new five are not enough; with a third the vault comes back.
    await yes(fay, code);
    await yesWithCode(gil, code);
    await expect(recovery.finishRecovery(device.api, pending, ORIGIN)).rejects.toMatchObject({ code: "too_few", have: 2 });
    await yesWithCode(dov, code);
    const back = await recovery.finishRecovery(device.api, pending, ORIGIN);
    expect(toBase64Url(back.vault.raw)).toBe(toBase64Url(sam.vault.raw));

    expect(steps(sam)).toEqual(["dealt", "asked", "yes", "yes", "dealt-again", "removed", "removed", "asked", "yes", "yes", "yes", "opened", "dealt-again"]);
    expect(steps(ben)).toEqual(["named", "gave", "released"]);
    expect(steps(fay)).toEqual(["named", "gave"]);
    expect(steps(ana)).toEqual(["named"]);
    expect(steps(cleo)).toEqual(["named"]);
  });

  it("leaves out a person who sends back something else, and still recovers with three good pieces", async () => {
    const { sam, ana, ben, cleo, dov } = await dealt();
    const device = h.browser();
    const pending = await recovery.startRequest(device.api, false);
    const { code } = recovery.requestCodeOf(pending);
    await yes(ana, code);
    // Ben changes his piece before he sends it.
    const held = (await stateOf(ben)).held[0];
    const bytes = fromBase64Url(held.piece!.share);
    bytes[7] ^= 1;
    await ben.b.api.post("recovery/yes", { planId: held.planId, holderId: held.holderId, requestId: pending.id, publicKey: pending.publicKey, sealed: returnPiece({ ...held.piece!, share: toBase64Url(bytes) }, pending.id, pending.publicKey) });
    await yesWithCode(dov, code);
    // The server counts three answers; the device counts two pieces that are what was dealt.
    expect(await recovery.checkRequest(device.api, pending)).toMatchObject({ have: 2, need: 3, rejected: 1, ready: false });
    await expect(recovery.finishRecovery(device.api, pending, ORIGIN)).rejects.toMatchObject({ code: "too_few", have: 2 });
    await yes(cleo, code);
    expect(await recovery.checkRequest(device.api, pending)).toMatchObject({ have: 3, rejected: 1, ready: true });
    const back = await recovery.finishRecovery(device.api, pending, ORIGIN);
    expect(toBase64Url(back.vault.raw)).toBe(toBase64Url(sam.vault.raw));
  });

  it("gives what came back only to the device that asked, and a yes only to the key in the code", async () => {
    const { sam, ana, ben } = await dealt();
    const device = h.browser();
    const pending = await recovery.startRequest(device.api, false);
    const { code } = recovery.requestCodeOf(pending);
    await yes(ana, code);

    // Without the request's own secret nothing is read: not by a stranger, not by a trusted person, not by the owner.
    const stranger = newRecoveryRequest();
    for (const api of [h.browser().api, ben.b.api, sam.b.api]) {
      await expect(api.post(`recovery/requests/${pending.id}/status`, { pollSecret: stranger.pollSecret })).rejects.toThrow(/was not found/);
    }
    // A code with another key in it than the request was opened with is refused, so nobody can turn a yes to their own key.
    const swapped = recovery.readRequestCode(recovery.requestCodeOf({ ...pending, publicKey: stranger.publicKey }).code);
    await expect(recovery.sayYes(ben.b.api, (await stateOf(ben)).held[0], swapped)).rejects.toThrow(/does not match this request/);
    // A yes for a request that names another vault's people is refused.
    const other = await dealt();
    await expect(yes(other.ana, code)).rejects.toThrow(/another vault/);

    // The owner closes the request from their vault: what came back is deleted, and no more is taken.
    const after = await recovery.cancelRequest(sam.b.api, sam.vault, sam.data.box, pending.id);
    expect(after.plan!.requests).toEqual([]);
    expect(await recovery.checkRequest(device.api, pending)).toMatchObject({ state: "cancelled", have: 0 });
    await expect(yes(ben, code)).rejects.toThrow(/closed or has run out/);
    // Only the owner of that vault can.
    const again = await recovery.startRequest(device.api, false);
    await yes(ana, recovery.requestCodeOf(again).code);
    await expect(recovery.cancelRequest(ben.b.api, ben.vault, ben.data.box, again.id)).rejects.toThrow(/was not found/);
    // The device that asked can take its own request back.
    await recovery.withdrawRequest(device.api, again);
    expect(await recovery.checkRequest(device.api, again)).toMatchObject({ state: "cancelled" });
    expect(steps(sam)).toEqual(["dealt", "asked", "yes", "cancelled", "asked", "yes", "withdrawn"]);

    // A request runs out after seven days.
    const late = await recovery.startRequest(device.api, false);
    h.db.prepare("UPDATE recovery_requests SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), late.id);
    expect(await recovery.checkRequest(device.api, late)).toMatchObject({ state: "expired" });
    await expect(yes(ana, recovery.requestCodeOf(late).code)).rejects.toThrow(/closed or has run out/);
  });

  it("refuses a deal one person could open, one that names the owner, and one from a stale device", async () => {
    const sam = await signedUp(h);
    const people = [await signedUp(h), await signedUp(h), await signedUp(h)];
    const empty = await stateOf(sam);
    const three = people.map((p, i) => recovery.newVaultHolder(`P${i}`, p.data.boxPublic!));
    await expect(recovery.deal(sam.b.api, sam.vault, sam.data.box, empty, { owner: "Sam", threshold: 1, holders: three }, ORIGIN)).rejects.toThrow(/2 to 3/);
    await expect(recovery.deal(sam.b.api, sam.vault, sam.data.box, empty, { owner: "Sam", threshold: 2, holders: three.slice(0, 2) }, ORIGIN)).rejects.toThrow(/3 to 9 people/);
    await expect(recovery.deal(sam.b.api, sam.vault, sam.data.box, empty, { owner: "Sam", threshold: 2, holders: [...three.slice(0, 2), recovery.newVaultHolder("Me", sam.data.boxPublic!)] }, ORIGIN)).rejects.toThrow(/your own vault/);
    expect((await stateOf(sam)).plan).toBeNull();

    // Two of three is allowed, and it works.
    const made = await recovery.deal(sam.b.api, sam.vault, sam.data.box, empty, { owner: "Sam", threshold: 2, holders: three }, ORIGIN);
    expect(made.state.plan).toMatchObject({ threshold: 2, epoch: 1 });
    // A second device that still shows the state from before the deal cannot overwrite it.
    await expect(recovery.deal(sam.b.api, sam.vault, sam.data.box, empty, { owner: "Sam", threshold: 2, holders: three }, ORIGIN)).rejects.toThrow(/already has trusted people/);
    await recovery.dealAgain(sam.b.api, sam.vault, sam.data.box, made.state, ORIGIN);
    await expect(recovery.dealAgain(sam.b.api, sam.vault, sam.data.box, made.state, ORIGIN)).rejects.toThrow(/dealt again on another device/);

    const device = h.browser();
    const pending = await recovery.startRequest(device.api, false);
    await yes(people[0], recovery.requestCodeOf(pending).code);
    await expect(recovery.finishRecovery(device.api, pending, ORIGIN)).rejects.toMatchObject({ code: "too_few", have: 1, need: 2 });
    await yes(people[2], recovery.requestCodeOf(pending).code);
    expect(toBase64Url((await recovery.finishRecovery(device.api, pending, ORIGIN)).vault.raw)).toBe(toBase64Url(sam.vault.raw));

    // Ending recovery deletes the slot and every piece.
    const cur = await ops.signInWithWallet(sam.b.api, sam.w.address, sam.w.signature);
    const ended = await recovery.endRecovery(sam.b.api, cur, sam.data.box);
    expect(ended.plan).toBeNull();
    expect((await stateOf(people[0])).held).toEqual([]);
    for (const t of ["recovery_plans", "recovery_holders", "recovery_requests", "recovery_returns"]) expect(h.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get()).toEqual({ n: 0 });
    expect(steps(people[0])).toEqual(["named", "gave", "released"]);
  });

  it("needs a session for a vault's steps and the site's own origin for the rest", async () => {
    const { sam, ana } = await dealt();
    const out = h.browser().api;
    await expect(out.get("recovery")).rejects.toThrow(/sign in/);
    await expect(out.del("recovery")).rejects.toThrow(/sign in/);
    const req = newRecoveryRequest();
    const cross = await h.raw("POST", "recovery/requests", { body: { id: req.id, publicKey: req.publicKey, pollSecret: req.pollSecret }, headers: { origin: "https://elsewhere.example", "content-type": "application/json" } });
    expect(cross.status).toBe(403);
    const key = toBase64Url(newBoxKeyPair().publicKey);
    await expect(out.post("recovery/yes", { planId: "plan-0000", holderId: "holder-0000", requestId: req.id, publicKey: key, sealed: "nope" })).rejects.toThrow(/sign in|Invalid request/);
    // Deleting the owner's vault deletes the pieces others held for it.
    expect((await stateOf(ana)).held).toHaveLength(1);
    await ops.deleteAccount(sam.b.api);
    expect((await stateOf(ana)).held).toEqual([]);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM recovery_holders").get()).toEqual({ n: 0 });
  });
});
