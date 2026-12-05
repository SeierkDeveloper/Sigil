// Life: people, projects and places from the vault's own memories, briefs for
// meetings and decisions, and a model on the owner's own machine kept in the
// vault like any other. Through the real router.

import { beforeEach, describe, expect, it } from "vitest";
import { buildLifeMap } from "@sigil/core";
import { harness, signedUp, type Harness } from "./helpers";
import * as ops from "../src/vault/ops";
import * as selfOps from "../src/vault/selfOps";
import * as life from "../src/vault/lifeMapOps";
import { setFolderGuard } from "../src/vault/protectOps";

let h: Harness;
beforeEach(() => {
  h = harness();
});

const inDays = (d: number, hour = 10) => {
  const t = new Date(Date.now() + d * 86_400_000);
  t.setHours(hour, 0, 0, 0);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:00`;
};

async function vault() {
  const who = await signedUp(h);
  const work = await ops.addFolder(who.b.api, who.vault, "Work");
  const health = await ops.addFolder(who.b.api, who.vault, "Health");
  const cal = await ops.addFolder(who.b.api, who.vault, "Calendar");
  await ops.createMemory(who.b.api, work, { title: "Atlas budget", body: "I'll send Anna Berg the revised budget by Friday. Is the launch still on for January?", tags: ["Atlas"] });
  await ops.createMemory(who.b.api, work, { title: "Call", body: "Called Anna Berg about the Atlas design. Waiting on legal for the contract.", tags: ["Atlas"] });
  await ops.createMemory(who.b.api, health, { title: "Doctor", body: "Saw Dr Nils Holm in Stockholm. Nils Holm again next month in Stockholm." });
  await ops.createMemory(who.b.api, health, { title: "Doctor 2", body: "Nils Holm follow up." });
  await ops.createMemory(who.b.api, cal, {
    title: "Atlas weekly",
    body: `When: ${inDays(2)} to ${inDays(2, 11)}\nWhere: Office\nGuests: Anna Berg, Jonas Lind`,
    tags: ["calendar", "event"],
    source: { kind: "calendar", ref: "evt-1" },
  });
  let data = await ops.loadVault(who.b.api, who.vault);
  const healthFolder = data.folders.find((f) => f.name === "Health")!;
  await setFolderGuard(who.b.api, healthFolder, { protect: "health" });
  data = await ops.loadVault(who.b.api, who.vault);
  return { ...who, data };
}

describe("Life", () => {
  it("maps people and projects from the vault, leaving protected folders out", async () => {
    const v = await vault();
    const map = buildLifeMap(life.lifeInputs(v.data));
    expect(map.people.map((p) => p.name)).toContain("Anna Berg");
    expect(map.projects.map((p) => p.name)).toContain("Atlas");
    // Health is protected: its people and places are not on the map.
    expect(map.people.map((p) => p.name)).not.toContain("Nils Holm");
    expect(map.places.map((p) => p.name)).not.toContain("Stockholm");
  });

  it("briefs the next meeting from its guests and title, and keeps the brief in Briefs", async () => {
    const v = await vault();
    const meetings = life.comingUp(v.data);
    expect(meetings.map((m) => m.title)).toEqual(["Atlas weekly"]);
    const brief = await life.briefFor(v.data, { kind: "meeting", meeting: meetings[0] }, null);
    expect(brief.promised.map((p) => p.text)).toContain("I'll send Anna Berg the revised budget by Friday.");
    expect(brief.open.map((p) => p.text)).toEqual(expect.arrayContaining(["Is the launch still on for January?", "Waiting on legal for the contract."]));
    expect(brief.sources.every((s) => s.folder !== "Health")).toBe(true);

    const kept = await life.saveBrief(v.b.api, v.vault, v.data, brief);
    expect(kept.created).toBe(true);
    const after = await ops.loadVault(v.b.api, v.vault);
    const saved = after.memories.find((m) => m.id === kept.memory.id)!;
    expect(saved.title).toBe("Brief: Atlas weekly");
    expect(saved.body).toContain("Still open");
    // A kept brief is not read back into the map, nor into the next brief.
    expect(life.lifeInputs(after).find((m) => m.id === saved.id)).toBeUndefined();
    const next = await life.briefFor(after, { kind: "meeting", meeting: meetings[0] }, null);
    expect(next.sources.map((s) => s.id)).not.toContain(saved.id);
    expect(next.promised).toHaveLength(brief.promised.length);
  });

  it("briefs a decision the owner names", async () => {
    const v = await vault();
    const brief = await life.briefFor(v.data, { kind: "decision", topic: "Move the Atlas launch to January?" }, null);
    expect(brief.kind).toBe("decision");
    expect(brief.sources.length).toBeGreaterThan(0);
  });
});

describe("a model on the owner's own machine", () => {
  it("is kept encrypted in the vault without a key, with its address", async () => {
    const who = await signedUp(h);
    await selfOps.saveModel(who.b.api, who.vault, { provider: "local", model: "qwen2.5:7b", apiKey: "", baseUrl: "http://localhost:11434/v1" });
    const data = await ops.loadVault(who.b.api, who.vault);
    expect(data.model).toEqual({ provider: "local", model: "qwen2.5:7b", apiKey: "", baseUrl: "http://localhost:11434/v1" });
    expect(h.db.prepare("SELECT value FROM vault_settings").all().map((r) => JSON.stringify(r))).not.toContain("localhost");
  });
});
