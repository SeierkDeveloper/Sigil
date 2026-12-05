"use client";

// While the vault is open, it does the work the bot sealed for it: every few
// seconds it asks the server what waits (which also tells the bot this vault
// is online), works on it here with the owner's memory and model, and sends
// the results back. In Sealed mode it only learns from the owner's own
// messages and edits; answers and drafts are made when the owner opens them.
// When the owner's own node is online, the server gives this vault nothing, so
// nothing is done twice. Locking the vault stops it.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Api } from "./api";
import type { Unlocked, VaultData } from "./ops";
import type { SemanticIndex } from "./semantic";
import { modelCaller } from "./selfOps";
import * as tg from "./telegramOps";

export interface TelegramAgent {
  state: tg.TelegramState | null;
  /** Reads the bot's state for this vault again. */
  refresh(): Promise<tg.TelegramState | null>;
  /** Things this open vault worked on since it was opened. */
  done: number;
  failed: string | null;
}

const EVERY_MS = 3000;
const STATE_MS = 30_000;

export function useTelegramAgent(api: Api, vault: Unlocked, data: VaultData | null, semantic: SemanticIndex, update: (fn: (d: VaultData) => VaultData) => void, reload?: () => Promise<void>): TelegramAgent {
  const [state, setState] = useState<tg.TelegramState | null>(null);
  const [progress, setProgress] = useState<{ done: number; failed: string | null }>({ done: 0, failed: null });
  const latest = useRef({ data, semantic, state });
  useEffect(() => {
    latest.current = { data, semantic, state };
  });

  const refresh = useCallback(async () => {
    try {
      const s = await tg.loadTelegram(api);
      setState(s);
      return s;
    } catch {
      return null;
    }
  }, [api]);

  const ready = !!data;
  useEffect(() => {
    if (!ready) return;
    let alive = true;
    const read = () =>
      tg
        .loadTelegram(api)
        .then((s) => alive && setState(s))
        .catch(() => undefined);
    void read();
    const t = window.setInterval(() => void read(), STATE_MS);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [ready, api]);

  const working = !!state?.enabled && !!state.link && !state.frozenAt;
  useEffect(() => {
    if (!working) return;
    let alive = true;
    let busy = false;
    let done = 0;
    let inbox: number | null = null;
    const tick = async () => {
      const { data: d, semantic: s, state: st } = latest.current;
      if (busy || !d || !st?.link) return;
      busy = true;
      try {
        const r = await tg.telegramOnce(api, vault, d, st, { model: modelCaller(d), embedQuery: s.embedQuery, vectors: s.vectors });
        done += r.done;
        // Something the owner sent the bot reached the inbox: show it now, not at the next half-minute check.
        // On the first check the count is compared with what the open vault shows, so a capture that
        // arrived between opening the vault and this check is not taken as the starting point and missed.
        const shown = inbox ?? d.proposals.length;
        if (r.inbox !== null && r.inbox > shown && reload) void reload();
        if (r.inbox !== null) inbox = r.inbox;
        if (r.settings !== d.telegram || r.data.memories !== d.memories || r.data.folders !== d.folders) {
          update((x) => ({ ...x, telegram: r.settings, memories: r.data.memories, folders: r.data.folders }));
        }
        if (alive) setProgress({ done, failed: null });
      } catch (err) {
        if (alive) setProgress({ done, failed: (err as Error).message });
      } finally {
        busy = false;
      }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), EVERY_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [api, vault, working, update, reload]);

  return useMemo(() => ({ state, refresh, done: progress.done, failed: progress.failed }), [state, refresh, progress]);
}
