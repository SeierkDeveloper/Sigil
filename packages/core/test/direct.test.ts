import { describe, expect, it } from "vitest";
import {
  checkDirectOp,
  checkDirectSdp,
  compareClock,
  DIRECT_LIMITS,
  directCodeUrl,
  DirectError,
  directIdentityFromSeed,
  directIntroKey,
  DirectMeter,
  directTextHash,
  directTextKey,
  directTranscript,
  encryptJson,
  fingerprintsMatch,
  framesForOp,
  introHash,
  localDelete,
  localPut,
  memoryVersionHash,
  mergeNode,
  mergeOp,
  mergeRoster,
  newDirectIdentity,
  newVaultKey,
  openDirectDevice,
  openDirectIntro,
  parseDirectCode,
  parseDirectFrame,
  PartBuffer,
  randomId,
  sdpFingerprints,
  sealDirectDevice,
  sealDirectIntro,
  signHello,
  tickClock,
  vaultCryptoKey,
  verifyHello,
  waitsForNode,
  witnessClock,
  type DirectIdentity,
  type DirectMemoryState,
  type DirectOp,
  type DirectRoster,
  type StoredChange,
} from "../src/index";

const print = (n: number) => Array.from({ length: 32 }, (_, i) => ((i * 7 + n) % 256).toString(16).padStart(2, "0").toUpperCase()).join(":");

function sdp(n = 1, extra = ""): string {
  return [
    "v=0",
    "o=- 4611731400430051336 2 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    "a=group:BUNDLE 0",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
    "c=IN IP4 0.0.0.0",
    "a=candidate:1 1 udp 2113937151 6f1c2a3b-0d4e-4f5a-8b6c-7d8e9f0a1b2c.local 54400 typ host generation 0",
    "a=ice-ufrag:Zq1x",
    "a=ice-pwd:w9c7Jm2QbT4nR8sV1yK6hD3f",
    `a=fingerprint:sha-256 ${print(n)}`,
    "a=setup:actpass",
    "a=mid:0",
    "a=sctp-port:5000",
    extra,
    "",
  ]
    .filter((l, i, all) => l !== "" || i === all.length - 1)
    .join("\r\n");
}

async function vault() {
  const raw = newVaultKey();
  return { raw, key: await vaultCryptoKey(raw), intro: await directIntroKey(raw), text: await directTextKey(raw) };
}

function rosterOf(...ids: DirectIdentity[]): DirectRoster {
  return { devices: new Map(ids.map((d) => [d.id, d.publicKey])), removed: new Set() };
}

async function stored(id: string, folderId: string, n: number): Promise<StoredChange> {
  const key = await vaultCryptoKey(newVaultKey());
  return { id, folderId, head: await encryptJson(key, { title: `t${n}` }, "h"), body: await encryptJson(key, { body: `b${n}` }, "b") };
}

describe("direct sync: the device list", () => {
  it("seals a device entry with the vault key, so another vault's key or a changed entry does not open", async () => {
    const v = await vault();
    const laptop = newDirectIdentity();
    const entry = await sealDirectDevice(v.key, laptop, "  Laptop, Chrome  ");
    expect(await openDirectDevice(v.key, entry)).toEqual({ name: "Laptop, Chrome" });
    expect(JSON.stringify(entry)).not.toContain("Laptop");

    const other = await vault();
    await expect(openDirectDevice(other.key, entry)).rejects.toThrow();
    // The node swaps the key under the same id: the seal no longer fits.
    await expect(openDirectDevice(v.key, { ...entry, publicKey: newDirectIdentity().publicKey })).rejects.toThrow();
    await expect(openDirectDevice(v.key, { ...entry, id: randomId() })).rejects.toThrow();
  });

  it("derives the same identity from the same seed", () => {
    const a = newDirectIdentity();
    expect(directIdentityFromSeed(a.id, a.seed).publicKey).toBe(a.publicKey);
    expect(() => directIdentityFromSeed(a.id, new Uint8Array(8))).toThrow();
  });

  it("never takes a removal back, and never lets a key change under an id", () => {
    const a = newDirectIdentity();
    const b = newDirectIdentity();
    let roster: DirectRoster = { devices: new Map(), removed: new Set() };
    roster = mergeRoster(roster, [
      { id: a.id, publicKey: a.publicKey, removed: false },
      { id: b.id, publicKey: b.publicKey, removed: false },
    ]);
    expect([...roster.devices.keys()].sort()).toEqual([a.id, b.id].sort());

    roster = mergeRoster(roster, [
      { id: a.id, publicKey: a.publicKey, removed: false },
      { id: b.id, publicKey: b.publicKey, removed: true },
    ]);
    expect(roster.devices.has(b.id)).toBe(false);
    expect(roster.removed.has(b.id)).toBe(true);

    // A node that lists the removed device as allowed again is not believed.
    roster = mergeRoster(roster, [
      { id: a.id, publicKey: a.publicKey, removed: false },
      { id: b.id, publicKey: b.publicKey, removed: false },
    ]);
    expect(roster.devices.has(b.id)).toBe(false);

    // A node that swaps a key under a known id is not believed either.
    const swapped = mergeRoster(roster, [{ id: a.id, publicKey: newDirectIdentity().publicKey, removed: false }]);
    expect(swapped.devices.get(a.id)).toBe(a.publicKey);
  });
});

