// Sealed history without the first sealed hour (version 3 of proofs of a fact):
// how far back a vault's history goes, and that it was kept through months with
// no long gap, each shown by a few sealed presence hours and never the first.

import { describe, expect, it } from "vitest";
import {
  answerHistoryRequest,
  checkHistoryEvidence,
  checkProofAnswer,
  claimAnswersQuestion,
  cleanProofQuestion,
  describeDisclosure,
  describeProofQuestion,
  disclosureHash,
  entryLeaf,
  fromHex32,
  hex32,
  historySince,
  historyStatementHash,
  makeHistoryDisclosure,
  merkleProof,
  merkleRoot,
  newProofRequest,
  parseDisclosure,
  pickWitnesses,
  presenceLeaf,
  proofQuestionParts,
  randomBytes,
  signHistoryStatement,
  signPresence,
  toHex,
  vaultSigningKey,
  verifyDisclosure,
  witnessesNeeded,
  type CertificateHour,
  type HistoryDisclosure,
  type HistoryStatement,
  type RootSource,
  type SealedEntry,
} from "../src";

const VAULT = Uint8Array.from({ length: 32 }, (_, i) => i + 40);
const ORIGIN = "https://sigil.example";
const PERIOD = 3600;
const DAY_H = 24;
const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const ISSUED = new Date(NOW).toISOString();
const salt = () => toHex(randomBytes(32));
const hourOf = (iso: string) => Math.floor(Date.parse(iso) / 1000 / PERIOD);

function seal(leaf: string, others = 5) {
  const leaves = [...Array.from({ length: others }, () => hex32(randomBytes(32))), leaf].map(fromHex32);
  const index = leaves.length - 1;
  return { index, proof: merkleProof(leaves, index).map(hex32), root: hex32(merkleRoot(leaves)) };
}

async function presenceHour(hour: number): Promise<CertificateHour> {
  const key = await vaultSigningKey(VAULT);
  const entry = { id: `presence-${hour}`, at: new Date(hour * PERIOD * 1000 + 90_000).toISOString(), salt: salt(), sig: signPresence(key, ORIGIN, hour, PERIOD) };
  return { hour, entry, ...seal(presenceLeaf(entry)) };
}

/** A vault opened about every `every` days from `from` to a day before NOW, a few hours each time. */
async function history(from: string, every: number, skip: (day: number) => boolean = () => false): Promise<CertificateHour[]> {
  const start = hourOf(from);
  const end = hourOf(ISSUED) - DAY_H;
  const out: CertificateHour[] = [];
  for (let h = start, day = 0; h <= end; h += every * DAY_H, day += every) {
    if (skip(day)) continue;
    out.push(await presenceHour(h), await presenceHour(h + 2));
  }
  return out;
}

function anchorFor(s: HistoryStatement, at = new Date(Date.parse(s.issuedAt) + 5000)): SealedEntry {
  const hour = Math.floor(at.getTime() / 1000 / PERIOD);
  const base = { id: "anchor-0001", appId: "vault", kind: "disclose" as const, memoryId: historyStatementHash(s), count: 1, at: at.toISOString(), salt: salt(), hour, index: 0, proof: [] as string[], root: "" };
  return { ...base, ...seal(entryLeaf(base)) };
}

/** The roots the site publishes: every presence hour and the anchor. */
const published =
  (hours: CertificateHour[], anchor: SealedEntry | null): RootSource =>
  async (asked) => {
    const all = new Map(hours.map((h) => [h.hour, h.root]));
    if (anchor) all.set(anchor.hour, anchor.root);
    return new Map(asked.filter((h) => all.has(h)).map((h) => [h, all.get(h)!]));
  };

async function made(params: Parameters<typeof makeHistoryDisclosure>[2], hours: CertificateHour[], anchored?: Map<number, number>): Promise<HistoryDisclosure> {
  const key = await vaultSigningKey(VAULT);
  const d = makeHistoryDisclosure(key, { origin: ORIGIN, periodSeconds: PERIOD, issuedAt: ISSUED }, params, { hours, anchored });
  return { ...d, anchor: anchorFor(d.statement) };
}

const failed = (r: { checks: { name: string; ok: boolean }[] }) => r.checks.filter((c) => !c.ok).map((c) => c.name);

