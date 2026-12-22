import { describe, expect, it } from "vitest";
import {
  agentBoxPair,
  agentPublicKey,
  agentSigningKey,
  cleanOrgHandoffMemories,
  encryptOrgFleetMeta,
  isOrgBudget,
  newAppSecret,
  openOrgFleetMeta,
  openOrgHandoff,
  orgAccessIn,
  orgBudgetDay,
  orgBudgetText,
  orgChangePlan,
  orgFleetsTag,
  orgKeyHolders,
  orgLogLeaf,
  orgLogLeafData,
  randomBytes,
  sealOrgHandoff,
  verifyOrgFleetsTag,
  verifyOrgHandoff,
  type OrgMember,
  type OrgShape,
} from "../src/index";

const a = newAppSecret();
const b = newAppSecret();
const FROM = "agent-from-1";
const TO = { id: "agent-to-01", publicKey: agentPublicKey(b) };
const M = (n: number) => ({ folderId: "folder-0001", id: `memory-${String(n).padStart(4, "0")}` });
const make = (over: Partial<Parameters<typeof sealOrgHandoff>[1]> = {}, secret = a) => sealOrgHandoff(secret, { orgId: "org-000001", from: FROM, to: TO, task: "Write the letter.", memories: [M(2), M(1), M(2)], ...over });

describe("a fleet in the shape of an organisation", () => {
  const owner: OrgMember = { id: "owner-0001", kind: "vault", publicKey: "x", role: "owner", owner: null };
  const reader: OrgMember = { id: "reader-001", kind: "vault", publicKey: "x", role: "reader", owner: null };
  const one: OrgMember = { id: "agent-0001", kind: "agent", publicKey: "x", role: "agent", owner: owner.id };
  const two: OrgMember = { id: "agent-0002", kind: "agent", publicKey: "x", role: "agent", owner: reader.id };
  const shape = (fleets: OrgShape["fleets"]): OrgShape => ({
    members: [owner, reader, one, two],
    folders: [
      { id: "open", access: { member: "write", reader: "read", agent: "write" } },
      { id: "shut", access: { member: "write", reader: "none", agent: "none" } },
    ],
    fleets,
  });

  it("narrows what its agents open, never widens it, and leaves people alone", () => {
    expect(orgAccessIn(shape([]), "open", one)).toBe("write");
    expect(orgAccessIn(shape([{ id: "f", agents: [one.id], folders: ["open"] }]), "open", one)).toBe("write");
    expect(orgAccessIn(shape([{ id: "f", agents: [one.id], folders: [] }]), "open", one)).toBe("none");
    expect(orgAccessIn(shape([{ id: "f", agents: [one.id], folders: ["shut"] }]), "shut", one)).toBe("none");
    // Agent two belongs to a read-only member: a fleet does not lift that.
    expect(orgAccessIn(shape([{ id: "f", agents: [two.id], folders: ["open"] }]), "open", two)).toBe("read");
    expect(orgAccessIn(shape([{ id: "f", agents: [], folders: [] }]), "shut", owner)).toBe("write");
    expect(orgAccessIn(shape(undefined), "gone", owner)).toBe("none");
  });

  it("asks for a new key when an agent loses a folder by it, and only a seal when one gains it", () => {
    const none = shape([]);
    const shut = shape([{ id: "f", agents: [one.id], folders: [] }]);
    expect(orgKeyHolders(none, "open")).toContain(one.id);
    expect(orgChangePlan(none, shut)).toEqual({ rotate: ["open"], seal: [], rekeyOrg: false });
    expect(orgChangePlan(shut, none)).toEqual({ rotate: [], seal: [{ folderId: "open", memberId: one.id }], rekeyOrg: false });
  });

  it("carries one tag for all fleets, whatever their order, and none only while there never was one", async () => {
    const raw = randomBytes(32);
    const fleets = [
      { id: "fleet-0001", agents: ["a2", "a1"], folders: ["x"] },
      { id: "fleet-0002", agents: [], folders: [] },
    ];
    const tag = await orgFleetsTag(raw, "org-1", fleets);
    expect(await verifyOrgFleetsTag(raw, "org-1", [{ ...fleets[1] }, { ...fleets[0], agents: ["a1", "a2"] }], tag)).toBe(true);
    expect(await verifyOrgFleetsTag(raw, "org-1", [fleets[0]], tag)).toBe(false);
    expect(await verifyOrgFleetsTag(raw, "org-1", [{ ...fleets[0], folders: ["x", "y"] }, fleets[1]], tag)).toBe(false);
    expect(await verifyOrgFleetsTag(raw, "org-2", fleets, tag)).toBe(false);
    expect(await verifyOrgFleetsTag(randomBytes(32), "org-1", fleets, tag)).toBe(false);
    expect(await verifyOrgFleetsTag(raw, "org-1", [], null)).toBe(true);
    expect(await verifyOrgFleetsTag(raw, "org-1", fleets, null)).toBe(false);
    const meta = await encryptOrgFleetMeta(raw, "fleet-0001", "Research");
    expect(await openOrgFleetMeta(raw, "fleet-0001", meta)).toBe("Research");
    await expect(openOrgFleetMeta(raw, "fleet-0002", meta)).rejects.toThrow();
  });
});

