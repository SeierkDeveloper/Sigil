// Introductions between real vaults on the test server: only vaults with a card
// open are compared, each comparison is blinded and counted on the asking
// device, the ranked suggestions name nobody, nothing is sent before the
// owner's yes, a no is never shown to the asking side, and a yes from both
// brings the two into an encrypted room. The server never holds a list, a
// name or a fit.

import { beforeEach, describe, expect, it } from "vitest";
import { formatVaultCode, introFit, sealIntroStep, introPairKey, boxKeyPairFromSecret, fromBase64Url, vaultSigningKey, type IntroCard } from "@sigil/core";
import { dumpDb, harness, signedUp, type Harness } from "./helpers";
import * as ops from "../src/vault/ops";
import * as intros from "../src/vault/introOps";
import * as rooms from "../src/vault/roomOps";
import { expireIntros } from "../src/server/intros";

let h: Harness;
beforeEach(() => {
  h = harness();
});

async function owner() {
  const s = await signedUp(h);
  const data = await ops.loadVault(s.b.api, s.vault);
  return { ...s, data, code: formatVaultCode(data.boxPublic!), sign: (await vaultSigningKey(s.vault.raw)).publicKey };
}
type Owner = Awaited<ReturnType<typeof owner>>;

const CARDS: Record<string, Omit<IntroCard, "v">> = {
  ada: { name: "Adalind", note: "Building tide gauges for small harbours", about: ["Rust", "Sailing", "embedded firmware", "Tromsoe"], seeking: ["Industrial designer", "LoRa radio"], reputation: true },
  brook: { name: "Brookfield", note: "", about: ["industrial designer", "sailing", "LoRa Radio", "ceramics"], seeking: ["Rust", "embedded firmware"], reputation: true },
  cyd: { name: "Cydonia", note: "", about: ["Sailing", "Rust", "woodworking"], seeking: ["a cellist"], reputation: false },
  dee: { name: "Deverell", note: "", about: ["pottery", "Lisbon", "chess"], seeking: ["a glassblower"], reputation: false },
};

const card = async (o: Owner, which: keyof typeof CARDS, open = true) => intros.saveCard(o.b.api, o.vault, CARDS[which], open);
const tend = (o: Owner, look = false) => intros.tendIntros(o.b.api, o.vault, o.data.box!, { look });
const views = async (o: Owner) => intros.openIntros(o.vault, (await intros.listIntros(o.b.api)).intros);
const userOf = (o: Owner) => String((h.db.prepare("SELECT user_id FROM box_keys WHERE public_key = ?").get(o.data.boxPublic!) as { user_id: string }).user_id);
const steps = (o: Owner) =>
  (h.db.prepare("SELECT memory_id FROM read_log WHERE user_id = ? AND kind = 'meet' AND memory_id LIKE 'intro-%' ORDER BY at, rowid").all(userOf(o)) as { memory_id: string }[]).map((x) => x.memory_id);

/** Four vaults open their cards; Eve keeps none. Ada's self looks in the pool, the others answer, Ada counts. */
async function pool() {
  const [ada, brook, cyd, dee, eve] = [await owner(), await owner(), await owner(), await owner(), await owner()];
  await card(ada, "ada");
  await card(brook, "brook");
  await card(cyd, "cyd");
  await card(dee, "dee");
  expect((await tend(ada, true)).asked).toBe(3);
  for (const o of [brook, cyd, dee, eve]) await tend(o);
  expect((await tend(ada)).finished).toBe(3);
  const all = await views(ada);
  const ranked = intros.ranked(all);
  return { ada, brook, cyd, dee, eve, all, ranked };
}