describe("the day a history must reach", () => {
  it("counts days of 24 hours, and calendar months and years from the moment the proof is made", () => {
    expect(historySince("2026-12-01T12:00:00.000Z", 30, "days")).toBe("2026-11-01T12:00:00.000Z");
    expect(historySince("2026-12-01T12:00:00.000Z", 2, "years")).toBe("2024-12-01T12:00:00.000Z");
    expect(historySince("2026-12-01T12:00:00.000Z", 24, "months")).toBe("2024-12-01T12:00:00.000Z");
    expect(historySince("2027-03-31T08:30:00.000Z", 1, "months")).toBe("2027-02-28T08:30:00.000Z");
    expect(historySince("2028-02-29T00:00:00.000Z", 1, "years")).toBe("2027-02-28T00:00:00.000Z");
    expect(historySince("2026-01-15T00:00:00.000Z", 13, "months")).toBe("2024-12-15T00:00:00.000Z");
  });
});

describe("a history length", () => {
  it("is shown by one sealed hour on or before the day, the latest such hour and never the first", async () => {
    const hours = await history("2023-06-01T09:00:00.000Z", 10);
    const d = await made({ kind: "history", amount: 2, unit: "years" }, hours);
    const c = d.statement.claim;
    if (c.kind !== "history") throw new Error("not a history claim");
    expect(c.since).toBe("2024-12-01T12:00:00.000Z");
    const since = hourOf(c.since);
    expect(c.witness.hour).toBeLessThan(since);
    expect(c.witness.hour).toBe(Math.max(...hours.filter((h) => (h.hour + 1) * PERIOD * 1000 <= Date.parse(c.since)).map((h) => h.hour)));
    expect(c.witness.hour).not.toBe(hours[0].hour);
    // The document holds no other hour of the vault's history.
    const text = JSON.stringify(d);
    expect(hours.filter((h) => text.includes(h.entry.sig)).map((h) => h.hour)).toEqual([c.witness.hour]);

    const r = await verifyDisclosure(d, { published: published(hours, d.anchor) });
    expect(failed(r)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.zeroKnowledge).toBe(false);
    expect(r.claim).toBe("Sealed history going back at least 2 years");
    expect(describeDisclosure(d)).toBe(r.claim);
    expect(r.shown.join(" ")).toContain("the latest such hour, not the first");
    expect(r.hidden).toContain("The first sealed hour, and how far back the history goes");
    expect(r.checks.find((x) => x.name === "claim")?.detail).toContain("The first sealed hour is not shown.");
    expect(parseDisclosure(JSON.stringify(d)).version).toBe(3);
    expect(disclosureHash(d)).toBe(historyStatementHash(d.statement));
  });

  it("is refused when the history does not reach back that far", async () => {
    const hours = await history("2025-06-01T09:00:00.000Z", 10);
    await expect(made({ kind: "history", amount: 2, unit: "years" }, hours)).rejects.toThrow(/does not reach back 2 years yet/);
    await expect(made({ kind: "history", amount: 2, unit: "years" }, [])).rejects.toThrow(/no sealed presence yet/);
    await expect(made({ kind: "history", amount: 0, unit: "years" }, hours)).rejects.toThrow(/from 1 to 50/);
  });

  it("fails when it is changed: a later hour, another day to reach, another key", async () => {
    const hours = await history("2023-06-01T09:00:00.000Z", 10);
    const d = await made({ kind: "history", amount: 2, unit: "years" }, hours);
    const key = await vaultSigningKey(VAULT);
    const resign = (s: HistoryStatement): HistoryDisclosure => ({ ...d, statement: s, signature: signHistoryStatement(key, s), anchor: anchorFor(s) });
    const c = d.statement.claim as Extract<HistoryStatement["claim"], { kind: "history" }>;

    // An hour after the day, even signed by the vault, does not show the history reaches back.
    const later = hours.find((h) => h.hour > hourOf(c.since))!;
    const moved = resign({ ...d.statement, claim: { ...c, witness: later } });
    expect(failed(await verifyDisclosure(moved, { published: published(hours, moved.anchor) }))).toEqual(["claim"]);

    // A day to reach that is not the one the length gives.
    const shifted = resign({ ...d.statement, claim: { ...c, since: "2025-12-01T12:00:00.000Z" } });
    expect(checkHistoryEvidence(shifted.statement).problem).toMatch(/not the one its length gives/);

    // Claimed for more years than it holds, the old hour does not reach back.
    const more = resign({ ...d.statement, claim: { ...c, amount: 3, since: historySince(ISSUED, 3, "years") } });
    expect(checkHistoryEvidence(more.statement).problem).toMatch(/does not reach back/);

    // Changed after signing.
    const edited = { ...d, statement: { ...d.statement, issuedAt: "2027-01-01T12:00:00.000Z" } };
    expect(failed(await verifyDisclosure(edited, { published: published(hours, d.anchor) }))).toEqual(expect.arrayContaining(["signature"]));

    // Signed by another vault: its presence statements are not that vault's.
    const other = await vaultSigningKey(new Uint8Array(32).fill(3));
    const s = { ...d.statement, signingKey: other.publicKey };
    const stolen: HistoryDisclosure = { ...d, statement: s, signature: signHistoryStatement(other, s), anchor: anchorFor(s) };
    expect(failed(await verifyDisclosure(stolen, { published: published(hours, stolen.anchor) }))).toEqual(["claim"]);

    // A root the site does not publish.
    const fake = await verifyDisclosure(d, { published: async () => new Map() });
    expect(failed(fake)).toEqual(["published"]);
    // With no seals to compare, the document only agrees with itself.
    expect(failed(await verifyDisclosure(d))).toEqual(["roots"]);
  });

  it("rests on the chain's time for its hour when the chain is asked", async () => {
    const hours = await history("2023-06-01T09:00:00.000Z", 10);
    const since = Date.parse(historySince(ISSUED, 2, "years"));
    // The site anchored everything near the day in one late batch: the vault picks an hour on chain before the day.
    const anchored = new Map(hours.map((h) => [h.hour, h.hour * PERIOD * 1000 > since - 40 * 86_400_000 ? since + 3_600_000 : (h.hour + 2) * PERIOD * 1000]));
    const d = await made({ kind: "history", amount: 2, unit: "years" }, hours, anchored);
    const w = (d.statement.claim as { witness: CertificateHour }).witness;
    expect(anchored.get(w.hour)!).toBeLessThanOrEqual(since);
    const onChain = published(hours, d.anchor);
    const times = async (asked: number[]) => new Map(asked.filter((h) => anchored.has(h)).map((h) => [h, anchored.get(h)!]));
    const r = await verifyDisclosure(d, { published: onChain, onChain, onChainTimes: times });
    expect(failed(r)).toEqual([]);
    expect(r.checks.find((c) => c.name === "chain-time")?.detail).toMatch(/put on chain on .* on or before/);
    // An hour put on chain only after the day does not show the history was sealed that early.
    const tooLate = await verifyDisclosure(d, { published: onChain, onChainTimes: async (asked) => new Map(asked.map((h) => [h, since + 1000])) });
    expect(failed(tooLate)).toEqual(["chain-time"]);
    const missing = await verifyDisclosure(d, { published: onChain, onChainTimes: async () => new Map() });
    expect(failed(missing)).toEqual(["chain-time"]);
    // Seals from then that went on chain only later: the vault says so, rather than make a proof the chain does not hold.
    const late = new Map(hours.map((h) => [h.hour, since + 86_400_000]));
    await expect(made({ kind: "history", amount: 2, unit: "years" }, hours, late)).rejects.toThrow(/put on chain later than that day/);
  });

  it("must be sealed within the hour it was signed, so it cannot be dated earlier than it was made", async () => {
    const hours = await history("2023-06-01T09:00:00.000Z", 10);
    const d = await made({ kind: "history", amount: 2, unit: "years" }, hours);
    const late = { ...d, anchor: anchorFor(d.statement, new Date(NOW + 2 * 3_600_000)) };
    const r = await verifyDisclosure(late, { published: published(hours, late.anchor) });
    expect(failed(r)).toEqual(["anchor"]);
    expect(r.checks.find((c) => c.name === "anchor")?.detail).toMatch(/more than an hour after/);
    // Not sealed yet: every other check holds.
    expect(failed(await verifyDisclosure({ ...d, anchor: null }, { published: published(hours, null) }))).toEqual(["anchor"]);
  });
});