describe("direct sync: the introduction", () => {
  it("reads the fingerprints of a session description and accepts only one data channel with the device's own addresses", () => {
    expect(sdpFingerprints(sdp(3))).toEqual([`sha-256 ${print(3)}`]);
    expect(checkDirectSdp(sdp(3))).toEqual([`sha-256 ${print(3)}`]);
    expect(() => checkDirectSdp(sdp(1, "a=candidate:2 1 udp 1677729535 203.0.113.9 61000 typ srflx raddr 0.0.0.0 rport 0"))).toThrow(/same network/);
    expect(() => checkDirectSdp(sdp(1, "a=candidate:3 1 udp 33562367 198.51.100.4 3478 typ relay raddr 0.0.0.0 rport 0"))).toThrow(DirectError);
    expect(() => checkDirectSdp(sdp(1).replace("m=application", "m=audio"))).toThrow(DirectError);
    expect(() => checkDirectSdp(`${sdp(1)}m=video 9 UDP/TLS/RTP/SAVPF 96\r\n`)).toThrow(DirectError);
    expect(() => checkDirectSdp(sdp(1).replace(/a=fingerprint[^\r]+\r\n/, ""))).toThrow(DirectError);
    expect(() => checkDirectSdp(sdp(1).replace("sha-256", "sha-1"))).toThrow(DirectError);
    expect(() => checkDirectSdp(`${sdp(1)}${"a=x:".padEnd(DIRECT_LIMITS.sdpBytes, "y")}\r\n`)).toThrow(DirectError);
    expect(() => checkDirectSdp(sdp(1).replace("s=-", "s=\u0000"))).toThrow(DirectError);
  });

  it("carries an offer and its answer between two devices of one vault", async () => {
    const v = await vault();
    const laptop = newDirectIdentity();
    const phone = newDirectIdentity();
    const roster = rosterOf(laptop, phone);
    const session = randomId();

    const offer = sealDirectIntro(v.intro, laptop, { kind: "offer", to: phone.id, session, re: null, sdp: sdp(1) });
    expect(offer.length).toBeLessThan(DIRECT_LIMITS.introBytes);
    // Sealed: nothing of the session description is readable by whoever carries it.
    for (const word of ["fingerprint", "candidate", "ice-pwd", laptop.id, phone.id]) expect(offer).not.toContain(word);

    const opened = openDirectIntro(v.intro, offer, { roster, me: phone.id, expect: "offer" });
    expect(opened).toMatchObject({ kind: "offer", from: laptop.id, to: phone.id, session, fingerprints: [`sha-256 ${print(1)}`] });
    expect(fingerprintsMatch(opened, sdp(1))).toBe(true);
    expect(fingerprintsMatch(opened, sdp(2))).toBe(false);

    const answer = sealDirectIntro(v.intro, phone, { kind: "answer", to: laptop.id, session, re: introHash(offer), sdp: sdp(2) });
    const back = openDirectIntro(v.intro, answer, { roster, me: laptop.id, expect: "answer", offer: { sealed: offer, session, to: phone.id } });
    expect(back).toMatchObject({ kind: "answer", from: phone.id, to: laptop.id, re: introHash(offer) });

    // Both sign the same transcript, each in its own role.
    const transcript = directTranscript(offer, answer);
    const fromLaptop = signHello(laptop, transcript, "offer");
    const fromPhone = signHello(phone, transcript, "answer");
    expect(verifyHello(roster, laptop.id, transcript, "offer", fromLaptop)).toBe(true);
    expect(verifyHello(roster, phone.id, transcript, "answer", fromPhone)).toBe(true);
    // A hello sent back as the other role, by another device, or for another connection is refused.
    expect(verifyHello(roster, laptop.id, transcript, "answer", fromLaptop)).toBe(false);
    expect(verifyHello(roster, phone.id, transcript, "offer", fromLaptop)).toBe(false);
    expect(verifyHello(roster, laptop.id, directTranscript(offer, `${answer}x`), "offer", fromLaptop)).toBe(false);
    expect(verifyHello({ ...roster, removed: new Set([laptop.id]) }, laptop.id, transcript, "offer", fromLaptop)).toBe(false);
  });

  it("refuses what a node or a person in the middle can do to an introduction", async () => {
    const v = await vault();
    const laptop = newDirectIdentity();
    const phone = newDirectIdentity();
    const tablet = newDirectIdentity();
    const roster = rosterOf(laptop, phone, tablet);
    const session = randomId();
    const offer = sealDirectIntro(v.intro, laptop, { kind: "offer", to: phone.id, session, re: null, sdp: sdp(1) });
    const open = (sealed: string, o: Partial<Parameters<typeof openDirectIntro>[2]> = {}) => openDirectIntro(v.intro, sealed, { roster, me: phone.id, expect: "offer", ...o });
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (err) {
        return (err as DirectError).code;
      }
      return "none";
    };

    // Changed in transit: one character of the ciphertext.
    const i = offer.length - 10;
    const changed = `${offer.slice(0, i)}${offer[i] === "A" ? "B" : "A"}${offer.slice(i + 1)}`;
    expect(code(() => open(changed))).toBe("seal");
    // Made with another vault's key: the node tries its own introduction.
    const other = await vault();
    expect(code(() => open(sealDirectIntro(other.intro, laptop, { kind: "offer", to: phone.id, session, re: null, sdp: sdp(1) })))).toBe("seal");
    // Not an introduction at all, or far too large.
    expect(code(() => open("hello"))).toBe("form");
    expect(code(() => open(`d1.${"A".repeat(32)}.${"A".repeat(DIRECT_LIMITS.introBytes)}`))).toBe("too_large");
    // Passed to a device it was not made for.
    expect(code(() => open(offer, { me: tablet.id }))).toBe("not_for_me");
    // Sent back to the device that made it.
    expect(code(() => open(offer, { me: laptop.id }))).toBe("self");
    // An offer where an answer is expected, and the other way round.
    expect(code(() => openDirectIntro(v.intro, offer, { roster, me: phone.id, expect: "answer", offer: { sealed: offer, session, to: phone.id } }))).toBe("wrong_kind");

    // A device that holds the vault key but is not on the list.
    const stranger = newDirectIdentity();
    expect(code(() => open(sealDirectIntro(v.intro, stranger, { kind: "offer", to: phone.id, session, re: null, sdp: sdp(1) })))).toBe("unknown_device");
    // A device on the list that was removed.
    expect(code(() => open(offer, { roster: { devices: roster.devices, removed: new Set([laptop.id]) } }))).toBe("removed");
    // A device that holds the vault key and names itself as another device: the signature is not that device's.
    const forged = sealDirectIntro(v.intro, { ...stranger, id: laptop.id }, { kind: "offer", to: phone.id, session, re: null, sdp: sdp(1) });
    expect(code(() => open(forged))).toBe("signature");
  });

  it("ties an answer to the one offer it answers, so an old answer cannot be played again", async () => {
    const v = await vault();
    const laptop = newDirectIdentity();
    const phone = newDirectIdentity();
    const tablet = newDirectIdentity();
    const roster = rosterOf(laptop, phone, tablet);
    const first = { session: randomId(), sealed: "" };
    first.sealed = sealDirectIntro(v.intro, laptop, { kind: "offer", to: phone.id, session: first.session, re: null, sdp: sdp(1) });
    const oldAnswer = sealDirectIntro(v.intro, phone, { kind: "answer", to: laptop.id, session: first.session, re: introHash(first.sealed), sdp: sdp(2) });

    const second = { session: randomId(), sealed: "" };
    second.sealed = sealDirectIntro(v.intro, laptop, { kind: "offer", to: phone.id, session: second.session, re: null, sdp: sdp(3) });
    const open = (answer: string, offer: { sealed: string; session: string; to: string | null }) => openDirectIntro(v.intro, answer, { roster, me: laptop.id, expect: "answer", offer });

    expect(() => open(oldAnswer, { ...second, to: phone.id })).toThrow(/another code/);
    // The same session number with another offer text is refused too.
    expect(() => open(oldAnswer, { sealed: second.sealed, session: first.session, to: phone.id })).toThrow(/another code/);
    // An answer from a device the offer was not for.
    const wrongDevice = sealDirectIntro(v.intro, tablet, { kind: "answer", to: laptop.id, session: second.session, re: introHash(second.sealed), sdp: sdp(4) });
    expect(() => open(wrongDevice, { ...second, to: phone.id })).toThrow(DirectError);
    // An answer without the offer it answers.
    expect(() => openDirectIntro(v.intro, oldAnswer, { roster, me: laptop.id, expect: "answer" })).toThrow(DirectError);
    expect(open(oldAnswer, { ...first, to: phone.id }).from).toBe(phone.id);
  });

  it("makes a code for the screen that any device of the vault can answer, and reads it back from a link or pasted text", async () => {
    const v = await vault();
    const laptop = newDirectIdentity();
    const phone = newDirectIdentity();
    const roster = rosterOf(laptop, phone);
    const session = randomId();
    const offer = sealDirectIntro(v.intro, laptop, { kind: "offer", to: null, session, re: null, sdp: sdp(1) });
    const url = directCodeUrl("https://example.test/", "offer", offer);
    expect(url.startsWith("https://example.test/vault/direct#o.d1.")).toBe(true);
    expect(parseDirectCode(url)).toEqual({ kind: "offer", sealed: offer });
    expect(parseDirectCode(`  o.${offer}\n`)).toEqual({ kind: "offer", sealed: offer });
    expect(() => parseDirectCode("https://example.test/vault/pair#abc.def")).toThrow(DirectError);
    expect(() => parseDirectCode(`o.${"x".repeat(DIRECT_LIMITS.introBytes * 2)}`)).toThrow(DirectError);

    expect(openDirectIntro(v.intro, offer, { roster, me: phone.id, expect: "offer" }).to).toBeNull();
    const answer = sealDirectIntro(v.intro, phone, { kind: "answer", to: laptop.id, session, re: introHash(offer), sdp: sdp(2) });
    expect(parseDirectCode(directCodeUrl("https://example.test", "answer", answer)).kind).toBe("answer");
    expect(openDirectIntro(v.intro, answer, { roster, me: laptop.id, expect: "answer", offer: { sealed: offer, session, to: null } }).from).toBe(phone.id);
    // The code is small enough for a QR code a phone can read.
    expect(url.length).toBeLessThan(1400);
  });
});

