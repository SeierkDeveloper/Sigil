// One memory across AI sites: the owner chooses in the vault which folders the
// browser extension may show each AI, the server keeps a read for a site inside
// that choice, and the read log names the site. Then the whole path: a chat
// saved by itself, sealed, approved into the AI's folder, and offered in a new
// chat on another AI.

import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { strFromU8, unzipSync } from "fflate";
import { site } from "../src/lib/site";
import { VaultClient, type OpenFolder } from "@sigil/core";
import { count, dumpDb, harness, ORIGIN, signedUp, type Harness } from "./helpers";
import { handleApi } from "../src/server/api";
import * as ops from "../src/vault/ops";
import { drain, emptyQueue, enqueue, QUIET_MS } from "../../extension/src/autosave";
import { contextBlock, pickContext, type ContextHead } from "../../extension/src/context";

const CANARY = "CANARY-one-memory-plaintext-5e17";

let h: Harness;
beforeEach(() => {
  h = harness();
});

/** The extension's own client: every body it sends is recorded, like the wire. */
function extensionFor(appKey: string) {
  return new VaultClient({
    appKey,
    baseUrl: ORIGIN,
    via: "extension",
    fetcher: async (input, init = {}) => {
      const url = new URL(input);
      if (typeof init.body === "string") h.sent.push(init.body);
      return handleApi(new Request(url, init as RequestInit), url.pathname.replace(/^\/api\//, "").split("/"), h.db);
    },
  });
}

async function setup() {
  const s = await signedUp(h);
  const notes = s.data.folders[0];
  const health = await ops.addFolder(s.b.api, s.vault, "Health");
  const work = await ops.addFolder(s.b.api, s.vault, "Work");
  const inNotes = await ops.createMemory(s.b.api, notes, { title: "Sailing course", body: "Saving for a course in June.", tags: [] });
  const inHealth = await ops.createMemory(s.b.api, health, { title: "Food I cannot eat", body: `Allergic to peanuts. ${CANARY}`, tags: [] });
  const inWork = await ops.createMemory(s.b.api, work, { title: "Client list", body: "Three clients this quarter.", tags: [] });
  const { appKey, appId } = await ops.connectApp(s.b.api, s.vault, { name: "Browser extension", kind: "extension" }, [notes, health], { canPropose: true, boxPublic: s.data.boxPublic });
  const data = await ops.loadVault(s.b.api, s.vault);
  const app = data.apps.find((a) => a.id === appId)!;
  return { ...s, data, app, appKey, appId, notes, health, work, inNotes, inHealth, inWork, ext: extensionFor(appKey) };
}

const notesOf = () => (h.db.prepare("SELECT kind, memory_id, count, note FROM read_log ORDER BY rowid").all() as { kind: string; memory_id: string | null; count: number; note: string | null }[]).map((r) => [r.kind, r.note, r.count]);

describe("which AI may see which folder", () => {
  it("is every folder the key holds until the owner chooses, and the log names the site", async () => {
    const s = await setup();
    expect(s.app.sites).toEqual({});
    expect(await s.ext.siteRules()).toEqual({});
    const heads = await s.ext.heads({ site: "claude" });
    expect(heads.map((x) => x.title).sort()).toEqual(["Food I cannot eat", "Sailing course"]);
    const { memories } = await s.ext.read([s.inHealth.id], { site: "claude" });
    expect(memories[0].body).toContain(CANARY);
    expect(notesOf().filter((r) => r[0] === "index" || r[0] === "read")).toEqual([
      ["index", "site:claude", 2],
      ["read", "site:claude", 1],
    ]);
  });

  it("is kept by the server once chosen: a site sees its folders and nothing else", async () => {
    const s = await setup();
    const saved = await ops.setAppSites(s.b.api, s.vault, s.app, s.data.folders, { claude: [s.health.id], gemini: [], grok: [s.notes.id, s.health.id] });
    expect(saved.folderIds.sort()).toEqual([s.notes.id, s.health.id].sort());
    expect(await s.ext.siteRules()).toEqual({ claude: [s.health.id], gemini: [], grok: [s.notes.id, s.health.id] });

    expect((await s.ext.heads({ site: "claude" })).map((x) => x.title)).toEqual(["Food I cannot eat"]);
    expect(await s.ext.heads({ site: "gemini" })).toEqual([]);
    expect((await s.ext.heads({ site: "grok" })).length).toBe(2);
    // ChatGPT has no rule: every folder the key holds.
    expect((await s.ext.heads({ site: "chatgpt" })).length).toBe(2);

    // Asking for a memory outside the site's folders is answered as if it were not there, and nothing is logged for it.
    const before = count(h.db, "SELECT COUNT(*) AS n FROM read_log WHERE kind = 'read'");
    const r = await s.ext.read([s.inNotes.id, s.inHealth.id], { site: "claude" });
    expect(r.memories.map((m) => m.title)).toEqual(["Food I cannot eat"]);
    expect(r.missing).toEqual([s.inNotes.id]);
    expect((await s.ext.read([s.inHealth.id], { site: "gemini" })).memories).toEqual([]);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM read_log WHERE kind = 'read'")).toBe(before + 1);

    const again = (await ops.loadVault(s.b.api, s.vault)).apps.find((a) => a.id === s.appId)!;
    expect(again.sites).toEqual({ claude: [s.health.id], gemini: [], grok: [s.notes.id, s.health.id] });
  });

  it("gives the key a folder when a site is allowed one it did not hold, and never takes one away", async () => {
    const s = await setup();
    expect((await s.ext.listFolders()).map((f) => f.name).sort()).toEqual(["Health", s.notes.name].sort());
    const saved = await ops.setAppSites(s.b.api, s.vault, s.app, s.data.folders, { perplexity: [s.work.id] });
    expect(saved.folderIds).toHaveLength(3);
    expect((await s.ext.heads({ site: "perplexity" })).map((x) => x.title)).toEqual(["Client list"]);
    expect((await s.ext.heads({ site: "claude" })).length).toBe(3);
  });

  it("can never widen what the key holds", async () => {
    const s = await setup();
    // A rule that names a folder the key was never given (written straight to the server, past the vault page).
    await s.b.api.put(`apps/${s.appId}/sites`, { sites: { claude: [s.work.id, s.health.id] } });
    expect(await s.ext.siteRules()).toEqual({ claude: [s.health.id] });
    expect((await s.ext.heads({ site: "claude" })).map((x) => x.title)).toEqual(["Food I cannot eat"]);
    expect((await s.ext.read([s.inWork.id], { site: "claude" })).missing).toEqual([s.inWork.id]);
    // Taking a folder away under Permissions takes it from every site at once.
    await ops.setAppFolders(s.b.api, s.vault, s.app, [s.notes]);
    expect(await s.ext.heads({ site: "claude" })).toEqual([]);
  });

  it("refuses rules for folders, apps and sites that are not the owner's own", async () => {
    const s = await setup();
    await expect(s.b.api.put(`apps/${s.appId}/sites`, { sites: { claude: ["no-such-folder-id"] } })).rejects.toMatchObject({ status: 400 });
    await expect(s.b.api.put(`apps/${s.appId}/sites`, { sites: { copilot: [s.health.id] } })).rejects.toMatchObject({ status: 400 });
    await expect(s.b.api.put("apps/no-such-app-id/sites", { sites: {} })).rejects.toMatchObject({ status: 404 });
    const other = await signedUp(h);
    await expect(other.b.api.put(`apps/${s.appId}/sites`, { sites: { claude: [] } })).rejects.toMatchObject({ status: 404 });
    expect(await s.ext.siteRules()).toEqual({});
  });

  it("goes away with the key when it is revoked", async () => {
    const s = await setup();
    await ops.setAppSites(s.b.api, s.vault, s.app, s.data.folders, { claude: [s.health.id] });
    await ops.revokeApp(s.b.api, s.appId);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM app_sites")).toBe(0);
    await expect(s.ext.heads({ site: "claude" })).rejects.toMatchObject({ status: 401 });
    await expect(s.b.api.put(`apps/${s.appId}/sites`, { sites: { claude: [] } })).rejects.toMatchObject({ status: 400 });
  });

  it("treats a site it does not know as no site at all", async () => {
    const s = await setup();
    await ops.setAppSites(s.b.api, s.vault, s.app, s.data.folders, { claude: [] });
    const res = await handleApi(
      new Request(`${ORIGIN}/api/connector/v1/index?site=copilot`, { headers: { authorization: `Bearer ${await tokenOf(s.appKey)}` } }),
      ["connector", "v1", "index"],
      h.db,
    );
    expect(((await res.json()) as { memories: unknown[] }).memories).toHaveLength(2);
    expect(notesOf().at(-1)).toEqual(["index", null, 2]);
  });
});

async function tokenOf(appKey: string): Promise<string> {
  const { appKeys, parseAppKey } = await import("@sigil/core");
  return (await appKeys(parseAppKey(appKey).secret)).authToken;
}

describe("from one AI to another", () => {
  it("a chat saved by itself is sealed, waits in the inbox under its AI, and is offered on another AI only once the owner lets it", async () => {
    const s = await setup();
    const told = `I do not eat shellfish either. ${CANARY}-told`;

    // On ChatGPT: the stretch is sealed in the extension and sent when the chat is quiet.
    let q = enqueue(emptyQueue(), { site: "chatgpt", chat: "6763f0a1-9d2c", title: "", url: "https://chatgpt.com/c/6763f0a1-9d2c", turns: [{ speaker: "user", text: told }, { speaker: "assistant", text: "Noted, no shellfish." }] }, 0);
    q = await drain(q, QUIET_MS, async (d) => {
      await s.ext.propose(d);
      return { ok: true };
    });
    expect(q.saved).toBe(1);
    expect(h.sent.join("\n")).not.toContain(CANARY);
    expect(dumpDb(h.db)).not.toContain(`${CANARY}-told`);

    // In the vault: it waits in the inbox with the ChatGPT folder as its place, and becomes a memory only when approved.
    let data = await ops.loadVault(s.b.api, s.vault);
    expect(data.proposals).toHaveLength(1);
    const p = data.proposals[0];
    expect(p.payload).toMatchObject({ via: "extension", folder: "ChatGPT", tags: ["chatgpt", "chat"], url: "https://chatgpt.com/c/6763f0a1-9d2c" });
    expect(p.payload!.body).toBe(`### You\n\n${told}\n\n### ChatGPT\n\nNoted, no shellfish.`);
    const folder: OpenFolder = await ops.addFolder(s.b.api, s.vault, "ChatGPT");
    await ops.approveProposal(s.b.api, folder, p, { title: p.payload!.title, body: p.payload!.body, tags: p.payload!.tags }, { name: "Browser extension" });

    // On Claude, before the owner allows the ChatGPT folder: nothing of it is offered.
    expect((await s.ext.heads({ site: "claude" })).some((x) => x.folder === "ChatGPT")).toBe(false);

    // The owner lets Claude see the ChatGPT folder (and only that one).
    data = await ops.loadVault(s.b.api, s.vault);
    await ops.setAppSites(s.b.api, s.vault, data.apps.find((a) => a.id === s.appId)!, data.folders, { claude: [folder.id] });
    const heads: ContextHead[] = (await s.ext.heads({ site: "claude" })).map((x) => ({ id: x.id, title: x.title, folder: x.folder, tags: x.tags, snippet: x.snippet, editedAt: x.editedAt }));
    expect(heads.map((x) => x.folder)).toEqual(["ChatGPT"]);
    const offered = pickContext(heads, "What can I cook with shellfish tonight?");
    expect(offered).toHaveLength(1);
    expect(offered[0]).toMatchObject({ why: "words", folder: "ChatGPT" });
    const { memories } = await s.ext.read(offered.map((x) => x.id), { site: "claude" });
    expect(contextBlock(memories)).toContain(told);

    // The read log holds the save and the read, with the site the read was for.
    const log = notesOf();
    expect(log.filter((r) => r[0] === "propose")).toHaveLength(1);
    expect(log.at(-1)).toEqual(["read", "site:claude", 1]);
    const entries = (await ops.loadLog(s.b.api)).entries;
    expect(entries.find((e) => e.kind === "read")).toMatchObject({ note: "site:claude", sealed: false });
  });
});

describe("the download", () => {
  it("is the version the site names, with every file its manifest points at", () => {
    const root = path.resolve(import.meta.dirname, "../..");
    const zip = unzipSync(new Uint8Array(readFileSync(path.join(root, "web/public", site.extensionZip))));
    const manifest = JSON.parse(strFromU8(zip["manifest.json"]));
    const source = JSON.parse(readFileSync(path.join(root, "extension/static/manifest.json"), "utf8"));
    expect(site.extensionZip).toBe(`/downloads/sigil-extension-${site.extensionVersion}.zip`);
    expect(manifest.version).toBe(site.extensionVersion);
    expect(manifest).toEqual(source);
    const files = [manifest.background.service_worker, manifest.action.default_popup, manifest.options_page, ...manifest.content_scripts.flatMap((c: { js: string[] }) => c.js), "extension.css", "popup.js", "options.js"];
    for (const f of files) expect(zip[f], f).toBeDefined();
    // The page script in the download is the one that saves by itself and offers memories.
    expect(strFromU8(zip["content.js"])).toContain("Sigil context");
    expect(strFromU8(zip["content.js"])).toContain("Don't save this chat");
  });
});
