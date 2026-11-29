// Telegram, on the owner's device: linking the bot, the Telegram key, the
// owner's Telegram settings (kept encrypted), and the work an open vault does on
// what the bot sealed: drafts in the owner's voice, answers from the whole
// vault, catch-ups, lessons from edits, promises and routines. The same work is
// done by the owner's own node (connector/src/telegram.ts) with the same code
// from @sigil/core; whichever is online takes it, the node first.
//
// In Sealed mode an open vault does not post answers or drafts to the chat on
// its own: they are made when the owner opens the item in the vault or the
// Mini App, and shown there.

import {
  cleanTelegram,
  createTelegramKey,
  draftDm,
  answerQuestion,
  catchUp,
  checkResult,
  emptyVoice,
  findPromises,
  keeps,
  lessonFromEdit,
  mergeVoice,
  openItem,
  openSetting,
  openTelegramKey,
  parseVoiceNote,
  promiseLine,
  routineTimings,
  runRoutine,
  sealSetting,
  sealNodeConfig,
  telegramSecretText,
  voiceFrom,
  voiceNoteBody,
  VOICE_NOTE_TITLE,
  STYLE_FOLDER,
  styleHints,
  sha256Hex,
  parseTelegramExport,
  type BoxKeyPair,
  type Brain,
  type ChatLine,
  type DmPayload,
  type ItemKind,
  type ItemPayload,
  type ItemResult,
  type ModelCaller,
  type TelegramSettings,
  type TgMemory,
  type VoiceProfile,
  type GroupPayload,
  type EditPayload,
  formatVaultCode,
  chatInfo,
  nudgeFor,
  type Memory,
} from "@sigil/core";
import type { Api } from "./api";
import { addFolder, createMemory, updateMemory, type Unlocked, type VaultData } from "./ops";
import { askPool } from "./askOps";
import { protectedFolderIds } from "./protectOps";
import { lessons, styleFolder } from "./workOps";
import { addStory } from "./memoryOps";
import { inviteSelf, acceptMeet } from "./meetOps";

export type Mode = "sealed" | "phone" | "node";

export interface TelegramLink {
  mode: Mode;
  modeName: string;
  linkedAt: string;
  publicKey: string | null;
  wrappedSecret: string | null;
  node: { appId: string; seenAt: string | null; online: boolean; state: string | null } | null;
  alerts: boolean;
  sealPosts: boolean;
  liveLog: boolean;
  checkins: boolean;
  emergencySent: boolean;
  routines: unknown[];
  business: { id: string; canReply: boolean; enabled: boolean; updatedAt: string }[];
  catchup: { chat: string; title: string; since: string }[];
  gmem: { chat: string; state: string; agreed: number; members: number }[];
  apps: { appId: string; asks: boolean; label: string | null; usual: number }[];
  requests: { id: string; kind: string; box: string | null; state: string; peer: string | null; ref: string | null; role: "from" | "to" }[];
  aloneToday: number;
}

export interface TelegramState {
  enabled: boolean;
  missing: string[];
  username: string | null;
  miniApp: string;
  tier: "none" | "bearer" | "keeper" | "warden";
  limits: { routines: number; askers: number; groupMemory: boolean };
  frozenAt: string | null;
  link: TelegramLink | null;
}

export async function loadTelegram(api: Api): Promise<TelegramState> {
  return api.get<TelegramState>("telegram");
}

export async function linkCode(api: Api): Promise<{ code: string; link: string; expiresAt: string }> {
  return api.post("telegram/link-code");
}

export async function linkFromMiniApp(api: Api, initData: string): Promise<TelegramState> {
  return api.post("telegram/link-miniapp", { initData });
}

export async function unlink(api: Api): Promise<void> {
  await api.del("telegram");
}

export async function setPrefs(api: Api, prefs: Partial<{ mode: Mode; alerts: boolean; sealPosts: boolean; liveLog: boolean; checkins: boolean }>): Promise<TelegramState> {
  return api.put("telegram/prefs", prefs);
}

export async function unfreeze(api: Api): Promise<TelegramState> {
  return api.post("telegram/unfreeze");
}

export async function lockdownNow(api: Api): Promise<{ apps: number; links: number; sessions: number; at: string }> {
  return api.post("telegram/lockdown");
}