describe("a budget", () => {
  it("is two whole numbers or no limit, and nothing else", () => {
    for (const ok of [{ reads: 0, writes: 0 }, { reads: null, writes: 5 }, { reads: 1_000_000, writes: null }]) expect(isOrgBudget(ok)).toBe(true);
    for (const no of [null, [], {}, { reads: 1 }, { reads: -1, writes: 0 }, { reads: 1.5, writes: 0 }, { reads: "1", writes: 0 }, { reads: Infinity, writes: 0 }, { reads: 1_000_001, writes: 0 }, { reads: 1, writes: 1, extra: 1 }]) expect(isOrgBudget(no)).toBe(false);
    expect(orgBudgetText({ reads: 10, writes: null })).toBe("reads=10;writes=none");
    expect(orgBudgetDay(Date.parse("2026-12-22T23:59:59.999Z"))).toBe("2026-12-22");
    expect(orgBudgetDay(Date.parse("2026-12-23T00:00:00Z"))).toBe("2026-12-23");
  });
});

describe("a handoff", () => {
  it("opens for its receiver only and says who sent it, with no word of the task outside the box", () => {
    const h = make();
    expect(h.statement).not.toContain("letter");
    const s = verifyOrgHandoff(h)!;
    expect(s).toMatchObject({ orgId: "org-000001", from: FROM, to: TO.id, memories: [M(1), M(2)] });
    expect(openOrgHandoff(b, agentPublicKey(a), h).task).toBe("Write the letter.");
    expect(() => openOrgHandoff(a, agentPublicKey(a), h)).toThrow();
    expect(agentSigningKey(a).publicKey).toBe(h.signingKey);
    expect(agentSigningKey(a).publicKey).not.toBe(agentBoxPair(a).publicKey);
  });

  it("does not check when anything in it was changed or exchanged", () => {
    const h = make();
    expect(verifyOrgHandoff({ ...h, statement: h.statement.replace("memory-0001", "memory-0009") })).toBeNull();
    expect(verifyOrgHandoff({ ...h, statement: ` ${h.statement}` })).toBeNull();
    expect(verifyOrgHandoff({ ...h, sealed: make({ task: "Another" }).sealed })).toBeNull();
    expect(verifyOrgHandoff({ ...h, signingKey: agentSigningKey(b).publicKey })).toBeNull();
    expect(verifyOrgHandoff({ ...h, signature: "x" })).toBeNull();
    expect(verifyOrgHandoff({ statement: "{}", signingKey: h.signingKey, signature: h.signature, sealed: h.sealed })).toBeNull();
  });

  it("signed by anyone else is caught by the receiver, although its signature is a good one", () => {
    const forged = make({}, newAppSecret());
    expect(verifyOrgHandoff(forged)).not.toBeNull();
    expect(() => openOrgHandoff(b, agentPublicKey(a), forged)).toThrow(/does not come from/);
  });

  it("keeps to its limits", () => {
    expect(() => make({ task: "  " })).toThrow();
    expect(() => make({ task: "x".repeat(20_001) })).toThrow();
    expect(() => make({ to: { ...TO, id: FROM } })).toThrow();
    expect(() => cleanOrgHandoffMemories(Array.from({ length: 51 }, (_, i) => M(i)))).toThrow();
    expect(() => cleanOrgHandoffMemories([{ folderId: "../x", id: "y" }])).toThrow();
  });
});

describe("a line about a fleet", () => {
  const line = { id: "l", orgId: "o", memberId: "m", actor: "agent", step: "read", folderId: "f", subject: "s", count: 1, at: "2026-12-22T10:00:00.000Z", salt: "00" } as const;
  it("names the fleet in its leaf, and a line without one keeps the first form", () => {
    expect(orgLogLeafData(line)).toBe("sigil-org-read-v1\no\nl\nm\nagent\nread\nf\ns\n1\n2026-12-22T10:00:00.000Z\n00");
    expect(orgLogLeaf({ ...line, fleetId: null })).toBe(orgLogLeaf(line));
    expect(orgLogLeafData({ ...line, fleetId: "fleet-1" })).toBe("sigil-org-read-v2\no\nl\nm\nagent\nread\nf\ns\n1\n2026-12-22T10:00:00.000Z\nfleet-1\n00");
    expect(orgLogLeaf({ ...line, fleetId: "fleet-1" })).not.toBe(orgLogLeaf({ ...line, fleetId: "fleet-2" }));
  });
});
