// Telegram, from the connector.
//
// ask_owner: an agent asks its owner a question in Telegram and waits for the
// answer. The question goes to the owner's chat with the bot; the answer comes
// back sealed to a key made on this machine for that one question, so the
// server keeps nothing it can read.
//
// The owner's own node: `sigil-connector --telegram` runs on a server the owner
// controls (their own cloud account) with an app key the owner made for it. The
// vault handed that key the Telegram key and the owner's Telegram settings,
// wrapped for it alone, and let it answer as the AI self. The node then works on
// what the bot sealed around the clock with the same code as an open vault:
// drafts in the owner's voice, answers from the folders it may read, catch-ups,
// routines and promises. Sigil does not run it and holds none of its keys.

import {
  answerQuestion,
  catchUp,
  checkResult,
  chatInfo,
  cleanTelegram,
  draftDm,
  emptyVoice,
  encodeBoxPublicKey,
  findPromises,
  keeps,
  lessonFromEdit,
  mergeVoice,
  newBoxKeyPair,
  nodeTelegramPair,
  openItem,
  openNodeConfig,
  openNodeState,
  openSealedJson,
  parseVoiceNote,
  promiseLine,
  runRoutine,
  sealNodeState,
  styleHints,
  voiceFrom,
  STYLE_FOLDER,
  VOICE_NOTE_TITLE,
  type BoxKeyPair,
  type Brain,
  type ChatLine,
  type ItemPayload,
  type ItemResult,
  type ModelCaller,
  type TelegramSettings,
  type TgMemory,
  type VoiceProfile,
  type HeadInfo,
} from "@sigil/core";
import type { VaultReader } from "./reader";
import { SelfAgent } from "./self";

// ---------------------------------------------------------------- ask_owner

export interface OwnerAnswer {
  state: "answered" | "waiting" | "expired";
  id: string;
  text: string | null;
}

const ASKS = new Map<string, BoxKeyPair>();

export class OwnerAsker {
  constructor(
    private readonly reader: VaultReader,
    private readonly opts: { pollMs?: number } = {},
  ) {}

  /** Asks the owner in Telegram, and waits up to waitSeconds for their answer. */
  async ask(question: string, options: string[] = [], waitSeconds = 120): Promise<OwnerAnswer> {
    const pair = newBoxKeyPair();
    const r = await this.reader.request<{ id: string; expiresAt: string }>("POST", "ask-owner", { question, options, replyKey: encodeBoxPublicKey(pair.publicKey) });
    ASKS.set(r.id, pair);
    return this.wait(r.id, waitSeconds);
  }

  /** Waits for the answer to a question asked before (by this process). */
  async wait(id: string, waitSeconds = 60): Promise<OwnerAnswer> {
    const pair = ASKS.get(id);
    if (!pair) throw new Error("That question was asked by another run of the connector, so its answer cannot be opened here. Ask again.");
    const until = Date.now() + Math.max(0, Math.min(waitSeconds, 600)) * 1000;
    for (;;) {
      const left = Math.max(0, Math.round((until - Date.now()) / 1000));
      const s = await this.reader.request<{ state: "waiting" | "answered" | "expired"; answer: string | null }>("GET", `ask-owner/${id}?wait=${Math.min(left, 25)}`);
      if (s.state === "answered" && s.answer) {
        ASKS.delete(id);
        const opened = openSealedJson<{ text: string }>(pair, s.answer, `sigil:tg-ask:${id}`);
        return { state: "answered", id, text: String(opened.text ?? "") };
      }
      if (s.state === "expired") {
        ASKS.delete(id);
        return { state: "expired", id, text: null };
      }
      if (Date.now() >= until) return { state: "waiting", id, text: null };
      if (this.opts.pollMs) await new Promise((r) => setTimeout(r, this.opts.pollMs));
    }
  }
}

// ---------------------------------------------------------------- the owner's node