describe("direct sync: clocks", () => {
  it("never gives a clock earlier than the last, and orders the same on every device", () => {
    const a = tickClock(null, 1000);
    expect(a).toEqual({ t: 1000, c: 0 });
    expect(tickClock(a, 1000)).toEqual({ t: 1000, c: 1 });
    // The device's own clock went back: changes still go forward.
    expect(tickClock({ t: 5000, c: 2 }, 1000)).toEqual({ t: 5000, c: 3 });
    expect(tickClock(a, 2000)).toEqual({ t: 2000, c: 0 });
    expect(compareClock({ t: 1, c: 0 }, "b", { t: 2, c: 0 }, "a")).toBe(-1);
    expect(compareClock({ t: 2, c: 1 }, "a", { t: 2, c: 0 }, "b")).toBe(1);
    expect(compareClock({ t: 2, c: 0 }, "a", { t: 2, c: 0 }, "b")).toBe(-1);
    expect(compareClock({ t: 2, c: 0 }, "a", { t: 2, c: 0 }, "a")).toBe(0);
  });

  it("follows another device's clock, but not far past its own time", () => {
    expect(witnessClock({ t: 100, c: 0 }, { t: 200, c: 3 }, 150)).toEqual({ t: 200, c: 3 });
    expect(witnessClock({ t: 300, c: 0 }, { t: 200, c: 3 }, 150)).toEqual({ t: 300, c: 0 });
    // A device whose clock is a year ahead does not pull this one along.
    const now = 1_700_000_000_000;
    const farAhead = { t: now + 365 * 86400_000, c: 0 };
    expect(witnessClock({ t: now, c: 0 }, farAhead, now)).toEqual({ t: now + DIRECT_LIMITS.clockAheadMs, c: 0 });
  });
});

