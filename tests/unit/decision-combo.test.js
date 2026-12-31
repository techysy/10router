import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Issues #266 & #268 — decision combo expansion, per-call round-robin (no sticky
// window), per-member timeout splitting, and failover across:
//   - src/sse/services/decisionCombo.js
//   - src/sse/handlers/comboRouter.js (#266)
//   - src/sse/handlers/systemone.js (#268)

const mockCombos = new Map();
let mockGlobalDisabled = {};
let mockSettings = {};

const mockLocalDb = {
  getComboByName: vi.fn(async (name) => mockCombos.get(name) || null),
  getSettings: vi.fn(async () => mockSettings),
};
const mockDisabledModelsDb = {
  getDisabledModels: vi.fn(async () => mockGlobalDisabled),
};
const mockAuth = {
  getProviderCredentials: vi.fn(),
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: false })),
  clearAccountError: vi.fn(async () => {}),
  extractApiKey: vi.fn(() => "sk-test"),
  isValidApiKey: vi.fn(async () => true),
  checkApiKeyDailyLimit: vi.fn(async () => null),
};
const mockModel = {
  getModelInfo: vi.fn(async (modelStr) => {
    if (!modelStr || typeof modelStr !== "string") return { provider: null, model: modelStr };
    if (!modelStr.includes("/")) return { provider: null, model: modelStr };
    const [provider, ...rest] = modelStr.split("/");
    return { provider, model: rest.join("/") };
  }),
};
const mockCore = { handleSystemoneCore: vi.fn() };
const mockLog = {
  info: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
  request: vi.fn(),
  maskKey: (k) => (k ? "***" : ""),
};
const mockUsage = {
  saveRequestUsage: vi.fn(async () => {}),
  getUsageDashboard: vi.fn(async () => ({ models: [] })),
};
const mockTokenRefresh = {
  checkAndRefreshToken: vi.fn(async (_provider, creds) => creds),
};
const mockRoutingIdentity = {
  getRoutingIdentity: vi.fn(() => null),
};

vi.mock("@/lib/localDb", () => mockLocalDb);
vi.mock("@/lib/disabledModelsDb", () => mockDisabledModelsDb);
vi.mock("@/lib/usageDb.js", () => mockUsage);
vi.mock("../../src/sse/services/auth.js", () => mockAuth);
vi.mock("../../src/sse/services/model.js", () => mockModel);
vi.mock("../../src/sse/services/tokenRefresh.js", () => mockTokenRefresh);
vi.mock("../../src/sse/services/routingIdentity.js", () => mockRoutingIdentity);
vi.mock("../../src/sse/utils/logger.js", () => mockLog);
vi.mock("open-sse/handlers/systemoneCore.js", () => mockCore);

const {
  resolveDecisionComboMembers,
  resolveDecisionComboStrategy,
  rotateDecisionComboMembers,
  resetDecisionComboRotation,
  isDecisionComboRef,
} = await import("../../src/sse/services/decisionCombo.js");
const { parseRouterLine } = await import("../../src/lib/optimizer/routingLog.js");
const { recordModelRateLimit, clearProviderRateLimit } = await import("../../open-sse/services/modelRateLimitCooldown.js");

function makeJsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeSystemoneRequest(body) {
  return new Request("http://localhost:20128/v1/systemone", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  mockCombos.clear();
  mockGlobalDisabled = {};
  mockSettings = {};
  resetDecisionComboRotation();
  clearProviderRateLimit("all");
  vi.clearAllMocks();
});

afterEach(() => {
  delete process.env.COMBO_ROUTER_DECISION_TIMEOUT_MS;
  delete process.env.COMBO_ROUTER_DECISION_MEMBER_TIMEOUT_MS;
  clearProviderRateLimit("all");
});