interface Pending {
  items: { id: string; kind: ItemPayload["kind"]; box: string; chat: string | null; createdAt: string }[];
  threads: Record<string, { id: string; kind: string; box: string; chat: string | null; createdAt: string }[]>;
  aloneToday: number;
  frozen: boolean;
}

export interface NodeReport {
  id: string;
  kind: string;
  result: ItemResult["kind"];
}

export class TelegramNode {
  private pair: BoxKeyPair | null = null;
  private settings: TelegramSettings = cleanTelegram({});
  private voice: VoiceProfile = emptyVoice();
  private learned: string[] = [];
  private dirty = false;
  private readonly self: SelfAgent;

  constructor(
    private readonly reader: VaultReader,
    private readonly opts: { model?: ModelCaller | null; fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response> } = {},
  ) {
    this.self = new SelfAgent(reader, opts.fetch ? { fetch: opts.fetch } : {});
  }

  /** Opens the node's config: the Telegram key and the settings, wrapped for this app's key alone, and what the node kept last time. */
  async open(): Promise<void> {
    const r = await this.reader.request<{ config: string | null; state: string | null }>("GET", "telegram");
    if (!r.config) throw new Error("This app is not set up as your Telegram node. Set it up in your vault, under Telegram, Your own node.");
    const config = await openNodeConfig(this.reader.appSecret, this.reader.appId, r.config);
    this.pair = nodeTelegramPair(config);
    this.settings = cleanTelegram(config.settings);
    if (r.state) {
      try {
        const st = await openNodeState(this.reader.appSecret, this.reader.appId, r.state);
        this.settings = cleanTelegram({ ...this.settings, promiseList: (st.settings as TelegramSettings | undefined)?.promiseList ?? this.settings.promiseList });
        this.learned = Array.isArray(st.lessons) ? st.lessons.slice(-40) : [];
      } catch {
        // A state from another key is left as it is.
      }
    }
  }

  private async model(): Promise<{ model: ModelCaller | null; name: string; folders: Set<string> }> {
    if (this.opts.model !== undefined) return { model: this.opts.model, name: "the owner", folders: new Set() };
    try {
      const s = await this.self.open();
      return { model: s.model, name: s.rules.name || "the owner", folders: new Set(s.rules.folderIds) };
    } catch {
      return { model: null, name: "the owner", folders: new Set() };
    }
  }

  /** The memories a piece of work needs: the chats, "How I write", and what the search finds for it. */
  private async memories(query: string, opts: { chats: boolean; limit: number; folders?: Set<string>; searchChats?: boolean }): Promise<TgMemory[]> {
    const heads = await this.reader.heads();
    const style = heads.filter((h) => h.folder.toLowerCase() === STYLE_FOLDER.toLowerCase());
    const chats = opts.chats ? heads.filter((h) => !!chatInfo(h)).slice(-120) : [];
    // Facts come from the folders the self may use (for drafts to others) or from everything this node may read (for the owner's own questions).
    const pool = heads.filter((h) => (!opts.folders?.size || opts.folders.has(h.folderId)) && (opts.searchChats || !chatInfo(h)) && h.folder.toLowerCase() !== STYLE_FOLDER.toLowerCase());
    const ranked = query.trim() && pool.length ? await this.reader.rank(pool, query, opts.limit) : [];
    const want = new Map<string, HeadInfo>([...style, ...chats, ...ranked].map((h) => [h.id, h]));
    if (!want.size) return [];
    const { memories } = await this.reader.read([...want.keys()]);
    return memories.map((m) => {
      const h = want.get(m.id)!;
      return { id: m.id, folderId: h.folderId, folder: m.folder, title: m.title, tags: m.tags, body: m.body, editedAt: m.editedAt, createdAt: m.createdAt, source: { kind: h.source.kind }, chat: chatInfo(h), ...(m.cleared ? { cleared: m.cleared } : {}) };
    });
  }

