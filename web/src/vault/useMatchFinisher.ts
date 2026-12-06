"use client";

// While the vault is open it finishes the matches it started: once the other
// side has answered, this vault takes the last step on its own (it alone holds
// the secret that step needs) and then drops that secret. Nothing to do means
// one small request now and then.

import { useEffect } from "react";
import type { BoxKeyPair } from "@sigil/core";
import type { Api } from "./api";
import type { Unlocked } from "./ops";
import { finishWaiting } from "./matchOps";

const EVERY_MS = 10_000;

export function useMatchFinisher(api: Api, vault: Unlocked, box: BoxKeyPair | null): void {
  useEffect(() => {
    if (!box) return;
    let busy = false;
    const tick = async () => {
      if (busy) return;
      busy = true;
      try {
        await finishWaiting(api, vault, box);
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