describe("direct sync: a change", () => {
  it("is checked whole before anything is done with it", async () => {
    const s = await stored("mem-00000001", "fold-0000001", 1);
    const { op } = localPut(undefined, { device: "dev-0000000a", clock: { t: 10, c: 0 }, stored: s, text: "a".repeat(32) });
    expect(checkDirectOp(JSON.parse(JSON.stringify(op)))).toEqual(op);
    const bad = (change: Partial<DirectOp> | ((o: DirectOp) => void)) => {
      const copy = JSON.parse(JSON.stringify(op)) as DirectOp;
      if (typeof change === "function") change(copy);
      else Object.assign(copy, change);
      return () => checkDirectOp(copy);
    };
    // The version must be the hash of what is carried: an old version cannot be given a new name.
    expect(bad({ vh: "0".repeat(64) })).toThrow(/hash of what it carries/);
    expect(bad((o) => void (o.stored!.body = `${o.stored!.body}A`))).toThrow(DirectError);
    expect(bad((o) => void (o.stored!.folderId = "fold-0000002"))).toThrow(/do not match/);
    expect(bad((o) => void (o.stored!.id = "mem-00000002"))).toThrow(DirectError);
    expect(bad((o) => void (o.stored!.head = "not an envelope"))).toThrow(/ciphertext/);
    expect(bad({ memory: "../../etc" })).toThrow(DirectError);
    expect(bad({ clock: { t: -1, c: 0 } })).toThrow(/clock/);
    expect(bad({ clock: { t: Number.MAX_VALUE, c: 0 } })).toThrow(/clock/);
    expect(bad({ base: Array.from({ length: DIRECT_LIMITS.lineage + 1 }, (_, i) => String(i).padStart(64, "0")) })).toThrow(/names/);
    expect(bad({ base: [op.vh] })).toThrow(/itself/);
    expect(bad({ kind: "merge" as never })).toThrow(DirectError);
    expect(bad({ v: 2 as never })).toThrow(DirectError);
    expect(() => checkDirectOp(null)).toThrow(DirectError);
    expect(() => checkDirectOp("op")).toThrow(DirectError);

    const del = localDelete(undefined, { device: "dev-0000000a", clock: { t: 11, c: 0 }, memory: "mem-00000001" }).op;
    expect(checkDirectOp(JSON.parse(JSON.stringify(del)))).toEqual(del);
    expect(() => checkDirectOp({ ...del, stored: s })).toThrow(/carries nothing/);
    expect(() => checkDirectOp({ ...del, vh: "del:someother-id" })).toThrow(DirectError);
  });

  it("tells the same text from a changed one without showing either", async () => {
    const v = await vault();
    const m = { title: "Boat keys", body: "In the blue tin.", tags: ["home"] };
    const same = directTextHash(v.text, { ...m });
    expect(same).toMatch(/^[0-9a-f]{32}$/);
    expect(directTextHash(v.text, { ...m })).toBe(same);
    expect(directTextHash(v.text, { ...m, body: "In the red tin." })).not.toBe(same);
    expect(directTextHash(v.text, { ...m, tags: [] })).not.toBe(same);
    expect(directTextHash((await vault()).text, m)).not.toBe(same);
  });
});

