// P1 combo pipeline tests:
//   - validateComboPayload (dedupe, subset disabledModels, self-reference guard)
//   - resolveComboPlan (combo-disabled, global-disabled, alias canonicalization,
//     capacityAdapter global-disable filter, transport-breaker partition)
//   - dispatchComboChat (nested router support, cycle detection, depth guard,
//     router receives only healthy candidates, X-10Router-Combo-Trace header)
//   - settingsRepo atomic comboStrategyPatch helpers (set / rename / removeCardOrder)
import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const mockCombos = { getComboByName: vi.fn() };
const mockDisabled = { getDisabledModels: vi.fn(async () => ({})) };
const mockRouter = { runRouterDecision: vi.fn() };
const mockBreaker = {
  isTransportCooling: vi.fn(() => false),
  recordTransportFailure: vi.fn(() => ({ trips: 1, cooldownMs: 1000 })),
  recordTransportSuccess: vi.fn(),
  transportCoolingRemainingMs: vi.fn(() => 0),
  resetComboBreaker: vi.fn(),
  resetAllBreakers: vi.fn(),
  // combo.js 的 needsTransportProbe 会读熔断状态记录。
  _breakState: vi.fn(() => null),
};

vi.mock("@/lib/localDb", () => mockCombos);
vi.mock("@/lib/disabledModelsDb", () => mockDisabled);
vi.mock("@/sse/handlers/comboRouter.js", () => mockRouter);
vi.mock("../../src/sse/handlers/comboRouter.js", () => mockRouter);
vi.mock("open-sse/services/comboTransportBreaker.js", () => mockBreaker);

const { validateComboPayload } = await import("../../open-sse/services/combo/validate.js");
const { resolveComboPlan, dispatchComboChat, MAX_COMBO_DEPTH } = await import("../../src/sse/services/comboDispatch.js");
const { handleFusionChat } = await import("../../open-sse/services/combo.js");

const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });
const okJson = (text) => new Response(JSON.stringify({
  choices: [{ message: { content: text }, finish_reason: "stop" }],
}), { status: 200, headers: { "content-type": "application/json" } });

beforeEach(() => {
  mockCombos.getComboByName.mockReset();
  mockDisabled.getDisabledModels.mockReset().mockResolvedValue({});
  mockRouter.runRouterDecision.mockReset().mockResolvedValue(null);
  mockBreaker.isTransportCooling.mockReset().mockReturnValue(false);
});

describe("validateComboPayload", () => {
  it("deduplicates models, trims whitespace, and intersects disabledModels", () => {
    const out = validateComboPayload({
      name: "chat-free",
      models: ["  a/m1 ", "b/m2", "a/m1", ""],
      disabledModels: ["b/m2", "ghost/x", "b/m2"],
    }, { isCreate: true });
    expect(out.error).toBeUndefined();
    expect(out.models).toEqual(["a/m1", "b/m2"]);
    expect(out.disabledModels).toEqual(["b/m2"]);
  });

  it("rejects self-referencing combos", () => {
    const out = validateComboPayload({ name: "loop", models: ["loop", "a/m1"] }, { isCreate: true });
    expect(out.error).toContain("cannot reference itself");
  });

  it("prunes stale disabledModels when PUT updates models without sending disabledModels", () => {
    const out = validateComboPayload(
      { models: ["a/m1", "c/m3"] },
      { existing: { name: "x", models: ["a/m1", "b/m2"], disabledModels: ["b/m2", "a/m1"] } },
    );
    expect(out.disabledModels).toEqual(["a/m1"]);
  });
});

