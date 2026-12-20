// @vitest-environment happy-dom
// Saving a chat by itself: which turns are new after a send, what a saved
// stretch looks like in the inbox, and the queue that keeps inside the vault's
// limits and never keeps text longer than it must.

import { describe, expect, it } from "vitest";
import type { ProposalDraft } from "@sigil/core";
import { AUTO_GAP_MS, AUTO_PER_HOUR, drain, emptyQueue, enqueue, exchangeSince, KEEP_MS, QUIET_MS, ready, room, stretchDrafts, stretchKey, type QueueState, type SendResult } from "../src/autosave";
import { CONTEXT_CLOSE, CONTEXT_OPEN } from "../src/context";
import type { Turn } from "../src/sites";

const u = (text: string): Turn => ({ speaker: "user", text });
const a = (text: string): Turn => ({ speaker: "assistant", text });

describe("what is new after a send", () => {
  const before = [u("Hello"), a("Hi. How can I help?")];

  it("is the message and the answer that followed it", () => {
    const after = [...before, u("I am allergic to peanuts."), a("Noted, no peanuts.")];
    expect(exchangeSince(before, after, "I am allergic to peanuts.", "both")).toEqual([u("I am allergic to peanuts."), a("Noted, no peanuts.")]);
  });

  it("is only the person's own words when they chose so, and nothing when the site is off", () => {
    const after = [...before, u("I am allergic to peanuts."), a("Noted, no peanuts.")];
    expect(exchangeSince(before, after, "I am allergic to peanuts.", "mine")).toEqual([u("I am allergic to peanuts.")]);
    expect(exchangeSince(before, after, "I am allergic to peanuts.", "off")).toEqual([]);
  });

  it("never takes what was on the page before the send, even when the same words were said earlier", () => {
    const earlier = [u("yes"), a("Good."), u("And then?"), a("Then we wait.")];
    const after = [...earlier, u("yes"), a("Done.")];
    expect(exchangeSince(earlier, after, "yes", "both")).toEqual([u("yes"), a("Done.")]);
  });

  it("keeps the person's words from the message box when the page can no longer be read", () => {
    expect(exchangeSince([], [], "I moved to Lisbon in May.", "both")).toEqual([u("I moved to Lisbon in May.")]);
    // The answers can still be read, the person's messages cannot.
    expect(exchangeSince([a("Hi.")], [a("Hi."), a("Lisbon, noted.")], "I moved to Lisbon in May.", "both")).toEqual([u("I moved to Lisbon in May."), a("Lisbon, noted.")]);
  });

  it("leaves out the memory block the person added, so a memory is never saved back", () => {
    const sent = `${CONTEXT_OPEN}\nFood (ChatGPT)\nAllergic to peanuts.\n${CONTEXT_CLOSE}\n\nWhat should I cook on Friday?`;
    const after = [u(sent), a("A lemon chicken tray bake.")];
    expect(exchangeSince([], after, sent, "both")).toEqual([u("What should I cook on Friday?"), a("A lemon chicken tray bake.")]);
    expect(exchangeSince([], after, `${CONTEXT_OPEN}\nonly memory\n${CONTEXT_CLOSE}`, "both")).toEqual([]);
  });

  it("matches a message whatever the page does to its spaces", () => {
    const after = [u("Two lines\n\nof   text"), a("Read.")];
    expect(exchangeSince([], after, "Two lines\nof text", "both")).toHaveLength(2);
  });
});

describe("a saved stretch", () => {
  const stretch = { site: "claude" as const, chat: "abc12345", title: "", url: "https://claude.ai/chat/abc12345", turns: [u("I am allergic to peanuts.\nAnd I do not eat pork."), a("Noted.")], since: 0, at: 0 };

  it("goes to the AI's own folder, named after its first line, in the import format", () => {
    expect(stretchDrafts(stretch)).toEqual([
      { title: "I am allergic to peanuts.", body: "### You\n\nI am allergic to peanuts.\nAnd I do not eat pork.\n\n### Claude\n\nNoted.", tags: ["claude", "chat"], folder: "Claude", url: "https://claude.ai/chat/abc12345" },
    ]);
    expect(stretchDrafts({ ...stretch, title: "Food" })[0].title).toBe("Food");
    expect(stretchDrafts({ ...stretch, turns: [] })).toEqual([]);
  });

  it("is cut into numbered parts below the inbox's limit", () => {
    const long = { ...stretch, title: "Long", turns: [u("x".repeat(60_000)), a("y".repeat(60_000)), u("z".repeat(10))] };
    const drafts = stretchDrafts(long);
    expect(drafts.map((d) => d.title)).toEqual(["Long (part 1 of 2)", "Long (part 2 of 2)"]);
    expect(drafts.every((d) => d.body.length <= 90_000)).toBe(true);
  });
});

function sender(results: SendResult[] = []) {
  const sent: ProposalDraft[] = [];
  const send = async (d: ProposalDraft): Promise<SendResult> => {
    const r = results.shift() ?? { ok: true };
    if (r.ok) sent.push(d);
    return r;
  };
  return { sent, send };
}