/** The Telegram key: opened here, or made here once and sent to the server with its private half under the vault key. */
export async function telegramKey(api: Api, vault: Unlocked, state: TelegramState): Promise<BoxKeyPair> {
  const l = state.link;
  if (!l) throw new Error("Link Telegram first.");
  if (l.publicKey && l.wrappedSecret) return openTelegramKey(vault.key, { publicKey: l.publicKey, wrappedSecret: l.wrappedSecret });
  const { stored, pair } = await createTelegramKey(vault.key);
  await api.put("telegram/key", stored);
  l.publicKey = stored.publicKey;
  l.wrappedSecret = stored.wrappedSecret;
  return pair;
}

// ---------------------------------------------------------------- settings

export async function openTelegramSettings(vault: Unlocked, envelope: string | undefined): Promise<TelegramSettings> {
  if (!envelope) return cleanTelegram({});
  return cleanTelegram(await openSetting<unknown>(vault.key, "telegram", envelope));
}

/** Saves the settings, tells the bot when each routine runs (and nothing of what it says), and the promises' due times. */
export async function saveTelegramSettings(api: Api, vault: Unlocked, settings: TelegramSettings): Promise<TelegramSettings> {
  const clean = cleanTelegram(settings);
  await api.put("settings/telegram", { value: await sealSetting(vault.key, "telegram", clean) });
  await api.put("telegram/routines", { timings: routineTimings(clean) });
  await api.put("telegram/reminders", { reminders: clean.promiseList.filter((p) => p.state === "open" && !p.remindedAt).map((p) => ({ id: p.id, dueAt: p.dueAt })) });
  return clean;
}

// ---------------------------------------------------------------- the owner's memory, as the work reads it

/** The voice note in "How I write", if there is one. */
export function voiceNote(data: Pick<VaultData, "folders" | "memories">): Memory | null {
  return lessons(data).find((m) => m.title === VOICE_NOTE_TITLE) ?? null;
}

export function voiceOf(data: Pick<VaultData, "folders" | "memories">): VoiceProfile {
  const note = voiceNote(data);
  return (note && parseVoiceNote(note.body)) || emptyVoice();
}

/** Everything the work may read: the vault's own folders and accepted shares, without protected folders (those need a fresh yes). */
export function telegramPool(data: VaultData): TgMemory[] {
  const guarded = protectedFolderIds(data);
  const own = new Map(data.memories.map((m) => [m.id, m]));
  return askPool(data)
    .filter((m) => !guarded.has(m.folderId))
    .map((m) => {
      const full = own.get(m.id);
      return { ...m, chat: full ? chatInfo(full) : null };
    });
}

export interface BrainDeps {
  model: ModelCaller | null;
  embedQuery?: (q: string) => Promise<Float32Array | null>;
  vectors?: Map<string, Float32Array>;
  now?: number;
}

export function brainFor(data: VaultData, settings: TelegramSettings, deps: BrainDeps, use: "answer" | "draft" = "answer"): Brain {
  const all = telegramPool(data);
  const style = styleFolder(data);
  const selfFolders = new Set(data.self?.folderIds ?? []);
  // Drafts to other people read only the chats, "How I write" and the folders the owner gave the AI self; answers to the owner read the whole vault.
  const memories = use === "draft" ? all.filter((m) => m.source?.kind === "telegram" || m.folderId === style?.id || selfFolders.has(m.folderId)) : all;
  const notes = lessons(data).filter((m) => m.title !== VOICE_NOTE_TITLE);
  return {
    name: data.self?.name?.trim() || "the owner",
    settings,
    limits: data.limits,
    voice: voiceOf(data),
    lessons: styleHints(notes).notes,
    model: deps.model,
    memories,
    immune: data.immune,
    embedQuery: deps.embedQuery,
    vectors: deps.vectors,
    now: deps.now,
  };
}

// ---------------------------------------------------------------- the work

export interface Pending {
  /** How many wait in the inbox now. */
  inbox?: number;
  items: { id: string; kind: ItemKind; box: string; chat: string | null; createdAt: string }[];
  threads: Record<string, { id: string; kind: ItemKind; box: string; chat: string | null; createdAt: string }[]>;
  aloneToday: number;
}

function open<T extends ItemPayload>(pair: BoxKeyPair, item: { id: string; box: string }): T | null {
  try {
    return openItem<T>(pair, item.id, item.box);
  } catch {
    return null;
  }
}

