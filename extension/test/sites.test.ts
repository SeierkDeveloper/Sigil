// @vitest-environment happy-dom
// Reading each AI site from fixture markup: an open chat, a new chat, and a page
// whose markup changed. Every site is read with its own layout, and a page the
// extension cannot read gives nothing rather than a guess.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { chatIdOf, chatTitle, composerText, findComposer, isBusy, isEditable, readTurns, siteName, siteOf, SITES, type Site } from "../src/sites";

function page(name: string, title = ""): Document {
  const d = document.implementation.createHTMLDocument(title);
  d.title = title;
  d.body.innerHTML = readFileSync(path.join(import.meta.dirname, "fixtures", `${name}.html`), "utf8");
  return d;
}

const said = (d: Document, site: Site) => readTurns(d, site).map((t) => [t.speaker, t.text]);

describe("the five sites", () => {
  it("are known by their exact hosts, over https only", () => {
    expect(SITES.map((s) => s.id)).toEqual(["chatgpt", "claude", "gemini", "grok", "perplexity"]);
    expect(siteOf("https://chatgpt.com/c/123")).toBe("chatgpt");
    expect(siteOf("https://chat.openai.com/")).toBe("chatgpt");
    expect(siteOf("https://claude.ai/new")).toBe("claude");
    expect(siteOf("https://gemini.google.com/app")).toBe("gemini");
    expect(siteOf("https://grok.com/")).toBe("grok");
    expect(siteOf("https://www.perplexity.ai/search/x")).toBe("perplexity");
    expect(siteOf("https://perplexity.ai/")).toBe("perplexity");
    expect(siteOf("http://chatgpt.com/")).toBeNull();
    expect(siteOf("https://chatgpt.com.example.org/")).toBeNull();
    expect(siteOf("https://google.com/")).toBeNull();
    expect(siteOf("https://x.com/i/grok")).toBeNull();
    expect(siteName("perplexity")).toBe("Perplexity");
  });

  it("tell an open chat from a new one by the address", () => {
    expect(chatIdOf("https://chatgpt.com/c/6763f0a1-9d2c-8001-b1a2-0c1d2e3f4a5b", "chatgpt")).toBe("6763f0a1-9d2c-8001-b1a2-0c1d2e3f4a5b");
    expect(chatIdOf("https://chatgpt.com/g/g-abc/c/6763f0a1-9d2c", "chatgpt")).toBe("6763f0a1-9d2c");
    expect(chatIdOf("https://chatgpt.com/", "chatgpt")).toBeNull();
    expect(chatIdOf("https://claude.ai/chat/0b9f3c1e-55aa-4c1d-9f00-1a2b3c4d5e6f", "claude")).toBe("0b9f3c1e-55aa-4c1d-9f00-1a2b3c4d5e6f");
    expect(chatIdOf("https://claude.ai/new", "claude")).toBeNull();
    expect(chatIdOf("https://gemini.google.com/app/c3f1a2b4d5e6f708", "gemini")).toBe("c3f1a2b4d5e6f708");
    expect(chatIdOf("https://gemini.google.com/u/1/app/c3f1a2b4d5e6f708", "gemini")).toBe("c3f1a2b4d5e6f708");
    expect(chatIdOf("https://gemini.google.com/app", "gemini")).toBeNull();
    expect(chatIdOf("https://grok.com/c/0c1d2e3f-aaaa-bbbb", "grok")).toBe("0c1d2e3f-aaaa-bbbb");
    expect(chatIdOf("https://grok.com/", "grok")).toBeNull();
    expect(chatIdOf("https://www.perplexity.ai/search/science-fiction-like-le-guin-AbC123", "perplexity")).toBe("science-fiction-like-le-guin-AbC123");
    expect(chatIdOf("https://www.perplexity.ai/", "perplexity")).toBeNull();
    expect(chatIdOf("not an address", "claude")).toBeNull();
  });
});

describe("ChatGPT", () => {
  it("reads the turns in order, without buttons or labels", () => {
    expect(said(page("chatgpt-chat"), "chatgpt")).toEqual([
      ["user", "I am allergic to peanuts and I do not eat pork."],
      ["assistant", "Noted. I will keep peanuts and pork out of anything I suggest.\n\nNo peanut oil either.\nSesame is fine unless you say otherwise."],
      ["user", "My sister Maren visits on Friday."],
      ["assistant", "Good to know. Want a menu for Friday?"],
    ]);
  });

  it("still reads a page that lost its role marks, from the labels on each turn", () => {
    expect(said(page("chatgpt-changed"), "chatgpt")).toEqual([
      ["user", "I am allergic to peanuts and I do not eat pork."],
      ["assistant", "Noted. I will keep peanuts and pork out of anything I suggest."],
    ]);
  });

  it("finds the message box on a new chat, and no turns", () => {
    const d = page("chatgpt-new", "ChatGPT");
    expect(readTurns(d, "chatgpt")).toEqual([]);
    const box = findComposer(d, "chatgpt")!;
    expect(box.id).toBe("prompt-textarea");
    expect(isEditable(box)).toBe(true);
    expect(composerText(box)).toBe("");
    expect(chatTitle(d, "chatgpt")).toBe("");
    expect(chatTitle(page("chatgpt-chat", "Dinner plans - ChatGPT"), "chatgpt")).toBe("Dinner plans");
  });
});

