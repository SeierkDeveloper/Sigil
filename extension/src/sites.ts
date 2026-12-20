// How each AI site lays out a chat: where the turns are, where the message box
// is, and how to tell a new chat from an open one. Every site gets several ways
// of reading it, tried in order, so a change to one page does not blind the
// extension; when none of them finds anything, nothing is guessed. Pure
// functions over the DOM, tested against fixture markup of each site.

import { AI_SITES, aiSiteName, aiSiteOf, type AiSite } from "@sigil/core/aisites";

export type Site = AiSite;
export type Speaker = "user" | "assistant";

export interface Turn {
  speaker: Speaker;
  text: string;
}

/** One way of finding the turns of a chat on a page. */
interface Reading {
  /** Elements that hold one turn each, of either speaker. */
  turns: string;
  /** Who spoke, from the turn's element. Null leaves the element out. */
  who(el: Element): Speaker | null;
  /** Inside a turn, the part that holds the words (the first that matches). The whole turn when left out or not found. */
  body?: Partial<Record<Speaker, string>>;
}

export interface SiteAdapter {
  id: Site;
  name: string;
  readings: Reading[];
  /** The message box, most exact first. */
  composers: string[];
  /** The id of an open chat in the address. Null on a new chat. */
  chat: RegExp;
  /** Shown while an answer is still being written. */
  busy: string[];
  /** Endings of the page title that are the site's own name. */
  titleEnds: string[];
}

const bySelector =
  (user: string, assistant: string) =>
  (el: Element): Speaker | null =>
    el.matches(user) ? "user" : el.matches(assistant) ? "assistant" : null;

const hasClass = (el: Element | null, name: string) => !!el && typeof el.className === "string" && el.className.split(/\s+/).includes(name);

/** Grok aligns the person's bubbles to the end of the row and its own to the start. */
function grokWho(el: Element): Speaker | null {
  for (let at: Element | null = el; at; at = at.parentElement) {
    if (hasClass(at, "items-end")) return "user";
    if (hasClass(at, "items-start")) return "assistant";
  }
  return null;
}

