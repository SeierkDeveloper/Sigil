"use client";

// One thing the bot sealed for this vault, opened here: a message from someone
// with a draft reply to send or change, an answer to a question the owner asked
// the bot, a catch-up, a routine or a promise that is due. Everything is opened
// and worked on in this browser; only a reply the owner sends, or a text they
// choose to post in their own chat with the bot, goes back to Telegram.

import { useEffect, useState } from "react";
import { type ItemPayload, type ItemResult, openItem, type BoxKeyPair } from "@sigil/core";
import { errorText, useVault } from "@/vault/context";
import { Notice, Spinner } from "@/vault/ui";
import { ApiError } from "@/vault/api";
import { modelCaller } from "@/vault/selfOps";
import * as tg from "@/vault/telegramOps";

interface Loaded {
  item: { id: string; kind: ItemPayload["kind"]; box: string; chat: string | null; createdAt: string; state: string; canReply: boolean };
  thread: { id: string; kind: ItemPayload["kind"]; box: string; chat: string | null; createdAt: string }[];
}

type View =
  | { kind: "loading" }
  | { kind: "gone"; text: string }
  | { kind: "ready"; payload: ItemPayload; result: ItemResult; loaded: Loaded; pair: BoxKeyPair };

export function TelegramItem({ id, state, onDone }: { id: string; state: tg.TelegramState; onDone?: () => void }) {
  const ctx = useVault();
  const { api, vault, data, openMemory, update } = ctx;
  const [view, setView] = useState<View>({ kind: "loading" });
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const loaded = await api.get<Loaded>(`telegram/items/${id}`);
        const pair = await tg.telegramKey(api, vault, state);
        const payload = openItem<ItemPayload>(pair, loaded.item.id, loaded.item.box);
        const thread = tg.threadLines(pair, loaded.thread);
        const out = await tg.workOn({ api, vault, data, state, settings: data.telegram, deps: { model: modelCaller(data), embedQuery: ctx.semantic.embedQuery, vectors: ctx.semantic.vectors }, pair }, loaded.item, thread, state.link?.aloneToday ?? 0);
        if (!alive) return;
        setView({ kind: "ready", payload, result: out.result, loaded, pair });
        if (out.result.kind === "draft") setText(out.result.text);
      } catch (err) {
        if (!alive) return;
        if (err instanceof ApiError && err.status === 404) setView({ kind: "gone", text: "This is no longer waiting. It may have been answered in your chat already." });
        else setView({ kind: "gone", text: errorText(err) });
      }
    })();
    return () => {
      alive = false;
    };
    // Opened once for this item.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  if (view.kind === "loading") return <Spinner label="Opening it on this device" />;
  if (view.kind === "gone") return <Notice>{view.text}</Notice>;
  const { payload, result } = view;

  const clear = async () => {
    try {
      await api.post(`telegram/items/${id}/result`, { result: { kind: "none" } });
    } catch {
      // Already answered elsewhere: nothing to clear.
    }
  };

  const send = async () => {
    if (payload.kind !== "dm" || result.kind !== "draft") return;
    setBusy(true);
    setError(null);
    try {
      await api.post(`telegram/items/${id}/send`, { text });
      if (text.trim() !== result.text.trim()) {
        const learned = await tg.keepLesson({ api, vault, data, state, settings: data.telegram, deps: { model: modelCaller(data) }, pair: view.pair }, { kind: "edit", to: payload.from, original: result.text, edited: text, at: new Date().toISOString() });
        if (learned) update((d) => ({ ...d, memories: [learned, ...d.memories] }));
      }
      setSent(`Sent to ${payload.from.name}.${text.trim() !== result.text.trim() && data.telegram.learn ? " Your self learned from your edit." : ""}`);
      onDone?.();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const post = async () => {
    if (result.kind !== "answer" && result.kind !== "summary" && result.kind !== "notice") return;
    setBusy(true);
    setError(null);
    try {
      const sources = result.kind === "answer" && result.sources.length ? `\n\nSources:\n${result.sources.map((s) => `${s.n}. ${s.title}`).join("\n")}` : "";
      await api.post("telegram/say", { text: `${result.text}${sources}`.slice(0, 4000) });
      await clear();
      setSent("Posted in your chat with the bot.");
      onDone?.();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className="subpanel tg-item" data-testid="tg-item" data-kind={payload.kind}>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {sent ? <Notice kind="success">{sent}</Notice> : null}
      {payload.kind === "dm" ? (
        <>
          <p className="tg-item-head">
            <strong>{payload.from.name}</strong>
            {payload.from.username ? <span className="muted"> @{payload.from.username}</span> : null} wrote to you
          </p>
          <blockquote className="tg-quote">{payload.text || (payload.media ? `A ${payload.media}` : "")}</blockquote>
          {result.kind === "draft" && result.who?.length ? (
            <div className="tg-who" data-testid="tg-who">
              <p className="small tg-who-title">Who is this?</p>
              {result.who.map((l, i) => (
                <p key={i} className="small">
                  {l}
                </p>
              ))}
            </div>
          ) : null}
          {result.kind === "draft" ? (
            <>
              <label className="field-label" htmlFor={`tg-draft-${id}`}>
                Your reply, in your words
              </label>
              <textarea id={`tg-draft-${id}`} className="textarea" rows={3} value={text} onChange={(e) => setText(e.target.value)} data-testid="tg-draft" />
              <p className="small muted">
                {result.basis === "model" ? "Drafted with your model, in your words." : result.basis === "example" ? "From your own earlier replies." : "A holding reply in your words. With a model key your self can answer the question itself."} Change it as you like: your self learns from the change.
              </p>
              {!view.loaded.item.canReply ? <Notice>Telegram has not given the bot the right to reply in your chats, so sending is off. Allow it in Telegram under Settings, Business, Chatbots.</Notice> : null}
              <div className="row">
                <button type="button" className="button button-primary" onClick={() => void send()} disabled={busy || !text.trim() || !view.loaded.item.canReply || !!sent} data-testid="tg-send">
                  {busy ? "Sending" : `Send to ${payload.from.name}`}
                </button>
              </div>
            </>
          ) : result.kind === "notice" ? (
            <p className="small">{result.text}</p>
          ) : null}
        </>
      ) : null}
      {payload.kind === "ask" || payload.kind === "inline" ? <p className="tg-item-head">You asked: {payload.kind === "ask" ? payload.question : payload.query}</p> : null}
      {result.kind === "answer" || result.kind === "summary" || (result.kind === "notice" && payload.kind !== "dm") ? (
        <>
          <div className="tg-answer" data-testid="tg-answer">
            {result.text.split("\n").map((l, i) => (
              <p key={i}>{l}</p>
            ))}
          </div>
          {result.kind === "answer" && result.sources.length ? (
            <ol className="tg-sources">
              {result.sources.map((s) => (
                <li key={s.id}>
                  <button type="button" className="text-button" onClick={() => openMemory(s.id)}>
                    {s.n}. {s.title}
                  </button>
                </li>
              ))}
            </ol>
          ) : null}
          <div className="row">
            <button type="button" className="button" onClick={() => void post()} disabled={busy || !!sent} data-testid="tg-post">
              Post it in my chat with the bot
            </button>
            <button
              type="button"
              className="button button-ghost"
              onClick={() => {
                void clear();
                setSent("Kept here only.");
                onDone?.();
              }}
              disabled={busy || !!sent}
            >
              Keep it here only
            </button>
          </div>
          {state.link?.mode === "sealed" ? <p className="small muted">Your mode is Sealed, so nothing was posted on its own. Telegram bot chats are not end-to-end encrypted: post it only if you want it there.</p> : null}
        </>
      ) : null}
    </article>
  );
}
