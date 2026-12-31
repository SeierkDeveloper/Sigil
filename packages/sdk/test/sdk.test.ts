// The consent flow against a stand-in window, and the client against a
// stand-in server that holds only ciphertext.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appKeys,
  buildMemory,
  createApp,
  createFolder,
  encryptMemory,
  formatAppKey,
  importKey,
  newAppSecret,
  newVaultKey,
  type Fetcher,
} from "@sigil/core";
import { appScores, consentUrl, requestAccess, SigilAccessError, SigilClient, type AppScores } from "../src/index";

const VAULT = "https://vault.example";
const APP = "https://notes.example";

function fakeWindow() {
  const listeners = new Set<(e: MessageEvent) => void>();
  const popup = { closed: false };
  const opened: string[] = [];
  const w = {
    location: { origin: APP },
    crypto: globalThis.crypto,
    open: (url: string) => (opened.push(url), popup as unknown as Window),
    addEventListener: (_: string, fn: (e: MessageEvent) => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: (e: MessageEvent) => void) => listeners.delete(fn),
  };
  const post = (origin: string, data: unknown) => {
    for (const fn of [...listeners]) fn({ origin, data } as MessageEvent);
  };
  const state = () => new URL(opened[0]).searchParams.get("state")!;
  return { w: w as unknown as Window, popup, opened, post, state, listeners };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("requestAccess", () => {
  it("opens the consent window with the app's own origin and a fresh state", async () => {
    const f = fakeWindow();
    const p = requestAccess({ vault: `${VAULT}/vault`, appName: "  Notes  ", suggest: true, window: f.w });
    const url = new URL(f.opened[0]);
    expect(url.origin + url.pathname).toBe(`${VAULT}/vault/authorize`);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ name: "Notes", origin: APP, suggest: "1" });
    expect(f.state()).toMatch(/^[A-Za-z0-9_-]{32}$/);
    f.post(VAULT, { type: "sigil:denied", state: f.state() });
    await expect(p).rejects.toMatchObject({ code: "denied" });
    expect(f.listeners.size).toBe(0);
  });

  it("takes the key only from the vault's origin and for this request", async () => {
    const f = fakeWindow();
    const p = requestAccess({ vault: VAULT, appName: "Notes", window: f.w });
    const key = formatAppKey("webapp123456", newAppSecret());
    f.post("https://evil.example", { type: "sigil:authorized", state: f.state(), appKey: key });
    f.post(VAULT, { type: "sigil:authorized", state: "another-request-state-000000", appKey: key });
    f.post(VAULT, { type: "sigil:authorized", state: f.state(), appKey: key });
    await expect(p).resolves.toEqual({ appKey: key, vault: VAULT, memory: false, appName: "Notes" });
  });

  it("fails plainly when the window is blocked, closed, silent or sends a bad key", async () => {
    const blocked = fakeWindow();
    (blocked.w as unknown as { open: () => null }).open = () => null;
    await expect(requestAccess({ vault: VAULT, appName: "Notes", window: blocked.w })).rejects.toMatchObject({ code: "blocked" });

    const closed = fakeWindow();
    const p1 = requestAccess({ vault: VAULT, appName: "Notes", window: closed.w });
    closed.popup.closed = true;
    vi.advanceTimersByTime(500);
    await expect(p1).rejects.toBeInstanceOf(SigilAccessError);

    const silent = fakeWindow();
    const p2 = requestAccess({ vault: VAULT, appName: "Notes", window: silent.w, timeoutMs: 1000 });
    vi.advanceTimersByTime(1001);
    await expect(p2).rejects.toMatchObject({ code: "timeout" });

    const bad = fakeWindow();
    const p3 = requestAccess({ vault: VAULT, appName: "Notes", window: bad.w });
    bad.post(VAULT, { type: "sigil:authorized", state: bad.state(), appKey: "not-a-key" });
    await expect(p3).rejects.toMatchObject({ code: "invalid" });

    await expect(requestAccess({ vault: "nope", appName: "Notes", window: fakeWindow().w })).rejects.toMatchObject({ code: "invalid" });
  });

  it("builds the consent address", () => {
    expect(consentUrl("https://vault.example/x", "N", APP, "s".repeat(20))).toBe(`${VAULT}/vault/authorize?name=N&origin=https%3A%2F%2Fnotes.example&state=${"s".repeat(20)}`);
    expect(new URL(consentUrl(VAULT, "N", APP, "s".repeat(20), false, true)).searchParams.get("memory")).toBe("1");
  });

  it("asks for a memory of its own, and says whether the person gave one", async () => {
    const f = fakeWindow();
    const p = requestAccess({ vault: VAULT, appName: "Tutor", memory: true, window: f.w });
    expect(new URL(f.opened[0]).searchParams.get("memory")).toBe("1");
    const key = formatAppKey("webapp123456", newAppSecret());
    f.post(VAULT, { type: "sigil:authorized", state: f.state(), appKey: key, memory: true });
    await expect(p).resolves.toEqual({ appKey: key, vault: VAULT, memory: true, appName: "Tutor" });
  });

  it("asks to be told of changes, and says what the person chose", async () => {
    for (const yes of [true, false]) {
      const f = fakeWindow();
      const p = requestAccess({ vault: VAULT, appName: "Tutor", live: true, window: f.w });
      expect(new URL(f.opened[0]).searchParams.get("live")).toBe("1");
      const key = formatAppKey("webapp123456", newAppSecret());
      f.post(VAULT, { type: "sigil:authorized", state: f.state(), appKey: key, live: yes });
      await expect(p).resolves.toEqual({ appKey: key, vault: VAULT, memory: false, live: yes, appName: "Tutor" });
    }
  });
});

