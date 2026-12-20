// What the person chose for automatic saving and for memory in new chats: a
// switch per AI site, one pause for everything, and the chats they said not to
// save. Kept in the extension's own storage in this browser, never sent.

import { AI_SITE_IDS, isAiSite, type AiSite } from "@sigil/core/aisites";
import type { SaveMode } from "./autosave";

export interface SitePrefs {
  /** Nothing, only what you write, or the answers too. */
  save: SaveMode;
  /** Offer memories from your vault when you start a new chat there. */
  offer: boolean;
}

export interface AutoSettings {
  paused: boolean;
  sites: Record<AiSite, SitePrefs>;
  /** Chats never saved, as "site:chat id", newest last. */
  skipped: string[];
}

export const SKIPPED_MAX = 500;

const each = (prefs: SitePrefs) => Object.fromEntries(AI_SITE_IDS.map((s) => [s, { ...prefs }])) as Record<AiSite, SitePrefs>;

/** Everything off: what an extension that was paired before this version keeps until the person turns a site on. */
export const autoOff = (): AutoSettings => ({ paused: false, sites: each({ save: "off", offer: false }), skipped: [] });

/** Every site on, answers included: what pairing sets when the person leaves the box ticked. */
export const autoOn = (): AutoSettings => ({ paused: false, sites: each({ save: "both", offer: true }), skipped: [] });

export function cleanAuto(raw: unknown): AutoSettings {
  const out = autoOff();
  if (!raw || typeof raw !== "object") return out;
  const v = raw as Record<string, unknown>;
  out.paused = v.paused === true;
  if (v.sites && typeof v.sites === "object") {
    for (const [site, prefs] of Object.entries(v.sites as Record<string, unknown>)) {
      if (!isAiSite(site) || !prefs || typeof prefs !== "object") continue;
      const p = prefs as Record<string, unknown>;
      out.sites[site] = { save: p.save === "mine" || p.save === "both" ? p.save : "off", offer: p.offer === true };
    }
  }
  if (Array.isArray(v.skipped)) out.skipped = v.skipped.filter((x): x is string => typeof x === "string" && /^[a-z]{3,12}:[A-Za-z0-9_.:-]{1,120}$/.test(x)).slice(-SKIPPED_MAX);
  return out;
}

export function withSkip(s: AutoSettings, key: string, skip: boolean): AutoSettings {
  const rest = s.skipped.filter((x) => x !== key);
  return { ...s, skipped: skip ? [...rest, key].slice(-SKIPPED_MAX) : rest };
}

/** What may happen on one site right now, for one chat. */
export function siteState(s: AutoSettings, site: AiSite, chatKey: string | null): { paused: boolean; save: SaveMode; offer: boolean; skipped: boolean } {
  const prefs = s.sites[site];
  const skipped = chatKey !== null && s.skipped.includes(chatKey);
  return { paused: s.paused, save: s.paused || skipped ? "off" : prefs.save, offer: !s.paused && prefs.offer, skipped };
}
