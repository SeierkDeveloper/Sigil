// The extension's background worker: the right-click menu, and the only part
// that holds the app key and talks to the vault. Pages and the popup ask it to
// save something; it checks the request, seals the suggestion and sends it.

import { ClientError, type ProposalDraft } from "@sigil/core";
import { drain, emptyQueue, enqueue, stretchKey, type QueueState, type SendResult } from "./autosave";
import { conversationDrafts, extractPage, pageDraft, selectionDraft, siteOf, type Site } from "./capture";
import { contextBlock, pickContext, type ContextHead } from "./context";
import { allowedFrom, parseMessage, type AutoOverview, type AutoState, type FindReply, type ReadReply, type Reply, type SaveReply, type VaultReply } from "./messages";
import { autoOff, cleanAuto, siteState, withSkip, type AutoSettings } from "./settings";
import { keptVerdict, parseList, xVerdicts, type KeptVerdict, type OfficialList, type XVerdict } from "./keptcheck";
import { chromeStore, send, vaultClient } from "./pairing";

const store = chromeStore();

// The app key is for this worker and the extension's own pages only. Content
// scripts run inside other sites' pages; they never need it, so they cannot
// read it (StorageArea.setAccessLevel, Chrome 102 and later).
void (async () => {
  try {
    await chrome.storage.local.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" });
  } catch {
    // An older browser keeps the default; content scripts still never ask for the key.
  }
})();

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: "sigil-selection", title: "Save selection to Sigil", contexts: ["selection"] });
    chrome.contextMenus.create({ id: "sigil-page", title: "Save this page to Sigil", contexts: ["page"] });
  });
});

function plural(n: number, one: string, many: string) {
  return `${n} ${n === 1 ? one : many}`;
}

async function savePage(tabId: number): Promise<Reply> {
  const [result] = await chrome.scripting.executeScript({ target: { tabId }, func: extractPage });
  if (!result?.result) return { ok: false, error: "This page could not be read." };
  await send(store, [pageDraft(result.result)]);
  return { ok: true, sent: 1, message: "Sent to your Sigil inbox." };
}

async function saveSelection(tabId: number): Promise<Reply> {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => ({ text: String(window.getSelection() ?? ""), title: document.title, url: location.href }),
  });
  const r = result?.result;
  if (!r || !r.text.trim()) return { ok: false, error: "Select some text on the page first." };
  await send(store, [selectionDraft(r.text, r)]);
  return { ok: true, sent: 1, message: "Sent to your Sigil inbox." };
}

async function notify(tabId: number | undefined, reply: Reply) {
  await chrome.action.setBadgeText({ text: reply.ok ? "1" : "!", ...(tabId === undefined ? {} : { tabId }) });
  setTimeout(() => void chrome.action.setBadgeText({ text: "", ...(tabId === undefined ? {} : { tabId }) }), 4000);
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  void (async () => {
    let reply: Reply;
    try {
      if (info.menuItemId === "sigil-selection" && info.selectionText && tab?.url) {
        await send(store, [selectionDraft(info.selectionText, { title: tab.title ?? "", url: tab.url })]);
        reply = { ok: true, sent: 1, message: "Sent to your Sigil inbox." };
      } else if (info.menuItemId === "sigil-page" && tab?.id !== undefined) {
        reply = await savePage(tab.id);
      } else return;
    } catch (err) {
      reply = { ok: false, error: (err as Error).message };
    }
    await notify(tab?.id, reply);
  })();
});

// ---- One memory across AI sites: saving chats by themselves, and memory in a new chat.

async function autoSettings(): Promise<AutoSettings> {
  const { auto } = await chrome.storage.local.get("auto");
  return auto === undefined ? autoOff() : cleanAuto(auto);
}

// What waits to be saved is held in the browser's memory only (session storage is never written to disk) and is gone when the browser closes.
async function loadQueue(): Promise<QueueState> {
  const { autoQueue } = await chrome.storage.session.get("autoQueue");
  return autoQueue && typeof autoQueue === "object" ? { ...emptyQueue(), ...(autoQueue as QueueState) } : emptyQueue();
}

const ALARM = "sigil-auto";

