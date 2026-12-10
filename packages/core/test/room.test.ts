import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  encodeBoxPublicKey,
  makeEpoch,
  makeLeave,
  makeSay,
  newBoxKeyPair,
  openRoomKey,
  openRoomStep,
  parseEpochBody,
  randomBytes,
  readRoom,
  roomEntryHash,
  roomLineText,
  roomPairKey,
  roomTranscript,
  ROOM_MAX_MEMBERS,
  sealRoomStep,
  signRoomEntry,
  signRoomJoin,
  vaultSigningKey,
  verifyRoomEntry,
  verifyRoomJoin,
  type RoomAnswer,
  type RoomInvite,
  type RoomMember,
  type SignedRoomEntry,
} from "../src";

const ROOM = "room-test-0001";

async function vault(name: string) {
  const box = newBoxKeyPair();
  const sign = await vaultSigningKey(randomBytes(32));
  const member: RoomMember = { box: encodeBoxPublicKey(box.publicKey), sign: sign.publicKey };
  return { name, box, sign, member, me: { box, sign: sign.publicKey } };
}
type V = Awaited<ReturnType<typeof vault>>;

/** The chain as a server would hold it: it only appends what it is given. */
class Chain {
  entries: SignedRoomEntry[] = [];
  epoch = 0;
  roster: V[] = [];
  host!: V;
  names: Record<string, string> = {};
  key!: Uint8Array;
  get place() {
    const last = this.entries.at(-1);
    return { room: ROOM, seq: this.entries.length + 1, prev: last ? roomEntryHash(last.entry) : null, epoch: this.epoch, at: new Date(Date.UTC(2026, 11, 10, 9, 0, this.entries.length)).toISOString() };
  }
  rotate(by: V, roster: V[]) {
    for (const v of roster) this.names[v.sign.publicKey] = v.name;
    this.epoch++;
    const made = makeEpoch(by.sign, this.place, { host: this.host.sign.publicKey, roster: roster.map((v) => v.member), info: { name: "Builders", names: this.names } });
    this.entries.push(made.signed);
    this.roster = roster;
    this.key = made.key;
  }
  open(host: V) {
    this.host = host;
    this.rotate(host, [host]);
  }
  say(by: V, text: string) {
    this.entries.push(makeSay(by.sign, this.place, this.key, text));
  }
  leave(by: V) {
    this.entries.push(makeLeave(by.sign, this.place));
  }
}

async function three() {
  const [sam, robin, kim] = [await vault("Sam"), await vault("Robin"), await vault("Kim")];
  const c = new Chain();
  c.open(sam);
  c.say(sam, "Before anyone else is here");
  c.rotate(sam, [sam, robin]); // entry 3
  c.say(robin, "Hello Sam");
  c.rotate(robin, [sam, robin, kim]); // entry 5
  c.say(kim, "Hello both");
  return { sam, robin, kim, c };
}

