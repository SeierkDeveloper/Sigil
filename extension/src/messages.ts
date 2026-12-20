// Messages between the extension's parts (the page script, the popup and the
// background worker). Anything arriving here is checked before it is used:
// a page script runs next to pages the extension does not control.

import { isAiSite } from "@sigil/core/aisites";
import type { Conversation, Speaker, Turn } from "./capture";
import type { SaveMode } from "./autosave";
import type { ContextItem } from "./context";
import { cleanAuto, type AutoSettings } from "./settings";

export type Message =
  | { type: "sigil:capture-conversation"; conversation: Conversation }
  | { type: "sigil:save-selection"; tabId: number }
  | { type: "sigil:save-page"; tabId: number }
  | { type: "sigil:status" }
  // Automatic saving, from the page script of an AI site. The site itself is taken from the tab, never from the message.
  | { type: "sigil:auto-state"; chat: string | null }
  | { type: "sigil:auto-save"; chat: string; was?: string; title: string; url: string; turns: Turn[]; flush: boolean }
  | { type: "sigil:auto-flush"; chat: string | null }
  | { type: "sigil:auto-skip"; chat: string; skip: boolean }
  | { type: "sigil:auto-pause"; paused: boolean }
  // Memory in a new chat.
  | { type: "sigil:context-find"; query: string }
  | { type: "sigil:context-read"; ids: string[] }
  // The popup and the options page.
  | { type: "sigil:auto-get" }
  | { type: "sigil:auto-set"; settings: AutoSettings }
  | { type: "sigil:auto-vault" }
  | { type: "sigil:kept-check"; host: string; addresses: string[] }
  | { type: "sigil:kept-x"; handles: string[] }
  | { type: "sigil:kept-x-report"; handle: string };

export type Reply = { ok: true; sent: number; message: string } | { ok: false; error: string };

/** What the page script of an AI site may do right now. */
export interface AutoState {
  ok: true;
  paired: boolean;
  paused: boolean;
  save: SaveMode;
  offer: boolean;
  skipped: boolean;
}

export type SaveReply = { ok: true; waiting: number } | { ok: false; error: string };
export type FindReply = { ok: true; items: ContextItem[] } | { ok: false; error: string };
export type ReadReply = { ok: true; block: string; count: number } | { ok: false; error: string };

export interface AutoOverview {
  ok: true;
  paired: boolean;
  settings: AutoSettings;
  waiting: number;
  saved: number;
  dropped: number;
  lastError: string;
}

export type VaultReply = { ok: true; folders: { id: string; name: string }[]; rules: Record<string, string[]> } | { ok: false; error: string };

const MAX_TURNS = 2000;
const MAX_TEXT = 200_000;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isTabId = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

const CHAT_ID = /^[A-Za-z0-9_.-]{1,100}$/;
const isChat = (v: unknown): v is string => typeof v === "string" && CHAT_ID.test(v);

function turnsOf(v: unknown, max: number): Turn[] | null {
  if (!Array.isArray(v) || v.length === 0 || v.length > max) return null;
  const turns: Turn[] = [];
  for (const t of v) {
    if (!isObject(t) || (t.speaker !== "user" && t.speaker !== "assistant") || typeof t.text !== "string") return null;
    if (t.text.length > MAX_TEXT) return null;
    turns.push({ speaker: t.speaker as Speaker, text: t.text });
  }
  return turns;
}

function httpsUrl(v: unknown): string | null {
  if (typeof v !== "string") return null;
  try {
    const u = new URL(v);
    return u.protocol === "https:" ? u.toString().slice(0, 2000) : null;
  } catch {
    return null;
  }
}

