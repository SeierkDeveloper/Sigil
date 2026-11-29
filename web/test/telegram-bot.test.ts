// The Telegram bot through the real router, against a fake Bot API: the
// webhook's secret, linking a vault, the privacy statement, sealed capture of
// text, voice notes and photos, talking to the self, the Mini App's launch
// data, retries on Telegram's rate limits, and the copy of every message.

import { beforeEach, describe, expect, it } from "vitest";
import { openProposal, type ProposalPayload } from "@sigil/core";
import { count, dumpDb, signedUp } from "./helpers";
import { BOT, COPY_BANNED, kit, linked, MAYA_TG, OWNER_TG, SECRET, stubModel, TOKEN, work, type Kit } from "./telegramKit";
import * as ops from "../src/vault/ops";
import * as tg from "../src/vault/telegramOps";
import { botCall, setBotFetch } from "../src/server/telegram/botapi";
import { checkInitData, signInitData } from "../src/server/telegram/initdata";
import { setTelegramConfig } from "../src/server/telegram/config";

const CANARY = "CANARY-telegram-plaintext-91";

let k: Kit;
beforeEach(() => {
  k = kit();
});

describe("the webhook", () => {
  it("takes only updates carrying the secret Telegram was given, and is off without a token", async () => {
    const bad = await k.h.raw("POST", "telegram/webhook", { body: { update_id: 1 }, headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "wrong-secret-0000000000" } });
    expect(bad.status).toBe(401);
    const none = await k.h.raw("POST", "telegram/webhook", { body: { update_id: 1 }, headers: { "content-type": "application/json" } });
    expect(none.status).toBe(401);
    setTelegramConfig({ token: null, secret: null, username: null });
    const off = await k.h.raw("POST", "telegram/webhook", { body: { update_id: 1 }, headers: { "x-telegram-bot-api-secret-token": SECRET } });
    expect(off.status).toBe(404);
    const config = await (await k.h.raw("GET", "telegram/config")).json();
    expect(config).toMatchObject({ enabled: false, missing: ["TELEGRAM_BOT_TOKEN", "TELEGRAM_WEBHOOK_SECRET", "TELEGRAM_BOT_USERNAME"] });
  });

  it("handles an update Telegram sends twice only once", async () => {
    const u = k.fake.userMessage({ chat: OWNER_TG.id, from: OWNER_TG, text: "/help" });
    await k.deliver(u);
    await k.deliver(u);
    expect(k.fake.callsOf("sendMessage")).toHaveLength(1);
    expect(k.fake.last(OWNER_TG.id)?.text).toMatch(/^<b>How to use this bot<\/b>/);
  });
});

describe("linking a vault", () => {
  it("links with a one-time code from the vault, and says the mode plainly", async () => {
    const o = await signedUp(k.h);
    const { code, link } = await tg.linkCode(o.b.api);
    expect(link).toBe(`https://t.me/${BOT}?start=link_${code}`);
    await k.say(`/start link_${code}`);
    expect(k.fake.last(OWNER_TG.id)?.text).toMatch(/^<b>Linked\. This chat now belongs to your vault\.<\/b>\n\n<b>Your mode<\/b>  Sealed\n/);
    const state = await tg.loadTelegram(o.b.api);
    expect(state.link).toMatchObject({ mode: "sealed", publicKey: null });
    // The code works once.
    await k.say(`/start link_${code}`);
    expect(k.fake.last(OWNER_TG.id)?.text).toMatch(/not valid any more/);
    // Only a code's hash was kept, and it is gone.
    expect(dumpDb(k.h.db)).not.toContain(code);
  });

  it("does not link a Telegram account to a second vault", async () => {
    await linked(k);
    const other = await signedUp(k.h);
    const { code } = await tg.linkCode(other.b.api);
    await k.say(`/start link_${code}`);
    expect(k.fake.last(OWNER_TG.id)?.text).toMatch(/already linked to another vault/);
  });

  it("links from inside the Mini App with Telegram's signed launch data", async () => {
    const o = await signedUp(k.h);
    const fields = { auth_date: String(Math.floor(Date.now() / 1000)), query_id: "AAE1", user: JSON.stringify({ id: OWNER_TG.id, first_name: "Sam" }) };
    const initData = signInitData(fields, TOKEN);
    expect(checkInitData(initData, TOKEN)?.user.id).toBe(String(OWNER_TG.id));
    // Signed by another bot, changed, or old: refused.
    expect(checkInitData(signInitData(fields, "999:another-bot-token-aaaaaaaaaaaaaaaaaaaaaa"), TOKEN)).toBeNull();
    expect(checkInitData(initData.replace("Sam", "Eve"), TOKEN)).toBeNull();
    expect(checkInitData(signInitData({ ...fields, auth_date: String(Math.floor(Date.now() / 1000) - 3 * 86_400) }, TOKEN), TOKEN)).toBeNull();
    await expect(tg.linkFromMiniApp(o.b.api, initData.replace("Sam", "Eve"))).rejects.toThrow(/did not check out/);
    const state = await tg.linkFromMiniApp(o.b.api, initData);
    expect(state.link).toMatchObject({ mode: "sealed" });
    expect(k.fake.last(OWNER_TG.id)?.text).toMatch(/^<b>Linked\./);
  });

  it("tells someone who is not linked that nothing is kept, and keeps nothing", async () => {
    await k.deliver(k.fake.userMessage({ chat: MAYA_TG.id, from: MAYA_TG, text: `remember this ${CANARY}` }));
    expect(k.fake.last(MAYA_TG.id)?.text).toMatch(/not linked to a vault yet, so nothing you send is kept/);
    expect(k.fake.last(MAYA_TG.id)?.buttons[0][0]).toMatchObject({ text: "Open my vault", webApp: expect.stringMatching(/\/tg$/) });
    expect(dumpDb(k.h.db)).not.toContain(CANARY);
    expect(count(k.h.db, "SELECT COUNT(*) AS n FROM proposals")).toBe(0);
  });
});

