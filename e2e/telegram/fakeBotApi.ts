// A stand-in for Telegram's Bot API, for tests only. It answers the methods the
// Sigil bot calls, records every call, keeps each chat's messages as Telegram
// would show them (the bot's and the person's), serves files, and can be told
// to fail the next calls the way Telegram does (429 with retry_after, 5xx).
// Updates go to the webhook the bot registered, with its secret header, as
// Telegram sends them. Nothing here touches the internet.
//
// In unit tests: new FakeBotApi(token).handle is the bot's fetch.
// In the end-to-end suite: node --experimental-strip-types fakeBotApi.ts --port 3213
// starts it as a server, with control routes under /__fake/.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export interface FakeCall {
  method: string;
  params: Record<string, unknown>;
  at: number;
}

export interface FakeButton {
  text: string;
  data?: string;
  url?: string;
  webApp?: string;
  inline?: string;
}

export interface FakeMessage {
  chat: string;
  id: number;
  from: "bot" | "user" | "owner";
  name: string;
  text: string;
  photo: boolean;
  buttons: FakeButton[][];
  forceReply: boolean;
  replyTo: number | null;
  pinned: boolean;
  deleted: boolean;
  business: string | null;
  /** Telegram's id of the person who wrote it, for a person's message. */
  fromId?: number;
  at: number;
}

type Json = Record<string, unknown>;

export class FakeBotApi {
  calls: FakeCall[] = [];
  chats = new Map<string, FakeMessage[]>();
  files = new Map<string, { path: string; bytes: Uint8Array }>();
  webhook: { url: string; secret: string } | null = null;
  failures: { method: string | null; status: number; retryAfter?: number }[] = [];
  memberCounts = new Map<string, number>();
  private nextId = new Map<string, number>();
  private updateId = 1000;
  readonly bot = { id: 7000001, first_name: "Sigil", username: "SigilTestBot", is_bot: true };

  readonly token: string;

  constructor(token: string) {
    this.token = token;
  }

  reset(): void {
    this.calls = [];
    this.chats.clear();
    this.files.clear();
    this.failures = [];
    this.nextId.clear();
  }

