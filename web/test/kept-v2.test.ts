// Sigil Kept v2: official links and the link check, signed team updates, team wallets read from a stub
// chain, events for followers and the pushes they get, and the monthly card's numbers.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { keptSigningKey, keptUpdateHolds, signKeptUpdate, type KeptUpdateStatement } from "@sigil/core";
import { harness, type Harness } from "./helpers";
import { chainStub, siteStub } from "./kept-helpers";
import { setDb } from "../src/server/db";
import { addRecord, recordsFor, upsertToken, KEPT_CHAIN_ID } from "../src/server/kept";
import { approveClaim, createClaim, revokeToken, runClaimCheck } from "../src/server/keptflow";
import { rpcClient } from "../src/server/keptchain";
import {
  cardStats,
  checkLink,
  claimByKey,
  eventsOf,
  follow,
  followerCount,
  keptWatchTick,
  linksOf,
  movesOf,
  newClaimKey,
  normalizeLink,
  postUpdate,
  sendPushes,
  setLinks,
  setWallets,
  unfollow,
  updatesOf,
  vapidKeys,
  walletsOf,
  watchWallet,
  type PushSender,
} from "../src/server/keptwatch";

const DAY = 86_400_000;
const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const TEAM = "0x9999999999999999999999999999999999999999";
const POOL = "0x7777777777777777777777777777777777777777";
const BUYER = "0x8888888888888888888888888888888888888888";
const site = "https://alpha.example";

let h: Harness;
beforeEach(() => {
  h = harness();
  setDb(h.db);
  process.env.SIGIL_NODE_ALLOW_PRIVATE = "off";
});
afterEach(() => {
  setDb(null);
  delete process.env.SIGIL_KEPT_VAPID_PUBLIC;
  delete process.env.SIGIL_KEPT_VAPID_PRIVATE;
});

function listToken(address: string, name: string, symbol: string) {
  upsertToken(h.db, { address, name, symbol, liquidityUsd: 50_000, volumeUsd: 20_000, pools: 1, links: [] });
}

async function verified(address = A, name = "Alpha", symbol = "ALP", web = site, nowMs = Date.now()) {
  listToken(address, name, symbol);
  const { claim, key } = createClaim(h.db, { address, website: web, x: "alpha_team" }, nowMs);
  const pages = siteStub({ [`${web}/.well-known/sigil-kept.txt`]: { body: claim.proofToken }, [`${web}/`]: { body: address } });
  await runClaimCheck(h.db, claim.id, pages.fetch);
  approveClaim(h.db, claim.id, nowMs);
  return { claim, key, pages };
}

function statement(key: string, over: Partial<KeptUpdateStatement> = {}, at = new Date()): KeptUpdateStatement {
  return { v: 1, type: "sigil-kept-update", chainId: KEPT_CHAIN_ID, token: A, title: "Staking opens Friday", body: "Stake ALP on alpha.example/stake from Friday 12:00 UTC.", at: at.toISOString(), signingKey: keptSigningKey(key).publicKey, ...over };
}

