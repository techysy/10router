import { describe, it, expect, vi, beforeEach } from "vitest";

const mockDb = {
  getComboById: vi.fn(),
  getSettings: vi.fn(async () => ({})),
};
const mockDisabled = { getDisabledModels: vi.fn(async () => ({})) };
const mockRouter = { runRouterDecisionWithMeta: vi.fn() };

vi.mock("@/lib/localDb", () => mockDb);
vi.mock("@/lib/disabledModelsDb", () => mockDisabled);
vi.mock("@/sse/handlers/comboRouter.js", () => mockRouter);

const { POST } = await import("../../src/app/api/combos/[id]/diagnose/route.js");

beforeEach(() => {
  mockDb.getComboById.mockReset();
  mockDb.getSettings.mockReset().mockResolvedValue({});
  mockDisabled.getDisabledModels.mockReset().mockResolvedValue({});
  mockRouter.runRouterDecisionWithMeta.mockReset();
});

describe("POST /api/combos/[id]/diagnose", () => {
  it("reports filteredOut reasons and effectiveOrder without calling the router by default", async () => {
    mockDb.getComboById.mockResolvedValue({
      id: "c1",
      name: "chat-free",
      models: ["cbai/glm-5.3-flash", "autoclaw-cn/zai_auto", "dumate/glm-53-flash"],
      disabledModels: ["cbai/glm-5.3-flash"],
    });
    mockDisabled.getDisabledModels.mockResolvedValue({ "autoclaw-cn": ["zai_auto"] });
    mockDb.getSettings.mockResolvedValue({
      comboStrategies: { "chat-free": { fallbackStrategy: "router", routerModel: "oc/jev-1.13-free" } },
    });

    const req = new Request("http://localhost/api/combos/c1/diagnose", {
      method: "POST",
      body: JSON.stringify({ prompt: "hello" }),
    });
    const res = await POST(req, { params: Promise.resolve({ id: "c1" }) });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.filteredOut).toEqual([
      { model: "cbai/glm-5.3-flash", reason: "combo-disabled" },
      { model: "autoclaw-cn/zai_auto", reason: "global-disabled" },
    ]);
    expect(json.effectiveOrder).toEqual(["dumate/glm-53-flash"]);
    expect(mockRouter.runRouterDecisionWithMeta).not.toHaveBeenCalled();
  });

  it("dry-runs runRouterDecisionWithMeta only when runRouter=true", async () => {
    mockDb.getComboById.mockResolvedValue({
      id: "c1",
      name: "chat-free",
      models: ["a/m1", "b/m2"],
      disabledModels: [],
    });
    mockDb.getSettings.mockResolvedValue({
      comboStrategies: { "chat-free": { fallbackStrategy: "router", routerModel: "drex/drex-v1.5" } },
    });
    mockRouter.runRouterDecisionWithMeta.mockResolvedValue({
      picked: "b/m2",
      meta: { confidence: 0.91, runnerUp: "a/m1", runnerUpP: 0.09 },
      candidateCount: 2,
    });

    const req = new Request("http://localhost/api/combos/c1/diagnose", {
      method: "POST",
      body: JSON.stringify({ prompt: "write tests", runRouter: true }),
    });
    const res = await POST(req, { params: Promise.resolve({ id: "c1" }) });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.routerDecision.picked).toBe("b/m2");
    expect(json.routerDecision.meta.confidence).toBeCloseTo(0.91, 2);
  });

  it("keeps a stale routerModel inert under a non-router strategy, even with runRouter=true", async () => {
    // Switching a combo from "router" back to another strategy keeps routerModel in the
    // override (handleSetComboStrategy merges). The API still reports it as data, but the
    // strategy stays what the override says and the router must never be dry-run.
    mockDb.getComboById.mockResolvedValue({
      id: "c1",
      name: "mirasim",
      models: ["a/m1", "b/m2"],
      disabledModels: [],
    });
    mockDb.getSettings.mockResolvedValue({
      comboStrategies: { mirasim: { fallbackStrategy: "fallback", routerModel: "drex/drex-latest", retryOnEmpty: true } },
    });

    const req = new Request("http://localhost/api/combos/c1/diagnose", {
      method: "POST",
      body: JSON.stringify({ prompt: "hi", runRouter: true }),
    });
    const res = await POST(req, { params: Promise.resolve({ id: "c1" }) });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.comboStrategy).toBe("fallback");
    expect(json.routerModel).toBe("drex/drex-latest");
    expect(json.routerDecision).toBeNull();
    expect(mockRouter.runRouterDecisionWithMeta).not.toHaveBeenCalled();
  });
});