const ADAPTERS: Record<Site, SiteAdapter> = {
  chatgpt: {
    id: "chatgpt",
    name: "ChatGPT",
    readings: [
      { turns: "[data-message-author-role]", who: (el) => roleOf(el.getAttribute("data-message-author-role")), body: { user: ".whitespace-pre-wrap", assistant: ".markdown" } },
      { turns: "article[data-turn]", who: (el) => roleOf(el.getAttribute("data-turn")), body: { user: ".whitespace-pre-wrap", assistant: ".markdown" } },
      {
        turns: 'article[data-testid^="conversation-turn-"]',
        who: (el) => {
          const label = (el.querySelector("h5, h6, .sr-only")?.textContent ?? "").trim().toLowerCase();
          return label.startsWith("you") ? "user" : label.startsWith("chatgpt") ? "assistant" : null;
        },
        body: { user: ".whitespace-pre-wrap", assistant: ".markdown" },
      },
    ],
    composers: ["#prompt-textarea", 'textarea[data-testid="prompt-textarea"]', 'form div.ProseMirror[contenteditable="true"]', "form textarea"],
    chat: /^\/(?:g\/[^/]+\/)?c\/([A-Za-z0-9-]{8,})/,
    busy: ['[data-testid="stop-button"]', 'button[aria-label*="Stop" i]'],
    titleEnds: ["- ChatGPT", "| ChatGPT"],
  },
  claude: {
    id: "claude",
    name: "Claude",
    readings: [
      { turns: '[data-testid="user-message"], .font-claude-response, .font-claude-message', who: bySelector('[data-testid="user-message"]', ".font-claude-response, .font-claude-message") },
      { turns: ".font-user-message, [data-is-streaming]", who: bySelector(".font-user-message", "[data-is-streaming]") },
    ],
    composers: ['[data-testid="chat-input"]', 'div.ProseMirror[contenteditable="true"]', 'div[contenteditable="true"][role="textbox"]', "fieldset textarea"],
    chat: /^\/chat\/([A-Za-z0-9-]{8,})/,
    busy: ['[data-is-streaming="true"]', 'button[aria-label*="Stop" i]'],
    titleEnds: ["- Claude", "| Claude"],
  },
  gemini: {
    id: "gemini",
    name: "Gemini",
    readings: [
      { turns: "user-query, model-response", who: bySelector("user-query", "model-response"), body: { user: ".query-text", assistant: "message-content, .model-response-text" } },
      { turns: ".user-query-container, .response-container", who: bySelector(".user-query-container", ".response-container"), body: { user: ".query-text", assistant: ".markdown" } },
    ],
    composers: ['rich-textarea .ql-editor[contenteditable="true"]', '.ql-editor[contenteditable="true"]', 'div[contenteditable="true"][role="textbox"]', "textarea"],
    chat: /^\/(?:u\/\d+\/)?(?:app|gem\/[^/]+)\/([A-Za-z0-9_-]{8,})/,
    busy: ['button[aria-label*="Stop" i]', ".stop-icon"],
    titleEnds: ["- Gemini", "| Gemini", "- Google Gemini"],
  },
  grok: {
    id: "grok",
    name: "Grok",
    readings: [
      { turns: '[id^="response-"]', who: grokWho, body: { user: ".message-bubble", assistant: ".message-bubble" } },
      { turns: ".message-bubble", who: grokWho },
    ],
    composers: ['form div.ProseMirror[contenteditable="true"]', 'textarea[aria-label*="Grok" i]', "form textarea", 'div[contenteditable="true"]'],
    chat: /^\/(?:c|chat)\/([A-Za-z0-9-]{8,})/,
    busy: ['button[aria-label*="Stop" i]'],
    titleEnds: ["- Grok", "| Grok"],
  },
  perplexity: {
    id: "perplexity",
    name: "Perplexity",
    readings: [
      {
        turns: '[class~="group/query"], [id^="markdown-content-"]',
        who: bySelector('[class~="group/query"]', '[id^="markdown-content-"]'),
      },
      { turns: '[data-testid="thread-query"], [data-testid="thread-answer"]', who: bySelector('[data-testid="thread-query"]', '[data-testid="thread-answer"]') },
      { turns: "main h1, main .prose", who: bySelector("h1", ".prose") },
    ],
    composers: ["#ask-input", 'textarea[placeholder*="Ask" i]', 'div[contenteditable="true"][role="textbox"]', "main textarea"],
    chat: /^\/search\/([^/?#]{4,})/,
    busy: ['button[aria-label*="Stop" i]'],
    titleEnds: ["- Perplexity", "| Perplexity"],
  },
};

function roleOf(value: string | null): Speaker | null {
  return value === "user" || value === "assistant" ? value : null;
}

export const SITES: readonly SiteAdapter[] = AI_SITES.map((s) => ADAPTERS[s.id]);

export function adapterOf(site: Site): SiteAdapter {
  return ADAPTERS[site];
}

export function siteOf(url: string): Site | null {
  return aiSiteOf(url);
}

export function siteName(site: Site): string {
  return aiSiteName(site);
}

export function clean(text: string): string {
  return text
    .replace(/ /g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Parts of a turn that are the page's own furniture, never the words: buttons, icons, labels for screen readers. */
const FURNITURE = "button, svg, style, script, [aria-hidden='true'], .sr-only, .cdk-visually-hidden, .visually-hidden";

const PARAGRAPH = new Set(["P", "PRE", "H1", "H2", "H3", "H4", "H5", "H6", "UL", "OL", "BLOCKQUOTE", "TABLE", "HR"]);
const LINE = new Set(["DIV", "LI", "TR", "SECTION", "ARTICLE", "DT", "DD"]);

function keepsLines(el: Element): boolean {
  if (el.tagName === "PRE" || el.tagName === "TEXTAREA") return true;
  if (/(^|\s)whitespace-pre(-wrap|-line)?(\s|$)/.test(typeof el.className === "string" ? el.className : "")) return true;
  return /white-space:\s*pre/.test(el.getAttribute("style") ?? "");
}

/**
 * The words of a turn, read from the markup itself rather than from how the
 * page is laid out, so a turn reads the same whether or not it is on screen:
 * paragraphs and list items become lines, the page's own furniture is left
 * out, and line breaks the person typed are kept where the site keeps them.
 */
function textOf(el: Element): string {
  let out = "";
  /** A break between blocks: the text ends with at least this many line ends, never more for two blocks in a row. */
  const need = (lines: number) => {
    if (!lines || !out) return;
    const has = /\n*$/.exec(out)![0].length;
    if (has < lines) out += "\n".repeat(lines - has);
  };
  const walk = (node: Node, pre: boolean) => {
    if (node.nodeType === 3) {
      const t = node.nodeValue ?? "";
      out += pre ? t : t.replace(/\s+/g, " ");
      return;
    }
    if (node.nodeType !== 1) return;
    const e = node as Element;
    if (e.matches(FURNITURE)) return;
    if (e.tagName === "BR") {
      out += "\n";
      return;
    }
    const gap = PARAGRAPH.has(e.tagName) ? 2 : LINE.has(e.tagName) ? 1 : 0;
    need(gap);
    const keep = pre || keepsLines(e);
    for (const child of [...e.childNodes]) walk(child, keep);
    need(gap);
  };
  walk(el, keepsLines(el));
  return clean(
    out
      .split("\n")
      .map((line) => line.replace(/[ \t]+/g, " ").trim())
      .join("\n"),
  );
}

/** Drops matches that sit inside another match, so nested wrappers are not read twice. */
function outermost(els: Element[]): Element[] {
  return els.filter((el) => !els.some((other) => other !== el && other.contains(el)));
}

function read(doc: Document, r: Reading): Turn[] {
  const turns: Turn[] = [];
  let found: Element[];
  try {
    found = outermost([...doc.querySelectorAll(r.turns)]);
  } catch {
    return [];
  }
  for (const el of found) {
    const speaker = r.who(el);
    if (!speaker) continue;
    const inner = r.body?.[speaker];
    const body = (inner && el.querySelector(inner)) || el;
    const text = textOf(body);
    if (text) turns.push({ speaker, text });
  }
  return turns;
}

/**
 * The turns on the page, in order. The first way of reading that finds any
 * turn is used; an empty list means the page is a new chat or could not be read.
 */
export function readTurns(doc: Document, site: Site): Turn[] {
  for (const r of ADAPTERS[site].readings) {
    const turns = read(doc, r);
    if (turns.length) return turns;
  }
  return [];
}

/** The id of the chat an address shows, or null when it is a new chat (or another page of the site). */
export function chatIdOf(url: string, site: Site): string | null {
  try {
    const m = ADAPTERS[site].chat.exec(new URL(url).pathname);
    return m ? m[1].replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 100) : null;
  } catch {
    return null;
  }
}

function visible(el: Element): boolean {
  const h = el as HTMLElement;
  if (h.hidden || h.getAttribute("aria-hidden") === "true") return false;
  // Layout is not there in tests; an element with no size on a live page is not the box people type in.
  if (typeof h.getBoundingClientRect !== "function") return true;
  const r = h.getBoundingClientRect();
  return !(r.width === 0 && r.height === 0 && h.isConnected && h.ownerDocument.defaultView?.getComputedStyle(h).display === "none");
}

/** The box the person types in. Null when the page has none the extension knows. */
export function findComposer(doc: Document, site: Site): HTMLElement | null {
  for (const sel of ADAPTERS[site].composers) {
    let el: Element | null = null;
    try {
      el = [...doc.querySelectorAll(sel)].find(visible) ?? null;
    } catch {
      el = null;
    }
    if (el) return el as HTMLElement;
  }
  return null;
}

export function isEditable(el: Element | null): el is HTMLElement {
  if (!el) return false;
  if (el instanceof HTMLTextAreaElement) return !el.readOnly && !el.disabled;
  const h = el as HTMLElement;
  return h.isContentEditable === true || h.getAttribute("contenteditable") === "true" || h.getAttribute("contenteditable") === "";
}

/** What the message box holds right now. */
export function composerText(el: HTMLElement): string {
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) return clean(el.value);
  return clean((typeof el.innerText === "string" && el.innerText) || el.textContent || "");
}

/** An answer is still being written. Best effort: false when the site shows no sign the extension knows. */
export function isBusy(doc: Document, site: Site): boolean {
  return ADAPTERS[site].busy.some((sel) => {
    try {
      return !!doc.querySelector(sel);
    } catch {
      return false;
    }
  });
}

/** The chat's own title, without the site's name. Empty when the page title is only the site's name. */
export function chatTitle(doc: Document, site: Site): string {
  const a = ADAPTERS[site];
  let t = (doc.title ?? "").trim();
  for (const end of a.titleEnds) if (t.endsWith(end)) t = t.slice(0, -end.length).trim();
  const plain = t.toLowerCase();
  if (!t || plain === a.name.toLowerCase() || plain === `google ${a.name.toLowerCase()}` || plain === "new chat") return "";
  return t.slice(0, 200);
}
