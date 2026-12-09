// The tools, the retriever and the middleware, in a real createAgent and a real
// LangGraph graph, against a vault in memory. No model is called: the chat
// model plays a script.

import { readFileSync } from "node:fs";
import net from "node:net";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, HumanMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { END, MessagesAnnotation, START, StateGraph } from "@langchain/langgraph";
import { ToolNode, toolsCondition } from "@langchain/langgraph/prebuilt";
import { createAgent } from "langchain";
import { SigilClient } from "sigil-memory";
import { describe, expect, it } from "vitest";
import { takeAttempts } from "../../shared/no-network";
import { FakeVault, plainText } from "../../shared/testing";
import { latestUserText, SigilRetriever, sigilContext, sigilTools, toDocument, type SigilMemoryClient } from "../src/index";

const CANARY = "CANARY-langchain-4c";

async function setup(opts: Parameters<FakeVault["newApp"]>[1] = { memory: true }) {
  const vault = new FakeVault();
  const sigil = new SigilClient({ vault: vault.url, appKey: await vault.newApp("Tutor", opts), appName: "Tutor", fetch: vault.fetch });
  return { vault, sigil };
}

/** A chat model that answers from a script and keeps what it was sent. */
class ScriptedChatModel extends BaseChatModel {
  seen: BaseMessage[][] = [];
  constructor(private replies: AIMessage[]) {
    super({});
  }
  _llmType() {
    return "scripted";
  }
  bindTools() {
    return this;
  }
  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    this.seen.push(messages);
    const message = this.replies.shift();
    if (!message) throw new Error("The script has no more replies.");
    return { generations: [{ message, text: message.text }] };
  }
}

const callTool = (name: string, args: Record<string, unknown>, id: string) => new AIMessage({ content: "", tool_calls: [{ id, name, args, type: "tool_call" }] });

describe("sigilTools", () => {
  it("remember, recall and forget, in plain text", async () => {
    const { vault, sigil } = await setup();
    const [rememberTool, recallTool, forgetTool] = sigilTools(sigil);
    expect([rememberTool, recallTool, forgetTool].map((t) => t.name)).toEqual(["sigil_remember", "sigil_recall", "sigil_forget"]);
    const out: string = await rememberTool.invoke({ text: "Prefers short answers.", tags: ["style"] });
    const id = out.split(" as ")[1].replace(/\.$/, "");
    expect((await vault.openMemory(id)).title).toBe("Prefers short answers.");
    expect(await recallTool.invoke({ query: "short answers" })).toMatch(new RegExp(`^\\[${id}\\] Prefers short answers\\.`));
    expect(await recallTool.invoke({ query: "nothing like it" })).toBe("No memories matched.");
    expect(await forgetTool.invoke({ ids: [id, "someone-elses-1"] })).toBe("Deleted 1. Not deleted (not this app's, or not found): someone-elses-1.");
    expect(sigilTools(sigil, { forget: false, prefix: "vault" }).map((t) => t.name)).toEqual(["vault_remember", "vault_recall"]);
  });

  it("tells the model a refusal in fixed words", async () => {
    const { sigil } = await setup({});
    const [rememberTool, recallTool] = sigilTools(sigil);
    expect(await rememberTool.invoke({ text: "x" })).toBe("This app has no memory of its own in the user's vault, so nothing can be saved or deleted.");
    expect(await recallTool.invoke({})).toBe("No memories matched.");
  });
});

describe("SigilRetriever", () => {
  it("gives memories as Documents, and the newest when a question matches nothing", async () => {
    const { sigil } = await setup();
    await sigil.remember({ text: "Learning Spanish, prefers lessons in the morning.", tags: ["spanish"] });
    await sigil.remember("Lives near a lake.");
    const docs = await new SigilRetriever({ client: sigil, k: 3 }).invoke("spanish");
    expect(docs.map((d) => d.pageContent)).toEqual(["Learning Spanish, prefers lessons in the morning."]);
    expect(docs[0].metadata).toMatchObject({ source: "Remembered by Tutor", folder: "Tutor memory", tags: ["spanish"] });
    expect(docs[0].id).toBe(docs[0].metadata.id);
    // A whole sentence rarely matches every word: then the newest stand in.
    expect(await new SigilRetriever({ client: sigil, k: 3 }).invoke("what should we plan for this week?")).toHaveLength(2);
    expect(await new SigilRetriever({ client: sigil, k: 3, newestIfNone: false }).invoke("what should we plan?")).toEqual([]);
    expect((await new SigilRetriever({ client: sigil, k: 1, folder: "Tutor memory" }).invoke("lake")).map((d) => d.pageContent)).toEqual(["Lives near a lake."]);
    expect(toDocument((await sigil.recall("lake"))[0]).pageContent).toBe("Lives near a lake.");
  });
});