describe("what the bot says about privacy", () => {
  it("says plainly that bot chats are not end-to-end encrypted, names the three modes and the mode now", async () => {
    await linked(k, "phone");
    await k.say("/privacy");
    const text = k.fake.last(OWNER_TG.id)!.text;
    expect(text).toContain("Telegram bot chats are not end-to-end encrypted.");
    expect(text).toContain("The bot never holds your vault key.");
    expect(text).toMatch(/<b>Sealed\.<\/b> [^\n]+ The bot can lock your vault, but never open it\./);
    expect(text).toMatch(/<b>On your phone\.<\/b> /);
    expect(text).toMatch(/<b>Your own node\.<\/b> /);
    expect(text).toContain("Your mode now is On your phone.");
  });
});

describe("sealed capture", () => {
  it("seals text into the inbox, deletes the message from the chat and keeps nothing readable", async () => {
    const o = await linked(k, "sealed");
    await k.say(`parked on level 3, spot 41 ${CANARY}`);
    const msgs = k.fake.messages(OWNER_TG.id);
    expect(msgs.some((m) => m.text.includes(CANARY))).toBe(false);
    expect(msgs[msgs.length - 1].text).toBe("Sealed into your inbox. Only your vault can open it.");
    const data = await ops.loadVault(o.b.api, o.vault);
    const p = data.proposals.find((x) => x.appId === "telegram")!;
    expect(p.payload).toMatchObject({ via: "capture", body: `parked on level 3, spot 41 ${CANARY}`, tags: ["telegram"] });
    expect(dumpDb(k.h.db)).not.toContain(CANARY);
    const log = await ops.loadLog(o.b.api);
    expect(log.entries.some((e) => e.appId === "telegram" && e.kind === "capture" && e.memoryId === p.id)).toBe(true);
  });

  it("seals a voice note as sound, to be turned into text on the device, and a photo as a picture", async () => {
    const o = await linked(k, "sealed");
    k.fake.addFile("voice-1", new Uint8Array([79, 103, 103, 83, 1, 2, 3, 4]), "voice/file_1.oga");
    await k.deliver(k.fake.userMessage({ chat: OWNER_TG.id, from: OWNER_TG, extra: { voice: { file_id: "voice-1", duration: 4, mime_type: "audio/ogg", file_size: 8 } } }));
    expect(k.fake.last(OWNER_TG.id)?.text).toMatch(/^Voice note sealed into your inbox\. It is turned into text on your device/);
    k.fake.addFile("photo-1", new Uint8Array([255, 216, 255, 224, 9, 9]), "photos/file_2.jpg");
    await k.deliver(k.fake.userMessage({ chat: OWNER_TG.id, from: OWNER_TG, extra: { photo: [{ file_id: "photo-1", width: 800, height: 600, file_size: 6 }], caption: "the whiteboard" } }));
    const data = await ops.loadVault(o.b.api, o.vault);
    const box = data.box!;
    const rows = k.h.db.prepare("SELECT id, app_id, sealed FROM proposals ORDER BY created_at").all() as { id: string; app_id: string; sealed: string }[];
    const opened = rows.map((r) => openProposal(box, { id: r.id, appId: r.app_id, sealed: r.sealed })) as ProposalPayload[];
    expect(opened[0]).toMatchObject({ title: "Voice note", audio: { type: "audio/ogg", seconds: 4, data: Buffer.from([79, 103, 103, 83, 1, 2, 3, 4]).toString("base64") } });
    expect(opened[1]).toMatchObject({ body: "the whiteboard", image: { type: "image/jpeg" } });
  });

  it("says so when the inbox is full, and keeps the message where it is", async () => {
    await linked(k, "sealed");
    const userId = (k.h.db.prepare("SELECT user_id FROM tg_links").get() as { user_id: string }).user_id;
    const ins = k.h.db.prepare("INSERT INTO proposals (id, user_id, app_id, sealed, size, created_at) VALUES (?, ?, 'x', 's1.x', 1, ?)");
    for (let i = 0; i < 500; i++) ins.run(`fill${String(i).padStart(8, "0")}`, userId, new Date().toISOString());
    await k.say("one more thing");
    expect(k.fake.last(OWNER_TG.id)?.text).toMatch(/Your inbox is full/);
    expect(k.fake.messages(OWNER_TG.id).some((m) => m.text === "one more thing")).toBe(true);
  });
});

