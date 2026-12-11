"use client";

// While the vault is open its self tends introductions: it answers the
// comparisons other vaults in the pool asked of it, counts the ones it asked
// for, looks in the pool now and then when it has none in progress, and
// brings two who both said yes into a room. It never sends an introduction,
// and never says yes or no: only the owner does. Nothing to do means one or
// two small requests now and then.

import { useEffect } from "react";
import type { BoxKeyPair } from "@sigil/core";
import type { Api } from "./api";
import type { Unlocked } from "./ops";
import { tendIntros } from "./introOps";

const EVERY_MS = 10_000;
/** How often the self looks in the pool for more, at most. */
const LOOK_EVERY_MS = 5 * 60_000;

export function useIntroTender(api: Api, vault: Unlocked, box: BoxKeyPair | null): void {
  useEffect(() => {
    let busy = false;
    let lookedAt = 0;
    const tick = async () => {
      if (busy) return;
      busy = true;
      try {
        // It looks again only some minutes after it last did, and right away once a card is turned on.
        const done = await tendIntros(api, vault, box, { look: Date.now() - lookedAt > LOOK_EVERY_MS });
        if (done.looked) lookedAt = Date.now();
      } catch {
        // Tried again at the next tick.
      } finally {
        busy = false;
      }
    };
    void tick();
    const t = window.setInterval(() => void tick(), EVERY_MS);
    return () => window.clearInterval(t);
  }, [api, vault, box]);
}