describe("a continuous history", () => {
  const params = { kind: "continuity" as const, months: 24, activeMonths: 20, maxGapDays: 45 };

  it("is shown by a short chain of sealed hours, never more than the gap apart, from before the day to now", async () => {
    const hours = await history("2022-01-10T09:00:00.000Z", 9);
    const d = await made(params, hours);
    const c = d.statement.claim;
    if (c.kind !== "continuity") throw new Error("not a continuity claim");
    const ws = c.witnesses;
    expect(ws.length).toBeGreaterThanOrEqual(20);
    expect(ws.length).toBeLessThan(hours.length / 3);
    expect(ws.length).toBeLessThanOrEqual(witnessesNeeded(24, 45));
    expect((ws[0].hour + 1) * PERIOD * 1000).toBeLessThanOrEqual(Date.parse(c.since));
    expect(ws[0].hour).not.toBe(hours[0].hour);
    for (let i = 1; i < ws.length; i++) expect((ws[i].hour - ws[i - 1].hour - 1) * PERIOD).toBeLessThanOrEqual(45 * 86_400);
    expect(new Set(ws.map((w) => new Date(w.hour * PERIOD * 1000).toISOString().slice(0, 7))).size).toBeGreaterThanOrEqual(20);
    const r = await verifyDisclosure(d, { published: published(hours, d.anchor) });
    expect(failed(r)).toEqual([]);
    expect(r.claim).toBe("Kept for at least 24 months: active in at least 20 months, never more than 45 days without a sealed hour");
    expect(r.shown[0]).toBe(`${ws.length} sealed hours, no more than 45 days apart, each showing only that the vault was open in it`);
    expect(r.checks.find((x) => x.name === "claim")?.detail).toMatch(new RegExp(`^${ws.length} sealed hours with presence signed by the vault's key`));
  });

  it("is refused for a history with a long gap, too few months, or one that stopped", async () => {
    // Nothing for about two months, a year ago.
    const gappy = await history("2022-01-10T09:00:00.000Z", 9, (day) => day > 1400 && day < 1470);
    await expect(made(params, gappy)).rejects.toThrow(/gap of more than 45 days after/);
    const sparse = await history("2022-01-10T09:00:00.000Z", 40);
    await expect(made({ ...params, maxGapDays: 60, activeMonths: 25 }, sparse)).rejects.toThrow(/fewer than 25/);
    const stopped = (await history("2022-01-10T09:00:00.000Z", 9)).filter((h) => h.hour < hourOf("2026-08-01T00:00:00.000Z"));
    await expect(made(params, stopped)).rejects.toThrow(/gap of more than 45 days/);
    expect(() => pickWitnesses({ ...params, months: 120, maxGapDays: 30 }, [], ISSUED, PERIOD)).toThrow(/too many sealed hours/);
  });

  it("fails when an hour is taken out, or the months are counted up", async () => {
    const hours = await history("2022-01-10T09:00:00.000Z", 9);
    const d = await made(params, hours);
    const c = d.statement.claim as Extract<HistoryStatement["claim"], { kind: "continuity" }>;
    const holes = { ...d.statement, claim: { ...c, witnesses: c.witnesses.filter((_, i) => i !== 5) } };
    expect(checkHistoryEvidence(holes).problem).toMatch(/more than 45 days apart/);
    const more = { ...d.statement, claim: { ...c, activeMonths: 25 } };
    expect(checkHistoryEvidence(more).problem).toMatch(/fewer than the 25 claimed/);
    const shuffled = { ...d.statement, claim: { ...c, witnesses: [...c.witnesses].reverse() } };
    expect(checkHistoryEvidence(shuffled).problem).toMatch(/not listed in order/);
    const old = { ...d.statement, claim: { ...c, witnesses: c.witnesses.slice(0, -3) } };
    expect(checkHistoryEvidence(old).problem).toMatch(/latest hour shown is more than 45 days before/);
  });
});