/** The recent conversation with one contact, from the items the bot kept sealed, oldest first. */
export function threadLines(pair: BoxKeyPair, items: Pending["threads"][string]): ChatLine[] {
  const out: ChatLine[] = [];
  for (const i of items) {
    const p = open<ItemPayload>(pair, i);
    if (p?.kind === "dm") out.push({ from: p.from.name, text: p.text, at: p.at });
    if (p?.kind === "mine") out.push({ from: "me", text: p.text, at: p.at });
  }
  return out;
}

export interface WorkContext {
  api: Api;
  vault: Unlocked;
  data: VaultData;
  state: TelegramState;
  settings: TelegramSettings;
  deps: BrainDeps;
  pair: BoxKeyPair;
}

/** What an item becomes, worked on here. The caller posts it (or shows it, in the Mini App). */
export async function workOn(ctx: WorkContext, item: Pending["items"][number], thread: ChatLine[], aloneToday: number): Promise<{ result: ItemResult; settings?: TelegramSettings; payload: ItemPayload | null }> {
  const p = open<ItemPayload>(ctx.pair, item);
  if (!p) return { result: { kind: "none" }, payload: null };
  const settings = ctx.settings;
  switch (p.kind) {
    case "dm": {
      if (!settings.drafts) return { result: { kind: "notice", text: `New message from ${p.from.name}. Drafts are off; open your vault to reply.` }, payload: p };
      return { result: await draftDm(brainFor(ctx.data, settings, ctx.deps, "draft"), p, { recent: thread, aloneToday }), payload: p };
    }
    case "mine":
      return { result: { kind: "none" }, settings: learnFromMine(settings, p, item.chat), payload: p };
    case "ask":
    case "inline":
      return { result: await answerQuestion(brainFor(ctx.data, settings, ctx.deps), p.kind === "ask" ? p.question : p.query), payload: p };
    case "check":
      return { result: checkResult(brainFor(ctx.data, settings, ctx.deps), p.text), payload: p };
    case "catchup": {
      const lines = await groupLines(ctx, item.chat ?? "", "group");
      const r = await catchUp(brainFor(ctx.data, settings, ctx.deps), p.chat, lines.lines);
      await ctx.api.post("telegram/items/delete", { ids: lines.ids });
      return { result: r, payload: p };
    }
    case "edit": {
      await keepLesson(ctx, p);
      return { result: { kind: "none" }, payload: p };
    }
    case "routine": {
      const r = settings.routines.find((x) => x.id === p.routineId);
      if (!r) return { result: { kind: "none" }, payload: p };
      if (r.action.kind === "catchup") {
        const group = ctx.state.link?.catchup.find((g) => g.title.toLowerCase() === (r.action as { group: string }).group.toLowerCase());
        if (!group) return { result: { kind: "notice", text: `Your routine wants to catch you up on ${r.action.group}, but catch-up is not on there. Type /catchup in that group to turn it on.` }, payload: p };
        const lines = await groupLines(ctx, group.chat, "group");
        const out = await catchUp(brainFor(ctx.data, settings, ctx.deps), group.title, lines.lines);
        await ctx.api.post("telegram/items/delete", { ids: lines.ids });
        return { result: out, payload: p };
      }
      return { result: await runRoutine(brainFor(ctx.data, settings, ctx.deps), r), payload: p };
    }
    case "reminder": {
      const promise = settings.promiseList.find((x) => x.id === p.promiseId);
      if (!promise || promise.state !== "open") return { result: { kind: "none" }, payload: p };
      const next = { ...settings, promiseList: settings.promiseList.map((x) => (x.id === promise.id ? { ...x, remindedAt: new Date().toISOString() } : x)) };
      return { result: { kind: "notice", text: `A promise is due. ${promiseLine(promise)}.\nYou said: "${promise.said}"` }, settings: next, payload: p };
    }
    default:
      return { result: { kind: "none" }, payload: p };
  }
}

/** The owner's own message: their voice grows by it, and their promises are read from it. */
export function learnFromMine(settings: TelegramSettings, p: Extract<ItemPayload, { kind: "mine" }>, chat: string | null): TelegramSettings {
  if (!settings.promises) return settings;
  const chatKey = chat ?? p.to.id;
  const list = settings.promiseList.map((x) => (x.state === "open" && x.chat === chatKey && keeps(x, p.text) ? { ...x, state: "done" as const } : x));
  const found = findPromises(p.text, { to: p.to.name || "someone", chat: chatKey, at: p.at });
  return { ...settings, promiseList: [...list, ...found].slice(-200) };
}