async function saveQueue(q: QueueState): Promise<void> {
  await chrome.storage.session.set({ autoQueue: q });
  // A minute's alarm keeps the queue moving while something waits, and stops when nothing does.
  if (Object.keys(q.held).length) await chrome.alarms.create(ALARM, { periodInMinutes: 1 });
  else await chrome.alarms.clear(ALARM);
}

/** One change to the queue at a time, so a stretch is never sent twice. */
let queueChain: Promise<unknown> = Promise.resolve();
function withQueue<T>(fn: (q: QueueState) => Promise<{ q: QueueState; out: T }>): Promise<T> {
  const run = queueChain.then(async () => {
    const r = await fn(await loadQueue());
    await saveQueue(r.q);
    return r.out;
  });
  queueChain = run.catch(() => undefined);
  return run;
}

async function sendOne(draft: ProposalDraft): Promise<SendResult> {
  try {
    await send(store, [draft]);
    return { ok: true };
  } catch (err) {
    return { ok: false, code: err instanceof ClientError ? err.code : "error", message: (err as Error).message };
  }
}

const runQueue = (flush: string[] = []) => withQueue(async (q) => ({ q: await drain(q, Date.now(), sendOne, flush), out: undefined }));

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) void runQueue();
});

async function autoState(site: Site, chat: string | null): Promise<AutoState> {
  const paired = (await store.get()) !== null;
  const s = siteState(await autoSettings(), site, chat === null ? null : stretchKey(site, chat));
  return { ok: true, paired, paused: s.paused, save: paired ? s.save : "off", offer: paired && s.offer, skipped: s.skipped };
}

async function autoSave(site: Site, msg: { chat: string; was?: string; title: string; url: string; turns: { speaker: "user" | "assistant"; text: string }[]; flush: boolean }): Promise<SaveReply> {
  if (siteOf(msg.url) !== site) return { ok: false, error: "This chat did not come from its own site." };
  const state = await autoState(site, msg.chat);
  // The switches are checked again here: a page script that missed a change saves nothing.
  if (!state.paired || state.save === "off") return { ok: false, error: "Saving is off for this chat." };
  const turns = state.save === "mine" ? msg.turns.filter((t) => t.speaker === "user") : msg.turns;
  const key = stretchKey(site, msg.chat);
  return withQueue(async (q) => {
    const next = enqueue(q, { site, chat: msg.chat, title: msg.title, url: msg.url, turns }, Date.now(), msg.was);
    const after = await drain(next, Date.now(), sendOne, msg.flush ? [key] : []);
    return { q: after, out: { ok: true, waiting: Object.keys(after.held).length } as SaveReply };
  });
}

async function autoSkip(site: Site, chat: string, skip: boolean): Promise<AutoState> {
  const key = stretchKey(site, chat);
  await chrome.storage.local.set({ auto: withSkip(await autoSettings(), key, skip) });
  if (skip) {
    // What was waiting from this chat is let go with it.
    await withQueue(async (q) => {
      const held = { ...q.held };
      delete held[key];
      return { q: { ...q, held }, out: undefined };
    });
  }
  return autoState(site, chat);
}

// The titles and first lines the paired key may see for one site, decrypted here and kept for a few minutes in memory
// so that typing does not ask the vault again and again. Every fetch is one entry in the read log, named for the site.
const HEADS_TTL = 3 * 60_000;
const headsCache = new Map<Site, { at: number; heads: ContextHead[] }>();

async function siteHeads(site: Site): Promise<ContextHead[]> {
  const hit = headsCache.get(site);
  if (hit && Date.now() - hit.at < HEADS_TTL) return hit.heads;
  const client = await vaultClient(store);
  if (!client) return [];
  const heads = (await client.heads({ site })).map((h) => ({ id: h.id, title: h.title, folder: h.folder, tags: h.tags, snippet: h.snippet, editedAt: h.editedAt, ...(h.source.kind === "profile" ? { profile: true } : {}) }));
  headsCache.set(site, { at: Date.now(), heads });
  return heads;
}

