// The bot in groups and on a timer: catch-up kept only for members who asked,
// a group's shared memory only with every member's yes (and for holders), an
// agreement and a meeting of selves asked for by replying to a message, a
// public self asked from a chat, and routines and promise reminders that wake
// with nothing of what they say known to the server.

import { beforeEach, describe, expect, it } from "vitest";
import { cleanRules, parseRoutine } from "@sigil/core";
import { count, dumpDb, signedUp } from "./helpers";
import { kit, linked, MAYA_TG, OWNER_TG, stubModel, work, type Kit } from "./telegramKit";
import * as ops from "../src/vault/ops";
import * as tg from "../src/vault/telegramOps";
import * as pub from "../src/vault/publicOps";
import * as self from "../src/vault/selfOps";
import { createMemorySpace } from "../src/vault/memoryOps";
import { remindersTick, routinesTick } from "../src/server/telegram/watch";
import { settled } from "../src/server/telegram/routes";

const GROUP = -100777;
const CANARY = "CANARY-group-talk-63";
const LENA = { id: 555003, first_name: "Lena", last_name: "Park" };

let k: Kit;
beforeEach(() => {
  k = kit();
  k.fake.memberCounts.set(String(GROUP), 4);
});

const inGroup = (from: { id: number; first_name: string }, text: string, replyTo?: number) => k.deliver(k.fake.userMessage({ chat: GROUP, from, text, group: "Design team", replyTo }));

