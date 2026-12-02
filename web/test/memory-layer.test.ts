// Sigil as the memory layer for other apps: a web app the person gave a memory
// of its own remembers what it learns in its own folder of their vault,
// encrypted on the app's side, and recalls it in a later session. All through
// the published SDK and the real router; the server sees ciphertext only.

import { beforeEach, describe, expect, it } from "vitest";
import { count, dumpDb, harness, signedUp, ORIGIN, type Harness } from "./helpers";
import { handleApi } from "../src/server/api";
import * as ops from "../src/vault/ops";
import * as agents from "../src/vault/agentOps";
import { SigilClient, formatContext } from "../../packages/sdk/src/index";

const CANARY = "CANARY-memory-layer-7c";
const MEMORY = { remember: true, recall: true, forget: true, handoff: false };

let h: Harness;
beforeEach(() => {
  h = harness();
});

function client(appKey: string, appName = "Tutor") {
  return new SigilClient({
    vault: ORIGIN,
    appKey,
    appName,
    fetch: async (input, init = {}) => {
      const url = new URL(input);
      if (typeof init.body === "string") h.sent.push(init.body);
      return handleApi(new Request(url, init as RequestInit), url.pathname.replace(/^\/api\//, "").split("/"), h.db);
    },
  });
}

async function setUp() {
  const owner = await signedUp(h);
  const work = await ops.addFolder(owner.b.api, owner.vault, "Work");
  const health = await ops.addFolder(owner.b.api, owner.vault, "Health");
  await ops.createMemory(owner.b.api, work, { title: "Day job", body: "Product designer at a small studio." });
  await ops.createMemory(owner.b.api, health, { title: "Allergy", body: "Penicillin." });
  // What the consent screen does when the person allows a memory and ticks Work.
  const made = await agents.createAgent(owner.b.api, owner.vault, { name: "Tutor (tutor.example)", kind: "web", read: [work], write: [], rules: MEMORY });
  return { owner, work, health, made, sigil: client(made.appKey) };
}

describe("an app with a memory of its own", () => {
  it("remembers in its own folder, encrypted before it is sent, and the person sees it", async () => {
    const s = await setUp();
    expect(await s.sigil.memory()).toEqual({ folderId: s.made.folder.id, folder: "Tutor (tutor.example) memory", remember: true, recall: true, forget: true });
    const r = await s.sigil.remember(`Learning Spanish, prefers short lessons in the morning. ${CANARY}`);
    expect(r.folder).toBe("Tutor (tutor.example) memory");
    const r2 = await s.sigil.remember({ title: "Level", text: "Can hold a simple conversation.", tags: ["spanish"] });
    const data = await ops.loadVault(s.owner.b.api, s.owner.vault);
    expect(data.memories.find((m) => m.id === r.id)).toMatchObject({ folderId: s.made.folder.id, title: `Learning Spanish, prefers short lessons in the morning. ${CANARY}`, source: { kind: "agent", ref: "Tutor" } });
    expect(data.memories.find((m) => m.id === r2.id)).toMatchObject({ title: "Level", tags: ["spanish"] });
    expect(dumpDb(h.db) + h.sent.join("\n")).not.toContain(CANARY);
    const log = await ops.loadLog(s.owner.b.api);
    expect(log.entries.filter((e) => e.kind === "remember")).toHaveLength(2);
  });

  it("recalls in a later session from its own folder and what it was given, never the rest", async () => {
    const s = await setUp();
    await s.sigil.remember("Learning Spanish for a move to Valencia next year.");
    const later = client(s.made.appKey);
    expect((await later.recall("spanish")).map((m) => m.folder)).toEqual(["Tutor (tutor.example) memory"]);
    expect((await later.recall("designer")).map((m) => m.title)).toEqual(["Day job"]);
    expect(await later.recall("penicillin")).toEqual([]);
    expect((await later.recall("")).map((m) => m.title).sort()).toEqual(["Day job", "Learning Spanish for a move to Valencia next year."]);
    // The question never leaves the app.
    expect(h.sent.join("\n")).not.toContain("designer");
    const ctx = await later.context("valencia");
    expect(ctx).toContain("What this person's Sigil vault says");
    expect(ctx).toContain("Learning Spanish for a move to Valencia next year.");
    expect(await later.context("penicillin")).toBe("");
  });

  it("forgets only in its own folder", async () => {
    const s = await setUp();
    const mine = await s.sigil.remember("Temporary note.");
    const theirs = (await ops.loadVault(s.owner.b.api, s.owner.vault)).memories.find((m) => m.title === "Day job")!;
    expect(await s.sigil.forget([mine.id, theirs.id])).toEqual({ deleted: [mine.id], refused: [theirs.id] });
    expect(count(h.db, "SELECT COUNT(*) AS n FROM memories WHERE id = ?", mine.id)).toBe(0);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM memories WHERE id = ?", theirs.id)).toBe(1);
  });

  it("stops on the next call once the person cuts it off", async () => {
    const s = await setUp();
    await s.sigil.remember("Something.");
    await ops.revokeApp(s.owner.b.api, s.made.appId);
    await expect(s.sigil.recall("something")).rejects.toMatchObject({ status: 401 });
    await expect(s.sigil.remember("More.")).rejects.toMatchObject({ status: 401 });
  });
});

describe("an app that only reads", () => {
  it("has no memory of its own and cannot write", async () => {
    const owner = await signedUp(h);
    const work = await ops.addFolder(owner.b.api, owner.vault, "Work");
    const { appKey } = await ops.connectApp(owner.b.api, owner.vault, { name: "Reader (reader.example)", kind: "web" }, [work]);
    const sigil = client(appKey, "Reader");
    expect(await sigil.memory()).toBeNull();
    await expect(sigil.remember("x")).rejects.toMatchObject({ code: "no_memory" });
    await expect(sigil.forget("abcdefgh1234")).rejects.toMatchObject({ code: "no_memory" });
    expect(count(h.db, "SELECT COUNT(*) AS n FROM memories")).toBe(0);
  });
});

describe("the prompt block", () => {
  it("lists memories in order and keeps to the length asked", () => {
    const m = (title: string, body: string) => ({ title, body, editedAt: "2026-12-02T10:00:00.000Z", folder: "Tutor memory" });
    expect(formatContext([])).toBe("");
    const text = formatContext([m("A", "first"), m("B", "second")]);
    expect(text.split("\n")).toEqual(["What this person's Sigil vault says that may bear on this:", "- A (2026-12-02, Tutor memory): first", "- B (2026-12-02, Tutor memory): second"]);
    const long = formatContext([m("Long", "word ".repeat(400))], 300);
    expect(long.length).toBeLessThanOrEqual(300 + 70);
    expect(long.endsWith("...")).toBe(true);
  });
});
