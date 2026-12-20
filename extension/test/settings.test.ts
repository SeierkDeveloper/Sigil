// The switches: off until the person turns a site on, one pause for everything,
// and a list of chats never saved. Whatever is in storage is cleaned before use.

import { describe, expect, it } from "vitest";
import { autoOff, autoOn, cleanAuto, siteState, SKIPPED_MAX, withSkip } from "../src/settings";
import { allowedFrom, parseMessage } from "../src/messages";

describe("the switches", () => {
  it("are all off for an extension paired before this version, and all on only when pairing says so", () => {
    expect(cleanAuto(undefined)).toEqual(autoOff());
    expect(Object.values(autoOff().sites).every((p) => p.save === "off" && !p.offer)).toBe(true);
    expect(Object.values(autoOn().sites).every((p) => p.save === "both" && p.offer)).toBe(true);
    expect(Object.keys(autoOn().sites)).toEqual(["chatgpt", "claude", "gemini", "grok", "perplexity"]);
  });

  it("clean whatever storage holds", () => {
    const got = cleanAuto({ paused: "yes", sites: { claude: { save: "mine", offer: true }, grok: { save: "everything", offer: 1 }, evil: { save: "both", offer: true } }, skipped: ["claude:abc", 7, "no key"] });
    expect(got.paused).toBe(false);
    expect(got.sites.claude).toEqual({ save: "mine", offer: true });
    expect(got.sites.grok).toEqual({ save: "off", offer: false });
    expect(Object.keys(got.sites)).toHaveLength(5);
    expect(got.skipped).toEqual(["claude:abc"]);
  });

  it("save nothing on a site that is off, in a chat that was skipped, or while paused", () => {
    const s = { ...autoOn(), sites: { ...autoOn().sites, grok: { save: "off" as const, offer: false } } };
    expect(siteState(s, "claude", "claude:abc")).toEqual({ paused: false, save: "both", offer: true, skipped: false });
    expect(siteState(s, "grok", "grok:abc")).toMatchObject({ save: "off", offer: false });
    const skipped = withSkip(s, "claude:abc", true);
    expect(siteState(skipped, "claude", "claude:abc")).toMatchObject({ save: "off", skipped: true, offer: true });
    expect(siteState(skipped, "claude", "claude:other")).toMatchObject({ save: "both", skipped: false });
    expect(siteState(withSkip(skipped, "claude:abc", false), "claude", "claude:abc")).toMatchObject({ save: "both", skipped: false });
    expect(siteState({ ...s, paused: true }, "claude", null)).toEqual({ paused: true, save: "off", offer: false, skipped: false });
  });

  it("keep the list of skipped chats to a fixed length", () => {
    let s = autoOn();
    for (let i = 0; i < SKIPPED_MAX + 20; i++) s = withSkip(s, `claude:chat${i}`, true);
    expect(s.skipped).toHaveLength(SKIPPED_MAX);
    expect(s.skipped.at(-1)).toBe(`claude:chat${SKIPPED_MAX + 19}`);
  });
});

describe("messages for automatic saving", () => {
  const save = { type: "sigil:auto-save", chat: "abc12345", title: "T", url: "https://claude.ai/chat/abc12345", turns: [{ speaker: "user", text: "Hello" }], flush: false };

  it("are checked before they are used", () => {
    expect(parseMessage(save)).toMatchObject({ type: "sigil:auto-save", chat: "abc12345", flush: false });
    expect(parseMessage({ ...save, url: "http://claude.ai/chat/abc12345" })).toBeNull();
    expect(parseMessage({ ...save, turns: [] })).toBeNull();
    expect(parseMessage({ ...save, turns: [{ speaker: "system", text: "x" }] })).toBeNull();
    expect(parseMessage({ ...save, chat: "has spaces" })).toBeNull();
    expect(parseMessage({ ...save, was: "../x" })).toBeNull();
    expect(parseMessage({ type: "sigil:auto-state", chat: null })).toEqual({ type: "sigil:auto-state", chat: null });
    expect(parseMessage({ type: "sigil:auto-skip", chat: "abc", skip: "yes" })).toBeNull();
    expect(parseMessage({ type: "sigil:context-read", ids: [] })).toBeNull();
    expect(parseMessage({ type: "sigil:context-read", ids: ["short"] })).toBeNull();
    expect(parseMessage({ type: "sigil:context-read", ids: ["memory-id-0001", "memory-id-0001"] })).toEqual({ type: "sigil:context-read", ids: ["memory-id-0001"] });
    expect(parseMessage({ type: "sigil:context-find", query: "x".repeat(5000) })).toMatchObject({ query: "x".repeat(2000) });
    expect(parseMessage({ type: "sigil:auto-set", settings: { paused: true } })).toMatchObject({ settings: { paused: true } });
    expect(parseMessage({ type: "sigil:auto-set" })).toBeNull();
  });

  it("come only from where they may: settings from the extension's own pages, chats from a page script", () => {
    const tab = { tab: { url: "https://claude.ai/chat/abc12345" } };
    expect(allowedFrom(parseMessage(save)!, tab)).toBe(true);
    expect(allowedFrom(parseMessage(save)!, {})).toBe(false);
    expect(allowedFrom(parseMessage({ type: "sigil:context-read", ids: ["memory-id-0001"] })!, {})).toBe(false);
    expect(allowedFrom(parseMessage({ type: "sigil:auto-set", settings: {} })!, tab)).toBe(false);
    expect(allowedFrom(parseMessage({ type: "sigil:auto-set", settings: {} })!, {})).toBe(true);
    expect(allowedFrom(parseMessage({ type: "sigil:auto-vault" })!, tab)).toBe(false);
    // The options page opens in a tab of its own: it is known by its address, not by having no tab.
    const optionsPage = { tab: { url: "chrome-extension://abc/options.html" }, own: true };
    expect(allowedFrom(parseMessage({ type: "sigil:auto-set", settings: {} })!, optionsPage)).toBe(true);
    expect(allowedFrom(parseMessage(save)!, optionsPage)).toBe(false);
    expect(allowedFrom(parseMessage({ type: "sigil:auto-pause", paused: true })!, tab)).toBe(true);
  });
});
