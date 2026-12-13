// Recovery through people you trust: the secret is split five ways, any three
// pieces give it back, two give nothing, a changed piece is named and left
// out, and a piece from before a new deal fits nothing.

import { describe, expect, it } from "vitest";
import { combine } from "shamir-secret-sharing";
import {
  checkRecoveryShape,
  combineRecoveryPieces,
  dealRecovery,
  DecryptError,
  defaultRecoveryThreshold,
  encodeBoxPublicKey,
  formatHolderLink,
  formatRequestCode,
  fromBase64Url,
  importKey,
  newBoxKeyPair,
  newRecoveryCode,
  newRecoveryRequest,
  newRecoverySecret,
  newVaultKey,
  normalizeRecoveryCode,
  openPieceWithCode,
  openPieceWithVault,
  openRecoveryRecord,
  openReturnedPiece,
  parseHolderLink,
  parseRequestCode,
  pieceCommitment,
  rebuildFromReturns,
  recoveryCheck,
  recoveryCodeAuth,
  recoveryCodeKey,
  RecoveryError,
  recoveryKeys,
  requestFingerprint,
  returnPiece,
  splitRecoverySecret,
  toBase64Url,
  toHex,
  unwrapFromRecovery,
  wrapForRecovery,
  type BoxKeyPair,
  type PieceRef,
  type RecoveryDeal,
  type RecoveryHolder,
  type RecoveryPiece,
} from "../src/index";

const PLAN = "plan-recovery-01";
const IDS = ["holder-ana", "holder-ben", "holder-cleo", "holder-dov", "holder-eli"];

/** Every way to pick k of the numbers 0..n-1. */
function subsets(n: number, k: number): number[][] {
  const out: number[][] = [];
  const walk = (from: number, picked: number[]) => {
    if (picked.length === k) return void out.push(picked);
    for (let i = from; i < n; i++) walk(i + 1, [...picked, i]);
  };
  walk(0, []);
  return out;
}

async function splitFive(threshold = 3, epoch = 1) {
  const secret = newRecoverySecret();
  const shares = await splitRecoverySecret(secret, 5, threshold);
  const commitments = Object.fromEntries(IDS.map((id, i) => [id, pieceCommitment(PLAN, epoch, id, shares[i])]));
  return { secret, shares, expect: { planId: PLAN, epoch, threshold, check: recoveryCheck(secret, PLAN, epoch), commitments } };
}