  private brain(memories: TgMemory[], m: { model: ModelCaller | null; name: string }): Brain {
    const notes = memories.filter((x) => x.folder.toLowerCase() === STYLE_FOLDER.toLowerCase());
    const voiceNote = notes.find((x) => x.title === VOICE_NOTE_TITLE);
    const voice = voiceNote ? (parseVoiceNote(voiceNote.body) ?? this.voice) : this.voice;
    return {
      name: m.name,
      settings: this.settings,
      limits: { neverTouch: [] },
      voice: this.voice.messages ? mergeVoice(voice, this.voice) : voice,
      lessons: [...styleHints(notes.filter((x) => x.title !== VOICE_NOTE_TITLE).map((x) => ({ body: x.body, editedAt: x.editedAt }))).notes, ...this.learned],
      model: m.model,
      memories,
    };
  }

  private open_<T extends ItemPayload>(item: { id: string; box: string }): T | null {
    try {
      return openItem<T>(this.pair!, item.id, item.box);
    } catch {
      return null;
    }
  }

  private thread(items: Pending["threads"][string]): ChatLine[] {
    const out: ChatLine[] = [];
    for (const i of items) {
      const p = this.open_<ItemPayload>(i);
      if (p?.kind === "dm") out.push({ from: p.from.name, text: p.text, at: p.at });
      if (p?.kind === "mine") out.push({ from: "me", text: p.text, at: p.at });
    }
    return out;
  }

  private async group(chat: string, kind: "group" | "gmem") {
    const r = await this.reader.request<{ items: { id: string; box: string }[] }>("GET", `telegram/group/${encodeURIComponent(chat)}${kind === "gmem" ? "?kind=gmem" : ""}`);
    const lines: { from: string; text: string; at: string; forMe: boolean }[] = [];
    for (const i of r.items) {
      const g = this.open_<Extract<ItemPayload, { kind: "group" | "gmem" }>>(i);
      if (g) lines.push({ from: g.from.name, text: g.text, at: g.at, forMe: g.forMe });
    }
    return { lines: lines.sort((a, b) => (a.at < b.at ? -1 : 1)), ids: r.items.map((i) => i.id) };
  }

  /** One item, worked on here. */
  async work(item: Pending["items"][number], thread: ChatLine[], aloneToday: number): Promise<ItemResult> {
    const p = this.open_<ItemPayload>(item);
    if (!p) return { kind: "none" };
    const m = await this.model();
    switch (p.kind) {
      case "dm": {
        if (!this.settings.drafts) return { kind: "notice", text: `New message from ${p.from.name}. Drafts are off; open your vault to reply.` };
        const memories = await this.memories(p.text, { chats: true, limit: 4, folders: m.folders.size ? m.folders : new Set(["none"]) });
        return draftDm(this.brain(memories, m), p, { recent: thread, aloneToday });
      }
      case "mine": {
        if (this.settings.learn) {
          this.voice = mergeVoice(this.voice, voiceFrom([p.text]));
          this.dirty = true;
        }
        if (this.settings.promises) {
          const list = this.settings.promiseList.map((x) => (x.state === "open" && x.chat === (item.chat ?? p.to.id) && keeps(x, p.text) ? { ...x, state: "done" as const } : x));
          const found = findPromises(p.text, { to: p.to.name || "someone", chat: item.chat ?? p.to.id, at: p.at });
          this.settings = { ...this.settings, promiseList: [...list, ...found].slice(-200) };
          if (found.length || list.some((x, i) => x.state !== this.settings.promiseList[i]?.state)) this.dirty = true;
        }
        return { kind: "none" };
      }
      case "ask":
      case "inline": {
        const q = p.kind === "ask" ? p.question : p.query;
        return answerQuestion(this.brain(await this.memories(q, { chats: false, limit: 10, searchChats: true }), m), q);
      }
      case "check":
        return checkResult(this.brain(await this.memories(p.text, { chats: false, limit: 12 }), m), p.text);
      case "catchup": {
        const g = await this.group(item.chat ?? "", "group");
        const r = await catchUp(this.brain([], m), p.chat, g.lines);
        await this.reader.request("POST", "telegram/items/delete", { ids: g.ids });
        return r;
      }
      case "edit": {
        const lines = await lessonFromEdit({ model: m.model }, p);
        if (lines.length) {
          this.learned = [...this.learned, ...lines].slice(-40);
          this.dirty = true;
          await this.reader.propose({ title: `From an edit to a Telegram reply, ${new Date().toISOString().slice(0, 10)}`, body: lines.join("\n"), tags: ["style", "telegram"], folder: STYLE_FOLDER }).catch(() => undefined);
        }
        return { kind: "none" };
      }
      case "routine": {
        const r = this.settings.routines.find((x) => x.id === p.routineId);
        if (!r) return { kind: "none" };
        if (r.action.kind === "catchup") return { kind: "notice", text: `Your routine to catch you up on ${r.action.group} runs in your vault; open it there.` };
        return runRoutine(this.brain(await this.memories(r.action.kind === "ask" ? r.action.question : "", { chats: false, limit: 10 }), m), r);
      }
      case "reminder": {
        const pr = this.settings.promiseList.find((x) => x.id === p.promiseId);
        if (!pr || pr.state !== "open") return { kind: "none" };
        this.settings = { ...this.settings, promiseList: this.settings.promiseList.map((x) => (x.id === pr.id ? { ...x, remindedAt: new Date().toISOString() } : x)) };
        this.dirty = true;
        return { kind: "notice", text: `A promise is due. ${promiseLine(pr)}.\nYou said: "${pr.said}"` };
      }
      default:
        return { kind: "none" };
    }
  }

