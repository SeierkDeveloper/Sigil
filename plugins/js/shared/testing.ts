// A vault in memory, for the plugins' tests: no network, no server, no model.
//
// FakeVault answers the connector API the way a Sigil site does (the same
// paths, the same JSON and the same error codes) and plays the person's side:
// it makes folders, writes memories, grants folders to an app and gives an app
// a memory of its own. Everything it stores is ciphertext made with the same
// code as a real vault, so a client that works against it encrypts and
// decrypts for real. The same as sigil_memory.testing in the Python SDK.
//
//   const vault = new FakeVault();
//   const sigil = new SigilClient({ vault: vault.url, appKey: await vault.newApp("Tutor", { memory: true }), appName: "Tutor", fetch: vault.fetch });

import {
  appKeys,
  buildMemory,
  createFolder,
  decryptMemory,
  formatAppKey,
  importKey,
  newAppSecret,
  newVaultKey,
  parseAppKey,
  randomId,
  wrapGrants,
  type Memory,
  type MemorySource,
  type OpenFolder,
  type StoredFolder,
  type StoredMemory,
  encryptMemory,
} from "@sigil/core";

interface App {
  id: string;
  name: string;
  secret: Uint8Array;
  token: string;
  /** folder id: "read" or "write" */
  grants: Map<string, "read" | "write">;
  home?: string;
  rules: { remember: boolean; recall: boolean; forget: boolean };
  revoked: boolean;
}

export interface NewAppOptions {
  /** Folders the app may read. */
  read?: string[];
  /** A folder of its own that only it writes. */
  memory?: boolean;
  remember?: boolean;
  recall?: boolean;
  forget?: boolean;
}

export class FakeVault {
  readonly url: string;
  readonly folders = new Map<string, { stored: StoredFolder; open: OpenFolder }>();
  readonly memories = new Map<string, StoredMemory & { order: number }>();
  readonly apps = new Map<string, App>();
  /** Every request body the site received, as sent. */
  readonly sent: string[] = [];
  /** What the person sees in their read log. */
  readonly log: { app: string; kind: string; ref: string | null; count: number }[] = [];
  private vaultKey: Promise<CryptoKey> = importKey(newVaultKey());
  private order = 0;

  constructor(url = "https://vault.test") {
    this.url = url;
  }

  // ---------------------------------------------------------------- the person's side

  async addFolder(name: string, kind?: "agent" | "profile"): Promise<string> {
    const { stored, folder } = await createFolder(await this.vaultKey, name, randomId(), kind);
    this.folders.set(stored.id, { stored, open: folder });
    return stored.id;
  }

  async addMemory(folderId: string, title: string, body: string, opts: { tags?: string[]; source?: MemorySource; editedAt?: string } = {}): Promise<string> {
    const m = buildMemory({ title, body, tags: opts.tags, source: opts.source ?? { kind: "note" }, createdAt: opts.editedAt, editedAt: opts.editedAt }, folderId);
    this.store(await encryptMemory(this.folder(folderId), m));
    return m.id;
  }

  /** An app key, as the consent screen makes it. */
  async newApp(name: string, opts: NewAppOptions = {}): Promise<string> {
    const id = randomId();
    const secret = newAppSecret();
    const app: App = {
      id,
      name,
      secret,
      token: (await appKeys(secret)).authToken,
      grants: new Map((opts.read ?? []).map((f) => [f, "read" as const])),
      rules: { remember: opts.remember ?? true, recall: opts.recall ?? true, forget: opts.forget ?? true },
      revoked: false,
    };
    if (opts.memory) {
      app.home = await this.addFolder(`${name} memory`, "agent");
      app.grants.set(app.home, "write");
    }
    this.apps.set(id, app);
    return formatAppKey(id, secret);
  }

  revoke(appKey: string): void {
    const app = this.apps.get(parseAppKey(appKey).appId);
    if (app) app.revoked = true;
  }

  /** A stored memory as the person sees it in their vault. */
  async openMemory(id: string): Promise<Memory> {
    const stored = this.memories.get(id);
    if (!stored) throw new Error(`No memory ${id}.`);
    return decryptMemory(this.folder(stored.folderId), stored);
  }

  async memoriesIn(folderId: string): Promise<Memory[]> {
    return Promise.all([...this.memories.values()].filter((m) => m.folderId === folderId).map((m) => this.openMemory(m.id)));
  }

  private folder(id: string): OpenFolder {
    const f = this.folders.get(id);
    if (!f) throw new Error(`No folder ${id}.`);
    return f.open;
  }

  private store(m: StoredMemory): void {
    this.memories.set(m.id, { id: m.id, folderId: m.folderId, head: m.head, body: m.body, order: ++this.order });
  }

  // ---------------------------------------------------------------- the site's side

