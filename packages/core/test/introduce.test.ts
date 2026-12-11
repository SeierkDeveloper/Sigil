import { describe, expect, it } from "vitest";
import {
  cleanIntroCard,
  encodeBoxPublicKey,
  finishIntro,
  flipCounts,
  introCardProblem,
  introFit,
  introFitText,
  introKeyPair,
  introPairKey,
  introPoints,
  isIntroStep,
  makeIntroAnswer,
  makeIntroQuery,
  newBoxKeyPair,
  newIntroSecret,
  openIntroStep,
  overlapCounts,
  packIntroPoints,
  randomBytes,
  rankIntros,
  readIntroRequest,
  reblindIntro,
  sameCounts,
  sealIntroStep,
  shuffled,
  unpackIntroPoints,
  INTRO_MAX_ITEMS,
  type IntroAnswer,
  type IntroQuery,
  type IntroReply,
  type IntroRequest,
} from "../src";

const ID = "intro-test-0001";

const asker = cleanIntroCard({
  name: "Ada",
  note: "Building a harbour sensor network",
  about: ["Rust", "Sailing", "embedded firmware", "Oslo"],
  seeking: ["Industrial designer", "LoRa radio", "Investor"],
  reputation: true,
});
const other = cleanIntroCard({
  name: "Brook",
  about: ["industrial designer", "sailing", "Ceramics", "LoRa Radio"],
  seeking: ["Rust", "Embedded Firmware"],
});

/** One whole comparison, as the two vaults run it, with the server's part being only to pass the boxes on. */
function compare(a = asker, b = other) {
  const eph = newBoxKeyPair();
  const intro = newBoxKeyPair();
  const introKey = encodeBoxPublicKey(intro.publicKey);
  const askKey = introPairKey(eph, introKey, ID);
  const ansKey = introPairKey(intro, encodeBoxPublicKey(eph.publicKey), ID);
  const sa = newIntroSecret();
  const query = sealIntroStep(askKey, ID, "query", makeIntroQuery(a, sa));
  const sb = newIntroSecret();
  const q = openIntroStep<IntroQuery>(ansKey, ID, "query", query);
  const answer = sealIntroStep(ansKey, ID, "answer", makeIntroAnswer(q, b, sb));
  const done = finishIntro(openIntroStep<IntroAnswer>(askKey, ID, "answer", answer), sa);
  return { eph, intro, askKey, ansKey, sa, sb, q, done };
}

