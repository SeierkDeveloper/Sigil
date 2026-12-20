// Runs on the AI sites (ChatGPT, Claude, Gemini, Grok, Perplexity). Two jobs,
// each only when the person turned it on for the site:
//
//   saving    what you write (and the answers, if you chose so) is read from
//             the page when you send it and handed to the background worker,
//             which seals it for your vault's inbox. No button.
//   context   in a new chat, memories from the folders you allowed for this
//             site are offered in a chip above the message box. Nothing is
//             put in the box until you press Add, and you can change or delete
//             it there before sending.
//
// This script never holds the app key and never talks to the vault or to any
// server: it only reads the page it runs in and asks the extension's own worker.

import { exchangeSince, flat } from "./autosave";
import { insertContext, stripContext, type ContextItem } from "./context";
import { parseSite } from "./capture";
import type { AutoState, FindReply, ReadReply, Reply, SaveReply } from "./messages";
import { chatIdOf, chatTitle, composerText, findComposer, isBusy, isEditable, readTurns, siteName, siteOf, type Site, type Turn } from "./sites";

const HOST_ID = "sigil-auto";
const CHIP_ID = "sigil-context";
const SEND_BUTTON = '[data-testid="send-button"], [data-testid*="send" i], button[aria-label*="Send" i], button[aria-label*="Submit" i], button[type="submit"]';

const newLocal = () => `new-${Math.random().toString(36).slice(2, 12)}`;

interface Pending {
  text: string;
  before: Turn[];
  at: number;
  composer: HTMLElement | null;
  sig: string;
  stable: number;
}

async function ask<T>(message: object): Promise<T | null> {
  try {
    return (await chrome.runtime.sendMessage(message)) as T;
  } catch {
    // The extension was reloaded or removed while this page stayed open: do nothing more here.
    return null;
  }
}