async function contextFind(site: Site, query: string): Promise<FindReply> {
  const state = await autoState(site, null);
  if (!state.offer) return { ok: true, items: [] };
  try {
    return { ok: true, items: pickContext(await siteHeads(site), query) };
  } catch (err) {
    // A key with no folders to read simply has nothing to offer.
    if (err instanceof ClientError && err.status === 403) return { ok: true, items: [] };
    return { ok: false, error: (err as Error).message };
  }
}

async function contextRead(site: Site, ids: string[]): Promise<ReadReply> {
  const state = await autoState(site, null);
  if (!state.offer) return { ok: false, error: "Memory in new chats is off for this site." };
  const client = await vaultClient(store);
  if (!client) return { ok: false, error: "Not paired yet." };
  // Each memory opened here is written to the vault's read log, for this site, before it is handed over.
  const { memories } = await client.read(ids, { site });
  const byId = new Map(memories.map((m) => [m.id, m]));
  const inOrder = ids.map((id) => byId.get(id)).filter((m) => m !== undefined);
  return { ok: true, block: contextBlock(inOrder), count: inOrder.length };
}

async function autoOverview(): Promise<AutoOverview> {
  const q = await loadQueue();
  return { ok: true, paired: (await store.get()) !== null, settings: await autoSettings(), waiting: Object.keys(q.held).length, saved: q.saved, dropped: q.dropped, lastError: q.lastError };
}

/** For the options page: the folders this key holds, by name, and what the vault lets each AI see. */
async function autoVault(): Promise<VaultReply> {
  const client = await vaultClient(store);
  if (!client) return { ok: false, error: "Not paired yet." };
  try {
    const folders = (await client.listFolders()).map((f) => ({ id: f.id, name: f.name }));
    return { ok: true, folders, rules: await client.siteRules() };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

// ---- Sigil Kept: the list of verified tokens, fetched from the paired vault's site (or sigilvault.fun) and kept for
// half an hour. Pages are checked against it here; nothing about the pages visited is ever sent.

const KEPT_DEFAULT = "https://sigilvault.fun";
const KEPT_TTL = 30 * 60_000;
let keptCache: { at: number; list: OfficialList } | null = null;

async function keptList(): Promise<OfficialList | null> {
  if (keptCache && Date.now() - keptCache.at < KEPT_TTL) return keptCache.list;
  const saved = (await chrome.storage.local.get("keptList")).keptList as { at: number; list: unknown } | undefined;
  const fromSaved = saved ? parseList(saved.list) : null;
  if (saved && fromSaved && Date.now() - saved.at < KEPT_TTL) {
    keptCache = { at: saved.at, list: fromSaved };
    return fromSaved;
  }
  try {
    const base = (await store.get())?.baseUrl ?? KEPT_DEFAULT;
    const res = await fetch(`${base}/api/kept/official`, { cache: "no-store" });
    const list = res.ok ? parseList(await res.json()) : null;
    if (list) {
      keptCache = { at: Date.now(), list };
      await chrome.storage.local.set({ keptList: { at: keptCache.at, list } });
      return list;
    }
  } catch {
    // Offline: the last list still serves.
  }
  return fromSaved;
}

async function keptCheck(host: string, addresses: string[]): Promise<KeptVerdict> {
  const { keptOff } = await chrome.storage.local.get("keptOff");
  if (keptOff === true) return null;
  const list = await keptList();
  return list ? keptVerdict(list, host, addresses) : null;
}

/** Kept v3: the X handles on a page, checked against the verified teams' own handles here in the browser. */
async function keptX(handles: string[]): Promise<XVerdict[]> {
  const { keptOff } = await chrome.storage.local.get("keptOff");
  if (keptOff === true) return [];
  const list = await keptList();
  return list ? xVerdicts(list, handles) : [];
}

/** Sends one handle the visitor chose to report: only the handle, nothing about the page or the visitor. */
async function reportX(handle: string): Promise<boolean> {
  const base = (await store.get())?.baseUrl ?? KEPT_DEFAULT;
  const res = await fetch(`${base}/api/kept/threats`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ handle }) });
  return res.ok;
}

type Answer = Reply | KeptVerdict | XVerdict[] | { ok: boolean } | AutoState | SaveReply | FindReply | ReadReply | AutoOverview | VaultReply;