async function groupLines(ctx: WorkContext, chat: string, kind: "group" | "gmem"): Promise<{ lines: { from: string; text: string; at: string; forMe: boolean }[]; ids: string[] }> {
  if (!chat) return { lines: [], ids: [] };
  const r = await ctx.api.get<{ items: { id: string; box: string }[] }>(`telegram/group/${encodeURIComponent(chat)}${kind === "gmem" ? "?kind=gmem" : ""}`);
  const lines: { from: string; text: string; at: string; forMe: boolean }[] = [];
  for (const i of r.items) {
    const g = open<GroupPayload>(ctx.pair, i);
    if (g && (g.kind === "group" || g.kind === "gmem")) lines.push({ from: g.from.name, text: g.text, at: g.at, forMe: g.forMe });
  }
  lines.sort((a, b) => (a.at < b.at ? -1 : 1));
  return { lines, ids: r.items.map((i) => i.id) };
}

export async function keepLesson(ctx: WorkContext, edit: EditPayload): Promise<Memory | null> {
  if (!ctx.settings.learn) return null;
  const lines = await lessonFromEdit({ model: ctx.data.work.learnWithModel ? ctx.deps.model : null }, edit, ctx.data.work.learnWithModel);
  if (!lines.length) return null;
  let folder = styleFolder(ctx.data);
  if (!folder) {
    folder = await addFolder(ctx.api, ctx.vault, STYLE_FOLDER);
    ctx.data = { ...ctx.data, folders: [...ctx.data.folders, folder] };
  }
  const memory = await createMemory(ctx.api, folder, { title: `From an edit to a Telegram reply, ${new Date().toISOString().slice(0, 10)}`, body: lines.join("\n"), tags: ["style", "telegram"], source: { kind: "style" } });
  ctx.data = { ...ctx.data, memories: [memory, ...ctx.data.memories] };
  return memory;
}

/** Keeps the owner's voice note up to date with what they just sent. */
export async function growVoice(ctx: Pick<WorkContext, "api" | "vault" | "data">, texts: string[]): Promise<VaultData> {
  if (!texts.length) return ctx.data;
  const note = voiceNote(ctx.data);
  const voice = note ? mergeVoice(parseVoiceNote(note.body) ?? emptyVoice(), voiceFrom(texts)) : voiceFrom(texts);
  const body = voiceNoteBody(voice, "your messages on Telegram");
  if (note) {
    const m = await updateMemory(ctx.api, ctx.data.folders, note, { body });
    return { ...ctx.data, memories: ctx.data.memories.map((x) => (x.id === m.id ? m : x)) };
  }
  let folder = styleFolder(ctx.data);
  let data = ctx.data;
  if (!folder) {
    folder = await addFolder(ctx.api, ctx.vault, STYLE_FOLDER);
    data = { ...data, folders: [...data.folders, folder] };
  }
  const m = await createMemory(ctx.api, folder, { title: VOICE_NOTE_TITLE, body, tags: ["style", "telegram"], source: { kind: "style" } });
  return { ...data, memories: [m, ...data.memories] };
}

/** Kinds an open vault takes on its own in each mode. In Sealed mode it posts nothing: answers and drafts are made when the owner opens them. */
export function takesOnItsOwn(mode: Mode, kind: ItemKind): boolean {
  if (kind === "mine" || kind === "edit") return true;
  return mode !== "sealed";
}

export interface OnceResult {
  done: number;
  /** How many wait in the inbox, as the server counts them. */
  inbox: number | null;
  data: VaultData;
  settings: TelegramSettings;
}

