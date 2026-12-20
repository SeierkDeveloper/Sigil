// @vitest-environment happy-dom
// Memory in a new chat: which memories are offered for what is typed, the block
// that goes into the message box, and putting it there where the person can
// read and change it before sending.

import { describe, expect, it } from "vitest";
import { CONTEXT_CHARS, CONTEXT_CLOSE, CONTEXT_OPEN, contextBlock, insertContext, pickContext, stripContext, type ContextHead } from "../src/context";

const head = (id: string, title: string, snippet: string, editedAt: string, extra: Partial<ContextHead> = {}): ContextHead => ({ id, title, folder: "ChatGPT", tags: [], snippet, editedAt, ...extra });

const HEADS = [
  head("m1", "Food I cannot eat", "I am allergic to peanuts and I do not eat pork.", "2026-12-18T10:00:00.000Z"),
  head("m2", "Running", "Tuesdays and Thursdays before work. My knee does not like hills.", "2026-12-19T10:00:00.000Z", { folder: "Gemini", tags: ["health"] }),
  head("m3", "Sailing course", "Saving for a course in June.", "2026-12-20T10:00:00.000Z", { folder: "Grok" }),
  head("m4", "About me", "I live by the sea and work as a carpenter.", "2026-12-01T10:00:00.000Z", { folder: "Self", profile: true }),
  head("m5", "Books", "Le Guin and Banks.", "2026-12-10T10:00:00.000Z", { folder: "Perplexity" }),
];

describe("which memories are offered", () => {
  it("puts the ones that share the words typed first, a word in the title before a word in the text", () => {
    const got = pickContext(HEADS, "Plan my running week around the hills", 4);
    expect(got[0]).toMatchObject({ id: "m2", why: "words", folder: "Gemini" });
    expect(pickContext(HEADS, "what food should I cook, no peanuts", 2).map((x) => x.id)[0]).toBe("m1");
  });

  it("then the Self card, then the newest, up to the limit", () => {
    const got = pickContext(HEADS, "Plan my running week", 4);
    expect(got.map((x) => [x.id, x.why])).toEqual([
      ["m2", "words"],
      ["m4", "self"],
      ["m3", "recent"],
      ["m1", "recent"],
    ]);
  });

  it("offers the Self card and the newest when nothing is typed yet, and nothing from an empty vault", () => {
    expect(pickContext(HEADS, "", 3).map((x) => x.id)).toEqual(["m4", "m3", "m2"]);
    expect(pickContext([], "anything")).toEqual([]);
  });

  it("is not moved by small words", () => {
    expect(pickContext(HEADS, "what is the and of it", 1)[0].why).toBe("self");
  });
});

describe("the block for the message box", () => {
  it("names each memory and its folder between two plain marks", () => {
    const block = contextBlock([
      { title: "Food I cannot eat", folder: "ChatGPT", body: "Allergic to peanuts.\nNo pork." },
      { title: "", folder: "Gemini", body: "Runs on Tuesdays." },
    ]);
    expect(block).toBe(`${CONTEXT_OPEN}\nFood I cannot eat (ChatGPT)\nAllergic to peanuts.\nNo pork.\n\nMemory (Gemini)\nRuns on Tuesdays.\n${CONTEXT_CLOSE}`);
    expect(contextBlock([])).toBe("");
  });

  it("stays short enough for a message", () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ title: `Memory ${i}`, folder: "Notes", body: "x".repeat(5000) }));
    const block = contextBlock(many);
    expect(block.length).toBeLessThan(CONTEXT_CHARS + 2000);
    expect(block).toContain("Memory 0");
    expect(block).not.toContain("Memory 9");
  });

  it("comes out again before a message is saved", () => {
    const block = contextBlock([{ title: "Food", folder: "ChatGPT", body: "Allergic to peanuts." }]);
    expect(stripContext(`${block}\n\nWhat should I cook?`)).toBe("What should I cook?");
    expect(stripContext("No block here.")).toBe("No block here.");
    expect(stripContext(`${CONTEXT_OPEN}\ncut off, no end`)).toBe("");
  });
});

describe("putting it in the message box", () => {
  const block = contextBlock([{ title: "Food", folder: "ChatGPT", body: "Allergic to peanuts." }]);

  it("writes above what is typed in a plain text area and tells the page", async () => {
    const box = document.createElement("textarea");
    document.body.append(box);
    box.value = "What should I cook?";
    let heard = 0;
    box.addEventListener("input", () => heard++);
    expect(await insertContext(box, block)).toBe(true);
    expect(box.value).toBe(`${block}\n\nWhat should I cook?`);
    expect(heard).toBe(1);
  });

  it("hands a rich text box the text as a paste, and says so truthfully when the box did not take it", async () => {
    const taking = document.createElement("div");
    taking.setAttribute("contenteditable", "true");
    document.body.append(taking);
    // An editor that handles paste itself, as the sites' editors do.
    taking.addEventListener("paste", (e) => {
      taking.textContent = ((e as ClipboardEvent).clipboardData?.getData("text/plain") ?? "") + taking.textContent;
    });
    taking.textContent = "What should I cook?";
    expect(await insertContext(taking, block)).toBe(true);
    expect(taking.textContent).toBe(`${block}\n\nWhat should I cook?`);

    const deaf = document.createElement("div");
    deaf.setAttribute("contenteditable", "true");
    document.body.append(deaf);
    expect(await insertContext(deaf, block)).toBe(false);
    expect(deaf.textContent).toBe("");
    expect(await insertContext(deaf, "")).toBe(false);
  });
});
