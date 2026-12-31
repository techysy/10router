import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const abs = (rel) => fileURLToPath(new URL(`../../${rel}`, import.meta.url));
const read = (rel) => readFileSync(abs(rel), "utf8");

// ── Shared hoisted mocks for route & handler tests ─────────────────────────
const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(async () => ({})),
  updateSettings: vi.fn(async (patch) => ({ promptTokenHardLimit: null, ...patch })),
  getCustomModels: vi.fn(async () => []),
  getCombos: vi.fn(async () => []),
  getProviderConnections: vi.fn(async () => []),
  getAllModelCaps: vi.fn(async () => ({})),
  maybeCompactChatBody: vi.fn(async () => false),
  handleChatCore: vi.fn(async () => ({ success: true, response: Response.json({ ok: true }) })),
  getModelInfo: vi.fn(async (modelStr) => ({
    provider: modelStr.split("/")[0],
    model: modelStr.split("/")[1] || modelStr,
  })),
  callOrder: [],
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: mocks.getSettings,
  updateSettings: mocks.updateSettings,
  setProviderStrategyOverride: vi.fn(),
  setComboStrategyOverride: vi.fn(),
  getChannelBlock: vi.fn(async () => null),
  getProviderConnectionById: vi.fn(async () => null),
  updateProviderConnection: vi.fn(async () => {}),
  getCustomModels: mocks.getCustomModels,
  getCombos: mocks.getCombos,
  getProviderConnections: mocks.getProviderConnections,
}));
vi.mock("@/lib/modelCapsDb", () => ({
  getAllModelCaps: mocks.getAllModelCaps,
}));
vi.mock("@/lib/network/outboundProxy", () => ({
  applyOutboundProxyEnv: vi.fn(),
}));
vi.mock("@/lib/updateCheck", () => ({
  isAutoUpdateCheckEnabled: vi.fn(() => true),
  syncUpdateCheckMarker: vi.fn(),
}));
vi.mock("@/lib/auth/dashboardSession", () => ({
  hasOwnDashboardCredential: vi.fn(() => true),
  setDashboardAuthCookie: vi.fn(),
}));
vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({})),
}));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: vi.fn(async () => ({ connectionId: "conn-test", accessToken: "sk-test", isActive: true })),
  markAccountUnavailable: vi.fn(),
  clearAccountError: vi.fn(),
  invalidateQuotaCache: vi.fn(),
  extractApiKey: vi.fn(() => null),
  isValidApiKey: vi.fn(async () => true),
  checkApiKeyDailyLimit: vi.fn(async () => null),
  checkApiKeyModelAccess: vi.fn(async () => null),
}));
vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({
  handleChatCore: mocks.handleChatCore,
}));
vi.mock("open-sse/utils/bypassHandler.js", () => ({
  handleBypassRequest: vi.fn(() => null),
}));
vi.mock("open-sse/services/combo.js", () => ({
  handleComboChat: vi.fn(),
  handleFusionChat: vi.fn(),
  detectRequiredCapabilities: vi.fn(() => []),
  getProviderRotatedModels: vi.fn((m) => m),
  isModelGloballyDisabled: vi.fn(() => false),
  filterDisabledComboModels: vi.fn((m) => m),
  resetComboRotation: vi.fn(),
  getComboModels: async () => null,
}));
vi.mock("open-sse/services/sessionAffinity.js", () => ({
  accountSessions: { reset: vi.fn() },
  createRoutingIdentity: vi.fn(() => null),
  routingCaller: vi.fn(() => null),
}));
vi.mock("../../src/sse/services/model.js", () => ({
  getModelInfo: mocks.getModelInfo,
  getComboModels: async () => null,
}));
vi.mock("open-sse/services/capacityAdapter.js", () => ({
  augmentModelsWithCapacityAdapter: vi.fn((m) => m),
  withCapacityAdapterStripping: vi.fn((fn) => fn),
  getActiveAdapterStrategy: vi.fn(() => null),
  getCapabilityFallbackModels: vi.fn(() => []),
  modelSatisfiesCapabilities: vi.fn(() => true),
}));
vi.mock("@/sse/services/optimizerInternal.js", () => ({
  isVerifiedOptimizerRequest: vi.fn(async () => false),
}));

