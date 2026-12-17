// TeleAI 开放平台在 /v1/models 的可用性契约：
// 宿主持有模型目录（引擎 registry 里没有 teleai），如果这条路径不回落到宿主
// 目录，账号连上后客户端拿到的模型列表里就没有任何 teleai/*，等于“连了但用不了”。
// TeleAgent 只有门户签到、没有聊天适配器，必须**不**出现在这里。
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

const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");
const { TELEAI_PROVIDER_MODELS, LOCAL_PROVIDER_MODELS } = await import(
  "../../src/shared/constants/teleaiProviders.js"
);

const LLM_KIND = "llm";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getProviderNodes.mockResolvedValue([]);
  mocks.getCombos.mockResolvedValue([]);
  mocks.getCustomModels.mockResolvedValue([]);
  mocks.getModelAliases.mockResolvedValue({});
  mocks.getDisabledModels.mockResolvedValue({});
  mocks.getAllModelCaps.mockResolvedValue({});
  mocks.getSettings.mockResolvedValue({});
});

describe("TeleAI 模型目录", () => {
  it("开放平台目录覆盖官方 4 个 Chat Completions 模型，且大小写原样", () => {
    expect(TELEAI_PROVIDER_MODELS.map((m) => m.id)).toEqual([
      "Xing4.1-Preview",
      "Xing4.0-29B-A4B",
      "Xing4.0-29B-Intent",
      "TeleChat3-438B-A24B",
    ]);
  });

  it("有 teleai 连接时 /v1/models 列出 teleai/<model>（owned_by=teleai）", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      { id: "teleai-1", provider: "teleai", authType: "apikey", apiKey: "sk-teleai", isActive: true, providerSpecificData: {} },
    ]);

    const models = await buildModelsList([LLM_KIND]);
    const teleai = models.filter((m) => m.id.startsWith("teleai/"));

    expect(teleai.map((m) => m.id)).toEqual(TELEAI_PROVIDER_MODELS.map((m) => `teleai/${m.id}`));
    expect(teleai.every((m) => m.owned_by === "teleai")).toBe(true);
  });

  it("尊重用户禁用的模型（disabled 列表生效）", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      { id: "teleai-1", provider: "teleai", authType: "apikey", apiKey: "sk-teleai", isActive: true, providerSpecificData: {} },
    ]);
    mocks.getDisabledModels.mockResolvedValue({ teleai: ["Xing4.0-29B-Intent"] });

    const ids = (await buildModelsList([LLM_KIND])).map((m) => m.id);
    expect(ids).toContain("teleai/Xing4.1-Preview");
    expect(ids).not.toContain("teleai/Xing4.0-29B-Intent");
  });

  it("TeleAgent 不出现在 /v1/models（只有门户签到，没有聊天端点）", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      { id: "teleagent-1", provider: "teleagent", authType: "cookie", apiKey: "operationToken=x", isActive: true, providerSpecificData: {} },
    ]);

    const ids = (await buildModelsList([LLM_KIND])).map((m) => m.id);
    expect(ids.some((id) => id.startsWith("teleagent/"))).toBe(false);
  });

  it("宿主目录本身仍保留 TeleAgent 条目给供应商管理页展示", () => {
    expect(LOCAL_PROVIDER_MODELS.teleagent.map((m) => m.id)).toEqual([
      "chat-pro",
      "chat-flagship",
      "chat-flash",
      "chat-lite",
      "chat-nano",
    ]);
  });
});
