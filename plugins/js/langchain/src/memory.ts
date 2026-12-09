// What the framework plugins share: the three tools a model is given
// (remember, recall, forget) as plain functions that return text, and the
// context block put in front of a prompt. The same as sigil_memory.agent in the
// Python SDK, word for word where a model reads it.
//
// Every plugin keeps a copy of this file as src/memory.ts, so each package
// stands alone. This one is the original: change it here and copy it over (the
// tests fail while a copy differs).
//
// The words of a vault's own error messages are never handed to a model: each
// error code maps to a fixed sentence here.

import { formatContext, type FullMemory, type SigilClient } from "sigil-memory";

/** What the plugins need of a client: a `SigilClient` from sigil-memory, made with an app key. */
export type SigilMemoryClient = Pick<SigilClient, "remember" | "recall" | "forget">;

export interface ToolOptions {
  /** Also give the model a tool to delete what this app saved. On by default. */
  forget?: boolean;
  /** The start of each tool's name. "sigil" by default: sigil_remember, sigil_recall, sigil_forget. */
  prefix?: string;
}

export interface ContextOptions {
  /** How many memories at most. Five by default, twenty at most. */
  limit?: number;
  /** A cap on the length of the block, in characters. 4,000 by default. */
  maxChars?: number;
}

export const REMEMBER_DESCRIPTION =
  "Save one fact about the user to their Sigil vault, so it is there in later conversations. " +
  "Write it as a short, self-contained sentence. The user can see, edit and delete everything saved.";
export const RECALL_DESCRIPTION =
  "Look up what the user's Sigil vault says about something. Use a few key words, not a whole sentence: " +
  "every word must appear in a memory. An empty query gives the newest memories. Results carry ids for forget.";
export const FORGET_DESCRIPTION = "Delete memories this app saved in the user's Sigil vault, by the ids recall gave. Nothing else can be deleted.";

/** What each tool argument means, for the schemas each framework builds. */
export const ARGUMENTS = {
  text: "One fact about the user, as a short self-contained sentence.",
  tags: "A few words to file it under.",
  query: "A few key words. Empty for the newest memories.",
  limit: "How many memories at most, from 1 to 20.",
  ids: "Ids of memories recall returned.",
} as const;

const CODES: Record<string, string> = {
  no_memory: "This app has no memory of its own in the user's vault, so nothing can be saved or deleted.",
  remember_off: "The user does not let this app save memories.",
  forget_off: "The user does not let this app delete memories.",
  recall_off: "The user does not let this app look up memories.",
  read_only: "This app's own memory folder is not available.",
  unauthorized: "The user's vault no longer accepts this app. They may have revoked it.",
  remember_limit: "Too many memories were saved in the last hour. Try again later.",
  network: "The user's vault could not be reached.",
  invalid: "That request was not valid.",
};

/** An error from the Sigil client (a `SigilError`), told apart by its shape so two copies of sigil-memory still agree. */
export function isSigilError(err: unknown): err is Error & { code: string; status: number } {
  return err instanceof Error && err.name === "ClientError" && typeof (err as { code?: unknown }).code === "string";
}

/** A fixed sentence for an error, safe to show a model. */
export function errorText(err: { code: string }): string {
  return CODES[err.code] ?? "The user's vault could not do that.";
}

export function memoryLine(m: Pick<FullMemory, "id" | "title" | "editedAt" | "folder" | "body">): string {
  const body = m.body.split(/\s+/).filter(Boolean).join(" ");
  return `[${m.id}] ${m.title} (${m.editedAt.slice(0, 10)}, ${m.folder}): ${body}`;
}

export function recallText(memories: Pick<FullMemory, "id" | "title" | "editedAt" | "folder" | "body">[]): string {
  return memories.length ? memories.map(memoryLine).join("\n") : "No memories matched.";
}

async function told(run: () => Promise<string>): Promise<string> {
  try {
    return await run();
  } catch (err) {
    if (isSigilError(err)) return errorText(err);
    throw err;
  }
}

export function remember(client: SigilMemoryClient, text: string, tags?: string[] | null): Promise<string> {
  return told(async () => {
    const r = await client.remember(tags?.length ? { text, tags } : { text });
    return `Saved to the user's vault as ${r.id}.`;
  });
}

export function recall(client: SigilMemoryClient, query = "", limit = 5): Promise<string> {
  return told(async () => recallText(await client.recall(query, { limit: clampLimit(limit) })));
}

export function forget(client: SigilMemoryClient, ids: string | string[]): Promise<string> {
  return told(async () => {
    const list = typeof ids === "string" ? [ids] : (ids ?? []).filter((i) => typeof i === "string");
    const out = await client.forget(list);
    const text = `Deleted ${out.deleted.length}.`;
    return out.refused.length ? `${text} Not deleted (not this app's, or not found): ${out.refused.join(", ")}.` : text;
  });
}

function clampLimit(limit: number | undefined): number {
  const n = Math.floor(Number(limit ?? 5));
  return Number.isFinite(n) ? Math.min(Math.max(n, 1), 20) : 5;
}

/**
 * The memories that match a prompt, or the newest when none do. Every word of
 * a query must appear in a memory, so a long prompt rarely matches whole; then
 * the newest stand in.
 */
export async function relevant(client: SigilMemoryClient, query: string, limit = 5): Promise<FullMemory[]> {
  const found = await client.recall(query, { limit: clampLimit(limit) });
  return found.length || !query.trim() ? found : client.recall("", { limit: clampLimit(limit) });
}

/** The context block for a prompt. Empty when the vault holds nothing this app may read, or cannot be reached. */
export async function context(client: SigilMemoryClient, query: string, opts: ContextOptions = {}): Promise<string> {
  try {
    return formatContext(await relevant(client, query, opts.limit ?? 5), opts.maxChars ?? 4000);
  } catch (err) {
    if (isSigilError(err)) return "";
    throw err;
  }
}

/**
 * Looks up the context for each new question once: a model called again and
 * again in one run (after each tool call) asks about the same message, and
 * gets the block from the first look.
 */
export function contextCache(client: SigilMemoryClient, opts: ContextOptions = {}): (query: string) => Promise<string> {
  let last: { query: string; block: Promise<string> } | null = null;
  return (query: string) => {
    if (!last || last.query !== query) {
      const block = context(client, query, opts);
      last = { query, block };
      // A failed look is not kept: the next call tries again.
      block.catch(() => {
        if (last?.block === block) last = null;
      });
    }
    return last.block;
  };
}

/** Instructions with the block after them, or the block alone. */
export function withContext(instructions: string | undefined, block: string): string {
  return instructions?.trim() ? `${instructions}\n\n${block}` : block;
}
