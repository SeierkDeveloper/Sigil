// Turns what is on screen into memory suggestions: a selection, a page, or a
// whole conversation on one of the AI sites, read from the page itself. Pure
// functions over the DOM, so they are tested against fixed markup.

import type { ProposalDraft } from "@sigil/core";
import { chatTitle, clean, readTurns, siteName, siteOf, type Site, type Speaker, type Turn } from "./sites";

export { siteOf };
export type { Site, Speaker, Turn };

export interface Conversation {
  site: Site;
  title: string;
  url: string;
  turns: Turn[];
}

export interface PageCapture {
  title: string;
  url: string;
  text: string;
  description?: string;
}

/** Bodies are cut into parts below the inbox's limit for one suggestion. */
export const PART_CHARS = 90_000;
export const PAGE_TEXT_LIMIT = 20_000;

/** The chat a page of one of the AI sites shows, read with that site's own layout. */
export function parseSite(doc: Document, url: string, site: Site): Conversation {
  return { site, title: chatTitle(doc, site) || `${siteName(site)} conversation`, url, turns: readTurns(doc, site) };
}

export const parseChatGpt = (doc: Document, url: string) => parseSite(doc, url, "chatgpt");
export const parseClaude = (doc: Document, url: string) => parseSite(doc, url, "claude");

export function parseConversation(doc: Document, url: string): Conversation | null {
  const site = siteOf(url);
  return site ? parseSite(doc, url, site) : null;
}

/**
 * One suggestion per conversation, in the same shape the vault's import uses
 * ("### You" and "### ChatGPT" headings). Very long conversations become
 * numbered parts.
 */
export function conversationDrafts(c: Conversation): ProposalDraft[] {
  const name = siteName(c.site);
  const blocks = c.turns.map((t) => `### ${t.speaker === "user" ? "You" : name}\n\n${t.text}`);
  const parts: string[] = [];
  let current = "";
  for (const block of blocks) {
    const piece = block.length > PART_CHARS ? block.slice(0, PART_CHARS) : block;
    if (current && current.length + piece.length + 2 > PART_CHARS) {
      parts.push(current);
      current = "";
    }
    current = current ? `${current}\n\n${piece}` : piece;
  }
  if (current) parts.push(current);
  return parts.map((body, i) => ({
    title: parts.length > 1 ? `${c.title} (part ${i + 1} of ${parts.length})` : c.title,
    body,
    tags: [c.site, "conversation"],
    folder: name,
    url: c.url,
  }));
}

export function selectionDraft(selection: string, page: { title: string; url: string }): ProposalDraft {
  const text = clean(selection);
  const first = text.split("\n")[0].slice(0, 80);
  return { title: page.title ? `From ${page.title}` : first || "Saved selection", body: text, tags: ["web", "selection"], url: page.url };
}

export function pageDraft(page: PageCapture): ProposalDraft {
  const lines = [page.description ? clean(page.description) : "", clean(page.text).slice(0, PAGE_TEXT_LIMIT)].filter(Boolean);
  return { title: page.title || page.url, body: lines.join("\n\n") || page.url, tags: ["web", "page"], url: page.url };
}

/** Runs inside the page (injected by the extension) to read its title and main text. */
export function extractPage(): PageCapture {
  const main = document.querySelector("article, main, [role='main']") ?? document.body;
  const description = document.querySelector('meta[name="description"]')?.getAttribute("content") ?? undefined;
  return { title: document.title, url: location.href, text: (main as HTMLElement).innerText ?? "", description };
}
