// Memory into a new chat: which memories fit what the person is typing, the
// block of text offered for the message box, and putting it there. The search
// runs in the extension over titles, tags and first lines it decrypted itself;
// what the person types is never sent anywhere.

export interface ContextHead {
  id: string;
  title: string;
  folder: string;
  tags: string[];
  snippet: string;
  editedAt: string;
  /** True for the Self card: who you are, in your own words. */
  profile?: boolean;
}

export interface ContextItem {
  id: string;
  title: string;
  folder: string;
  snippet: string;
  /** Why it is offered: it matches the words typed, it is the Self card, or it is among the newest. */
  why: "words" | "self" | "recent";
}

export const CONTEXT_LIMIT = 4;

const STOP = new Set(
  "a an and are as at be but by can could did do does for from had has have how i if in into is it its me my of on or our should so than that the their them then there these they this to too us was we were what when where which who why will with would you your about any some more most not no yes please tell give make need want like just also".split(
    " ",
  ),
);

function words(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 2 && !STOP.has(t));
}

const hit = (have: string[], term: string) => have.some((t) => t === term || (term.length >= 4 && t.startsWith(term)) || (t.length >= 4 && term.startsWith(t)));

/**
 * The memories to offer for what is typed so far: the ones that share its
 * words first (a word in the title counts most), then the Self card, then the
 * newest, up to `limit`. With nothing typed, the Self card and the newest.
 */
export function pickContext(heads: ContextHead[], query: string, limit = CONTEXT_LIMIT): ContextItem[] {
  const terms = [...new Set(words(query))];
  const newest = [...heads].sort((a, b) => (a.editedAt < b.editedAt ? 1 : a.editedAt > b.editedAt ? -1 : 0));
  const scored = newest
    .map((h) => {
      const title = words(h.title);
      const tags = h.tags.flatMap(words);
      const text = words(h.snippet);
      let score = 0;
      for (const term of terms) score += hit(title, term) ? 3 : hit(tags, term) ? 2 : hit(text, term) ? 1 : 0;
      return { h, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  const out: ContextItem[] = [];
  const add = (h: ContextHead, why: ContextItem["why"]) => {
    if (out.length < limit && !out.some((x) => x.id === h.id)) out.push({ id: h.id, title: h.title, folder: h.folder, snippet: h.snippet.slice(0, 160), why });
  };
  for (const { h } of scored) add(h, "words");
  for (const h of newest) if (h.profile) add(h, "self");
  for (const h of newest) add(h, "recent");
  return out;
}

export const CONTEXT_OPEN = "[From my Sigil memory]";
export const CONTEXT_CLOSE = "[End of Sigil memory]";
export const CONTEXT_MEMORY_CHARS = 1_500;
export const CONTEXT_CHARS = 6_000;

/** The text offered for the message box: each memory with its title and folder, between two plain marks. */
export function contextBlock(memories: { title: string; folder: string; body: string }[]): string {
  const parts: string[] = [];
  let used = 0;
  for (const m of memories) {
    const body = m.body.replace(/\r\n/g, "\n").trim().slice(0, CONTEXT_MEMORY_CHARS);
    const part = `${m.title.trim() || "Memory"} (${m.folder})\n${body}`;
    if (used + part.length > CONTEXT_CHARS && parts.length) break;
    parts.push(part);
    used += part.length;
  }
  return parts.length ? `${CONTEXT_OPEN}\n${parts.join("\n\n")}\n${CONTEXT_CLOSE}` : "";
}

/** A message without the memory block the person accepted, so a memory is never saved back as a new one. */
export function stripContext(text: string): string {
  let out = text;
  for (;;) {
    const a = out.indexOf(CONTEXT_OPEN);
    if (a < 0) break;
    const b = out.indexOf(CONTEXT_CLOSE, a);
    out = b < 0 ? out.slice(0, a) : out.slice(0, a) + out.slice(b + CONTEXT_CLOSE.length);
  }
  return out.replace(/^\s+/, "").replace(/\n{3,}/g, "\n\n");
}

function holds(el: HTMLElement, mark: string): boolean {
  const text = el instanceof HTMLTextAreaElement ? el.value : (typeof el.innerText === "string" && el.innerText) || el.textContent || "";
  return text.includes(mark);
}

/**
 * Puts the memory block at the top of the message box, above what is already
 * typed, where the person can read, change or delete it before sending. True
 * when the box really holds it afterwards; false leaves the page as it was, and
 * the chip offers to copy the text instead.
 */
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function insertContext(el: HTMLElement, block: string): Promise<boolean> {
  if (!block) return false;
  const doc = el.ownerDocument;
  const text = `${block}\n\n`;
  if (el instanceof HTMLTextAreaElement) {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    const next = text + el.value;
    // The site's own code listens for input on the element; setting the value the way typing does lets it see the change.
    if (setter) setter.call(el, next);
    else el.value = next;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return holds(el, CONTEXT_OPEN);
  }
  try {
    el.focus();
    const sel = doc.getSelection?.();
    if (sel) {
      const range = doc.createRange();
      range.selectNodeContents(el);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    // Rich text boxes take pasted plain text with its lines; insertText is the older way some still need.
    const Clip = doc.defaultView?.ClipboardEvent;
    const Data = doc.defaultView?.DataTransfer;
    if (Clip && Data) {
      const data = new Data();
      data.setData("text/plain", text);
      el.dispatchEvent(new Clip("paste", { clipboardData: data, bubbles: true, cancelable: true }));
      // Some editors take the paste in on their next turn; wait for it before trying anything else, so it is never put in twice.
      await settle(120);
      if (holds(el, CONTEXT_OPEN)) return true;
    }
    if (typeof doc.execCommand === "function" && doc.execCommand("insertText", false, text)) await settle(120);
  } catch {
    return false;
  }
  return holds(el, CONTEXT_OPEN);
}