chrome.runtime.onMessage.addListener((raw, sender, respond: (r: Answer) => void) => {
  // Only this extension's own parts may ask; never a web page.
  if (sender.id !== chrome.runtime.id) return false;
  const msg = parseMessage(raw);
  if (!msg) {
    respond({ ok: false, error: "That request was not understood." });
    return false;
  }
  // One of the extension's own pages, by its address: the options page opens in a tab, so a tab alone does not tell.
  const from = { tab: sender.tab, own: typeof sender.url === "string" && sender.url.startsWith(chrome.runtime.getURL("")) };
  void (async () => {
    try {
      if (msg.type === "sigil:kept-x") {
        const tabHost = sender.tab?.url ? new URL(sender.tab.url).hostname.toLowerCase() : "";
        respond(tabHost === "x.com" || tabHost === "twitter.com" ? await keptX(msg.handles) : []);
      } else if (msg.type === "sigil:kept-x-report") {
        respond({ ok: await reportX(msg.handle) });
      } else if (msg.type === "sigil:kept-check") {
        // Only the page a tab shows may ask about itself, by its own site name.
        const tabHost = sender.tab?.url ? new URL(sender.tab.url).hostname.toLowerCase() : "";
        respond(tabHost && tabHost === msg.host ? await keptCheck(msg.host, msg.addresses) : null);
      } else if (msg.type === "sigil:capture-conversation") {
        // The conversation must come from a page on the site it claims.
        if (!sender.tab?.url || siteOf(sender.tab.url) !== msg.conversation.site) throw new Error("This conversation did not come from its own site.");
        const drafts = conversationDrafts(msg.conversation);
        const sent = await send(store, drafts);
        respond({ ok: true, sent, message: `Sent ${plural(sent, "suggestion", "suggestions")} to your Sigil inbox.` });
      } else if (msg.type === "sigil:auto-get" || msg.type === "sigil:auto-set" || msg.type === "sigil:auto-vault") {
        if (!allowedFrom(msg, from)) throw new Error("Only the extension's own pages may change its settings.");
        if (msg.type === "sigil:auto-vault") return respond(await autoVault());
        if (msg.type === "sigil:auto-set") {
          await chrome.storage.local.set({ auto: msg.settings });
          headsCache.clear();
        }
        respond(await autoOverview());
      } else if (msg.type === "sigil:auto-pause") {
        await chrome.storage.local.set({ auto: { ...(await autoSettings()), paused: msg.paused } });
        respond(await autoOverview());
      } else if (msg.type === "sigil:auto-state" || msg.type === "sigil:auto-save" || msg.type === "sigil:auto-flush" || msg.type === "sigil:auto-skip" || msg.type === "sigil:context-find" || msg.type === "sigil:context-read") {
        // The site is the one the tab really shows, whatever the message says.
        const site = allowedFrom(msg, from) ? siteOf(sender.tab!.url!) : null;
        if (!site) throw new Error("This is not one of the AI sites.");
        if (msg.type === "sigil:auto-state") respond(await autoState(site, msg.chat));
        else if (msg.type === "sigil:auto-save") respond(await autoSave(site, msg));
        else if (msg.type === "sigil:auto-skip") respond(await autoSkip(site, msg.chat, msg.skip));
        else if (msg.type === "sigil:context-find") respond(await contextFind(site, msg.query));
        else if (msg.type === "sigil:context-read") respond(await contextRead(site, msg.ids));
        else {
          await runQueue(msg.chat === null ? [] : [stretchKey(site, msg.chat)]);
          respond({ ok: true });
        }
      } else if (msg.type === "sigil:save-page" || msg.type === "sigil:save-selection") {
        // Only the popup (an extension page, not a tab) may ask to read a tab; a content script in a page may not.
        if (!allowedFrom(msg, sender)) throw new Error("Only the Sigil button may save a page.");
        respond(msg.type === "sigil:save-page" ? await savePage(msg.tabId) : await saveSelection(msg.tabId));
      } else {
        const s = await store.get();
        respond(s ? { ok: true, sent: 0, message: `Paired with ${s.baseUrl}.` } : { ok: false, error: "Not paired yet." });
      }
    } catch (err) {
      respond({ ok: false, error: (err as Error).message });
    }
  })();
  return true;
});