describe("decisionCombo helper", () => {
  it("distinguishes bare combo refs from provider/model ids", () => {
    expect(isDecisionComboRef("decision-combo")).toBe(true);
    expect(isDecisionComboRef("drex/drex-v1.5")).toBe(false);
    expect(isDecisionComboRef("")).toBe(false);
    expect(isDecisionComboRef(null)).toBe(false);
  });

  it("returns null for missing combos and [] for empty or all-disabled combos", async () => {
    expect(await resolveDecisionComboMembers("missing")).toBeNull();
    expect(await resolveDecisionComboMembers("drex/drex-v1.5")).toBeNull();

    mockCombos.set("empty", { name: "empty", models: [], disabledModels: [] });
    expect(await resolveDecisionComboMembers("empty")).toEqual([]);

    mockCombos.set("all-off", {
      name: "all-off",
      models: ["p1/m1", "p2/m2"],
      disabledModels: ["p1/m1", "p2/m2"],
    });
    expect(await resolveDecisionComboMembers("all-off")).toEqual([]);
  });

  it("expands nested combos, prevents cycles/self-refs, honors max depth, and filters disabled models", async () => {
    mockCombos.set("root", {
      name: "root",
      models: ["p1/a", "child", "root", "ghost-ref", "p1/a", "p2/blocked-by-root"],
      disabledModels: ["p2/blocked-by-root"],
    });
    mockCombos.set("child", {
      name: "child",
      models: ["p2/b", "root", "p2/blocked-by-root", "p3/global-off", "p4/local-off", "deep1"],
      disabledModels: ["p4/local-off"],
    });
    mockCombos.set("deep1", { name: "deep1", models: ["deep2"] });
    mockCombos.set("deep2", { name: "deep2", models: ["deep3"] });
    mockCombos.set("deep3", { name: "deep3", models: ["deep4"] });
    mockCombos.set("deep4", { name: "deep4", models: ["p9/too-deep"] });
    mockGlobalDisabled = { p3: ["global-off"] };

    const members = await resolveDecisionComboMembers("root", { log: mockLog });
    expect(members).toEqual(["p1/a", "p2/b"]);
    expect(mockLog.warn).toHaveBeenCalled();
  });

  it("supports diamond nested combos without false cycle drops", async () => {
    mockCombos.set("top", { name: "top", models: ["left", "right"] });
    mockCombos.set("left", { name: "left", models: ["leaf"] });
    mockCombos.set("right", { name: "right", models: ["leaf"] });
    mockCombos.set("leaf", { name: "leaf", models: ["p1/shared", "p2/second"] });

    expect(await resolveDecisionComboMembers("top")).toEqual(["p1/shared", "p2/second"]);
  });

  it("rotates one seat per call by default and honors explicit fallback strategy", () => {
    const members = ["p1/m1", "p2/m2", "p3/m3", "p4/m4"];
    expect(resolveDecisionComboStrategy("dc", {})).toBe("round-robin");
    expect(resolveDecisionComboStrategy("dc", { comboStrategies: { dc: { fallbackStrategy: "fallback" } } })).toBe("fallback");

    expect(rotateDecisionComboMembers("dc", members, "round-robin")).toEqual(["p1/m1", "p2/m2", "p3/m3", "p4/m4"]);
    expect(rotateDecisionComboMembers("dc", members, "round-robin")).toEqual(["p2/m2", "p3/m3", "p4/m4", "p1/m1"]);
    expect(rotateDecisionComboMembers("dc", members, "round-robin")).toEqual(["p3/m3", "p4/m4", "p1/m1", "p2/m2"]);
    expect(rotateDecisionComboMembers("dc", members, "fallback")).toEqual(members);

    resetDecisionComboRotation("dc");
    expect(rotateDecisionComboMembers("dc", members, "round-robin")).toEqual(members);
  });
});