// ---------------------------------------------------------------- the rules

/** A device as the rules see it: one memory, the versions that did not win, and what it would save again. */
class Replica {
  state: DirectMemoryState | undefined;
  stored: StoredChange | null = null;
  kept: string[] = [];
  clock: { t: number; c: number } | null = null;
  out: DirectOp[] = [];
  constructor(
    public id: string,
    private now: () => number,
  ) {}

  async save(memory: string, folder: string, text: string, n: number): Promise<DirectOp> {
    this.clock = tickClock(this.clock, this.now());
    const s = await stored(memory, folder, n);
    const r = localPut(this.state, { device: this.id, clock: this.clock, stored: s, text });
    this.state = r.state;
    this.stored = s;
    this.out.push(r.op);
    return r.op;
  }

  remove(memory: string): DirectOp {
    this.clock = tickClock(this.clock, this.now());
    const r = localDelete(this.state, { device: this.id, clock: this.clock, memory });
    this.state = r.state;
    this.stored = null;
    this.out.push(r.op);
    return r.op;
  }

  async receive(op: DirectOp): Promise<void> {
    this.clock = witnessClock(this.clock, op.clock, this.now());
    const r = mergeOp(this.state, op);
    const mine = this.state;
    this.state = r.state;
    if (r.action === "ignore") return;
    if (r.action === "take") {
      this.stored = op.stored;
      return;
    }
    if (r.keep === "ours" && mine?.vh) this.kept.push(mine.vh);
    if (r.keep === "theirs") this.kept.push(op.vh);
    const text = r.winner === "theirs" ? op.text : (mine?.text ?? null);
    if (r.winner === "theirs") this.stored = op.stored;
    // The text that stays is saved again in the folder the other device moved it to.
    if (r.moveTo && text) await this.save(op.memory, r.moveTo, text, 900 + this.out.length);
  }
}

function pair(skewB = 0) {
  let t = 1_700_000_000_000;
  const tick = () => (t += 1000);
  const a = new Replica("dev-aaaaaaaa", () => tick());
  const b = new Replica("dev-bbbbbbbb", () => tick() + skewB);
  return { a, b };
}

async function settle(a: Replica, b: Replica): Promise<void> {
  // Each sends the other everything it has made, until neither has anything new.
  for (let round = 0; round < 6; round++) {
    const fromA = a.out.splice(0);
    const fromB = b.out.splice(0);
    if (!fromA.length && !fromB.length) return;
    for (const op of fromA) await b.receive(op);
    for (const op of fromB) await a.receive(op);
  }
  throw new Error("The two devices never settled.");
}

const M = "mem-00000001";

