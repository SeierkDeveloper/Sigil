// Agents and the owner's own node, through the connector's own code against the
// real router: an agent asks its owner in Telegram and gets the answer sealed to
// a key made for that question; a pin and a rollback reach the owner with a
// one-tap restore; and the owner's node answers in Telegram with a key only it
// and the vault hold.

import { beforeEach, describe, expect, it } from "vitest";
import { parseAppKey, type AgentRules } from "@sigil/core";
import { count, dumpDb, readerFor } from "./helpers";
import { kit, linked, MAYA_TG, OWNER_TG, stubModel, type Kit } from "./telegramKit";
import * as ops from "../src/vault/ops";
import * as tg from "../src/vault/telegramOps";
import * as agents from "../src/vault/agentOps";
import { OwnerAsker, TelegramNode } from "../../connector/src/telegram";
import { AgentMemory } from "../../connector/src/agent";
import { createServer, formatOwnerAnswer } from "../../connector/src/server";
import { settled } from "../src/server/telegram/routes";
import { telegramExport } from "../../packages/core/test/fixtures/telegram";

const CANARY = "CANARY-agent-question-31";
const RULES: AgentRules = { remember: true, recall: true, forget: true, handoff: true };

let k: Kit;
beforeEach(() => {
  k = kit();
});