  /** The bot's fetch: answers https://api.telegram.org/bot<token>/<method> and /file/bot<token>/<path>. */
  handle = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const file = /^\/file\/bot([^/]+)\/(.+)$/.exec(url.pathname);
    if (file) {
      if (file[1] !== this.token) return new Response("Unauthorized", { status: 401 });
      const hit = [...this.files.values()].find((f) => f.path === file[2]);
      return hit ? new Response(new Blob([new Uint8Array(hit.bytes)])) : new Response("Not found", { status: 404 });
    }
    const m = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(url.pathname);
    if (!m) return this.reply(404, { ok: false, error_code: 404, description: "Not Found" });
    if (m[1] !== this.token) return this.reply(401, { ok: false, error_code: 401, description: "Unauthorized" });
    const method = m[2];
    let params: Json = {};
    const type = new Headers(init.headers).get("content-type") ?? "";
    if (init.body instanceof FormData) {
      for (const [k, v] of init.body.entries()) params[k] = typeof v === "string" ? v : "[file]";
    } else if (typeof init.body === "string" && type.includes("json")) {
      params = JSON.parse(init.body) as Json;
    } else if (typeof init.body === "string") {
      params = JSON.parse(init.body || "{}") as Json;
    }
    this.calls.push({ method, params, at: Date.now() });
    const fail = this.failures.findIndex((f) => f.method === null || f.method === method);
    if (fail >= 0) {
      const f = this.failures.splice(fail, 1)[0];
      return this.reply(f.status, { ok: false, error_code: f.status, description: f.status === 429 ? `Too Many Requests: retry after ${f.retryAfter ?? 1}` : "Internal Server Error", ...(f.retryAfter ? { parameters: { retry_after: f.retryAfter } } : {}) });
    }
    try {
      return this.reply(200, { ok: true, result: this.answer(method, params) });
    } catch (err) {
      return this.reply(400, { ok: false, error_code: 400, description: `Bad Request: ${(err as Error).message}` });
    }
  };

  private reply(status: number, body: Json): Response {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }

  private store(chat: string, msg: Omit<FakeMessage, "id" | "at" | "chat">): FakeMessage {
    const id = (this.nextId.get(chat) ?? 0) + 1;
    this.nextId.set(chat, id);
    const full: FakeMessage = { ...msg, chat, id, at: Date.now() };
    if (!this.chats.has(chat)) this.chats.set(chat, []);
    this.chats.get(chat)!.push(full);
    return full;
  }

  private find(chat: string, id: number): FakeMessage | undefined {
    return this.chats.get(chat)?.find((x) => x.id === id);
  }

  private buttons(markup: unknown): { rows: FakeButton[][]; force: boolean } {
    const mk = (markup ?? {}) as { inline_keyboard?: Json[][]; force_reply?: boolean };
    return {
      force: mk.force_reply === true,
      rows: (mk.inline_keyboard ?? []).map((row) =>
        row.map((b) => ({
          text: String(b.text),
          ...(b.callback_data ? { data: String(b.callback_data) } : {}),
          ...(b.url ? { url: String(b.url) } : {}),
          ...(b.web_app ? { webApp: String((b.web_app as Json).url) } : {}),
          ...(b.switch_inline_query !== undefined ? { inline: String(b.switch_inline_query) } : {}),
        })),
      ),
    };
  }

  private asTelegram(m: FakeMessage): Json {
    return {
      message_id: m.id,
      date: Math.floor(m.at / 1000),
      chat: { id: Number(m.chat), type: Number(m.chat) < 0 ? "supergroup" : "private" },
      from: m.from === "bot" ? this.bot : { id: Number(m.chat), first_name: m.name, is_bot: false },
      ...(m.text ? { text: m.text } : {}),
      ...(m.buttons.length ? { reply_markup: { inline_keyboard: m.buttons } } : {}),
    };
  }

  private answer(method: string, p: Json): unknown {
    const chat = p.chat_id != null ? String(p.chat_id) : "";
    switch (method) {
      case "getMe":
        return this.bot;
      case "setWebhook":
        this.webhook = { url: String(p.url), secret: String(p.secret_token ?? "") };
        return true;
      case "deleteWebhook":
        this.webhook = null;
        return true;
      case "getWebhookInfo":
        return { url: this.webhook?.url ?? "", has_custom_certificate: false, pending_update_count: 0 };
      case "sendMessage": {
        const b = this.buttons(p.reply_markup);
        const business = p.business_connection_id ? String(p.business_connection_id) : null;
        const m = this.store(chat, { from: business ? "owner" : "bot", name: business ? "You" : this.bot.first_name, text: String(p.text ?? ""), photo: false, buttons: b.rows, forceReply: b.force, replyTo: p.reply_to_message_id ? Number(p.reply_to_message_id) : null, pinned: false, deleted: false, business });
        return this.asTelegram(m);
      }
      case "sendPhoto": {
        const m = this.store(chat, { from: "bot", name: this.bot.first_name, text: String(p.caption ?? ""), photo: true, buttons: [], forceReply: false, replyTo: null, pinned: false, deleted: false, business: null });
        return { ...this.asTelegram(m), photo: [{ file_id: `photo-${m.id}`, width: 512, height: 512 }] };
      }
      case "copyMessage": {
        const from = this.find(String(p.from_chat_id), Number(p.message_id));
        if (!from || from.deleted) throw new Error("message to copy not found");
        const m = this.store(chat, { ...from, pinned: false, replyTo: null });
        return { message_id: m.id };
      }
      case "forwardMessage": {
        const from = this.find(String(p.from_chat_id), Number(p.message_id));
        const m = this.store(chat, { ...(from ?? { from: "bot", name: "", text: "", photo: false, buttons: [], forceReply: false, replyTo: null, pinned: false, deleted: false, business: null }), pinned: false });
        return this.asTelegram(m);
      }
      case "editMessageText": {
        const m = this.find(chat, Number(p.message_id));
        if (m) {
          m.text = String(p.text ?? m.text);
          if (p.reply_markup) m.buttons = this.buttons(p.reply_markup).rows;
        }
        return m ? this.asTelegram(m) : true;
      }
      case "editMessageReplyMarkup": {
        const m = this.find(chat, Number(p.message_id));
        if (m) m.buttons = this.buttons(p.reply_markup).rows;
        return m ? this.asTelegram(m) : true;
      }
      case "deleteMessage": {
        const m = this.find(chat, Number(p.message_id));
        if (m) m.deleted = true;
        return true;
      }
      case "pinChatMessage": {
        const m = this.find(chat, Number(p.message_id));
        if (m) m.pinned = true;
        return true;
      }
      case "getFile": {
        const f = this.files.get(String(p.file_id));
        if (!f) throw new Error("file not found");
        return { file_id: p.file_id, file_unique_id: p.file_id, file_size: f.bytes.length, file_path: f.path };
      }
      case "getChatMemberCount":
        return this.memberCounts.get(chat) ?? 3;
      case "deleteBusinessMessages": {
        for (const id of (p.message_ids as number[]) ?? []) {
          for (const msgs of this.chats.values()) for (const m of msgs) if (m.business === String(p.business_connection_id) && m.id === id) m.deleted = true;
        }
        return true;
      }
      default:
        // setMyCommands, setChatMenuButton, setMyDescription, answerCallbackQuery, answerInlineQuery, sendChatAction, setMessageReaction ...
        return true;
    }
  }

  // ---------------------------------------------------------------- what people do

  /** A file a person sent, for getFile and the download. */
  addFile(fileId: string, bytes: Uint8Array, path = `voice/${fileId}.oga`): void {
    this.files.set(fileId, { path, bytes });
  }

  nextUpdateId(): number {
    return ++this.updateId;
  }

  /** A person writes in a chat: the message is kept as Telegram shows it, and the update to send is returned. */
  userMessage(input: { chat: number; from: { id: number; first_name: string; last_name?: string; username?: string }; text?: string; group?: string; replyTo?: number; extra?: Json }): Json {
    const chat = String(input.chat);
    const stored = this.store(chat, { from: "user", name: [input.from.first_name, input.from.last_name].filter(Boolean).join(" "), text: input.text ?? "", photo: !!input.extra?.photo, buttons: [], forceReply: false, replyTo: input.replyTo ?? null, pinned: false, deleted: false, business: null, fromId: input.from.id });
    const reply = input.replyTo ? this.find(chat, input.replyTo) : undefined;
    return {
      update_id: this.nextUpdateId(),
      message: {
        message_id: stored.id,
        date: Math.floor(Date.now() / 1000),
        chat: input.group ? { id: input.chat, type: "supergroup", title: input.group } : { id: input.chat, type: "private", first_name: input.from.first_name },
        from: { is_bot: false, ...input.from },
        ...(input.text !== undefined ? { text: input.text } : {}),
        ...(reply ? { reply_to_message: { ...this.asTelegram(reply), ...(reply.from === "user" ? { from: { id: reply.fromId ?? input.chat, first_name: reply.name.split(" ")[0], last_name: reply.name.split(" ").slice(1).join(" ") || undefined, is_bot: false } } : {}) } } : {}),
        ...(input.extra ?? {}),
      },
    };
  }

  /** A person taps a button under a message. */
  tap(chat: number, messageId: number, data: string, from: { id: number; first_name: string }): Json {
    const m = this.find(String(chat), messageId);
    return {
      update_id: this.nextUpdateId(),
      callback_query: { id: `cb${this.updateId}`, from: { is_bot: false, ...from }, chat_instance: "x", data, ...(m ? { message: this.asTelegram(m) } : {}) },
    };
  }

  /** The messages of a chat as Telegram shows them, deleted ones left out. */
  messages(chat: number | string): FakeMessage[] {
    return (this.chats.get(String(chat)) ?? []).filter((m) => !m.deleted);
  }

  last(chat: number | string): FakeMessage | undefined {
    const list = this.messages(chat);
    return list[list.length - 1];
  }

  /** The last message in a chat with a button of this text. */
  withButton(chat: number | string, text: string | RegExp): FakeMessage | undefined {
    return [...this.messages(chat)].reverse().find((m) => m.buttons.flat().some((b) => (typeof text === "string" ? b.text === text : text.test(b.text))));
  }

  callsOf(method: string): FakeCall[] {
    return this.calls.filter((c) => c.method === method);
  }

  /** Every word the bot wrote, for checking its copy. */
  botWords(): string[] {
    return [...this.chats.values()].flatMap((msgs) => msgs.filter((m) => m.from === "bot").flatMap((m) => [m.text, ...m.buttons.flat().map((b) => b.text)]));
  }
}

