// How far each piece of the site's art is lit, from Sigil's real public numbers.
// The light rises fast at first and slows down, so early growth shows and no piece
// is ever quite full: there is always more to light. The server works the numbers
// out (server/growth.ts); the art draws them (components/art/GrowthLights.tsx).

export const FILL_KEYS = ["roots", "range", "kept", "seals", "roadmap", "vaults", "memories", "apps"] as const;
export type FillKey = (typeof FILL_KEYS)[number];

/** 0.06 at nothing, about 63% of the way at `scale`, never above 0.94. */
export function lit(value: number, scale: number): number {
  const v = Math.max(0, Number.isFinite(value) ? value : 0);
  return 0.06 + 0.88 * (1 - Math.exp(-v / scale));
}

export interface GrowthInput {
  vaults: number;
  memories: number;
  apps: number;
  seals: number;
  teamsVerified: number;
  /** Share of the token's supply burned, in percent, or null when the token is not read. */
  burnedPct: number | null;
  stagesDone: number;
  stagesUnderway: number;
  stagesTotal: number;
}

export function growthOf(n: GrowthInput): Record<FillKey, number> {
  const round = (x: number) => Math.round(x * 1000) / 1000;
  const roadmap = n.stagesTotal ? (n.stagesDone + 0.5 * n.stagesUnderway) / n.stagesTotal : 0;
  return {
    roots: round(n.burnedPct == null ? lit(n.vaults, 150) : (lit(n.vaults, 150) + lit(n.burnedPct, 25)) / 2),
    range: round(lit(n.seals, 100)),
    kept: round(lit(n.teamsVerified, 10)),
    seals: round(lit(n.seals, 100)),
    roadmap: round(Math.min(0.94, Math.max(0.06, roadmap))),
    vaults: round(lit(n.vaults, 50)),
    memories: round(lit(n.memories, 50)),
    apps: round(lit(n.apps, 10)),
  };
}
