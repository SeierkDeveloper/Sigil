// The toolbar popup: save the selection or the page, and see whether the
// extension is paired with a vault.

import { aiSiteName, aiSiteOf } from "@sigil/core/aisites";
import type { AutoOverview, Reply } from "./messages";
import type { AutoSettings } from "./settings";

const status = document.getElementById("status")!;
const result = document.getElementById("result")!;
const buttons = [...document.querySelectorAll<HTMLButtonElement>("button[data-action]")];

async function tabId(): Promise<number | undefined> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id;
}

async function ask(message: object): Promise<Reply> {
  try {
    return (await chrome.runtime.sendMessage(message)) as Reply;
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

/** The look of the popup follows these; they change nothing else. */
const show = (key: "paired" | "state", value: string) => (document.body.dataset[key] = value);

void ask({ type: "sigil:status" }).then((r) => {
  show("paired", r.ok ? "yes" : "no");
  status.textContent = r.ok ? r.message : "Not paired with a vault yet. Open the options to paste an app key.";
  for (const b of buttons) b.disabled = !r.ok;
});

for (const b of buttons) {
  b.addEventListener("click", async () => {
    const id = await tabId();
    if (id === undefined) return;
    for (const x of buttons) x.disabled = true;
    show("state", "working");
    result.textContent = "Encrypting for your vault";
    const r = await ask({ type: b.dataset.action === "page" ? "sigil:save-page" : "sigil:save-selection", tabId: id });
    result.textContent = r.ok ? `${r.message} Review it in your vault's Inbox.` : r.error;
    show("state", r.ok ? "sent" : "failed");
    for (const x of buttons) x.disabled = false;
  });
}

// ---- One memory, every AI: the switch for the AI site in this tab, and the pause for all of them.

const autoBox = document.getElementById("auto")!;
const autoTitle = document.getElementById("auto-title")!;
const autoLine = document.getElementById("auto-line")!;
const autoSite = document.getElementById("auto-site") as HTMLButtonElement;
const autoPause = document.getElementById("auto-pause") as HTMLButtonElement;
const autoWhole = document.getElementById("auto-whole") as HTMLButtonElement;

async function showAuto() {
  const r = (await chrome.runtime.sendMessage({ type: "sigil:auto-get" }).catch(() => null)) as AutoOverview | null;
  if (!r?.ok || !r.paired) return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const site = tab?.url ? aiSiteOf(tab.url) : null;
  const s: AutoSettings = r.settings;
  const anyOn = Object.values(s.sites).some((p) => p.save !== "off" || p.offer);
  autoBox.hidden = !site && !anyOn && !s.paused;
  const set = async (next: AutoSettings) => {
    await chrome.runtime.sendMessage({ type: "sigil:auto-set", settings: next });
    await showAuto();
  };
  if (site) {
    const prefs = s.sites[site];
    const name = aiSiteName(site);
    const on = prefs.save !== "off";
    autoTitle.textContent = s.paused ? "Sigil is paused" : on ? `Saving your chats on ${name}` : `Not saving on ${name}`;
    autoSite.hidden = false;
    autoSite.textContent = on ? `Stop saving on ${name}` : `Save my chats on ${name}`;
    autoSite.onclick = () => void set({ ...s, sites: { ...s.sites, [site]: on ? { save: "off", offer: prefs.offer } : { save: "both", offer: true } } });
    // Automatic saving takes what is said from now on; this takes the chat as it stands, when you ask.
    autoWhole.hidden = tab?.id === undefined;
    autoWhole.onclick = async () => {
      autoWhole.disabled = true;
      result.textContent = "Encrypting for your vault";
      let r: Reply;
      try {
        r = (await chrome.tabs.sendMessage(tab!.id!, { type: "sigil:save-whole-chat" })) as Reply;
      } catch {
        r = { ok: false, error: "Reload this page once, then try again." };
      }
      result.textContent = r.ok ? `${r.message} Review it in your vault's Inbox.` : r.error;
      show("state", r.ok ? "sent" : "failed");
      autoWhole.disabled = false;
    };
  } else {
    autoWhole.hidden = true;
    autoTitle.textContent = s.paused ? "Sigil is paused" : "One memory, every AI";
    autoSite.hidden = true;
  }
  autoLine.textContent = r.lastError
    ? `The last chat could not be saved: ${r.lastError}`
    : r.waiting
      ? "A chat is waiting to be sent to your inbox, sealed."
      : s.paused
        ? "Nothing is saved and no memory is offered until you resume."
        : "Sealed in this browser, then sent to your vault's inbox.";
  autoPause.textContent = s.paused ? "Resume" : "Pause on every site";
  autoPause.onclick = () => void set({ ...s, paused: !s.paused });
}

void showAuto();

document.getElementById("options")!.addEventListener("click", () => void chrome.runtime.openOptionsPage());