describe("catch-up in a group", () => {
  it("keeps nothing until a member asks, then keeps the group's messages sealed for that member alone", async () => {
    const o = await linked(k, "phone");
    await inGroup(LENA, `before anyone asked ${CANARY}`);
    expect(count(k.h.db, "SELECT COUNT(*) AS n FROM tg_items")).toBe(0);
    await inGroup(OWNER_TG, "/catchup");
    expect(k.fake.last(GROUP)?.text).toMatch(/^Sam Rivera turned on catch-up\. From now on this bot keeps this group's messages for them, sealed so only their own vault can read them, for up to seven days/);
    await inGroup(LENA, "decided: we ship on the 15th");
    await inGroup(LENA, "@sam can you check the copy before noon?");
    await inGroup(MAYA_TG, "does anyone have the brand file?");
    await inGroup(LENA, `slides https://example.org/slides ${CANARY}`);
    expect(count(k.h.db, "SELECT COUNT(*) AS n FROM tg_items WHERE kind = 'group'")).toBe(4);
    await work(o);
    await inGroup(OWNER_TG, "/catchup");
    expect(k.fake.last(GROUP)?.text).toBe("Sent to you in private.");
    let data = await ops.loadVault(o.b.api, o.vault);
    await tg.saveTelegramSettings(o.b.api, o.vault, { ...data.telegram, names: ["sam"] });
    await work(o);
    const summary = k.fake.last(OWNER_TG.id)!.text;
    expect(summary).toMatch(/^Design team: 4 messages from 2 people/);
    expect(summary).toContain("For you:\n- Lena Park: @sam can you check the copy before noon?");
    expect(summary).toContain("Questions nobody answered yet:\n- Maya Lind: does anyone have the brand file?");
    expect(summary).toContain("Decided:\n- Lena Park: decided: we ship on the 15th");
    // Caught up: what was kept is gone.
    expect(count(k.h.db, "SELECT COUNT(*) AS n FROM tg_items WHERE kind = 'group'")).toBe(0);
    expect(dumpDb(k.h.db)).not.toContain(CANARY);
    data = await ops.loadVault(o.b.api, o.vault);
    void data;
  });

  it("forgets the group when the bot is removed", async () => {
    await linked(k, "phone");
    await inGroup(OWNER_TG, "/catchup");
    await inGroup(LENA, "hello");
    await k.deliver({ update_id: k.fake.nextUpdateId(), my_chat_member: { chat: { id: GROUP, type: "supergroup", title: "Design team" }, new_chat_member: { status: "left", user: k.fake.bot } } });
    expect(count(k.h.db, "SELECT COUNT(*) AS n FROM tg_items")).toBe(0);
    expect(count(k.h.db, "SELECT COUNT(*) AS n FROM tg_catchup")).toBe(0);
  });
});

describe("a group's shared memory", () => {
  it("comes with holding, waits for every member's yes, and writes each day into the shared memory the owner picked", async () => {
    const o = await linked(k, "phone");
    await inGroup(OWNER_TG, "/groupmemory");
    expect(k.fake.last(GROUP)?.text).toBe("Group memory comes with holding Sigil. The rest of the bot works for everyone.");
    const userId = (k.h.db.prepare("SELECT user_id FROM tg_links").get() as { user_id: string }).user_id;
    k.h.db.prepare("INSERT INTO holder_links (user_id, address, balance, tier, linked_at, checked_at) VALUES (?, '0x0000000000000000000000000000000000000001', 2000000, 'bearer', ?, ?)").run(userId, new Date().toISOString(), new Date().toISOString());
    await inGroup(OWNER_TG, "/groupmemory");
    const ask = k.fake.last(GROUP)!;
    expect(ask.text).toMatch(/Nothing is kept until every member says yes here[^]*1 of 3 said yes\.$/);
    await inGroup(LENA, `nothing kept yet ${CANARY}`);
    expect(count(k.h.db, "SELECT COUNT(*) AS n FROM tg_items WHERE kind = 'gmem'")).toBe(0);
    await k.tap(ask.id, ask.buttons[0][0].data!, LENA, GROUP);
    await k.tap(ask.id, ask.buttons[0][0].data!, MAYA_TG, GROUP);
    expect(k.fake.last(GROUP)?.text).toMatch(/^Every member said yes\./);
    await inGroup(LENA, "the launch party is on friday");
    await inGroup(MAYA_TG, "i'll bring cake");
    expect(count(k.h.db, "SELECT COUNT(*) AS n FROM tg_items WHERE kind = 'gmem'")).toBe(2);
    let data = await ops.loadVault(o.b.api, o.vault);
    const spaceId = await createMemorySpace(o.b.api, data, { name: "Design team history", kind: "family", about: "Our group", myName: "Sam" });
    await tg.saveTelegramSettings(o.b.api, o.vault, { ...data.telegram, groupSpaces: { [String(GROUP)]: spaceId } });
    await work(o);
    data = await ops.loadVault(o.b.api, o.vault);
    const story = data.spaces.find((s) => s.id === spaceId)!.memories[0];
    expect(story.body).toMatch(/\d\d:\d\d Lena Park: the launch party is on friday\n\d\d:\d\d Maya Lind: i'll bring cake/);
    expect(count(k.h.db, "SELECT COUNT(*) AS n FROM tg_items WHERE kind = 'gmem'")).toBe(0);
    // Any member can stop it.
    await inGroup(MAYA_TG, "/groupmemory off");
    expect(k.fake.last(GROUP)?.text).toMatch(/turned group memory off/);
    await inGroup(LENA, "after it stopped");
    expect(count(k.h.db, "SELECT COUNT(*) AS n FROM tg_items WHERE kind = 'gmem'")).toBe(0);
  });
});

describe("agreements and meetings asked for in a chat", () => {
  it("/seal asks the other person, and only after their yes does the asker's vault learn their vault code", async () => {
    const sam = await linked(k, "phone");
    // Maya links her own vault to the bot.
    const maya = await signedUp(k.h);
    const { code } = await tg.linkCode(maya.b.api);
    await k.deliver(k.fake.userMessage({ chat: MAYA_TG.id, from: MAYA_TG, text: `/start link_${code}` }));
    await inGroup(MAYA_TG, "I'll deliver the logo by Friday for 300 EUR");
    const terms = k.fake.last(GROUP)!;
    await inGroup(OWNER_TG, "/seal", terms.id);
    const ask = k.fake.last(GROUP)!;
    expect(ask.text).toMatch(/^Sam Rivera asks Maya Lind to seal this as an agreement\./);
    const state = await tg.loadTelegram(sam.b.api);
    const req = state.link!.requests[0];
    expect(req).toMatchObject({ kind: "seal", state: "asked", peer: null, role: "from" });
    // Someone else's tap counts for nothing.
    await k.tap(ask.id, ask.buttons[0][0].data!, LENA, GROUP);
    expect((await tg.loadTelegram(sam.b.api)).link!.requests[0].state).toBe("asked");
    await k.tap(ask.id, ask.buttons[0][0].data!, MAYA_TG, GROUP);
    const after = (await tg.loadTelegram(sam.b.api)).link!.requests[0];
    expect(after).toMatchObject({ state: "agreed", peer: maya.data.boxPublic });
    expect(k.fake.withButton(OWNER_TG.id, "Sign and send")?.text).toMatch(/^Maya Lind is in\./);
  });

  it("/meet lets the two selves talk once the other says yes: each vault invites and accepts on its own", async () => {
    const sam = await linked(k, "phone");
    const maya = await signedUp(k.h);
    const { code } = await tg.linkCode(maya.b.api);
    await k.deliver(k.fake.userMessage({ chat: MAYA_TG.id, from: MAYA_TG, text: `/start link_${code}` }));
    await inGroup(MAYA_TG, "we should catch up next week");
    await inGroup(OWNER_TG, "/meet a coffee next week", k.fake.last(GROUP)!.id);
    const ask = k.fake.last(GROUP)!;
    await k.tap(ask.id, ask.buttons[0][0].data!, MAYA_TG, GROUP);
    await work(sam);
    const mayaState = await tg.loadTelegram(maya.b.api);
    expect(mayaState.link!.requests[0]).toMatchObject({ kind: "meet", role: "to", state: "started" });
    let mayaData = await ops.loadVault(maya.b.api, maya.vault);
    expect(mayaData.meets[0]).toMatchObject({ role: "invitee", state: "invited" });
    await tg.telegramOnce(maya.b.api, maya.vault, mayaData, mayaState, { model: null });
    mayaData = await ops.loadVault(maya.b.api, maya.vault);
    expect(mayaData.meets[0].state).toBe("running");
  });
});

describe("a public self, asked from a chat", () => {
  it("is asked as a visitor would ask, and its answer is posted where it was asked, marked as AI", async () => {
    const s = await signedUp(k.h);
    const work_ = await ops.addFolder(s.b.api, s.vault, "Public work");
    await ops.createMemory(s.b.api, work_, { title: "Talks", body: "I give talks about memory and privacy." });
    let data = await ops.loadVault(s.b.api, s.vault);
    await pub.savePublic(s.b.api, s.vault, data, { handle: "samwise", name: "Sam's AI self", greeting: "Ask me.", rules: cleanRules({}), folderIds: [work_.id], perVisitorHour: 5, showAnswers: false, enabled: true, appId: null });
    await self.saveModel(s.b.api, s.vault, { provider: "anthropic", model: "claude-opus-5-5", apiKey: "sk-ant-test" });
    data = await ops.loadVault(s.b.api, s.vault);
    await k.deliver(k.fake.userMessage({ chat: GROUP, from: MAYA_TG, text: "/ask @nobody what do you do?", group: "Design team" }));
    expect(k.fake.last(GROUP)?.text).toBe("There is no public self at @nobody on this node.");
    await k.deliver(k.fake.userMessage({ chat: GROUP, from: MAYA_TG, text: "/ask @samwise what do you talk about?", group: "Design team" }));
    expect(k.fake.last(GROUP)?.text).toMatch(/public self is offline right now/);
    // The owner's vault opens and starts answering.
    await pub.servePublicOnce(s.b.api, data, { model: stubModel(() => "I talk about memory and privacy [1].") });
    await k.deliver(k.fake.userMessage({ chat: GROUP, from: MAYA_TG, text: "/ask @samwise what do you talk about?", group: "Design team" }));
    await pub.servePublicOnce(s.b.api, data, { model: stubModel(() => "I talk about memory and privacy [1].") });
    await k.tick();
    expect(k.fake.last(GROUP)?.text).toMatch(/^@samwise's AI self answers:\n\nI talk about memory and privacy\.[^]*This is an AI answer, not @samwise in person\.$/);
  });
});

describe("routines and promises", () => {
  it("wake on time with only their schedule known to the server, and say what they say from the vault", async () => {
    const o = await linked(k, "phone");
    let data = await ops.loadVault(o.b.api, o.vault);
    const parsed = parseRoutine("every day at 9 remind me to stretch", "UTC");
    if (!parsed.ok) throw new Error(parsed.reason);
    await tg.saveTelegramSettings(o.b.api, o.vault, { ...data.telegram, routines: [{ id: "routine00001", words: "every day at 9 remind me to stretch", ...parsed, on: true, createdAt: new Date().toISOString() }] });
    expect(dumpDb(k.h.db)).not.toContain("stretch");
    const now = Date.now();
    await routinesTick(k.h.db, now);
    expect(count(k.h.db, "SELECT COUNT(*) AS n FROM tg_items WHERE kind = 'routine'")).toBe(0);
    await routinesTick(k.h.db, now + 25 * 3600_000);
    expect(count(k.h.db, "SELECT COUNT(*) AS n FROM tg_items WHERE kind = 'routine'")).toBe(1);
    await work(o);
    expect(k.fake.last(OWNER_TG.id)?.text).toBe("Reminder: stretch");
    data = await ops.loadVault(o.b.api, o.vault);
    void data;
  });

  it("keep to the tier's count: holders keep more, and nobody is ever cut off for the day", async () => {
    const o = await linked(k, "phone");
    const data = await ops.loadVault(o.b.api, o.vault);
    const parsed = parseRoutine("every day at 9 my promises", "UTC");
    if (!parsed.ok) throw new Error(parsed.reason);
    const many = Array.from({ length: 4 }, (_, i) => ({ id: `routine0000${i}`, words: "x", ...parsed, on: true, createdAt: "" }));
    await expect(tg.saveTelegramSettings(o.b.api, o.vault, { ...data.telegram, routines: many })).rejects.toThrow(/You can keep 3 routines; holders keep more/);
    expect((await tg.loadTelegram(o.b.api)).limits).toEqual({ routines: 3, askers: 3, groupMemory: false });
  });

  it("remind the owner of a promise when it is due, from what the vault keeps", async () => {
    const o = await linked(k, "phone");
    const data = await ops.loadVault(o.b.api, o.vault);
    const { findPromises } = await import("@sigil/core");
    const p = findPromises("i'll send you the deck tonight", { to: "Jonas Berg", chat: "c1", at: new Date().toISOString() });
    await tg.saveTelegramSettings(o.b.api, o.vault, { ...data.telegram, promiseList: p });
    await remindersTick(k.h.db, Date.parse(p[0].dueAt) + 1000);
    await work(o);
    expect(k.fake.last(OWNER_TG.id)?.text).toMatch(/^A promise is due\. To Jonas Berg: send you the deck tonight \(due [^)]+\)\.\nYou said: "i'll send you the deck tonight"$/);
    await settled();
  });
});
