import { describe, expect, it } from "vitest";
import {
  briefMemoryBody,
  buildBrief,
  buildLifeMap,
  buildMemory,
  cleanLocalUrl,
  cleanModelSettings,
  createFolder,
  createModelCaller,
  decryptHeadOnly,
  encryptMemory,
  entityTimeline,
  importKey,
  isLocalModel,
  lastMeetingLike,
  meetingOf,
  openBody,
  parseEntityAnswer,
  randomBytes,
  readEntities,
  upcomingMeetings,
  type AskMemory,
  type LifeInput,
  type ModelCaller,
  type ModelRequest,
} from "../src";

const mem = (id: string, title: string, body: string, day: string, extra: Partial<LifeInput> = {}): LifeInput => ({
  id,
  title,
  body,
  tags: [],
  createdAt: `${day}T10:00:00.000Z`,
  editedAt: `${day}T10:00:00.000Z`,
  ...extra,
});

describe("living timelines", () => {
  it("reads people, places and projects from a calendar memory", () => {
    const e = readEntities({
      title: "Roadmap review",
      body: "When: 2026-12-08 14:00 to 2026-12-08 15:00\nWhere: Lindholmen Science Park, Gothenburg\nOrganizer: Anna Berg\nGuests: Jonas Lind, mikael.ek@example.com",
      tags: ["calendar", "event", "Atlas"],
    });
    expect(e.people).toEqual(expect.arrayContaining(["Anna Berg", "Jonas Lind", "Mikael Ek"]));
    expect(e.places).toContain("Lindholmen Science Park");
    expect(e.projects).toEqual(["Atlas"]);
  });

  it("finds full names and places in running text, and leaves products and months alone", () => {
    const e = readEntities({
      title: "Trip notes",
      body: "Had lunch with Sara Holm in Lisbon. Robinhood Chain was busy. In March we flew to New York. The Atlas project slipped. #onboarding",
      tags: [],
    });
    expect(e.people).toContain("Sara Holm");
    expect(e.people).not.toContain("Robinhood Chain");
    expect(e.places).toEqual(expect.arrayContaining(["Lisbon", "New York"]));
    expect(e.places).not.toContain("March");
    expect(e.projects).toEqual(expect.arrayContaining(["Atlas", "onboarding"]));
  });

  it("builds a map that merges a first name into the one full name and keeps only what recurs", () => {
    const memories = [
      mem("a", "Call", "Called Anna about the budget.", "2026-11-01"),
      mem("b", "Kickoff", "Guests: Anna Berg, Jonas Lind", "2026-11-20", { tags: ["Atlas"] }),
      mem("c", "Notes", "Anna Berg wants the draft by Friday. Atlas looks good.", "2026-12-01", { tags: ["Atlas"] }),
      mem("d", "Once", "Met Peter in Paris.", "2026-10-01"),
    ];
    const map = buildLifeMap(memories, { now: Date.parse("2026-12-05T12:00:00Z") });
    const anna = map.people.find((p) => p.name === "Anna Berg");
    expect(anna?.ids).toEqual(["c", "b", "a"]);
    expect(anna?.first).toBe("2026-11-01");
    expect(anna?.last).toBe("2026-12-01");
    expect(anna?.recent).toBe(2);
    expect(map.projects.map((p) => p.name)).toContain("Atlas");
    // Peter and Paris appear once: not part of the map yet.
    expect(map.people.find((p) => p.name === "Peter")).toBeUndefined();
    expect(map.places.find((p) => p.name === "Paris")).toBeUndefined();

    const tl = entityTimeline(anna!, map, memories);
    expect(tl.months.map((m) => m.month)).toEqual(["2026-12", "2026-11"]);
    expect(tl.around.map((a) => a.name)).toContain("Atlas");
  });

  it("merges what a model found with the rules", () => {
    const memories = [mem("a", "x", "nothing named", "2026-12-01"), mem("b", "y", "nothing either", "2026-12-02")];
    const extra = parseEntityAnswer('Sure: {"a": {"people": ["Kofi Mensah"], "places": ["Accra"]}, "b": {"people": ["Kofi Mensah"], "places": ["Accra"]}, "zz": {"people": ["Nobody"]}}', ["a", "b"]);
    expect(extra.has("zz")).toBe(false);
    const map = buildLifeMap(memories, { extra });
    expect(map.people.map((p) => p.name)).toEqual(["Kofi Mensah"]);
    expect(map.places.map((p) => p.name)).toEqual(["Accra"]);
  });

  it("returns nothing for a model answer that is not JSON", () => {
    expect(parseEntityAnswer("I cannot help with that.", ["a"]).size).toBe(0);
  });
});