function start(site: Site) {
  let state: AutoState | null = null;
  let href = location.href;
  let chat = chatIdOf(href, site);
  let local = newLocal();
  let skipNew = false;
  let pending: Pending | null = null;
  let lastSent = 0;
  let note = "";
  let unread = false;
  const name = siteName(site);
  const chatKey = () => chat ?? local;

  // ---------------------------------------------------------------- the small Sigil mark

  const host = document.createElement("div");
  host.id = HOST_ID;
  host.style.cssText = "position:fixed;right:16px;bottom:88px;z-index:2147483646;display:none;";
  const root = host.attachShadow({ mode: "closed" });
  root.innerHTML = `
    <style>
      :host { all: initial; }
      .wrap { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; font: 500 12px/1.4 ui-sans-serif, system-ui, sans-serif; color: #f4f4f5; }
      .pill { display: inline-flex; align-items: center; gap: 7px; min-height: 28px; padding: 0 11px; border: 1px solid rgba(255,255,255,.22); border-radius: 4px; background: #0b0b0d; color: #f4f4f5; font: inherit; cursor: pointer; box-shadow: 0 8px 24px -8px rgba(0,0,0,.6); }
      .dot { width: 7px; height: 7px; border-radius: 50%; background: #7b7b7b; }
      .pill[data-mode="saving"] .dot { background: #f4f4f5; }
      .panel { width: 268px; padding: 12px; border: 1px solid rgba(255,255,255,.22); border-radius: 4px; background: #0b0b0d; box-shadow: 0 12px 32px -10px rgba(0,0,0,.7); }
      .panel[hidden] { display: none; }
      .panel p { margin: 0 0 10px; color: #c9c9c9; }
      .panel p.note { color: #f4f4f5; }
      .panel p:empty { display: none; }
      .panel button { display: block; width: 100%; min-height: 32px; margin-top: 6px; padding: 0 10px; border: 1px solid rgba(255,255,255,.22); border-radius: 4px; background: transparent; color: #f4f4f5; font: inherit; text-align: left; cursor: pointer; }
      .panel button:hover { border-color: rgba(255,255,255,.5); }
    </style>
    <div class="wrap">
      <div class="panel" hidden>
        <p class="what"></p>
        <p class="note" role="status"></p>
        <button type="button" class="skip"></button>
        <button type="button" class="pause"></button>
      </div>
      <button type="button" class="pill" aria-expanded="false"><span class="dot"></span><span class="label"></span></button>
    </div>`;
  const pill = root.querySelector<HTMLButtonElement>(".pill")!;
  const label = root.querySelector(".label")!;
  const panel = root.querySelector<HTMLElement>(".panel")!;
  const what = root.querySelector(".what")!;
  const noteEl = root.querySelector(".note")!;
  const skipButton = root.querySelector<HTMLButtonElement>(".skip")!;
  const pauseButton = root.querySelector<HTMLButtonElement>(".pause")!;

  function render() {
    const s = state;
    const on = !!s && s.paired && (s.save !== "off" || s.offer || s.skipped || s.paused);
    host.style.display = on ? "block" : "none";
    if (!s || !on) return;
    const mode = s.paused ? "paused" : s.skipped ? "skipped" : s.save !== "off" ? "saving" : "idle";
    pill.dataset.mode = mode;
    label.textContent = mode === "paused" ? "Sigil is paused" : mode === "skipped" ? "Not saving this chat" : mode === "saving" ? "Saving to Sigil" : "Sigil";
    what.textContent =
      mode === "paused"
        ? "Nothing is saved and no memory is offered on any site until you resume."
        : mode === "skipped"
          ? "Nothing from this chat is saved."
          : mode === "saving"
            ? `What you write here${s.save === "both" ? `, and what ${name} answers,` : ""} is sealed on this device and waits in your vault's inbox, in the ${name} folder.`
            : `Saving is off for ${name}. Memories from your vault are offered when you start a new chat.`;
    noteEl.textContent = unread && mode === "saving" ? `${note} This page has changed, so only what you write can be read here.`.trim() : note;
    skipButton.textContent = s.skipped ? "Save this chat again" : "Don't save this chat";
    skipButton.hidden = s.paused || (s.save === "off" && !s.skipped);
    pauseButton.textContent = s.paused ? "Resume Sigil" : "Pause Sigil on every site";
  }

  pill.addEventListener("click", () => {
    panel.hidden = !panel.hidden;
    pill.setAttribute("aria-expanded", String(!panel.hidden));
  });
  skipButton.addEventListener("click", async () => {
    const skip = !state?.skipped;
    if (skip) pending = null;
    if (!chat) skipNew = skip;
    const next = await ask<AutoState>({ type: "sigil:auto-skip", chat: chatKey(), skip });
    if (next?.ok) state = next;
    note = "";
    render();
  });
  pauseButton.addEventListener("click", async () => {
    const paused = !state?.paused;
    if (paused) pending = null;
    await ask({ type: "sigil:auto-pause", paused });
    await refresh();
  });

  async function refresh() {
    const next = await ask<AutoState>({ type: "sigil:auto-state", chat: chatKey() });
    if (next?.ok) state = next;
    render();
    void offer();
  }

  // ---------------------------------------------------------------- saving, when a message is sent

  function sent(text: string, composer: HTMLElement | null) {
    hideChip(true);
    if (!state || state.save === "off" || !stripContext(text).trim()) return;
    // Enter and the send button can both report the same message: it is one send.
    if (pending && Date.now() - pending.at < 3000 && flat(pending.text) === flat(text)) return;
    if (pending) void settle(true);
    const before = readTurns(document, site);
    pending = { text, before, at: Date.now(), composer, sig: "", stable: 0 };
    lastSent = Date.now();
  }

  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Enter" || e.shiftKey || e.isComposing || !(e.target instanceof Element)) return;
      // A site that is switched off is not read: not its chat, and not its message box.
      if (!state || (state.save === "off" && !state.offer)) return;
      const box = e.target.closest("textarea, [contenteditable]");
      if (box && isEditable(box)) sent(state.save === "off" ? "" : composerText(box), box);
    },
    true,
  );
  document.addEventListener(
    "click",
    (e) => {
      if (!(e.target instanceof Element) || !e.target.closest(SEND_BUTTON)) return;
      if (!state || (state.save === "off" && !state.offer)) return;
      const box = findComposer(document, site);
      if (box) sent(state.save === "off" ? "" : composerText(box), box);
    },
    true,
  );

  /** Looks at the page again after a send. Saves the exchange once the answer has stopped changing. */
  async function settle(force = false) {
    const p = pending;
    const s = state;
    if (!p || !s || s.save === "off") {
      pending = null;
      return;
    }
    const turns = readTurns(document, site);
    const elapsed = Date.now() - p.at;
    const sig = `${turns.length}:${turns.length ? turns[turns.length - 1].text.length : 0}`;
    if (sig === p.sig) p.stable++;
    else {
      p.sig = sig;
      p.stable = 0;
    }
    const mine = flat(stripContext(p.text));
    const shown = turns.filter((t) => t.speaker === "user" && flat(stripContext(t.text)) === mine).length > p.before.filter((t) => t.speaker === "user" && flat(stripContext(t.text)) === mine).length;
    const boxNow = p.composer && p.composer.isConnected ? flat(composerText(p.composer)) : "";
    const left = shown || !boxNow.includes(mine.slice(0, 200));
    if (!left) {
      // The words are still in the box and not on the page: Enter did not send them.
      if (elapsed > 4000 || force) pending = null;
      return;
    }
    const gained = exchangeSince(p.before, turns, p.text, "both");
    const answered = gained.some((t) => t.speaker === "assistant");
    const done = force || s.save === "mine" || elapsed > 180_000 || (p.stable >= 3 && !isBusy(document, site) && (answered || elapsed > 30_000));
    if (!done) return;
    pending = null;
    unread = !shown;
    const fresh = exchangeSince(p.before, turns, p.text, s.save);
    if (!fresh.length) return;
    const was = chat ? local : undefined;
    const r = await ask<SaveReply>({ type: "sigil:auto-save", chat: chatKey(), ...(was ? { was } : {}), title: chatTitle(document, site), url: location.href, turns: fresh, flush: false });
    note = !r ? "" : r.ok ? "Sealed on this device for your vault's inbox." : r.error;
    render();
  }

  // ---------------------------------------------------------------- memory in a new chat

  const chipHost = document.createElement("div");
  chipHost.id = CHIP_ID;
  chipHost.style.cssText = "position:fixed;z-index:2147483645;display:none;";
  const chipRoot = chipHost.attachShadow({ mode: "closed" });
  chipRoot.innerHTML = `
    <style>
      :host { all: initial; }
      .chip { box-sizing: border-box; width: 100%; padding: 10px 12px; border: 1px solid rgba(255,255,255,.26); border-radius: 6px; background: #0b0b0d; color: #f4f4f5; font: 500 12px/1.4 ui-sans-serif, system-ui, sans-serif; box-shadow: 0 12px 32px -10px rgba(0,0,0,.7); }
      .head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; margin: 0 0 6px; }
      .head strong { font-weight: 600; letter-spacing: .02em; }
      .head span { color: #a9a9a9; }
      ul { margin: 0 0 8px; padding: 0; list-style: none; }
      li { display: flex; align-items: baseline; gap: 8px; padding: 4px 0; border-top: 1px solid rgba(255,255,255,.1); }
      li .t { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      li .f { color: #a9a9a9; white-space: nowrap; }
      button { min-height: 28px; padding: 0 10px; border: 1px solid rgba(255,255,255,.26); border-radius: 4px; background: transparent; color: #f4f4f5; font: inherit; cursor: pointer; }
      button.x { min-height: 20px; padding: 0 6px; border: 0; color: #a9a9a9; }
      button.add { border-color: #f4f4f5; background: #f4f4f5; color: #08080a; }
      .row { display: flex; gap: 8px; }
      .msg { margin: 0; color: #c9c9c9; }
      .msg:empty { display: none; }
    </style>
    <div class="chip" role="group" aria-label="Sigil context">
      <p class="head"><strong>Sigil context</strong><span class="sub"></span></p>
      <ul></ul>
      <p class="msg" role="status"></p>
      <div class="row"><button type="button" class="add">Add to message</button><button type="button" class="copy" hidden>Copy instead</button><button type="button" class="no">Not now</button></div>
    </div>`;
  const chipList = chipRoot.querySelector("ul")!;
  const chipSub = chipRoot.querySelector(".sub")!;
  const chipMsg = chipRoot.querySelector(".msg")!;
  const addButton = chipRoot.querySelector<HTMLButtonElement>(".add")!;
  const copyButton = chipRoot.querySelector<HTMLButtonElement>(".copy")!;
  const noButton = chipRoot.querySelector<HTMLButtonElement>(".no")!;
  let items: ContextItem[] = [];
  const removed = new Set<string>();
  let dismissed = false;
  let lastQuery: string | null = null;
  let block = "";
  let typing: ReturnType<typeof setTimeout> | null = null;

  function hideChip(forChat = false) {
    chipHost.style.display = "none";
    if (forChat) dismissed = true;
  }

  function place() {
    const box = findComposer(document, site);
    if (!box || chipHost.style.display === "none") return;
    const r = box.getBoundingClientRect();
    const width = Math.max(260, Math.min(440, r.width));
    chipHost.style.width = `${width}px`;
    chipHost.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - width - 8))}px`;
    chipHost.style.bottom = `${Math.max(8, window.innerHeight - r.top + 10)}px`;
  }

  function renderChip() {
    const list = items.filter((i) => !removed.has(i.id));
    if (!list.length || dismissed) return hideChip();
    chipList.textContent = "";
    for (const i of list) {
      const li = document.createElement("li");
      const t = document.createElement("span");
      t.className = "t";
      t.textContent = i.title || i.snippet;
      t.title = i.snippet;
      const f = document.createElement("span");
      f.className = "f";
      f.textContent = i.folder;
      const x = document.createElement("button");
      x.type = "button";
      x.className = "x";
      x.textContent = "Remove";
      x.setAttribute("aria-label", `Leave out ${i.title}`);
      x.addEventListener("click", () => {
        removed.add(i.id);
        renderChip();
      });
      li.append(t, f, x);
      chipList.append(li);
    }
    chipSub.textContent = `${list.length} from your vault, for ${name}`;
    chipHost.style.display = "block";
    place();
  }

  /** Asks the worker which memories fit, only on a new chat with memory turned on for this site. */
  async function offer() {
    if (!state?.offer || dismissed || chat !== null) return hideChip();
    const box = findComposer(document, site);
    if (!box || readTurns(document, site).length) return hideChip();
    const query = stripContext(composerText(box)).slice(0, 2000);
    if (query === lastQuery) return;
    lastQuery = query;
    const r = await ask<FindReply>({ type: "sigil:context-find", query });
    if (!r?.ok) return hideChip();
    items = r.items;
    renderChip();
  }

  document.addEventListener(
    "input",
    (e) => {
      if (!state?.offer || dismissed || !(e.target instanceof Element) || !e.target.closest("textarea, [contenteditable]")) return;
      if (typing) clearTimeout(typing);
      typing = setTimeout(() => void offer(), 900);
    },
    true,
  );

  addButton.addEventListener("click", async () => {
    const ids = items.filter((i) => !removed.has(i.id)).map((i) => i.id);
    const box = findComposer(document, site);
    if (!ids.length || !box) return;
    addButton.disabled = true;
    chipMsg.textContent = "Opening them with your key, on this device";
    const r = await ask<ReadReply>({ type: "sigil:context-read", ids });
    addButton.disabled = false;
    if (!r || !r.ok || !r.block) {
      chipMsg.textContent = r && !r.ok ? r.error : "These memories could not be opened.";
      return;
    }
    block = r.block;
    chipList.textContent = "";
    addButton.hidden = true;
    if (await insertContext(box, block)) {
      chipMsg.textContent = `Added ${r.count === 1 ? "1 memory" : `${r.count} memories`} to your message. Read it there, and change or delete anything before you send.`;
      noButton.textContent = "Close";
      dismissed = true;
      setTimeout(() => hideChip(), 9000);
    } else {
      chipMsg.textContent = "This message box could not be written to. Copy the memories and paste them yourself.";
      copyButton.hidden = false;
    }
  });
  copyButton.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(block);
      chipMsg.textContent = "Copied. Paste it into your message.";
    } catch {
      chipMsg.textContent = "Copying was not allowed on this page.";
    }
  });
  noButton.addEventListener("click", () => hideChip(true));

  // ---------------------------------------------------------------- keeping up with the page

  function moved() {
    const next = chatIdOf(location.href, site);
    href = location.href;
    if (next === chat) return;
    if (chat === null && next !== null && (pending || Date.now() - lastSent < 60_000)) {
      // The new chat was given its id: the same chat, now with a name.
      chat = next;
      if (skipNew) void ask({ type: "sigil:auto-skip", chat: next, skip: true });
      void refresh();
      return;
    }
    // Another chat: what waited from the one before is sent on, and everything starts over.
    void ask({ type: "sigil:auto-flush", chat: chatKey() });
    chat = next;
    local = newLocal();
    skipNew = false;
    pending = null;
    note = "";
    unread = false;
    items = [];
    removed.clear();
    dismissed = false;
    lastQuery = null;
    addButton.hidden = false;
    copyButton.hidden = true;
    noButton.textContent = "Not now";
    chipMsg.textContent = "";
    hideChip();
    void refresh();
  }

  // The popup's "Save this whole chat": the chat as the page shows it now, read here and sealed by the worker.
  chrome.runtime.onMessage.addListener((msg, sender, respond: (r: Reply) => void) => {
    if (sender.id !== chrome.runtime.id || sender.tab || !msg || msg.type !== "sigil:save-whole-chat") return false;
    const conversation = parseSite(document, location.href, site);
    // A memory block the person added to a message is left out: a memory is never saved back as a new one.
    conversation.turns = conversation.turns.map((t) => (t.speaker === "user" ? { speaker: t.speaker, text: stripContext(t.text).trim() } : t)).filter((t) => t.text);
    if (!conversation.turns.length) {
      respond({ ok: false, error: "No chat was found on this page." });
      return false;
    }
    void ask<Reply>({ type: "sigil:capture-conversation", conversation }).then((r) => respond(r ?? { ok: false, error: "The extension was reloaded. Reload this page and try again." }));
    return true;
  });

  let ticks = 0;
  setInterval(() => {
    // Some pages rebuild themselves and drop what they do not know: the mark and the chip are put back.
    if (!host.isConnected || !chipHost.isConnected) document.documentElement.append(host, chipHost);
    if (location.href !== href) moved();
    if (pending) void settle();
    place();
    if (++ticks % 20 === 0) void refresh();
    else if (ticks % 2 === 0 && state?.offer && !dismissed && chat === null && chipHost.style.display === "none") void offer();
  }, 1500);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void refresh();
  });
  window.addEventListener("pagehide", () => {
    if (pending) void settle(true);
    void ask({ type: "sigil:auto-flush", chat: chatKey() });
  });
  window.addEventListener("resize", place);

  document.documentElement.append(host, chipHost);
  void refresh();
}

const site = siteOf(location.href);
if (site && !document.getElementById(HOST_ID)) start(site);