/** One pass of the open vault's work: everything waiting that this mode lets it take, worked on here and posted. */
export async function telegramOnce(api: Api, vault: Unlocked, data: VaultData, state: TelegramState, deps: BrainDeps): Promise<OnceResult> {
  if (!state.link || state.frozenAt) return { done: 0, inbox: null, data, settings: data.telegram };
  const pair = await telegramKey(api, vault, state);
  const pending = await api.get<Pending>("telegram/pending");
  const ctx: WorkContext = { api, vault, data, state, settings: data.telegram, deps, pair };
  let done = 0;
  let changed = false;
  const mine: string[] = [];
  for (const item of pending.items) {
    if (!takesOnItsOwn(state.link.mode, item.kind)) continue;
    const thread = item.chat ? threadLines(pair, pending.threads[item.chat] ?? []) : [];
    const out = await workOn(ctx, item, thread, pending.aloneToday);
    if (out.settings) {
      ctx.settings = out.settings;
      changed = true;
    }
    if (out.payload?.kind === "mine" && ctx.settings.learn) mine.push(out.payload.text);
    try {
      await api.post(`telegram/items/${item.id}/result`, { result: out.result });
      done++;
    } catch {
      // Answered by another device first, or the item went: the next pass goes on.
    }
  }
  if (mine.length) ctx.data = await growVoice(ctx, mine);
  await groupMemoryOnce(ctx);
  if (state.link.mode !== "sealed" && ctx.settings.nudges && Date.now() - lastNudgeCheck > NUDGE_EVERY_MS) {
    lastNudgeCheck = Date.now();
    const before = ctx.settings.nudged.length;
    await nudgesOnce(ctx);
    if (ctx.settings.nudged.length !== before) changed = true;
  }
  await requestsOnce(ctx);
  if (changed) ctx.settings = await saveTelegramSettings(api, vault, ctx.settings);
  return { done, inbox: pending.inbox ?? null, data: { ...ctx.data, telegram: ctx.settings }, settings: ctx.settings };
}

// ---------------------------------------------------------------- follow-ups

const NUDGE_EVERY_MS = 15 * 60_000;
let lastNudgeCheck = 0;

/** Tests check for follow-ups at once. */
export function checkNudgesNow(): void {
  lastNudgeCheck = 0;
}

/** Questions waiting too long in the owner's chats, on either side: each is suggested once, with a draft. */
export async function nudgesOnce(ctx: WorkContext, now = Date.now()): Promise<number> {
  const r = await ctx.api.get<{ threads: Record<string, { id: string; kind: ItemKind; box: string; createdAt: string }[]> }>("telegram/threads");
  let n = 0;
  for (const [chat, items] of Object.entries(r.threads)) {
    const lines: { mine: boolean; text: string; at: string }[] = [];
    let contact: DmPayload["from"] | null = null;
    for (const i of items) {
      const p = open<ItemPayload>(ctx.pair, i);
      if (p?.kind === "dm") {
        contact = p.from;
        lines.push({ mine: false, text: p.text, at: p.at });
      } else if (p?.kind === "mine") lines.push({ mine: true, text: p.text, at: p.at });
    }
    if (!contact || !lines.length) continue;
    const recent = lines.map((l) => ({ from: l.mine ? "me" : contact!.name, text: l.text, at: l.at }));
    const nudge = await nudgeFor({ ...brainFor(ctx.data, ctx.settings, ctx.deps, "draft"), now }, contact, lines, recent);
    if (!nudge || ctx.settings.nudged.includes(nudge.key)) continue;
    await ctx.api.post("telegram/nudge", { chat, text: nudge.text, draft: nudge.draft, to: contact.name });
    ctx.settings = { ...ctx.settings, nudged: [...ctx.settings.nudged, nudge.key].slice(-500) };
    n++;
  }
  return n;
}

// ---------------------------------------------------------------- a group's shared memory

/** Each day of a group's kept messages becomes one story in the shared memory the owner picked for it. */
async function groupMemoryOnce(ctx: WorkContext): Promise<void> {
  const map = ctx.settings.groupSpaces;
  for (const g of ctx.state.link?.gmem ?? []) {
    const spaceId = map[g.chat];
    const space = spaceId ? ctx.data.spaces.find((s) => s.id === spaceId && s.folder) : null;
    if (!space) continue;
    const { lines, ids } = await groupLines(ctx, g.chat, "gmem");
    if (!lines.length) continue;
    const byDay = new Map<string, typeof lines>();
    for (const l of lines) {
      const d = l.at.slice(0, 10);
      if (!byDay.has(d)) byDay.set(d, []);
      byDay.get(d)!.push(l);
    }
    for (const [day, list] of byDay) {
      const id = sha256Hex(`sigil-tg-gmem-v1:${g.chat}:${day}:${list[0].at}`).slice(0, 32);
      await addStory(ctx.api, space, { title: `The group on ${day}`, text: list.map((l) => `${l.at.slice(11, 16)} ${l.from}: ${l.text}`).join("\n"), when: day, people: [], tags: ["telegram", "group"] }, id);
    }
    await ctx.api.post("telegram/items/delete", { ids });
  }
}