const cal = (id: string, title: string, when: string, extra = "") => ({
  id,
  title,
  body: `When: ${when}\n${extra}`,
  createdAt: `${when.slice(0, 10)}T00:00:00.000Z`,
});

const ask = (id: string, title: string, body: string, day: string): AskMemory => ({
  id,
  folderId: "f1",
  folder: "Work",
  title,
  tags: [],
  body,
  editedAt: `${day}T09:00:00.000Z`,
  createdAt: `${day}T09:00:00.000Z`,
});

function fakeModel(reply: string): ModelCaller & { seen: ModelRequest[] } {
  const seen: ModelRequest[] = [];
  return {
    provider: "anthropic",
    model: "test",
    seen,
    async complete(req) {
      seen.push(req);
      return reply;
    },
  };
}

describe("briefs", () => {
  const now = Date.parse("2026-12-05T08:00:00Z");
  const calendar = [
    cal("m1", "Atlas weekly", "2026-12-08 10:00 to 2026-12-08 11:00", "Where: Office\nGuests: Anna Berg, Jonas Lind"),
    cal("m0", "Atlas weekly", "2026-12-01 10:00 to 2026-12-01 11:00", "Guests: Anna Berg"),
    cal("all", "Holiday", "2026-12-06 (all day)"),
    cal("gone", "Old", "2026-11-01 10:00"),
  ];

  it("lists meetings in the next days, with guests and place, without all-day events", () => {
    const up = upcomingMeetings(calendar, now, 7);
    expect(up.map((m) => m.id)).toEqual(["m1"]);
    expect(up[0].guests).toEqual(["Anna Berg", "Jonas Lind"]);
    expect(up[0].place).toBe("Office");
    expect(lastMeetingLike(up[0], calendar)?.slice(0, 10)).toBe("2026-12-01");
  });

  const memories = [
    ask("n1", "Atlas budget", "I'll send Anna the revised budget by Friday. Is the launch still on for January?", "2026-12-03"),
    ask("n2", "Anna call", "Anna Berg agreed to review the design. Waiting on legal for the contract.", "2026-11-25"),
    ask("n3", "Groceries", "Milk and eggs.", "2026-12-04"),
  ];

  it("without a model: promised, open and changed sentences, each with its memory", async () => {
    const meeting = meetingOf(calendar[0])!;
    const b = await buildBrief({ kind: "meeting", topic: meeting.title, meeting, memories, calendar, now });
    expect(b.usedModel).toBe(false);
    expect(b.since?.slice(0, 10)).toBe("2026-12-01");
    expect(b.promised.map((p) => p.text)).toEqual(expect.arrayContaining(["I'll send Anna the revised budget by Friday.", "Anna Berg agreed to review the design."]));
    expect(b.open.map((p) => p.text)).toEqual(expect.arrayContaining(["Is the launch still on for January?", "Waiting on legal for the contract."]));
    expect(b.changed.map((c) => c.ids[0])).toEqual(["n1"]);
    expect(b.sources.map((s) => s.id)).not.toContain("n3");
    const kept = briefMemoryBody(b, new Date(now));
    expect(kept.title).toBe("Brief: Atlas weekly");
    expect(kept.body).toContain("sigil:memory/n1");
  });

  it("with a model: three parts, and a line without a source is dropped", async () => {
    const model = fakeModel("PROMISED: You said you would send the revised budget by Friday [1].\nOPEN: The launch date is not confirmed [1].\nCHANGED: Legal has not answered.");
    const b = await buildBrief({ kind: "decision", topic: "Atlas budget launch", memories, model, now });
    expect(b.usedModel).toBe(true);
    expect(b.promised).toEqual([{ text: "You said you would send the revised budget by Friday.", ids: [b.sources[0].id] }]);
    expect(b.open).toHaveLength(1);
    expect(b.changed).toHaveLength(0);
    expect(b.dropped).toBe(1);
    expect(model.seen[0].system).toContain("decision");
  });

  it("refuses an empty topic", async () => {
    await expect(buildBrief({ kind: "decision", topic: "  ", memories })).rejects.toThrow();
  });
});

