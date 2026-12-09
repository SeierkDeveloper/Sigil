// The tools and the context filter in real Agents SDK runs, with the SDK's
// scripted model, against a vault in memory. No model or network is called.

import { readFileSync } from "node:fs";
import net from "node:net";
import { Agent, run, setTracingDisabled, type AgentInputItem, type RunResult } from "@openai/agents";
import { assistantMessage, functionCall, ScriptedModel } from "@openai/agents/testing";
import { SigilClient } from "sigil-memory";
import { describe, expect, it } from "vitest";
import { takeAttempts } from "../../shared/no-network";
import { FakeVault, plainText } from "../../shared/testing";
import { latestUserText, sigilContext, sigilTools, type SigilMemoryClient } from "../src/index";

setTracingDisabled(true);
const CANARY = "CANARY-openai-agents-3b";

async function setup(opts: Parameters<FakeVault["newApp"]>[1] = { memory: true }) {
  const vault = new FakeVault();
  const sigil = new SigilClient({ vault: vault.url, appKey: await vault.newApp("Tutor", opts), appName: "Tutor", fetch: vault.fetch });
  return { vault, sigil };
}

function toolOutputs(result: RunResult<any, any>): unknown[] {
  return result.newItems.flatMap((item) => (item.type === "tool_call_output_item" ? [item.output] : []));
}

describe("sigilTools", () => {
  it("names three tools with strict schemas, or two without forget", async () => {
    const { sigil } = await setup();
    const tools = sigilTools(sigil);
    expect(tools.map((t) => t.name)).toEqual(["sigil_remember", "sigil_recall", "sigil_forget"]);
    const recall = tools[1];
    expect(recall.type === "function" && recall.strict).toBe(true);
    expect(recall.type === "function" && Object.keys((recall.parameters as { properties: object }).properties)).toEqual(["query", "limit"]);
    expect(sigilTools(sigil, { forget: false, prefix: "vault" }).map((t) => t.name)).toEqual(["vault_remember", "vault_recall"]);
  });

  it("an agent remembers, then uses it in a later run", async () => {
    const { vault, sigil } = await setup();
    const model = new ScriptedModel([
      [functionCall("sigil_remember", { text: `Prefers lessons in the morning. ${CANARY}`, tags: ["schedule"] }, { callId: "c1" })],
      [assistantMessage("Noted.")],
      [assistantMessage("Here is a morning lesson.")],
    ]);
    const agent = new Agent({ name: "Tutor", instructions: "Teach Spanish.", tools: sigilTools(sigil), model });
    const config = { callModelInputFilter: sigilContext(sigil) };

    const first = await run(agent, "Remember that I like mornings.", config);
    expect(first.finalOutput).toBe("Noted.");
    expect(String(toolOutputs(first)[0])).toMatch(/^Saved to the user's vault as [\w-]+\.$/);
    const home = (await sigil.memory())!.folderId;
    expect((await vault.memoriesIn(home)).map((m) => [m.body, m.tags])).toEqual([[`Prefers lessons in the morning. ${CANARY}`, ["schedule"]]]);
    expect(vault.sent.join("\n")).not.toContain(CANARY);
    expect(vault.sent.join("\n")).not.toContain(plainText("Prefers lessons"));
    expect(model.calls[0].request.systemInstructions).toBe("Teach Spanish.");

    const second = await run(agent, "Plan my lesson for the morning", config);
    expect(second.finalOutput).toBe("Here is a morning lesson.");
    const instructions = model.lastCall!.request.systemInstructions!;
    expect(instructions.startsWith("Teach Spanish.\n\nWhat this person's Sigil vault says that may bear on this:\n- ")).toBe(true);
    expect(instructions).toContain("Prefers lessons in the morning.");
    model.assertComplete();
  });

  it("recall and forget, and refusals in fixed words", async () => {
    const { vault, sigil } = await setup();
    const { id } = await sigil.remember("Has a cat.");
    const model = new ScriptedModel([
      [functionCall("sigil_recall", { query: "cat", limit: 50 }, { callId: "c1" })],
      [functionCall("sigil_forget", { ids: [id, "someone-elses-1"] }, { callId: "c2" })],
      [assistantMessage("Done.")],
    ]);
    const out = await run(new Agent({ name: "Tutor", tools: sigilTools(sigil), model }), "Forget my cat.");
    const [found, forgot] = toolOutputs(out);
    expect(String(found)).toMatch(new RegExp(`^\\[${id}\\] Has a cat\\. \\(\\d{4}-\\d{2}-\\d{2}, Tutor memory\\): Has a cat\\.$`));
    expect(forgot).toBe("Deleted 1. Not deleted (not this app's, or not found): someone-elses-1.");
    expect(vault.memories.has(id)).toBe(false);

    const reader = await setup({});
    const m2 = new ScriptedModel([
      [functionCall("sigil_remember", { text: "x", tags: null }, { callId: "c1" })],
      [functionCall("sigil_recall", { query: "", limit: 5 }, { callId: "c2" })],
      [assistantMessage("ok")],
    ]);
    const out2 = await run(new Agent({ name: "Reader", tools: sigilTools(reader.sigil), model: m2 }), "hi");
    expect(toolOutputs(out2)).toEqual(["This app has no memory of its own in the user's vault, so nothing can be saved or deleted.", "No memories matched."]);
  });
});

describe("sigilContext", () => {
  it("looks a message up once per run, and adds nothing when the vault cannot be reached", async () => {
    const { sigil } = await setup();
    await sigil.remember("Likes tea.");
    const asked: string[] = [];
    const counting: SigilMemoryClient = { remember: (i) => sigil.remember(i), recall: (q, o) => (asked.push(q), sigil.recall(q, o)), forget: (ids) => sigil.forget(ids) };
    const model = new ScriptedModel([[functionCall("sigil_recall", { query: "tea", limit: 5 }, { callId: "c1" })], [assistantMessage("You like tea.")]]);
    await run(new Agent({ name: "Tutor", tools: sigilTools(sigil), model }), "What do I drink with tea?", { callModelInputFilter: sigilContext(counting) });
    expect(model.calls).toHaveLength(2);
    expect(asked).toEqual(["What do I drink with tea?", ""]);
    // With no instructions of its own, the block is the instructions.
    expect(model.calls[1].request.systemInstructions!.startsWith("What this person's Sigil vault says")).toBe(true);

    const vault = new FakeVault();
    const down = new SigilClient({ vault: vault.url, appKey: await vault.newApp("Tutor", { memory: true }), fetch: async () => Promise.reject(new Error("offline")) });
    const quiet = new ScriptedModel([[assistantMessage("fine")]]);
    const out = await run(new Agent({ name: "Q", instructions: "Be brief.", model: quiet }), "hello", { callModelInputFilter: sigilContext(down) });
    expect(out.finalOutput).toBe("fine");
    expect(quiet.calls[0].request.systemInstructions).toBe("Be brief.");
  });

  it("reads the latest user message", () => {
    const items = [
      { role: "user", content: "first" },
      { role: "assistant", status: "completed", content: [{ type: "output_text", text: "reply" }] },
      { role: "user", content: [{ type: "input_text", text: "second" }, { type: "input_image", image: "x" }, { type: "input_text", text: "part" }] },
    ] as AgentInputItem[];
    expect(latestUserText(items)).toBe("second part");
    expect(latestUserText(items.slice(0, 2))).toBe("first");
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
