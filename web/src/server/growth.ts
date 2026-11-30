// The numbers behind the site's living art (lib/growth.ts), read from the same
// public counts the home and status pages show, the Kept list, the roadmap and the
// token's burn on chain. Kept for a minute, so a busy page never reads the chain twice.

import type { Db } from "./db";
import { publicStats } from "./seal";
import { listCounts } from "./kept";
import { readToken, tokenConfig, tokenLive } from "./token";
import { stages } from "@/lib/roadmap";
import { growthOf, type FillKey, type GrowthInput } from "@/lib/growth";

let cached: { at: number; body: { lit: Record<FillKey, number>; numbers: GrowthInput } } | null = null;

export async function readGrowth(db: Db, nowMs = Date.now()) {
  if (cached && nowMs - cached.at < 60_000) return cached.body;
  const s = publicStats(db);
  let teamsVerified = 0;
  try {
    teamsVerified = listCounts(db).verified;
  } catch {
    teamsVerified = 0;
  }
  let burnedPct: number | null = null;
  const c = tokenConfig();
  if (tokenLive(c)) {
    const t = await readToken(c).catch(() => null);
    const total = t ? t.supplyLeft + t.burnedTokens : 0;
    if (t && total > 0) burnedPct = (t.burnedTokens / total) * 100;
  }
  const numbers: GrowthInput = {
    vaults: s.vaults,
    memories: s.memories,
    apps: s.apps,
    seals: s.seals,
    teamsVerified,
    burnedPct,
    stagesDone: stages.filter((x) => x.horizon === "built").length,
    stagesUnderway: stages.filter((x) => x.horizon === "now").length,
    stagesTotal: stages.length,
  };
  const body = { lit: growthOf(numbers), numbers };
  cached = { at: nowMs, body };
  return body;
}

export function clearGrowthCache(): void {
  cached = null;
}
