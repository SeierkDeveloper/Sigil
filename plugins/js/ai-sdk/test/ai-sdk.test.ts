// The tools and the middleware in real AI SDK calls, with the SDK's mock model,
// against a vault in memory. No model or network is called.

import { readFileSync } from "node:fs";
import net from "node:net";
import { generateText, stepCountIs, wrapLanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { SigilClient } from "sigil-memory";
import { describe, expect, it } from "vitest";
import { takeAttempts } from "../../shared/no-network";
import { FakeVault, plainText } from "../../shared/testing";
import { latestUserText, sigilContext, sigilTools, type SigilMemoryClient } from "../src/index";

const CANARY = "CANARY-ai-sdk-5e";
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const say = (text: string) => ({ content: [{ type: "text" as const, text }], finishReason: { unified: "stop" as const, raw: "stop" }, usage, warnings: [] });
const call = (toolName: string, input: unknown, toolCallId: string) => ({
  content: [{ type: "tool-call" as const, toolCallId, toolName, input: JSON.stringify(input) }],
  finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
  usage,
  warnings: [],
});

async function setup(opts: Parameters<FakeVault["newApp"]>[1] = { memory: true }) {
  const vault = new FakeVault();
  const sigil = new SigilClient({ vault: vault.url, appKey: await vault.newApp("Tutor", opts), appName: "Tutor", fetch: vault.fetch });
  return { vault, sigil };
}

function systemOf(model: MockLanguageModelV4, call = -1): string | undefined {
  const prompt = model.doGenerateCalls.at(call)!.prompt;
  const system = prompt.find((m) => m.role === "system");
  return system?.role === "system" ? system.content : undefined;
}

describe("sigilTools", () => {
  it("names three tools, or two without forget, under any prefix", async () => {
    const { sigil } = await setup();
    expect(Object.keys(sigilTools(sigil))).toEqual(["sigil_remember", "sigil_recall", "sigil_forget"]);
    expect(Object.keys(sigilTools(sigil, { forget: false }))).toEqual(["sigil_remember", "sigil_recall"]);
    expect(Object.keys(sigilTools(sigil, { prefix: "vault" }))).toEqual(["vault_remember", "vault_recall", "vault_forget"]);
  });

  it("lets a model remember, and the next call starts with what it saved", async () => {
    const { vault, sigil } = await setup();
    const model = new MockLanguageModelV4({
      doGenerate: [call("sigil_remember", { text: `Prefers lessons in the morning. ${CANARY}`, tags: ["schedule"] }, "c1"), say("Noted."), say("Here is a morning lesson.")],
    });
    const wrapped = wrapLanguageModel({ model, middleware: sigilContext(sigil) });
    const tools = sigilTools(sigil);

    const first = await generateText({ model: wrapped, system: "Teach Spanish.", tools, prompt: "Remember that I like mornings.", stopWhen: stepCountIs(3) });
    expect(first.text).toBe("Noted.");
    expect(first.steps[0].toolResults[0].output).toMatch(/^Saved to the user's vault as [\w-]+\.$/);
    const home = (await sigil.memory())!.folderId;
    const saved = await vault.memoriesIn(home);
    expect(saved.map((m) => [m.body, m.tags])).toEqual([[`Prefers lessons in the morning. ${CANARY}`, ["schedule"]]]);
    // Only ciphertext reached the site.
    expect(vault.sent.join("\n")).not.toContain(CANARY);
    expect(vault.sent.join("\n")).not.toContain(plainText("Prefers lessons"));
    // Nothing was known yet, so the instructions went in as they were.
    expect(systemOf(model, 0)).toBe("Teach Spanish.");

    const second = await generateText({ model: wrapped, system: "Teach Spanish.", tools, prompt: "Plan my lesson for the morning" });
    expect(second.text).toBe("Here is a morning lesson.");
    const system = systemOf(model)!;
    expect(system.startsWith("Teach Spanish.\n\nWhat this person's Sigil vault says that may bear on this:\n- ")).toBe(true);
    expect(system).toContain("Prefers lessons in the morning.");
  });

  it("recalls with ids and forgets only this app's memories", async () => {
    const { vault, sigil } = await setup();
    const { id } = await sigil.remember("Has a cat.");
    const model = new MockLanguageModelV4({
      doGenerate: [call("sigil_recall", { query: "cat" }, "c1"), call("sigil_forget", { ids: [id, "someone-elses-1"] }, "c2"), call("sigil_recall", { query: "dog", limit: 3 }, "c3"), say("Done.")],
    });
    const out = await generateText({ model, tools: sigilTools(sigil), prompt: "Forget my cat.", stopWhen: stepCountIs(5) });
    const results = out.steps.flatMap((s) => s.toolResults.map((r) => r.output));
    expect(results[0]).toMatch(new RegExp(`^\\[${id}\\] Has a cat\\. \\(\\d{4}-\\d{2}-\\d{2}, Tutor memory\\): Has a cat\\.$`));
    expect(results[1]).toBe("Deleted 1. Not deleted (not this app's, or not found): someone-elses-1.");
    expect(results[2]).toBe("No memories matched.");
    expect(vault.memories.has(id)).toBe(false);
  });

  it("tells the model a refusal in fixed words, never the vault's own", async () => {
    const reader = await setup({});
    const readerTools = sigilTools(reader.sigil);
    const model = new MockLanguageModelV4({ doGenerate: [call("sigil_remember", { text: "x" }, "c1"), call("sigil_recall", {}, "c2"), say("ok")] });
    const out = await generateText({ model, tools: readerTools, prompt: "hi", stopWhen: stepCountIs(3) });
    const results = out.steps.flatMap((s) => s.toolResults.map((r) => r.output));
    expect(results).toEqual(["This app has no memory of its own in the user's vault, so nothing can be saved or deleted.", "No memories matched."]);

    const strict = await setup({ memory: true, remember: false, forget: false });
    const m2 = new MockLanguageModelV4({ doGenerate: [call("sigil_remember", { text: "x" }, "c1"), call("sigil_forget", { ids: ["a"] }, "c2"), say("ok")] });
    const out2 = await generateText({ model: m2, tools: sigilTools(strict.sigil), prompt: "hi", stopWhen: stepCountIs(3) });
    expect(out2.steps.flatMap((s) => s.toolResults.map((r) => r.output))).toEqual(["The user does not let this app save memories.", "The user does not let this app delete memories."]);

    const gone = new FakeVault();
    const key = await gone.newApp("Tutor", { memory: true });
    const revoked = new SigilClient({ vault: gone.url, appKey: key, fetch: gone.fetch });
    gone.revoke(key);
    const m3 = new MockLanguageModelV4({ doGenerate: [call("sigil_recall", { query: "x" }, "c1"), say("ok")] });
    const out3 = await generateText({ model: m3, tools: sigilTools(revoked), prompt: "hi", stopWhen: stepCountIs(2) });
    expect(out3.steps[0].toolResults[0].output).toBe("The user's vault no longer accepts this app. They may have revoked it.");
  });
});

describe("sigilContext", () => {
  it("adds a system message when there is none, and changes nothing when the vault knows nothing", async () => {
    const { sigil } = await setup();
    const empty = new MockLanguageModelV4({ doGenerate: [say("a")] });
    await generateText({ model: wrapLanguageModel({ model: empty, middleware: sigilContext(sigil) }), prompt: "hello" });
    expect(empty.doGenerateCalls[0].prompt.map((m) => m.role)).toEqual(["user"]);

    await sigil.remember("Lives near a lake.");
    const model = new MockLanguageModelV4({ doGenerate: [say("b")] });
    await generateText({ model: wrapLanguageModel({ model, middleware: sigilContext(sigil, { limit: 1 }) }), messages: [{ role: "user", content: "Where should we walk by the lake?" }] });
    const prompt = model.doGenerateCalls[0].prompt;
    expect(prompt.map((m) => m.role)).toEqual(["system", "user"]);
    expect(systemOf(model)).toMatch(/^What this person's Sigil vault says that may bear on this:\n- Lives near a lake\. \(\d{4}-\d{2}-\d{2}, Tutor memory\): Lives near a lake\.$/);
  });

  it("looks a message up once for all the steps of a tool loop", async () => {
    const { sigil } = await setup();
    const asked: string[] = [];
    const counting: SigilMemoryClient = {
      remember: (input) => sigil.remember(input),
      recall: (query, opts) => (asked.push(query), sigil.recall(query, opts)),
      forget: (ids) => sigil.forget(ids),
    };
    const model = new MockLanguageModelV4({ doGenerate: [call("sigil_remember", { text: "Likes tea." }, "c1"), call("sigil_remember", { text: "Likes cake." }, "c2"), say("ok")] });
    await generateText({ model: wrapLanguageModel({ model, middleware: sigilContext(counting) }), tools: sigilTools(sigil), prompt: "I like tea and cake", stopWhen: stepCountIs(3) });
    expect(model.doGenerateCalls).toHaveLength(3);
    expect(asked).toEqual(["I like tea and cake", ""]);
  });

  it("leaves the call alone when the vault cannot be reached", async () => {
    const vault = new FakeVault();
    const appKey = await vault.newApp("Tutor", { memory: true });
    const down = new SigilClient({ vault: vault.url, appKey, fetch: async () => Promise.reject(new Error("offline")) });
    const model = new MockLanguageModelV4({ doGenerate: [say("fine")] });
    const out = await generateText({ model: wrapLanguageModel({ model, middleware: sigilContext(down) }), system: "Be brief.", prompt: "hello" });
    expect(out.text).toBe("fine");
    expect(systemOf(model)).toBe("Be brief.");
  });

  it("reads the latest user message's text", () => {
    expect(
      latestUserText([
        { role: "user", content: [{ type: "text", text: "first" }] },
        { role: "assistant", content: [{ type: "text", text: "reply" }] },
        { role: "user", content: [{ type: "text", text: "second" }, { type: "file", data: new Uint8Array(), mediaType: "image/png" } as never, { type: "text", text: "part" }] },
      ]),
    ).toBe("second part");
    expect(latestUserText([{ role: "system", content: "x" }])).toBe("");
  });
});

describe("the package", () => {
  it("keeps the shared memory helpers as they are in plugins/js/shared", () => {
    const own = readFileSync(new URL("../src/memory.ts", import.meta.url), "utf8");
    const shared = readFileSync(new URL("../../shared/memory.ts", import.meta.url), "utf8");
    expect(own, "copy plugins/js/shared/memory.ts to src/memory.ts").toBe(shared);
  });

  it("runs its tests with the network refused", async () => {
    await expect(fetch("https://example.com/")).rejects.toThrow(/no network in tests/);
    expect(() => net.connect(443, "example.com")).toThrow(/no network in tests/);
    expect(takeAttempts()).toEqual(["https://example.com/", "example.com:443"]);
  });
});