  /** Pass it as the client's `fetch`. */
  readonly fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const body = typeof init.body === "string" ? init.body : "";
    if (body) this.sent.push(body);
    const url = new URL(input);
    const prefix = "/api/connector/v1/";
    if (url.origin !== new URL(this.url).origin || !url.pathname.startsWith(prefix)) return this.error(404, "Not found.", "not_found");
    const token = (new Headers(init.headers).get("authorization") ?? "").replace(/^Bearer /, "");
    const app = [...this.apps.values()].find((a) => !a.revoked && a.token === token);
    if (!app) return this.error(401, "This app key was revoked or is not valid.", "unauthorized");
    const json = body ? (JSON.parse(body) as Record<string, unknown>) : {};
    const route = `${init.method ?? "GET"} ${url.pathname.slice(prefix.length)}`;
    switch (route) {
      case "GET folders":
        return this.getFolders(app);
      case "GET index":
        return this.getIndex(app);
      case "POST read":
        return this.postRead(app, json);
      case "GET agent":
        return this.getAgent(app);
      case "POST remember":
        return this.postRemember(app, json);
      case "POST forget":
        return this.postForget(app, json);
      case "POST immune":
        this.log.push({ app: "immune", kind: "injection", ref: String(json.where ?? ""), count: Number(json.count ?? 0) });
        return Response.json({ ok: true });
      default:
        return this.error(404, "Not found.", "not_found");
    }
  };

  private error(status: number, error: string, code: string): Response {
    return Response.json({ error, code }, { status });
  }

  private logged(app: App, kind: string, ref: string | null, count = 1): void {
    this.log.push({ app: app.name, kind, ref, count });
  }

  private async wireFolders(app: App, only?: Set<string>) {
    const out = [];
    for (const [folderId, mode] of app.grants) {
      if (only && !only.has(folderId)) continue;
      const f = this.folders.get(folderId)!;
      const [grant] = await wrapGrants(app.id, app.secret, [f.open]);
      const count = [...this.memories.values()].filter((m) => m.folderId === folderId).length;
      out.push({ id: folderId, meta: f.stored.meta, wrappedKey: grant.wrappedKey, count, mode });
    }
    return out;
  }

  private recallRefused(app: App): Response | null {
    return app.home && !app.rules.recall ? this.error(403, "The person does not let this app recall things.", "recall_off") : null;
  }

  private async getFolders(app: App) {
    let folders = await this.wireFolders(app);
    if (app.home && !app.rules.recall) folders = folders.filter((f) => f.mode === "write");
    this.logged(app, "folders", null, folders.length);
    return Response.json({ appId: app.id, folders });
  }

  private async getIndex(app: App) {
    const refused = this.recallRefused(app);
    if (refused) return refused;
    const memories = [...this.memories.values()]
      .filter((m) => app.grants.has(m.folderId))
      .sort((a, b) => b.order - a.order)
      .map((m) => ({ id: m.id, folderId: m.folderId, head: m.head }));
    this.logged(app, "index", null, memories.length);
    return Response.json({ appId: app.id, folders: await this.wireFolders(app), memories, held: [] });
  }

  private async postRead(app: App, body: Record<string, unknown>) {
    const refused = this.recallRefused(app);
    if (refused) return refused;
    const ids = Array.isArray(body.ids) ? (body.ids as string[]) : [];
    if (ids.length < 1 || ids.length > 20) return this.error(400, "Between 1 and 20 ids.", "invalid");
    const found: StoredMemory[] = [];
    const missing: string[] = [];
    for (const id of new Set(ids)) {
      const m = this.memories.get(id);
      if (!m || !app.grants.has(m.folderId)) missing.push(id);
      else {
        found.push({ id: m.id, folderId: m.folderId, head: m.head, body: m.body });
        this.logged(app, "read", id);
      }
    }
    const folders = await this.wireFolders(app, new Set(found.map((m) => m.folderId)));
    return Response.json({ appId: app.id, folders, memories: found, missing, held: [] });
  }

  private notAgent(app: App): Response | null {
    return app.home ? null : this.error(403, "This app key is not an agent. Agents are made in the vault under Agents.", "not_agent");
  }

  private getAgent(app: App) {
    return this.notAgent(app) ?? Response.json({ appId: app.id, homeFolderId: app.home, rules: app.rules, writable: [app.home], publicKey: null });
  }

  private postRemember(app: App, body: Record<string, unknown>) {
    const refused = this.notAgent(app) ?? (app.rules.remember ? null : this.error(403, "The person does not let this app remember things.", "remember_off"));
    if (refused) return refused;
    const memories = Array.isArray(body.memories) ? (body.memories as StoredMemory[]) : [];
    for (const m of memories) {
      if (app.grants.get(m.folderId) !== "write") return this.error(403, "This agent may not write that folder.", "read_only");
      const existing = this.memories.get(m.id);
      if (existing && app.grants.get(existing.folderId) !== "write") return this.error(403, "This agent may not change that memory.", "read_only");
    }
    for (const m of memories) {
      this.store(m);
      this.logged(app, "remember", m.id);
    }
    return Response.json({ appId: app.id, saved: memories.length }, { status: 201 });
  }

  private postForget(app: App, body: Record<string, unknown>) {
    const refused = this.notAgent(app) ?? (app.rules.forget ? null : this.error(403, "The person does not let this app forget things.", "forget_off"));
    if (refused) return refused;
    const deleted: string[] = [];
    const refusedIds: string[] = [];
    for (const id of Array.isArray(body.ids) ? (body.ids as string[]) : []) {
      const m = this.memories.get(id);
      if (!m || app.grants.get(m.folderId) !== "write") {
        refusedIds.push(id);
        continue;
      }
      this.memories.delete(id);
      deleted.push(id);
      this.logged(app, "forget", id);
    }
    return Response.json({ appId: app.id, deleted, refused: refusedIds });
  }
}

/** A string as it is written in JSON, for checking that plaintext never left the app. */
export function plainText(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}