describe("resolveComboPlan", () => {
  it("filters duplicates, combo-disabled (alias-normalized), and global-disabled models", () => {
    const plan = resolveComboPlan({
      comboName: "chat-free",
      rawModels: ["cbai/glm-5.3-flash", "autoclaw-cn/zai_auto", "cbai/glm-5.3-flash", "dumate/glm-53-flash"],
      comboDisabledModels: ["codebuddy-intl/glm-5.3-flash"],
      globalDisabledByProvider: { "autoclaw-cn": ["zai_auto"] },
      settings: {},
    });
    expect(plan.activeModels).toEqual(["dumate/glm-53-flash"]);
    expect(plan.filteredOut).toEqual([
      { model: "cbai/glm-5.3-flash", reason: "combo-disabled" },
      { model: "autoclaw-cn/zai_auto", reason: "global-disabled" },
      { model: "cbai/glm-5.3-flash", reason: "duplicate" },
    ]);
  });

  it("partitions transport-cooled members to the back before router selection", () => {
    mockBreaker.isTransportCooling.mockImplementation((_, m) => m === "a/dead");
    const plan = resolveComboPlan({
      comboName: "chat-free",
      rawModels: ["a/dead", "b/live1", "c/live2"],
      settings: { comboStrategies: { "chat-free": { fallbackStrategy: "router", routerModel: "oc/jev-1.13-free" } } },
    });
    expect(plan.healthyModels).toEqual(["b/live1", "c/live2"]);
    expect(plan.cooledModels).toEqual(["a/dead"]);
    expect(plan.effectiveOrder).toEqual(["b/live1", "c/live2", "a/dead"]);
  });

  it("excludes comboDisabledModels from capacityAdapter and capabilityFallbacks pools (issue #258)", () => {
    const plan = resolveComboPlan({
      comboName: "outer",
      rawModels: ["openai/gpt-4o-mini"],
      comboDisabledModels: ["ds/deepseek-flash"],
      requiredCapabilities: new Set(["vision"]),
      settings: {
        capacityAdapter: {
          vision: {
            enabled: true,
            models: ["ds/deepseek-flash", "openai/gpt-4o"],
          },
        },
      },
    });
    expect(plan.adapterAdded).not.toContain("ds/deepseek-flash");
    expect(plan.capabilityFallbacks).not.toContain("ds/deepseek-flash");
    expect(plan.capabilityFallbacks).toContain("openai/gpt-4o");
  });

  it("expands nested combo members before checking capabilities so global pool does not jump ahead (issue #258)", () => {
    const plan = resolveComboPlan({
      comboName: "outer",
      rawModels: ["nested-vision"],
      requiredCapabilities: new Set(["vision"]),
      nestedComboModels: { "nested-vision": ["openai/gpt-4o"] },
      settings: {
        capacityAdapter: {
          vision: {
            enabled: true,
            models: ["google/gemini-2.5-flash"],
          },
        },
      },
    });
    expect(plan.adapterAdded).toEqual([]);
    expect(plan.effectiveOrder[0]).toBe("nested-vision");
    expect(plan.capabilityFallbacks).toContain("google/gemini-2.5-flash");
  });
});

