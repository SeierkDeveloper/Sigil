// Sigil Kept in the extension: pages checked against the list of verified tokens, on the device.
import { describe, expect, it } from "vitest";
import { Window } from "happy-dom";
import { keptVerdict, pageAddresses, parseList, type OfficialList, xVerdicts } from "../src/keptcheck";
import { parseMessage } from "../src/messages";

const REAL = "0x1111111111111111111111111111111111111111";
const POOL = "0x2222222222222222222222222222222222222222";
const COPY = "0x3333333333333333333333333333333333333333";
const list: OfficialList = parseList({
  at: "2026-12-03T12:00:00.000Z",
  tokens: [{ address: REAL, name: "Alpha", symbol: "ALP", hosts: ["alpha.example", "app.alpha.example"], pools: [POOL], wallets: [] }],
  copies: [{ address: COPY, of: REAL }],
})!;

const NOW = Date.parse("2026-12-04T12:00:00.000Z");
const OTHER = "0x4444444444444444444444444444444444444444";
const LISTED = "0x5555555555555555555555555555555555555555";
const watched: OfficialList = parseList({
  at: "2026-12-04T12:00:00.000Z",
  tokens: [
    { address: REAL, name: "Alpha", symbol: "ALP", hosts: [], pools: [], alerts: [{ kind: "sold", title: "Alpha, team wallet sold ALP", at: NOW - 2 * 3_600_000 }] },
    { address: OTHER, name: "Beta", symbol: "BET", hosts: [], alerts: [{ kind: "broken", title: "Beta, a promise broke", at: NOW - 9 * 86_400_000 }, { kind: "bogus", title: "x", at: NOW }] },
  ],
  copies: [],
  unclaimed: [LISTED, "not an address"],
})!;

describe("Kept for apps in the extension", () => {
  it("shows a verified token's warning of the last week, and drops older or unknown ones", () => {
    expect(keptVerdict(watched, "dexscreener.com", [REAL], NOW)).toMatchObject({ kind: "warning", token: { symbol: "ALP" }, alert: { kind: "sold" } });
    expect(keptVerdict(watched, "dexscreener.com", [OTHER], NOW)).toMatchObject({ kind: "verified", token: { symbol: "BET" } });
    expect(watched.tokens[1].alerts).toHaveLength(1);
  });

  it("reads FOMO's token pages", () => {
    expect(keptVerdict(watched, "fomo.family", [REAL], NOW)).toMatchObject({ kind: "warning" });
  });

  it("says when a page is about one token its team has not claimed, never on a list of them", () => {
    expect(watched.unclaimed).toEqual([LISTED]);
    expect(keptVerdict(watched, "dexscreener.com", [LISTED, "0x9999999999999999999999999999999999999999"], NOW)).toEqual({ kind: "unclaimed", address: LISTED });
    const two = parseList({ at: "", tokens: [], copies: [], unclaimed: [LISTED, COPY] })!;
    expect(keptVerdict(two, "dexscreener.com", [LISTED, COPY], NOW)).toBeNull();
    expect(keptVerdict(watched, "alpha-news.example", [LISTED], NOW)).toBeNull();
  });

  it("still reads a list from before warnings and unclaimed tokens", () => {
    expect(keptVerdict(list, "dexscreener.com", [REAL], NOW)).toMatchObject({ kind: "verified" });
    expect(list.unclaimed).toEqual([]);
  });
});

