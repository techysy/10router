/**
 * Four-tier credit-multiplier badge coloring on provider detail ModelRow:
 *   0 / free  -> success (green)
 *   (0, 0.5)  -> sky     (sky blue, distinct from `info` subPriority badge)
 *   [0.5, 1]  -> default (neutral surface)
 *   > 1.0     -> warning (amber)
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { rateMultiplierVariant } from "../../src/shared/utils/rateTier.js";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const MODEL_ROW = read("../../src/app/(dashboard)/dashboard/providers/[id]/ModelRow.js");
const BADGE = read("../../src/shared/components/Badge.js");
const GLOBALS_CSS = read("../../src/app/globals.css");

describe("rateMultiplierVariant four-tier mapping", () => {
  it("maps each tier and boundary to its expected Badge variant", () => {
    expect(rateMultiplierVariant(0)).toBe("success");
    expect(rateMultiplierVariant(0, false)).toBe("success");
    expect(rateMultiplierVariant(0.45, true)).toBe("success");
    expect(rateMultiplierVariant(1.5, true)).toBe("success");
    expect(rateMultiplierVariant(null, true)).toBe("success");

    expect(rateMultiplierVariant(0.01)).toBe("sky");
    expect(rateMultiplierVariant(0.2)).toBe("sky");
    expect(rateMultiplierVariant(0.45)).toBe("sky");
    expect(rateMultiplierVariant(0.4999)).toBe("sky");

    expect(rateMultiplierVariant(0.5)).toBe("default");
    expect(rateMultiplierVariant(0.75)).toBe("default");
    expect(rateMultiplierVariant(1)).toBe("default");

    expect(rateMultiplierVariant(1.01)).toBe("warning");
    expect(rateMultiplierVariant(2.25)).toBe("warning");
    expect(rateMultiplierVariant(6.67)).toBe("warning");
  });

  it("falls back to default for missing, non-finite, or negative inputs", () => {
    for (const bad of [null, undefined, NaN, Infinity, -Infinity, -0.5, "0.2"]) {
      expect(rateMultiplierVariant(bad)).toBe("default");
    }
  });
});

describe("Badge & theme compatibility", () => {
  it("defines every variant returned by rateMultiplierVariant in Badge.js", () => {
    for (const variant of ["success", "sky", "default", "warning"]) {
      expect(BADGE).toContain(`  ${variant}: "`);
    }
    expect(BADGE).toContain('sky: "bg-sky-500/10 text-sky-700 dark:text-sky-400"');
  });

  it("keeps .brutal overrides for green, sky, and amber tinted backgrounds", () => {
    expect(GLOBALS_CSS).toContain('.brutal [class*="bg-green-500/"]');
    expect(GLOBALS_CSS).toContain('.brutal [class*="bg-sky-500/"]');
    expect(GLOBALS_CSS).toContain('.brutal [class*="bg-amber-500/"]');
  });
});

describe("ModelRow wiring contract", () => {
  it("routes the multiplier badge variant through rateMultiplierVariant", () => {
    expect(MODEL_ROW).toContain('import { rateMultiplierVariant } from "@/shared/utils/rateTier";');
    expect(MODEL_ROW).toContain("variant={rateMultiplierVariant(displayMultiplier, showFreeBadge)}");
  });
});
