// The Mini App's side of Telegram, without Telegram's own script: Telegram
// opens the page with its launch data after # (tgWebAppData, the signed data
// that names who opened it; tgWebAppStartParam; the platform), and listens for
// events the page posts. Everything here only reads that data and posts the
// few events a page needs (ready, expand, the header colour); the vault itself
// never talks to Telegram.

export interface TelegramLaunch {
  /** The signed launch data, checked by the server before it believes who opened the Mini App. */
  initData: string;
  /** What the Mini App was opened on: dm_<item>, ask_<item>, m_<memory>, act_<id>_y ... */
  start: string | null;
  platform: string;
  /** Who opened it, as Telegram says (unchecked until the server checks initData). */
  firstName: string | null;
}

/** Reads the launch data from the address Telegram opened. Null when the page was not opened by Telegram. */
export function readLaunch(href = typeof window === "undefined" ? "" : window.location.href): TelegramLaunch | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  const hash = new URLSearchParams(url.hash.replace(/^#/, ""));
  const initData = hash.get("tgWebAppData") ?? "";
  const ours = url.searchParams.get("start");
  const theirs = hash.get("tgWebAppStartParam") ?? new URLSearchParams(initData).get("start_param");
  const start = (ours || theirs || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) || null;
  if (!initData && !start) return null;
  let firstName: string | null = null;
  try {
    const user = JSON.parse(new URLSearchParams(initData).get("user") ?? "null") as { first_name?: string } | null;
    firstName = user?.first_name ? String(user.first_name).slice(0, 40) : null;
  } catch {
    firstName = null;
  }
  return { initData, start, platform: hash.get("tgWebAppPlatform") ?? "unknown", firstName };
}

type Proxy = { postEvent?: (type: string, data: string) => void };

/** Posts one event to Telegram, the way its own script does on each platform. */
export function postEvent(type: string, data: Record<string, unknown> = {}): void {
  if (typeof window === "undefined") return;
  const w = window as unknown as { TelegramWebviewProxy?: Proxy; external?: { notify?: (s: string) => void } };
  const payload = JSON.stringify(data);
  try {
    if (w.TelegramWebviewProxy?.postEvent) return w.TelegramWebviewProxy.postEvent(type, payload);
    if (typeof w.external?.notify === "function") return w.external.notify(JSON.stringify({ eventType: type, eventData: data }));
    if (window.parent !== window) window.parent.postMessage(JSON.stringify({ eventType: type, eventData: data }), "*");
  } catch {
    // Outside Telegram nothing listens; the page works the same.
  }
}

export function ready(): void {
  postEvent("web_app_ready");
  postEvent("web_app_expand");
  postEvent("web_app_set_header_color", { color: "#040404" });
  postEvent("web_app_set_background_color", { color: "#040404" });
}

/** On iPhone and iPad, Telegram's in-app browser may not offer passkeys. */
export function passkeysMayFail(l: TelegramLaunch | null): boolean {
  if (!l) return false;
  if (l.platform === "ios" || l.platform === "macos") return true;
  return typeof navigator !== "undefined" && /iPhone|iPad|iPod/.test(navigator.userAgent);
}

/** What a start parameter opens. */
export type StartTarget =
  | { kind: "item"; item: string; what: "dm" | "ask" | "catchup" | "routine" | "reminder" | "inline" }
  | { kind: "memory"; id: string }
  | { kind: "act"; id: string; verdict: "y" | "n" }
  | { kind: "draft"; id: string; verdict: "y" | "n" }
  | { kind: "request"; id: string; what: "seal" | "meet" }
  | { kind: "tab"; tab: string };

const TABS: Record<string, string> = {
  work: "work",
  inbox: "inbox",
  proof: "proof",
  emergency: "emergency",
  routines: "telegram",
  node: "telegram",
  gmem: "telegram",
  freeze: "identity",
  log: "log",
  review: "review",
  agreements: "agreements",
  meet: "meet",
  inline: "telegram",
};

export function startTarget(start: string | null): StartTarget | null {
  if (!start) return null;
  let m = /^(dm|ask|catchup|routine|reminder|inline)_([A-Za-z0-9_-]{8,64})$/.exec(start);
  if (m) return { kind: "item", what: m[1] as "dm", item: m[2] };
  m = /^m_([A-Za-z0-9_-]{8,64})$/.exec(start);
  if (m) return { kind: "memory", id: m[1] };
  m = /^(act|draft)_([A-Za-z0-9_-]{8,64})_(y|n)$/.exec(start);
  if (m) return { kind: m[1] as "act", id: m[2], verdict: m[3] as "y" };
  m = /^(seal|meet)_([A-Za-z0-9_-]{8,64})$/.exec(start);
  if (m) return { kind: "request", what: m[1] as "seal", id: m[2] };
  m = /^agree_[A-Za-z0-9_-]{8,64}$/.exec(start);
  if (m) return { kind: "tab", tab: "agreements" };
  if (TABS[start]) return { kind: "tab", tab: TABS[start] };
  return null;
}