const turnsOf = (n: number) => [u(`message ${n}`), a(`answer ${n}`)];
const add = (q: QueueState, chat: string, n: number, now: number) => enqueue(q, { site: "chatgpt", chat, title: "", url: `https://chatgpt.com/c/${chat}`, turns: turnsOf(n) }, now);

describe("the queue", () => {
  it("waits for a chat to be quiet, and sends one stretch with everything said since", async () => {
    let q = add(emptyQueue(), "chat-one1", 1, 0);
    q = add(q, "chat-one1", 2, 30_000);
    expect(ready(q, 60_000)).toEqual([]);
    const s = sender();
    q = await drain(q, 60_000, s.send);
    expect(s.sent).toEqual([]);
    q = await drain(q, 30_000 + QUIET_MS, s.send);
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0].body).toBe("### You\n\nmessage 1\n\n### ChatGPT\n\nanswer 1\n\n### You\n\nmessage 2\n\n### ChatGPT\n\nanswer 2");
    expect(q.held).toEqual({});
    expect(q.saved).toBe(1);
  });

  it("sends at once when the chat is left, and a new chat keeps its stretch when it gets its id", async () => {
    let q = add(emptyQueue(), "new-abc", 1, 0);
    q = enqueue(q, { site: "chatgpt", chat: "6763f0a1", title: "Named", url: "https://chatgpt.com/c/6763f0a1", turns: turnsOf(2) }, 1000, "new-abc");
    expect(Object.keys(q.held)).toEqual([stretchKey("chatgpt", "6763f0a1")]);
    const s = sender();
    q = await drain(q, 2000, s.send, [stretchKey("chatgpt", "6763f0a1")]);
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toMatchObject({ title: "Named", folder: "ChatGPT", url: "https://chatgpt.com/c/6763f0a1" });
    expect(s.sent[0].body).toContain("message 1");
    expect(s.sent[0].body).toContain("answer 2");
  });

  it("stays inside the hour's limit and the pace of the minute, and sends the rest later", async () => {
    let q = emptyQueue();
    const s = sender();
    let now = 0;
    for (let i = 0; i < AUTO_PER_HOUR + 3; i++) q = add(q, `chat-${String(i).padStart(4, "0")}`, i, now);
    now = QUIET_MS;
    q = await drain(q, now, s.send);
    expect(s.sent).toHaveLength(1);
    // Straight away again: the pace of one every few seconds holds.
    q = await drain(q, now + 1000, s.send);
    expect(s.sent).toHaveLength(1);
    for (let i = 0; i < 60; i++) q = await drain(q, (now += AUTO_GAP_MS), s.send);
    expect(s.sent).toHaveLength(AUTO_PER_HOUR);
    expect(room(q, now)).toBe(0);
    expect(Object.keys(q.held)).toHaveLength(3);
    // An hour later the rest goes out.
    for (let i = 0; i < 5; i++) q = await drain(q, (now += 3600_000 + AUTO_GAP_MS), s.send);
    expect(s.sent).toHaveLength(AUTO_PER_HOUR + 3);
    expect(q.held).toEqual({});
  });

  it("holds back when the vault says to slow down, and tries again later with nothing lost", async () => {
    let q = add(emptyQueue(), "chat-one1", 1, 0);
    const s = sender([{ ok: false, code: "propose_limit", message: "This app has sent 30 suggestions in the last hour. Try again later." }]);
    q = await drain(q, QUIET_MS, s.send);
    expect(s.sent).toEqual([]);
    expect(Object.keys(q.held)).toHaveLength(1);
    expect(q.lastError).toContain("30 suggestions");
    q = await drain(q, QUIET_MS + 60_000, s.send);
    expect(s.sent).toEqual([]);
    q = await drain(q, QUIET_MS + 11 * 60_000, s.send);
    expect(s.sent).toHaveLength(1);
    expect(q.lastError).toBe("");
  });

  it("lets a stretch go when the key was revoked, and says so", async () => {
    let q = add(emptyQueue(), "chat-one1", 1, 0);
    const s = sender([{ ok: false, code: "app_revoked", message: "This app key was revoked." }]);
    q = await drain(q, QUIET_MS, s.send);
    expect(q.held).toEqual({});
    expect(q.dropped).toBe(1);
    expect(q.lastError).toBe("This app key was revoked.");
  });

  it("never keeps text longer than six hours", async () => {
    let q = add(emptyQueue(), "chat-one1", 1, 0);
    q = { ...q, holdUntil: KEEP_MS * 2 };
    const s = sender();
    q = await drain(q, KEEP_MS + 1, s.send);
    expect(q.held).toEqual({});
    expect(s.sent).toEqual([]);
    expect(q.dropped).toBe(1);
  });

  it("ignores a stretch with no turns", () => {
    expect(enqueue(emptyQueue(), { site: "grok", chat: "c1", title: "", url: "https://grok.com/c/c1", turns: [] }, 0)).toEqual(emptyQueue());
  });
});