describe("introductions", () => {
  it("compares only vaults with a card open, ranks them by fit on the asking device, and names nobody", async () => {
    const { ada, brook, cyd, dee, eve, all, ranked } = await pool();
    // Brook is what Ada looks for and looks for what Ada is; Cyd shares two things; Dee shares nothing and is left out.
    expect(all).toHaveLength(3);
    expect(ranked.map((v) => v.counts)).toEqual([
      { common: 1, found: 2, wanted: 2 },
      { common: 2, found: 0, wanted: 0 },
    ]);
    expect(ranked[0].fit).toBeGreaterThan(ranked[1].fit);
    expect(ranked[0].reputation).toEqual({ kept: 0, broken: 0, vaults: 0 });
    expect(ranked[1].reputation).toBeNull();
    expect(ranked[0].fit).toBe(introFit({ common: 1, found: 2, wanted: 2 }, { kept: 0, broken: 0, vaults: 0 }));
    expect(all.filter((v) => v.below)).toHaveLength(1);
    // A suggestion carries no name, no vault code and no list of the other side.
    for (const v of all) expect(v).toMatchObject({ peerName: null, overlap: null, server: { peerKey: null, request: null, reply: null } });

    // Nothing was sent: no vault in the pool has anything to answer, and Eve, with no card, was never compared and cannot look.
    for (const o of [brook, cyd, dee, eve]) expect((await intros.listIntros(o.b.api)).intros).toEqual([]);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM intros WHERE candidate_id = ?").get(userOf(eve))).toEqual({ n: 0 });
    await expect(eve.b.api.get("intros/candidates")).rejects.toThrow(/Turn introductions on first/);
    // The two vaults are not compared again while this comparison stands, from either side.
    expect((await tend(brook, true)).asked).toBe(2);

    // The server holds no list, no name, no line and no count, and nothing sent carries one.
    const stored = dumpDb(h.db).toLowerCase();
    const wire = h.sent.join("\n").toLowerCase();
    for (const word of ["adalind", "brookfield", "cydonia", "deverell", "tide gauges", "firmware", "industrial designer", "lora radio", "ceramics", "woodworking", "pottery", "tromsoe"]) {
      expect(stored, word).not.toContain(word);
      expect(wire, word).not.toContain(word);
    }
    expect(stored).not.toMatch(/"common":|"found":|"wanted":/);

    // Each side's read log holds its own steps; the vaults that answered were told nothing of who asked.
    expect(steps(ada)).toEqual(["intro-on", "intro-asked", "intro-asked", "intro-asked", "intro-compared", "intro-compared", "intro-compared"]);
    expect(steps(dee)).toEqual(["intro-on", "intro-answered"]);
    expect(steps(eve)).toEqual([]);
  });

  it("sends nothing before the owner's yes, then lets the other side check the fit and say yes, and opens a room for the two", async () => {
    const { ada, brook, ranked } = await pool();
    const best = ranked[0];
    expect((await views(brook)).length).toBe(0);
    const { card: adaCard } = await intros.loadCard(ada.b.api, ada.vault);
    await intros.sendIntro(ada.b.api, ada.vault, best, adaCard!, "I think we should build a buoy together");

    // Brook sees who asks, in Ada's words, and counts the fit itself, in Brook's own words.
    const [req] = await views(brook);
    expect(req).toMatchObject({ role: "candidate", state: "sent", peerName: "Adalind", peerNote: "I think we should build a buoy together", checked: true, broken: false });
    expect(req.overlap).toEqual({ common: ["sailing"], wanted: ["industrial designer", "LoRa Radio"], found: ["Rust", "embedded firmware"] });
    expect(req.reputation).toEqual({ kept: 0, broken: 0, vaults: 0 });
    // Neither vault code is shown before both said yes.
    expect(req.server.peerKey).toBeNull();
    expect((await views(ada))[0].server.peerKey).toBeNull();

    const { card: brookCard } = await intros.loadCard(brook.b.api, brook.vault);
    await intros.acceptIntro(brook.b.api, brook.vault, req, brookCard!, "Yes, let us talk");
    const a = (await views(ada)).find((v) => v.id === best.id)!;
    expect(a).toMatchObject({ state: "connected", peerName: "Brookfield", peerNote: "Yes, let us talk", server: { peerKey: brook.data.boxPublic } });
    expect(a.overlap).toEqual({ common: ["sailing"], found: ["industrial designer", "LoRa Radio"], wanted: ["Rust", "embedded firmware"] });
    expect((await views(brook))[0]).toMatchObject({ state: "connected", server: { peerKey: ada.data.boxPublic } });
    // The answering side's secret is gone from its record once it said yes.
    expect((await views(brook))[0].record).not.toHaveProperty("secret");

    // Ada's open vault opens a room and invites Brook; Brook's open vault says yes to that one invite; Ada's lets Brook in.
    expect((await tend(ada)).rooms).toBe(2);
    expect((await tend(brook)).rooms).toBe(1);
    expect((await tend(ada)).rooms).toBe(0);
    await rooms.tendRooms(ada.b.api, ada.vault, ada.data.box!);
    const roomId = (await views(ada)).find((v) => v.id === best.id)!.server.roomId!;
    await rooms.say(brook.b.api, brook.vault, brook.data.box!, roomId, "Hello from the introduction: anemometer");
    const room = (await rooms.openRooms(ada.b.api, ada.vault, ada.data.box!, await rooms.listRooms(ada.b.api)))[0];
    expect(room.state!.name).toBe("Adalind and Brookfield");
    expect(room.state!.lines.filter((l) => l.kind === "say").map((l) => l.text)).toEqual(["Hello from the introduction: anemometer"]);

    expect(steps(ada).slice(-3)).toEqual(["intro-sent", "intro-connected", "intro-room"]);
    expect(steps(brook)).toEqual(["intro-on", "intro-answered", "intro-sent", "intro-connected", "intro-room"]);
    const stored = dumpDb(h.db).toLowerCase();
    for (const word of ["adalind", "brookfield", "buoy", "let us talk", "anemometer"]) expect(stored, word).not.toContain(word);
  });

  it("ends an introduction on a no, and the asking side learns nothing: it reads like one nobody answered", async () => {
    const { ada, brook, cyd, ranked } = await pool();
    const { card: adaCard } = await intros.loadCard(ada.b.api, ada.vault);
    const [toBrook, toCyd] = ranked;
    await intros.sendIntro(ada.b.api, ada.vault, toBrook, adaCard!, "Hello");
    await intros.sendIntro(ada.b.api, ada.vault, toCyd, adaCard!, "Hello");
    const before = await intros.listIntros(ada.b.api);
    const logBefore = steps(ada);

    // Cyd says no: it is gone from Cyd's list at once. Brook does not answer.
    await intros.declineIntro(cyd.b.api, (await views(cyd))[0].id);
    expect(await intros.listIntros(cyd.b.api)).toEqual({ intros: [], comparing: 0 });
    await expect(intros.declineIntro(cyd.b.api, toCyd.id)).rejects.toThrow(/no longer waiting/);

    // Ada sees exactly what she saw before: the same state, the same time, the same end, and no new line in her log.
    expect(await intros.listIntros(ada.b.api)).toEqual(before);
    expect(steps(ada)).toEqual(logBefore);
    expect(steps(cyd).at(-1)).toBe("intro-declined");
    const brookView = before.intros.find((i) => i.id === toBrook.id)!;
    const cydView = before.intros.find((i) => i.id === toCyd.id)!;
    expect(cydView.state).toBe("sent");
    expect(Object.keys(cydView)).toEqual(Object.keys(brookView));

    // When the days run out both close the same way, at their end, with the same line in Ada's log.
    expireIntros(h.db, new Date(Date.now() + 8 * 86_400_000));
    const after = (await intros.listIntros(ada.b.api)).intros;
    const [b, c] = [after.find((i) => i.id === toBrook.id)!, after.find((i) => i.id === toCyd.id)!];
    expect(b.state).toBe("closed");
    expect(c.state).toBe("closed");
    expect(c.updatedAt).toBe(c.expiresAt);
    expect(b.updatedAt).toBe(b.expiresAt);
    expect(steps(ada).slice(-2)).toEqual(["intro-closed", "intro-closed"]);
    expect(steps(brook).at(-1)).toBe("intro-expired");
    expect(steps(cyd).at(-1)).toBe("intro-declined");
    // Nobody learned the other's vault code.
    for (const i of after) expect(i.peerKey).toBeNull();
    await intros.removeIntro(ada.b.api, toCyd.id);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM intros WHERE id = ?").get(toCyd.id)).toEqual({ n: 0 });
  });

  it("lets only the right side take each step, and catches counts that were changed", async () => {
    const { ada, brook, cyd, ranked, all } = await pool();
    const { card: adaCard } = await intros.loadCard(ada.b.api, ada.vault);
    const [toBrook, toCyd] = ranked;
    // Only Ada sends her suggestion, and a suggestion is put aside without telling the other side.
    await expect(brook.b.api.post(`intros/${toBrook.id}/send`, { request: "n1.x", box: "x" })).rejects.toThrow();
    await expect(intros.acceptIntro(ada.b.api, ada.vault, toBrook, adaCard!, "")).rejects.toThrow(/cannot be answered/);
    await intros.dismissIntro(ada.b.api, toCyd.id);
    expect(await intros.listIntros(cyd.b.api)).toEqual({ intros: [], comparing: 0 });
    expect(steps(cyd)).toEqual(["intro-on", "intro-answered"]);
    // A weak one may be sent by hand too; the threshold is the owner's own device's.
    const weak = all.find((v) => v.below)!;
    expect(weak.counts).toEqual({ common: 0, found: 0, wanted: 0 });

    // A request whose counts were made larger is caught by the vault it goes to.
    const rec = toBrook.record as intros.SeekerRecord;
    const key = introPairKey(boxKeyPairFromSecret(fromBase64Url(rec.eph)), toBrook.server.peerIntroKey!, toBrook.id);
    const forged = sealIntroStep(key, toBrook.id, "request", { v: 1, from: "Adalind", note: "", fit: { common: 9, found: 9, wanted: 9 }, about: rec.about!, seeking: rec.seeking! });
    await ada.b.api.post(`intros/${toBrook.id}/send`, { request: forged, box: toBrook.server.box });
    const [req] = await views(brook);
    expect(req.checked).toBe(false);
    expect(req.counts).toEqual({ common: 1, found: 2, wanted: 2 });

    // Ada takes it back: gone from Brook's list. A second send is refused.
    await intros.withdrawIntro(ada.b.api, toBrook.id);
    expect((await intros.listIntros(brook.b.api)).intros).toEqual([]);
    await expect(ada.b.api.post(`intros/${toBrook.id}/send`, { request: forged, box: toBrook.server.box })).rejects.toThrow(/already sent, or is over/);

    // Turning the card off drops every comparison still open on both sides, with the secrets.
    await card(cyd, "cyd");
    await card(ada, "ada", false);
    await expect(ada.b.api.get("intros/candidates")).rejects.toThrow(/Turn introductions on first/);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM intros WHERE state IN ('asked', 'answered', 'compared')").get()).toEqual({ n: 0 });
    // A card that says too little is not opened to the pool.
    await expect(intros.saveCard(ada.b.api, ada.vault, { ...CARDS.ada, about: ["Rust"] }, true)).rejects.toThrow(/at least 3 things/);
  });
});