function conversation(v: unknown): Conversation | null {
  if (!isObject(v)) return null;
  if (!isAiSite(v.site)) return null;
  if (typeof v.title !== "string" || typeof v.url !== "string" || !Array.isArray(v.turns)) return null;
  if (v.turns.length === 0 || v.turns.length > MAX_TURNS) return null;
  let url: URL;
  try {
    url = new URL(v.url);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  const turns = [];
  for (const t of v.turns) {
    if (!isObject(t) || (t.speaker !== "user" && t.speaker !== "assistant") || typeof t.text !== "string") return null;
    if (t.text.length > MAX_TEXT) return null;
    turns.push({ speaker: t.speaker as Speaker, text: t.text });
  }
  return { site: v.site, title: v.title.slice(0, 300), url: url.toString(), turns };
}

export function parseMessage(raw: unknown): Message | null {
  if (!isObject(raw) || typeof raw.type !== "string") return null;
  switch (raw.type) {
    case "sigil:capture-conversation": {
      const c = conversation(raw.conversation);
      return c ? { type: raw.type, conversation: c } : null;
    }
    case "sigil:save-selection":
    case "sigil:save-page":
      return isTabId(raw.tabId) ? { type: raw.type, tabId: raw.tabId } : null;
    case "sigil:status":
    case "sigil:auto-get":
    case "sigil:auto-vault":
      return { type: raw.type };
    case "sigil:auto-state":
      return raw.chat === null || isChat(raw.chat) ? { type: raw.type, chat: raw.chat } : null;
    case "sigil:auto-flush":
      return raw.chat === null || isChat(raw.chat) ? { type: raw.type, chat: raw.chat } : null;
    case "sigil:auto-save": {
      const turns = turnsOf(raw.turns, 200);
      const url = httpsUrl(raw.url);
      if (!turns || !url || !isChat(raw.chat) || typeof raw.title !== "string") return null;
      if (raw.was !== undefined && !isChat(raw.was)) return null;
      return { type: raw.type, chat: raw.chat, ...(raw.was ? { was: raw.was as string } : {}), title: raw.title.slice(0, 300), url, turns, flush: raw.flush === true };
    }
    case "sigil:auto-skip":
      return isChat(raw.chat) && typeof raw.skip === "boolean" ? { type: raw.type, chat: raw.chat, skip: raw.skip } : null;
    case "sigil:auto-pause":
      return typeof raw.paused === "boolean" ? { type: raw.type, paused: raw.paused } : null;
    case "sigil:auto-set":
      return isObject(raw.settings) ? { type: raw.type, settings: cleanAuto(raw.settings) } : null;
    case "sigil:context-find":
      return typeof raw.query === "string" ? { type: raw.type, query: raw.query.slice(0, 2000) } : null;
    case "sigil:context-read": {
      if (!Array.isArray(raw.ids) || raw.ids.length === 0 || raw.ids.length > 8) return null;
      if (!raw.ids.every((x) => typeof x === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(x))) return null;
      return { type: raw.type, ids: [...new Set(raw.ids as string[])] };
    }
    case "sigil:kept-x": {
      const handles = Array.isArray(raw.handles) ? raw.handles.filter((h): h is string => typeof h === "string" && /^[A-Za-z0-9_]{1,15}$/.test(h)).slice(0, 100) : [];
      return { type: raw.type, handles: handles.map((h) => h.toLowerCase()) };
    }
    case "sigil:kept-x-report":
      return typeof raw.handle === "string" && /^[A-Za-z0-9_]{1,15}$/.test(raw.handle) ? { type: raw.type, handle: raw.handle.toLowerCase() } : null;
    case "sigil:kept-check": {
      if (typeof raw.host !== "string" || !/^[a-z0-9.-]{1,253}$/i.test(raw.host) || !Array.isArray(raw.addresses) || raw.addresses.length > 100) return null;
      if (!raw.addresses.every((a) => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a))) return null;
      return { type: raw.type, host: raw.host.toLowerCase(), addresses: (raw.addresses as string[]).map((a) => a.toLowerCase()) };
    }
    default:
      return null;
  }
}

/**
 * Who may ask for what. A content script runs inside a page of another site;
 * it may only hand over the conversation of the page it runs in. Reading a tab
 * (the page or the selection) is for the popup, an extension page with no tab.
 * A pause may come from either: the small Sigil mark on an AI site has one too.
 */
export function allowedFrom(msg: Message, sender: { tab?: { url?: string }; own?: boolean }): boolean {
  // `own` marks one of the extension's own pages (the popup, or the options page, which opens in a tab of its own).
  const ownPage = sender.own === true || !sender.tab;
  if (msg.type === "sigil:save-page" || msg.type === "sigil:save-selection") return !sender.tab;
  // Changing every setting and asking what the vault allows is for the extension's own pages.
  if (msg.type === "sigil:auto-get" || msg.type === "sigil:auto-set" || msg.type === "sigil:auto-vault") return ownPage;
  // Saving a chat and asking for memories is only for a page script, which the worker ties to the site of its tab.
  if (msg.type === "sigil:auto-save" || msg.type === "sigil:auto-state" || msg.type === "sigil:auto-flush" || msg.type === "sigil:auto-skip" || msg.type === "sigil:context-find" || msg.type === "sigil:context-read") return !!sender.tab?.url && sender.own !== true;
  return true;
}
