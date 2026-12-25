// Direct sync on the node: the list of devices, the sealed introductions it
// carries between two devices of one vault, and the compare-and-swap step that
// takes in what a device changed while the node could not be reached.

import { beforeEach, describe, expect, it } from "vitest";
import {
  buildMemory,
  DIRECT_LIMITS,
  directIntroKey,
  encryptMemory,
  introHash,
  memoryVersionHash,
  newDirectIdentity,
  openDirectDevice,
  openDirectIntro,
  randomId,
  sealDirectDevice,
  sealDirectIntro,
  type DirectIdentity,
  type StoredMemory,
} from "@sigil/core";
import { count, dumpDb, harness, signedUp, wallet, type Browser, type Harness } from "./helpers";
import * as ops from "../src/vault/ops";
import * as devices from "../src/vault/deviceOps";
import { ApiError } from "../src/vault/api";
import { INTROS_WAITING, PRESENT_MS, pollDirect, postIntro, type DirectPoll, type FlushResult } from "../src/server/direct";

const CANARY = "CANARY-direct-plaintext-58";

const SDP = (n: number) =>
  [
    "v=0",
    "o=- 1 2 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
    "c=IN IP4 0.0.0.0",
    "a=candidate:1 1 udp 2113937151 0d4e6f1c.local 54400 typ host",
    "a=ice-ufrag:Zq1x",
    "a=ice-pwd:w9c7Jm2QbT4nR8sV1yK6hD3f",
    `a=fingerprint:sha-256 ${Array.from({ length: 32 }, (_, i) => ((i + n) % 256).toString(16).padStart(2, "0").toUpperCase()).join(":")}`,
    "a=setup:actpass",
    "a=mid:0",
    "",
  ].join("\r\n");

let h: Harness;
beforeEach(() => {
  h = harness();
});

async function enrol(b: Browser, vault: ops.Unlocked, name: string): Promise<DirectIdentity> {
  const me = newDirectIdentity();
  const entry = await sealDirectDevice(vault.key, me, name);
  await b.api.put(`direct/devices/${me.id}`, { publicKey: entry.publicKey, seal: entry.seal });
  return me;
}

/** One vault open in two browsers, both with direct sync on. */
async function two() {
  const owner = await signedUp(h);
  const second = h.browser();
  const vault2 = await ops.signInWithWallet(second.api, owner.w.address, owner.w.signature);
  const laptop = await enrol(owner.b, owner.vault, "Laptop");
  const phone = await enrol(second, vault2, "Phone");
  return { owner, second, vault2, laptop, phone, folder: owner.data.folders[0] };
}

const userOf = (deviceId: string) => String((h.db.prepare("SELECT user_id FROM direct_devices WHERE id = ?").get(deviceId) as { user_id: string }).user_id);
const poll = (b: Browser, device: string) => b.api.post<DirectPoll>("direct/poll", { device });
const refused = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    return (err as ApiError).code;
  }
  return "none";
};