describe("an encrypted room", () => {
  it("is read by every member from the epoch that admits them, and never before", async () => {
    const { sam, robin, kim, c } = await three();
    const s = readRoom(ROOM, c.entries, sam.me, sam.sign.publicKey);
    expect(s.problem).toBeNull();
    expect(s).toMatchObject({ member: true, epoch: 3, name: "Builders", host: sam.sign.publicKey, head: { seq: 6 } });
    expect(s.lines.map((l) => roomLineText(s, l, sam.sign.publicKey))).toEqual([
      "You opened the room",
      "You: Before anyone else is here",
      "Robin joined, let in by you",
      "Robin: Hello Sam",
      "Kim joined, let in by Robin",
      "Kim: Hello both",
    ]);

    // Robin reads from the epoch that admits Robin, anchored on Sam's key from the invite.
    const r = readRoom(ROOM, c.entries.slice(2), robin.me, sam.sign.publicKey);
    expect(r.problem).toBeNull();
    expect(r.lines.filter((l) => l.kind === "say").map((l) => l.text)).toEqual(["Hello Sam", "Hello both"]);
    // Handed the earlier entries too, Robin still cannot open them: the first epoch holds no key for Robin.
    expect(readRoom(ROOM, c.entries, robin.me, sam.sign.publicKey).problem).toMatch(/does not admit this vault/);
    expect(() => openRoomKey(robin.box, ROOM, 1, parseEpochBody(c.entries[0].entry.body))).toThrow(/no key for this vault/);

    // Kim was let in by Robin, and reads only what came after.
    const k = readRoom(ROOM, c.entries.slice(4), kim.me, robin.sign.publicKey);
    expect(k.problem).toBeNull();
    expect(k.lines.map((l) => l.kind)).toEqual(["joined", "say"]);
    expect(k.names[sam.sign.publicKey]).toBe("Sam");
    // The wrong anchor (someone other than the vault that invited) is refused.
    expect(readRoom(ROOM, c.entries.slice(4), kim.me, sam.sign.publicKey).problem).toMatch(/not written by the vault that invited/);
  });

  it("rotates the key when a member leaves, and the one who left reads nothing after", async () => {
    const { sam, robin, kim, c } = await three();
    const before = c.key;
    c.leave(kim); // 7
    c.rotate(robin, [sam, robin]); // 8
    c.say(sam, "Only two of us now");

    const s = readRoom(ROOM, c.entries, sam.me, sam.sign.publicKey);
    expect(s.problem).toBeNull();
    expect(s.epoch).toBe(4);
    expect(s.roster.map((m) => m.sign)).toEqual([sam.sign.publicKey, robin.sign.publicKey]);
    expect(s.lines.at(-1)).toMatchObject({ kind: "say", text: "Only two of us now" });
    expect(s.names[kim.sign.publicKey]).toBe("Kim");

    // Kim's reading stops at the leave, whatever the server hands over.
    const k = readRoom(ROOM, c.entries.slice(4), kim.me, robin.sign.publicKey);
    expect(k).toMatchObject({ member: false, problem: null, head: { seq: 7 } });
    expect(k.lines.map((l) => l.text).join()).not.toContain("Only two");
    // The new epoch holds no key for Kim, and the old key does not open the new message.
    const epoch4 = parseEpochBody(c.entries[7].entry.body);
    expect(Object.keys(epoch4.wraps)).toEqual([sam.member.box, robin.member.box]);
    expect(() => openRoomKey(kim.box, ROOM, 4, epoch4)).toThrow();
    expect(c.key).not.toEqual(before);
    // A message under the old key in the new epoch is refused by every reader.
    const stale = makeSay(robin.sign, { room: ROOM, seq: 10, prev: roomEntryHash(c.entries[8].entry), epoch: 4 }, before, "under the old key");
    expect(readRoom(ROOM, [...c.entries, stale], sam.me, sam.sign.publicKey).problem).toMatch(/does not open under the room key/);
  });

  it("lets the host remove a member, and nobody else", async () => {
    const { sam, robin, kim, c } = await three();
    const keep = [...c.entries];
    c.rotate(sam, [sam, robin]); // the host drops Kim
    const s = readRoom(ROOM, c.entries, sam.me, sam.sign.publicKey);
    expect(s.problem).toBeNull();
    expect(s.lines.at(-1)).toMatchObject({ kind: "removed", who: kim.sign.publicKey });
    const k = readRoom(ROOM, c.entries.slice(4), kim.me, robin.sign.publicKey);
    expect(k).toMatchObject({ member: false, key: null, problem: null });
    expect(roomLineText(k, k.lines.at(-1)!, kim.sign.publicKey)).toBe("You were removed by the host");

    // Robin is not the host: an epoch from Robin that drops Kim, who did not leave, does not hold.
    const c2 = Object.assign(new Chain(), { ...c, entries: keep, epoch: 3, roster: [sam, robin, kim] });
    c2.rotate(robin, [sam, robin]);
    expect(readRoom(ROOM, c2.entries, sam.me, sam.sign.publicKey).problem).toMatch(/only the host may/);
  });

  it("closes when the host leaves", async () => {
    const { sam, robin, c } = await three();
    c.leave(sam);
    const r = readRoom(ROOM, c.entries.slice(2), robin.me, sam.sign.publicKey);
    expect(r).toMatchObject({ closed: true, problem: null });
    expect(r.lines.at(-1)!.kind).toBe("closed");
    c.say(robin, "Anyone?");
    expect(readRoom(ROOM, c.entries.slice(2), robin.me, sam.sign.publicKey).problem).toMatch(/after the room closed/);
  });

  it("catches an entry left out, moved, changed or written in another's name", async () => {
    const { sam, robin, c } = await three();
    const read = (entries: SignedRoomEntry[]) => readRoom(ROOM, entries, sam.me, sam.sign.publicKey).problem;
    expect(read(c.entries)).toBeNull();
    // Left out of the middle.
    expect(read(c.entries.filter((_, i) => i !== 3))).toMatch(/missing or out of order/);
    // Two entries swapped.
    const swapped = [...c.entries];
    [swapped[3], swapped[5]] = [swapped[5], swapped[3]];
    expect(read(swapped)).toMatch(/missing or out of order/);
    // One byte of a message changed.
    const changed = c.entries.map((e, i) => (i === 3 ? { ...e, entry: { ...e.entry, at: "2026-12-10T09:59:59.000Z" } } : e));
    expect(read(changed)).toMatch(/not signed by the member it names|missing or out of order/);
    // The server writes an entry in Robin's name without Robin's key.
    const last = c.entries.at(-1)!;
    const fake = { entry: { ...last.entry, seq: 7, prev: roomEntryHash(last.entry), by: robin.sign.publicKey }, signature: last.signature };
    expect(verifyRoomEntry(fake)).toBe(false);
    expect(read([...c.entries, fake])).toMatch(/not signed by the member it names/);
    // An outsider with a key of its own signs a well-formed message: not a member.
    const eve = await vault("Eve");
    const out = makeSay(eve.sign, { room: ROOM, seq: 7, prev: roomEntryHash(last.entry), epoch: 3 }, c.key, "hello");
    expect(read([...c.entries, out])).toMatch(/not written by a member/);
    // The same entry signed for another room does not pass here.
    const other = signRoomEntry(sam.sign, { ...c.entries[1].entry, room: "another-room-01" });
    expect(readRoom(ROOM, [c.entries[0], other], sam.me, sam.sign.publicKey).problem).toMatch(/another room/);
  });

  it("refuses an epoch that changes the host, a member's keys, or keeps one who left", async () => {
    const { sam, robin, kim, c } = await three();
    const read = (entries: SignedRoomEntry[]) => readRoom(ROOM, entries, sam.me, sam.sign.publicKey).problem;
    const place = c.place;
    const info = { name: "Builders", names: c.names };
    const roster = [sam.member, robin.member, kim.member];
    const newHost = makeEpoch(robin.sign, { ...place, epoch: 4 }, { host: robin.sign.publicKey, roster, info });
    expect(read([...c.entries, newHost.signed])).toMatch(/not a new epoch written by a member/);
    const eve = await vault("Eve");
    const swapped = makeEpoch(robin.sign, { ...place, epoch: 4 }, { host: sam.sign.publicKey, roster: [sam.member, robin.member, { box: eve.member.box, sign: kim.member.sign }], info });
    expect(read([...c.entries, swapped.signed])).toMatch(/changes a member's keys/);
    c.leave(kim);
    const kept = makeEpoch(robin.sign, { ...c.place, epoch: 4 }, { host: sam.sign.publicKey, roster, info });
    expect(read([...c.entries, kept.signed])).toMatch(/keeps one who left/);
    // Nobody renames another member later: the name stays as it was when they came in.
    c.names[robin.sign.publicKey] = "Not Robin";
    c.rotate(sam, [sam, robin]);
    expect(readRoom(ROOM, c.entries, sam.me, sam.sign.publicKey).names[robin.sign.publicKey]).toBe("Robin");
  });

  it("holds at most the members a room may hold, each once", async () => {
    const sam = await vault("Sam");
    const many = await Promise.all(Array.from({ length: ROOM_MAX_MEMBERS + 1 }, (_, i) => vault(`M${i}`)));
    const place = { room: ROOM, seq: 1, prev: null, epoch: 1 };
    expect(() => makeEpoch(sam.sign, place, { host: sam.sign.publicKey, roster: many.map((v) => v.member), info: { name: "x", names: {} } })).toThrow(/1 to 12 members/);
    expect(() => makeEpoch(sam.sign, place, { host: sam.sign.publicKey, roster: [sam.member, sam.member], info: { name: "x", names: {} } })).toThrow(/each member once/);
    const ok = makeEpoch(sam.sign, place, { host: sam.sign.publicKey, roster: [sam.member], info: { name: "x", names: {} } });
    expect(() => parseEpochBody(ok.signed.entry.body.replace('"host"', ' "host"'))).toThrow(/signed form/);
    expect(canonicalJson(parseEpochBody(ok.signed.entry.body))).toBe(ok.signed.entry.body);
  });

  it("carries an invite and its answer between two vaults only, and binds the joiner's signing key", async () => {
    const [sam, robin, eve] = [await vault("Sam"), await vault("Robin"), await vault("Eve")];
    const k1 = roomPairKey(sam.box, robin.member.box, ROOM);
    const k2 = roomPairKey(robin.box, sam.member.box, ROOM);
    expect(k1).toEqual(k2);
    const invite: RoomInvite = { v: 1, room: "Builders", from: "Sam", sign: sam.sign.publicKey, note: "Come in", size: 1 };
    const sealed = sealRoomStep(k1, ROOM, "invite", invite);
    expect(sealed).not.toContain("Builders");
    expect(openRoomStep<RoomInvite>(k2, ROOM, "invite", sealed)).toEqual(invite);
    expect(() => openRoomStep(roomPairKey(eve.box, sam.member.box, ROOM), ROOM, "invite", sealed)).toThrow();
    expect(() => openRoomStep(k2, ROOM, "answer", sealed)).toThrow();
    expect(() => openRoomStep(roomPairKey(robin.box, sam.member.box, "another-room-01"), "another-room-01", "invite", sealed)).toThrow();

    const answer: RoomAnswer = { v: 1, name: "Robin", sign: robin.sign.publicKey, proof: signRoomJoin(robin.sign, ROOM, robin.member.box) };
    const back = openRoomStep<RoomAnswer>(k1, ROOM, "answer", sealRoomStep(k2, ROOM, "answer", answer));
    expect(verifyRoomJoin(back.sign, ROOM, robin.member.box, back.proof)).toBe(true);
    // A signing key cannot be claimed for another box key or another room.
    expect(verifyRoomJoin(back.sign, ROOM, eve.member.box, back.proof)).toBe(false);
    expect(verifyRoomJoin(back.sign, "another-room-01", robin.member.box, back.proof)).toBe(false);
    expect(verifyRoomJoin(eve.sign.publicKey, ROOM, robin.member.box, back.proof)).toBe(false);
  });

  it("gives each member a transcript of what it could read, with the chain's head", async () => {
    const { sam, robin, kim, c } = await three();
    c.leave(kim);
    c.rotate(sam, [sam, robin]);
    c.say(robin, "Kim is gone");
    const s = readRoom(ROOM, c.entries, sam.me, sam.sign.publicKey);
    const t = roomTranscript(s, sam.sign.publicKey);
    expect(t.title).toBe("Room: Builders");
    expect(t.body).toContain("Members: Sam (you), Robin, Kim");
    expect(t.body).toContain("2026-12-10 09:00  Sam opened the room");
    expect(t.body).toContain("Kim left");
    expect(t.body).toContain("Robin: Kim is gone");
    expect(t.body).toContain(`Signed chain: up to entry 9, head ${s.head.hash}`);
    const k = roomTranscript(readRoom(ROOM, c.entries.slice(4), kim.me, robin.sign.publicKey), kim.sign.publicKey);
    expect(k.body).toContain("Kim: Hello both");
    expect(k.body).not.toContain("Before anyone else");
    expect(k.body).not.toContain("Kim is gone");
  });
});
