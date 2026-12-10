"use client";

// While the vault is open it tends its rooms: it lets in the vaults it invited
// once they said yes, changes the key of a room someone left (each needs a new
// epoch signed by a member, and this vault is one), and brings every transcript
// it keeps up to date. Nothing to do means one small request now and then.

import { useEffect, useRef } from "react";
import type { Api } from "./api";
import type { Unlocked, VaultData } from "./ops";
import { applyKept, tendRooms } from "./roomOps";

const EVERY_MS = 8_000;

export function useRoomTender(api: Api, vault: Unlocked, data: VaultData | null, update: (fn: (d: VaultData) => VaultData) => void): void {
  const latest = useRef(data);
  useEffect(() => {
    latest.current = data;
  }, [data]);
  const box = data?.box ?? null;
  useEffect(() => {
    if (!box) return;
    let busy = false;
    const tick = async () => {
      if (busy) return;
      busy = true;
      try {
        const done = await tendRooms(api, vault, box, latest.current ?? undefined);
        for (const k of done.kept) update((d) => applyKept(d, k));
      } catch {
        // Tried again at the next tick.
      } finally {
        busy = false;
      }
    };
    void tick();
    const t = window.setInterval(() => void tick(), EVERY_MS);
    return () => window.clearInterval(t);
  }, [api, vault, box, update]);
}