describe("Claude", () => {
  it("reads nested answers once, and lists as lines", () => {
    expect(said(page("claude-chat"), "claude")).toEqual([
      ["user", "Plan dinner for Friday. Remember what I told you about food."],
      ["assistant", "A lemon chicken tray bake fits: no peanuts, no pork.\n\nRoast potatoes and fennel.\nAdd the chicken for forty minutes."],
    ]);
  });

  it("finds the message box, and sees that no answer is being written", () => {
    const d = page("claude-chat", "Friday dinner - Claude");
    expect(findComposer(d, "claude")!.getAttribute("data-testid")).toBe("chat-input");
    expect(isBusy(d, "claude")).toBe(false);
    d.querySelector("[data-is-streaming]")!.setAttribute("data-is-streaming", "true");
    expect(isBusy(d, "claude")).toBe(true);
    expect(chatTitle(d, "claude")).toBe("Friday dinner");
    expect(readTurns(page("claude-new", "Claude"), "claude")).toEqual([]);
    expect(findComposer(page("claude-new"), "claude")).not.toBeNull();
  });
});

describe("Gemini", () => {
  it("reads its own elements, keeps the lines of a message and drops the labels for screen readers", () => {
    expect(said(page("gemini-chat"), "gemini")).toEqual([
      ["user", "I run on Tuesdays and Thursdays before work.\n\nMy knee does not like hills."],
      ["assistant", "Understood: two flat runs a week, on Tuesday and Thursday mornings.\n\nI will keep routes level and leave hill repeats out."],
    ]);
  });

  it("finds the message box on a new chat", () => {
    const d = page("gemini-new", "Google Gemini");
    expect(readTurns(d, "gemini")).toEqual([]);
    expect(findComposer(d, "gemini")!.classList.contains("ql-editor")).toBe(true);
    expect(chatTitle(d, "gemini")).toBe("");
  });
});

describe("Grok", () => {
  it("tells the person's rows from its own by the side they are on", () => {
    expect(said(page("grok-chat"), "grok")).toEqual([
      ["user", "I am saving for a sailing course in June. My budget is tight until then."],
      ["assistant", "Got it. Until June I will suggest the cheaper option first.\n\nTell me the course fee and I can make a plan."],
    ]);
  });

  it("finds the message box, whether it is the rich text editor of today or the plain text area from before", () => {
    const rich = findComposer(page("grok-new", "Grok"), "grok")!;
    expect(rich.classList.contains("ProseMirror")).toBe(true);
    expect(isEditable(rich)).toBe(true);
    expect(readTurns(page("grok-new"), "grok")).toEqual([]);
    const box = findComposer(page("grok-chat", "Grok"), "grok")!;
    expect(box).toBeInstanceOf(HTMLTextAreaElement);
    (box as HTMLTextAreaElement).value = "  What does the course cost?  ";
    expect(composerText(box)).toBe("What does the course cost?");
  });
});

describe("Perplexity", () => {
  it("reads each question and its answer, without the numbers of the sources", () => {
    expect(said(page("perplexity-chat"), "perplexity")).toEqual([
      ["user", "I read science fiction, mostly Le Guin and Banks."],
      ["assistant", "Then you may like Ada Palmer and Arkady Martine.\n\nBoth write politics as carefully as Le Guin."],
      ["user", "Anything shorter?"],
      ["assistant", "Try the Murderbot novellas."],
    ]);
  });

  it("finds the message box on the start page", () => {
    const d = page("perplexity-new", "Perplexity");
    expect(readTurns(d, "perplexity")).toEqual([]);
    expect(findComposer(d, "perplexity")!.id).toBe("ask-input");
  });
});

describe("a page that cannot be read", () => {
  it("gives no turns and no message box on any site, and nothing is guessed", () => {
    const d = document.implementation.createHTMLDocument("x");
    d.body.innerHTML = `<main><div class="a1"><div class="b2">Hello there</div><div class="c3">An answer in markup nobody knows</div></div></main>`;
    for (const s of SITES) {
      expect(readTurns(d, s.id)).toEqual([]);
      expect(findComposer(d, s.id)).toBeNull();
      expect(isBusy(d, s.id)).toBe(false);
    }
  });

  it("keeps the line breaks a person typed where the site keeps them", () => {
    const d = document.implementation.createHTMLDocument("x");
    d.body.innerHTML = `<div data-message-author-role="user"><div class="whitespace-pre-wrap">Shopping:\n  eggs\n  rye flour</div></div>`;
    expect(readTurns(d, "chatgpt")).toEqual([{ speaker: "user", text: "Shopping:\neggs\nrye flour" }]);
  });
});