describe("a model on the owner's own machine", () => {
  it("accepts only addresses on this computer", () => {
    expect(cleanLocalUrl("http://localhost:11434/v1/")).toBe("http://localhost:11434/v1");
    expect(cleanLocalUrl("http://127.0.0.1:1234/v1")).toBe("http://127.0.0.1:1234/v1");
    expect(cleanLocalUrl("https://api.example.com/v1")).toBeNull();
    expect(cleanLocalUrl("http://localhost.evil.com/v1")).toBeNull();
    expect(cleanLocalUrl("http://user:pw@localhost:1/v1")).toBeNull();
    expect(cleanModelSettings({ provider: "local", model: "qwen2.5:7b", baseUrl: "https://evil.example/v1" })).toBeNull();
    const s = cleanModelSettings({ provider: "local", model: "qwen2.5:7b" });
    expect(s).toEqual({ provider: "local", model: "qwen2.5:7b", apiKey: "", baseUrl: "http://localhost:11434/v1" });
    expect(isLocalModel(s)).toBe(true);
    // A provider in the cloud still needs its key.
    expect(cleanModelSettings({ provider: "openai", model: "gpt-5" })).toBeNull();
  });

  it("calls the machine's own address, without a key header, and says when it is not running", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const ok = createModelCaller(
      { provider: "local", model: "llama3.1", apiKey: "", baseUrl: "http://localhost:11434/v1" },
      {
        fetch: async (url, init) => {
          calls.push({ url: String(url), headers: init?.headers as Record<string, string> });
          return new Response(JSON.stringify({ choices: [{ message: { content: "Hello from this machine." } }] }), { status: 200 });
        },
      },
    );
    expect(await ok.complete({ system: "s", messages: [{ role: "user", content: "hi" }] })).toBe("Hello from this machine.");
    expect(calls[0].url).toBe("http://localhost:11434/v1/chat/completions");
    expect(calls[0].headers.authorization).toBeUndefined();

    const down = createModelCaller(
      { provider: "local", model: "llama3.1", apiKey: "", baseUrl: "http://localhost:11434/v1" },
      {
        fetch: async () => {
          throw new TypeError("fetch failed");
        },
      },
    );
    await expect(down.complete({ system: "s", messages: [{ role: "user", content: "hi" }] })).rejects.toThrow(/did not answer/);
  });
});

describe("opening a memory from its head first", () => {
  it("shows the first lines at once, fills in the body later, and never saves a memory still opening", async () => {
    const vaultKey = await importKey(randomBytes(32));
    const { folder } = await createFolder(vaultKey, "Notes");
    const full = buildMemory({ title: "Long one", body: `${"word ".repeat(400)}the end`, tags: ["x"] }, folder.id);
    const stored = await encryptMemory(folder, full);

    const head = await decryptHeadOnly(folder, stored);
    expect(head.pending).toBe(true);
    expect(head.title).toBe("Long one");
    expect(head.body.length).toBeLessThan(full.body.length);
    await expect(encryptMemory(folder, head)).rejects.toThrow(/still opening/);

    const opened = await openBody(folder, head, stored.body!);
    expect(opened.pending).toBeUndefined();
    expect(opened.body).toBe(full.body);
    expect(await encryptMemory(folder, opened)).toBeTruthy();
  });
});