describe("client.on", () => {
  const change = (seq: number) => ({ id: `event-${String(seq).padStart(4, "0")}`, seq, kind: "created", place: "vault", orgId: null, folderId: "folder-0001", memoryId: `memory-${String(seq).padStart(4, "0")}`, version: "2030-01-01T00:00:00.000Z", at: "2030-01-01T00:00:00.000Z" });

  /** A node that serves these frames once, then keeps the connection open and quiet. */
  function node(frames: [string, unknown][]) {
    const acks: unknown[] = [];
    const opened: string[] = [];
    const fetcher: Fetcher = async (input, init = {}) => {
      const url = new URL(input);
      if (url.pathname.endsWith("/live/ack")) return acks.push(JSON.parse(String(init.body))), Response.json({ ok: true });
      if (!url.pathname.endsWith("/live")) return new Response("", { status: 404 });
      opened.push(url.searchParams.get("sub")!);
      const all = [["hello", {}] as [string, unknown], ...(opened.length === 1 ? frames : [])];
      const body = new ReadableStream<Uint8Array>({
        start: (c) => c.enqueue(new TextEncoder().encode(all.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(""))),
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    };
    const client = new SigilClient({ vault: VAULT, appKey: formatAppKey("webapp123456", newAppSecret()), fetch: fetcher });
    return { client, acks, opened };
  }
  beforeEach(() => vi.useRealTimers());

  it("calls the handler for each change in order, once, and keeps its place under the name it was given", async () => {
    const n = node([["change", change(1)], ["change", change(2)], ["change", change(2)], ["change", change(3)]]);
    const got: [number, string][] = [];
    const sub = n.client.on("change", async (e) => void got.push([e.seq, e.memoryId]), { name: "server" });
    await vi.waitFor(() => expect(n.acks).toHaveLength(1));
    expect(got).toEqual([[1, "memory-0001"], [2, "memory-0002"], [3, "memory-0003"]]);
    expect(n.acks[0]).toMatchObject({ sub: "server", seq: 3 });
    expect(n.opened).toEqual(["server"]);
    await sub.close();
  });

  it("does not acknowledge a change whose handler failed, and says so", async () => {
    const n = node([["change", change(1)], ["change", change(2)]]);
    const errors: string[] = [];
    n.client.on("error", (e) => void errors.push(e.message));
    const sub = n.client.on("change", async (e) => {
      if (e.seq === 2) throw new Error("the disk is full");
    });
    await vi.waitFor(() => expect(n.acks).toHaveLength(1));
    expect(n.acks[0]).toMatchObject({ sub: "main", seq: 1 });
    expect(errors).toEqual(["the disk is full"]);
    await sub.close();
  });

  it("never passes over changes that are gone: resync has its handler, or it is an error", async () => {
    const gone: [string, unknown][] = [["resync", { after: 4, upTo: 9, wakes: 0 }]];
    const quiet = node(gone);
    const errors: unknown[] = [];
    quiet.client.on("error", (e) => void errors.push((e as { code?: string }).code));
    const a = quiet.client.on("change", () => undefined);
    await vi.waitFor(() => expect(errors).toEqual(["resync"]));
    await a.close();
    const heard = node(gone);
    const seen: unknown[] = [];
    const b = heard.client.on("resync", (r) => void seen.push(r));
    await vi.waitFor(() => expect(heard.acks).toHaveLength(1));
    expect(seen).toEqual([{ after: 4, upTo: 9, wakes: 0 }]);
    expect(heard.acks[0]).toMatchObject({ seq: 9, listed: true });
    await b.close();
  });
});

describe("SigilClient", () => {
  it("reads only what it was given and decrypts it in the page", async () => {
    vi.useRealTimers();
    const vaultKey = await importKey(newVaultKey());
    const { stored: work, folder } = await createFolder(vaultKey, "Work");
    const memory = buildMemory({ title: "Launch plan", body: "Ship on a Tuesday." }, folder.id);
    const stored = await encryptMemory(folder, memory);
    const app = await createApp(vaultKey, { name: "Notes (notes.example)", kind: "web" }, [folder]);
    const token = (await appKeys(await secretOf(app.appKey))).authToken;
    const seen: string[] = [];
    const fetcher: Fetcher = async (input, init = {}) => {
      const url = new URL(input);
      seen.push(`${init.method} ${url.pathname} ${init.body ?? ""}`);
      if (new Headers(init.headers).get("authorization") !== `Bearer ${token}`) return Response.json({ error: "revoked" }, { status: 401 });
      const folders = [{ id: work.id, meta: work.meta, wrappedKey: app.stored.grants[0].wrappedKey, count: 1 }];
      if (url.pathname.endsWith("/folders")) return Response.json({ folders });
      if (url.pathname.endsWith("/index")) return Response.json({ folders, memories: [{ id: stored.id, folderId: stored.folderId, head: stored.head }] });
      if (url.pathname.endsWith("/read")) return Response.json({ folders, memories: [stored], missing: [] });
      return new Response("", { status: 404 });
    };
    const client = new SigilClient({ vault: VAULT, appKey: app.appKey, fetch: fetcher });
    expect(await client.folders()).toEqual([{ id: work.id, name: "Work", memories: 1 }]);
    expect((await client.search("tuesday")).map((r) => r.title)).toEqual(["Launch plan"]);
    expect((await client.read([memory.id])).memories[0].body).toBe("Ship on a Tuesday.");
    expect(seen.join("\n")).not.toContain("tuesday");
    expect(seen.every((s) => s.includes("/api/connector/v1/"))).toBe(true);
    const revoked = new SigilClient({ vault: VAULT, appKey: formatAppKey("webapp000000", newAppSecret()), fetch: fetcher });
    await expect(revoked.folders()).rejects.toMatchObject({ status: 401 });
  });
});

describe("proof requests", () => {
  it("ask a question sealed for the vault, read the answer and check it against the request", async () => {
    vi.useRealTimers();
    const { answerProofRequest, openProofRequest, proofRequestKey, sealProofAnswer, vaultSigningKey } = await import("@sigil/core");
    const { hash, prove, closeBb } = await import("../../core/test/fixtures/zk");
    const vaultKey = await importKey(newVaultKey());
    const app = await createApp(vaultKey, { name: "Shop (shop.example)", kind: "web" }, []);
    const secret = await secretOf(app.appKey);
    const key = await proofRequestKey(secret);
    const stored = new Map<string, { box: string; expiresAt: string; answer: string | null }>();
    const sent: string[] = [];
    const fetcher: Fetcher = async (input, init = {}) => {
      const url = new URL(input);
      if (typeof init.body === "string") sent.push(init.body);
      if (init.method === "POST" && url.pathname.endsWith("/proof-requests")) {
        const b = JSON.parse(String(init.body)) as { id: string; box: string; expiresAt: string };
        stored.set(b.id, { box: b.box, expiresAt: b.expiresAt, answer: null });
        return Response.json({ request: { id: b.id, state: "waiting" } }, { status: 201 });
      }
      const m = /\/proof-requests\/([^/]+)$/.exec(url.pathname);
      if (m && stored.has(m[1])) {
        const r = stored.get(m[1])!;
        return Response.json({ request: { id: m[1], state: r.answer ? "answered" : "waiting", box: r.box, answer: r.answer, anchor: null, expiresAt: r.expiresAt, createdAt: "", decidedAt: null } });
      }
      return new Response("", { status: 404 });
    };
    const client = new SigilClient({ vault: VAULT, appKey: app.appKey, fetch: fetcher });
    const asked = await client.requestProof({ question: { kind: "number", field: "Income", min: "50,000" }, purpose: "CANARY: a rental check", expiresInMinutes: 60 });
    expect(asked.question).toEqual({ kind: "number", field: "Income", min: "50000", max: null });
    expect(sent.join("\n")).not.toContain("CANARY");
    expect((await client.proofAnswer(asked.id)).state).toBe("waiting");

    // The owner's vault opens it with the key it shares with the app, and answers.
    const opened = await openProofRequest(key, asked.app, asked.id, stored.get(asked.id)!.box);
    const signing = await vaultSigningKey(Uint8Array.from({ length: 32 }, (_, i) => i + 3));
    const proof = await answerProofRequest({ hash, prove }, signing, { origin: VAULT, periodSeconds: 3600 }, opened, "Shop", { field: "Income", value: "87,350" });
    stored.get(asked.id)!.answer = await sealProofAnswer(key, asked.app, asked.id, proof);

    const status = await client.proofAnswer(asked.id);
    expect(status.state).toBe("answered");
    expect(status.proof?.statement.request).toMatchObject({ id: asked.id, appName: "Shop", nonce: asked.nonce });
    const checked = await client.checkProof(status.proof!, asked, { zk: { verify: async () => true } });
    expect(checked.pendingSeal).toBe(true);
    expect(checked.claim).toBe("Income is at least 50,000");
    // Asked again, the first answer is not the answer to the second request.
    const again = await client.requestProof({ question: { kind: "number", field: "Income", min: 50000 }, purpose: "A rental check" });
    expect((await client.checkProof(status.proof!, again, { zk: { verify: async () => true } })).checks.find((c) => c.name === "for")?.ok).toBe(false);
    await closeBb();
  }, 60_000);
});

describe("a question about sealed history", () => {
  it("is answered with a few sealed hours, never the first, and checked in the page in full", async () => {
    vi.useRealTimers();
    const { answerHistoryRequest, fromHex32, hex32, merkleProof, merkleRoot, openProofRequest, presenceLeaf, proofRequestKey, randomBytes, sealProofAnswer, signPresence, toHex, vaultSigningKey } = await import("@sigil/core");
    const vaultKey = await importKey(newVaultKey());
    const app = await createApp(vaultKey, { name: "Forum (forum.example)", kind: "web" }, []);
    const key = await proofRequestKey(await secretOf(app.appKey));
    const signing = await vaultSigningKey(Uint8Array.from({ length: 32 }, (_, i) => i + 5));
    // The vault was open about every ten days for three years, each hour sealed among others.
    const now = Math.floor(Date.now() / 3_600_000);
    const hours = [];
    for (let h = now - 3 * 365 * 24; h < now - 24; h += 10 * 24) {
      const entry = { id: `presence-${h}`, at: new Date(h * 3_600_000 + 1000).toISOString(), salt: toHex(randomBytes(32)), sig: signPresence(signing, VAULT, h, 3600) };
      const leaves = [hex32(randomBytes(32)), presenceLeaf(entry)].map(fromHex32);
      hours.push({ hour: h, entry, index: 1, proof: merkleProof(leaves, 1).map(hex32), root: hex32(merkleRoot(leaves)) });
    }
    const roots = new Map(hours.map((h) => [h.hour, h.root]));
    const stored = new Map<string, { box: string; expiresAt: string; answer: string | null }>();
    const fetcher: Fetcher = async (input, init = {}) => {
      const url = new URL(input);
      if (url.pathname === "/api/seals/roots") {
        const asked = (JSON.parse(String(init.body)) as { hours: number[] }).hours;
        return Response.json({ roots: Object.fromEntries(asked.filter((h) => roots.has(h)).map((h) => [h, roots.get(h)])) });
      }
      if (init.method === "POST" && url.pathname.endsWith("/proof-requests")) {
        const b = JSON.parse(String(init.body)) as { id: string; box: string; expiresAt: string };
        stored.set(b.id, { box: b.box, expiresAt: b.expiresAt, answer: null });
        return Response.json({ request: { id: b.id, state: "waiting" } }, { status: 201 });
      }
      const m = /\/proof-requests\/([^/]+)$/.exec(url.pathname);
      if (m && stored.has(m[1])) {
        const r = stored.get(m[1])!;
        return Response.json({ request: { id: m[1], state: r.answer ? "answered" : "waiting", box: r.box, answer: r.answer, anchor: null, expiresAt: r.expiresAt, createdAt: "", decidedAt: null } });
      }
      return new Response("", { status: 404 });
    };
    const client = new SigilClient({ vault: VAULT, appKey: app.appKey, fetch: fetcher });
    const asked = await client.requestProof({ question: { kind: "continuity", months: 24, activeMonths: 20, maxGapDays: 45 }, purpose: "Long-kept accounts only" });
    expect(asked.question).toEqual({ kind: "continuity", months: 24, activeMonths: 20, maxGapDays: 45 });

    const opened = await openProofRequest(key, asked.app, asked.id, stored.get(asked.id)!.box);
    const proof = answerHistoryRequest(signing, { origin: VAULT, periodSeconds: 3600 }, opened, "Forum", { hours });
    stored.get(asked.id)!.answer = await sealProofAnswer(key, asked.app, asked.id, proof);

    const status = await client.proofAnswer(asked.id);
    expect(status.proof?.version).toBe(3);
    const text = JSON.stringify(status.proof);
    expect(text).not.toContain(hours[0].entry.sig);
    const checked = await client.checkProof(status.proof!, asked);
    // Every hour shown checks against the site's roots; only the seal of the statement itself is still to come.
    expect(checked.checks.filter((c) => !c.ok).map((c) => c.name)).toEqual(["anchor"]);
    expect(checked.pendingSeal).toBe(true);
    expect(checked.zeroKnowledge).toBe(false);
    expect(checked.claim).toBe("Kept for at least 24 months: active in at least 20 months, never more than 45 days without a sealed hour");
  });
});

async function secretOf(appKey: string) {
  const { parseAppKey } = await import("@sigil/core");
  return parseAppKey(appKey).secret;
}

describe("shared privacy scores", () => {
  const picture: AppScores = {
    windowDays: 30,
    countsDays: 90,
    owners: 1,
    apps: [
      {
        id: "cursor",
        name: "Cursor",
        owners: 1,
        median: 79,
        levels: { light: 0, regular: 1, heavy: 0 },
        parts: [{ key: "reads", label: "How much it read", max: 30, average: 15 }],
        latestAt: "2026-12-02T12:00:00.000Z",
        proofs: [{ id: "proof-0000000001", score: 79, level: "regular", madeAt: "2026-12-02T12:00:00.000Z" }],
      },
    ],
  };

  it("reads the public picture with no key, for every app or one", async () => {
    const calls: { url: string; auth: string | null }[] = [];
    const fetch = async (url: string, init?: RequestInit) => {
      calls.push({ url, auth: new Headers(init?.headers).get("authorization") });
      return new Response(JSON.stringify(picture), { status: 200, headers: { "content-type": "application/json" } });
    };
    expect(await appScores(`${VAULT}/vault`, { fetch })).toEqual(picture);
    await appScores(VAULT, { app: "web:notes.example.com", fetch });
    const client = new SigilClient({ vault: VAULT, appKey: formatAppKey("webapp123456", newAppSecret()), fetch });
    expect((await client.appScores("cursor")).apps[0].median).toBe(79);
    expect(calls.map((c) => c.url)).toEqual([`${VAULT}/api/scores`, `${VAULT}/api/scores?app=web%3Anotes.example.com`, `${VAULT}/api/scores?app=cursor`]);
    // The app key never goes with it.
    expect(calls.every((c) => c.auth === null)).toBe(true);
  });

  it("says plainly when the site refuses or sends something else", async () => {
    await expect(appScores(VAULT, { fetch: async () => new Response("{}", { status: 400 }) })).rejects.toMatchObject({ code: "invalid" });
    await expect(appScores(VAULT, { fetch: async () => new Response(JSON.stringify({ nope: 1 }), { status: 200 }) })).rejects.toThrow(/form this client does not know/);
  });
});
