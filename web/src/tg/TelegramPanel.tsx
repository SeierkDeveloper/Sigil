"use client";

// The top of the vault inside Telegram: whose vault this is, that it is
// decrypted here on the phone, linking this Telegram account when it is not
// yet, what the Mini App was opened on (a draft, an answer, a step that waits
// for a yes), and everything else the bot sealed that waits here.

import { useEffect, useState } from "react";
import { openItem, formatVaultCode, type BoxKeyPair } from "@sigil/core";
import { errorText, useVault } from "@/vault/context";
import { Notice } from "@/vault/ui";
import * as tg from "@/vault/telegramOps";
import * as agreements from "@/vault/agreementOps";
import { startTarget, type TelegramLaunch } from "./bridge";
import { TelegramItem } from "./TelegramItem";

const KIND_WORDS: Record<string, string> = { dm: "A message to you", ask: "Your question", catchup: "A catch-up", routine: "A routine", reminder: "A promise that is due", check: "Something you kept", inline: "A question from another chat" };

export function TelegramPanel({ launch }: { launch: TelegramLaunch }) {
  const { api, data, telegram, goTo, openMemory } = useVault();
  const state = telegram.state;
  const [linking, setLinking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [check, setCheck] = useState<{ ok: boolean; linked: boolean } | null>(null);
  const [waiting, setWaiting] = useState<{ id: string; kind: string }[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const target = startTarget(launch.start);

  useEffect(() => {
    if (!launch.initData) return;
    api
      .post<{ ok: boolean; linked: boolean }>("telegram/miniapp-check", { initData: launch.initData })
      .then(setCheck)
      .catch(() => setCheck(null));
  }, [api, launch.initData]);

  // What the Mini App was opened on, for a section or a memory.
  useEffect(() => {
    if (!target) return;
    if (target.kind === "memory") openMemory(target.id);
    else if (target.kind === "tab") goTo(target.tab as Parameters<typeof goTo>[0]);
    else if (target.kind === "act" || target.kind === "draft") goTo("work");
    else if (target.kind === "request" && target.what === "meet") goTo("meet");
    // Once, when it opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!state?.link) return;
    let alive = true;
    const load = () =>
      api
        .get<{ items: { id: string; kind: string }[] }>("telegram/pending")
        .then((r) => alive && setWaiting(r.items.filter((i) => i.kind !== "mine" && i.kind !== "edit")))
        .catch(() => undefined);
    void load();
    const t = window.setInterval(load, 5000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [api, state?.link]);

  const link = async () => {
    setLinking(true);
    setError(null);
    try {
      await tg.linkFromMiniApp(api, launch.initData);
      await telegram.refresh();
      setCheck({ ok: true, linked: true });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLinking(false);
    }
  };

  const item = target?.kind === "item" ? target.item : open;

  return (
    <section className="tg-panel" aria-label="Telegram" data-testid="tg-panel">
      <p className="tg-panel-line small">
        Opened from Telegram{launch.firstName ? ` by ${launch.firstName}` : ""}. Your vault is decrypted here on this phone; the server never holds its key.
        {state?.link ? ` Mode: ${state.link.modeName}.` : ""}
      </p>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {state && !state.link && launch.initData ? (
        <div className="subpanel">
          <p className="small">This Telegram account is not linked to this vault yet. Link it, and the bot can seal what you send it for this vault and reach you here.</p>
          <button type="button" className="button button-primary" onClick={() => void link()} disabled={linking} data-testid="tg-link-here">
            {linking ? "Linking" : "Link this Telegram account"}
          </button>
        </div>
      ) : null}
      {check && check.ok && check.linked && !state?.link ? <Notice>This Telegram account is linked to another vault. Open that vault here, or unlink it there first.</Notice> : null}
      {state?.frozenAt ? <Notice>Your self is frozen since the lockdown. Unfreeze it under Telegram when you are ready.</Notice> : null}
      {state?.link && item ? <TelegramItem id={item} state={state} onDone={() => setWaiting((w) => w.filter((x) => x.id !== item))} /> : null}
      {state?.link && target?.kind === "request" && target.what === "seal" ? <SealRequest id={target.id} state={state} /> : null}
      {target?.kind === "act" || target?.kind === "draft" ? (
        <Notice>
          {target.verdict === "y" ? "To approve it, read it below in Work and say yes there." : "To deny it, read it below in Work and say no there."} Your self key signs on this phone; the server cannot say yes or no for you.
        </Notice>
      ) : null}
      {state?.link && waiting.filter((w) => w.id !== item).length ? (
        <div className="tg-waiting">
          <p className="small tg-waiting-title">Waiting here from Telegram</p>
          <ul className="list">
            {waiting
              .filter((w) => w.id !== item)
              .slice(0, 8)
              .map((w) => (
                <li key={w.id} className="list-row">
                  <span className="list-row-title">{KIND_WORDS[w.kind] ?? "Something from the bot"}</span>
                  <button type="button" className="button button-small" onClick={() => setOpen(w.id)}>
                    Open
                  </button>
                </li>
              ))}
          </ul>
        </div>
      ) : null}
      {data.memories.length === 0 && state?.link ? <p className="small muted">Your vault is empty so far. Import your Telegram export under Import so drafts follow how you write.</p> : null}
    </section>
  );
}

/** An agreement asked for in a group: the terms (sealed to this vault's Telegram key) and the other vault's code, once they said yes. */
function SealRequest({ id, state }: { id: string; state: tg.TelegramState }) {
  const { api, vault, data } = useVault();
  const [req, setReq] = useState<{ text: string; with: string; peer: string | null; state: string } | null>(null);
  const [title, setTitle] = useState("Agreement from Telegram");
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  useEffect(() => {
    (async () => {
      try {
        const r = await api.get<{ box: string | null; peer: string | null; state: string }>(`telegram/requests/${id}`);
        const pair: BoxKeyPair = await tg.telegramKey(api, vault, state);
        const body = r.box ? openItem<{ text: string; with: string }>(pair, id, r.box) : { text: "", with: "" };
        setReq({ text: body.text, with: body.with, peer: r.peer, state: r.state });
      } catch (err) {
        setError(errorText(err));
      }
    })();
    // Once per request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  if (error) return <Notice kind="error">{error}</Notice>;
  if (!req) return null;
  const sign = async () => {
    setError(null);
    try {
      if (!req.peer) throw new Error("They have not said yes yet.");
      await agreements.propose(api, vault, data, { code: formatVaultCode(req.peer), title, text: req.text, me: data.self?.name || "Me", them: req.with });
      setDone(true);
    } catch (err) {
      setError(errorText(err));
    }
  };
  return (
    <div className="subpanel" data-testid="tg-seal">
      <p className="small">An agreement with {req.with}, from your group chat. You sign it here with your vault&apos;s key; it goes to their vault to sign, and both signatures are sealed.</p>
      <label className="field-label" htmlFor="tg-seal-title">
        Title
      </label>
      <input id="tg-seal-title" className="input" value={title} onChange={(e) => setTitle(e.target.value)} />
      <blockquote className="tg-quote">{req.text}</blockquote>
      {done ? (
        <Notice kind="success">Signed and sent to {req.with}&apos;s vault.</Notice>
      ) : (
        <button type="button" className="button button-primary" onClick={() => void sign()} disabled={!req.peer}>
          Sign and send
        </button>
      )}
    </div>
  );
}
