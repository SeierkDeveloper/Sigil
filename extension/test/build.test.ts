// The build makes a loadable unpacked extension: every file the manifest and
// the pages point at exists, and nothing reaches outside the extension.

import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const dist = path.join(root, "dist");

describe("the unpacked extension", () => {
  it("builds, and every referenced file is there", () => {
    execFileSync(process.execPath, [path.join(root, "build.mjs")], { cwd: root, stdio: "pipe" });
    const manifest = JSON.parse(readFileSync(path.join(dist, "manifest.json"), "utf8"));
    expect(manifest.manifest_version).toBe(3);
    const files = [manifest.background.service_worker, manifest.action.default_popup, manifest.options_page, ...manifest.content_scripts.flatMap((c: { js: string[] }) => c.js)];
    for (const html of ["popup.html", "options.html"]) {
      const text = readFileSync(path.join(dist, html), "utf8");
      files.push(...[...text.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]));
    }
    for (const f of files) expect(existsSync(path.join(dist, f)), f).toBe(true);
    expect(files.some((f) => /^https?:/.test(f))).toBe(false);
  });

  it("reads chats only on the five AI sites, and runs the Kept check everywhere without sending anything", () => {
    const manifest = JSON.parse(readFileSync(path.join(root, "static", "manifest.json"), "utf8"));
    expect(manifest.host_permissions).toBeUndefined();
    expect(manifest.content_scripts[0]).toMatchObject({
      matches: ["https://chatgpt.com/*", "https://chat.openai.com/*", "https://claude.ai/*", "https://gemini.google.com/*", "https://grok.com/*", "https://www.perplexity.ai/*", "https://perplexity.ai/*"],
      js: ["content.js"],
    });
    expect(manifest.content_scripts[1]).toMatchObject({ matches: ["https://*/*"], js: ["kept.js"] });
    // Kept v3: on X only, the account marks. It too talks only to the extension's own worker.
    expect(manifest.content_scripts[2]).toMatchObject({ matches: ["https://x.com/*", "https://twitter.com/*"], js: ["keptx.js"] });
    expect(manifest.content_scripts).toHaveLength(3);
    expect(manifest.permissions.sort()).toEqual(["activeTab", "alarms", "contextMenus", "scripting", "storage"]);
    expect(manifest.version).toBe("0.5.0");
    // The script on the AI sites reads the page and asks the extension's own worker. It holds no key and reaches no server:
    // no fetch, no storage, none of the vault's cryptography.
    const content = readFileSync(path.join(dist, "content.js"), "utf8");
    expect(content).not.toMatch(/\bfetch\(|sendBeacon|XMLHttpRequest|WebSocket|chrome\.storage|localStorage|document\.cookie|sigil_app|appKey/);
    expect(content.length).toBeLessThan(60_000);
    // The script that runs on every site talks only to the extension's own worker: no fetch, no beacon, no storage.
    const kept = readFileSync(path.join(dist, "kept.js"), "utf8");
    expect(kept).not.toMatch(/\bfetch\(|sendBeacon|XMLHttpRequest|WebSocket|chrome\.storage|localStorage|document\.cookie/);
    const keptx = readFileSync(path.join(dist, "keptx.js"), "utf8");
    expect(keptx).not.toMatch(/\bfetch\(|sendBeacon|XMLHttpRequest|WebSocket|chrome\.storage|localStorage|document\.cookie/);
  });
});