describe("official links", () => {
  it("reads links and addresses the way they are matched", () => {
    expect(normalizeLink("https://www.Alpha.example/Stake/?ref=1#x")).toMatchObject({ value: "alpha.example/Stake", address: false });
    expect(normalizeLink("alpha.example")).toMatchObject({ value: "alpha.example", url: "https://alpha.example" });
    expect(normalizeLink("https://twitter.com/Alpha_Team/status/1")).toMatchObject({ value: "x.com/alpha_team" });
    expect(normalizeLink("@Alpha_Team")).toMatchObject({ value: "x.com/alpha_team" });
    expect(normalizeLink("https://github.com/Alpha/Core/tree/main")).toMatchObject({ value: "github.com/alpha/core" });
    expect(normalizeLink("discord.gg/AbC123")).toMatchObject({ value: "discord.gg/AbC123" }); // invite codes keep their case
    expect(normalizeLink(TEAM.toUpperCase().replace("0X", "0x"))).toMatchObject({ value: TEAM, address: true });
    expect(normalizeLink("javascript:alert(1)")).toBeNull();
    expect(normalizeLink("not a link")).toBeNull();
  });

  it("are added and removed only with the claim key and the site file in place, each as a sealed record", async () => {
    const { key, pages } = await verified();
    const add = [
      { kind: "discord", value: "https://discord.gg/AbC123", label: "Community" },
      { kind: "contract", value: B, label: "Staking contract" },
      { kind: "app", value: "https://app.alpha.example", label: "" },
    ];
    await expect(setLinks(h.db, { address: A, key: "nope", add }, pages.fetch)).rejects.toThrow(/claim key/);
    await expect(setLinks(h.db, { address: A, key, add }, siteStub({}).fetch)).rejects.toThrow(/site check/);
    await expect(setLinks(h.db, { address: A, key, add: [{ kind: "wallet", value: "https://x.example" }] }, pages.fetch)).rejects.toThrow(/0x address/);
    await expect(setLinks(h.db, { address: A, key, add: [{ kind: "website", value: "http://alpha.example" }] }, pages.fetch)).rejects.toThrow(/https/);
    const links = await setLinks(h.db, { address: A, key, add }, pages.fetch);
    expect(links.map((l) => [l.kind, l.label])).toEqual([
      ["discord", "Community"],
      ["contract", "Staking contract"],
      ["app", "App"],
    ]);
    expect(recordsFor(h.db, A).filter((r) => r.kind === "link")).toHaveLength(3);
    // The same link twice is kept once; removing takes it off the list.
    await setLinks(h.db, { address: A, key, add: [{ kind: "discord", value: "discord.gg/AbC123" }] }, pages.fetch);
    expect(linksOf(h.db, A)).toHaveLength(3);
    const after = await setLinks(h.db, { address: A, key, remove: [links[0].id] }, pages.fetch);
    expect(after.map((l) => l.kind)).toEqual(["contract", "app"]);
  });

  it("checks a pasted link or address: official, on the team's site, close to it, listed but unclaimed, or nowhere", async () => {
    const { key, pages } = await verified();
    await setLinks(h.db, { address: A, key, add: [{ kind: "discord", value: "https://discord.gg/AbC123" }, { kind: "contract", value: B, label: "Staking" }] }, pages.fetch);
    await setWallets(h.db, { address: A, key, add: [{ wallet: TEAM, label: "Team" }] }, pages.fetch);
    listToken("0x3333333333333333333333333333333333333333", "Alpha", "ALP"); // a copy with the same name

    const contract = checkLink(h.db, A.toUpperCase().replace("0X", "0x"));
    expect(contract.matches.map((m) => m.kind)).toEqual(["token"]);
    expect(checkLink(h.db, "https://discord.gg/AbC123").matches[0]).toMatchObject({ kind: "discord", source: "Listed by the team as official" });
    expect(checkLink(h.db, "discord.gg/abc123").matches).toEqual([]); // another invite
    expect(checkLink(h.db, B).matches[0]).toMatchObject({ kind: "contract", label: "Staking" });
    expect(checkLink(h.db, TEAM).matches[0]).toMatchObject({ kind: "wallet", source: "Named by the team as a team wallet" });
    expect(checkLink(h.db, "x.com/ALPHA_TEAM").matches[0]).toMatchObject({ kind: "x", source: "Proven by the team when it claimed the token" });
    expect(checkLink(h.db, "https://alpha.example").matches[0]).toMatchObject({ kind: "website" });

    const page = checkLink(h.db, "https://alpha.example/airdrop");
    expect(page.matches).toEqual([]);
    expect(page.sameSite[0]).toMatchObject({ label: "alpha.example" });

    const copy = checkLink(h.db, "https://alpha-claim.example/airdrop");
    expect(copy.matches).toEqual([]);
    expect(copy.lookalikes[0]).toMatchObject({ label: "alpha.example", source: "Looks close to the team's official website" });
    expect(checkLink(h.db, "https://alhpa.example").lookalikes).toHaveLength(1);
    expect(checkLink(h.db, "https://alpha.example.co").lookalikes).toHaveLength(1);
    expect(checkLink(h.db, "https://unrelated.example").lookalikes).toEqual([]);

    expect(checkLink(h.db, "0x3333333333333333333333333333333333333333").listed).toMatchObject({ name: "Alpha" });
    expect(checkLink(h.db, "hello there")).toMatchObject({ value: null, matches: [] });

    // A withdrawn verification takes the team's list with it.
    revokeToken(h.db, A, "Test");
    expect(checkLink(h.db, "https://discord.gg/AbC123").matches).toEqual([]);
  });
});

