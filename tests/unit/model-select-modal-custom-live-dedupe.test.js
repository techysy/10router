/**
 * ModelSelectModal — compatible-node branch: one row per model across
 * alias/custom/live sources (2026-11-29 user report "更严重了").
 *
 * The openai/anthropic-compatible node branch used to dedupe with a `seen`
 * set seeded ONLY from the alias-derived rows; values of custom-registered
 * models (/api/models/custom) never entered it, and the live-catalog merge
 * checked the same half-empty set. A model both custom-registered AND listed
 * by the node's /models endpoint therefore rendered twice — once with the
 * `custom` tag, once with capacity icons — and both rows were clickable.
 *
 * The fix threads one dedupe key through all three sources (normalized:
 * prefix-stripped, lower-cased — a custom id may differ from the live id in
 * case/prefix shape only). Custom wins over live (explicit registration);
 * live-only display fields (rateMultiplier/promotion) merge into the
 * surviving row so badges are not lost by deduping.
 *
 * Source-contract style per repo convention (vitest4+vite8 cannot import
 * JSX-in-.js).
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const abs = (rel) => fileURLToPath(new URL(`../../${rel}`, import.meta.url));
const src = readFileSync(abs("src/shared/components/ModelSelectModal.js"), "utf8");

// The compatible-node merge lives between `const registeredCustom =` (its
// customModels.filter by providerId) and the placeholder fallback that
// follows it in the same branch.
const branchStart = src.indexOf("const registeredCustom = customModels");
const branchEnd = src.indexOf("const modelsToShow = mergedModels.length > 0");
const branch = src.slice(branchStart, branchEnd);

describe("ModelSelectModal compatible-node custom/live dedupe", () => {
  it("no longer seeds the dedupe set with alias rows only", () => {
    // The old bug verbatim: `new Set(nodeModels.map((m) => m.value))` — a set
    // that never grows when custom rows are emitted.
    expect(branch).not.toMatch(/new Set\(nodeModels\.map/);
  });

  it("threads ONE dedupe set through alias, custom and live sources", () => {
    // A single set, and every emitted row is recorded in it exactly at its
    // emission point. Pin the variable identity, not just "a Set exists".
    const setDecl = branch.match(/const (\w+) = new Set\(\)/);
    expect(setDecl).toBeTruthy();
    const setName = setDecl[1];
    // custom rows must register into the set before being pushed…
    const customLoop = branch.slice(branch.indexOf("for (const m of registeredCustom)"), branch.indexOf("for (const m of nodeLiveModels)"));
    expect(customLoop).toContain(`${setName}.add(`);
    expect(customLoop).toContain("mergedModels.push");
    // …and live rows too (the set must have grown by then).
    const liveLoop = branch.slice(branch.indexOf("for (const m of nodeLiveModels)"));
    expect(liveLoop).toContain(`${setName}.add(`);
    expect(liveLoop).toContain("mergedModels.push");
  });

  it("dedupes on a NORMALIZED key (prefix-stripped, case-folded), not the raw value", () => {
    // The normalizer must strip the node prefix and lower-case; both the
    // membership check and the record go through it.
    expect(branch).toMatch(/toLowerCase\(\)/);
    // The live loop's existence check must reuse the same normalizer over the
    // accumulated rows — not a raw `!seen.has(`${nodePrefix}/${m.id}`)`.
    const liveLoop = branch.slice(branch.indexOf("for (const m of nodeLiveModels)"));
    expect(liveLoop).not.toContain("!seen.has(`${nodePrefix}/");
    expect(liveLoop).toMatch(/normalizeKey\(/);
  });

  it("keeps the CUSTOM row when custom and live collide", () => {
    // Custom rows carry isCustom (the `custom` tag); when a live row hits an
    // existing row it merges fields and skips — it must NOT push a second
    // row nor overwrite the custom tag.
    const liveLoop = branch.slice(branch.indexOf("for (const m of nodeLiveModels)"));
    expect(liveLoop).toMatch(/if \(\w+\) \{[\s\S]*?continue;/);
    expect(liveLoop).not.toContain("isCustom");
  });

  it("merges live-only display fields into the surviving row (badges survive dedupe)", () => {
    // rateMultiplier / originalRateMultiplier / promotion are merged into the
    // existing row when the live row collides — fill-if-absent, never
    // overwrite what alias/custom already decided.
    expect(branch).toMatch(/\["rateMultiplier", "originalRateMultiplier", "promotion"\]/);
    expect(branch).toMatch(/existing\[\w+\] === undefined && m\[\w+\] !== undefined/);
  });

  it("renders the rate badge on custom rows too (merged live fields are visible)", () => {
    // The render side: the badge is computed once and used by BOTH branches —
    // a merged custom row must show the rate badge it inherited from live.
    expect(src).toMatch(/const rateBadge = model\.isLive && typeof model\.rateMultiplier === "number"/);
    // The chip renderer has exactly two `{rateBadge}` uses — custom branch
    // (after the `custom` tag) and the plain branch.
    const renderSection = src.slice(src.indexOf("{isPlaceholder ? ("));
    const uses = renderSection.split("{rateBadge}").length - 1;
    expect(uses).toBe(2);
    // …and the custom branch's use sits after its `custom` tag.
    const customBranchRender = renderSection.slice(renderSection.indexOf("model.isCustom ?"));
    expect(customBranchRender.indexOf("{rateBadge}")).toBeLessThan(customBranchRender.indexOf("CapacityBadges"));
  });

  it("sticky provider headers no longer render beneath sibling chips (z-10)", () => {
    // 截图第二个问题：分组头文字被模型胶囊盖住。sticky 头不带 z-index 时，
    // 后渲染的兄弟元素与其同层叠加，胶囊会画在分组头文字上面。z-10 抬层。
    expect(src).toMatch(/sticky top-0 z-10 bg-surface py-0\.5/);
  });
});
