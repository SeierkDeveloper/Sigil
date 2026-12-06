import { describe, expect, it } from "vitest";
import { x25519 } from "@noble/curves/ed25519.js";
import {
  blindItems,
  cleanMatchItems,
  encodeBoxPublicKey,
  matchedPlaces,
  matchKey,
  MATCH_MAX_ITEMS,
  newMatchSecret,
  normalizeMatchItem,
  openMatchStep,
  packPoints,
  reblind,
  sealMatchStep,
  sharedItems,
  unpackPoints,
  type MatchAnswer,
  type MatchFinish,
  type MatchInvite,
} from "../src";

const pair = () => {
  const secretKey = x25519.utils.randomSecretKey();
  return { secretKey, publicKey: x25519.getPublicKey(secretKey) };
};

/** The whole match between two lists, as the two vaults run it. */
function run(aItems: string[], bItems: string[]) {
  const a = newMatchSecret();
  const b = newMatchSecret();
  const X = blindItems(aItems, a);
  const Z = reblind(X, b);
  const Y = blindItems(bItems, b);
  const W = reblind(Y, a);
  return { a: sharedItems(aItems, matchedPlaces(Z, W)), b: sharedItems(bItems, matchedPlaces(W, Z)), X, Y };
}

describe("private matching", () => {
  it("each side learns exactly the items both hold, in its own words", () => {
    const r = run(["Rust", "Climbing", "Stockholm", "zero knowledge"], ["climbing ", "Zero  Knowledge", "Design", "Berlin"]);
    expect(r.a).toEqual(["Climbing", "zero knowledge"]);
    expect(r.b).toEqual(["climbing ", "Zero  Knowledge"]);
  });

  it("finds nothing when nothing is shared, and the blinded lists do not repeat across matches", () => {
    expect(run(["a1", "a2"], ["b1", "b2"]).a).toEqual([]);
    const one = run(["Rust"], ["Rust"]);
    const two = run(["Rust"], ["Rust"]);
    expect(packPoints(one.X)).not.toBe(packPoints(two.X)); // a fresh secret each time: the same item looks different
    expect(packPoints(one.X)).not.toBe(packPoints(one.Y)); // and different on each side
  });

  it("cleans a list: one of each item, within the limits", () => {
    expect(normalizeMatchItem("  #Zero   Knowledge! ")).toBe("zero knowledge");
    expect(cleanMatchItems(["Rust", "rust", " RUST ", "", "Go"])).toEqual(["Rust", "Go"]);
    expect(cleanMatchItems(Array.from({ length: 80 }, (_, i) => `item ${i}`))).toHaveLength(MATCH_MAX_ITEMS);
  });

  it("refuses a point that is not one", () => {
    expect(() => reblind([new Uint8Array(32).fill(255)], newMatchSecret())).toThrow(/not a match point/);
    expect(() => reblind([new Uint8Array(32)], newMatchSecret())).toThrow(/not a match point/); // the identity
    expect(() => unpackPoints("AAAA")).toThrow(/damaged/);
  });

  it("seals each step so only the two vaults open it, bound to the match and the step", () => {
    const A = pair();
    const B = pair();
    const C = pair();
    const id = "m".repeat(22);
    const kA = matchKey(A, encodeBoxPublicKey(B.publicKey), id);
    const kB = matchKey(B, encodeBoxPublicKey(A.publicKey), id);
    expect(kA).toEqual(kB);
    const invite: MatchInvite = { v: 1, from: "Ada", note: "Builders on Robinhood Chain", points: packPoints(blindItems(["Rust"], newMatchSecret())) };
    const sealed = sealMatchStep(kA, id, "invite", invite);
    expect(openMatchStep<MatchInvite>(kB, id, "invite", sealed)).toEqual(invite);
    expect(() => openMatchStep(kB, id, "answer", sealed)).toThrow(/either vault/);
    expect(() => openMatchStep(kB, "n".repeat(22), "invite", sealed)).toThrow(/either vault/);
    expect(() => openMatchStep(matchKey(C, encodeBoxPublicKey(B.publicKey), id), id, "invite", sealed)).toThrow(/either vault/);
    const answer: MatchAnswer = { v: 1, from: "Bo", back: invite.points, points: invite.points };
    expect(openMatchStep<MatchAnswer>(kA, id, "answer", sealMatchStep(kB, id, "answer", answer)).from).toBe("Bo");
    const finish: MatchFinish = { v: 1, back: invite.points };
    expect(openMatchStep<MatchFinish>(kB, id, "finish", sealMatchStep(kA, id, "finish", finish)).back).toBe(invite.points);
  });
});
