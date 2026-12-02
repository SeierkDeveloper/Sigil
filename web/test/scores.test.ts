// Privacy scores shared between owners: the vault computes an app's score
// from its own log and shares it as a proof; the site checks it against the
// log it sealed, counts one per vault and app, and adds them up into a public
// picture that hides every log, folder and owner behind it.

import { beforeEach, describe, expect, it } from "vitest";
import {
  makeScoreDisclosure,
  parseDisclosure,
  scoreAppFor,
  scoreClaimFor,
  scoreSigningKey,
  scoreStatementHash,
  shareableScore,
  vaultSigningKey,
  verifyDisclosure,
  type ScoreDisclosure,
} from "@sigil/core";
import { dumpDb, harness, ORIGIN, readerFor, signedUp, type Harness } from "./helpers";
import * as ops from "../src/vault/ops";
import * as scores from "../src/vault/scoreOps";
import { sealPending } from "../src/server/seal";
import { serverConfig } from "../src/server/config";
import { scorePicture, scoreStatus } from "../src/server/scores";

let h: Harness;
beforeEach(() => {
  h = harness();
});

const base = () => ({ origin: ORIGIN, periodSeconds: serverConfig.sealSeconds });
/** Seals everything logged so far, as if the hour were over. */
const sealNow = () => sealPending(h.db, Date.now() + 2 * 3600_000);

const published = (api: ReturnType<Harness["browser"]>["api"]) => async (hours: number[]) => {
  const r = await api.post<{ roots: Record<string, string> }>("seals/roots", { hours });
  return new Map(Object.entries(r.roots).map(([k, v]) => [Number(k), v]));
};

const statusFrom = async (hash: string) => {
  const r = await h.raw("GET", `scores/status/${hash.slice(2)}`);
  if (r.status === 404) return null;
  return ((await r.json()) as { status: { state: "counted"; endedAt: string | null } }).status;
};

/** An owner with two memories, Cursor connected to their folder, and Cursor's search and one read through the connector. */
async function ownerWithCursor() {
  const o = await signedUp(h);
  await ops.createMemory(o.b.api, o.data.folders[0], { title: "Trip CANARY-trip", body: "Rome in May." });
  await ops.createMemory(o.b.api, o.data.folders[0], { title: "Garden", body: "Plant tomatoes." });
  const { appKey, appId } = await ops.connectApp(o.b.api, o.vault, { name: "Cursor at work", kind: "cursor" }, [o.data.folders[0]]);
  const reader = readerFor(h, appKey);
  const hit = (await reader.search("trip"))[0];
  await reader.read([hit.id]);
  const data = await ops.loadVault(o.b.api, o.vault);
  const app = data.apps.find((a) => a.id === appId)!;
  return { ...o, data, app, appId, appKey };
}

const picture = async () => (await (await h.raw("GET", "scores")).json()) as ReturnType<typeof scorePicture>;