describe("comboRouter decision combo (#266)", () => {
  const CANDIDATES = ["gemini/gemini-2.5-pro", "claude/claude-sonnet-4.5"];
  const chatBody = { messages: [{ role: "user", content: "pick best model" }], stream: true };

  it("rotates combo members per call, logs routingLog-compatible real member id, and fails over", async () => {
    vi.resetModules();
    const { runRouterDecision } = await import("../../src/sse/handlers/comboRouter.js");
    mockCombos.set("decision-pool", {
      name: "decision-pool",
      models: ["d1/m1", "d2/m2", "d3/m3"],
      disabledModels: ["d3/m3"],
    });
    mockAuth.getProviderCredentials.mockImplementation(async (provider) => ({
      connectionId: `conn-${provider}`,
      connectionName: provider,
      accessToken: "tok",
    }));

    const seen = [];
    mockCore.handleSystemoneCore.mockImplementation(async ({ modelInfo }) => {
      seen.push(`${modelInfo.provider}/${modelInfo.model}`);
      if (modelInfo.provider === "d1") {
        return { success: false, status: 502, error: "timeout" };
      }
      return {
        success: true,
        usage: { prompt_tokens: 10, completion_tokens: 2 },
        response: makeJsonResponse({
          answers: { pick_model: { type: "choice", choice: "claude/claude-sonnet-4.5", confidence: 0.91 } },
        }),
      };
    });

    // Call 1: cursor starts at d1/m1 → fails 502 → fails over to d2/m2.
    const pick1 = await runRouterDecision({ routerModel: "decision-pool", body: chatBody, candidates: CANDIDATES });
    expect(pick1).toBe("claude/claude-sonnet-4.5");
    expect(seen).toEqual(["d1/m1", "d2/m2"]);

    // Verify routingLog parser still extracts the real member model id and confidence.
    const logLine = mockLog.info.mock.calls.map((c) => `[${c[0]}] ${c[1]}`).find((l) => l.includes("→ claude/claude-sonnet-4.5"));
    expect(parseRouterLine(logLine)).toMatchObject({
      routerModel: "d2/m2",
      picked: "claude/claude-sonnet-4.5",
      candidateCount: 2,
      confidence: 0.91,
      status: "picked",
    });
    // Ensure combo-level info lines are never misclassified as degraded by parseRouterLine.
    const comboLines = mockLog.info.mock.calls.map((c) => `[${c[0]}] ${c[1]}`).filter((l) => l.includes("router-combo:"));
    for (const line of comboLines) {
      expect(parseRouterLine(line)).toBeNull();
    }

    // Call 2: cursor advances to d2/m2 directly (no sticky window) → skips d1/m1 and d3/m3.
    seen.length = 0;
    const pick2 = await runRouterDecision({ routerModel: "decision-pool", body: chatBody, candidates: CANDIDATES });
    expect(pick2).toBe("claude/claude-sonnet-4.5");
    expect(seen).toEqual(["d2/m2"]);
  });

  it("splits timeout per member so a hung first member fails over before total budget expires", async () => {
    process.env.COMBO_ROUTER_DECISION_TIMEOUT_MS = "500";
    process.env.COMBO_ROUTER_DECISION_MEMBER_TIMEOUT_MS = "180";
    vi.resetModules();
    const { runRouterDecision } = await import("../../src/sse/handlers/comboRouter.js");
    mockCombos.set("timeout-pool", {
      name: "timeout-pool",
      models: ["slow/s1", "fast/f1"],
      disabledModels: [],
    });
    mockAuth.getProviderCredentials.mockResolvedValue({ connectionId: "c1", accessToken: "tok" });
    mockCore.handleSystemoneCore.mockImplementation(async ({ modelInfo }) => {
      if (modelInfo.provider === "slow") {
        return new Promise(() => {}); // hangs indefinitely
      }
      return {
        success: true,
        usage: null,
        response: makeJsonResponse({
          answers: { pick_model: { type: "choice", choice: "gemini/gemini-2.5-pro" } },
        }),
      };
    });

    const t0 = Date.now();
    const pick = await runRouterDecision({ routerModel: "timeout-pool", body: chatBody, candidates: CANDIDATES });
    const elapsed = Date.now() - t0;
    expect(pick).toBe("gemini/gemini-2.5-pro");
    expect(elapsed).toBeLessThan(480);
  });

  it("degrades to null for empty/disabled combo and unknown bare combo name", async () => {
    vi.resetModules();
    const { runRouterDecision } = await import("../../src/sse/handlers/comboRouter.js");
    mockCombos.set("empty-pool", { name: "empty-pool", models: ["a/m"], disabledModels: ["a/m"] });

    expect(await runRouterDecision({ routerModel: "empty-pool", body: chatBody, candidates: CANDIDATES })).toBeNull();
    expect(await runRouterDecision({ routerModel: "no-such-combo", body: chatBody, candidates: CANDIDATES })).toBeNull();
  });

  it("runRouterDecisionGate skips cooling member and checks concurrency on real member provider", async () => {
    vi.resetModules();
    const { runRouterDecisionGate } = await import("../../src/sse/handlers/comboRouter.js");
    mockCombos.set("gated-pool", {
      name: "gated-pool",
      models: ["coolp/m1", "livep/m2"],
      disabledModels: [],
    });
    recordModelRateLimit("coolp/m1", {
      enabled: true,
      status: 429,
      baseSeconds: 60,
      maxSeconds: 60,
      fallbackMs: 60_000,
      dedupeMs: 0,
    });
    mockAuth.getProviderCredentials.mockResolvedValue({ connectionId: "c1", accessToken: "tok" });
    mockCore.handleSystemoneCore.mockImplementation(async ({ modelInfo }) => {
      expect(modelInfo.provider).toBe("livep");
      return {
        success: true,
        usage: null,
        response: makeJsonResponse({
          answers: { pick_model: { type: "choice", choice: "gemini/gemini-2.5-pro" } },
        }),
      };
    });

    const result = await runRouterDecisionGate({ routerModel: "gated-pool", body: chatBody, candidates: CANDIDATES });
    expect(result).toEqual({ picked: "gemini/gemini-2.5-pro", degradedReason: null });
  });
});