describe("introductions", () => {
  it("cleans a card and says what is missing before it can be compared", () => {
    const c = cleanIntroCard({ name: "  Ada  ", about: ["Rust", "rust ", "RUST!", "", 4], seeking: [], reputation: "yes" });
    expect(c).toEqual({ v: 1, name: "Ada", note: "", about: ["Rust", "4"], seeking: [], reputation: false });
    expect(introCardProblem(c)).toMatch(/at least 3 things you are about/);
    expect(introCardProblem({ ...c, about: ["a", "b", "c"] })).toMatch(/one thing you look for/);
    expect(introCardProblem({ ...c, name: "" })).toMatch(/name/);
    expect(introCardProblem(asker)).toBeNull();
    expect(cleanIntroCard({ about: Array.from({ length: 80 }, (_, i) => `item ${i}`) }).about).toHaveLength(INTRO_MAX_ITEMS);
  });

  it("counts what meets on the asking side, without telling it which", () => {
    const { done } = compare();
    // Both about sailing; Ada looks for an industrial designer and LoRa radio, which Brook is; Brook looks for Rust and embedded firmware, which Ada is.
    expect(done.counts).toEqual({ common: 1, found: 2, wanted: 2 });
    expect(introPoints(done.counts)).toBe(1 + 4 + 4 + 2);
  });

  it("lets the other side check the counts itself and see which of its own items fit", () => {
    const { done, q, sb } = compare();
    const o = readIntroRequest(q, done, other, sb);
    expect(o).toEqual({ common: ["sailing"], wanted: ["industrial designer", "LoRa Radio"], found: ["Rust", "Embedded Firmware"] });
    expect(sameCounts(flipCounts(overlapCounts(o)), done.counts)).toBe(true);
    // Points that are not the other's lists blinded by both are refused, or simply meet nothing.
    expect(() => readIntroRequest(q, { about: done.seeking, seeking: done.about }, other, sb)).toThrow(/does not carry/);
    const wrong = readIntroRequest(q, done, other, newIntroSecret());
    expect(overlapCounts(wrong)).toEqual({ common: 0, found: 0, wanted: 0 });
  });

  it("shuffles the lists that come back, so the asking side learns counts and never places", () => {
    const sa = newIntroSecret();
    const sb = newIntroSecret();
    const q = makeIntroQuery(asker, sa);
    const inOrder = reblindIntro(unpackIntroPoints(q.about), sb).map((p) => packIntroPoints([p]));
    const orders = new Set<string>();
    for (let i = 0; i < 12; i++) {
      const back = unpackIntroPoints(makeIntroAnswer(q, other, sb).aboutBack).map((p) => packIntroPoints([p]));
      expect([...back].sort()).toEqual([...inOrder].sort());
      orders.add(back.join());
    }
    expect(orders.size).toBeGreaterThan(1);
    expect(shuffled([1, 2, 3, 4, 5]).sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it("finds nothing between cards that share nothing, and the same item reads the same in any case or spacing", () => {
    const none = compare(asker, cleanIntroCard({ name: "C", about: ["pottery", "Lisbon", "chess"], seeking: ["a cellist"] }));
    expect(none.done.counts).toEqual({ common: 0, found: 0, wanted: 0 });
    const same = compare(cleanIntroCard({ name: "D", about: ["  OSLO ", "x", "y"], seeking: ["z"] }), cleanIntroCard({ name: "E", about: ["oslo"], seeking: [] }));
    expect(same.done.counts.common).toBe(1);
  });

  it("keeps every step between the two sides: another key opens nothing, and a step moved to another place fails", async () => {
    const { askKey, ansKey, done } = compare();
    expect(askKey).toEqual(ansKey);
    const req: IntroRequest = { v: 1, from: "Ada", note: "Hello", fit: done.counts, about: done.about, seeking: done.seeking };
    const sealed = sealIntroStep(askKey, ID, "request", req);
    expect(isIntroStep(sealed)).toBe(true);
    expect(sealed).not.toContain("Ada");
    expect(openIntroStep<IntroRequest>(ansKey, ID, "request", sealed)).toEqual(req);
    expect(() => openIntroStep(ansKey, ID, "reply", sealed)).toThrow(/not written by either side/);
    expect(() => openIntroStep(ansKey, "intro-test-0002", "request", sealed)).toThrow(/not written by either side/);
    expect(() => openIntroStep(randomBytes(32), ID, "request", sealed)).toThrow(/not written by either side/);
    const reply: IntroReply = { v: 1, from: "Brook", note: "", shared: { common: ["sailing"], found: [], wanted: [] } };
    expect(openIntroStep<IntroReply>(ansKey, ID, "reply", sealIntroStep(askKey, ID, "reply", reply))).toEqual(reply);

    // The introduction key is made from the vault key, the same every time, and is not the vault's box key.
    const raw = randomBytes(32);
    const k1 = await introKeyPair(raw);
    const k2 = await introKeyPair(raw);
    expect(encodeBoxPublicKey(k1.publicKey)).toBe(encodeBoxPublicKey(k2.publicKey));
    expect(encodeBoxPublicKey((await introKeyPair(randomBytes(32))).publicKey)).not.toBe(encodeBoxPublicKey(k1.publicKey));
  });

  it("refuses points that are not points", () => {
    expect(() => reblindIntro([new Uint8Array(32)], newIntroSecret())).toThrow(/not an introduction point/);
    expect(() => reblindIntro([new Uint8Array(32).fill(255)], newIntroSecret())).toThrow(/not an introduction point/);
    expect(() => unpackIntroPoints("AAAA")).toThrow(/damaged/);
    expect(() => makeIntroQuery(asker, "nope")).toThrow(/not an introduction secret/);
  });

  it("ranks by fit: what each looks for weighs twice, and reputation counts when it is shown", () => {
    expect(introFit({ common: 0, found: 0, wanted: 0 })).toBe(0);
    const two = introFit({ common: 2, found: 0, wanted: 0 });
    const both = introFit({ common: 1, found: 1, wanted: 1 });
    expect(both).toBeGreaterThan(two);
    // No reputation shown and a vault with no verdicts yet count the same, halfway.
    expect(introFit({ common: 2, found: 1, wanted: 0 }, { kept: 0, broken: 0, vaults: 0 })).toBe(introFit({ common: 2, found: 1, wanted: 0 }));
    const kept = introFit({ common: 2, found: 1, wanted: 0 }, { kept: 6, broken: 0, vaults: 4 });
    const broken = introFit({ common: 2, found: 1, wanted: 0 }, { kept: 0, broken: 3, vaults: 2 });
    expect(kept).toBeGreaterThan(introFit({ common: 2, found: 1, wanted: 0 }));
    expect(broken).toBeLessThan(introFit({ common: 2, found: 1, wanted: 0 }));
    expect(introFit({ common: 30, found: 30, wanted: 30 }, { kept: 1000, broken: 0, vaults: 9 })).toBeLessThanOrEqual(100);

    const ranked = rankIntros([
      { id: "a", fit: 40, counts: { common: 3, found: 0, wanted: 0 }, at: "2026-12-11T10:00:00.000Z" },
      { id: "b", fit: 72, counts: { common: 1, found: 2, wanted: 1 }, at: "2026-12-11T09:00:00.000Z" },
      { id: "c", fit: 40, counts: { common: 0, found: 1, wanted: 0 }, at: "2026-12-11T11:00:00.000Z" },
    ]);
    expect(ranked.map((r) => r.id)).toEqual(["b", "a", "c"]);
    expect(introFitText({ common: 1, found: 2, wanted: 1 })).toBe("2 things you look for, 1 thing they look for in you, 1 thing in common");
  });
});
