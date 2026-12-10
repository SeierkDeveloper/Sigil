// Encrypted rooms between three real vaults on the test server: invites go
// vault to vault, every message is a box the server cannot open, the key
// changes when someone leaves or is removed, the one who went reads nothing
// after, a joiner nothing before, and each member keeps the transcript in
// its own vault.

import { beforeEach, describe, expect, it } from "vitest";
import { formatVaultCode, makeSay, parseEpochBody, roomEntryHash, vaultSigningKey, type SignedRoomEntry } from "@sigil/core";
import { dumpDb, harness, signedUp, type Harness } from "./helpers";
import * as ops from "../src/vault/ops";
import * as rooms from "../src/vault/roomOps";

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

const views = async (o: Owner) => rooms.openRooms(o.b.api, o.vault, o.data.box!, await rooms.listRooms(o.b.api));
const view = async (o: Owner) => (await views(o))[0];
const said = async (o: Owner) => (await view(o)).state!.lines.filter((l) => l.kind === "say").map((l) => l.text);
const tend = (o: Owner) => rooms.tendRooms(o.b.api, o.vault, o.data.box!);
const say = (o: Owner, id: string, text: string) => rooms.say(o.b.api, o.vault, o.data.box!, id, text);

/** Sam opens a room and brings in Robin, then Robin brings in Kim. */
async function three() {
  const [sam, robin, kim] = [await owner(), await owner(), await owner()];
  const id = await rooms.createRoom(sam.b.api, sam.vault, sam.data.box!, { name: "Harbour builders", me: "Samwise" });
  await say(sam, id, "Written before anyone came in: lighthouse");
  await rooms.inviteToRoom(sam.b.api, sam.vault, sam.data.box!, id, { code: robin.code, note: "Come in, we are planning the quay" });
  const invite = await view(robin);
  expect(invite.server.mine).toBe("invited");
  expect(invite.invite).toMatchObject({ room: "Harbour builders", from: "Samwise", note: "Come in, we are planning the quay", size: 1, sign: sam.sign });
  expect(invite.state).toBeNull();
  await rooms.acceptRoom(robin.b.api, robin.vault, robin.data.box!, invite.server, { me: "Robinson" });
  // Only the vault that invited lets Robin in, on its own, with a new epoch.
  expect((await tend(robin)).turned).toBe(0);
  expect((await tend(sam)).turned).toBe(1);
  expect((await tend(sam)).turned).toBe(0);
  await say(robin, id, "Robinson here: breakwater");
  await rooms.inviteToRoom(robin.b.api, robin.vault, robin.data.box!, id, { code: kim.code, note: "" });
  await rooms.acceptRoom(kim.b.api, kim.vault, kim.data.box!, (await view(kim)).server, { me: "Kimberly" });
  // Saying something lets in whoever this vault invited first, so nobody waits for a timer.
  await say(robin, id, "Welcome Kimberly: mooring");
  await say(kim, id, "Thanks both: driftwood");
  return { sam, robin, kim, id };
}

