// The site's living art: how far each piece is lit from the real public numbers.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { harness, type Harness } from "./helpers";
import { setDb } from "../src/server/db";
import { clearGrowthCache } from "../src/server/growth";
import { FILL_KEYS, growthOf, lit } from "../src/lib/growth";
import { fillMask } from "../src/components/art/GrowthLights";

let h: Harness;
beforeEach(() => {
  h = harness();
  setDb(h.db);
  clearGrowthCache();
});
afterEach(() => setDb(null));

describe("how far the art is lit", () => {
  it("starts faint, rises fast, slows down and is never full", () => {
    expect(lit(0, 50)).toBeCloseTo(0.06);
    expect(lit(50, 50)).toBeCloseTo(0.06 + 0.88 * (1 - Math.exp(-1)));
    expect(lit(1e9, 50)).toBeLessThanOrEqual(0.94);
    expect(lit(-5, 50)).toBeCloseTo(0.06);
    expect(lit(Number.NaN, 50)).toBeCloseTo(0.06);
  });

  it("gives every piece its share from today's numbers", () => {
    const g = growthOf({ vaults: 12, memories: 4, apps: 2, seals: 21, teamsVerified: 2, burnedPct: 8.1, stagesDone: 2, stagesUnderway: 2, stagesTotal: 11 });
    expect(Object.keys(g).sort()).toEqual([...FILL_KEYS].sort());
    expect(Math.round(g.roots * 100)).toBe(22);
    expect(Math.round(g.range * 100)).toBe(23);
    expect(Math.round(g.kept * 100)).toBe(22);
    expect(Math.round(g.roadmap * 100)).toBe(27);
    expect(Math.round(g.vaults * 100)).toBe(25);
    expect(Math.round(g.memories * 100)).toBe(13);
    expect(Math.round(g.apps * 100)).toBe(22);
    // Without the token read, the roots follow the vaults alone.
    expect(growthOf({ vaults: 12, memories: 0, apps: 0, seals: 0, teamsVerified: 0, burnedPct: null, stagesDone: 0, stagesUnderway: 0, stagesTotal: 0 }).roots).toBeCloseTo(lit(12, 150), 3);
  });

  it("masks from the left for a range, from a point for the rest", () => {
    expect(fillMask("left", 0.25)).toBe("linear-gradient(90deg, #000 25%, transparent 29%)");
    expect(fillMask("50% 0%", 0.5)).toBe("radial-gradient(circle farthest-corner at 50% 0%, #000 50%, transparent 55%)");
    expect(fillMask("50% 50%", 2)).toContain("#000 100%");
  });

  it("is a public read with the numbers behind it", async () => {
    const body = await (await h.raw("GET", "growth")).json();
    expect(Object.keys(body.lit).sort()).toEqual([...FILL_KEYS].sort());
    expect(body.numbers).toMatchObject({ vaults: expect.any(Number), seals: expect.any(Number), stagesTotal: expect.any(Number) });
    for (const v of Object.values(body.lit) as number[]) expect(v).toBeGreaterThanOrEqual(0.06);
  });
});