// ---------------------------------------------------------------- as a server, for the end-to-end suite

async function body(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

export function serveFake(fake: FakeBotApi, port: number): Promise<() => void> {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    const raw = await body(req);
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    try {
      if (url.pathname.startsWith("/__fake/")) {
        const input = raw.length ? (JSON.parse(raw.toString("utf8")) as Json) : {};
        const deliver = async (update: Json) => {
          if (!fake.webhook) throw new Error("no webhook set");
          const r = await fetch(fake.webhook.url, { method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": fake.webhook.secret }, body: JSON.stringify(update) });
          return r.status;
        };
        switch (url.pathname) {
          case "/__fake/health":
            return send(200, { ok: true });
          case "/__fake/reset":
            fake.reset();
            return send(200, { ok: true });
          case "/__fake/webhook":
            fake.webhook = { url: String(input.url), secret: String(input.secret) };
            return send(200, { ok: true });
          case "/__fake/state":
            return send(200, { webhook: fake.webhook, calls: fake.calls, chats: Object.fromEntries(fake.chats) });
          case "/__fake/message":
            return send(200, { status: await deliver(fake.userMessage(input as Parameters<FakeBotApi["userMessage"]>[0])) });
          case "/__fake/tap":
            return send(200, { status: await deliver(fake.tap(Number(input.chat), Number(input.messageId), String(input.data), input.from as { id: number; first_name: string })) });
          case "/__fake/update": {
            const update = { update_id: fake.nextUpdateId(), ...(input.update as Json) };
            return send(200, { status: await deliver(update) });
          }
          case "/__fake/file":
            fake.addFile(String(input.fileId), Buffer.from(String(input.base64), "base64"), String(input.path ?? `voice/${input.fileId}.oga`));
            return send(200, { ok: true });
          case "/__fake/fail":
            fake.failures.push({ method: input.method ? String(input.method) : null, status: Number(input.status ?? 429), retryAfter: input.retryAfter ? Number(input.retryAfter) : undefined });
            return send(200, { ok: true });
          default:
            return send(404, { ok: false });
        }
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v;
      const type = headers["content-type"] ?? "";
      let init: RequestInit = { method: req.method, headers };
      if (type.startsWith("multipart/form-data")) {
        const form = await new Request(url, { method: "POST", headers, body: new Blob([new Uint8Array(raw)]) }).formData();
        init = { method: "POST", body: form };
      } else if (raw.length) init.body = raw.toString("utf8");
      const r = await fake.handle(url.href, init);
      res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/octet-stream" });
      res.end(Buffer.from(await r.arrayBuffer()));
    } catch (err) {
      send(400, { ok: false, error_code: 400, description: (err as Error).message });
    }
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(() => server.close())));
}

if (process.argv[1]?.endsWith("fakeBotApi.ts") && process.argv.includes("--port")) {
  const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
  const token = process.env.SIGIL_TELEGRAM_TEST_TOKEN ?? "";
  void serveFake(new FakeBotApi(token), port).then(() => process.stdout.write(`fake Telegram Bot API on http://127.0.0.1:${port}\n`));
}
