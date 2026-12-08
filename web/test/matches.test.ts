// Private matching between two real vaults on the test server: each side ends
// up with only its own items the other holds too, the server never holds a list
// it can read, the inviter's secret is gone after the last step, and each step
// is allowed only to the side whose step it is.

import { beforeEach, describe, expect, it } from "vitest";
import { formatVaultCode } from "@sigil/core";
import { harness, signedUp, type Harness } from "./helpers";
import * as ops from "../src/vault/ops";
import * as match from "../src/vault/matchOps";

let h: Harness;
beforeEach(() => {
  h = harness();
});

async function owner() {
  const s = await signedUp(h);
  const data = await ops.loadVault(s.b.api, s.vault);
  return { ...s, data, code: formatVaultCode(data.boxPublic!) };
}

const list = async (o: Awaited<ReturnType<typeof owner>>) => (await o.b.api.get<{ matches: match.ServerMatch[] }>("matches")).matches;
const views = async (o: Awaited<ReturnType<typeof owner>>) => match.openMatches(o.vault, o.data.box, await list(o));

describe("private matching", () => {
  it("shows each side only what both hold, and the server never a list", async () => {
    const sam = await owner();
    const robin = await owner();
    await match.startMatch(sam.b.api, sam.vault, sam.data.box!, {
      code: robin.code,
      label: "Robinson",
      me: "Samwise",
      note: "Met at the builders call",
      items: ["Rustlang", "Climbing", "Stockholm", "zero knowledge", "looking for a designer"],
    });

    // Robin sees the invite: who, the note, and only how long Sam's list is.
    let r = await views(robin);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ role: "invitee", state: "invited", peerName: "Samwise", note: "Met at the builders call", peerCount: 5, shared: null });

    await match.answerMatch(robin.b.api, robin.vault, robin.data.box!, (await list(robin))[0], { label: "Samwise", me: "Robinson", items: ["climbing", "Zero Knowledge", "Design", "Berlin"] });
    expect((await views(robin))[0]).toMatchObject({ state: "answered", shared: null });

    // Only Sam's vault can take the last step; it does so on its own and then drops its secret.
    expect(await match.finishWaiting(robin.b.api, robin.vault, robin.data.box!)).toBe(0);
    expect(await match.finishWaiting(sam.b.api, sam.vault, sam.data.box!)).toBe(1);
    expect(await match.finishWaiting(sam.b.api, sam.vault, sam.data.box!)).toBe(0);

    const s = (await views(sam))[0];
    r = await views(robin);
    expect(s).toMatchObject({ role: "inviter", state: "done", peerName: "Robinson", peerCount: 4, shared: ["Climbing", "zero knowledge"] });
    expect(r[0]).toMatchObject({ role: "invitee", state: "done", peerCount: 5, shared: ["climbing", "Zero Knowledge"] });
    expect(s.record?.secret).toBeUndefined();

    // Nothing the server holds names an item. Every word looked for is long enough that the random ids and ciphertext cannot spell it by chance.
    const row = h.db.prepare("SELECT * FROM matches").get() as Record<string, string>;
    const stored = JSON.stringify(row).toLowerCase();
    for (const word of ["rustlang", "climbing", "stockholm", "knowledge", "designer", "berlin", "samwise", "robinson", "builders"]) expect(stored).not.toContain(word);

    // Both read logs hold every step.
    const steps = (h.db.prepare("SELECT memory_id FROM read_log WHERE app_id = ? ORDER BY at").all(row.id) as { memory_id: string }[]).map((x) => x.memory_id);
    expect(steps.filter((x) => x === "match-done")).toHaveLength(2);
    expect(steps.filter((x) => x === "match-invited")).toHaveLength(2);
  });

  it("allows each step only to its side, and lets either stop a match that is not done", async () => {
    const sam = await owner();
    const robin = await owner();
    const eve = await owner();
    await match.startMatch(sam.b.api, sam.vault, sam.data.box!, { code: robin.code, label: "Robin", me: "Sam", note: "", items: ["Rust"] });
    const m = (await list(sam))[0];
    // Sam cannot answer his own match, and nobody else can see it.
    await expect(match.answerMatch(sam.b.api, sam.vault, sam.data.box!, m, { label: "x", me: "x", items: ["Rust"] })).rejects.toThrow();
    expect(await list(eve)).toEqual([]);
    await expect(eve.b.api.post(`matches/${m.id}/decline`)).rejects.toThrow(/not found/);
    // A second open match with the same vault waits for the first.
    await expect(match.startMatch(sam.b.api, sam.vault, sam.data.box!, { code: robin.code, label: "Robin", me: "Sam", note: "", items: ["Go"] })).rejects.toThrow(/already an open match/);
    await match.stopMatch(robin.b.api, m.id);
    expect((await views(sam))[0].state).toBe("stopped");
    await expect(match.answerMatch(robin.b.api, robin.vault, robin.data.box!, (await list(robin))[0], { label: "Sam", me: "Robin", items: ["Rust"] })).rejects.toThrow(/already answered/);
    await match.removeMatch(sam.b.api, m.id);
    await match.removeMatch(robin.b.api, m.id);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM matches").get()).toEqual({ n: 0 });
  });

  it("refuses an empty list and an own vault code", async () => {
    const sam = await owner();
    await expect(match.startMatch(sam.b.api, sam.vault, sam.data.box!, { code: sam.code, label: "me", me: "Sam", note: "", items: ["Rust"] })).rejects.toThrow(/own vault code/);
    const robin = await owner();
    await expect(match.startMatch(sam.b.api, sam.vault, sam.data.box!, { code: robin.code, label: "Robin", me: "Sam", note: "", items: ["  ", ""] })).rejects.toThrow(/at least one/);
  });
});