describe("encrypted rooms", () => {
  it("lets three vaults talk, each from the epoch that admitted it, and the server never reads a word", async () => {
    const { sam, robin, kim, id } = await three();
    expect(await said(sam)).toEqual(["Written before anyone came in: lighthouse", "Robinson here: breakwater", "Welcome Kimberly: mooring", "Thanks both: driftwood"]);
    expect(await said(robin)).toEqual(["Robinson here: breakwater", "Welcome Kimberly: mooring", "Thanks both: driftwood"]);
    expect(await said(kim)).toEqual(["Welcome Kimberly: mooring", "Thanks both: driftwood"]);

    const s = (await view(sam)).state!;
    expect(s).toMatchObject({ problem: null, member: true, epoch: 3, name: "Harbour builders", host: sam.sign });
    expect(Object.values(s.names)).toEqual(["Samwise", "Robinson", "Kimberly"]);
    expect((await view(kim)).state!.names[sam.sign]).toBe("Samwise");

    // The server gives a joiner nothing from before its epoch, and nobody outside anything.
    const kimFirst = (await kim.b.api.get<{ entries: SignedRoomEntry[] }>(`rooms/${id}/entries`)).entries[0].entry;
    expect(kimFirst).toMatchObject({ kind: "epoch", epoch: 3, by: robin.sign });
    const eve = await owner();
    await expect(eve.b.api.get(`rooms/${id}/entries`)).rejects.toThrow(/not found/);
    expect(await rooms.listRooms(eve.b.api)).toEqual([]);

    // Nothing the server holds or was sent names a room, a member or a word said. Each word is long enough that ids and ciphertext cannot spell it by chance.
    const stored = dumpDb(h.db).toLowerCase();
    const wire = h.sent.join("\n").toLowerCase();
    for (const word of ["harbour", "samwise", "robinson", "kimberly", "lighthouse", "breakwater", "mooring", "driftwood", "planning the quay"]) {
      expect(stored, word).not.toContain(word);
      expect(wire, word).not.toContain(word);
    }

    // Every member's read log holds the room's steps.
    const steps = (userId: string) => (h.db.prepare("SELECT memory_id FROM read_log WHERE app_id = ? AND user_id = ? AND kind = 'meet' ORDER BY at, rowid").all(id, userId) as { memory_id: string }[]).map((x) => x.memory_id);
    const userOf = (o: Owner) => String((h.db.prepare("SELECT user_id FROM box_keys WHERE public_key = ?").get(o.data.boxPublic!) as { user_id: string }).user_id);
    expect(steps(userOf(sam))).toEqual(["room-opened", "room-said", "room-invited", "room-accepted", "room-joined", "room-said", "room-joined", "room-said", "room-said"]);
    expect(steps(userOf(kim))).toEqual(["room-invited", "room-accepted", "room-joined", "room-said", "room-said"]);
  });

  it("changes the key when a member leaves: the one who left reads nothing after, and keeps what it had", async () => {
    const { sam, robin, kim, id } = await three();
    const kept = await rooms.leaveRoom(kim.b.api, kim.vault, kim.data.box!, id, kim.data);
    expect(kept!.folder.name).toBe("Rooms");
    expect(kept!.memory.title).toBe("Room: Harbour builders");
    expect(kept!.memory.body).toContain("Kimberly: Thanks both: driftwood");
    expect(kept!.memory.body).toContain("Kimberly left");
    expect(kept!.memory.body).not.toContain("lighthouse");

    // Until the key has changed the server takes no message, even one signed and encrypted correctly under the old key.
    const before = await view(robin);
    expect(before.server.stale).toBe(true);
    const robinKey = await vaultSigningKey(robin.vault.raw);
    const old = makeSay(robinKey, { room: id, seq: before.state!.head.seq + 1, prev: before.state!.head.hash, epoch: before.state!.epoch }, before.state!.key!, "under the old key");
    await expect(robin.b.api.post(`rooms/${id}/entries`, old)).rejects.toThrow(/key changes before the next message/);

    // Sam writes: Sam's vault changes the key first, then says it.
    await say(sam, id, "Kimberly is gone: anchorage");
    const s = (await view(sam)).state!;
    expect(s.epoch).toBe(4);
    expect(s.roster.map((m) => m.sign)).toEqual([sam.sign, robin.sign]);
    expect((await said(robin)).at(-1)).toBe("Kimberly is gone: anchorage");

    // Kim: out, and the server hands over nothing past the leave. The new epoch holds no key for Kim's vault.
    const k = await view(kim);
    expect(k.server.mine).toBe("left");
    expect(k.state).toMatchObject({ member: false, problem: null });
    expect(k.state!.lines.at(-1)!.kind).toBe("left");
    const kimEntries = (await kim.b.api.get<{ entries: SignedRoomEntry[] }>(`rooms/${id}/entries`)).entries;
    expect(kimEntries.at(-1)!.entry.kind).toBe("leave");
    await expect(say(kim, id, "still here?")).rejects.toThrow(/not in that room/);
    const epoch4 = h.db.prepare("SELECT body FROM room_entries WHERE room_id = ? AND kind = 'epoch' AND epoch = 4").get(id) as { body: string };
    expect(Object.keys(parseEpochBody((JSON.parse(epoch4.body) as { body: string }).body).wraps)).toEqual([sam.data.boxPublic, robin.data.boxPublic]);

    // The transcript is a memory in Kim's own vault, encrypted like any other, and outlives Kim's place on the list.
    await rooms.removeRoom(kim.b.api, id);
    expect(await rooms.listRooms(kim.b.api)).toEqual([]);
    const again = await ops.loadVault(kim.b.api, kim.vault);
    expect(again.memories.find((m) => m.id === kept!.memory.id)!.body).toContain("Kimberly: Thanks both: driftwood");
    expect(dumpDb(h.db)).not.toContain("driftwood");
  });

  it("keeps each member's transcript up to date in its own vault", async () => {
    const { sam, robin, id } = await three();
    const first = await rooms.keepTranscript(sam.b.api, sam.vault, sam.data, await view(sam));
    expect(first.created).toBe(true);
    expect(first.memory.body).toContain("Samwise: Written before anyone came in: lighthouse");
    expect(first.memory.tags).toEqual(["room"]);
    sam.data = await ops.loadVault(sam.b.api, sam.vault);
    // Nothing new: nothing to do. Then Robin writes, and Sam's open vault brings its copy up to date in the same memory.
    expect((await rooms.tendRooms(sam.b.api, sam.vault, sam.data.box!, sam.data)).kept).toHaveLength(0);
    await say(robin, id, "One more for the record: sandbar");
    const tended = await rooms.tendRooms(sam.b.api, sam.vault, sam.data.box!, sam.data);
    expect(tended.kept).toHaveLength(1);
    expect(tended.kept[0].memory.id).toBe(first.memory.id);
    expect(tended.kept[0].memory.body).toContain("Robinson: One more for the record: sandbar");
    const again = await ops.loadVault(sam.b.api, sam.vault);
    expect(again.memories.filter((m) => m.title === "Room: Harbour builders")).toHaveLength(1);
    expect((await view(sam)).record).toMatchObject({ memoryId: first.memory.id, keptSeq: (await view(sam)).state!.head.seq });
  });

  it("lets only the host remove a member, and closes the room when the host leaves", async () => {
    const { sam, robin, kim, id } = await three();
    await expect(rooms.removeMember(robin.b.api, robin.vault, robin.data.box!, id, kim.sign)).rejects.toThrow(/Only the host/);
    await rooms.removeMember(sam.b.api, sam.vault, sam.data.box!, id, kim.sign);
    await say(robin, id, "Kimberly was removed: jetty");
    const k = await view(kim);
    expect(k.server.mine).toBe("removed");
    expect(k.state).toMatchObject({ member: false, key: null, problem: null });
    expect(k.state!.lines.at(-1)).toMatchObject({ kind: "removed", who: kim.sign });
    expect(k.state!.lines.map((l) => l.text).join()).not.toContain("jetty");

    // A vault that went can be invited again, and then reads only from its new epoch.
    await rooms.inviteToRoom(sam.b.api, sam.vault, sam.data.box!, id, { code: kim.code, note: "" });
    await rooms.acceptRoom(kim.b.api, kim.vault, kim.data.box!, (await view(kim)).server, { me: "Kimberly" });
    await tend(sam);
    await say(kim, id, "Back again: gangway");
    expect(await said(kim)).toEqual(["Back again: gangway"]);

    await rooms.leaveRoom(sam.b.api, sam.vault, sam.data.box!, id);
    const r = await view(robin);
    expect(r.server.state).toBe("closed");
    expect(r.state).toMatchObject({ closed: true, problem: null });
    await expect(say(robin, id, "anyone?")).rejects.toThrow(/closed/);
    // Everyone still reads what they had, and the room goes once all have taken it off their list.
    expect((await said(robin)).at(-1)).toBe("Back again: gangway");
    for (const o of [sam, robin, kim]) await rooms.removeRoom(o.b.api, id);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM rooms").get()).toEqual({ n: 0 });
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM room_entries").get()).toEqual({ n: 0 });
  });

  it("takes only the next link of the chain, signed by the member who sends it", async () => {
    const { sam, robin, kim, id } = await three();
    const v = await view(robin);
    const s = v.state!;
    const robinKey = await vaultSigningKey(robin.vault.raw);
    const next = { room: id, seq: s.head.seq + 1, prev: s.head.hash, epoch: s.epoch };
    const good = makeSay(robinKey, next, s.key!, "the next link");
    // Sent by another member: refused. Signature changed: refused. Not the next link: refused.
    await expect(sam.b.api.post(`rooms/${id}/entries`, good)).rejects.toThrow(/signed by the vault that sends it/);
    await expect(robin.b.api.post(`rooms/${id}/entries`, { ...good, signature: good.signature.replace(/.$/, good.signature.endsWith("A") ? "Q" : "A") })).rejects.toThrow(/signature/);
    await expect(robin.b.api.post(`rooms/${id}/entries`, makeSay(robinKey, { ...next, seq: next.seq + 1, prev: roomEntryHash(good.entry) }, s.key!, "skips one"))).rejects.toThrow(/came first/);
    await expect(robin.b.api.post(`rooms/${id}/entries`, makeSay(robinKey, { ...next, prev: `0x${"0".repeat(64)}` }, s.key!, "wrong link"))).rejects.toThrow(/came first/);
    await robin.b.api.post(`rooms/${id}/entries`, good);
    await expect(robin.b.api.post(`rooms/${id}/entries`, good)).rejects.toThrow(/came first/);
    expect((await said(kim)).at(-1)).toBe("the next link");

    // A server that drops an entry from the middle is caught by every reader.
    h.db.prepare("DELETE FROM room_entries WHERE room_id = ? AND seq = ?").run(id, s.head.seq);
    const bad = await rooms.openRoom(kim.b.api, kim.vault, kim.data.box!, { ...(await view(kim)).server, head: { seq: 0, hash: "" } });
    expect(bad.state!.problem).toMatch(/missing or out of order/);
    // Nothing is written into a room that does not check out, but a member can still leave it.
    await expect(rooms.say(kim.b.api, kim.vault, kim.data.box!, id, "into a broken room")).rejects.toThrow(/does not check out/);
    await rooms.leaveRoom(kim.b.api, kim.vault, kim.data.box!, id);
    expect((await rooms.listRooms(kim.b.api))[0].mine).toBe("left");
  });

  it("refuses an own vault code, a second invite, and an epoch that lets in a vault nobody invited", async () => {
    const [sam, robin, eve] = [await owner(), await owner(), await owner()];
    const id = await rooms.createRoom(sam.b.api, sam.vault, sam.data.box!, { name: "Two", me: "Sam" });
    await expect(rooms.inviteToRoom(sam.b.api, sam.vault, sam.data.box!, id, { code: sam.code, note: "" })).rejects.toThrow(/own vault code/);
    await rooms.inviteToRoom(sam.b.api, sam.vault, sam.data.box!, id, { code: robin.code, note: "" });
    await expect(rooms.inviteToRoom(sam.b.api, sam.vault, sam.data.box!, id, { code: robin.code, note: "" })).rejects.toThrow(/already invited/);
    expect((await view(sam)).server.pending).toEqual([robin.data.boxPublic]);
    // Robin cannot read or write before being let in.
    await expect(robin.b.api.get(`rooms/${id}/entries`)).rejects.toThrow(/not in that room yet/);
    await rooms.declineRoom(robin.b.api, id);
    expect((await tend(sam)).turned).toBe(0);

    // Sam's vault writes an epoch with Eve in the roster; Eve was never invited, so the server does not take it.
    const { makeEpoch } = await import("@sigil/core");
    const s = (await view(sam)).state!;
    const samKey = await vaultSigningKey(sam.vault.raw);
    const made = makeEpoch(samKey, { room: id, seq: 2, prev: s.head.hash, epoch: 2 }, { host: sam.sign, roster: [...s.roster, { box: eve.data.boxPublic!, sign: eve.sign }], info: { name: "Two", names: s.names } });
    await expect(sam.b.api.post(`rooms/${id}/entries`, made.signed)).rejects.toThrow(/nobody else/);
    await expect(rooms.createRoom(sam.b.api, sam.vault, sam.data.box!, { name: "  ", me: "Sam" })).rejects.toThrow(/Give the room a name/);
  });
});