describe("the Kept check in the browser", () => {
  it("marks a verified token on a market page, by its contract or its pool", () => {
    expect(keptVerdict(list, "dexscreener.com", [REAL])).toMatchObject({ kind: "verified", token: { name: "Alpha" } });
    expect(keptVerdict(list, "dexscreener.com", [POOL])).toMatchObject({ kind: "verified" });
    expect(keptVerdict(list, "robinhoodchain.blockscout.com", [REAL.toUpperCase().replace("0X", "0x")])).toMatchObject({ kind: "verified" });
  });

  it("warns on a copy, unless the page also names the real one", () => {
    expect(keptVerdict(list, "www.geckoterminal.com", [COPY])).toEqual({ kind: "copy", token: { address: REAL, name: "Alpha", symbol: "ALP" }, copy: COPY });
    expect(keptVerdict(list, "dexscreener.com", [COPY, REAL])).toMatchObject({ kind: "verified" });
  });

  it("names the team's own site, and warns on one that only looks like it", () => {
    expect(keptVerdict(list, "alpha.example", [])).toMatchObject({ kind: "official" });
    expect(keptVerdict(list, "docs.alpha.example", [])).toMatchObject({ kind: "official" });
    expect(keptVerdict(list, "alhpa.example", [])).toEqual({ kind: "lookalike", token: { address: REAL, name: "Alpha", symbol: "ALP" }, official: "alpha.example" });
    expect(keptVerdict(list, "alpha-airdrop.example", [])).toMatchObject({ kind: "lookalike" });
    expect(keptVerdict(list, "alpha.example.co", [])).toMatchObject({ kind: "lookalike" });
    expect(keptVerdict(list, "unrelated.example", [])).toBeNull();
    expect(keptVerdict(list, "github.com", [])).toBeNull();
    // Addresses on an ordinary site are not read.
    expect(keptVerdict(list, "news.example", [REAL])).toBeNull();
  });

  it("reads only well-formed lists", () => {
    expect(parseList(null)).toBeNull();
    expect(parseList({ tokens: "x", copies: [] })).toBeNull();
    const odd = parseList({ at: 1, tokens: [{ address: "nope", name: "A", symbol: "A", hosts: [] }, { address: REAL, name: "B", symbol: "B", hosts: ["WWW.B.example"] }], copies: [{ address: "bad", of: REAL }] })!;
    expect(odd.tokens).toHaveLength(1);
    expect(odd.tokens[0].hosts).toEqual(["b.example"]);
    expect(odd.copies).toEqual([]);
  });

  it("finds the addresses a market page names, in its address and links", () => {
    const w = new Window();
    w.document.body.innerHTML = `<a href="https://robinhoodchain.blockscout.com/token/${REAL}">token</a><a href="/x/${COPY}?q=1">copy</a><a href="/nothing">x</a>`;
    expect(pageAddresses(w.document as unknown as Document, `https://dexscreener.com/robinhood/${POOL}`).sort()).toEqual([REAL, POOL, COPY].sort());
  });

  it("takes only a site name and addresses from a page", () => {
    expect(parseMessage({ type: "sigil:kept-check", host: "DexScreener.com", addresses: [REAL.toUpperCase().replace("0X", "0x")] })).toEqual({ type: "sigil:kept-check", host: "dexscreener.com", addresses: [REAL] });
    expect(parseMessage({ type: "sigil:kept-check", host: "a b", addresses: [] })).toBeNull();
    expect(parseMessage({ type: "sigil:kept-check", host: "x.example", addresses: ["0x12"] })).toBeNull();
    expect(parseMessage({ type: "sigil:kept-check", host: "x.example", addresses: Array(101).fill(REAL) })).toBeNull();
  });
});

describe("Kept v3: X accounts", () => {
  const list = parseList({
    at: "",
    copies: [],
    tokens: [{ address: "0x" + "a".repeat(40), name: "Corbel Finance", symbol: "CORBEL", hosts: ["corbel.finance"], x: ["corbelfinance"], clean: true }],
  })!;
  it("marks the team's own account, and flags lookalikes but not unrelated accounts", () => {
    expect(xVerdicts(list, ["corbelfinance"])).toEqual([{ handle: "corbelfinance", kind: "official", token: { address: "0x" + "a".repeat(40), name: "Corbel Finance", symbol: "CORBEL" }, clean: true }]);
    for (const fake of ["corbelfinanace", "corbe1finance", "corbel_finance", "corbelfinance_", "realcorbelfinance", "corbelofficial"]) {
      expect(xVerdicts(list, [fake])[0]?.kind, fake).toBe("fake");
    }
    for (const other of ["vitalikbuterin", "sigilvault", "corgi", "cobra"]) expect(xVerdicts(list, [other]), other).toEqual([]);
  });
  it("keeps only well-formed handles from the list", () => {
    const l = parseList({ at: "", copies: [], tokens: [{ address: "0x" + "b".repeat(40), name: "B", symbol: "B", hosts: [], x: ["ok_handle", "Bad Handle!", 7] }] })!;
    expect(l.tokens[0].x).toEqual(["ok_handle"]);
  });
});