describe("direct sync: the list of devices", () => {
  it("keeps an entry only a holder of the vault key can make, and shows who is open", async () => {
    const { owner, second, laptop, phone } = await two();
    const list = (await owner.b.api.get<{ devices: DirectPoll["devices"] }>("direct")).devices;
    expect(list.map((d) => d.id).sort()).toEqual([laptop.id, phone.id].sort());
    expect((await openDirectDevice(owner.vault.key, list.find((d) => d.id === phone.id)!)).name).toBe("Phone");
    expect(dumpDb(h.db)).not.toContain("Laptop");

    // Nobody has asked yet, so nobody is present. After the phone asks, the laptop sees it.
    expect((await poll(owner.b, laptop.id)).present).toEqual([]);
    await poll(second, phone.id);
    expect((await poll(owner.b, laptop.id)).present).toEqual([phone.id]);
    // A device that stopped asking is no longer shown as open.
    expect(pollDirect(h.db, userOf(laptop.id), null, laptop.id, Date.now() + PRESENT_MS + 1000).present).toEqual([]);

    const log = await ops.loadLog(owner.b.api);
    expect(log.entries.filter((e) => e.memoryId?.startsWith("direct-on-")).length).toBe(2);
  });

  it("needs a session, and never lets a key change under an id or a device of another vault in", async () => {
    const { owner, laptop } = await two();
    const anon = h.browser();
    expect(await refused(anon.api.get("direct"))).toBe("signed_out");
    expect(await refused(anon.api.post("direct/poll", { device: laptop.id }))).toBe("signed_out");
    expect(await refused(anon.api.post("direct/flush", { device: laptop.id, items: [] }))).toBe("signed_out");

    const other = newDirectIdentity();
    const swapped = await sealDirectDevice(owner.vault.key, { id: laptop.id, publicKey: other.publicKey }, "Laptop");
    expect(await refused(owner.b.api.put(`direct/devices/${laptop.id}`, { publicKey: swapped.publicKey, seal: swapped.seal }))).toBe("taken");

    // Another vault cannot take the id, poll as the device, or send it an introduction.
    const stranger = await signedUp(h);
    const theirs = await sealDirectDevice(stranger.vault.key, laptop, "Mine now");
    expect(await refused(stranger.b.api.put(`direct/devices/${laptop.id}`, { publicKey: theirs.publicKey, seal: theirs.seal }))).toBe("taken");
    expect(await refused(poll(stranger.b, laptop.id))).toBe("direct_unknown");
    const own = await enrol(stranger.b, stranger.vault, "Theirs");
    const sealed = sealDirectIntro(await directIntroKey(stranger.vault.raw), own, { kind: "offer", to: laptop.id, session: randomId(), re: null, sdp: SDP(1) });
    expect(await refused(stranger.b.api.post("direct/intros", { from: own.id, to: laptop.id, kind: "offer", sealed }))).toBe("direct_unknown");
    expect(await refused(stranger.b.api.post("direct/intros", { from: laptop.id, to: own.id, kind: "offer", sealed }))).toBe("direct_unknown");
  });

  it("holds at most twenty devices", async () => {
    const owner = await signedUp(h);
    for (let i = 0; i < DIRECT_LIMITS.devices; i++) await enrol(owner.b, owner.vault, `Device ${i}`);
    await expect(enrol(owner.b, owner.vault, "One more")).rejects.toThrow(/up to 20 devices/);
  });
});

