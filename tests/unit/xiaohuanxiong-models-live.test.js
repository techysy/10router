import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getProviderNodes: vi.fn(),
  getCombos: vi.fn(),
  getCustomModels: vi.fn(),
  getModelAliases: vi.fn(),
  getDisabledModels: vi.fn(),
  getSettings: vi.fn(),
  getAllModelCaps: vi.fn(),
  resolveXiaohuanxiongModels: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  getProviderNodes: mocks.getProviderNodes,
  getCombos: mocks.getCombos,
  getCustomModels: mocks.getCustomModels,
  getModelAliases: mocks.getModelAliases,
  getSettings: mocks.getSettings,
}));
vi.mock("@/lib/modelCapsDb", () => ({ getAllModelCaps: mocks.getAllModelCaps }));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: mocks.getDisabledModels }));
vi.mock("../../open-sse/services/xiaohuanxiongModels.js", () => ({
  resolveXiaohuanxiongModels: mocks.resolveXiaohuanxiongModels,
}));

const LLM = "llm";
const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");

describe("buildModelsList — xiaohuanxiong live model discovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getProviderConnections.mockResolvedValue([]);
    mocks.getProviderNodes.mockResolvedValue([]);
    mocks.getCombos.mockResolvedValue([]);
    mocks.getCustomModels.mockResolvedValue([]);
    mocks.getModelAliases.mockResolvedValue({});
    mocks.getDisabledModels.mockResolvedValue({});
    mocks.getAllModelCaps.mockResolvedValue({});
    mocks.resolveXiaohuanxiongModels.mockResolvedValue(null);
  });

  it("lists live models under the xhx alias with discovered limits and tags", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      {
        id: "xhx-conn",
        provider: "xiaohuanxiong",
        isActive: true,
        accessToken: "iam-token",
        providerSpecificData: {},
      },
    ]);
    mocks.resolveXiaohuanxiongModels.mockResolvedValue({
      models: [
        {
          id: "raccoon-090dd3",
          name: "Raccoon 090dd3",
          tags: ["vision", "reasoning"],
          isVL: true,
          isReasoning: true,
          contextLength: 256000,
          maxOutputTokens: 16384,
          rateMultiplier: 0,
        },
        {
          id: "brand-new-xhx-model",
          name: "Brand New",
          tags: ["vision"],
          isVL: true,
          isReasoning: false,
          contextLength: 1000000,
          maxOutputTokens: 65535,
          rateMultiplier: 0.8,
        },
        { id: "no-tags", name: "No Tags" },
      ],
    });

    const models = await buildModelsList([LLM]);
    expect(mocks.resolveXiaohuanxiongModels).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: "xhx-conn",
        provider: "xiaohuanxiong",
        accessToken: "iam-token",
      }),
    );

    const fresh = models.find((m) => m.id === "xhx/brand-new-xhx-model");
    expect(fresh).toBeDefined();
    expect(fresh.context_length).toBe(1000000);
    expect(fresh.context_window).toBe(1000000);
    expect(fresh.max_completion_tokens).toBe(65535);
    expect(fresh.capabilities).toMatchObject({
      contextWindow: 1000000,
      maxOutput: 65535,
      vision: true,
      reasoning: false,
      tools: true,
    });

    const existing = models.find((m) => m.id === "xhx/raccoon-090dd3");
    expect(existing).toBeDefined();
    expect(existing.capabilities).toMatchObject({
      contextWindow: 256000,
      maxOutput: 16384,
      vision: true,
      reasoning: true,
      tools: true,
    });

    expect(models.find((m) => m.id === "xhx/no-tags")).toBeDefined();
    expect(models.some((m) => m.id === "xhx/sn-glm-5-3")).toBe(false);
  });

  it("keeps the static roster when the live catalogue is unavailable", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      {
        id: "xhx-down",
        provider: "xiaohuanxiong",
        isActive: true,
        accessToken: "expired",
        providerSpecificData: {},
      },
    ]);

    const models = await buildModelsList([LLM]);
    expect(models.some((m) => m.id === "xhx/raccoon-090dd3")).toBe(true);
    expect(models.some((m) => m.id === "xhx/sn-glm-5-3")).toBe(true);
  });
});
