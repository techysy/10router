// The compact-model override (claudeCompact.js) is only honored on a genuinely
// marked Claude Code compaction request, the target must pass key access, the
// private header never reaches upstream, and a normal turn keeps its model.
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  checkApiKeyModelAccess: vi.fn(async () => null),
  handleChatCore: vi.fn(async () => ({ success: true, response: Response.json({ ok: true }) })),
  getModelInfo: vi.fn(async (modelStr) => ({ provider: modelStr.split("/")[0], model: modelStr.split("/")[1] || modelStr })),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: vi.fn(async () => ({})),
  getChannelBlock: vi.fn(async () => null),
  getProviderConnectionById: vi.fn(async () => null),
  updateProviderConnection: vi.fn(async () => {}),
}));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: vi.fn(async () => ({ connectionId: "conn-test", accessToken: "sk-test", isActive: true })),
  markAccountUnavailable: vi.fn(),
  clearAccountError: vi.fn(),
  invalidateQuotaCache: vi.fn(),
  extractApiKey: vi.fn(() => null),
  isValidApiKey: vi.fn(async () => true),
  checkApiKeyDailyLimit: vi.fn(async () => null),
  checkApiKeyModelAccess: mocks.checkApiKeyModelAccess,
}));
vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({
  handleChatCore: mocks.handleChatCore,
}));
vi.mock("@/sse/services/autoCompact.js", () => ({
  maybeCompactChatBody: vi.fn(async () => false),
  estimateRequestTokens: vi.fn(() => 100),
  detectChatFormat: vi.fn(() => "claude"),
  resolveModelWindow: vi.fn(async () => null),
  resolvePromptTokenHardLimit: vi.fn(() => ({ limit: 200000, source: "default" })),
  DEFAULT_PROMPT_TOKEN_HARD_LIMIT: 200000,
  INTERNAL_COMPACTION_HEADER: "x-10r-internal-compaction",
}));
vi.mock("open-sse/utils/bypassHandler.js", () => ({
  handleBypassRequest: vi.fn(() => null),
}));
vi.mock("open-sse/services/combo.js", () => ({
  handleComboChat: vi.fn(),
  handleFusionChat: vi.fn(),
  detectRequiredCapabilities: vi.fn(() => ({})),
  getComboModels: async () => null,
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
}));
vi.mock("../services/tokenRefresh.js", () => ({
  updateProviderCredentials: vi.fn(),
  checkAndRefreshToken: vi.fn(),
  persistRefreshedCredentials: vi.fn(),
  markConnectionNeedsReauth: vi.fn(),
}));

const { handleChat } = await import("../../src/sse/handlers/chat.js");

const CLAUDE_HEADERS = {
  "user-agent": "claude-cli/2.1.273 (external, cli)",
  "x-claude-code-compaction": "auto",
};
const CLAUDE_BODY = {
  model: "claude/fable-5",
  messages: [{ role: "user", content: "hello" }],
  system: "be brief",
  max_tokens: 64,
};
const messagesRequest = (headers = {}, body = CLAUDE_BODY) => new Request("http://localhost:20128/v1/messages", {
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

afterEach(() => {
  mocks.checkApiKeyModelAccess.mockClear().mockResolvedValue(null);
  mocks.handleChatCore.mockClear();
});

describe("Claude compact model override", () => {
  it("reroutes a marked compaction request to the compact model", async () => {
    const clientRawRequest = {
      endpoint: "/v1/messages",
      body: CLAUDE_BODY,
      headers: { ...CLAUDE_HEADERS, "x-10r-compact-model": "openai/gpt-5-mini" },
    };
    await handleChat(messagesRequest(CLAUDE_HEADERS), clientRawRequest);
    expect(mocks.checkApiKeyModelAccess).toHaveBeenCalledWith(null, "claude/fable-5");
    expect(mocks.checkApiKeyModelAccess).toHaveBeenCalledWith(null, "openai/gpt-5-mini");
    const dispatchedBody = mocks.handleChatCore.mock.calls[0][0].body;
    expect(dispatchedBody.model).toBe("openai/gpt-5-mini");
  });

  it("keeps the chat model when the compact header is absent", async () => {
    const clientRawRequest = {
      endpoint: "/v1/messages",
      body: CLAUDE_BODY,
      headers: { ...CLAUDE_HEADERS },
    };
    await handleChat(messagesRequest(CLAUDE_HEADERS), clientRawRequest);
    expect(mocks.checkApiKeyModelAccess).toHaveBeenCalledTimes(1);
    expect(mocks.handleChatCore.mock.calls[0][0].body.model).toBe("claude/fable-5");
  });

  it("ignores the override outside /v1/messages", async () => {
    const clientRawRequest = {
      endpoint: "/v1/chat/completions",
      body: { ...CLAUDE_BODY, system: undefined },
      headers: { ...CLAUDE_HEADERS, "x-10r-compact-model": "openai/gpt-5-mini" },
    };
    await handleChat(messagesRequest(CLAUDE_HEADERS, { ...CLAUDE_BODY, system: undefined }), clientRawRequest);
    expect(mocks.handleChatCore.mock.calls[0][0].body.model).toBe("claude/fable-5");
  });

  it("strips the private header before forwarding", async () => {
    const clientRawRequest = {
      endpoint: "/v1/messages",
      body: CLAUDE_BODY,
      headers: { ...CLAUDE_HEADERS, "x-10r-compact-model": "openai/gpt-5-mini" },
    };
    await handleChat(messagesRequest(CLAUDE_HEADERS), clientRawRequest);
    // The raw request object the caller holds keeps the header for logging, but
    // the forwarded object handed to chatCore must have it removed.
    const forwarded = mocks.handleChatCore.mock.calls[0][0].clientRawRequest;
    expect(forwarded.headers["x-10r-compact-model"]).toBeUndefined();
    expect(forwarded.headers["user-agent"]).toBe(CLAUDE_HEADERS["user-agent"]);
  });

  it("denies the whole request when the compact target is not allowed", async () => {
    mocks.checkApiKeyModelAccess.mockImplementation(async (_key, model) => (
      model === "openai/gpt-5-mini" ? new Response(JSON.stringify({ error: { message: "not allowed" } }), { status: 403 }) : null
    ));
    const clientRawRequest = {
      endpoint: "/v1/messages",
      body: CLAUDE_BODY,
      headers: { ...CLAUDE_HEADERS, "x-10r-compact-model": "openai/gpt-5-mini" },
    };
    const res = await handleChat(messagesRequest(CLAUDE_HEADERS), clientRawRequest);
    expect(res.status).toBe(403);
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });

  it("rejects an invalid compact model id instead of rerouting", async () => {
    const clientRawRequest = {
      endpoint: "/v1/messages",
      body: CLAUDE_BODY,
      headers: { ...CLAUDE_HEADERS, "x-10r-compact-model": "bad model,with comma" },
    };
    await handleChat(messagesRequest(CLAUDE_HEADERS), clientRawRequest);
    expect(mocks.handleChatCore.mock.calls[0][0].body.model).toBe("claude/fable-5");
  });
});
