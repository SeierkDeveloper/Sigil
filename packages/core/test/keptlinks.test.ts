import { describe, expect, it } from "vitest";
import { hostKey, keptSigningKey, keptUpdateHolds, looksLike, normalizeLink, signKeptUpdate } from "../src/index";

describe("Kept links", () => {
  it("matches links by host and path, addresses in lower case, X and GitHub without case", () => {
    expect(normalizeLink("https://www.Alpha.xyz/Docs/")).toEqual({ value: "alpha.xyz/Docs", url: "https://alpha.xyz/Docs", address: false });
    expect(normalizeLink("@Alpha")?.value).toBe("x.com/alpha");
    expect(normalizeLink("https://github.com/Alpha/Repo/issues")?.value).toBe("github.com/alpha/repo");
    expect(normalizeLink("0x" + "AB".repeat(20))).toEqual({ value: "0x" + "ab".repeat(20), url: null, address: true });
    expect(normalizeLink("ftp://alpha.xyz")).toBeNull();
    expect(hostKey("WWW.Alpha.xyz.")).toBe("alpha.xyz");
  });

  it("calls a host a lookalike only when it is close to an official one, never the official site or a shared host", () => {
    expect(looksLike("alhpa.xyz", "alpha.xyz")).toBe(true);
    expect(looksLike("alpha-claim.xyz", "alpha.xyz")).toBe(true);
    expect(looksLike("alpha.xyz.co", "alpha.xyz")).toBe(true);
    expect(looksLike("alpha.xyz", "alpha.xyz")).toBe(false);
    expect(looksLike("docs.alpha.xyz", "alpha.xyz")).toBe(false);
    expect(looksLike("beta.xyz", "alpha.xyz")).toBe(false);
    expect(looksLike("x.com", "alpha.xyz")).toBe(false);
    expect(looksLike("abc.xyz", "abd.xyz")).toBe(false); // short names are too close to everything
  });

  it("signs a team update with the key its claim key gives", () => {
    const key = "claim-key-".padEnd(43, "q");
    const s = { v: 1 as const, type: "sigil-kept-update" as const, chainId: 4663, token: "0x" + "1".repeat(40), title: "Hello", body: "World", at: "2026-12-03T12:00:00.000Z", signingKey: keptSigningKey(key).publicKey };
    expect(keptUpdateHolds(s, signKeptUpdate(key, s))).toBe(true);
  });
});