describe("splitting the recovery secret", () => {
  it("gives the secret back from every three of five", async () => {
    const { secret, shares, expect: want } = await splitFive();
    const picks = subsets(5, 3);
    expect(picks).toHaveLength(10);
    for (const pick of picks) {
      const r = await combineRecoveryPieces(pick.map((i) => ({ holderId: IDS[i], share: shares[i] })), want);
      expect(toHex(r.secret)).toBe(toHex(secret));
      expect(r.used).toEqual(pick.map((i) => IDS[i]));
      expect(r.rejected).toEqual([]);
    }
    // Four and five work as well, in any order.
    for (const pick of [...subsets(5, 4), [4, 2, 0, 3, 1]]) {
      const r = await combineRecoveryPieces(pick.map((i) => ({ holderId: IDS[i], share: shares[i] })), want);
      expect(toHex(r.secret)).toBe(toHex(secret));
    }
  });

  it("refuses every two of five, and every one", async () => {
    const { shares, expect: want } = await splitFive();
    for (const pick of [...subsets(5, 2), ...subsets(5, 1)]) {
      const err = await combineRecoveryPieces(pick.map((i) => ({ holderId: IDS[i], share: shares[i] })), want).catch((e) => e);
      expect(err).toBeInstanceOf(RecoveryError);
      expect(err).toMatchObject({ code: "too_few", have: pick.length, need: 3 });
    }
    // The same piece sent twice still counts once.
    const twice = [0, 0, 1].map((i) => ({ holderId: IDS[i], share: shares[i] }));
    await expect(combineRecoveryPieces(twice, want)).rejects.toMatchObject({ code: "too_few", have: 2 });
  });

  it("leaves two pieces with nothing: every value of the secret stays as likely as before", async () => {
    // With two real pieces in hand, a third is unknown. For each byte of the secret, the 256 values the
    // third piece's byte could take give 256 different secret bytes: each value exactly once. So two
    // pieces rule out nothing, for every pair of the five.
    const { shares } = await splitFive();
    for (const [a, b] of subsets(5, 2)) {
      const c = [0, 1, 2, 3, 4].find((i) => i !== a && i !== b)!;
      for (const at of [0, 17, 31]) {
        const seen = new Set<number>();
        for (let v = 0; v < 256; v++) {
          const guess = shares[c].slice();
          guess[at] = v;
          seen.add((await combine([shares[a], shares[b], guess]))[at]);
        }
        expect(seen.size).toBe(256);
      }
    }
    // And two pieces combined on their own do not give the secret.
    const { secret, shares: s2 } = await splitFive();
    for (const [a, b] of subsets(5, 2)) expect(toHex(await combine([s2[a], s2[b]]))).not.toBe(toHex(secret));
  });

  it("names a piece that was changed and goes on without it", async () => {
    const { secret, shares, expect: want } = await splitFive();
    for (let bad = 0; bad < 5; bad++) {
      for (const at of [0, 16, 32]) {
        const changed = shares[bad].slice();
        changed[at] ^= 1;
        const all = IDS.map((id, i) => ({ holderId: id, share: i === bad ? changed : shares[i] }));
        const r = await combineRecoveryPieces(all, want);
        expect(toHex(r.secret)).toBe(toHex(secret));
        expect(r.rejected).toEqual([IDS[bad]]);
        expect(r.used).not.toContain(IDS[bad]);
      }
    }
    // Three pieces, one of them changed: two good ones are not enough, and the bad one does not count.
    const changed = shares[1].slice();
    changed[5] ^= 0x80;
    const three = [0, 1, 2].map((i) => ({ holderId: IDS[i], share: i === 1 ? changed : shares[i] }));
    await expect(combineRecoveryPieces(three, want)).rejects.toMatchObject({ code: "too_few", have: 2, need: 3 });
    // A piece under another person's name fails its commitment too.
    const swapped = [0, 1, 2].map((i) => ({ holderId: IDS[i], share: shares[i === 2 ? 3 : i] }));
    await expect(combineRecoveryPieces(swapped, want)).rejects.toMatchObject({ code: "too_few", have: 2 });
  });

  it("does not let pieces of an earlier deal pass as this one", async () => {
    const old = await splitFive(3, 1);
    const now = await splitFive(3, 2);
    const oldPieces = [0, 1, 2].map((i) => ({ holderId: IDS[i], share: old.shares[i] }));
    await expect(combineRecoveryPieces(oldPieces, now.expect)).rejects.toMatchObject({ code: "too_few", have: 0 });
    // Even with the commitments of the old deal, the check value of the new one refuses the old secret.
    await expect(combineRecoveryPieces(oldPieces, { ...old.expect, check: now.expect.check })).rejects.toMatchObject({ code: "mismatch" });
    // Two old and one new piece, each with a commitment that fits it, combine to something that is not the secret.
    const mixed = [
      { holderId: IDS[0], share: old.shares[0] },
      { holderId: IDS[1], share: old.shares[1] },
      { holderId: IDS[2], share: now.shares[2] },
    ];
    const commitments = { ...old.expect.commitments, [IDS[2]]: now.expect.commitments[IDS[2]] };
    await expect(combineRecoveryPieces(mixed, { ...now.expect, epoch: 1, commitments: { ...commitments, [IDS[2]]: pieceCommitment(PLAN, 1, IDS[2], now.shares[2]) } })).rejects.toMatchObject({ code: "mismatch" });
  });

  it("offers two of three and a chosen threshold, and never one person alone", async () => {
    expect([3, 4, 5, 7].map(defaultRecoveryThreshold)).toEqual([2, 3, 3, 3]);
    const secret = newRecoverySecret();
    const three = await splitRecoverySecret(secret, 3, 2);
    for (const [a, b] of subsets(3, 2)) expect(toHex(await combine([three[a], three[b]]))).toBe(toHex(secret));
    const seven = await splitRecoverySecret(secret, 7, 5);
    expect(toHex(await combine(seven.slice(2)))).toBe(toHex(secret));
    expect(toHex(await combine(seven.slice(3)))).not.toBe(toHex(secret));
    expect(() => checkRecoveryShape(5, 1)).toThrow(/2 to 5/);
    expect(() => checkRecoveryShape(2, 2)).toThrow(/3 to 9 people/);
    expect(() => checkRecoveryShape(10, 3)).toThrow(RecoveryError);
    expect(() => checkRecoveryShape(5, 6)).toThrow(RecoveryError);
    await expect(splitRecoverySecret(new Uint8Array(16), 5, 3)).rejects.toThrow(/32 bytes/);
  });
});

