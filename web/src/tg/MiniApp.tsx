"use client";

// The Mini App: the whole vault inside Telegram, opened and decrypted on the
// phone like the vault page itself. Telegram opens this page with its launch
// data after #; the page tells Telegram it is ready, hides the site's own
// header and footer, and opens the vault on what it was opened for.

import { useEffect, useState } from "react";
import { VaultApp } from "@/vault/VaultApp";
import { readLaunch, ready, type TelegramLaunch } from "./bridge";

export function MiniApp() {
  const [launch, setLaunch] = useState<TelegramLaunch | null | undefined>(undefined);
  useEffect(() => {
    const l = readLaunch();
    document.documentElement.dataset.telegram = "true";
    ready();
    // Opened outside Telegram, the page is the vault all the same.
    void Promise.resolve().then(() => setLaunch(l ?? { initData: "", start: null, platform: "web", firstName: null }));
    return () => {
      delete document.documentElement.dataset.telegram;
    };
  }, []);
  if (launch === undefined) return null;
  return (
    <div className="tg-mini" data-testid="tg-mini">
      <VaultApp telegram={launch} />
    </div>
  );
}