describe("talking to your self", () => {
  it("with the vault closed, answers at once with a button that opens the vault on the question", async () => {
    await linked(k, "phone");
    await k.say("when is the dentist?");
    const card = k.fake.last(OWNER_TG.id)!;
    expect(card.text).toBe("Your vault is closed, so your self cannot answer here yet. Open it and the answer appears.");
    expect(card.buttons[0][0]).toMatchObject({ text: "Open your self", webApp: expect.stringMatching(/\/tg\?start=ask_[A-Za-z0-9_-]+$/) });
  });

  it("answers from the whole vault in the owner's open vault, every sentence with its source", async () => {
    const o = await linked(k, "phone");
    await ops.createMemory(o.b.api, o.data.folders[0], { title: "Dentist", body: "Dentist appointment on 4 December at 9:30." });
    await work(o); // the vault checks in: it is online now
    await k.say("when is the dentist?");
    const model = stubModel((system) => {
      const n = /<memory n="(\d+)" title="Dentist"/.exec(system)?.[1] ?? "1";
      return `Your dentist appointment is on 4 December at 9:30 [${n}].`;
    });
    const r = await work(o, model);
    expect(r.done).toBe(1);
    const answer = k.fake.last(OWNER_TG.id)!;
    expect(answer.text).toBe("Your dentist appointment is on 4 December at 9:30. [1]\n\nSources:\n1. Dentist");
    expect(answer.buttons[0][0]).toMatchObject({ text: "1. Dentist", webApp: expect.stringMatching(/start=m_/) });
  });

  it("in Sealed mode, posts no answer: the question waits to be opened in the vault", async () => {
    const o = await linked(k, "sealed");
    await work(o);
    await k.say(`what did I promise Jonas? ${CANARY}`);
    const r = await work(o, stubModel(() => "x [1]."));
    expect(r.done).toBe(0);
    expect(k.fake.messages(OWNER_TG.id).some((m) => m.text.includes(CANARY))).toBe(false);
    expect(dumpDb(k.h.db)).not.toContain(CANARY);
  });
});

describe("Telegram's limits", () => {
  it("waits the seconds a 429 asks for and tries again; a 5xx is tried again; a 400 is not", async () => {
    const waits: number[] = [];
    setBotFetch(k.fake.handle, { sleep: async (ms) => void waits.push(ms) });
    k.fake.failures.push({ method: "sendMessage", status: 429, retryAfter: 3 }, { method: "sendMessage", status: 502 });
    const r = await botCall<{ message_id: number }>("sendMessage", { chat_id: 1, text: "hi" });
    expect(r.message_id).toBe(1);
    expect(waits).toEqual([3000, 1000]);
    k.fake.failures.push({ method: "sendMessage", status: 400 });
    await expect(botCall("sendMessage", { chat_id: 1, text: "hi" })).rejects.toThrow(/400/);
    expect(k.fake.callsOf("sendMessage")).toHaveLength(4);
  });
});

describe("the bot's words", () => {
  it("never use dashes, arrows, check marks, emoji, or claim more than the code does", async () => {
    const o = await linked(k, "phone");
    for (const c of ["/help", "/privacy", "/start", "/prove", "/approve", "/routines", "/node", "/log", "/verify", "/emergency", "/catchup", "/seal", "/meet", "/groupmemory", "/lockdown", "/nonsense", "/ask"]) await k.say(c);
    await k.say("something to keep");
    await k.say("a question?");
    void o;
    const words = k.fake.botWords();
    expect(words.length).toBeGreaterThan(20);
    for (const w of words) expect(w, w).not.toMatch(COPY_BANNED);
  });
});