describe("direct sync: introductions through the node", () => {
  it("carries a sealed offer and its answer once each, and cannot read either", async () => {
    const { owner, second, laptop, phone } = await two();
    const key = await directIntroKey(owner.vault.raw);
    const session = randomId();
    const offer = sealDirectIntro(key, laptop, { kind: "offer", to: phone.id, session, re: null, sdp: SDP(1) });
    await owner.b.api.post("direct/intros", { from: laptop.id, to: phone.id, kind: "offer", sealed: offer });

    // Not handed to the device that sent it. Handed to the phone, once.
    expect((await poll(owner.b, laptop.id)).intros).toEqual([]);
    const got = await poll(second, phone.id);
    expect(got.intros.map((i) => [i.from, i.kind, i.sealed])).toEqual([[laptop.id, "offer", offer]]);
    expect((await poll(second, phone.id)).intros).toEqual([]);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM direct_intros")).toBe(0);

    const roster = { devices: new Map(got.devices.map((d) => [d.id, d.publicKey])), removed: new Set<string>() };
    const opened = openDirectIntro(key, got.intros[0].sealed, { roster, me: phone.id, expect: "offer" });
    const answer = sealDirectIntro(key, phone, { kind: "answer", to: laptop.id, session: opened.session, re: introHash(offer), sdp: SDP(2) });
    await second.api.post("direct/intros", { from: phone.id, to: laptop.id, kind: "answer", sealed: answer });
    const back = await poll(owner.b, laptop.id);
    expect(openDirectIntro(key, back.intros[0].sealed, { roster, me: laptop.id, expect: "answer", offer: { sealed: offer, session, to: phone.id } }).from).toBe(phone.id);

    // What the node stored and what crossed the wire shows no address, fingerprint or key.
    const wire = dumpDb(h.db) + h.sent.join("\n");
    for (const word of ["fingerprint", "candidate", "ice-pwd", "0d4e6f1c.local"]) expect(wire).not.toContain(word);
  });

  it("keeps an introduction for two minutes, a bounded number of them, and only of the right form and size", async () => {
    const { owner, second, laptop, phone } = await two();
    const key = await directIntroKey(owner.vault.raw);
    const userId = userOf(laptop.id);
    const offer = () => sealDirectIntro(key, laptop, { kind: "offer", to: phone.id, session: randomId(), re: null, sdp: SDP(1) });

    // Expired before it was picked up.
    const at = Date.now();
    postIntro(h.db, userId, null, { from: laptop.id, to: phone.id, kind: "offer", sealed: offer() }, at);
    expect(pollDirect(h.db, userId, null, phone.id, at + DIRECT_LIMITS.introSeconds * 1000 + 1).intros).toEqual([]);

    // A newer offer between the same two devices replaces the older one.
    const first = offer();
    const latest = offer();
    await owner.b.api.post("direct/intros", { from: laptop.id, to: phone.id, kind: "offer", sealed: first });
    await owner.b.api.post("direct/intros", { from: laptop.id, to: phone.id, kind: "offer", sealed: latest });
    expect((await poll(second, phone.id)).intros.map((i) => i.sealed)).toEqual([latest]);

    // Not sealed, too large, to itself.
    expect(await refused(owner.b.api.post("direct/intros", { from: laptop.id, to: phone.id, kind: "offer", sealed: SDP(1) }))).toBe("invalid");
    expect(await refused(owner.b.api.post("direct/intros", { from: laptop.id, to: phone.id, kind: "offer", sealed: `d1.${"A".repeat(32)}.${"A".repeat(DIRECT_LIMITS.introBytes)}` }))).toBe("invalid");
    expect(await refused(owner.b.api.post("direct/intros", { from: laptop.id, to: laptop.id, kind: "offer", sealed: offer() }))).toBe("invalid");

    // A vault cannot fill the node with introductions.
    const many: DirectIdentity[] = [];
    for (let i = 0; i < 18; i++) many.push(await enrol(owner.b, owner.vault, `d${i}`));
    let stopped = "none";
    for (let i = 0; i < INTROS_WAITING + 5 && stopped === "none"; i++) {
      const to = many[i % many.length];
      const from = many[(i + 1 + Math.floor(i / many.length)) % many.length];
      if (to.id === from.id) continue;
      stopped = await refused(owner.b.api.post("direct/intros", { from: from.id, to: to.id, kind: i % 2 ? "offer" : "answer", sealed: sealDirectIntro(key, from, { kind: "offer", to: to.id, session: randomId(), re: null, sdp: SDP(1) }) }));
    }
    expect(stopped).toBe("rate_limited");
    expect(count(h.db, "SELECT COUNT(*) AS n FROM direct_intros")).toBeLessThanOrEqual(INTROS_WAITING);
  });

  it("refuses a removed device at once, and removes a device with the way in it used", async () => {
    const { owner, second, laptop, phone } = await two();
    const key = await directIntroKey(owner.vault.raw);
    const offer = sealDirectIntro(key, phone, { kind: "offer", to: laptop.id, session: randomId(), re: null, sdp: SDP(1) });
    await second.api.post("direct/intros", { from: phone.id, to: laptop.id, kind: "offer", sealed: offer });

    // The laptop removes the phone from direct sync.
    const after = (await owner.b.api.del<{ devices: DirectPoll["devices"] }>(`direct/devices/${phone.id}`)).devices;
    expect(after.find((d) => d.id === phone.id)?.removedAt).toBeTruthy();
    // What the phone had sent is gone, and nothing more is carried from or to it.
    expect((await poll(owner.b, laptop.id)).intros).toEqual([]);
    expect(await refused(poll(second, phone.id))).toBe("direct_removed");
    expect(await refused(second.api.post("direct/intros", { from: phone.id, to: laptop.id, kind: "offer", sealed: offer }))).toBe("direct_removed");
    const toRemoved = sealDirectIntro(key, laptop, { kind: "offer", to: phone.id, session: randomId(), re: null, sdp: SDP(1) });
    expect(await refused(owner.b.api.post("direct/intros", { from: laptop.id, to: phone.id, kind: "offer", sealed: toRemoved }))).toBe("direct_removed");
    // It still opens the vault through the node (its way in was not removed), so what it wrote while away is still taken in.
    expect((await second.api.post<{ results: unknown[] }>("direct/flush", { device: phone.id, items: [] })).results).toEqual([]);
    // Its id cannot be taken up again.
    const again = await sealDirectDevice(owner.vault.key, phone, "Phone again");
    expect(await refused(second.api.put(`direct/devices/${phone.id}`, { publicKey: again.publicKey, seal: again.seal }))).toBe("direct_removed");
    expect((await ops.loadLog(owner.b.api)).entries.some((e) => e.memoryId === `direct-off-${phone.id}`)).toBe(true);
  });

  it("takes a paired device off the list when it is revoked", async () => {
    const owner = await signedUp(h);
    const laptop = await enrol(owner.b, owner.vault, "Laptop");
    const tablet = h.browser();
    const session = await devices.startPairing(tablet.api, "http://localhost:3000");
    const slots = await devices.sendToDevice(owner.b.api, owner.vault, await devices.findByCode(owner.b.api, session.code), "Tablet");
    const vault = await devices.finishPairing(tablet.api, (await devices.pollPairing(tablet.api, session))!);
    const me = await enrol(tablet, vault, "Tablet");
    expect((await poll(tablet, me.id)).devices.filter((d) => !d.removedAt)).toHaveLength(2);

    await devices.revokeDevice(owner.b.api, slots.find((s) => s.kind === "device")!.id);
    const list = (await poll(owner.b, laptop.id)).devices;
    expect(list.find((d) => d.id === me.id)?.removedAt).toBeTruthy();
    // Its session ended with the key slot, so the node answers it nothing at all.
    expect(await refused(poll(tablet, me.id))).toBe("signed_out");
  });
});

