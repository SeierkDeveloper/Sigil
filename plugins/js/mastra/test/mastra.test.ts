// The tools and the input processor in a real Mastra Agent, with the AI SDK's
// mock model playing a script, against a vault in memory. No model or network
// is called.

import { readFileSync } from "node:fs";
import net from "node:net";
import { Agent } from "@mastra/core/agent";
import { convertArrayToReadableStream, MockLanguageModelV4 } from "ai/test";
import { SigilClient } from "sigil-memory";
import { describe, expect, it } from "vitest";
import { takeAttempts } from "../../shared/no-network";
import { FakeVault, plainText } from "../../shared/testing";
import { latestUserText, messageText, SigilContextProcessor, sigilContext, sigilTools, type SigilMemoryClient } from "../src/index";

const CANARY = "CANARY-mastra-7a";
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };

type Step = { text: string } | { tool: string; input: unknown };

/** A model that plays a script, one step per call, streamed or not, and keeps every prompt it was sent. */
function scripted(steps: Step[]) {
  const next = () => {
    const step = steps.shift();
    if (!step) throw new Error("The script has no more steps.");
    return step;
  };
  const toolCall = (s: { tool: string; input: unknown }) => ({ type: "tool-call" as const, toolCallId: `call-${steps.length}`, toolName: s.tool, input: JSON.stringify(s.input) });
  const finish = (s: Step) => ({ unified: "text" in s ? ("stop" as const) : ("tool-calls" as const), raw: undefined });
  return new MockLanguageModelV4({
    doGenerate: async () => {
      const s = next();
      return { content: "text" in s ? [{ type: "text" as const, text: s.text }] : [toolCall(s)], finishReason: finish(s), usage, warnings: [] };
    },
    doStream: async () => {
      const s = next();
      const parts =
        "text" in s
          ? [
              { type: "text-start" as const, id: "t1" },
              { type: "text-delta" as const, id: "t1", delta: s.text },
              { type: "text-end" as const, id: "t1" },
            ]
          : [toolCall(s)];
      return { stream: convertArrayToReadableStream([{ type: "stream-start" as const, warnings: [] }, ...parts, { type: "finish" as const, finishReason: finish(s), usage }]) };
    },
  });
}

function prompts(model: MockLanguageModelV4) {
  return [...model.doGenerateCalls, ...model.doStreamCalls].map((c) => c.prompt);
}

function systemText(prompt: ReturnType<typeof prompts>[number]): string {
  return prompt.flatMap((m) => (m.role === "system" ? [m.content] : [])).join("\n");
}

async function setup(opts: Parameters<FakeVault["newApp"]>[1] = { memory: true }) {
  const vault = new FakeVault();
  const sigil = new SigilClient({ vault: vault.url, appKey: await vault.newApp("Tutor", opts), appName: "Tutor", fetch: vault.fetch });
  return { vault, sigil };
}

function toolOutputs(result: { steps: { toolResults: { payload?: { result?: unknown }; result?: unknown }[] }[] }): unknown[] {
  return result.steps.flatMap((s) => s.toolResults.map((r) => r.payload?.result ?? r.result));
}

