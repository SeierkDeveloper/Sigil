// Runs on every https page, in the top frame only. On a market page (DexScreener, GeckoTerminal, the
// explorer) it reads the token addresses the page names; elsewhere only the site's name. It asks the
// extension's own background worker, which checks them against Sigil Kept's list of verified tokens right
// here in the browser, and shows a small note: a verified token, a warning of the last week (a team wallet sold,
// liquidity fell, a promise broke), a copy of one, a token its team has not claimed yet, or a site that only looks
// like a verified team's site. Nothing about the page leaves this device.

import { isMarketHost, pageAddresses, type KeptVerdict } from "./keptcheck";

const HOST_ID = "sigil-kept-note";

function render(v: KeptVerdict) {
  document.getElementById(HOST_ID)?.remove();
  if (!v) return;
  const warn = v.kind === "copy" || v.kind === "lookalike" || v.kind === "warning";
  const quiet = v.kind === "unclaimed";
  const host = document.createElement("div");
  host.id = HOST_ID;
  host.style.cssText = warn ? "position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483646;" : "position:fixed;left:16px;bottom:16px;z-index:2147483646;";
  const root = host.attachShadow({ mode: "closed" });
  const name = v.kind === "unclaimed" ? "" : `${v.token.name} (${v.token.symbol})`;
  const short = (a: string) => `${a.slice(0, 6)}...${a.slice(-4)}`;
  const text =
    v.kind === "copy"
      ? `Not the verified ${name}. The verified contract is ${short(v.token.address)}.`
      : v.kind === "lookalike"
        ? `This site only looks like ${v.official}, the official site of ${name}.`
        : v.kind === "warning"
          ? `${name} is verified on Sigil Kept. ${v.alert.title.replace(/^[^,]+,\s*/, "").replace(/^./, (c) => c.toUpperCase())} ${ago(v.alert.at)}.`
          : v.kind === "verified"
            ? `${name} is verified on Sigil Kept.`
            : v.kind === "unclaimed"
              ? "This token's team has not claimed it on Sigil Kept yet."
              : `The official site of ${name}, verified on Sigil Kept.`;
  const page = v.kind === "unclaimed" ? v.address : v.token.address;
  root.innerHTML = `
    <style>
      :host { all: initial; }
      .note { display: flex; align-items: center; gap: 10px; max-width: min(560px, calc(100vw - 32px)); padding: 9px 10px 9px 14px; border: 1px solid ${warn ? "rgba(255,255,255,.6)" : "rgba(255,255,255,.22)"}; border-radius: 4px; background: #0b0b0d; color: #f4f4f5; font: 500 13px/1.35 ui-sans-serif, system-ui, sans-serif; box-shadow: 0 10px 30px -10px rgba(0,0,0,.7); }
      .mark { flex: none; width: 8px; height: 8px; ${warn ? "border: 1.5px solid #f4f4f5; transform: rotate(45deg);" : "background: linear-gradient(180deg,#fdfdfd,#a9acb2);"} }
      a { color: #f4f4f5; }
      button { flex: none; margin-left: 4px; padding: 2px 6px; border: 0; background: transparent; color: #a9acb2; font: inherit; cursor: pointer; }
      button:hover { color: #f4f4f5; }
    </style>
    <div class="note" role="${warn ? "alert" : "status"}"><span class="mark"></span><span class="text"></span><a class="link" target="_blank" rel="noopener noreferrer">Kept</a><button type="button" aria-label="Close">Close</button></div>`;
  root.querySelector(".text")!.textContent = text;
  (root.querySelector(".link") as HTMLAnchorElement).href = `https://sigilvault.fun/kept/${page}`;
  root.querySelector("button")!.addEventListener("click", () => host.remove());
  document.documentElement.appendChild(host);
  if (!warn) setTimeout(() => host.remove(), quiet ? 5_000 : 8_000);
}

function ago(at: number): string {
  const h = Math.max(0, Math.round((Date.now() - at) / 3_600_000));
  if (h < 1) return "within the hour";
  if (h < 24) return `${h} hour${h === 1 ? "" : "s"} ago`;
  const d = Math.round(h / 24);
  return `${d} day${d === 1 ? "" : "s"} ago`;
}

let last = "";

async function check() {
  const host = location.hostname;
  const addresses = isMarketHost(host) ? pageAddresses(document, location.href) : [];
  // A market page fills in after it loads and changes without reloading: check again only when what it names changed.
  const key = `${location.href} ${addresses.join(",")}`;
  if (key === last) return;
  last = key;
  try {
    const verdict = (await chrome.runtime.sendMessage({ type: "sigil:kept-check", host, addresses })) as KeptVerdict;
    render(verdict ?? null);
  } catch {
    // The extension was updated or switched off while the page was open.
  }
}

if (window.top === window && location.protocol === "https:") {
  void check();
  // Market sites change pages without loading a new one.
  if (isMarketHost(location.hostname)) setInterval(() => void check(), 2_000);
}