describe("sigilContext with createAgent", () => {
  it("remembers in one turn and starts the next with what it saved", async () => {
    const { vault, sigil } = await setup();
    const model = new ScriptedChatModel([
      callTool("sigil_remember", { text: `Prefers lessons in the morning. ${CANARY}`, tags: ["schedule"] }, "c1"),
      new AIMessage("Noted."),
      new AIMessage("Here is a morning lesson."),
    ]);
    const agent = createAgent({ model, tools: sigilTools(sigil), systemPrompt: "Teach Spanish.", middleware: [sigilContext(sigil)] });

    const first = await agent.invoke({ messages: [new HumanMessage("Remember that I like mornings.")] });
    expect(first.messages.at(-1)!.text).toBe("Noted.");
    const home = (await sigil.memory())!.folderId;
    expect((await vault.memoriesIn(home)).map((m) => m.body)).toEqual([`Prefers lessons in the morning. ${CANARY}`]);
    expect(vault.sent.join("\n")).not.toContain(CANARY);
    expect(vault.sent.join("\n")).not.toContain(plainText("Prefers lessons"));
    expect(model.seen[0][0].text).toBe("Teach Spanish.");

    const second = await agent.invoke({ messages: [new HumanMessage("Plan my lesson for the morning")] });
    expect(second.messages.at(-1)!.text).toBe("Here is a morning lesson.");
    const system = model.seen.at(-1)![0];
    expect(system.getType()).toBe("system");
    expect(system.text.startsWith("Teach Spanish.\n\nWhat this person's Sigil vault says that may bear on this:\n- ")).toBe(true);
    expect(system.text).toContain("Prefers lessons in the morning.");
  });

  it("looks a message up once per turn, and adds nothing when the vault cannot be reached", async () => {
    const { sigil } = await setup();
    await sigil.remember("Likes tea.");
    const asked: string[] = [];
    const counting: SigilMemoryClient = { remember: (i) => sigil.remember(i), recall: (q, o) => (asked.push(q), sigil.recall(q, o)), forget: (ids) => sigil.forget(ids) };
    const model = new ScriptedChatModel([callTool("sigil_recall", { query: "tea" }, "c1"), new AIMessage("You like tea.")]);
    const agent = createAgent({ model, tools: sigilTools(sigil), middleware: [sigilContext(counting)] });
    await agent.invoke({ messages: [new HumanMessage("What do I like to drink with tea?")] });
    expect(model.seen).toHaveLength(2);
    expect(asked).toEqual(["What do I like to drink with tea?", ""]);
    // With no system prompt of its own, the block is the system message.
    expect(model.seen[1][0].text.startsWith("What this person's Sigil vault says")).toBe(true);

    const vault = new FakeVault();
    const down = new SigilClient({ vault: vault.url, appKey: await vault.newApp("Tutor", { memory: true }), fetch: async () => Promise.reject(new Error("offline")) });
    const quiet = new ScriptedChatModel([new AIMessage("fine")]);
    await createAgent({ model: quiet, tools: [], systemPrompt: "Be brief.", middleware: [sigilContext(down)] }).invoke({ messages: [new HumanMessage("hello")] });
    expect(quiet.seen[0].map((m) => m.text)).toEqual(["Be brief.", "hello"]);
  });

  it("reads the latest human message", () => {
    expect(latestUserText([new HumanMessage("first"), new AIMessage("reply"), new HumanMessage("second")])).toBe("second");
    expect(latestUserText([new AIMessage("reply")])).toBe("");
  });
});

describe("in a LangGraph graph", () => {
  it("runs the tools in a ToolNode", async () => {
    const { vault, sigil } = await setup();
    const tools = sigilTools(sigil);
    const model = new ScriptedChatModel([callTool("sigil_remember", { text: "Vegetarian." }, "c1"), new AIMessage("Noted.")]);
    const graph = new StateGraph(MessagesAnnotation)
      .addNode("agent", async (state) => ({ messages: [await model.invoke(state.messages)] }))
      .addNode("tools", new ToolNode(tools))
      .addEdge(START, "agent")
      .addConditionalEdges("agent", toolsCondition, ["tools", END])
      .addEdge("tools", "agent")
      .compile();
    const out = await graph.invoke({ messages: [new HumanMessage("Remember: I am vegetarian.")] });
    expect(out.messages.map((m) => m.getType())).toEqual(["human", "ai", "tool", "ai"]);
    expect(out.messages[2].text).toMatch(/^Saved to the user's vault as /);
    expect((await vault.memoriesIn((await sigil.memory())!.folderId)).map((m) => m.body)).toEqual(["Vegetarian."]);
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