describe("sigilTools", () => {
  it("names three tools, or two without forget, under any prefix", async () => {
    const { sigil } = await setup();
    const tools = sigilTools(sigil);
    expect(Object.keys(tools)).toEqual(["sigil_remember", "sigil_recall", "sigil_forget"]);
    expect(tools.sigil_recall.id).toBe("sigil_recall");
    expect(Object.keys(sigilTools(sigil, { forget: false, prefix: "vault" }))).toEqual(["vault_remember", "vault_recall"]);
  });

  it("lets an agent remember, and the next request starts with what it saved", async () => {
    const { vault, sigil } = await setup();
    const model = scripted([{ tool: "sigil_remember", input: { text: `Prefers lessons in the morning. ${CANARY}`, tags: ["schedule"] } }, { text: "Noted." }, { text: "Here is a morning lesson." }]);
    const agent = new Agent({ id: "tutor", name: "Tutor", instructions: "Teach Spanish.", model, tools: sigilTools(sigil), inputProcessors: [sigilContext(sigil)] });

    const first = await agent.generate("Remember that I like mornings.");
    expect(first.text).toBe("Noted.");
    expect(String(toolOutputs(first)[0])).toMatch(/^Saved to the user's vault as [\w-]+\.$/);
    const home = (await sigil.memory())!.folderId;
    expect((await vault.memoriesIn(home)).map((m) => [m.body, m.tags])).toEqual([[`Prefers lessons in the morning. ${CANARY}`, ["schedule"]]]);
    expect(vault.sent.join("\n")).not.toContain(CANARY);
    expect(vault.sent.join("\n")).not.toContain(plainText("Prefers lessons"));
    expect(systemText(prompts(model)[0])).toBe("Teach Spanish.");

    const second = await agent.generate("Plan my lesson for the morning");
    expect(second.text).toBe("Here is a morning lesson.");
    const system = systemText(prompts(model).at(-1)!);
    expect(system.startsWith("Teach Spanish.\nWhat this person's Sigil vault says that may bear on this:\n- ")).toBe(true);
    expect(system).toContain("Prefers lessons in the morning.");
  });

  it("recalls with ids, forgets only this app's memories, and refuses in fixed words", async () => {
    const { vault, sigil } = await setup();
    const { id } = await sigil.remember("Has a cat.");
    const model = scripted([{ tool: "sigil_recall", input: { query: "cat" } }, { tool: "sigil_forget", input: { ids: [id, "someone-elses-1"] } }, { text: "Done." }]);
    const agent = new Agent({ id: "tutor", name: "Tutor", instructions: "Help.", model, tools: sigilTools(sigil) });
    const out = await agent.generate("Forget my cat.", { maxSteps: 4 });
    const results = toolOutputs(out);
    expect(String(results[0])).toMatch(new RegExp(`^\\[${id}\\] Has a cat\\. \\(\\d{4}-\\d{2}-\\d{2}, Tutor memory\\): Has a cat\\.$`));
    expect(results[1]).toBe("Deleted 1. Not deleted (not this app's, or not found): someone-elses-1.");
    expect(vault.memories.has(id)).toBe(false);

    const reader = await setup({});
    const tools = sigilTools(reader.sigil);
    const ctx = {} as never;
    expect(await tools.sigil_remember.execute!({ text: "x" }, ctx)).toBe("This app has no memory of its own in the user's vault, so nothing can be saved or deleted.");
    expect(await tools.sigil_recall.execute!({}, ctx)).toBe("No memories matched.");
  });
});

describe("sigilContext", () => {
  it("looks the latest message up once per request, and adds nothing it does not have", async () => {
    const { sigil } = await setup();
    await sigil.remember("Likes tea.");
    const asked: string[] = [];
    const counting: SigilMemoryClient = { remember: (i) => sigil.remember(i), recall: (q, o) => (asked.push(q), sigil.recall(q, o)), forget: (ids) => sigil.forget(ids) };
    const model = scripted([{ tool: "sigil_recall", input: { query: "tea" } }, { text: "You like tea." }]);
    const agent = new Agent({ id: "tutor", name: "Tutor", instructions: "Help.", model, tools: sigilTools(sigil), inputProcessors: [sigilContext(counting, { limit: 2 })] });
    await agent.generate("What do I drink with tea?", { maxSteps: 3 });
    expect(prompts(model)).toHaveLength(2);
    expect(asked).toEqual(["What do I drink with tea?", ""]);
    for (const p of prompts(model)) expect(systemText(p)).toContain("- Likes tea.");

    const vault = new FakeVault();
    const down = new SigilClient({ vault: vault.url, appKey: await vault.newApp("Tutor", { memory: true }), fetch: async () => Promise.reject(new Error("offline")) });
    const quiet = scripted([{ text: "fine" }]);
    const out = await new Agent({ id: "q", name: "Q", instructions: "Be brief.", model: quiet, inputProcessors: [new SigilContextProcessor(down)] }).generate("hello");
    expect(out.text).toBe("fine");
    expect(systemText(prompts(quiet)[0])).toBe("Be brief.");
  });

  it("reads a message's text", () => {
    const msg = (role: "user" | "assistant", content: Parameters<typeof messageText>[0]["content"]) => ({ id: "m", role, createdAt: new Date(), content }) as Parameters<typeof messageText>[0];
    expect(messageText(msg("user", { format: 2, parts: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }))).toBe("a b");
    expect(messageText(msg("user", { format: 2, parts: [], content: "flat" }))).toBe("flat");
    expect(latestUserText([msg("user", { format: 2, parts: [{ type: "text", text: "first" }] }), msg("assistant", { format: 2, parts: [{ type: "text", text: "x" }] })])).toBe("first");
    expect(latestUserText([])).toBe("");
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
