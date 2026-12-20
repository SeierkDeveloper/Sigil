// The options page: pair the extension with a vault by its address and an
// app key, or forget the pairing.

import { AI_SITES, type AiSite } from "@sigil/core/aisites";
import type { SaveMode } from "./autosave";
import type { AutoOverview, VaultReply } from "./messages";
import { chromeStore, pair } from "./pairing";
import { autoOn, type AutoSettings } from "./settings";

const store = chromeStore();
const form = document.getElementById("pair") as HTMLFormElement;
const url = document.getElementById("url") as HTMLInputElement;
const key = document.getElementById("key") as HTMLInputElement;
const note = document.getElementById("note")!;
const paired = document.getElementById("paired")!;
const forget = document.getElementById("forget") as HTMLButtonElement;

async function show() {
  const s = await store.get();
  paired.textContent = s ? `Paired with ${s.baseUrl}. Suggestions go to that vault's Inbox.` : "Not paired yet.";
  forget.hidden = !s;
  document.body.dataset.paired = s ? "yes" : "no";
  if (s) url.value = s.baseUrl;
  // The choice at pairing is for a first pairing; afterwards the switches below decide.
  document.getElementById("auto-on-row")!.hidden = !!s;
  await showAuto(!!s);
}

// ---- One memory, every AI: a switch per site, one pause, and what the vault lets each AI see.

const section = document.getElementById("one-memory")!;
const rows = document.getElementById("sites")!;
const paused = document.getElementById("paused") as HTMLInputElement;
const autoNote = document.getElementById("auto-note")!;
const autoOnBox = document.getElementById("auto-on") as HTMLInputElement;
let auto: AutoSettings | null = null;

const MODES: { value: SaveMode; label: string }[] = [
  { value: "off", label: "Nothing" },
  { value: "mine", label: "What I write" },
  { value: "both", label: "What I write and the answers" },
];

async function setAuto(next: AutoSettings) {
  const r = (await chrome.runtime.sendMessage({ type: "sigil:auto-set", settings: next })) as AutoOverview;
  if (r?.ok) auto = r.settings;
}

function maySee(vault: VaultReply | null, site: AiSite): string {
  if (!vault) return "";
  if (!vault.ok) return "Could not be read";
  const rule = vault.rules[site];
  const names = vault.folders.filter((f) => !rule || rule.includes(f.id)).map((f) => f.name);
  return names.length ? names.join(", ") : "No folders";
}

function renderSites(vault: VaultReply | null) {
  if (!auto) return;
  const a = auto;
  paused.checked = a.paused;
  rows.textContent = "";
  for (const s of AI_SITES) {
    const tr = document.createElement("tr");
    const th = document.createElement("th");
    th.scope = "row";
    th.textContent = s.name;
    const save = document.createElement("select");
    save.setAttribute("aria-label", `What to save on ${s.name}`);
    for (const m of MODES) save.append(new Option(m.label, m.value, false, a.sites[s.id].save === m.value));
    save.addEventListener("change", () => void setAuto({ ...a, sites: { ...a.sites, [s.id]: { ...a.sites[s.id], save: save.value as SaveMode } } }).then(() => renderSites(vault)));
    const offer = document.createElement("input");
    offer.type = "checkbox";
    offer.checked = a.sites[s.id].offer;
    offer.setAttribute("aria-label", `Offer memories in new chats on ${s.name}`);
    offer.addEventListener("change", () => void setAuto({ ...a, sites: { ...a.sites, [s.id]: { ...a.sites[s.id], offer: offer.checked } } }).then(() => renderSites(vault)));
    const cells = [save, offer].map((el) => {
      const td = document.createElement("td");
      td.append(el);
      return td;
    });
    const see = document.createElement("td");
    see.className = "see";
    see.textContent = maySee(vault, s.id);
    tr.append(th, ...cells, see);
    rows.append(tr);
  }
}

async function showAuto(isPaired: boolean) {
  section.hidden = !isPaired;
  if (!isPaired) return;
  const r = (await chrome.runtime.sendMessage({ type: "sigil:auto-get" })) as AutoOverview;
  if (!r?.ok) return;
  auto = r.settings;
  autoNote.textContent = r.lastError ? `The last chat could not be saved: ${r.lastError}` : r.waiting ? "Something is waiting to be sent to your inbox." : "";
  renderSites(null);
  // Asked once per visit to this page: the names of the folders this key holds, and the vault's choice per AI.
  const vault = (await chrome.runtime.sendMessage({ type: "sigil:auto-vault" })) as VaultReply;
  renderSites(vault ?? null);
}

paused.addEventListener("change", () => {
  if (auto) void setAuto({ ...auto, paused: paused.checked });
});

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  note.textContent = "Checking the key against your vault";
  try {
    const first = (await store.get()) === null;
    await pair(store, url.value, key.value);
    key.value = "";
    if (first && autoOnBox.checked) await setAuto(autoOn());
    note.textContent = "Paired. The key was checked against your vault's public key.";
  } catch (err) {
    note.textContent = (err as Error).message;
  }
  await show();
});

forget.addEventListener("click", async () => {
  await store.clear();
  note.textContent = "The app key was removed from this browser. Revoke it in your vault too.";
  await show();
});

// Sigil Kept's page checks: on unless turned off here.
const kept = document.getElementById("kept") as HTMLInputElement;
void chrome.storage.local.get("keptOff").then(({ keptOff }) => (kept.checked = keptOff !== true));
kept.addEventListener("change", () => void chrome.storage.local.set({ keptOff: !kept.checked }));

void show();
