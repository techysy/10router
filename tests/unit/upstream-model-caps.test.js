/**
 * Unified model-limits fix (2026-12-16, SubQ report):
 *  - compatible (hand-made) node model rows get the same caps editor as
 *    registry providers, pinned under the display prefix combo members use;
 *  - upstream /models entries that report a window/output are parsed by one
 *    shared helper and stored on the custom row at import;
 *  - combo aggregation reads the custom row's auto-detected values, with a
 *    manual pin still winning.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { parseUpstreamModelCaps, withUpstreamModelCaps } from "@/shared/utils/upstreamModelCaps";

const abs = (rel) => fileURLToPath(new URL(`../../${rel}`, import.meta.url));
const read = (rel) => readFileSync(abs(rel), "utf8");

describe("parseUpstreamModelCaps — field spellings", () => {
  it("reads the common context/output spellings", () => {
    expect(parseUpstreamModelCaps({ context_length: 4194304 })).toEqual({ contextWindow: 4194304 });
    expect(parseUpstreamModelCaps({ context_window: 200000, max_output_tokens: 64000 }))
      .toEqual({ contextWindow: 200000, maxOutput: 64000 });
    expect(parseUpstreamModelCaps({ max_model_len: 131072 })).toEqual({ contextWindow: 131072 });
    expect(parseUpstreamModelCaps({ max_context_length: 1000000, max_completion_tokens: 128000 }))
      .toEqual({ contextWindow: 1000000, maxOutput: 128000 });
    expect(parseUpstreamModelCaps({ contextWindow: 256000, maxOutput: 32000 }))
      .toEqual({ contextWindow: 256000, maxOutput: 32000 });
    expect(parseUpstreamModelCaps({ contextLength: 128000, maxOutputTokens: 8192 }))
      .toEqual({ contextWindow: 128000, maxOutput: 8192 });
    expect(parseUpstreamModelCaps({ max_input_tokens: 200000 })).toEqual({ contextWindow: 200000 });
    expect(parseUpstreamModelCaps({ input_token_limit: 1048576, output_token_limit: 65536 }))
      .toEqual({ contextWindow: 1048576, maxOutput: 65536 });
  });

  it("reads nested top_provider / limits blocks", () => {
    expect(parseUpstreamModelCaps({ top_provider: { context_length: 262144, max_completion_tokens: 32768 } }))
      .toEqual({ contextWindow: 262144, maxOutput: 32768 });
    expect(parseUpstreamModelCaps({ limits: { max_model_len: 65536 } }))
      .toEqual({ contextWindow: 65536 });
  });

  it("returns {} when upstream reports nothing (SubQ shape)", () => {
    expect(parseUpstreamModelCaps({
      id: "subq-savant-1.4", name: "SubQ Savant 1.4",
      object: "model", created: 0, owned_by: "subquadratic",
    })).toEqual({});
    expect(parseUpstreamModelCaps(null)).toEqual({});
    expect(parseUpstreamModelCaps({ context_length: 0, max_output_tokens: -1 })).toEqual({});
    expect(parseUpstreamModelCaps({ context_length: "not-a-number" })).toEqual({});
  });

  it("coerces numeric strings and floors", () => {
    expect(parseUpstreamModelCaps({ context_length: "4194304" })).toEqual({ contextWindow: 4194304 });
  });

  it("withUpstreamModelCaps attaches caps, preserves raw fields", () => {
    const [m] = withUpstreamModelCaps([{ id: "x", context_length: 1000 }]);
    expect(m).toMatchObject({ id: "x", context_length: 1000, contextWindow: 1000 });
    expect(withUpstreamModelCaps(null)).toEqual([]);
  });
});

describe("compatible-node caps wiring", () => {
  const section = read("src/app/(dashboard)/dashboard/providers/[id]/CompatibleModelsSection.js");
  const page = read("src/app/(dashboard)/dashboard/providers/[id]/page.js");
  const route = read("src/app/api/providers/[id]/models/route.js");
  const v1 = read("src/app/api/v1/models/route.js");

  it("reuses the ModelRow caps editor on compatible rows", () => {
    expect(section).toContain('import { CapsEditor } from "./ModelRow"');
    expect(section).toContain("<CapsEditor");
    expect(read("src/app/(dashboard)/dashboard/providers/[id]/ModelRow.js"))
      .toContain("export function CapsEditor");
  });

  it("page hands caps handlers to the compatible section and pins by prefix", () => {
    expect(page).toContain("onSaveCaps={handleSaveModelCaps}");
    expect(page).toContain("isCompatible ? providerDisplayAlias : providerStorageAlias");
  });

  it("import stores upstream caps and refreshes known rows without toggling", () => {
    expect(section).toContain("parseUpstreamModelCaps(model)");
    expect(section).toContain("onAddCustomModel(modelId, undefined, caps)");
    expect(section).toContain("onAddCustomModel(modelId, false, caps)");
  });

  it("models route normalizes caps for compatible + generic paths", () => {
    expect(route.match(/withUpstreamModelCaps\(/g)?.length).toBeGreaterThanOrEqual(3);
  });

  it("combo aggregation falls back to custom-row caps, pin first", () => {
    const resolver = v1.slice(v1.indexOf("const resolvePinnedCaps"));
    expect(resolver.indexOf("capsOverrides[alias]")).toBeLessThan(resolver.indexOf("customCapsByFull.get(fullId)"));
    expect(v1).toContain("prefixToProvider");
  });
});