describe("direct sync: the rules for two devices that changed the same memory", () => {
  it("takes a change that was built on what the device holds, whatever the clocks say", async () => {
    // B's clock is a day behind. It still wins, because it built on A's version.
    const { a, b } = pair(-86400_000);
    await a.save(M, "fold-0000001", "t1", 1);
    await settle(a, b);
    const edit = await b.save(M, "fold-0000001", "t2", 2);
    // By the clocks alone B's edit is the older one.
    expect(compareClock(edit.clock, b.id, a.state!.clock!, a.id)).toBe(-1);
    await settle(a, b);
    expect(a.state!.vh).toBe(edit.vh);
    expect(b.state!.vh).toBe(edit.vh);
    expect([...a.kept, ...b.kept]).toEqual([]);
  });

  it("does not take an old version as new when it is sent again", async () => {
    const { a, b } = pair();
    const v1 = await a.save(M, "fold-0000001", "t1", 1);
    await settle(a, b);
    const v2 = await a.save(M, "fold-0000001", "t2", 2);
    await settle(a, b);
    // The old change again, and the old version dressed as a new change with a clock far ahead.
    expect(mergeOp(b.state, v1)).toMatchObject({ action: "ignore", reason: "old" });
    const dressed: DirectOp = { ...v1, id: randomId(), device: "dev-cccccccc", clock: { t: 9e12, c: 0 }, base: [] };
    expect(mergeOp(b.state, dressed)).toMatchObject({ action: "ignore", reason: "old" });
    expect(mergeOp(b.state, v2)).toMatchObject({ action: "ignore", reason: "held" });
    expect(b.state!.vh).toBe(v2.vh);
  });

  it("two edits: both devices show the later one and both keep the other", async () => {
    const { a, b } = pair();
    await a.save(M, "fold-0000001", "t1", 1);
    await settle(a, b);
    const fromA = await a.save(M, "fold-0000001", "from a", 2);
    const fromB = await b.save(M, "fold-0000001", "from b", 3);
    await settle(a, b);
    expect(a.state!.vh).toBe(fromB.vh);
    expect(b.state!.vh).toBe(fromB.vh);
    expect(a.kept).toEqual([fromA.vh]);
    expect(b.kept).toEqual([fromA.vh]);
    expect(mergeOp(undefined, fromA).action).toBe("take");
  });

  it("two edits with a wrong clock: the same version wins on both, and nothing is lost", async () => {
    // B's clock is two days behind, so its later edit loses the comparison. It is kept, not dropped.
    const { a, b } = pair(-2 * 86400_000);
    await a.save(M, "fold-0000001", "t1", 1);
    await settle(a, b);
    const fromA = await a.save(M, "fold-0000001", "from a", 2);
    const fromB = await b.save(M, "fold-0000001", "from b", 3);
    await settle(a, b);
    expect(a.state!.vh).toBe(b.state!.vh);
    const winner = a.state!.vh;
    const loser = winner === fromA.vh ? fromB.vh : fromA.vh;
    expect(a.kept).toEqual([loser]);
    expect(b.kept).toEqual([loser]);
  });

  it("an edit and a deletion: the edit stays on both", async () => {
    const { a, b } = pair();
    await a.save(M, "fold-0000001", "t1", 1);
    await settle(a, b);
    const edit = await a.save(M, "fold-0000001", "t2", 2);
    b.remove(M);
    await settle(a, b);
    expect(a.state).toMatchObject({ vh: edit.vh, deleted: false });
    expect(b.state).toMatchObject({ vh: edit.vh, deleted: false });
    expect(b.stored).toEqual(edit.stored);

    // The other order: the deletion is later by the clock, and still does not remove the edit.
    const { a: c, b: d } = pair();
    await c.save(M, "fold-0000001", "t1", 1);
    await settle(c, d);
    d.remove(M);
    const later = await c.save(M, "fold-0000001", "t2", 2);
    await settle(c, d);
    expect(c.state).toMatchObject({ vh: later.vh, deleted: false });
    expect(d.state).toMatchObject({ vh: later.vh, deleted: false });
  });

  it("a deletion built on what the other holds deletes it, and two deletions agree", async () => {
    const { a, b } = pair();
    await a.save(M, "fold-0000001", "t1", 1);
    await settle(a, b);
    b.remove(M);
    await settle(a, b);
    expect(a.state!.deleted).toBe(true);
    expect(a.stored).toBeNull();

    const { a: c, b: d } = pair();
    await c.save(M, "fold-0000001", "t1", 1);
    await settle(c, d);
    c.remove(M);
    d.remove(M);
    await settle(c, d);
    expect(c.state!.deleted && d.state!.deleted).toBe(true);
    expect([...c.kept, ...d.kept]).toEqual([]);
  });

  it("a move and an edit: the edited text ends in the folder it was moved to, on both", async () => {
    const { a, b } = pair();
    await a.save(M, "fold-0000001", "t1", 1);
    await settle(a, b);
    // A moves it (same text, other folder). B changes the text where it was.
    await a.save(M, "fold-0000002", "t1", 2);
    await b.save(M, "fold-0000001", "t2", 3);
    await settle(a, b);
    expect(a.state).toMatchObject({ folder: "fold-0000002", text: "t2" });
    expect(b.state).toMatchObject({ folder: "fold-0000002", text: "t2" });
    expect(a.state!.vh).toBe(b.state!.vh);
    expect([...a.kept, ...b.kept]).toEqual([]);
  });

  it("two moves: the later clock decides the folder and nothing is kept, since the text is the same", async () => {
    const { a, b } = pair();
    await a.save(M, "fold-0000001", "t1", 1);
    await settle(a, b);
    await a.save(M, "fold-0000002", "t1", 2);
    const later = await b.save(M, "fold-0000003", "t1", 3);
    await settle(a, b);
    expect(a.state!.vh).toBe(later.vh);
    expect(b.state!.vh).toBe(later.vh);
    expect([...a.kept, ...b.kept]).toEqual([]);
  });

  it("three devices that see the same changes in different orders hold the same thing", async () => {
    let t = 1_700_000_000_000;
    const now = () => (t += 500);
    const names = ["dev-aaaaaaaa", "dev-bbbbbbbb", "dev-cccccccc"];
    const first = new Replica(names[0], now);
    const start = await first.save(M, "fold-0000001", "t1", 1);
    const ops: DirectOp[] = [];
    // Each device edits the first version without knowing of the others.
    for (const [i, name] of names.entries()) {
      const r = new Replica(name, now);
      await r.receive(start);
      ops.push(await r.save(M, "fold-0000001", `from ${i}`, 10 + i));
    }
    const orders = [
      [0, 1, 2],
      [2, 1, 0],
      [1, 2, 0],
      [2, 0, 1],
    ];
    const ends = [] as { vh: string | null; kept: string[] }[];
    for (const order of orders) {
      const r = new Replica("dev-dddddddd", now);
      await r.receive(start);
      for (const i of order) await r.receive(ops[i]);
      // Sent twice: nothing more happens.
      for (const i of order) await r.receive(ops[i]);
      ends.push({ vh: r.state!.vh, kept: [...r.kept].sort() });
    }
    expect(new Set(ends.map((e) => e.vh)).size).toBe(1);
    expect(ends[0].vh).toBe(ops[2].vh);
    for (const e of ends) expect(e.kept).toEqual([ops[0].vh, ops[1].vh].sort());
  });
});

