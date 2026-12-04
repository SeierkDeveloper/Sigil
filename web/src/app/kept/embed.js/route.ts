import { site } from "@/lib/site";

export const runtime = "nodejs";
export const dynamic = "force-static";

/**
 * /kept/embed.js: one script tag, and every element with data-sigil-kept="0x..." gets a small Kept mark: verified,
 * the newest warning, a copy of a verified token, or not claimed yet. It asks /api/kept/status in batches of 50 and
 * sends nothing else. Marks live in a closed shadow root, so the host site's styles and Kept's never mix.
 */
const SCRIPT = `(() => {
  "use strict";
  if (window.__sigilKept) return;
  window.__sigilKept = true;
  const BASE = ${JSON.stringify(site.url)};
  const LABEL = { sold: "Team wallet sold", liquidity: "Liquidity fell", broken: "Promise broke" };
  const cache = new Map();
  const ADDR = /^0x[0-9a-fA-F]{40}$/;
  const css = ":host{all:initial;display:inline-flex;vertical-align:middle}a{display:inline-flex;align-items:center;gap:6px;padding:2px 8px 2px 6px;border:1px solid rgba(127,127,127,.45);border-radius:3px;background:#0b0b0d;color:#f4f4f5;font:500 11px/1.5 ui-sans-serif,system-ui,-apple-system,Segoe UI,sans-serif;text-decoration:none;white-space:nowrap}a:hover{border-color:#f4f4f5}.m{width:7px;height:7px;flex:none}.ok{background:linear-gradient(180deg,#fdfdfd,#a9acb2)}.warn{border:1.5px solid #f4f4f5;transform:rotate(45deg);width:6px;height:6px}.no{border:1px solid #8a8a90;border-radius:50%}.light a{background:#fff;color:#0b0b0d}.light .ok{background:#0b0b0d}.light .warn{border-color:#0b0b0d}";
  function mark(el, s) {
    if (!el.shadowRoot && el.attachShadow) el.__k = el.__k || el.attachShadow({ mode: "closed" });
    const root = el.__k;
    if (!root) return;
    const hideUnclaimed = el.hasAttribute("data-sigil-kept-hide-unclaimed");
    let cls = "no", text = "Not claimed on Sigil Kept";
    if (s.state === "verified" && s.alerts && s.alerts.length) { cls = "warn"; text = (LABEL[s.alerts[0].kind] || "Warning") + ", Sigil Kept"; }
    else if (s.state === "verified") { cls = "ok"; text = "Verified on Sigil Kept"; }
    else if (s.copyOf) { cls = "warn"; text = "Not the verified token, Sigil Kept"; }
    else if (hideUnclaimed || s.state === "unknown") { root.innerHTML = ""; return; }
    const light = el.getAttribute("data-sigil-kept-theme") === "light" ? "light" : "";
    root.innerHTML = "<style>" + css + "</style><span class=\\"" + light + "\\"><a target=\\"_blank\\" rel=\\"noopener\\"><span class=\\"m " + cls + "\\"></span><span class=\\"t\\"></span></a></span>";
    root.querySelector(".t").textContent = text;
    const a = root.querySelector("a");
    a.href = s.page;
    a.title = s.alerts && s.alerts.length ? s.alerts[0].title : text;
  }
  async function run() {
    const els = Array.from(document.querySelectorAll("[data-sigil-kept]"));
    const want = [];
    for (const el of els) {
      const a = (el.getAttribute("data-sigil-kept") || "").trim().toLowerCase();
      if (!ADDR.test(a)) continue;
      if (cache.has(a)) { const s = cache.get(a); if (s) mark(el, s); }
      else if (!want.includes(a)) want.push(a);
    }
    for (let i = 0; i < want.length; i += 50) {
      const batch = want.slice(i, i + 50);
      batch.forEach((a) => cache.set(a, null));
      try {
        const res = await fetch(BASE + "/api/kept/status?tokens=" + batch.join(","));
        const body = await res.json();
        for (const s of body.tokens || []) cache.set(s.address, s);
      } catch (e) { batch.forEach((a) => cache.delete(a)); }
    }
    if (want.length) for (const el of els) { const s = cache.get((el.getAttribute("data-sigil-kept") || "").trim().toLowerCase()); if (s) mark(el, s); }
  }
  let t = 0;
  const later = () => { clearTimeout(t); t = setTimeout(run, 250); };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", run); else run();
  new MutationObserver(later).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-sigil-kept"] });
  setInterval(() => { cache.clear(); run(); }, 5 * 60 * 1000);
})();
`;

export function GET(): Response {
  return new Response(SCRIPT, {
    headers: {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "public, max-age=3600",
      "access-control-allow-origin": "*",
      "cross-origin-resource-policy": "cross-origin",
    },
  });
}