const {
  DEFAULT_PROMPT_TOKEN_HARD_LIMIT,
  mergeWithDefaults,
  normalizePromptTokenHardLimit,
} = await import("@/lib/db/repos/settingsRepo.js");
const autoCompact = await import("@/sse/services/autoCompact.js");
const {
  resolvePromptTokenHardLimit,
  resolveModelWindow,
  invalidateWindowCache,
  INTERNAL_COMPACTION_HEADER,
} = autoCompact;
const { PATCH } = await import("@/app/api/settings/route.js");

describe("settingsRepo promptTokenHardLimit", () => {
  it("defaults to null (auto mode) while preserving explicit 0 and positive integers", () => {
    expect(DEFAULT_PROMPT_TOKEN_HARD_LIMIT).toBe(200000);
    expect(mergeWithDefaults({}).promptTokenHardLimit).toBeNull();
    expect(mergeWithDefaults({ promptTokenHardLimit: 0 }).promptTokenHardLimit).toBe(0);
    expect(mergeWithDefaults({ promptTokenHardLimit: 350000 }).promptTokenHardLimit).toBe(350000);
    expect(mergeWithDefaults({ promptTokenHardLimit: null }).promptTokenHardLimit).toBeNull();
  });

  it("normalizes invalid values to null", () => {
    expect(normalizePromptTokenHardLimit(undefined)).toBeNull();
    expect(normalizePromptTokenHardLimit("")).toBeNull();
    expect(normalizePromptTokenHardLimit(-1)).toBeNull();
    expect(normalizePromptTokenHardLimit(1.5)).toBeNull();
    expect(normalizePromptTokenHardLimit("200000")).toBeNull();
    expect(normalizePromptTokenHardLimit(Number.NaN)).toBeNull();
    expect(normalizePromptTokenHardLimit(Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe("resolvePromptTokenHardLimit & resolveModelWindow", () => {
  beforeEach(() => {
    invalidateWindowCache();
    mocks.getCustomModels.mockResolvedValue([]);
    mocks.getCombos.mockResolvedValue([]);
    mocks.getProviderConnections.mockResolvedValue([]);
    mocks.getAllModelCaps.mockResolvedValue({});
  });

  it("follows large model contextWindow in auto mode and keeps 200k floor otherwise", () => {
    expect(resolvePromptTokenHardLimit({ configuredLimit: null, modelContextWindow: 1000000 })).toEqual({
      limit: 1000000,
      source: "model-window",
    });
    expect(resolvePromptTokenHardLimit({ configuredLimit: null, modelContextWindow: 128000 })).toEqual({
      limit: 200000,
      source: "default",
    });
    expect(resolvePromptTokenHardLimit({ configuredLimit: undefined, modelContextWindow: null })).toEqual({
      limit: 200000,
      source: "default",
    });
  });

  it("honors explicit 0 (disabled) and custom caps even for 1M models", () => {
    expect(resolvePromptTokenHardLimit({ configuredLimit: 0, modelContextWindow: 1000000 })).toEqual({
      limit: 0,
      source: "disabled",
    });
    expect(resolvePromptTokenHardLimit({ configuredLimit: 150000, modelContextWindow: 1000000 })).toEqual({
      limit: 150000,
      source: "custom",
    });
    expect(resolvePromptTokenHardLimit({ configuredLimit: 200000, modelContextWindow: 1000000 })).toEqual({
      limit: 200000,
      source: "custom",
    });
  });

  it("resolves cbcn/deepseek-v4.1-flash to 1M contextWindow", async () => {
    const win = await resolveModelWindow("cbcn/deepseek-v4.1-flash");
    expect(win?.contextWindow).toBe(1000000);
  });

  it("resolves combo contextWindow as min by default and max when comboStrategy='max'", async () => {
    mocks.getCombos.mockResolvedValue([
      { name: "inner", models: ["cbcn/deepseek-v4.1-flash"] },
      { name: "mixed", models: ["openai/gpt-4o", "inner"] },
    ]);
    const minWin = await resolveModelWindow("mixed");
    const maxWin = await resolveModelWindow("mixed", { comboStrategy: "max" });
    expect(minWin?.contextWindow).toBeLessThan(1000000);
    expect(maxWin?.contextWindow).toBe(1000000);
  });
});

describe("PATCH /api/settings promptTokenHardLimit validation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const patch = (body) => PATCH({ json: async () => body });

  it("accepts null, 0, and positive safe integers", async () => {
    for (const valid of [null, 0, 1, 200000, 1000000]) {
      const res = await patch({ promptTokenHardLimit: valid });
      expect(res.status).toBe(200);
      expect(mocks.updateSettings).toHaveBeenLastCalledWith({ promptTokenHardLimit: valid });
    }
  });

  it("rejects negative, fractional, string, boolean, object, NaN, and Infinity values with 400", async () => {
    for (const invalid of [-1, 1.5, "200000", "", true, {}, Number.NaN, Number.POSITIVE_INFINITY]) {
      const res = await patch({ promptTokenHardLimit: invalid });
      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.code).toBe("INVALID_PROMPT_TOKEN_HARD_LIMIT");
    }
    expect(mocks.updateSettings).not.toHaveBeenCalled();
  });
});

describe("handleChat hard limit ordering and auto/custom behavior", () => {
  let handleChat;

  beforeEach(async () => {
    vi.resetModules();
    mocks.callOrder.length = 0;
    mocks.handleChatCore.mockClear();
    mocks.getSettings.mockReset().mockResolvedValue({ promptTokenHardLimit: null });
    mocks.maybeCompactChatBody.mockReset().mockImplementation(async () => {
      mocks.callOrder.push("compact");
      return false;
    });
    vi.doMock("@/sse/services/autoCompact.js", async () => {
      const actual = await vi.importActual("@/sse/services/autoCompact.js");
      return {
        ...actual,
        maybeCompactChatBody: mocks.maybeCompactChatBody,
      };
    });
    ({ handleChat } = await import("../../src/sse/handlers/chat.js"));
    invalidateWindowCache();
    mocks.getCustomModels.mockResolvedValue([]);
    mocks.getCombos.mockResolvedValue([]);
    mocks.getProviderConnections.mockResolvedValue([]);
    mocks.getAllModelCaps.mockResolvedValue({});
  });

  afterEach(() => {
    vi.doUnmock("@/sse/services/autoCompact.js");
  });

  const makeReq = (body, headers = {}) => new Request("http://localhost:20128/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

  it("allows cbcn/deepseek-v4.1-flash requests above 200k in auto mode", async () => {
    const body = {
      model: "cbcn/deepseek-v4.1-flash",
      messages: [{ role: "user", content: "a".repeat(850000) }], // ~212.5k est tokens
    };
    const res = await handleChat(makeReq(body), { endpoint: "/v1/chat/completions", body, headers: {} });
    expect(res.status).toBe(200);
    expect(mocks.maybeCompactChatBody).toHaveBeenCalledTimes(1);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(1);
  });

  it("runs auto-compaction before checking the hard limit and passes when compaction shrinks the body", async () => {
    mocks.getSettings.mockResolvedValue({ promptTokenHardLimit: 1000 });
    mocks.maybeCompactChatBody.mockImplementation(async ({ body }) => {
      mocks.callOrder.push("compact");
      body.messages = [{ role: "user", content: "short summary" }];
      return true;
    });
    const body = {
      model: "cbcn/deepseek-v4.1-flash",
      messages: [{ role: "user", content: "a".repeat(12000) }], // ~3k est tokens > 1000
    };
    const res = await handleChat(makeReq(body), { endpoint: "/v1/chat/completions", body, headers: {} });
    expect(res.status).toBe(200);
    expect(mocks.callOrder).toEqual(["compact"]);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(1);
  });

  it("reports the compacted estimate when the summary still exceeds a custom limit", async () => {
    mocks.getSettings.mockResolvedValue({ promptTokenHardLimit: 1000 });
    const summary = [{ role: "user", content: "a".repeat(6000) }];
    mocks.maybeCompactChatBody.mockImplementation(async ({ body }) => {
      body.messages = summary;
      return true;
    });
    const body = {
      model: "cbcn/deepseek-v4.1-flash",
      messages: [{ role: "user", content: "a".repeat(12000) }],
    };
    const res = await handleChat(makeReq(body), { endpoint: "/v1/chat/completions", body, headers: {} });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatchObject({
      type: "context_length_exceeded",
      estimatedTokens: autoCompact.estimateRequestTokens({ messages: summary }, "openai"),
      configuredLimit: 1000,
      hardLimit: 1000,
      limitSource: "custom",
    });
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });

  it("enforces explicit positive hardLimit even for 1M models and skips when set to 0", async () => {
    mocks.getSettings.mockResolvedValue({ promptTokenHardLimit: 200000 });
    const body = {
      model: "cbcn/deepseek-v4.1-flash",
      messages: [{ role: "user", content: "a".repeat(850000) }],
    };
    const rejected = await handleChat(makeReq(body), { endpoint: "/v1/chat/completions", body, headers: {} });
    expect(rejected.status).toBe(400);
    const data = await rejected.json();
    expect(data.error.hardLimit).toBe(200000);
    expect(data.error.limitSource).toBe("custom");
    expect(mocks.handleChatCore).not.toHaveBeenCalled();

    mocks.getSettings.mockResolvedValue({ promptTokenHardLimit: 0 });
    const allowed = await handleChat(makeReq(body), { endpoint: "/v1/chat/completions", body, headers: {} });
    expect(allowed.status).toBe(200);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(1);
  });

  it("skips hard limit on internal compaction summary calls", async () => {
    mocks.getSettings.mockResolvedValue({ promptTokenHardLimit: 100 });
    const body = {
      model: "cbcn/deepseek-v4.1-flash",
      messages: [{ role: "user", content: "a".repeat(4000) }],
    };
    const res = await handleChat(
      makeReq(body, { [INTERNAL_COMPACTION_HEADER]: "1" }),
      { endpoint: "/v1/chat/completions", body, headers: { [INTERNAL_COMPACTION_HEADER]: "1" } },
    );
    expect(res.status).toBe(200);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(1);
  });

  it("rejects cbcn/deepseek-v4.1-flash above 1M in auto mode and fails open on estimation errors", async () => {
    const over1M = {
      model: "cbcn/deepseek-v4.1-flash",
      messages: [{ role: "user", content: "a".repeat(4000400) }], // ~1,000,108 est tokens > 1M
    };
    const rejected = await handleChat(makeReq(over1M), { endpoint: "/v1/chat/completions", body: over1M, headers: {} });
    expect(rejected.status).toBe(400);
    const data = await rejected.json();
    expect(data.error.hardLimit).toBe(1000000);
    expect(data.error.configuredLimit).toBeNull();
    expect(data.error.limitSource).toBe("model-window");
    expect(mocks.handleChatCore).not.toHaveBeenCalled();

    // Fail-open when estimateRequestTokens throws
    vi.resetModules();
    vi.doMock("@/sse/services/autoCompact.js", async () => {
      const actual = await vi.importActual("@/sse/services/autoCompact.js");
      return {
        ...actual,
        maybeCompactChatBody: mocks.maybeCompactChatBody,
        estimateRequestTokens: () => { throw new Error("boom"); },
      };
    });
    const { handleChat: handleChatWithFault } = await import("../../src/sse/handlers/chat.js");
    const small = { model: "cbcn/deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] };
    const passed = await handleChatWithFault(makeReq(small), { endpoint: "/v1/chat/completions", body: small, headers: {} });
    expect(passed.status).toBe(200);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(1);
  });
});

describe("settings UI and i18n wiring", () => {
  it("exposes promptTokenHardLimit in Settings page with zh-CN/zh-TW translations", () => {
    const pageSrc = read("src/app/(dashboard)/dashboard/profile/page.js");
    expect(pageSrc).toContain('translate("Request Limits")');
    expect(pageSrc).toContain('translate("Prompt token hard limit")');
    expect(pageSrc).toContain("promptTokenHardLimit: nextValue");

    const requiredKeys = [
      "Auto",
      "Request Limits",
      "Prompt token hard limit",
      "Checked after auto-compaction. Leave blank for auto (follows model context window, 200,000 minimum), enter 0 to disable, or set a fixed token cap.",
      "Enter a non-negative integer, 0 to disable, or leave blank for auto",
      "Prompt token hard limit reset to auto",
      "Prompt token hard limit disabled",
      "Prompt token hard limit saved",
      "Failed to save prompt token hard limit",
    ];
    for (const lang of ["zh-CN", "zh-TW"]) {
      const dict = JSON.parse(read(`public/i18n/literals/${lang}.json`));
      for (const key of requiredKeys) {
        expect(dict[key], `${lang} missing ${key}`).toBeTruthy();
      }
    }
  });
});