describe("direct sync: meeting the node", () => {
  const nodeOf = (op: DirectOp, at = 0) => ({ vh: op.vh, folder: op.folder!, text: op.text, at: at || op.clock.t });

  it("sends a memory made offline once, and knows when another device got there first", async () => {
    const { a, b } = pair();
    const made = await a.save(M, "fold-0000001", "t1", 1);
    await settle(a, b);
    expect(waitsForNode(a.state!)).toBe(true);
    expect(waitsForNode(b.state!)).toBe(true);
    // B reaches the node first: the node has nothing, so B sends it.
    expect(mergeNode(b.state, null, M)).toMatchObject({ action: "push", expect: null });
    // A reaches it later and finds its own version there: nothing is sent again.
    const step = mergeNode(a.state, nodeOf(made), M);
    expect(step.action).toBe("settled");
    expect(waitsForNode(step.action === "settled" ? step.state : a.state!)).toBe(false);
  });

  it("takes what the node holds when this device has no change of its own waiting", async () => {
    const { a } = pair();
    const v1 = await a.save(M, "fold-0000001", "t1", 1);
    a.state = { ...a.state!, onNode: v1.vh };
    const fromAgent = { vh: "f".repeat(64), folder: "fold-0000001", text: null, at: 5 };
    expect(mergeNode(a.state, fromAgent, M)).toMatchObject({ action: "adopt", state: { vh: fromAgent.vh, onNode: fromAgent.vh } });
    expect(mergeNode(undefined, fromAgent, M)).toMatchObject({ action: "adopt" });
    // Deleted on the node, unchanged here: deleted here too.
    expect(mergeNode(a.state, null, M)).toMatchObject({ action: "drop", state: { vh: null } });
  });

  it("does not take back a version the device saw replaced: a node cannot roll a memory back", async () => {
    const { a } = pair();
    const v1 = await a.save(M, "fold-0000001", "t1", 1);
    a.state = { ...a.state!, onNode: v1.vh };
    const v2 = await a.save(M, "fold-0000001", "t2", 2);
    a.state = { ...a.state!, onNode: v2.vh };
    // The node shows the first version again, with a new date.
    const step = mergeNode(a.state, nodeOf(v1, 9e12), M);
    expect(step).toMatchObject({ action: "push", expect: v1.vh });
    expect(step.action === "push" && step.state.vh).toBe(v2.vh);
  });

  it("applies the same rules when the node and the device both changed a memory", async () => {
    const { a } = pair();
    const v1 = await a.save(M, "fold-0000001", "t1", 1);
    a.state = { ...a.state!, onNode: v1.vh };
    const mine = await a.save(M, "fold-0000001", "mine", 2);

    // The node's version is later by the node's clock: it is shown, and this device's version is kept.
    const later = { vh: "e".repeat(64), folder: "fold-0000001", text: "f".repeat(32), at: mine.clock.t + 60_000 };
    const one = mergeNode(a.state, later, M);
    expect(one.action).toBe("conflict");
    expect(one.action === "conflict" && one.result).toMatchObject({ rule: "edit-edit", winner: "theirs", keep: "ours" });

    // The node's version is earlier: this device's stays and the node's is kept.
    const earlier = { ...later, at: mine.clock.t - 60_000 };
    const two = mergeNode(a.state, earlier, M);
    expect(two.action === "conflict" && two.result).toMatchObject({ rule: "edit-edit", winner: "ours", keep: "theirs" });

    // The node took the other change later, but was told the change itself is older than this device's: this device's stays.
    const told = { ...later, clock: { t: mine.clock.t - 60_000, c: 0 }, device: "dev-other-00000001" };
    const heard = mergeNode(a.state, told, M);
    expect(heard.action === "conflict" && heard.result).toMatchObject({ rule: "edit-edit", winner: "ours", keep: "theirs" });
    expect(heard.action === "conflict" && heard.op.device).toBe("dev-other-00000001");
    // A clock that is not a clock is not used.
    const broken = mergeNode(a.state, { ...later, clock: { t: -1, c: 0.5 }, device: "dev-other-00000001" }, M);
    expect(broken.action === "conflict" && broken.result).toMatchObject({ winner: "theirs" });
    expect(broken.action === "conflict" && broken.op.device).toBe("node");

    // Deleted here, changed on the node: the change stays.
    const b = pair().a;
    const w1 = await b.save(M, "fold-0000001", "t1", 1);
    b.state = { ...b.state!, onNode: w1.vh };
    b.remove(M);
    expect(mergeNode(b.state, nodeOf(w1), M)).toMatchObject({ action: "push-delete", expect: w1.vh });
    const three = mergeNode(b.state, later, M);
    expect(three.action === "conflict" && three.result).toMatchObject({ rule: "edit-delete", winner: "theirs" });

    // Changed here, deleted on the node: the change stays and goes to the node again.
    expect(mergeNode(a.state, null, M)).toMatchObject({ action: "push", expect: null });
  });
});