  /** What the node keeps, sealed under its own key, and the promises' due times for the bot's reminders. */
  async save(): Promise<void> {
    if (!this.dirty) return;
    const state = await sealNodeState(this.reader.appSecret, this.reader.appId, { v: 1, settings: { promiseList: this.settings.promiseList }, voice: this.voice, lessons: this.learned, at: new Date().toISOString() });
    await this.reader.request("PUT", "telegram/state", { state, reminders: this.settings.promiseList.filter((x) => x.state === "open" && !x.remindedAt).map((x) => ({ id: x.id, dueAt: x.dueAt })) });
    this.dirty = false;
  }

  /** One pass: whatever waits, worked on and answered. With waitSeconds, it waits on the server for new work first. */
  async once(waitSeconds = 0): Promise<NodeReport[]> {
    if (!this.pair) await this.open();
    const pending = await this.reader.request<Pending>("GET", `telegram/pending${waitSeconds ? `?wait=${waitSeconds}` : ""}`);
    if (pending.frozen) return [];
    const out: NodeReport[] = [];
    for (const item of pending.items) {
      const thread = item.chat ? this.thread(pending.threads[item.chat] ?? []) : [];
      let result: ItemResult;
      try {
        result = await this.work(item, thread, pending.aloneToday);
      } catch (err) {
        result = { kind: "notice", text: `Your node could not work on this: ${(err as Error).message.slice(0, 200)}` };
      }
      try {
        await this.reader.request("POST", `telegram/items/${item.id}/result`, { result });
        out.push({ id: item.id, kind: item.kind, result: result.kind });
      } catch {
        // Taken by the owner's open vault first, or gone.
      }
    }
    await this.save();
    return out;
  }

  /** Runs until stopped: long polls, so the node answers within a second or two. */
  async run(opts: { signal: AbortSignal; onReport?: (r: NodeReport[]) => void; onError?: (err: Error) => void }): Promise<void> {
    let backoff = 1000;
    while (!opts.signal.aborted) {
      try {
        const r = await this.once(20);
        if (r.length) opts.onReport?.(r);
        backoff = 1000;
      } catch (err) {
        opts.onError?.(err as Error);
        await new Promise((res) => setTimeout(res, backoff));
        backoff = Math.min(backoff * 2, 60_000);
      }
    }
  }
}