describe("direct sync: handing changes to the node", () => {
  async function note(folder: ops.VaultData["folders"][number], title: string, body: string, id?: string): Promise<StoredMemory & { body: string }> {
    return (await encryptMemory(folder, buildMemory({ title, body, tags: [] }, folder.id, id))) as StoredMemory & { body: string };
  }
  const flush = (b: Browser, device: string, items: unknown[], kept: unknown[] = []) => b.api.post<{ results: FlushResult[]; kept: number }>("direct/flush", { device, items, kept });

  it("writes a change once, whichever device gets there first", async () => {
    const { owner, second, laptop, phone, folder } = await two();
    const made = await note(folder, "Boat keys", `In the blue tin. ${CANARY}`);
    const vh = memoryVersionHash(made);

    // Both devices hold the same change made offline. The phone arrives first.
    expect((await flush(second, phone.id, [{ id: made.id, expect: null, put: made }])).results).toEqual([{ id: made.id, result: "ok", vh }]);
    const stamp = (await owner.b.api.get<{ vault: number }>("vault/changes")).vault;
    expect((await flush(owner.b, laptop.id, [{ id: made.id, expect: null, put: made }])).results).toEqual([{ id: made.id, result: "same", vh }]);
    // The second arrival wrote nothing.
    expect((await owner.b.api.get<{ vault: number }>("vault/changes")).vault).toBe(stamp);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM memories WHERE id = ?", made.id)).toBe(1);
    const data = await ops.loadVault(owner.b.api, owner.vault);
    expect(data.memories.filter((m) => m.title === "Boat keys")).toHaveLength(1);
    expect(dumpDb(h.db) + h.sent.join("\n")).not.toContain(CANARY);
  });

  it("does not overwrite a version it was not told about, and gives it back instead", async () => {
    const { owner, second, laptop, phone, folder } = await two();
    const v1 = await note(folder, "Plan", "First");
    await flush(owner.b, laptop.id, [{ id: v1.id, expect: null, put: v1 }]);
    const fromLaptop = await note(folder, "Plan", "From the laptop", v1.id);
    const fromPhone = await note(folder, "Plan", "From the phone", v1.id);

    expect((await flush(owner.b, laptop.id, [{ id: v1.id, expect: memoryVersionHash(v1), put: fromLaptop }])).results[0].result).toBe("ok");
    // The phone still believes the node holds the first version.
    const r = (await flush(second, phone.id, [{ id: v1.id, expect: memoryVersionHash(v1), put: fromPhone }])).results[0];
    expect(r.result).toBe("conflict");
    expect(r.result === "conflict" && r.current && memoryVersionHash(r.current)).toBe(memoryVersionHash(fromLaptop));
    // No clock was handed in with it, so none comes back.
    expect(r.result === "conflict" && r.current && "clock" in r.current).toBe(false);
    // With the clock of the change handed in, the other device is told it, for as long as that version is the node's.
    const again = await note(folder, "Plan", "From the laptop, again", v1.id);
    const withClock = await owner.b.api.post<{ results: { result: string }[] }>("direct/flush", { device: laptop.id, items: [{ id: v1.id, expect: memoryVersionHash(fromLaptop), put: again, clock: { t: 1_797_000_000_000, c: 2 }, device: laptop.id }] });
    expect(withClock.results[0].result).toBe("ok");
    const told = (await flush(second, phone.id, [{ id: v1.id, expect: memoryVersionHash(v1), put: fromPhone }])).results[0];
    expect(told.result === "conflict" && told.current).toMatchObject({ clock: { t: 1_797_000_000_000, c: 2, device: laptop.id } });
    expect(await owner.b.api.post("direct/versions", { ids: [v1.id] })).toEqual({ versions: { [v1.id]: memoryVersionHash(again) }, clocks: { [v1.id]: { t: 1_797_000_000_000, c: 2, device: laptop.id } } });
    await expect(owner.b.api.post("direct/flush", { items: [{ id: v1.id, expect: null, put: again, clock: { t: -4, c: 0 }, device: laptop.id }] })).rejects.toMatchObject({ status: 400 });
    // A plain save by anything else leaves the old clock behind: it is not given out for the new version.
    await owner.b.api.put("memories", { memories: [fromLaptop] });
    expect(await owner.b.api.post("direct/versions", { ids: [v1.id] })).toEqual({ versions: { [v1.id]: memoryVersionHash(fromLaptop) }, clocks: {} });
    expect(memoryVersionHash((await ops.loadVault(owner.b.api, owner.vault, { onRaw: () => undefined }).then(async () => (await owner.b.api.get<ops.ServerVault>("vault")).memories.find((m) => m.id === v1.id)!)))).toBe(memoryVersionHash(fromLaptop));

    // The phone decides (here: its own wins), names the version it saw, and hands the other in to be kept.
    const done = await flush(
      second,
      phone.id,
      [{ id: v1.id, expect: memoryVersionHash(fromLaptop), put: fromPhone }],
      [{ vh: memoryVersionHash(fromLaptop), memoryId: v1.id, folderId: folder.id, head: fromLaptop.head, body: fromLaptop.body, rule: "edit-edit", device: laptop.id, at: new Date().toISOString() }],
    );
    expect(done.results[0].result).toBe("ok");
    expect(done.kept).toBe(1);
    const kept = (await owner.b.api.get<{ kept: { vh: string; memoryId: string; rule: string }[] }>("direct/kept")).kept;
    expect(kept).toMatchObject([{ vh: memoryVersionHash(fromLaptop), memoryId: v1.id, rule: "edit-edit" }]);
    // Sent twice, it is kept once.
    expect((await flush(second, phone.id, [], [{ vh: memoryVersionHash(fromLaptop), memoryId: v1.id, folderId: folder.id, head: fromLaptop.head, body: fromLaptop.body, rule: "edit-edit", device: laptop.id, at: new Date().toISOString() }])).kept).toBe(0);
  });

  it("deletes only the version the device saw, and a deleted memory takes its kept versions with it", async () => {
    const { owner, second, laptop, phone, folder } = await two();
    const v1 = await note(folder, "Old list", "One");
    const v2 = await note(folder, "Old list", "Two", v1.id);
    await flush(owner.b, laptop.id, [{ id: v1.id, expect: null, put: v1 }]);
    await flush(owner.b, laptop.id, [{ id: v1.id, expect: memoryVersionHash(v1), put: v2 }], [{ vh: memoryVersionHash(v1), memoryId: v1.id, folderId: folder.id, head: v1.head, body: v1.body, rule: "edit-edit", device: phone.id, at: new Date().toISOString() }]);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM memory_kept")).toBe(1);

    // The phone deletes what it saw (the first version): refused, the newer one comes back.
    const r = (await flush(second, phone.id, [{ id: v1.id, expect: memoryVersionHash(v1), put: null }])).results[0];
    expect(r.result).toBe("conflict");
    expect(count(h.db, "SELECT COUNT(*) AS n FROM memories WHERE id = ?", v1.id)).toBe(1);
    // Deleting the version that is there works, once.
    expect((await flush(second, phone.id, [{ id: v1.id, expect: memoryVersionHash(v2), put: null }])).results[0].result).toBe("ok");
    expect((await flush(owner.b, laptop.id, [{ id: v1.id, expect: memoryVersionHash(v2), put: null }])).results[0].result).toBe("same");
    expect(count(h.db, "SELECT COUNT(*) AS n FROM memory_kept")).toBe(0);
  });

  it("refuses what is not a change: a wrong folder, another memory under the id, a kept version that is not what it says", async () => {
    const { owner, laptop, folder } = await two();
    const made = await note(folder, "Note", "Text");
    const elsewhere = { ...made, folderId: "folder-that-is-gone" };
    expect((await flush(owner.b, laptop.id, [{ id: made.id, expect: null, put: elsewhere }])).results).toEqual([{ id: made.id, result: "refused", reason: "folder" }]);
    expect(await refused(flush(owner.b, laptop.id, [{ id: randomId(), expect: null, put: made }]))).toBe("invalid");
    expect(await refused(flush(owner.b, laptop.id, [{ id: made.id, expect: "not-a-version", put: made }]))).toBe("invalid");
    expect(await refused(flush(owner.b, laptop.id, [{ id: made.id, expect: null, put: { ...made, head: "plain text" } }]))).toBe("invalid");
    await flush(owner.b, laptop.id, [{ id: made.id, expect: null, put: made }]);
    expect(await refused(flush(owner.b, laptop.id, [], [{ vh: "0".repeat(64), memoryId: made.id, folderId: folder.id, head: made.head, body: made.body, rule: "edit-edit", device: laptop.id, at: new Date().toISOString() }]))).toBe("invalid");
    // More than one flush holds is refused whole.
    const tooMany = Array.from({ length: 201 }, () => ({ id: randomId(), expect: null, put: null }));
    expect(await refused(flush(owner.b, laptop.id, tooMany))).toBe("invalid");
  });

  it("tells a device which version the node holds, and lets the owner discard a kept one", async () => {
    const { owner, laptop, folder } = await two();
    const a = await note(folder, "A", "a");
    const b = await note(folder, "A", "b", a.id);
    await flush(owner.b, laptop.id, [{ id: a.id, expect: null, put: b }], []);
    const missing = randomId();
    expect((await owner.b.api.post<{ versions: Record<string, string | null> }>("direct/versions", { ids: [a.id, missing] })).versions).toEqual({ [a.id]: memoryVersionHash(b), [missing]: null });
    await flush(owner.b, laptop.id, [], [{ vh: memoryVersionHash(a), memoryId: a.id, folderId: folder.id, head: a.head, body: a.body, rule: "edit-edit", device: laptop.id, at: new Date().toISOString() }]);
    expect((await owner.b.api.del<{ deleted: boolean }>(`direct/kept/${memoryVersionHash(a)}`)).deleted).toBe(true);
    expect((await owner.b.api.get<{ kept: unknown[] }>("direct/kept")).kept).toEqual([]);
    // Another vault sees none of it.
    const stranger = await signedUp(h);
    expect((await stranger.b.api.post<{ versions: Record<string, string | null> }>("direct/versions", { ids: [a.id] })).versions).toEqual({ [a.id]: null });
    expect(wallet).toBeTypeOf("function");
  });
});