describe("sharing an app's privacy score", () => {
  it("is checked against the sealed log, counted once its hour is sealed, and shows nothing of the log, the folders or the owner", async () => {
    const o = await ownerWithCursor();
    const mine = await scores.shareScore(o.b.api, o.vault, o.data, o.app, "app", { base: base() });
    // One of two memories read in full (15), one folder (5), one active day (1): 79.
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ appId: o.appId, app: { id: "cursor", name: "Cursor" }, score: 79, level: "regular", state: "counted", sealed: false });

    // Not sealed yet: the public picture does not count it.
    expect((await picture()).apps).toEqual([]);
    sealNow();
    const p = await picture();
    expect(p.owners).toBe(1);
    expect(p.apps).toHaveLength(1);
    expect(p.apps[0]).toMatchObject({ id: "cursor", name: "Cursor", owners: 1, median: 79, levels: { light: 0, regular: 1, heavy: 0 } });
    expect(p.apps[0].parts.map((x) => [x.key, x.average])).toEqual([
      ["reads", 15],
      ["folders", 5],
      ["protected", 0],
      ["often", 1],
      ["writes", 0],
    ]);

    // Anyone opens the proof by its link and checks it against the site's seals and its word on the score.
    const res = await h.raw("GET", `proofs/${mine[0].id}`);
    expect(res.status).toBe(200);
    const text = await res.text();
    const d = parseDisclosure(text) as ScoreDisclosure;
    expect(d.version).toBe(4);
    expect(d.anchor?.kind).toBe("disclose");
    const visitor = h.browser();
    const r = await verifyDisclosure(d, { published: published(visitor.api), scoreStatus: statusFrom });
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r.claim).toBe("One owner's privacy score for Cursor: 79 of 100, regular reader");

    // Signed by a key made for this app alone: not the vault's key, and nothing in it names the vault, a memory or a folder.
    const vaultKey = (await vaultSigningKey(o.vault.raw)).publicKey;
    expect(d.statement.signingKey).not.toBe(vaultKey);
    expect(d.statement.signingKey).toBe((await scoreSigningKey(o.vault.raw, { id: "cursor" })).publicKey);
    const pub = JSON.stringify(await picture()) + text;
    expect(pub).not.toContain(vaultKey);
    expect(pub).not.toContain(o.appId);
    expect(pub).not.toContain(o.data.folders[0].id);
    expect(pub).not.toContain(o.data.folders[0].name);
    for (const m of (await ops.loadVault(o.b.api, o.vault)).memories) expect(pub).not.toContain(m.id);
    expect(pub).not.toContain("CANARY-trip");
    expect(dumpDb(h.db)).not.toContain("CANARY-trip");

    // The vault keeps the share in its own list, and the log holds the statement's hash.
    const data = await ops.loadVault(o.b.api, o.vault);
    expect(data.sharedScores[0]).toMatchObject({ id: mine[0].id, state: "counted", sealed: true });
    const log = await o.b.api.get<{ entries: { kind: string; memoryId: string | null }[] }>("log?limit=50");
    expect(log.entries.some((e) => e.kind === "disclose" && e.memoryId === scoreStatementHash(d.statement))).toBe(true);
  });

  it("can be signed with the vault's own key, by choice", async () => {
    const o = await ownerWithCursor();
    await scores.shareScore(o.b.api, o.vault, o.data, o.app, "vault", { base: base() });
    sealNow();
    const id = (await ops.loadVault(o.b.api, o.vault)).sharedScores[0].id;
    const d = parseDisclosure(await (await h.raw("GET", `proofs/${id}`)).text()) as ScoreDisclosure;
    expect(d.statement).toMatchObject({ signer: "vault", signingKey: (await vaultSigningKey(o.vault.raw)).publicKey });
  });

  it("refuses a score that is not the one the sealed log gives, a forged one, and one for an app of another vault", async () => {
    const o = await ownerWithCursor();
    const issuedAt = new Date().toISOString();
    const pub = scoreAppFor(o.app);
    const key = await scoreSigningKey(o.vault.raw, pub);
    const quiet = shareableScore({ entries: [], memoryFolder: new Map(), folders: [], readable: 2, issuedAt });
    expect(() => scoreClaimFor(pub, quiet, issuedAt)).toThrow(/no score to share/);

    // A better score than the log gives: one search and no read.
    const better = shareableScore({ entries: [{ kind: "index", memoryId: null, count: 2, at: issuedAt }], memoryFolder: new Map(), folders: [], readable: 2, issuedAt });
    const lie = makeScoreDisclosure(key, { ...base(), issuedAt }, "app", scoreClaimFor(pub, better, issuedAt));
    const r1 = await o.b.api.post("scores", { id: "score-lie-000001", appId: o.appId, proof: JSON.stringify(lie) }).catch((e: Error) => e);
    expect(String(r1)).toMatch(/not the one this site computes from your read log/);

    // The same numbers as the log, changed after signing.
    const honest = await (async () => {
      const entries = (await o.b.api.get<{ entries: { kind: string; memoryId: string | null; count: number; at: string }[] }>(`log?app=${o.appId}&limit=1000`)).entries;
      const memoryFolder = new Map(o.data.memories.map((m) => [m.id, m.folderId]));
      return makeScoreDisclosure(key, { ...base(), issuedAt }, "app", scoreClaimFor(pub, shareableScore({ entries, memoryFolder, folders: [], readable: 2, issuedAt }), issuedAt));
    })();
    const changed = { ...honest, statement: { ...honest.statement, claim: { ...honest.statement.claim, score: 100, level: "light", parts: { reads: 0, folders: 0, protected: 0, often: 0, writes: 0 } } } };
    const r2 = await o.b.api.post("scores", { id: "score-forged-0001", appId: o.appId, proof: JSON.stringify(changed) }).catch((e: Error) => e);
    expect(String(r2)).toMatch(/not signed by the key it names/);

    // Says it is the vault's key, but it is not.
    const posing = makeScoreDisclosure(key, { ...base(), issuedAt }, "vault", honest.statement.claim);
    const r3 = await o.b.api.post("scores", { id: "score-posing-001", appId: o.appId, proof: JSON.stringify(posing) }).catch((e: Error) => e);
    expect(String(r3)).toMatch(/not signed by this vault's key|it is not/);

    // Another vault cannot share a score against this vault's app.
    const other = await signedUp(h);
    const r4 = await other.b.api.post("scores", { id: "score-other-0001", appId: o.appId, proof: JSON.stringify(honest) }).catch((e: Error) => e);
    expect(String(r4)).toMatch(/app was not found/);

    // Made for another site, or long ago.
    const elsewhere = makeScoreDisclosure(key, { origin: "https://elsewhere.example", periodSeconds: serverConfig.sealSeconds, issuedAt }, "app", honest.statement.claim);
    expect(String(await o.b.api.post("scores", { id: "score-elsewhere1", appId: o.appId, proof: JSON.stringify(elsewhere) }).catch((e: Error) => e))).toMatch(/another site/);
    const old = new Date(Date.now() - 3600_000).toISOString();
    const stale = makeScoreDisclosure(key, { ...base(), issuedAt: old }, "app", scoreClaimFor(pub, shareableScore({ entries: [{ kind: "read", memoryId: "x", count: 1, at: old }], memoryFolder: new Map(), folders: [], readable: 2, issuedAt: old }), old));
    expect(String(await o.b.api.post("scores", { id: "score-stale-00001", appId: o.appId, proof: JSON.stringify(stale) }).catch((e: Error) => e))).toMatch(/too long ago/);

    // The honest one is taken, once.
    await o.b.api.post("scores", { id: "score-honest-001", appId: o.appId, proof: JSON.stringify(honest) });
    expect(String(await o.b.api.post("scores", { id: "score-honest-002", appId: o.appId, proof: JSON.stringify(honest) }).catch((e: Error) => e))).toMatch(/shared already/);
    sealNow();
    expect((await picture()).apps[0].owners).toBe(1);
  });

  it("cannot be inflated: one counted score per vault and app, one per key, and only from owners who shared", async () => {
    const a = await ownerWithCursor();
    await scores.shareScore(a.b.api, a.vault, a.data, a.app, "app", { base: base() });
    // Sharing again replaces the vault's earlier score: still one owner.
    const again = await scores.shareScore(a.b.api, a.vault, a.data, a.app, "app", { base: base() });
    expect(again.filter((s) => s.state === "counted")).toHaveLength(1);
    // A second Cursor in the same vault counts as the same vault.
    const second = await ops.connectApp(a.b.api, a.vault, { name: "Cursor at home", kind: "cursor" }, [a.data.folders[0]]);
    await readerFor(h, second.appKey).listFolders();
    const data = await ops.loadVault(a.b.api, a.vault);
    await scores.shareScore(a.b.api, a.vault, data, data.apps.find((x) => x.id === second.appId)!, "app", { base: base() });
    // A second owner counts; an owner who connected Cursor but did not share does not.
    const b = await ownerWithCursor();
    await scores.shareScore(b.b.api, b.vault, b.data, b.app, "app", { base: base() });
    await ownerWithCursor();
    sealNow();

    const p = await picture();
    expect(p.apps.map((x) => [x.id, x.owners])).toEqual([["cursor", 2]]);
    expect(p.owners).toBe(2);
    expect(p.apps[0].proofs).toHaveLength(2);
    // Owner a's latest score (a folder list, nothing read) and owner b's: 99 and 79.
    expect(p.apps[0].proofs.map((x) => x.score).sort()).toEqual([79, 99]);
    expect(p.apps[0].median).toBe(89);

    // Every replaced proof still says so, and only the latest counts.
    const rows = h.db.prepare("SELECT hash, state FROM shared_scores WHERE user_id = (SELECT user_id FROM shared_scores ORDER BY created_at LIMIT 1) ORDER BY created_at").all() as { hash: string; state: string }[];
    expect(rows.map((r) => r.state)).toEqual(["replaced", "replaced", "counted"]);
    expect(scoreStatus(h.db, rows[0].hash)?.state).toBe("replaced");

    // The database itself holds one counted score per vault and app.
    const dup = () => h.db.prepare("UPDATE shared_scores SET state = 'counted' WHERE hash = ?").run(rows[0].hash);
    expect(dup).toThrow(/UNIQUE/);

    // The filter for one app gives the same, with every proof.
    const one = (await (await h.raw("GET", "scores?app=cursor")).json()) as ReturnType<typeof scorePicture>;
    expect(one.apps).toHaveLength(1);
    expect(one.apps[0].owners).toBe(2);
    expect((await h.raw("GET", "scores?app=%3Cscript%3E")).status).toBe(400);
    // A connector reads the same picture through its reader, without its key.
    const seen = await readerFor(h, b.appKey).appScores("cursor");
    expect(seen.apps.map((x) => [x.id, x.owners, x.median])).toEqual([["cursor", 2, 89]]);
  });

  it("stops counting when withdrawn, after 90 days, or when the vault is gone, and its check then fails", async () => {
    const o = await ownerWithCursor();
    const [s] = await scores.shareScore(o.b.api, o.vault, o.data, o.app, "app", { base: base() });
    const b = await ownerWithCursor();
    await scores.shareScore(b.b.api, b.vault, b.data, b.app, "app", { base: base() });
    sealNow();
    const text = await (await h.raw("GET", `proofs/${s.id}`)).text();
    const d = parseDisclosure(text) as ScoreDisclosure;
    const hash = scoreStatementHash(d.statement);
    expect(scoreStatus(h.db, hash)).toEqual({ state: "counted", endedAt: null });

    // Ninety days on, it no longer counts, and says when it stopped.
    expect(scoreStatus(h.db, hash, Date.now() + 91 * 86_400_000)?.state).toBe("expired");
    expect(scorePicture(h.db, { nowMs: Date.now() + 91 * 86_400_000 }).apps).toEqual([]);
    expect(scorePicture(h.db).apps[0].owners).toBe(2);

    expect((await picture()).apps[0].owners).toBe(2);
    const left = await scores.withdrawScore(o.b.api, s.id);
    expect(left[0]).toMatchObject({ id: s.id, state: "withdrawn" });
    expect((await h.raw("GET", `proofs/${s.id}`)).status).toBe(404);
    const r = await verifyDisclosure(d, { published: published(h.browser().api), scoreStatus: statusFrom });
    expect(r.ok).toBe(false);
    expect(r.checks.find((c) => c.name === "shared")?.detail).toMatch(/withdrew it/);
    const log = await o.b.api.get<{ entries: { kind: string; memoryId: string | null }[] }>("log?limit=50");
    expect(log.entries.some((e) => e.kind === "disclose" && e.memoryId === `withdrawn-${s.id}`)).toBe(true);

    // A vault that is deleted takes its scores with it.
    expect((await picture()).apps[0].owners).toBe(1);
    h.db.prepare("DELETE FROM users WHERE id = (SELECT user_id FROM shared_scores WHERE state = 'counted')").run();
    expect((await picture()).apps).toEqual([]);
  });

  it("is refused for a revoked app and for an app that did nothing", async () => {
    const o = await signedUp(h);
    const { appId } = await ops.connectApp(o.b.api, o.vault, { name: "Helper", kind: "other" }, [o.data.folders[0]]);
    const data = await ops.loadVault(o.b.api, o.vault);
    const app = data.apps.find((a) => a.id === appId)!;
    await expect(scores.shareScore(o.b.api, o.vault, data, app, "app", { base: base() })).rejects.toThrow(/no score to share/);
    await o.b.api.post(`apps/${appId}/revoke`, {});
    const issuedAt = new Date().toISOString();
    const pub = scoreAppFor(app);
    const s = shareableScore({ entries: [{ kind: "index", memoryId: null, count: 1, at: issuedAt }], memoryFolder: new Map(), folders: [], readable: 0, issuedAt });
    const d = makeScoreDisclosure(await scoreSigningKey(o.vault.raw, pub), { ...base(), issuedAt }, "app", scoreClaimFor(pub, s, issuedAt));
    expect(String(await o.b.api.post("scores", { id: "score-revoked-01", appId, proof: JSON.stringify(d) }).catch((e: Error) => e))).toMatch(/revoked/);
    expect((await h.raw("GET", "scores/mine")).status).toBe(401);
  });
});
