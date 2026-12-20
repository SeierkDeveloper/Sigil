// The AI sites the browser extension keeps one memory across. Each has a
// folder of its own in the vault, named after it, where what you tell it is
// suggested, and a rule in the vault for which folders it may be shown.

export const AI_SITES = [
  { id: "chatgpt", name: "ChatGPT", hosts: ["chatgpt.com", "chat.openai.com"] },
  { id: "claude", name: "Claude", hosts: ["claude.ai"] },
  { id: "gemini", name: "Gemini", hosts: ["gemini.google.com"] },
  { id: "grok", name: "Grok", hosts: ["grok.com"] },
  { id: "perplexity", name: "Perplexity", hosts: ["perplexity.ai", "www.perplexity.ai"] },
] as const;

export type AiSite = (typeof AI_SITES)[number]["id"];

export const AI_SITE_IDS: readonly AiSite[] = AI_SITES.map((s) => s.id);

export function isAiSite(value: unknown): value is AiSite {
  return typeof value === "string" && (AI_SITE_IDS as readonly string[]).includes(value);
}

export function aiSiteName(id: AiSite): string {
  return AI_SITES.find((s) => s.id === id)!.name;
}

/** The site a page belongs to, by its exact host. Null for every other address. */
export function aiSiteOf(url: string): AiSite | null {
  let host: string;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:") return null;
    host = u.hostname.toLowerCase();
  } catch {
    return null;
  }
  return AI_SITES.find((s) => (s.hosts as readonly string[]).includes(host))?.id ?? null;
}

/** The AI a memory folder belongs to, by its name ("ChatGPT", "Claude" and so on). */
export function aiSiteOfFolder(name: string | null | undefined): AiSite | null {
  const n = (name ?? "").trim().toLowerCase();
  return AI_SITES.find((s) => s.name.toLowerCase() === n)?.id ?? null;
}

/** Folder ids per site, as the owner chose them. A site left out may be shown every folder the key holds. */
export type SiteRules = Partial<Record<AiSite, string[]>>;

/** The folders a site may be shown: the owner's choice for it, never more than the key holds. */
export function foldersForSite(rules: SiteRules, site: AiSite, granted: readonly string[]): string[] {
  const rule = rules[site];
  return rule ? granted.filter((id) => rule.includes(id)) : [...granted];
}