describe("signed team updates", () => {
  it("signs and checks with the key the claim key gives, and nothing else", async () => {
    const key = "k".repeat(43);
    const s = statement(key);
    const sig = signKeptUpdate(key, s);
    expect(keptUpdateHolds(s, sig)).toBe(true);
    expect(keptUpdateHolds({ ...s, title: "Staking opens Monday" }, sig)).toBe(false);
    expect(keptSigningKey(key).publicKey).toBe(keptSigningKey(` ${key} `).publicKey);
    expect(() => signKeptUpdate("other".padEnd(43, "x"), s)).toThrow(/another signing key/);
  });

  it("posts only with a valid signature from this claim's key, at the time it says, and records and announces it", async () => {
    const { key, pages } = await verified();
    const s = statement(key);
    const sig = signKeptUpdate(key, s);
    await expect(postUpdate(h.db, { address: A, key, statement: { ...s, title: "Changed" }, signature: sig }, pages.fetch)).rejects.toThrow(/signature/);
    const other = "o".repeat(43);
    const foreign = statement(other);
    await expect(postUpdate(h.db, { address: A, key, statement: foreign, signature: signKeptUpdate(other, foreign) }, pages.fetch)).rejects.toThrow(/this claim's key/);
    const old = statement(key, {}, new Date(Date.now() - 3_600_000));
    await expect(postUpdate(h.db, { address: A, key, statement: old, signature: signKeptUpdate(key, old) }, pages.fetch)).rejects.toThrow(/time/);
    const extra = { ...s, link: "x" } as unknown as KeptUpdateStatement;
    await expect(postUpdate(h.db, { address: A, key, statement: extra, signature: sig }, pages.fetch)).rejects.toThrow(/not a Kept update/);
    const u = await postUpdate(h.db, { address: A, key, statement: s, signature: sig }, pages.fetch);
    expect(updatesOf(h.db, A)[0]).toMatchObject({ id: u.id, signature: sig });
    expect(recordsFor(h.db, A).find((r) => r.kind === "update")?.record).toMatchObject({ title: "Staking opens Friday", signature: sig, signingKey: s.signingKey });
    expect(eventsOf(h.db, A)[0]).toMatchObject({ kind: "update", title: "Alpha, Staking opens Friday", url: `/kept/${A}#update-${u.id}` });
  });
});

describe("team wallets", () => {
  const T0 = Date.UTC(2026, 10, 1); // block n is at T0 + n seconds in the stub
  const e18 = 10n ** 18n;

  it("are named with the key, read from a week back, and only moves after naming are news", async () => {
    const named = T0 + 10 * DAY;
    const { key, pages } = await verified(A, "Alpha", "ALP", site, named);
    await expect(setWallets(h.db, { address: A, key, add: [{ wallet: TEAM, label: "" }] }, pages.fetch)).rejects.toThrow(/name it/);
    await expect(setWallets(h.db, { address: A, key, add: [{ wallet: A, label: "Token" }] }, pages.fetch)).rejects.toThrow(/own contract/);
    const [w] = await setWallets(h.db, { address: A, key, add: [{ wallet: TEAM, label: "Team" }] }, pages.fetch, named);
    expect(w.watchFrom).toBe(named - 7 * DAY);
    const b = (ms: number) => Math.floor((ms - T0) / 1000);
    const logs = [
      { address: A, from: TEAM, to: POOL, amount: 5n * e18, block: b(named - 8 * DAY), tx: "0x" + "1".repeat(64) }, // before the week: not read
      { address: A, from: TEAM, to: POOL, amount: 1_000n * e18, block: b(named - 2 * DAY), tx: "0x" + "2".repeat(64) }, // history
      { address: A, from: BUYER, to: TEAM, amount: 50n * e18, block: b(named - DAY), tx: "0x" + "3".repeat(64) },
      { address: B, from: TEAM, to: POOL, amount: 9n * e18, block: b(named + 60), tx: "0x" + "4".repeat(64) }, // another token
      { address: A, from: TEAM, to: BUYER, amount: 2_500_000n * e18, block: b(named + 120), tx: "0x" + "5".repeat(64) }, // news
    ];
    const chain = chainStub({ head: b(named + 3_600_000), genesisMs: T0, logs, maxRange: 400_000, balances: { [TEAM]: 7_000n * e18 } });
    const rpc = rpcClient("http://chain.test", { fetch: chain.fetch, backoffMs: 0 });
    const found = await watchWallet(h.db, walletsOf(h.db, A)[0], { rpc, now: named + 3_600_000 });
    expect(found).toBe(1);
    const moves = movesOf(h.db, w.id);
    expect(moves.map((m) => [m.dir, m.amount])).toEqual([
      ["out", (2_500_000n * e18).toString()],
      ["in", (50n * e18).toString()],
      ["out", (1_000n * e18).toString()],
    ]);
    const after = walletsOf(h.db, A)[0];
    expect(after.balance).toBe((7_000n * e18).toString());
    expect(after.lastOutAt).toBe(T0 + b(named + 120) * 1000);
    const [ev] = eventsOf(h.db, A);
    expect(ev).toMatchObject({ kind: "move", title: "Alpha, team wallet sent ALP", body: "Team sent 2,500,000 ALP to 0x8888...8888." });

    // The next round reads only new blocks, and a move it already has is not news twice.
    const ranges = chain.ranges.length;
    chain.state.head += 100;
    expect(await watchWallet(h.db, walletsOf(h.db, A)[0], { rpc, now: named + 3_700_000 })).toBe(0);
    expect(chain.ranges.slice(ranges).every(([from]) => from > b(named + 3_600_000))).toBe(true);
    expect(eventsOf(h.db, A)).toHaveLength(1);
  });

  it("keeps up to ten, and drops a removed one from the round", async () => {
    const { key, pages } = await verified();
    const many = Array.from({ length: 11 }, (_, i) => ({ wallet: `0x${(i + 16).toString(16).padStart(40, "a")}`, label: `W${i}` }));
    await expect(setWallets(h.db, { address: A, key, add: many }, pages.fetch)).rejects.toThrow(/up to 10/);
    const [w] = await setWallets(h.db, { address: A, key, add: [{ wallet: TEAM, label: "Team" }] }, pages.fetch);
    await setWallets(h.db, { address: A, key, remove: [w.id] }, pages.fetch);
    expect(walletsOf(h.db, A)).toEqual([]);
  });
});

describe("following a token", () => {
  const sub = { endpoint: "https://fcm.googleapis.com/fcm/send/abc123", keys: { p256dh: "B".repeat(87), auth: "a".repeat(22) } };

  it("follows verified tokens with a browser's push address only, and unfollows", async () => {
    await verified();
    listToken(B, "Beta", "BET");
    expect(() => follow(h.db, B, sub)).toThrow(/verified/);
    expect(() => follow(h.db, A, { ...sub, endpoint: "https://evil.example/push" })).toThrow(/push address/);
    expect(() => follow(h.db, A, { ...sub, endpoint: "http://fcm.googleapis.com/x" })).toThrow(/push address/);
    follow(h.db, A, sub);
    follow(h.db, A, sub);
    expect(followerCount(h.db, A)).toBe(1);
    unfollow(h.db, A, sub.endpoint);
    expect(followerCount(h.db, A)).toBe(0);
  });

  it("pushes each new event once, drops a subscription the service says is gone, and never sends stale news", async () => {
    const { key, pages } = await verified();
    follow(h.db, A, sub);
    follow(h.db, A, { ...sub, endpoint: "https://web.push.apple.com/gone" });
    const s = statement(key);
    await postUpdate(h.db, { address: A, key, statement: s, signature: signKeptUpdate(key, s) }, pages.fetch);
    const sent: { endpoint: string; payload: string }[] = [];
    const send: PushSender = async (to, payload) => {
      if (to.endpoint.endsWith("/gone")) throw Object.assign(new Error("Gone"), { statusCode: 410 });
      sent.push({ endpoint: to.endpoint, payload });
      return { statusCode: 201 };
    };
    expect(await sendPushes(h.db, send)).toMatchObject({ events: 1, sent: 1, dropped: 1 });
    expect(JSON.parse(sent[0].payload)).toMatchObject({ title: "Alpha, Staking opens Friday", url: expect.stringContaining(`/kept/${A}#update-`) });
    expect(followerCount(h.db, A)).toBe(1);
    expect(await sendPushes(h.db, send)).toMatchObject({ events: 0, sent: 0 });
    // An event from two days ago is marked, not sent.
    h.db.prepare("INSERT INTO kept_events (id, address, kind, ref, title, body, url, at) VALUES ('old', ?, 'update', 'old', 't', 'b', '/kept', ?)").run(A, Date.now() - 2 * DAY);
    expect(await sendPushes(h.db, send)).toMatchObject({ events: 1, sent: 0 });
  });

  it("makes its VAPID keys once, or takes them from the settings", () => {
    const made = vapidKeys(h.db);
    expect(vapidKeys(h.db)).toEqual(made);
    process.env.SIGIL_KEPT_VAPID_PUBLIC = "pub";
    process.env.SIGIL_KEPT_VAPID_PRIVATE = "priv";
    expect(vapidKeys(h.db)).toEqual({ publicKey: "pub", privateKey: "priv" });
  });

  it("turns promise periods that break after the start into events, in the five-minute round", async () => {
    await verified();
    const now = Date.now();
    expect(await keptWatchTick(h.db, { now, send: async () => ({ statusCode: 201 }), force: true })).toMatch(/0 broken/);
    addRecord(h.db, A, "period", "p1:0", { promise: "p1", kind: "burn", period: 0, from: new Date(now - DAY).toISOString(), to: new Date(now).toISOString(), result: "broken" }, now + 1000);
    addRecord(h.db, A, "period", "p1:1", { promise: "p1", kind: "burn", period: 1, result: "kept" }, now + 1000);
    expect(await keptWatchTick(h.db, { now: now + 5 * 60_000, send: async () => ({ statusCode: 201 }) })).toMatch(/1 broken/);
    expect(eventsOf(h.db, A).map((e) => e.kind)).toEqual(["broken"]);
    // Within four minutes of the last round it does not run again.
    expect(await keptWatchTick(h.db, { now: now + 6 * 60_000 })).toBeNull();
  });
});

describe("the team's key and the monthly card", () => {
  it("opens the team's tools only with its key, and only on a verified token", async () => {
    const { key } = await verified();
    expect(claimByKey(h.db, A, key).token.address).toBe(A);
    expect(() => claimByKey(h.db, A, "x")).toThrow(/claim key/);
    listToken(B, "Beta", "BET");
    expect(() => claimByKey(h.db, B, key)).toThrow(/not verified/);
  });

  it("gives a lost key's team a new one: the old stops, the new opens and signs", async () => {
    const { key } = await verified();
    const fresh = newClaimKey(h.db, A);
    expect(fresh.key).not.toBe(key);
    expect(() => claimByKey(h.db, A, key)).toThrow(/claim key/);
    expect(claimByKey(h.db, A, fresh.key).token.address).toBe(A);
    expect(fresh.publicKey).toBe(keptSigningKey(fresh.key).publicKey);
    listToken(B, "Beta", "BET");
    expect(() => newClaimKey(h.db, B)).toThrow(/not verified/);
  });

  it("adds up the month: days verified, periods kept, updates, and how long each team wallet has held", async () => {
    const start = Date.UTC(2026, 11, 1, 9);
    const { key, pages } = await verified(A, "Alpha", "ALP", site, start);
    const now = Date.UTC(2026, 11, 20, 9);
    const [w] = await setWallets(h.db, { address: A, key, add: [{ wallet: TEAM, label: "Team" }] }, pages.fetch, start);
    h.db.prepare("UPDATE kept_wallets SET scan_time = ?, last_out_at = ? WHERE id = ?").run(now, Date.UTC(2026, 11, 5, 9), w.id);
    const c = cardStats(h.db, A, now)!;
    expect(c).toMatchObject({ month: "December 2026", daysVerified: 20, promises: { kept: 0, decided: 0, running: 0 }, updatesThisMonth: 0 });
    expect(c.wallets).toEqual([{ label: "Team", heldDays: 15, since: Date.UTC(2026, 11, 5, 9) }]);
    listToken(B, "Beta", "BET");
    expect(cardStats(h.db, B, now)).toBeNull();
  });
});
