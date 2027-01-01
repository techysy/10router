// Source-contract test for the combo diagnose modal (combos/page.js). The repo has no DOM
// test renderer, so the two display rules that produced the 2027-01-01 "diagnose looks wrong"
// report are pinned on the source:
//   1. the "Router: <model>" line only shows when the strategy IS router — a routerModel left
//      in the override after switching the strategy back to fallback is inert at runtime;
//   2. a dry-run that degraded (picked: null — e.g. the default COMBO_ROUTER_DECISION_MODE=off)
//      renders the reason instead of a blank "Router picked:".
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PAGE = fs.readFileSync(
  path.join(ROOT, "src/app/(dashboard)/dashboard/combos/page.js"),
  "utf8",
);
const OFF_HINT = "Decision mode is off (COMBO_ROUTER_DECISION_MODE); the router model was not called";

describe("combo diagnose modal (source contract)", () => {
  it('gates the "Router:" line on comboStrategy === "router", not on routerModel alone', () => {
    const routerLine = PAGE.match(
      /\{result\.comboStrategy === "router" && result\.routerModel && \(\s*<span>\{translate\("Router"\)\}/,
    );
    expect(routerLine).not.toBeNull();
    // The old ungated form must not come back anywhere in the modal.
    expect(PAGE).not.toMatch(/\{result\.routerModel && \(\s*<span>\{translate\("Router"\)\}/);
  });

  it("renders a degraded dry-run (picked: null) with its reason instead of a blank pick", () => {
    // Branches on picked before rendering the success box …
    expect(PAGE).toMatch(/\{result\.routerDecision && \(\s*result\.routerDecision\.picked \? \(/);
    // … and the fallback arm names degradedReason.
    const degradedArm = PAGE.slice(PAGE.indexOf("Dry-run degraded (picked: null)"));
    expect(degradedArm).toMatch(/result\.routerDecision\.degradedReason === "off"/);
    expect(degradedArm).toContain(`translate(${JSON.stringify(OFF_HINT)})`);
    expect(degradedArm).toMatch(/result\.routerDecision\.degradedReason \|\| "decision_failed"/);
  });

  it("ships the off-mode hint in both Chinese literal files", () => {
    for (const locale of ["zh-CN", "zh-TW"]) {
      const literals = JSON.parse(
        fs.readFileSync(path.join(ROOT, `public/i18n/literals/${locale}.json`), "utf8"),
      );
      expect(literals[OFF_HINT], locale).toBeTypeOf("string");
      expect(literals[OFF_HINT].length, locale).toBeGreaterThan(0);
    }
  });
});
