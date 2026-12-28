import { describe, it, expect, vi, afterEach } from "vitest";

// Issue #73 — combo `router` strategy decision core. The router is advisory:
// a decision model (System One lane) picks which combo member answers; any
// failure mode (unknown model, no credentials, decision error, timeout,
// off-catalog answer) must degrade to the normal fallback order, never 4xx.

const mockAuth = {
  getProviderCredentials: vi.fn(),
  clearAccountError: vi.fn(async () => {}),
};
const mockModel = { getModelInfo: vi.fn() };
const mockCore = { handleSystemoneCore: vi.fn() };
const mockLog = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
const mockUsage = {
  saveRequestUsage: vi.fn(async () => {}),
  // health lookup goes through the same shim; default to no traffic data
  getUsageDashboard: vi.fn(async () => ({ models: [] })),
};

vi.mock("../../src/sse/services/auth.js", () => mockAuth);
vi.mock("../../src/sse/services/model.js", () => mockModel);
vi.mock("open-sse/handlers/systemoneCore.js", () => mockCore);
vi.mock("../../src/sse/utils/logger.js", () => mockLog);
vi.mock("@/lib/usageDb.js", () => mockUsage);

const {
  buildRouterDecisionPayload,
  parseRouterDecisionResult,
  parseRouterDecisionMeta,
  guardRouterPick,
  FLAKY_HEALTH_THRESHOLD,
} = await import("../../open-sse/services/combo/router.js");
const { runRouterDecision, routeComboRequest, runRouterDecisionGate, excludeProvider, rankCandidatesByHealth, providerOf } = await import("../../src/sse/handlers/comboRouter.js");
const { recordModelRateLimit, clearProviderRateLimit } = await import("../../open-sse/services/modelRateLimitCooldown.js");

const CANDIDATES = ["gemini/gemini-2.5-pro", "claude/claude-sonnet-4.5", "gpt/gpt-5.2"];

function chatBody(overrides = {}) {
  return {
    messages: [
      { role: "user", content: "fix this screenshot-based bug report" },
    ],
    stream: true,
    ...overrides,
  };
}

