// The Bot API, called from this server only. Every call goes through one
// queue: at most 25 a second in all and one a second per group chat (inside
// Telegram's own limits), a 429 waits the seconds Telegram asks for and tries
// again, and a network error or a 5xx tries again after a short, growing wait.
// A 4xx other than 429 is not tried again: it would fail the same way.
//
// Nothing is logged with its content: errors say the method and Telegram's
// code, never the text that was sent.

import { tgConfig } from "./config";

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export class TelegramError extends Error {
  constructor(
    public method: string,
    public status: number,
    public description: string,
    public retryAfter: number | null = null,
  ) {
    super(`Telegram ${method} failed (${status}): ${description}`);
    this.name = "TelegramError";
  }
}

let fetcher: Fetch = (i, init) => fetch(i, init);
let pacing = true;
let sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Tests answer the Bot API themselves, without pacing or waiting. */
export function setBotFetch(f: Fetch | null, opts: { pacing?: boolean; sleep?: (ms: number) => Promise<void> } = {}): void {
  fetcher = f ?? ((i, init) => fetch(i, init));
  pacing = opts.pacing ?? f === null;
  sleep = opts.sleep ?? (f === null ? (ms) => new Promise<void>((r) => setTimeout(r, ms)) : () => Promise.resolve());
}

const GLOBAL_GAP_MS = 40;
const GROUP_GAP_MS = 1000;
let lastGlobal = 0;
const lastPerChat = new Map<string, number>();
let chain: Promise<unknown> = Promise.resolve();

async function paced<T>(chat: string | null, run: () => Promise<T>): Promise<T> {
  if (!pacing) return run();
  const turn = chain.then(async () => {
    const now = Date.now();
    let wait = Math.max(0, lastGlobal + GLOBAL_GAP_MS - now);
    if (chat && chat.startsWith("-")) wait = Math.max(wait, (lastPerChat.get(chat) ?? 0) + GROUP_GAP_MS - now);
    if (wait > 0) await sleep(wait);
    lastGlobal = Date.now();
    if (chat) lastPerChat.set(chat, lastGlobal);
    if (lastPerChat.size > 5000) lastPerChat.clear();
  });
  chain = turn.catch(() => undefined);
  await turn;
  return run();
}

const MAX_TRIES = 4;

/** One Bot API call, with the retries above. Returns Telegram's result. */
export async function botCall<T = unknown>(method: string, params: Record<string, unknown> = {}, opts: { tries?: number } = {}): Promise<T> {
  const token = tgConfig.token;
  if (!token) throw new TelegramError(method, 0, "The bot has no token on this node.");
  const url = `${tgConfig.api}/bot${token}/${method}`;
  const chat = params.chat_id != null ? String(params.chat_id) : null;
  const tries = Math.max(1, Math.min(opts.tries ?? MAX_TRIES, MAX_TRIES));
  let last: TelegramError | null = null;
  for (let attempt = 0; attempt < tries; attempt++) {
    let res: Response;
    try {
      res = await paced(chat, () => fetcher(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(params) }));
    } catch {
      last = new TelegramError(method, 0, "Telegram could not be reached.");
      await sleep(500 * 2 ** attempt);
      continue;
    }
    let body: { ok?: boolean; result?: T; description?: string; error_code?: number; parameters?: { retry_after?: number } } = {};
    try {
      body = (await res.json()) as typeof body;
    } catch {
      body = {};
    }
    if (res.ok && body.ok) return body.result as T;
    const status = body.error_code ?? res.status;
    const retryAfter = body.parameters?.retry_after ?? null;
    last = new TelegramError(method, status, String(body.description ?? "no description").slice(0, 200), retryAfter);
    if (status === 429) {
      await sleep(Math.min(Math.max(retryAfter ?? 1, 1), 30) * 1000);
      continue;
    }
    if (status >= 500) {
      await sleep(500 * 2 ** attempt);
      continue;
    }
    break;
  }
  throw last ?? new TelegramError(method, 0, "unknown");
}

/** A call with a file in it (a photo the vault made), sent as a form. Tried once more on a 429 or 5xx. */
export async function botForm<T = unknown>(method: string, form: FormData): Promise<T> {
  const token = tgConfig.token;
  if (!token) throw new TelegramError(method, 0, "The bot has no token on this node.");
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetcher(`${tgConfig.api}/bot${token}/${method}`, { method: "POST", body: form }).catch(() => null);
    const body = res ? ((await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; error_code?: number; description?: string; parameters?: { retry_after?: number } }) : {};
    if (res?.ok && body.ok) return body.result as T;
    const status = body.error_code ?? res?.status ?? 0;
    if (status === 429 || status >= 500 || status === 0) {
      await sleep(Math.min(Math.max(body.parameters?.retry_after ?? 1, 1), 30) * 1000);
      continue;
    }
    throw new TelegramError(method, status, String(body.description ?? "no description").slice(0, 200));
  }
  throw new TelegramError(method, 0, "Telegram could not be reached.");
}

/** A file the bot received (a voice note, a photo), at most maxBytes long. */
export async function botDownload(fileId: string, maxBytes: number): Promise<{ bytes: Uint8Array; path: string }> {
  const file = await botCall<{ file_path?: string; file_size?: number }>("getFile", { file_id: fileId });
  if (!file.file_path) throw new TelegramError("getFile", 400, "Telegram gave no path for this file.");
  if (file.file_size && file.file_size > maxBytes) throw new TelegramError("getFile", 413, "This file is too large to keep.");
  const res = await fetcher(`${tgConfig.api}/file/bot${tgConfig.token}/${file.file_path}`);
  if (!res.ok) throw new TelegramError("download", res.status, "The file could not be fetched.");
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > maxBytes) throw new TelegramError("download", 413, "This file is too large to keep.");
  return { bytes, path: file.file_path };
}

/** Sends a call and never throws: what goes wrong is written to the server's log by method and code only. */
export async function botTry<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T | null> {
  try {
    return await botCall<T>(method, params);
  } catch (err) {
    const e = err as TelegramError;
    console.error(`[sigil] telegram ${method} failed: ${e.status ?? ""} ${e.description ?? e.message}`);
    return null;
  }
}
