// The extension's background worker: the right-click menu, and the only part
// that holds the app key and talks to the vault. Pages and the popup ask it to
// save something; it checks the request, seals the suggestion and sends it.

import { conversationDrafts, extractPage, pageDraft, selectionDraft, siteOf } from "./capture";
import { allowedFrom, parseMessage, type Reply } from "./messages";
import { keptVerdict, parseList, xVerdicts, type KeptVerdict, type OfficialList, type XVerdict } from "./keptcheck";
import { chromeStore, send } from "./pairing";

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

chrome.runtime.onMessage.addListener((raw, sender, respond: (r: Reply | KeptVerdict | XVerdict[] | { ok: boolean }) => void) => {
  // Only this extension's own parts may ask; never a web page.
  if (sender.id !== chrome.runtime.id) return false;
  const msg = parseMessage(raw);
  if (!msg) {
    respond({ ok: false, error: "That request was not understood." });
    return false;
  }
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