describe("buildRouterDecisionPayload", () => {
  it("state carries the last user turn, streaming intent, and every candidate", () => {
    const { state, questions } = buildRouterDecisionPayload(chatBody(), CANDIDATES);
    expect(state).toContain("fix this screenshot-based bug report");
    expect(state).toContain("streaming");
    for (const c of CANDIDATES) expect(state).toContain(c);
    expect(questions.pick_model.type).toBe("choice");
    // Drex rejects `options` ("must be an object with options"); the answer
    // vocabulary is the KEY SET of `criteria`.
    expect(questions.pick_model.options).toBeUndefined();
    expect(Object.keys(questions.pick_model.criteria)).toEqual(CANDIDATES);
  });

  it("criteria keys stay unique when two ids share a 64-char prefix", () => {
    const long = "p/" + "x".repeat(80);
    const candidates = [`${long}a`, `${long}b`];
    const { questions } = buildRouterDecisionPayload(chatBody(), candidates);
    expect(Object.keys(questions.pick_model.criteria)).toEqual(candidates);
    // every label round-trips through the membership guard untouched
    for (const c of candidates) expect(guardRouterPick(c, candidates)).toBe(c);
  });

  it("tool intent is surfaced when tools are offered", () => {
    const body = chatBody({ tools: [{ function: { name: "web_search" } }], tool_choice: "auto" });
    const { state } = buildRouterDecisionPayload(body, CANDIDATES);
    expect(state).toContain("tool/function calling");
    expect(state).toContain("web_search");
  });

  it("member resolver enriches the card; missing resolver info degrades to bare id", () => {
    const resolver = (id) => id === CANDIDATES[0]
      ? { name: "Gemini 2.5 Pro", vision: true, contextWindow: 1048576 }
      : null;
    const { state } = buildRouterDecisionPayload(chatBody(), CANDIDATES, resolver);
    expect(state).toMatch(/gemini-2\.5-pro \(Gemini 2\.5 Pro, ~1049k ctx, vision\)/);
    expect(state).toContain("- claude/claude-sonnet-4.5 (claude/claude-sonnet-4.5)");
  });

  it("healthy members render no health attribute; cold members are not penalised", () => {
    // Health is an exclusion signal only: a healthy member and a member with
    // no traffic data must look identical on the card, so "no data" can never
    // read as "bad data" to the decision model.
    const resolver = (id) => {
      if (id === CANDIDATES[0]) return { name: "Gemini 2.5 Pro", vision: true, health: 91, successRate: 97 };
      if (id === CANDIDATES[1]) return { name: "Sonnet", tools: true }; // cold: no health at all
      return { name: "GPT", health: 85, successRate: 99 };
    };
    const { state } = buildRouterDecisionPayload(chatBody(), CANDIDATES, resolver);
    expect(state).not.toContain("91/100");
    expect(state).not.toContain("85/100");
    expect(state).not.toContain("recently flaky:");
    expect(state).toContain("- gemini/gemini-2.5-pro (Gemini 2.5 Pro, vision)");
    expect(state).toContain("- claude/claude-sonnet-4.5 (Sonnet, tools)");
  });

  it("a flaky member is marked; the mark carries the score and is the only health signal", () => {
    const resolver = (id) =>
      id === CANDIDATES[0] ? { name: "Gemini", health: 41, successRate: 62 } : { name: "Sonnet", tools: true };
    const { state } = buildRouterDecisionPayload(chatBody(), CANDIDATES, resolver);
    expect(state).toContain("[recently flaky: 41/100 over recent traffic, 62% success]");
    // the healthy/cold member stays unmarked: only one member line carries a mark
    expect(state.match(/\[recently flaky:/g)).toHaveLength(1);
  });

  it("the threshold boundary (70) is not marked", () => {
    const resolver = () => ({ name: "M", health: FLAKY_HEALTH_THRESHOLD, successRate: 80 });
    const { state } = buildRouterDecisionPayload(chatBody(), CANDIDATES, resolver);
    expect(state).not.toContain("[recently flaky:");
  });

  it("state states the decision rule: an unmarked member is not a penalty", () => {
    const { state } = buildRouterDecisionPayload(chatBody(), CANDIDATES);
    expect(state).toContain("absence of a mark is NOT a quality penalty");
    expect(state).toContain("[recently flaky] should be avoided when an equally capable unmarked member exists");
  });

  it("handles empty messages without throwing", () => {
    const { state } = buildRouterDecisionPayload({}, CANDIDATES);
    expect(state).toContain("(no text content in this turn)");
  });

  it("extracts last user text from Responses API input and Gemini contents", () => {
    const r = buildRouterDecisionPayload({
      input: [{ role: "user", content: [{ type: "input_text", text: "from responses api" }] }],
    }, CANDIDATES);
    expect(r.state).toContain("from responses api");

    const g = buildRouterDecisionPayload({
      contents: [{ role: "user", parts: [{ text: "from gemini contents" }] }],
    }, CANDIDATES);
    expect(g.state).toContain("from gemini contents");
  });

  it("surfaces requiredCapabilities and deduplicates candidate ids", () => {
    const { state, questions } = buildRouterDecisionPayload(
      chatBody(),
      [...CANDIDATES, CANDIDATES[0]],
      null,
      { requiredCapabilities: new Set(["vision"]) },
    );
    expect(state).toContain("Required capabilities: vision");
    expect(Object.keys(questions.pick_model.criteria)).toEqual(CANDIDATES);
  });
});

describe("parseRouterDecisionResult", () => {
  it("reads the canonical answers.pick_model.choice shape", () => {
    expect(parseRouterDecisionResult({
      answers: { pick_model: { type: "choice", choice: "claude/claude-sonnet-4.5" } },
    })).toBe("claude/claude-sonnet-4.5");
  });

  it("reads string-array choices and {text} entries", () => {
    expect(parseRouterDecisionResult({
      answers: { pick_model: { choices: ["gpt/gpt-5.2"] } },
    })).toBe("gpt/gpt-5.2");
    expect(parseRouterDecisionResult({
      answers: { pick_model: { choices: [{ text: "gpt/gpt-5.2" }] } },
    })).toBe("gpt/gpt-5.2");
  });

  it("falls back to the first answer when pick_model key is absent", () => {
    expect(parseRouterDecisionResult({
      answers: { whatever: { type: "choice", choice: "gemini/gemini-2.5-pro" } },
    })).toBe("gemini/gemini-2.5-pro");
  });

  it("returns null on unusable payloads", () => {
    expect(parseRouterDecisionResult(null)).toBeNull();
    expect(parseRouterDecisionResult({ answers: {} })).toBeNull();
    expect(parseRouterDecisionResult({ answers: { pick_model: 42 } })).toBeNull();
  });
});

describe("parseRouterDecisionMeta (logging only)", () => {
  it("reads confidence and the best alternative from a real drex choice answer", () => {
    const meta = parseRouterDecisionMeta({
      answers: {
        pick_model: {
          type: "choice",
          choice: "cbai/deepseek-v4.1-flash",
          confidence: 0.98,
          probabilities: {
            "cbai/deepseek-v4.1-flash": 0.98,
            "cbcn/deepseek-v4.1-flash": 0.015,
            "ag/gemini-3.8-flash-high": 0.005,
          },
        },
      },
    });
    expect(meta.confidence).toBeCloseTo(0.98, 5);
    // runner-up is the best NON-chosen label, never the chosen one
    expect(meta.runnerUp).toBe("cbcn/deepseek-v4.1-flash");
    expect(meta.runnerUpP).toBeCloseTo(0.015, 5);
  });

  it("a near-tie is visible: runner-up carries the competing mass", () => {
    const meta = parseRouterDecisionMeta({
      answers: { pick_model: { type: "choice", choice: "A", confidence: 0.52, probabilities: { A: 0.52, B: 0.41 } } },
    });
    expect(meta.confidence).toBeCloseTo(0.52, 5);
    expect(meta.runnerUp).toBe("B");
    expect(meta.runnerUpP).toBeCloseTo(0.41, 5);
  });

  it("degrades gracefully: no probabilities, no confidence, or junk shape → null / partial", () => {
    // confidence only
    expect(parseRouterDecisionMeta({
      answers: { pick_model: { choice: "A", confidence: 0.7 } },
    })).toEqual({ confidence: 0.7, runnerUp: null, runnerUpP: null });
    // probabilities only
    expect(parseRouterDecisionMeta({
      answers: { pick_model: { choice: "A", probabilities: { A: 0.6, B: 0.4 } } },
    })).toEqual({ confidence: null, runnerUp: "B", runnerUpP: 0.4 });
    // nothing usable
    expect(parseRouterDecisionMeta(null)).toBeNull();
    expect(parseRouterDecisionMeta({ answers: { pick_model: "A" } })).toBeNull();
    expect(parseRouterDecisionMeta({ answers: { pick_model: { choice: "A" } } })).toBeNull();
    // non-finite numbers are ignored, not rendered as NaN
    expect(parseRouterDecisionMeta({
      answers: { pick_model: { choice: "A", confidence: "high", probabilities: { A: 0.5, B: "lots" } } },
    })).toBeNull();
  });

  it("never changes the pick itself", () => {
    const resp = {
      answers: { pick_model: { choice: "B", confidence: 0.4, probabilities: { A: 0.6, B: 0.4 } } },
    };
    expect(parseRouterDecisionResult(resp)).toBe("B");
    expect(parseRouterDecisionMeta(resp).runnerUp).toBe("A");
  });
});

describe("guardRouterPick", () => {
  it("accepts exact member ids", () => {
    expect(guardRouterPick("claude/claude-sonnet-4.5", CANDIDATES)).toBe("claude/claude-sonnet-4.5");
  });

  it("accepts a unique bare-tail answer, rejects ambiguous or unknown", () => {
    expect(guardRouterPick("gpt-5.2", CANDIDATES)).toBe("gpt/gpt-5.2");
    expect(guardRouterPick("gemini-2.5-pro", ["gemini/gemini-2.5-pro", "other/gemini-2.5-pro"])).toBeNull();
    expect(guardRouterPick("not-a-member", CANDIDATES)).toBeNull();
    expect(guardRouterPick("", CANDIDATES)).toBeNull();
    expect(guardRouterPick(null, CANDIDATES)).toBeNull();
  });
});

describe("runRouterDecision (orchestrator)", () => {
  it("returns the guarded pick on a healthy decision", async () => {
    mockModel.getModelInfo.mockImplementation(async (m) =>
      m === "drex/drex-v1.5" ? { provider: "drex", model: "drex-v1.5" } : { provider: m.split("/")[0], model: m.split("/").slice(1).join("/") }
    );
    mockAuth.getProviderCredentials.mockResolvedValue({ connectionId: "c1", accessToken: "t" });
    mockCore.handleSystemoneCore.mockResolvedValue({
      success: true,
      usage: { prompt_tokens: 120, completion_tokens: 8 },
      response: new Response(JSON.stringify({
        answers: { pick_model: { type: "choice", choice: "claude/claude-sonnet-4.5" } },
      })),
    });

    const picked = await runRouterDecision({
      routerModel: "drex/drex-v1.5",
      body: chatBody(),
      candidates: CANDIDATES,
    });
    expect(picked).toBe("claude/claude-sonnet-4.5");
    // decision cost lands in the usage ledger (design point 4)
    expect(mockUsage.saveRequestUsage).toHaveBeenCalledWith(expect.objectContaining({
      provider: "drex",
      tokens: expect.objectContaining({ total_tokens: 128 }),
    }));
  });

  it("the decision log line carries confidence and the runner-up", async () => {
    // Earlier cases call vi.resetModules() (the env-timeout test re-imports
    // comboRouter to pick up COMBO_ROUTER_DECISION_TIMEOUT_MS), which leaves a
    // SECOND module instance holding its own health cache and its own logger
    // binding. Re-import here so this case asserts against the instance it
    // actually drives — otherwise the mocked logger never sees the line and
    // the failure looks like a missing feature.
    vi.resetModules();
    const { runRouterDecision: runFresh } = await import("../../src/sse/handlers/comboRouter.js");
    // mockLog is module-level and earlier cases already logged through it —
    // clear first, or `find` below picks up a stale line without the detail.
    const info = vi.spyOn(mockLog, "info");
    info.mockClear();
    mockModel.getModelInfo.mockImplementation(async (m) =>
      m === "drex/drex-v1.5" ? { provider: "drex", model: "drex-v1.5" } : { provider: m.split("/")[0], model: m.split("/").slice(1).join("/") }
    );
    mockAuth.getProviderCredentials.mockResolvedValue({ connectionId: "c1", accessToken: "t" });
    mockCore.handleSystemoneCore.mockResolvedValue({
      success: true,
      usage: null,
      response: new Response(JSON.stringify({
        answers: {
          pick_model: {
            type: "choice",
            choice: "claude/claude-sonnet-4.5",
            confidence: 0.52,
            probabilities: { "claude/claude-sonnet-4.5": 0.52, "gpt/gpt-5.2": 0.41 },
          },
        },
      })),
    });

    await runFresh({ routerModel: "drex/drex-v1.5", body: chatBody(), candidates: CANDIDATES });

    const line = info.mock.calls.map((c) => c[1]).find((s) => String(s).startsWith("router: drex/drex-v1.5 →"));
    expect(line).toContain("of 3 candidates");
    expect(line).toContain("conf 0.52");
    expect(line).toContain("next gpt/gpt-5.2 0.41");
    info.mockRestore();
  });

  it("degrades to null for: no routerModel, unknown model, no credentials, core failure, off-catalog answer", async () => {
    mockUsage.saveRequestUsage.mockClear();

    // no routerModel set
    expect(await runRouterDecision({ routerModel: "", body: chatBody(), candidates: CANDIDATES })).toBeNull();

    // routerModel resolves to nothing (empty getModelInfo result)
    mockModel.getModelInfo.mockResolvedValue({});
    expect(await runRouterDecision({ routerModel: "ghost/g-1", body: chatBody(), candidates: CANDIDATES })).toBeNull();

    // no usable credentials
    mockModel.getModelInfo.mockResolvedValue({ provider: "drex", model: "drex-v1.5" });
    mockAuth.getProviderCredentials.mockResolvedValue(null);
    expect(await runRouterDecision({ routerModel: "drex/drex-v1.5", body: chatBody(), candidates: CANDIDATES })).toBeNull();

    mockAuth.getProviderCredentials.mockResolvedValue({ connectionId: "c1", accessToken: "t" });
    mockCore.handleSystemoneCore.mockResolvedValue({ success: false, status: 502, error: "upstream down" });
    expect(await runRouterDecision({ routerModel: "drex/drex-v1.5", body: chatBody(), candidates: CANDIDATES })).toBeNull();

    mockCore.handleSystemoneCore.mockResolvedValue({
      success: true,
      usage: null,
      response: new Response(JSON.stringify({
        answers: { pick_model: { type: "choice", choice: "some-hallucinated-model" } },
      })),
    });
    expect(await runRouterDecision({ routerModel: "drex/drex-v1.5", body: chatBody(), candidates: CANDIDATES })).toBeNull();
  });

  it("filters combo-disabled and globally-disabled models out of router candidates", async () => {
    vi.resetModules();
    const { runRouterDecision: runFresh } = await import("../../src/sse/handlers/comboRouter.js");
    mockModel.getModelInfo.mockImplementation(async (m) => ({ provider: m.split("/")[0], model: m.split("/").slice(1).join("/") }));
    mockAuth.getProviderCredentials.mockResolvedValue({ connectionId: "c1", accessToken: "t" });
    mockCore.handleSystemoneCore.mockImplementation(async ({ body }) => {
      // Ensure disabled members are completely absent from criteria & state
      expect(Object.keys(body.questions.pick_model.criteria)).toEqual(["gpt/gpt-5.2"]);
      return {
        success: true,
        usage: null,
        response: new Response(JSON.stringify({
          answers: { pick_model: { type: "choice", choice: "gpt/gpt-5.2" } },
        })),
      };
    });

    const picked = await runFresh({
      routerModel: "drex/drex-v1.5",
      body: chatBody(),
      candidates: CANDIDATES,
      disabledModels: ["gemini/gemini-2.5-pro"],
      globalDisabledByProvider: { claude: ["claude-sonnet-4.5"] },
    });
    expect(picked).toBe("gpt/gpt-5.2");
  });

  it("a throwing core never propagates — router is advisory", async () => {
    mockModel.getModelInfo.mockResolvedValue({ provider: "drex", model: "drex-v1.5" });
    mockAuth.getProviderCredentials.mockResolvedValue({ connectionId: "c1", accessToken: "t" });
    mockCore.handleSystemoneCore.mockRejectedValue(new Error("socket exploded"));
    await expect(
      runRouterDecision({ routerModel: "drex/drex-v1.5", body: chatBody(), candidates: CANDIDATES }),
    ).resolves.toBeNull();
  });

  it("a hung decision times out to null (never waits on the caller)", async () => {
    process.env.COMBO_ROUTER_DECISION_TIMEOUT_MS = "150";
    // Re-import to pick up the env override at module scope.
    vi.resetModules();
    const mod = await import("../../src/sse/handlers/comboRouter.js");
    mockModel.getModelInfo.mockResolvedValue({ provider: "drex", model: "drex-v1.5" });
    mockAuth.getProviderCredentials.mockResolvedValue({ connectionId: "c1", accessToken: "t" });
    mockCore.handleSystemoneCore.mockReturnValue(new Promise(() => {})); // never settles
    const t0 = Date.now();
    const picked = await mod.runRouterDecision({ routerModel: "drex/drex-v1.5", body: chatBody(), candidates: CANDIDATES });
    expect(picked).toBeNull();
    expect(Date.now() - t0).toBeLessThan(5000);
    delete process.env.COMBO_ROUTER_DECISION_TIMEOUT_MS;
  });
});

// 把某个模型写成冷却中（供应商级短冷却），用于验证排序/闸门的真实分支。
function coolModel(model, ms = 60_000) {
  recordModelRateLimit(model, {
    enabled: true,
    status: 429,
    baseSeconds: Math.round(ms / 1000),
    maxSeconds: Math.round(ms / 1000),
    fallbackMs: ms,
    dedupeMs: 0,
  });
}

// 让决策调用返回一个合法选中，便于观察缓存/校验分支。
function primeDecision(pick) {
  mockModel.getModelInfo.mockImplementation(async (m) =>
    m === "drex/drex-v1.5" ? { provider: "drex", model: "drex-v1.5" } : { provider: m.split("/")[0], model: m.split("/").slice(1).join("/") }
  );
  mockAuth.getProviderCredentials.mockResolvedValue({ connectionId: "c1", accessToken: "t" });
  mockCore.handleSystemoneCore.mockResolvedValue({
    success: true,
    usage: null,
    response: new Response(JSON.stringify({
      answers: { pick_model: { type: "choice", choice: pick } },
    })),
  });
}

// 按 env 重新加载模块（DECISION_MODE / 闸门阈值都是模块级常量）。
async function importRouterWithMode(mode) {
  if (mode === undefined) delete process.env.COMBO_ROUTER_DECISION_MODE;
  else process.env.COMBO_ROUTER_DECISION_MODE = mode;
  vi.resetModules();
  return import("../../src/sse/handlers/comboRouter.js");
}

describe("decision modes (cached_decision / health_rank / off)", () => {
  afterEach(() => {
    delete process.env.COMBO_ROUTER_DECISION_MODE;
    clearProviderRateLimit("all");
    vi.resetModules();
  });

  it("defaults to off when the env override is absent or invalid", async () => {
    // 未设置 → 默认 off（保持既有用户的原始 fallback 行为）。
    const unset = await importRouterWithMode(undefined);
    expect(unset.getDecisionMode()).toBe("off");
    // 非法值同样回退默认 off，而不是静默落到新路由路径。
    const invalid = await importRouterWithMode("not-a-real-mode");
    expect(invalid.getDecisionMode()).toBe("off");
  });

  it("providerOf splits the provider segment", () => {
    expect(providerOf("drex/drex-v1.5")).toBe("drex");
    expect(providerOf("bare-model")).toBe("bare-model");
    expect(providerOf("")).toBe("");
  });

  it("excludeProvider defers the whole provider to the back without dropping members", () => {
    // 决策失败后同渠道成员整体后置，保留 fallback 能力。
    expect(excludeProvider(["drex/a", "claude/b", "drex/c"], "drex")).toEqual(["claude/b", "drex/a", "drex/c"]);
    // 未知供应商标识时保持原顺序。
    expect(excludeProvider(["a/x", "b/y"], "")).toEqual(["a/x", "b/y"]);
    // 全部同供应商时保持原顺序（无法真正换渠道）。
    expect(excludeProvider(["drex/a", "drex/c"], "drex")).toEqual(["drex/a", "drex/c"]);
  });

  it("rankCandidatesByHealth puts a cooling member last and keeps the rest in order", () => {
    // 无冷却时保持原顺序。
    expect(rankCandidatesByHealth(["a/x", "b/y", "c/z"])).toEqual(["a/x", "b/y", "c/z"]);
    // 真实冷却：b/y 被限流后必须整条后置，且不清空成员。
    coolModel("b/y");
    expect(rankCandidatesByHealth(["a/x", "b/y", "c/z"])).toEqual(["a/x", "c/z", "b/y"]);
    // 空列表安全返回。
    expect(rankCandidatesByHealth([])).toEqual([]);
  });

  it("health_rank mode orders by cooling state and never calls the decision model", async () => {
    const mod = await importRouterWithMode("health_rank");
    coolModel("b/y");
    mockCore.handleSystemoneCore.mockClear();

    const result = await mod.routeComboRequest({
      routerModel: "drex/drex-v1.5",
      body: chatBody(),
      candidates: ["a/x", "b/y", "c/z"],
      optimizedModels: ["a/x", "b/y", "c/z"],
    });

    // 顺序与来源标签正确，并附带决策耗时。
    expect(result.picked).toBeNull();
    expect(result.degradedReason).toBe("health_rank");
    expect(result.source).toBe("health_rank");
    expect(result.ordered).toEqual(["a/x", "c/z", "b/y"]);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
    // 零决策调用：health_rank 是本轮的降级形态，不是“先调再排序”。
    expect(mockCore.handleSystemoneCore).not.toHaveBeenCalled();
  });

  it("off mode returns no pick and no ordering (pure fallback)", async () => {
    const mod = await importRouterWithMode("off");
    coolModel("b/y");

    const result = await mod.routeComboRequest({
      routerModel: "drex/drex-v1.5",
      body: chatBody(),
      candidates: ["a/x", "b/y", "c/z"],
      optimizedModels: ["a/x", "b/y", "c/z"],
    });

    // off 不排序也不决策：把顺序原样交回 fallback。
    expect(result.picked).toBeNull();
    expect(result.degradedReason).toBe("off");
    expect(result.source).toBe("off");
    expect(result.ordered).toBeNull();
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(mockCore.handleSystemoneCore).not.toHaveBeenCalled();
  });

  it("cached_decision miss degrades to health_rank order and refreshes in the background", async () => {
    const mod = await importRouterWithMode("cached_decision");
    expect(mod.getDecisionMode()).toBe("cached_decision");
    primeDecision("claude/claude-sonnet-4.5");
    // 冷却成员必须在本次请求里被后置（等价 health_rank）。
    coolModel("gpt/gpt-5.2");

    const result = await mod.routeComboRequest({
      routerModel: "drex/drex-v1.5",
      body: chatBody({ messages: [{ role: "user", content: "cache miss probe" }] }),
      candidates: CANDIDATES,
      optimizedModels: CANDIDATES,
    });

    // 本次请求不等决策：picked 为空、来源标 cache_miss、顺序已按冷却重排。
    expect(result.picked).toBeNull();
    expect(result.degradedReason).toBe("cache_miss");
    expect(result.source).toBe("cache_miss");
    expect(result.ordered).toEqual([
      "gemini/gemini-2.5-pro",
      "claude/claude-sonnet-4.5",
      "gpt/gpt-5.2",
    ]);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  it("cached_decision reuses the background-refreshed pick without a live decision", async () => {
    const mod = await importRouterWithMode("cached_decision");
    primeDecision("claude/claude-sonnet-4.5");
    const body = chatBody({ messages: [{ role: "user", content: "cache hit probe" }] });
    const opts = { routerModel: "drex/drex-v1.5", body, candidates: CANDIDATES, optimizedModels: CANDIDATES };

    // 第一次必定 miss，同时触发后台刷新把决策写进缓存。
    expect((await mod.routeComboRequest(opts)).degradedReason).toBe("cache_miss");

    // 等后台刷新落缓存（轮询而不是固定 sleep，避免机器快慢导致抖动）。
    let hit = null;
    for (let i = 0; i < 50 && !hit?.picked; i++) {
      await new Promise((r) => setTimeout(r, 10));
      hit = await mod.routeComboRequest(opts);
    }

    // 命中缓存：picked 来自上次决策，且不再标记降级。
    expect(hit?.picked).toBe("claude/claude-sonnet-4.5");
    expect(hit?.degradedReason).toBeNull();
    expect(hit?.ordered).toBeNull();
    // 日志可区分 cache_hit 来源并带耗时。
    expect(hit?.source).toBe("cache_hit");
    expect(hit?.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  it("cached_decision 的 key 不含逐轮变化的用户文本：下一轮换了说法仍命中", async () => {
    const mod = await importRouterWithMode("cached_decision");
    primeDecision("claude/claude-sonnet-4.5");
    const base = { routerModel: "drex/drex-v1.5", candidates: CANDIDATES, optimizedModels: CANDIDATES, comboName: "autoModel" };
    // 第一轮：未命中并触发后台刷新写入缓存。
    const first = await mod.routeComboRequest({ ...base, body: chatBody({ messages: [{ role: "user", content: "fix the login bug" }] }) });
    expect(first.source).toBe("cache_miss");
    // 等落缓存。
    let hit = null;
    for (let i = 0; i < 50 && !hit?.picked; i++) {
      await new Promise((r) => setTimeout(r, 10));
      hit = await mod.routeComboRequest({ ...base, body: chatBody({ messages: [{ role: "user", content: "fix the login bug" }] }) });
    }
    expect(hit?.source).toBe("cache_hit");
    // 第二轮换了一句完全不同的话（原实现会让 key 改变而 miss）。
    const next = await mod.routeComboRequest({ ...base, body: chatBody({ messages: [{ role: "user", content: "now write the regression test" }] }) });
    expect(next.source).toBe("cache_hit");
    expect(next.picked).toBe("claude/claude-sonnet-4.5");
    expect(next.degradedReason).toBeNull();
  });

  it("cached_decision 的 key 不含候选切片顺序：供应商轮转后仍可命中", async () => {
    const mod = await importRouterWithMode("cached_decision");
    primeDecision("claude/claude-sonnet-4.5");
    const body = chatBody({ messages: [{ role: "user", content: "rotation probe" }] });
    const base = { routerModel: "drex/drex-v1.5", body, comboName: "autoModel" };
    // 第一次用完整候选池，未命中 → 后台写缓存。
    await mod.routeComboRequest({ ...base, candidates: CANDIDATES, optimizedModels: CANDIDATES });
    let hit = null;
    for (let i = 0; i < 50 && !hit?.picked; i++) {
      await new Promise((r) => setTimeout(r, 10));
      hit = await mod.routeComboRequest({ ...base, candidates: CANDIDATES, optimizedModels: CANDIDATES });
    }
    expect(hit?.source).toBe("cache_hit");
    // 模拟供应商轮转：本轮 top-K 切片变了顺序、也变短了，picked 仍在候选池内。
    const rotated = await mod.routeComboRequest({
      ...base,
      candidates: ["gpt/gpt-5.2", "claude/claude-sonnet-4.5"],
      optimizedModels: ["gpt/gpt-5.2", "claude/claude-sonnet-4.5", "gemini/gemini-2.5-pro"],
    });
    expect(rotated.source).toBe("cache_hit");
    expect(rotated.picked).toBe("claude/claude-sonnet-4.5");
  });

  it("cached_decision pick 离开候选池后失效", async () => {
    const mod = await importRouterWithMode("cached_decision");
    primeDecision("claude/claude-sonnet-4.5");
    const body = chatBody({ messages: [{ role: "user", content: "shape probe" }] });
    const base = { routerModel: "drex/drex-v1.5", body, candidates: CANDIDATES, optimizedModels: CANDIDATES, comboName: "autoModel" };
    await mod.routeComboRequest(base);
    let hit = null;
    for (let i = 0; i < 50 && !hit?.picked; i++) {
      await new Promise((r) => setTimeout(r, 10));
      hit = await mod.routeComboRequest(base);
    }
    expect(hit?.source).toBe("cache_hit");
    // picked 已不在候选池：必须失效并重走 miss。
    const shrunk = await mod.routeComboRequest({ ...base, optimizedModels: ["gpt/gpt-5.2", "gemini/gemini-2.5-pro"], candidates: ["gpt/gpt-5.2", "gemini/gemini-2.5-pro"] });
    expect(shrunk.source).toBe("cache_miss");
  });

  it("cached_decision 不把纯文本决策复用到带图像内容块的请求", async () => {
    const mod = await importRouterWithMode("cached_decision");
    primeDecision("claude/claude-sonnet-4.5");
    const body = chatBody({ messages: [{ role: "user", content: "shape probe" }] });
    const base = { routerModel: "drex/drex-v1.5", body, candidates: CANDIDATES, optimizedModels: CANDIDATES, comboName: "autoModel" };
    await mod.routeComboRequest(base);
    let hit = null;
    for (let i = 0; i < 50 && !hit?.picked; i++) {
      await new Promise((r) => setTimeout(r, 10));
      hit = await mod.routeComboRequest(base);
    }
    expect(hit?.source).toBe("cache_hit");
    // 带图像内容块的请求是另一种能力形态，不能复用纯文本决策。
    const imageBody = chatBody({
      messages: [{
        role: "user",
        content: [{ type: "text", text: "what is this" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }],
      }],
    });
    const image = await mod.routeComboRequest({ ...base, body: imageBody });
    expect(image.source).toBe("cache_miss");
  });

  it("决策路径抛错时降级为健康排序，不把主请求带崩", async () => {
    const mod = await importRouterWithMode("cached_decision");
    // messages 的 getter 抛错 → 缓存 key 构造抛错；router 是 advisory，必须降级而不是 reject。
    const hostile = { stream: true, get messages() { throw new Error("key construction blew up"); } };
    const result = await mod.routeComboRequest({
      routerModel: "drex/drex-v1.5",
      body: hostile,
      candidates: CANDIDATES,
      optimizedModels: CANDIDATES,
      comboName: "autoModel",
    });
    expect(result.picked).toBeNull();
    expect(result.source).toBe("degraded");
    expect(result.degradedReason).toBe("router_error");
    // 仍交回可用顺序（无冷却时即原顺序），调用方可以继续 fallback。
    expect(result.ordered).toEqual(CANDIDATES);
  });

  it("sync_gated mode labels the decision source and records elapsedMs", async () => {
    const mod = await importRouterWithMode("sync_gated");
    primeDecision("claude/claude-sonnet-4.5");
    // 让决策调用耗时 30ms，验证 elapsedMs 反映真实等待时间。
    mockCore.handleSystemoneCore.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return {
        success: true,
        usage: null,
        response: new Response(JSON.stringify({
          answers: { pick_model: { type: "choice", choice: "claude/claude-sonnet-4.5" } },
        })),
      };
    });

    const result = await mod.routeComboRequest({
      routerModel: "drex/drex-v1.5",
      body: chatBody({ messages: [{ role: "user", content: "sync gated probe" }] }),
      candidates: CANDIDATES,
      optimizedModels: CANDIDATES,
    });

    // 同步决策成功时来源为 sync_gated，且 elapsedMs 覆盖决策调用耗时。
    expect(result.picked).toBe("claude/claude-sonnet-4.5");
    expect(result.source).toBe("sync_gated");
    expect(result.degradedReason).toBeNull();
    expect(result.elapsedMs).toBeGreaterThanOrEqual(20);
  });

  it("sync_gated failure labels the route as degraded", async () => {
    const mod = await importRouterWithMode("sync_gated");
    primeDecision("claude/claude-sonnet-4.5");
    // 让决策失败，触发降级路径。
    mockCore.handleSystemoneCore.mockResolvedValue({ success: false, status: 502, error: "upstream down" });

    const result = await mod.routeComboRequest({
      routerModel: "drex/drex-v1.5",
      body: chatBody({ messages: [{ role: "user", content: "sync gated degraded probe" }] }),
      candidates: CANDIDATES,
      optimizedModels: CANDIDATES,
    });

    // 决策失败时 picked 为空、来源标 degraded。
    expect(result.picked).toBeNull();
    expect(result.source).toBe("degraded");
    expect(result.degradedReason).toBe("decision_failed");
    expect(Array.isArray(result.ordered)).toBe(true);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  it("decision gate skips the call when the router model itself is cooling", async () => {
    const mod = await importRouterWithMode("cached_decision");
    primeDecision("claude/claude-sonnet-4.5");
    coolModel("drex/drex-v1.5");
    mockCore.handleSystemoneCore.mockClear();

    const result = await mod.runRouterDecisionGate({
      routerModel: "drex/drex-v1.5",
      body: chatBody(),
      candidates: CANDIDATES,
    });

    expect(result).toEqual({ picked: null, degradedReason: "router_cooling" });
    expect(mockCore.handleSystemoneCore).not.toHaveBeenCalled();
  });

  it("decision gate rejects a pick whose member has gone cooling", async () => {
    const mod = await importRouterWithMode("cached_decision");
    primeDecision("claude/claude-sonnet-4.5");
    coolModel("claude/claude-sonnet-4.5");

    const result = await mod.runRouterDecisionGate({
      routerModel: "drex/drex-v1.5",
      body: chatBody(),
      candidates: CANDIDATES,
    });

    // 决策成功但选中的成员正在冷却 → 视为无效决策，交回 fallback 顺序。
    expect(result).toEqual({ picked: null, degradedReason: "invalid_pick_cooling" });
  });

  it("concurrency gate skips the third in-flight decision for the same provider", async () => {
    const mod = await importRouterWithMode("cached_decision");
    mockModel.getModelInfo.mockImplementation(async (m) =>
      m === "drex/drex-v1.5" ? { provider: "drex", model: "drex-v1.5" } : { provider: m.split("/")[0], model: m.split("/").slice(1).join("/") }
    );
    mockAuth.getProviderCredentials.mockResolvedValue({ connectionId: "c1", accessToken: "t" });
    // 决策挂起，人为占满两个在途名额。
    let release;
    const hung = new Promise((resolve) => { release = resolve; });
    mockCore.handleSystemoneCore.mockReturnValue(hung);
    const opts = { routerModel: "drex/drex-v1.5", body: chatBody(), candidates: CANDIDATES };

    const first = mod.runRouterDecisionGate(opts);
    const second = mod.runRouterDecisionGate(opts);
    const third = mod.runRouterDecisionGate(opts);

    // 第三个请求不再排队，直接降级。
    expect(await third).toEqual({ picked: null, degradedReason: "decision_gate" });

    // 释放挂起的决策，前两个按失败降级（不抛异常）。
    release({ success: false, status: 502, error: "upstream down" });
    expect((await first).degradedReason).toBe("decision_failed");
    expect((await second).degradedReason).toBe("decision_failed");
  });
});