describe("the recovery slot", () => {
  it("opens the vault key only with the secret of its own deal", async () => {
    const secret = newRecoverySecret();
    const vaultKey = newVaultKey();
    const k = await recoveryKeys(secret, PLAN, 3);
    expect(k.authToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(k.lookupId).toMatch(/^[0-9a-f]{32}$/);
    const wrapped = await wrapForRecovery(k.kek, vaultKey, PLAN, 3);
    expect(toHex(await unwrapFromRecovery(k.kek, wrapped, PLAN, 3))).toBe(toHex(vaultKey));
    // Another epoch, another vault or another secret gives other keys, and none of them opens it.
    await expect(unwrapFromRecovery(k.kek, wrapped, PLAN, 4)).rejects.toBeInstanceOf(DecryptError);
    const next = await recoveryKeys(secret, PLAN, 4);
    expect(next.lookupId).not.toBe(k.lookupId);
    expect(next.authToken).not.toBe(k.authToken);
    await expect(unwrapFromRecovery(next.kek, wrapped, PLAN, 3)).rejects.toBeInstanceOf(DecryptError);
    const other = await recoveryKeys(newRecoverySecret(), PLAN, 3);
    await expect(unwrapFromRecovery(other.kek, wrapped, PLAN, 3)).rejects.toBeInstanceOf(DecryptError);
    expect(wrapped).not.toContain(toBase64Url(vaultKey));
  });
});

describe("codes and links", () => {
  it("makes a code that reads aloud, and takes it back however it is typed", async () => {
    const code = newRecoveryCode();
    expect(code).toMatch(/^([0-9A-HJKMNP-TV-Z]{5}-){3}[0-9A-HJKMNP-TV-Z]{5}$/);
    expect(new Set(Array.from({ length: 50 }, newRecoveryCode)).size).toBe(50);
    expect(normalizeRecoveryCode(code.toLowerCase().replace(/-/g, " "))).toBe(code);
    expect(normalizeRecoveryCode("ol1i0-00000-00000-00000")).toBe("01110-00000-00000-00000");
    expect(normalizeRecoveryCode("ABCDE-12345")).toBeNull();
    expect(normalizeRecoveryCode("UUUUU-UUUUU-UUUUU-UUUUU")).toBeNull();
    const key = await recoveryCodeKey(code, "holder-dov");
    expect(key).toHaveLength(32);
    expect(toHex(await recoveryCodeKey(code.toLowerCase(), "holder-dov"))).toBe(toHex(key));
    // The same code gives another key for another person, and the token says nothing about the key.
    expect(toHex(await recoveryCodeKey(code, "holder-eli"))).not.toBe(toHex(key));
    expect(await recoveryCodeAuth(key)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await recoveryCodeAuth(key)).not.toBe(toBase64Url(key));
    await expect(recoveryCodeKey("nope", "holder-dov")).rejects.toMatchObject({ code: "wrong_code" });
  });

  it("reads a holder link whole, as its last part, or as the id alone", () => {
    const link = formatHolderLink("https://sigilvault.fun/", "holder-dov");
    expect(link).toBe("https://sigilvault.fun/recover/help#hold=holder-dov");
    expect(parseHolderLink(link)).toBe("holder-dov");
    expect(parseHolderLink("#hold=holder-dov")).toBe("holder-dov");
    expect(parseHolderLink(" holder-dov ")).toBe("holder-dov");
    expect(() => parseHolderLink("https://sigilvault.fun/recover/help")).toThrow(RecoveryError);
  });

  it("carries the new device's key in the request code, with a check against copying errors", () => {
    const req = newRecoveryRequest();
    expect(req.code.startsWith("sigil_recover.")).toBe(true);
    expect(parseRequestCode(` ${req.code}\n`)).toEqual({ requestId: req.id, publicKey: req.publicKey });
    expect(req.code).toBe(formatRequestCode(req.id, req.publicKey));
    expect(requestFingerprint(req.publicKey)).toMatch(/^([0-9A-F]{4} ){4}[0-9A-F]{4}$/);
    expect(requestFingerprint(req.publicKey)).not.toBe(requestFingerprint(newRecoveryRequest().publicKey));
    // A key put in by someone else no longer matches the check.
    const forged = req.code.split(".");
    forged[2] = encodeBoxPublicKey(newBoxKeyPair().publicKey);
    expect(() => parseRequestCode(forged.join("."))).toThrow(/damaged/);
    expect(() => parseRequestCode("sigil_vault.abc.def")).toThrow(/sigil_recover/);
    // Nothing secret is in the code.
    expect(req.code).not.toContain(toBase64Url(req.pair.secretKey));
    expect(req.code).not.toContain(req.pollSecret);
  });
});

// ---------------------------------------------------------------- a whole deal

interface People {
  holders: RecoveryHolder[];
  pairs: Record<string, BoxKeyPair>;
  codes: Record<string, string>;
}

/** Three people with a vault and two with a code. */
async function fivePeople(): Promise<People> {
  const pairs: Record<string, BoxKeyPair> = {};
  const codes: Record<string, string> = {};
  const holders: RecoveryHolder[] = [];
  for (const [i, id] of IDS.entries()) {
    if (i < 3) {
      pairs[id] = newBoxKeyPair();
      holders.push({ id, label: id.slice(7), kind: "vault", publicKey: encodeBoxPublicKey(pairs[id].publicKey), codeKey: null });
    } else {
      codes[id] = newRecoveryCode();
      holders.push({ id, label: id.slice(7), kind: "code", publicKey: null, codeKey: toBase64Url(await recoveryCodeKey(codes[id], id)) });
    }
  }
  return { holders, pairs, codes };
}

async function openFor(deal: RecoveryDeal, people: People, id: string): Promise<RecoveryPiece> {
  const h = deal.holders.find((x) => x.id === id)!;
  const ref: PieceRef = { planId: deal.id, epoch: deal.epoch, holderId: id, sealed: h.sealed };
  return h.kind === "vault" ? openPieceWithVault(people.pairs[id], ref) : openPieceWithCode(await recoveryCodeKey(people.codes[id], id), ref);
}

describe("a deal", () => {
  it("gives each person a piece only they can open, and the server nothing it can", async () => {
    const people = await fivePeople();
    const vaultKey = newVaultKey();
    const deal = await dealRecovery({ planId: PLAN, epoch: 1, owner: "Sam", threshold: 3, holders: people.holders, vaultKey });
    expect(deal).toMatchObject({ id: PLAN, epoch: 1, threshold: 3 });
    expect(deal.holders.map((h) => h.kind)).toEqual(["vault", "vault", "vault", "code", "code"]);
    expect(Object.keys(deal.commitments)).toEqual(IDS);

    const pieces = await Promise.all(IDS.map((id) => openFor(deal, people, id)));
    for (const [i, p] of pieces.entries()) {
      expect(p).toMatchObject({ planId: PLAN, epoch: 1, holderId: IDS[i], threshold: 3, total: 5, owner: "Sam", check: deal.check });
      expect(p.commitments).toEqual(deal.commitments);
    }
    // Nobody opens another person's piece: not with their vault, not with their code.
    expect(() => openPieceWithVault(people.pairs[IDS[0]], { planId: PLAN, epoch: 1, holderId: IDS[1], sealed: deal.holders[1].sealed })).toThrow(DecryptError);
    expect(() => openPieceWithVault(people.pairs[IDS[0]], { planId: PLAN, epoch: 1, holderId: IDS[0], sealed: deal.holders[1].sealed })).toThrow(DecryptError);
    const wrongCode = await recoveryCodeKey(people.codes[IDS[3]], IDS[4]);
    await expect(openPieceWithCode(wrongCode, { planId: PLAN, epoch: 1, holderId: IDS[4], sealed: deal.holders[4].sealed })).rejects.toBeInstanceOf(DecryptError);
    // A sealed piece moved to another epoch does not open.
    expect(() => openPieceWithVault(people.pairs[IDS[0]], { planId: PLAN, epoch: 2, holderId: IDS[0], sealed: deal.holders[0].sealed })).toThrow(DecryptError);

    // What goes to the server holds no piece, no secret, no code key and no vault key in readable form.
    const wire = JSON.stringify(deal);
    for (const p of pieces) expect(wire).not.toContain(p.share);
    expect(wire).not.toContain(toBase64Url(vaultKey));
    for (const h of people.holders) if (h.codeKey) expect(wire).not.toContain(h.codeKey);
    for (const c of Object.values(people.codes)) expect(wire).not.toContain(c);
    expect(deal.holders[3].auth).toBe(await recoveryCodeAuth(fromBase64Url(people.holders[3].codeKey!)));

    // Any three pieces rebuild the secret, the secret opens the slot, and the slot holds the vault key.
    for (const pick of subsets(5, 3)) {
      const r = await combineRecoveryPieces(pick.map((i) => ({ holderId: IDS[i], share: fromBase64Url(pieces[i].share) })), pieces[pick[0]]);
      const k = await recoveryKeys(r.secret, PLAN, 1);
      expect(k.lookupId).toBe(deal.lookupId);
      expect(k.authToken).toBe(deal.authToken);
      expect(toHex(await unwrapFromRecovery(k.kek, deal.wrappedKey, PLAN, 1))).toBe(toHex(vaultKey));
    }

    // The owner's record opens under the vault key, with the code keys kept for the next deal.
    const record = await openRecoveryRecord(await importKey(vaultKey), PLAN, deal.ownerBox);
    expect(record).toMatchObject({ v: 1, epoch: 1, owner: "Sam", threshold: 3 });
    expect(record.holders).toEqual(people.holders);
    await expect(openRecoveryRecord(await importKey(newVaultKey()), PLAN, deal.ownerBox)).rejects.toBeInstanceOf(DecryptError);
  });

  it("rebuilds on a new device from three yeses, each sealed to that device and that request", async () => {
    const people = await fivePeople();
    const vaultKey = newVaultKey();
    const deal = await dealRecovery({ planId: PLAN, epoch: 1, owner: "Sam", threshold: 3, holders: people.holders, vaultKey });
    const req = newRecoveryRequest();
    const { requestId, publicKey } = parseRequestCode(req.code);
    const back = async (id: string): Promise<PieceRef> => ({ planId: PLAN, epoch: 1, holderId: id, sealed: returnPiece(await openFor(deal, people, id), requestId, publicKey) });

    const two = [await back(IDS[0]), await back(IDS[3])];
    await expect(rebuildFromReturns(req.pair, req.id, two)).rejects.toMatchObject({ code: "too_few", have: 2, need: 3 });
    await expect(rebuildFromReturns(req.pair, req.id, [])).rejects.toMatchObject({ code: "too_few", have: 0, need: null });

    const three = [...two, await back(IDS[4])];
    const r = await rebuildFromReturns(req.pair, req.id, three);
    expect(r).toMatchObject({ planId: PLAN, epoch: 1, threshold: 3, total: 5, owner: "Sam", rejected: [] });
    expect(r.used.sort()).toEqual([IDS[0], IDS[3], IDS[4]].sort());
    const k = await recoveryKeys(r.secret, r.planId, r.epoch);
    expect(toHex(await unwrapFromRecovery(k.kek, deal.wrappedKey, PLAN, 1))).toBe(toHex(vaultKey));

    // Another device cannot open what came back, and a yes for one request is no yes for another.
    const other = newRecoveryRequest();
    await expect(rebuildFromReturns(other.pair, req.id, three)).rejects.toMatchObject({ code: "too_few", have: 0 });
    expect(() => openReturnedPiece(req.pair, other.id, three[0])).toThrow(DecryptError);
    // The sealed yes does not show the piece.
    const piece = await openFor(deal, people, IDS[0]);
    expect(three[0].sealed).not.toContain(piece.share);
  });

  it("leaves out a person who sends back something else, and still rebuilds from three good ones", async () => {
    const people = await fivePeople();
    const deal = await dealRecovery({ planId: PLAN, epoch: 1, owner: "Sam", threshold: 3, holders: people.holders, vaultKey: newVaultKey() });
    const req = newRecoveryRequest();
    const good = async (id: string): Promise<PieceRef> => ({ planId: PLAN, epoch: 1, holderId: id, sealed: returnPiece(await openFor(deal, people, id), req.id, req.publicKey) });

    // One person changes their piece and its commitment to match: alone in a deal nobody else agrees with.
    const mine = await openFor(deal, people, IDS[1]);
    const bytes = fromBase64Url(mine.share);
    bytes[3] ^= 0xff;
    const forged: RecoveryPiece = { ...mine, share: toBase64Url(bytes), commitments: { ...mine.commitments, [IDS[1]]: pieceCommitment(PLAN, 1, IDS[1], bytes) } };
    const bad: PieceRef = { planId: PLAN, epoch: 1, holderId: IDS[1], sealed: returnPiece(forged, req.id, req.publicKey) };
    // Another changes only the piece: it no longer matches its own commitment, and is not read at all.
    const lazy: PieceRef = { planId: PLAN, epoch: 1, holderId: IDS[2], sealed: returnPiece({ ...(await openFor(deal, people, IDS[2])), share: toBase64Url(bytes) }, req.id, req.publicKey) };

    await expect(rebuildFromReturns(req.pair, req.id, [await good(IDS[0]), bad, await good(IDS[3])])).rejects.toMatchObject({ code: "too_few", have: 2, need: 3 });
    const r = await rebuildFromReturns(req.pair, req.id, [await good(IDS[0]), bad, lazy, await good(IDS[3]), await good(IDS[4])]);
    expect(r.used.sort()).toEqual([IDS[0], IDS[3], IDS[4]].sort());
    expect(r.rejected.sort()).toEqual([IDS[1], IDS[2]].sort());
  });

  it("deals again with a new secret: pieces from before fit nothing, and a person taken out holds nothing", async () => {
    const people = await fivePeople();
    const vaultKey = newVaultKey();
    const first = await dealRecovery({ planId: PLAN, epoch: 1, owner: "Sam", threshold: 3, holders: people.holders, vaultKey });
    const before = await Promise.all(IDS.map((id) => openFor(first, people, id)));

    // Eli is taken out and Fay comes in, with a vault.
    const fay = newBoxKeyPair();
    const holders: RecoveryHolder[] = [...people.holders.slice(0, 4), { id: "holder-fay", label: "fay", kind: "vault", publicKey: encodeBoxPublicKey(fay.publicKey), codeKey: null }];
    const second = await dealRecovery({ planId: PLAN, epoch: 2, owner: "Sam", threshold: 3, holders, vaultKey });
    expect(second.lookupId).not.toBe(first.lookupId);
    expect(second.authToken).not.toBe(first.authToken);
    expect(second.check).not.toBe(first.check);
    expect(Object.keys(second.commitments)).not.toContain(IDS[4]);

    // Dov's code still opens Dov's new piece: nothing had to be handed over again.
    const now = [
      ...(await Promise.all(IDS.slice(0, 4).map((id) => openFor(second, people, id)))),
      openPieceWithVault(fay, { planId: PLAN, epoch: 2, holderId: "holder-fay", sealed: second.holders[4].sealed }),
    ];
    const fresh = await combineRecoveryPieces(now.slice(2).map((p) => ({ holderId: p.holderId, share: fromBase64Url(p.share) })), now[0]);
    const k2 = await recoveryKeys(fresh.secret, PLAN, 2);
    expect(toHex(await unwrapFromRecovery(k2.kek, second.wrappedKey, PLAN, 2))).toBe(toHex(vaultKey));

    // Three old pieces still give the old secret, and it opens nothing of the new deal.
    const old = await combineRecoveryPieces(before.slice(0, 3).map((p) => ({ holderId: p.holderId, share: fromBase64Url(p.share) })), before[0]);
    expect(toHex(old.secret)).not.toBe(toHex(fresh.secret));
    const k1 = await recoveryKeys(old.secret, PLAN, 1);
    expect(k1.lookupId).toBe(first.lookupId);
    await expect(unwrapFromRecovery(k1.kek, second.wrappedKey, PLAN, 2)).rejects.toBeInstanceOf(DecryptError);
    const k1as2 = await recoveryKeys(old.secret, PLAN, 2);
    expect(k1as2.lookupId).not.toBe(second.lookupId);
    await expect(unwrapFromRecovery(k1as2.kek, second.wrappedKey, PLAN, 2)).rejects.toBeInstanceOf(DecryptError);
    // Old pieces are refused against the new deal, also mixed with new ones.
    const mixed = [before[0], before[1], now[2]].map((p) => ({ holderId: p.holderId, share: fromBase64Url(p.share) }));
    await expect(combineRecoveryPieces(mixed, now[0])).rejects.toMatchObject({ code: "too_few", have: 1 });
    // Eli's old piece is in no commitment of the new deal.
    await expect(combineRecoveryPieces([{ holderId: IDS[4], share: fromBase64Url(before[4].share) }, ...mixed.slice(2)], now[0])).rejects.toMatchObject({ code: "too_few" });
  });

  it("refuses a deal that one person could open, or that names someone twice", async () => {
    const people = await fivePeople();
    const base = { planId: PLAN, epoch: 1, owner: "Sam", vaultKey: newVaultKey() };
    await expect(dealRecovery({ ...base, threshold: 1, holders: people.holders })).rejects.toThrow(/2 to 5/);
    await expect(dealRecovery({ ...base, threshold: 2, holders: people.holders.slice(0, 2) })).rejects.toThrow(/3 to 9 people/);
    await expect(dealRecovery({ ...base, threshold: 3, holders: [...people.holders.slice(0, 4), people.holders[0]] })).rejects.toThrow(/listed twice/);
    await expect(dealRecovery({ ...base, threshold: 3, holders: [...people.holders.slice(0, 4), { ...people.holders[0], id: "holder-twin" }] })).rejects.toThrow(/same vault/);
    await expect(dealRecovery({ ...base, threshold: 3, holders: [...people.holders.slice(0, 4), { ...people.holders[4], codeKey: null }] })).rejects.toThrow(/code is missing/);
    await expect(dealRecovery({ ...base, epoch: 0, threshold: 3, holders: people.holders })).rejects.toThrow(RecoveryError);
    // Two of three is allowed.
    const small = await dealRecovery({ ...base, threshold: 2, holders: people.holders.slice(0, 3) });
    expect(small.holders).toHaveLength(3);
  });
});
