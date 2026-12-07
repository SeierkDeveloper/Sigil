// Kept v3 on X. Runs on x.com: reads the @handles of the posts and profiles on screen and asks the extension's
// background worker, which checks them against the verified teams' own handles right here in the browser. A
// team's real account gets a small Kept mark; an account that only looks like one gets a clear warning, and a
// Report button that sends that one handle to Sigil Kept's threat radar if the visitor presses it. Nothing else
// about the page leaves this device.

import type { XVerdict } from "./keptcheck";

const MARK = "data-sigil-kept";
const seen = new Map<string, XVerdict | null>();

function handleOf(el: Element): string | null {
  for (const span of Array.from(el.querySelectorAll("span"))) {
    const m = /^@([A-Za-z0-9_]{1,15})$/.exec(span.textContent?.trim() ?? "");
    if (m) return m[1].toLowerCase();
  }
  return null;
}

function pill(v: XVerdict): HTMLElement {
  const host = document.createElement("span");
  host.setAttribute(MARK, "1");
  host.style.cssText = "display:inline-flex;margin-left:6px;vertical-align:middle;";
  const root = host.attachShadow({ mode: "closed" });
  const fake = v.kind === "fake";
  root.innerHTML = `
    <style>
      :host { all: initial; }
      .p { display: inline-flex; align-items: center; gap: 6px; padding: 1px 7px; border-radius: 3px; font: 600 11px/1.5 ui-sans-serif, system-ui, sans-serif; letter-spacing: .02em; white-space: nowrap; }
      .ok { background: linear-gradient(180deg,#fdfdfd,#a9acb2); color: #0b0b0d; }
      .bad { border: 1px solid #f4f4f5; background: #0b0b0d; color: #f4f4f5; }
      a, button { color: inherit; font: inherit; text-decoration: underline; background: none; border: 0; padding: 0; cursor: pointer; }
    </style>
    <span class="p ${fake ? "bad" : "ok"}"><span class="t"></span>${fake ? '<button type="button">Report</button>' : ""}</span>`;
  const t = root.querySelector(".t")!;
  if (v.kind === "official") t.textContent = v.clean ? `Kept: ${v.token.symbol}, clean` : `Kept: ${v.token.symbol}`;
  else t.textContent = `Not ${v.token.name}. The real account is @${v.official}`;
  const b = root.querySelector("button");
  b?.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    b.textContent = "Reporting";
    chrome.runtime
      .sendMessage({ type: "sigil:kept-x-report", handle: v.handle })
      .then((r: { ok?: boolean }) => {
        b.textContent = r?.ok ? "Reported" : "Not sent";
        b.disabled = true;
      })
      .catch(() => {
        b.textContent = "Not sent";
      });
  });
  return host;
}

async function scan(): Promise<void> {
  const blocks = Array.from(document.querySelectorAll('[data-testid="User-Name"], [data-testid="UserName"]')).filter((el) => !el.querySelector(`[${MARK}]`));
  if (!blocks.length) return;
  const byHandle = new Map<string, Element[]>();
  for (const el of blocks) {
    const h = handleOf(el);
    if (!h) continue;
    byHandle.set(h, [...(byHandle.get(h) ?? []), el]);
  }
  const ask = [...byHandle.keys()].filter((h) => !seen.has(h));
  if (ask.length) {
    try {
      const verdicts = (await chrome.runtime.sendMessage({ type: "sigil:kept-x", handles: ask })) as XVerdict[];
      for (const h of ask) seen.set(h, (verdicts ?? []).find((v) => v.handle === h) ?? null);
    } catch {
      return; // the extension was updated or switched off
    }
  }
  for (const [h, els] of byHandle) {
    const v = seen.get(h);
    if (!v) continue;
    for (const el of els) if (!el.querySelector(`[${MARK}]`)) el.appendChild(pill(v));
  }
}

if (window.top === window) {
  void scan();
  setInterval(() => void scan(), 1_500);
}
