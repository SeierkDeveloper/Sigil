// Sigil Kept in the extension: pages checked against the list of verified tokens, on the device.
import { describe, expect, it } from "vitest";
import { Window } from "happy-dom";
import { keptVerdict, pageAddresses, parseList, type OfficialList } from "../src/keptcheck";
import { parseMessage } from "../src/messages";

const REAL = "0x1111111111111111111111111111111111111111";
const POOL = "0x2222222222222222222222222222222222222222";
const COPY = "0x3333333333333333333333333333333333333333";
const list: OfficialList = parseList({
  at: "2026-12-03T12:00:00.000Z",
  tokens: [{ address: REAL, name: "Alpha", symbol: "ALP", hosts: ["alpha.example", "app.alpha.example"], pools: [POOL], wallets: [] }],
  copies: [{ address: COPY, of: REAL }],
})!;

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