describe("/v1/systemone decision combo (#268)", () => {
  const baseBody = (model) => ({
    model,
    state: "classify request",
    questions: { q1: { type: "choice", criteria: { a: "opt a", b: "opt b" } } },
  });

  it("rotates active members per call and skips disabled members", async () => {
    const { handleSystemone } = await import("../../src/sse/handlers/systemone.js");
    mockCombos.set("decision-combo", {
      name: "decision-combo",
      kind: "systemone",
      models: ["p1/m1", "p2/m2", "p3/disabled"],
      disabledModels: ["p3/disabled"],
    });
    mockAuth.getProviderCredentials.mockImplementation(async (provider) => ({
      connectionId: `conn-${provider}`,
      connectionName: provider,
      accessToken: "tok",
    }));
    const called = [];
    mockCore.handleSystemoneCore.mockImplementation(async ({ modelInfo }) => {
      called.push(`${modelInfo.provider}/${modelInfo.model}`);
      return {
        success: true,
        usage: { prompt_tokens: 5, completion_tokens: 1 },
        response: makeJsonResponse({ answers: { q1: { choice: "a", confidence: 0.9 } } }),
      };
    });

    const r1 = await handleSystemone(makeSystemoneRequest(baseBody("decision-combo")));
    const r2 = await handleSystemone(makeSystemoneRequest(baseBody("decision-combo")));
    const r3 = await handleSystemone(makeSystemoneRequest(baseBody("decision-combo")));
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(200);
    expect(called).toEqual(["p1/m1", "p2/m2", "p1/m1"]);
  });

  it("honors explicit per-combo fallback strategy", async () => {
    const { handleSystemone } = await import("../../src/sse/handlers/systemone.js");
    mockCombos.set("sticky-combo", {
      name: "sticky-combo",
      models: ["p1/m1", "p2/m2"],
      disabledModels: [],
    });
    mockSettings = { comboStrategies: { "sticky-combo": { fallbackStrategy: "fallback" } } };
    mockAuth.getProviderCredentials.mockResolvedValue({ connectionId: "c1", connectionName: "c1", accessToken: "tok" });
    const called = [];
    mockCore.handleSystemoneCore.mockImplementation(async ({ modelInfo }) => {
      called.push(`${modelInfo.provider}/${modelInfo.model}`);
      return { success: true, usage: null, response: makeJsonResponse({ answers: { q1: { choice: "a" } } }) };
    });

    await handleSystemone(makeSystemoneRequest(baseBody("sticky-combo")));
    await handleSystemone(makeSystemoneRequest(baseBody("sticky-combo")));
    expect(called).toEqual(["p1/m1", "p1/m1"]);
  });

  it("fails over on 403/429/502/401/422, no-credentials, and thrown errors", async () => {
    const { handleSystemone } = await import("../../src/sse/handlers/systemone.js");
    mockCombos.set("failover-combo", {
      name: "failover-combo",
      models: ["nocred/m0", "p403/m1", "p429/m2", "p502/m3", "p401/m4", "p422/m5", "pthrow/m6", "ok/m7"],
      disabledModels: [],
    });
    mockAuth.getProviderCredentials.mockImplementation(async (provider) => {
      if (provider === "nocred") return null;
      return { connectionId: `c-${provider}`, connectionName: provider, accessToken: "tok" };
    });
    mockCore.handleSystemoneCore.mockImplementation(async ({ modelInfo }) => {
      if (modelInfo.provider === "p403") return { success: false, status: 403, error: "not available in your region", response: makeJsonResponse({ error: "region" }, 403) };
      if (modelInfo.provider === "p429") return { success: false, status: 429, error: "rate limit", response: makeJsonResponse({ error: "rl" }, 429) };
      if (modelInfo.provider === "p502") return { success: false, status: 502, error: "bad gateway", response: makeJsonResponse({ error: "bg" }, 502) };
      if (modelInfo.provider === "p401") return { success: false, status: 401, error: "unauthorized", response: makeJsonResponse({ error: "unauth" }, 401) };
      if (modelInfo.provider === "p422") return { success: false, status: 422, error: "unprocessable", response: makeJsonResponse({ error: "unproc" }, 422) };
      if (modelInfo.provider === "pthrow") throw new Error("socket boom");
      return { success: true, usage: null, response: makeJsonResponse({ answers: { q1: { choice: "b" } } }) };
    });

    const res = await handleSystemone(makeSystemoneRequest(baseBody("failover-combo")));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ answers: { q1: { choice: "b" } } });
  });

  it("aborts without switching on non-recoverable client 400", async () => {
    const { handleSystemone } = await import("../../src/sse/handlers/systemone.js");
    mockCombos.set("abort-combo", {
      name: "abort-combo",
      models: ["bad/m1", "ok/m2"],
      disabledModels: [],
    });
    mockAuth.getProviderCredentials.mockResolvedValue({ connectionId: "c1", connectionName: "c1", accessToken: "tok" });
    const called = [];
    mockCore.handleSystemoneCore.mockImplementation(async ({ modelInfo }) => {
      called.push(modelInfo.provider);
      return {
        success: false,
        status: 400,
        error: "invalid question schema",
        response: makeJsonResponse({ error: { message: "invalid question schema" } }, 400),
      };
    });

    const res = await handleSystemone(makeSystemoneRequest(baseBody("abort-combo")));
    expect(res.status).toBe(400);
    expect(called).toEqual(["bad"]);
  });

  it("returns 503 combo_unavailable when all members fail or combo is empty/all-disabled", async () => {
    const { handleSystemone } = await import("../../src/sse/handlers/systemone.js");
    mockCombos.set("all-fail", { name: "all-fail", models: ["p1/m1", "p2/m2"], disabledModels: [] });
    mockAuth.getProviderCredentials.mockResolvedValue({ connectionId: "c1", connectionName: "c1", accessToken: "tok" });
    mockCore.handleSystemoneCore.mockImplementation(async ({ modelInfo }) => ({
      success: false,
      status: modelInfo.provider === "p1" ? 403 : 502,
      error: "boom",
      response: makeJsonResponse({ error: "boom" }, modelInfo.provider === "p1" ? 403 : 502),
    }));

    const res = await handleSystemone(makeSystemoneRequest(baseBody("all-fail")));
    expect(res.status).toBe(503);
    const json = await res.json();
    expect(json.error?.code).toBe("combo_unavailable");
    expect(json.error?.message).toContain("p1/m1:403");
    expect(json.error?.message).toContain("p2/m2:502");

    mockCombos.set("disabled-combo", { name: "disabled-combo", models: ["p1/m1"], disabledModels: ["p1/m1"] });
    const resEmpty = await handleSystemone(makeSystemoneRequest(baseBody("disabled-combo")));
    expect(resEmpty.status).toBe(503);
    expect((await resEmpty.json()).error?.code).toBe("combo_unavailable");
  });

  it("keeps unknown bare model returning 400 Invalid model format and preserves single-model path", async () => {
    const { handleSystemone } = await import("../../src/sse/handlers/systemone.js");
    const unknownRes = await handleSystemone(makeSystemoneRequest(baseBody("not-a-combo")));
    expect(unknownRes.status).toBe(400);
    expect((await unknownRes.json()).error?.message).toBe("Invalid model format");

    mockAuth.getProviderCredentials.mockResolvedValue({ connectionId: "c1", connectionName: "c1", accessToken: "tok" });
    mockCore.handleSystemoneCore.mockResolvedValue({
      success: true,
      usage: null,
      response: makeJsonResponse({ answers: { q1: { choice: "a" } } }),
    });
    const singleRes = await handleSystemone(makeSystemoneRequest(baseBody("drex/drex-v1.5")));
    expect(singleRes.status).toBe(200);
  });
});