describe("direct sync: what a peer may send", () => {
  it("reads only the known messages", async () => {
    const s = await stored("mem-00000001", "fold-0000001", 1);
    const { op } = localPut(undefined, { device: "dev-0000000a", clock: { t: 10, c: 0 }, stored: s, text: null });
    expect(parseDirectFrame(JSON.stringify({ t: "ping" }))).toEqual({ t: "ping" });
    expect(parseDirectFrame(JSON.stringify({ t: "op", op }))).toEqual({ t: "op", op });
    expect(parseDirectFrame(JSON.stringify({ t: "have", ops: [{ id: op.id, memory: op.memory, vh: op.vh }] }))).toMatchObject({ t: "have" });
    expect(parseDirectFrame(JSON.stringify({ t: "want", ids: [op.id] }))).toEqual({ t: "want", ids: [op.id] });
    for (const bad of [
      "",
      "{",
      "[]",
      "null",
      JSON.stringify({ t: "run", cmd: "x" }),
      JSON.stringify({ t: "want", ids: ["../x"] }),
      JSON.stringify({ t: "want", ids: Array.from({ length: DIRECT_LIMITS.listIds + 1 }, () => "abcdefgh") }),
      JSON.stringify({ t: "have", ops: [{ id: op.id, memory: op.memory, vh: "nope" }] }),
      JSON.stringify({ t: "hello", device: "dev-0000000a", sig: "short", removed: [] }),
      JSON.stringify({ t: "op", op: { ...op, vh: "0".repeat(64) } }),
      JSON.stringify({ t: "part", id: op.id, i: 5, n: 2, d: "x" }),
      JSON.stringify({ t: "ping", pad: "x".repeat(DIRECT_LIMITS.frameBytes + 5000) }),
    ]) {
      expect(() => parseDirectFrame(bad), bad.slice(0, 40)).toThrow(DirectError);
    }
    expect(() => parseDirectFrame(42)).toThrow(DirectError);
  });

  it("sends a large change in parts and puts it together only when every part is right", async () => {
    const key = await vaultCryptoKey(newVaultKey());
    const big: StoredChange = { id: "mem-00000002", folderId: "fold-0000001", head: await encryptJson(key, { title: "Photo" }, "h"), body: await encryptJson(key, { body: "x".repeat(300_000) }, "b") };
    const { op } = localPut(undefined, { device: "dev-0000000a", clock: { t: 10, c: 0 }, stored: big, text: null });
    const frames = framesForOp(op);
    expect(frames.length).toBeGreaterThan(4);
    for (const f of frames) expect(f.length).toBeLessThanOrEqual(DIRECT_LIMITS.frameBytes);

    const buffer = new PartBuffer();
    let out: DirectOp | null = null;
    for (const f of frames) {
      const parsed = parseDirectFrame(f);
      if (parsed.t !== "part") throw new Error("expected a part");
      out = buffer.add(parsed);
    }
    expect(out).toEqual(op);

    // A part out of order, a part that starts in the middle, and a changed part are refused.
    const parts = frames.map((f) => parseDirectFrame(f) as Extract<ReturnType<typeof parseDirectFrame>, { t: "part" }>);
    const b2 = new PartBuffer();
    b2.add(parts[0]);
    expect(() => b2.add(parts[2])).toThrow(DirectError);
    expect(() => new PartBuffer().add(parts[1])).toThrow(DirectError);
    const b3 = new PartBuffer();
    expect(() => {
      for (const [i, p] of parts.entries()) b3.add(i === 1 ? { ...p, d: p.d.replace(/[A-Za-z]/, "!") } : p);
    }).toThrow(DirectError);
    // A peer that opens many changes at once and finishes none is stopped.
    const b4 = new PartBuffer();
    expect(() => {
      for (let i = 0; i < 6; i++) b4.add({ t: "part", id: `open-${i}-0000`, i: 0, n: 3, d: "x" });
    }).toThrow(/more than direct sync allows/);
    // A change larger than the limit is refused before it is sent.
    const huge = { ...op, stored: { ...big, body: `v1.${"A".repeat(16)}.${"A".repeat(DIRECT_LIMITS.opBytes * 1.2)}` } };
    expect(() => framesForOp(huge)).toThrow(DirectError);
  });

  it("counts what a peer sends in a minute", () => {
    let t = 0;
    const meter = new DirectMeter(() => t);
    for (let i = 0; i < DIRECT_LIMITS.opsPerMinute; i++) meter.op();
    expect(() => meter.op()).toThrow(DirectError);
    t += 61_000;
    expect(() => meter.op()).not.toThrow();
    const frames = new DirectMeter(() => t);
    for (let i = 0; i < DIRECT_LIMITS.framesPerMinute; i++) frames.frame();
    expect(() => frames.frame()).toThrow(/more than direct sync allows/);
  });

  it("gives every stored version its own fingerprint", async () => {
    const s = await stored("mem-00000001", "fold-0000001", 1);
    expect(memoryVersionHash(s)).toMatch(/^[0-9a-f]{64}$/);
    expect(memoryVersionHash({ ...s, folderId: "fold-0000002" })).not.toBe(memoryVersionHash(s));
    expect(memoryVersionHash({ ...s, id: "mem-00000002" })).not.toBe(memoryVersionHash(s));
    expect(memoryVersionHash({ ...s, body: `${s.body}A` })).not.toBe(memoryVersionHash(s));
  });
});