describe("ask_owner", () => {
  it("asks the owner in Telegram; one tap answers, and the answer reaches the agent sealed to its own key", async () => {
    const o = await linked(k, "phone");
    const app = await ops.connectApp(o.b.api, o.vault, { name: "Builder", kind: "claude-code" }, []);
    const asker = new OwnerAsker(readerFor(k.h, app.appKey));
    const waiting = asker.ask(`Deploy the release branch now? ${CANARY}`, ["Yes", "No"], 5);
    await new Promise((r) => setTimeout(r, 50));
    await settled();
    const q = k.fake.last(OWNER_TG.id)!;
    expect(q.text).toBe(`An app connected on ${new Date().toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" })} asks you:\n\nDeploy the release branch now? ${CANARY}`);
    expect(q.buttons.map((r) => r[0].text)).toEqual(["Yes", "No", "Answer in words"]);
    await k.tap(q.id, q.buttons[0][0].data!);
    const answer = await waiting;
    expect(answer).toMatchObject({ state: "answered", text: "Yes" });
    expect(formatOwnerAnswer(answer)).toBe("The user answered in Telegram:\n\nYes");
    expect(k.fake.messages(OWNER_TG.id).find((m) => m.id === q.id)!.buttons[0][0].text).toBe("You answered: Yes");
    // The question was never kept, and the answer was kept only sealed until the agent picked it up.
    expect(dumpDb(k.h.db)).not.toContain(CANARY);
    expect(count(k.h.db, "SELECT COUNT(*) AS n FROM tg_asks")).toBe(0);
  });

  it("takes an answer in words, and says plainly when there is none yet", async () => {
    const o = await linked(k, "phone");
    const app = await ops.connectApp(o.b.api, o.vault, { name: "Builder", kind: "claude-code" }, []);
    const asker = new OwnerAsker(readerFor(k.h, app.appKey));
    const first = await asker.ask("Which client should I email first?", [], 0);
    expect(first.state).toBe("waiting");
    expect(formatOwnerAnswer(first)).toMatch(/^No answer yet: the question waits in the user's Telegram\. Call ask_owner with id /);
    await settled();
    const q = k.fake.last(OWNER_TG.id)!;
    await k.tap(q.id, q.buttons[0][0].data!);
    const prompt = k.fake.last(OWNER_TG.id)!;
    expect(prompt.forceReply).toBe(true);
    await k.say("the one from Tuesday", { replyTo: prompt.id });
    expect(await asker.wait(first.id, 1)).toMatchObject({ state: "answered", text: "the one from Tuesday" });
  });

  it("is an MCP tool, and is refused for an app the owner turned off or without Telegram", async () => {
    const o = await linked(k, "phone");
    const app = await ops.connectApp(o.b.api, o.vault, { name: "Builder", kind: "claude-code" }, []);
    await o.b.api.put(`telegram/apps/${app.appId}`, { asks: false });
    const reader = readerFor(k.h, app.appKey);
    const server = createServer(reader, undefined, undefined, undefined, new OwnerAsker(reader));
    const tools = (server as unknown as { _registeredTools: Record<string, { handler: (a: unknown) => Promise<{ content: { text: string }[] }> }> })._registeredTools;
    expect(Object.keys(tools)).toContain("ask_owner");
    const r = await tools.ask_owner.handler({ question: "May I?", wait_seconds: 0 });
    expect(r.content[0].text).toBe("The user turned off questions in Telegram for this app.");
  });
});

describe("agents' memory", () => {
  it("a pin reaches the owner with a one-tap restore; restoring puts the folder back exactly, with no key", async () => {
    const o = await linked(k, "phone");
    const made = await agents.createAgent(o.b.api, o.vault, { name: "Trader", kind: "other", read: [], write: [], rules: RULES });
    const agent = new AgentMemory(readerFor(k.h, made.appKey));
    await agent.remember({ title: "Risk limit", body: "Max 2% per trade." });
    const pin = await agent.pin();
    await settled();
    const alert = k.fake.withButton(OWNER_TG.id, `Restore version ${pin.version}`)!;
    expect(alert.text).toBe(`An agent connected on ${new Date().toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" })} pinned version ${pin.version} of its memory.`);
    await agent.remember({ title: "Bad idea", body: "Go all in." });
    await k.tap(alert.id, alert.buttons[0][0].data!);
    const confirm = k.fake.last(OWNER_TG.id)!;
    expect(confirm.text).toMatch(/^Restore An agent connected on .+'s memory to version 1\?/);
    await k.tap(confirm.id, confirm.buttons[0][0].data!);
    expect(k.fake.last(OWNER_TG.id)?.text).toMatch(/^Restored to version 1: 0 memories brought back, 1 put away\. That is now version 3/);
    const data = await ops.loadVault(o.b.api, o.vault);
    expect(data.memories.filter((m) => m.folderId === made.folder.id).map((m) => m.title)).toEqual(["Risk limit"]);
  });
});

describe("the owner's own node", () => {
  async function withNode() {
    const o = await linked(k, "phone");
    const folder = await ops.addFolder(o.b.api, o.vault, "Telegram");
    const view = tg.readExport(JSON.stringify(telegramExport()));
    for (const d of view.drafts) await ops.createMemory(o.b.api, folder, d);
    let data = await ops.loadVault(o.b.api, o.vault);
    data = await tg.keepVoice(o.b.api, o.vault, data, view.voice);
    const style = data.folders.find((f) => f.name === "How I write")!;
    const notes = await ops.addFolder(o.b.api, o.vault, "Notes");
    await ops.createMemory(o.b.api, notes, { title: "Dentist", body: "Dentist appointment on 4 December at 9:30." });
    const app = await ops.connectApp(o.b.api, o.vault, { name: "My node", kind: "other" }, [folder, style, notes]);
    const state = await tg.loadTelegram(o.b.api);
    await tg.setUpNode(o.b.api, o.vault, data, state, { id: app.appId, secret: parseAppKey(app.appKey).secret });
    await tg.setPrefs(o.b.api, { mode: "node" });
    await k.deliver({ update_id: k.fake.nextUpdateId(), business_connection: { id: "conn-node", user: { id: OWNER_TG.id, first_name: "Sam", is_bot: false }, user_chat_id: OWNER_TG.id, date: 1, is_enabled: true, rights: { can_reply: true } } });
    return { o, app };
  }

  it("drafts in the owner's voice from its own key, and the vault gets nothing to do while it is online", async () => {
    const { o, app } = await withNode();
    const node = new TelegramNode(readerFor(k.h, app.appKey), { model: stubModel(() => "Hi Maya,\n\nThat sounds great, I will be there!\n\nBest,\nSam") });
    await node.open();
    await node.once();
    await k.deliver({ update_id: k.fake.nextUpdateId(), business_message: { message_id: 77, business_connection_id: "conn-node", date: Math.floor(Date.now() / 1000), chat: { id: MAYA_TG.id, type: "private", first_name: "Maya" }, from: { is_bot: false, ...MAYA_TG }, text: "brunch on sunday at 11?" } });
    // The node is online: the open vault is given nothing, so nothing is done twice.
    const vaultSees = await o.b.api.get<{ items: unknown[] }>("telegram/pending");
    expect(vaultSees.items).toEqual([]);
    const done = await node.once();
    expect(done).toEqual([{ id: expect.any(String), kind: "dm", result: "draft" }]);
    await settled();
    expect(k.fake.last(OWNER_TG.id)?.text).toBe("that sounds great, i'll be there");
  });

  it("answers the owner's questions, and refuses to work while the self is frozen", async () => {
    const { o, app } = await withNode();
    const node = new TelegramNode(readerFor(k.h, app.appKey), { model: null });
    await node.open();
    await node.once();
    await k.say("when is the dentist?");
    expect((await node.once())[0]).toMatchObject({ kind: "ask", result: "answer" });
    await settled();
    expect(k.fake.last(OWNER_TG.id)?.text).toMatch(/^No model key is set for your self, so these are the memories that answer best:\n\[1\] Dentist: Dentist appointment on 4 December/);
    await tg.lockdownNow(o.b.api);
    // Lockdown revokes every app key, the node's too.
    await expect(node.once()).rejects.toThrow(/revoked/);
  });
});