describe("a question about sealed history", () => {
  const ASKED = NOW - 60_000;
  const ask = (question: unknown, app = "app-0000001") => newProofRequest({ app, question, purpose: "To see this is a long-kept account", expiresInSeconds: 86_400, now: ASKED });

  it("has one canonical form and reads in plain words", () => {
    expect(cleanProofQuestion({ kind: "history", amount: 2, unit: "year" })).toEqual({ kind: "history", amount: 2, unit: "years" });
    expect(cleanProofQuestion({ kind: "continuity", months: "24", activeMonths: 20, maxGapDays: 45, field: "x" })).toEqual({ kind: "continuity", months: 24, activeMonths: 20, maxGapDays: 45 });
    expect(() => cleanProofQuestion({ kind: "history", amount: 2, unit: "weeks" })).toThrow(/days, months or years/);
    expect(() => cleanProofQuestion({ kind: "continuity", months: 12, activeMonths: 14, maxGapDays: 30 })).toThrow(/from 1 to 13/);
    expect(() => cleanProofQuestion({ kind: "continuity", months: 120, activeMonths: 100, maxGapDays: 30 })).toThrow(/too many sealed hours/);
    expect(describeProofQuestion(cleanProofQuestion({ kind: "history", amount: 2, unit: "years" }))).toBe("Does the owner's vault have sealed history going back at least 2 years?");
    expect(describeProofQuestion(cleanProofQuestion({ kind: "continuity", months: 24, activeMonths: 20, maxGapDays: 45 }))).toBe(
      "Has the owner kept their vault for at least 24 months, active in at least 20 different months, never more than 45 days without a sealed hour?",
    );
    expect(proofQuestionParts(cleanProofQuestion({ kind: "history", amount: 1, unit: "years" })).hidden).toContain("The first sealed hour, and how far back the history goes");
  });

  it("is answered with a proof that names the request, and checks for that request alone", async () => {
    const hours = await history("2022-01-10T09:00:00.000Z", 9);
    const key = await vaultSigningKey(VAULT);
    const r = ask({ kind: "continuity", months: 24, activeMonths: 20, maxGapDays: 45 });
    const answer = answerHistoryRequest(key, { origin: ORIGIN, periodSeconds: PERIOD, now: NOW }, r, "Claude", { hours });
    const d = { ...answer, anchor: anchorFor(answer.statement) };
    expect(d.statement.request).toMatchObject({ id: r.id, app: r.app, appName: "Claude", nonce: r.nonce });
    const res = await checkProofAnswer(d, r, { published: published(hours, d.anchor) });
    expect(failed(res)).toEqual([]);
    expect(res.request?.question).toBe(describeProofQuestion(r.question));
    expect(res.checks.find((c) => c.name === "request")?.detail).toContain("Only the sealed hours listed were shown, and nothing in the vault.");

    const again = ask(r.question);
    expect((await checkProofAnswer(d, again, { published: published(hours, d.anchor) })).checks.find((c) => c.name === "for")).toMatchObject({ ok: false, detail: "This proof answers another request, not this one." });
    const theirs = { ...r, app: "app-0000002" };
    expect((await checkProofAnswer(d, theirs, { published: published(hours, d.anchor) })).checks.find((c) => c.name === "for")?.detail).toBe("This proof was made for another app.");
    const asked = { ...r, question: cleanProofQuestion({ kind: "continuity", months: 24, activeMonths: 22, maxGapDays: 45 }) };
    expect((await checkProofAnswer(d, asked, { published: published(hours, d.anchor) })).checks.find((c) => c.name === "for")?.detail).toBe("This proof answers another question than the one asked.");
  });

  it("is answered only by a claim of that kind, length and day", async () => {
    const hours = await history("2022-01-10T09:00:00.000Z", 9);
    const d = await made({ kind: "history", amount: 2, unit: "years" }, hours);
    const c = d.statement.claim;
    expect(claimAnswersQuestion({ kind: "history", amount: 2, unit: "years" }, c, ISSUED)).toBeNull();
    expect(claimAnswersQuestion({ kind: "history", amount: 3, unit: "years" }, c, ISSUED)).toMatch(/length of history/);
    expect(claimAnswersQuestion({ kind: "history", amount: 2, unit: "years" }, c, "2026-12-02T12:00:00.000Z")).toMatch(/counted back from the day it was made/);
    expect(claimAnswersQuestion({ kind: "continuity", months: 24, activeMonths: 20, maxGapDays: 45 }, c, ISSUED)).toMatch(/not about the sealed history asked about/);
    expect(claimAnswersQuestion({ kind: "age", field: null, years: 18 }, c, ISSUED)).toMatch(/about sealed history/);
  });

  it("is refused once expired, and is not answered with a line of a memory", async () => {
    const hours = await history("2022-01-10T09:00:00.000Z", 9);
    const key = await vaultSigningKey(VAULT);
    const r = ask({ kind: "history", amount: 1, unit: "years" });
    expect(() => answerHistoryRequest(key, { origin: ORIGIN, periodSeconds: PERIOD, now: Date.parse(r.expiresAt) }, r, "Claude", { hours })).toThrow(/expired/);
    expect(() => answerHistoryRequest(key, { origin: ORIGIN, periodSeconds: PERIOD, now: NOW }, ask({ kind: "age", years: 18 }), "Claude", { hours })).toThrow(/not about sealed history/);
  });
});