// ---------------------------------------------------------------- meetings asked for in a chat

async function requestsOnce(ctx: WorkContext): Promise<void> {
  for (const r of ctx.state.link?.requests ?? []) {
    if (r.kind !== "meet") continue;
    if (r.role === "from" && r.state === "agreed" && r.peer) {
      // Read again right before inviting: another device may have started it since the state was read.
      const fresh = await ctx.api.get<{ state: string }>(`telegram/requests/${r.id}`).catch(() => null);
      if (fresh?.state !== "agreed") continue;
      r.state = "started";
      const meetId = await inviteSelf(ctx.api, ctx.vault, {
        code: formatVaultCode(r.peer),
        purpose: "find_time",
        note: "Asked for in a Telegram chat: find a time that works for both of us.",
        label: "From Telegram",
        me: ctx.data.self?.name || "Me",
        folderIds: ctx.data.self?.folderIds ?? [],
        calendar: true,
        turnLimit: 6,
      });
      await ctx.api.post(`telegram/requests/${r.id}/started`, { ref: meetId });
    }
    if (r.role === "to" && r.state === "started" && r.ref) {
      const meet = ctx.data.meets.find((m) => m.id === r.ref && m.role === "invitee" && m.state === "invited");
      if (meet) {
        await acceptMeet(ctx.api, ctx.vault, meet, { label: "From Telegram", me: ctx.data.self?.name || "Me", folderIds: ctx.data.self?.folderIds ?? [], calendar: true }).catch(() => undefined);
        ctx.data = { ...ctx.data, meets: ctx.data.meets.map((x) => (x.id === meet.id ? { ...x, state: "running" as const } : x)) };
      }
    }
  }
}

// ---------------------------------------------------------------- the owner's own node

/** What the vault hands the owner's node: the Telegram key and the settings, under that node's app key only. */
export async function setUpNode(api: Api, vault: Unlocked, data: VaultData, state: TelegramState, app: { id: string; secret: Uint8Array }): Promise<TelegramState> {
  const pair = await telegramKey(api, vault, state);
  const config = await sealNodeConfig(app.secret, app.id, { v: 1, tgSecret: telegramSecretText(pair), tgPublic: state.link!.publicKey!, settings: data.telegram, boxPublic: data.boxPublic ?? "", origin: typeof window !== "undefined" ? window.location.origin : "" });
  return api.put("telegram/node", { appId: app.id, config });
}

// ---------------------------------------------------------------- importing the Telegram export

export interface TelegramImportView {
  drafts: ReturnType<typeof parseTelegramExport>["drafts"];
  voice: VoiceProfile;
  chats: number;
  skipped: number;
  messages: number;
  owner: string;
}

export function readExport(text: string): TelegramImportView {
  const r = parseTelegramExport(text);
  return { drafts: r.drafts, voice: r.voice, chats: r.chats, skipped: r.skipped, messages: r.messages, owner: r.owner.name };
}

/** The voice measured from an export, kept as the note in "How I write" (or folded into the one there). */
export async function keepVoice(api: Api, vault: Unlocked, data: VaultData, voice: VoiceProfile): Promise<VaultData> {
  if (voice.messages === 0) return data;
  const note = voiceNote(data);
  const merged = note ? mergeVoice(parseVoiceNote(note.body) ?? emptyVoice(), voice) : voice;
  const body = voiceNoteBody(merged, "your Telegram export");
  if (note) {
    const m = await updateMemory(api, data.folders, note, { body });
    return { ...data, memories: data.memories.map((x) => (x.id === m.id ? m : x)) };
  }
  let folder = styleFolder(data);
  let next = data;
  if (!folder) {
    folder = await addFolder(api, vault, STYLE_FOLDER);
    next = { ...next, folders: [...next.folders, folder] };
  }
  const m = await createMemory(api, folder, { title: VOICE_NOTE_TITLE, body, tags: ["style", "telegram"], source: { kind: "style" } });
  return { ...next, memories: [m, ...next.memories] };
}

export type { DmPayload };
