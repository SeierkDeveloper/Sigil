"use client";

// What the sections of an organisation share.

import { useCallback, useState } from "react";
import type * as orgs from "../orgOps";
import { errorText, useVault } from "../context";

export function list(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** Runs one step, shows what went wrong, and reloads the vault after it. */
export function useAct() {
  const { reload } = useVault();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const act = useCallback(
    async (name: string, fn: () => Promise<void>, opts: { reload?: boolean } = {}) => {
      setBusy(name);
      setError(null);
      try {
        await fn();
        if (opts.reload !== false) await reload();
      } catch (err) {
        setError(errorText(err));
      } finally {
        setBusy(null);
      }
    },
    [reload],
  );
  return { busy, error, act, setError };
}

/** A member as the read log and the lists name them, also after they left. */
export function nameOf(org: orgs.OrgView, id: string | null): string {
  return org.members.find((m) => m.id === id)?.label ?? org.former.find((m) => m.id === id)?.label ?? "a former member";
}