describe("dispatchComboChat", () => {
  it("merges nested combo disabledModels and keeps nested vision combo at seat 1 (issue #258)", async () => {
    mockCombos.getComboByName.mockImplementation(async (name) => {
      if (name === "outer") return { name: "outer", models: ["inner-a"], disabledModels: [] };
      if (name === "inner-a") return { name: "inner-a", models: ["openai/gpt-4o", "ds/deepseek-flash"], disabledModels: ["ds/deepseek-flash"] };
      return null;
    });
    const handleSingleModelChat = vi.fn().mockResolvedValue(okJson("ok"));
    const res = await dispatchComboChat({
      comboName: "outer",
      body: { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] }] },
      settings: {
        capacityAdapter: {
          vision: {
            enabled: true,
            models: ["ds/deepseek-flash", "google/gemini-2.5-flash"],
          },
        },
      },
      log: logger(),
      handleSingleModelChat,
    });
    expect(res.status).toBe(200);
    expect(handleSingleModelChat.mock.calls[0][1]).toBe("inner-a");
    expect(handleSingleModelChat.mock.calls.map((c) => c[1])).not.toContain("ds/deepseek-flash");
  });

  it("sends only healthy, enabled candidates to runRouterDecision and attaches trace headers", async () => {
    mockCombos.getComboByName.mockResolvedValue({
      name: "chat-free",
      models: ["a/dead", "autoclaw-cn/zai_auto", "b/live1", "c/live2"],
      disabledModels: [],
    });
    mockDisabled.getDisabledModels.mockResolvedValue({ "autoclaw-cn": ["zai_auto"] });
    mockBreaker.isTransportCooling.mockImplementation((_, m) => m === "a/dead");
    mockRouter.runRouterDecision.mockResolvedValue("c/live2");

    const handleSingleModelChat = vi.fn().mockResolvedValue(okJson("hi from c/live2"));
    const res = await dispatchComboChat({
      comboName: "chat-free",
      body: { messages: [{ role: "user", content: "hi" }] },
      settings: { comboStrategies: { "chat-free": { fallbackStrategy: "router", routerModel: "oc/jev-1.13-free" } } },
      log: logger(),
      handleSingleModelChat,
    });

    expect(mockRouter.runRouterDecision).toHaveBeenCalledWith(expect.objectContaining({
      candidates: ["b/live1", "c/live2"],
    }));
    expect(handleSingleModelChat.mock.calls[0][1]).toBe("c/live2");
    expect(res.headers.get("X-10Router-Combo-Picked")).toBe("c/live2");
    expect(res.headers.get("X-10Router-Combo-Trace")).toContain("combo=chat-free");
    expect(res.headers.get("X-10Router-Combo-Trace")).toContain("pick=c/live2");
  });

  it("detects nested combo cycles and enforces MAX_COMBO_DEPTH", async () => {
    const resCycle = await dispatchComboChat({
      comboName: "combo-a",
      body: { messages: [] },
      log: logger(),
      handleSingleModelChat: vi.fn(),
      comboVisited: new Set(["combo-a"]),
      comboDepth: 1,
    });
    expect(resCycle.status).toBe(400);
    expect((await resCycle.json()).error.message).toContain("cycle");

    const resDepth = await dispatchComboChat({
      comboName: "combo-deep",
      body: { messages: [] },
      log: logger(),
      handleSingleModelChat: vi.fn(),
      comboDepth: MAX_COMBO_DEPTH,
    });
    expect(resDepth.status).toBe(400);
    expect((await resDepth.json()).error.message).toContain("depth limit");
  });

  it("returns explicit all-disabled 503 with trace header when every member is filtered out", async () => {
    mockCombos.getComboByName.mockResolvedValue({
      name: "empty-c",
      models: ["a/m1"],
      disabledModels: ["a/m1"],
    });
    const res = await dispatchComboChat({
      comboName: "empty-c",
      body: { messages: [] },
      log: logger(),
      handleSingleModelChat: vi.fn(),
    });
    expect(res.status).toBe(503);
    expect((await res.json()).error.message).toContain("disabled");
    expect(res.headers.get("X-10Router-Combo-Trace")).toContain("all-disabled");
  });
});

describe("handleFusionChat resilience", () => {
  it("falls back to first panel answer when judge fails, and ignores disabled judge", async () => {
    const log = logger();
    const handleSingleModel = vi.fn(async (_b, m) => {
      if (m === "j/broken") return new Response(JSON.stringify({ error: "judge down" }), { status: 500 });
      return okJson(`answer from ${m}`);
    });
    const res = await handleFusionChat({
      body: { messages: [{ role: "user", content: "q" }] },
      models: ["a/m1", "b/m2"],
      judgeModel: "j/broken",
      handleSingleModel,
      log,
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.choices[0].message.content).toBe("answer from a/m1");
  });
});

describe("settingsRepo atomic combo strategy helpers", () => {
  it("atomically sets, renames, and deletes comboStrategies and prunes comboCardOrder", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "10r-combo-strat-"));
    const prevDir = process.env.DATA_DIR;
    process.env.DATA_DIR = tmp;
    vi.resetModules();
    const db = await import("@/lib/db/index.js");
    await db.initDb();

    await db.setComboStrategyOverride("c1", { fallbackStrategy: "router", routerModel: "drex/drex-v1.5" });
    await db.setComboStrategyOverride("c2", { fallbackStrategy: "round-robin" });
    await db.updateSettings({ comboCardOrder: ["id-1", "id-2"] });

    await db.renameComboStrategyKey("c1", "c1-renamed");
    let s = await db.getSettings();
    expect(s.comboStrategies["c1"]).toBeUndefined();
    expect(s.comboStrategies["c1-renamed"]).toEqual({ fallbackStrategy: "router", routerModel: "drex/drex-v1.5" });
    expect(s.comboStrategies["c2"]).toEqual({ fallbackStrategy: "round-robin" });

    await db.setComboStrategyOverride("c2", null);
    await db.removeComboFromCardOrder("id-2");
    s = await db.getSettings();
    expect(s.comboStrategies["c2"]).toBeUndefined();
    expect(s.comboCardOrder).toEqual(["id-1"]);

    if (prevDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDir;
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows EBUSY tolerated */ }
  });
});
