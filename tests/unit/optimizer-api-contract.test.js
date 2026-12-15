// 验证优化器 API 的状态码、参数校验和返回结构；数据库依赖在模块层替换。
import { beforeEach, describe, expect, it, vi } from "vitest";

// 使用 hoisted 变量保存内存状态和模拟函数。
const mocks = vi.hoisted(() => ({
  run: { id: "run-1", status: "completed" },
  actions: [],
  getRun: vi.fn(),
  deleteRun: vi.fn(),
  clearRuns: vi.fn(),
  listRuns: vi.fn(),
  listActions: vi.fn(),
  getSettings: vi.fn(),
  undoRun: vi.fn(),
  undoAction: vi.fn(),
  releaseAction: vi.fn(),
  analyze: vi.fn(),
  listCombos: vi.fn(),
  createCombo: vi.fn(),
  updateCombo: vi.fn(),
  assessments: [],
  createRun: vi.fn(),
  updateRun: vi.fn(),
  createAssessment: vi.fn(),
  getDisabled: vi.fn(),
  getLatestAssessments: vi.fn(),
  buildCatalog: vi.fn(),
  runProbes: vi.fn(),
}));

// 替换数据库仓储，防止路由测试读写真实用户数据库。
vi.mock("@/lib/db/index.js", () => ({
  getOptimizerRunById: mocks.getRun,
  deleteOptimizerRun: mocks.deleteRun,
  clearOptimizerRuns: mocks.clearRuns,
  listOptimizerRuns: mocks.listRuns,
  listOptimizerActions: mocks.listActions,
  createOptimizerRun: mocks.createRun,
  updateOptimizerRun: mocks.updateRun,
  createOptimizerAssessment: mocks.createAssessment,
}));

// 生成路由直接导入评估仓储，单独替换以避免加载 SQLite 驱动。
vi.mock("@/lib/db/repos/optimizerRepo.js", () => ({
  getLatestOptimizerAssessments: mocks.getLatestAssessments,
}));

// 设置仓储只返回关闭自动写入的安全默认值。
vi.mock("@/lib/db/repos/settingsRepo.js", () => ({
  getSettings: mocks.getSettings,
  DEFAULT_AUTO_OPTIMIZER: { comboNames: [], autoDisable: false, autoReorder: false, analysisIntervalMinutes: 30 },
}));

// 替换动作服务，单独验证 HTTP 映射。
vi.mock("@/lib/optimizer/actionsService.js", () => ({
  undoOptimizerRun: mocks.undoRun,
  undoOptimizerAction: mocks.undoAction,
  releaseOptimizerAction: mocks.releaseAction,
}));

// 替换分析执行器，避免启动真实 AI 或日志清理。
vi.mock("@/lib/optimizer/analysisRunner.js", () => ({ executeOptimizerAnalysis: mocks.analyze }));

// 替换组合仓储。
vi.mock("@/lib/db/repos/combosRepo.js", () => ({
  getCombos: mocks.listCombos,
  createCombo: mocks.createCombo,
  updateCombo: mocks.updateCombo,
}));

// 替换禁用模型读取。
vi.mock("@/lib/disabledModelsDb.js", () => ({ getDisabledModels: mocks.getDisabled }));

// 替换模型目录构建。
vi.mock("@/app/api/v1/models/route.js", () => ({ buildModelsList: mocks.buildCatalog }));

// 组合调度重置只验证调用边界，避免导入真实数据库初始化链。
vi.mock("open-sse/services/combo.js", () => ({ resetComboRotation: vi.fn() }));

// 替换内部探针请求。
vi.mock("@/sse/services/optimizerInternal.js", () => ({ requestOptimizerProbe: vi.fn() }));

// 替换探针执行器，验证参数和持久化等待。
vi.mock("@/lib/optimizer/probes.js", () => ({
  PROBE_CAPABILITIES: ["text", "code", "tool", "vision"],
  runModelProbes: mocks.runProbes,
}));

// 导入待测路由。
const runsModule = await import("@/app/api/optimizer/runs/route.js");
const runDetailModule = await import("@/app/api/optimizer/runs/[id]/route.js");
const runUndoModule = await import("@/app/api/optimizer/runs/[id]/undo/route.js");
const actionModule = await import("@/app/api/optimizer/actions/[id]/route.js");
const analyzeModule = await import("@/app/api/optimizer/analyze/route.js");
const evaluateModule = await import("@/app/api/optimizer/evaluate/route.js");
// 组合生成路由复用同一批组合和目录模拟。
const generateModule = await import("@/app/api/optimizer/generate/route.js");
// 冷却状态接口直接使用独立内存模块，不依赖数据库。
const rateLimitsModule = await import("@/app/api/optimizer/rate-limits/route.js");
const rateLimitStore = await import("open-sse/services/modelRateLimitCooldown.js");

describe("optimizer API contracts", () => {
  beforeEach(() => {
    // 每条接口用例从空冷却表开始，避免真实内存状态串用例。
    rateLimitStore.clearProviderRateLimit();
    vi.clearAllMocks();
    mocks.getRun.mockResolvedValue(mocks.run);
    mocks.deleteRun.mockResolvedValue({ deleted: 1 });
    mocks.clearRuns.mockResolvedValue({ deleted: 2 });
    mocks.listRuns.mockResolvedValue([mocks.run]);
    mocks.getSettings.mockResolvedValue({ autoOptimizer: { comboNames: [], autoDisable: false, autoReorder: false } });
    mocks.undoRun.mockResolvedValue({ results: [], conflicts: [] });
    mocks.undoAction.mockResolvedValue({ ok: true });
    mocks.releaseAction.mockResolvedValue({ ok: true });
    mocks.analyze.mockResolvedValue({ status: 200, run: mocks.run });
    mocks.getDisabled.mockResolvedValue({});
    mocks.getLatestAssessments.mockResolvedValue([]);
    mocks.listCombos.mockResolvedValue([]);
    mocks.updateCombo.mockImplementation(async (id, data) => ({ id, ...data, updatedAt: "2026-12-13T00:00:01.000Z" }));
    mocks.buildCatalog.mockResolvedValue([{ id: "p/a", owned_by: "p", capabilities: { tools: true } }, { id: "p/b", owned_by: "p", capabilities: { tools: true } }, { id: "main", owned_by: "combo" }]);
    mocks.createRun.mockResolvedValue({ id: "eval-1" });
    mocks.updateRun.mockResolvedValue({ id: "eval-1", status: "completed" });
    mocks.createAssessment.mockImplementation(async (data) => ({ id: "assessment-1", ...data }));
  });

  it("运行列表、单条不存在和删除返回正确状态", async () => {
    const listResponse = await runsModule.GET(new Request("http://localhost/api/optimizer/runs?limit=5"));
    expect(listResponse.status).toBe(200);
    expect((await listResponse.json()).runs).toHaveLength(1);
    const missingResponse = await runDetailModule.DELETE(new Request("http://localhost"), { params: Promise.resolve({ id: "missing" }) });
    mocks.getRun.mockResolvedValueOnce(null);
    const notFound = await runDetailModule.DELETE(new Request("http://localhost"), { params: Promise.resolve({ id: "missing" }) });
    expect(notFound.status).toBe(404);
    expect(missingResponse.status).toBe(200);
    const deleted = await runDetailModule.DELETE(new Request("http://localhost"), { params: Promise.resolve({ id: "run-1" }) });
    expect(deleted.status).toBe(200);
    expect(mocks.deleteRun).toHaveBeenCalledWith("run-1");
  });

  it("批量撤销只返回逐项运行时结果，不存在组合冲突 409", async () => {
    // 正常撤销返回 200。
    const ok = await runUndoModule.POST(new Request("http://localhost", { method: "POST" }), { params: Promise.resolve({ id: "run-1" }) });
    expect(ok.status).toBe(200);
    // 即使结果里保留旧字段，也不再映射为组合合并冲突。
    mocks.undoRun.mockResolvedValueOnce({ results: [{ actionId: "a1", ok: false }], conflicts: [], configChanged: false });
    const partial = await runUndoModule.POST(new Request("http://localhost", { method: "POST" }), { params: Promise.resolve({ id: "run-1" }) });
    expect(partial.status).toBe(200);
    expect((await partial.json()).configChanged).toBe(false);
  });

  it("动作释放与撤销分别调用对应服务", async () => {
    const release = await actionModule.PATCH(new Request("http://localhost", { method: "PATCH", body: JSON.stringify({ mode: "release" }) }), { params: Promise.resolve({ id: "a1" }) });
    expect(release.status).toBe(200);
    expect(mocks.releaseAction).toHaveBeenCalledOnce();
    await actionModule.PATCH(new Request("http://localhost", { method: "PATCH", body: "{}" }), { params: Promise.resolve({ id: "a1" }) });
    expect(mocks.undoAction).toHaveBeenCalledOnce();
  });

  it("分析接口透传 409 和 429，不改成统一成功", async () => {
    mocks.analyze.mockResolvedValueOnce({ status: 409, error: "running" });
    const response = await analyzeModule.POST(new Request("http://localhost", { method: "POST", body: "{}" }));
    expect(response.status).toBe(409);
  });

  it("评估拒绝空模型、组合名和不可路由模型", async () => {
    const empty = await evaluateModule.POST(new Request("http://localhost", { method: "POST", body: JSON.stringify({ models: [] }) }));
    expect(empty.status).toBe(400);
    const invalid = await evaluateModule.POST(new Request("http://localhost", { method: "POST", body: JSON.stringify({ models: ["main", "missing/model"] }) }));
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).excluded).toHaveLength(2);
    expect(mocks.runProbes).not.toHaveBeenCalled();
  });

  it("限流状态按供应商返回，DELETE 支持单个供应商和全部解除", async () => {
    // 同供应商两个模型只形成一条记录，另一个供应商独立。
    rateLimitStore.recordModelRateLimit("p/a", { enabled: true, baseSeconds: 60, now: 1000000, headers: new Headers({ "retry-after": "120" }) });
    rateLimitStore.recordModelRateLimit("p/b", { enabled: true, baseSeconds: 60, now: 1000000, headers: new Headers({ "retry-after": "120" }) });
    rateLimitStore.recordModelRateLimit("q/a", { enabled: true, baseSeconds: 60, now: 1000000 });
    // 查询状态时应包含两个供应商和服务端时间。
    const listed = await rateLimitsModule.GET();
    expect(listed.status).toBe(200);
    const initial = await listed.json();
    expect(initial.rateLimits).toHaveLength(2);
    expect(typeof initial.serverTime).toBe("number");
    expect(initial.rateLimits.find((item) => item.provider === "p")).toMatchObject({ lastModel: "p/b", consecutive: 2, total: 2, source: "retry_after" });
    // provider 参数只删除 p，不影响 q。
    const deletedOne = await rateLimitsModule.DELETE(new Request("http://localhost/api/optimizer/rate-limits?provider=p", { method: "DELETE" }));
    expect(deletedOne.status).toBe(200);
    expect((await deletedOne.json()).rateLimits.map((item) => item.provider)).toEqual(["q"]);
    // all 清空剩余记录；旧 model=all 参数仍兼容。
    const deletedAll = await rateLimitsModule.DELETE(new Request("http://localhost/api/optimizer/rate-limits?model=all", { method: "DELETE" }));
    expect((await deletedAll.json()).rateLimits).toEqual([]);
  });

  it("工作台目录预览只读，useCatalog 不能扩大创建范围", async () => {
    // 目录预览无需白名单即可使用真实可路由目录。
    const preview = await generateModule.POST(new Request("http://localhost", { method: "POST", body: JSON.stringify({ mode: "preview", useCatalog: true, targetCapability: "tool" }) }));
    expect(preview.status).toBe(200);
    const payload = await preview.json();
    expect(payload.preview.models).toEqual(expect.arrayContaining(["p/a", "p/b"]));
    expect(mocks.createCombo).not.toHaveBeenCalled();
    // 创建时伪造 useCatalog 不会扫描全目录；没有显式模型或授权组合应拒绝。
    const create = await generateModule.POST(new Request("http://localhost", { method: "POST", body: JSON.stringify({ mode: "create", useCatalog: true, name: "generated", targetCapability: "tool" }) }));
    expect(create.status).toBe(400);
    expect(mocks.createCombo).not.toHaveBeenCalled();
  });

  it("手动 selectedModels 决定创建名单，空名单不会回退为自动全量", async () => {
    // 准备两个可创建模型，其中 p/b 被全局禁用。
    mocks.createCombo.mockImplementation(async (data) => ({ id: "created", ...data }));
    mocks.getDisabled.mockResolvedValue({ p: ["b"] });
    // 显式选择 p/a，同时混入禁用的 p/b 和范围外的 p/c。
    const created = await generateModule.POST(new Request("http://localhost", {
      method: "POST",
      body: JSON.stringify({ mode: "create", models: ["p/a", "p/b", "p/c"], selectedModels: ["p/a", "p/b", "p/c"], name: "manual-selection" }),
    }));
    expect(created.status).toBe(200);
    expect(mocks.createCombo.mock.calls[0][0].models).toEqual(["p/a"]);
    // 空数组是明确的“不选择”，返回 400 且不创建组合。
    const empty = await generateModule.POST(new Request("http://localhost", {
      method: "POST",
      body: JSON.stringify({ mode: "create", models: ["p/a", "p/b"], selectedModels: [], name: "empty-selection" }),
    }));
    expect(empty.status).toBe(400);
    expect(mocks.createCombo).toHaveBeenCalledTimes(1);
  });

  it("工作台更新仅限目标原成员，保留未生成成员并处理版本冲突", async () => {
    // 目标组合包含三个成员，目录中另有不属于该组合的模型。
    const target = { id: "c1", name: "main", models: ["p/a", "p/c"], updatedAt: "2026-12-13T00:00:00.000Z" };
    mocks.listCombos.mockResolvedValue([target]);
    // 预览不能通过额外 models 加入外部模型。
    const preview = await generateModule.POST(new Request("http://localhost", { method: "POST", body: JSON.stringify({ mode: "preview", comboId: "c1", models: ["p/b"], targetCapability: "tool" }) }));
    expect(preview.status).toBe(200);
    expect((await preview.json()).preview.models).toEqual(["p/a"]);
    // 确认更新后，未入选的原成员 p/c 必须保留在末尾。
    const updated = await generateModule.POST(new Request("http://localhost", { method: "POST", body: JSON.stringify({ mode: "update", comboId: "c1", confirmUpdate: true, expectedUpdatedAt: target.updatedAt, targetCapability: "tool" }) }));
    expect(updated.status).toBe(200);
    expect(mocks.updateCombo.mock.calls[0][1].models).toEqual(["p/a", "p/c"]);
    expect(mocks.updateCombo.mock.calls[0][2]).toEqual({ expectedUpdatedAt: target.updatedAt });
    // 仓储报告版本冲突时返回 409，且不伪造成功动作。
    mocks.updateCombo.mockResolvedValueOnce({ conflict: true, current: { ...target, models: ["p/c"] } });
    const conflict = await generateModule.POST(new Request("http://localhost", { method: "POST", body: JSON.stringify({ mode: "update", comboId: "c1", confirmUpdate: true, expectedUpdatedAt: target.updatedAt, targetCapability: "tool" }) }));
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).current.models).toEqual(["p/c"]);
  });

  it("评估默认同名只测一次，全量模式保留各供应商，禁用项不发起请求", async () => {
    // 目录提供两个供应商的同名模型和一个独立模型。
    mocks.buildCatalog.mockResolvedValue([
      { id: "p/same", owned_by: "p", capabilities: {} },
      { id: "q/same", owned_by: "q", capabilities: {} },
      { id: "p/disabled", owned_by: "p", capabilities: {} },
    ]);
    // p/disabled 通过供应商数组禁用。
    mocks.getDisabled.mockResolvedValue({ p: ["disabled"] });
    // 模拟探针正常返回，避免依赖真实上游。
    mocks.runProbes.mockImplementation(async ({ models }) => ({ results: models.map((model) => ({ model, capability: "text", status: "pass" })), skipped: [], stoppedReason: null }));
    // 默认请求三个模型时，只实测 p/same，并记录同名跳过和禁用原因。
    const response = await evaluateModule.POST(new Request("http://localhost", {
      method: "POST",
      body: JSON.stringify({ models: ["p/same", "q/same", "p/disabled"], capabilities: ["text"] }),
    }));
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(mocks.runProbes.mock.calls.at(-1)[0].models).toEqual(["p/same"]);
    expect(payload.excluded).toEqual(expect.arrayContaining([
      { model: "q/same", reason: "duplicate_name_skipped", reusable: true },
      { model: "p/disabled", reason: "manually_disabled", reusable: false },
    ]));
    // 显式全量时两个供应商分别实测，禁用模型仍然排除。
    const full = await evaluateModule.POST(new Request("http://localhost", {
      method: "POST",
      body: JSON.stringify({ models: ["p/same", "q/same", "p/disabled"], capabilities: ["text"], fullEvaluation: true }),
    }));
    expect(full.status).toBe(200);
    expect(mocks.runProbes.mock.calls.at(-1)[0].models).toEqual(["p/same", "q/same"]);
  });

  it("跨供应商同名不跳过，每个 provider/model 都需单独评估自身可用性", async () => {
    // 历史有 p/same 的 text pass，但 q/same 仍需自己跑探针。
    // 原因：历史覆盖来自另一个供应商，且可能已过期；每个 provider/model 必须有自身可用性记录。
    mocks.buildCatalog.mockResolvedValue([{ id: "q/same", owned_by: "q", capabilities: {} }]);
    mocks.getLatestAssessments.mockResolvedValue([{ model: "p/same", capability: "text", status: "pass", evidenceSource: "probe", assessedAt: "2026-12-01T00:00:00Z" }]);
    mocks.runProbes.mockImplementation(async ({ models, capabilities }) => ({
      results: models.flatMap((model) => capabilities.map((capability) => ({ model, capability, status: "pass", evidenceSource: "probe" }))),
      skipped: [],
      stoppedReason: null,
    }));
    const result = await evaluateModule.POST(new Request("http://localhost", {
      method: "POST",
      body: JSON.stringify({ models: ["q/same"], capabilities: ["text"] }),
    }));
    expect(result.status).toBe(200);
    // q/same 必须实际跑探针，不管 p/same 历史是否覆盖。
    expect(mocks.runProbes).toHaveBeenCalledTimes(1);
    expect(mocks.runProbes.mock.calls[0][0].models).toEqual(["q/same"]);
    // 必须创建评估运行，因为有实际探针执行。
    expect(mocks.createRun).toHaveBeenCalled();
  });

  it("hasOwnHistory 优先于 scheduledHere：有自身历史的同名模型不跳过", async () => {
    // p/same 在本次请求里排第二，但它自己有历史评估 → 不应被 scheduledHere 跳过。
    // scheduledHere 只处理「本次请求里先出现了同 leafName 的其他供应商模型」的情况；
    // 而 hasOwnHistory 意味着用户主动请求对这个模型重新评估。
    mocks.buildCatalog.mockResolvedValue([
      { id: "q/same", owned_by: "q", capabilities: {} },
      { id: "p/same", owned_by: "p", capabilities: {} },
    ]);
    // p/same 自己有历史记录（hasOwnHistory=true），q/same 没有。
    mocks.getLatestAssessments.mockResolvedValue([
      { model: "p/same", capability: "text", status: "pass", evidenceSource: "probe", assessedAt: "2026-12-01T00:00:00Z" },
    ]);
    mocks.runProbes.mockImplementation(async ({ models }) => ({ results: models.map((model) => ({ model, capability: "text", status: "pass" })), skipped: [], stoppedReason: null }));
    // 注意顺序：q/same 在前（无历史），p/same 在后（有历史）。
    const response = await evaluateModule.POST(new Request("http://localhost", {
      method: "POST",
      body: JSON.stringify({ models: ["q/same", "p/same"], capabilities: ["text"] }),
    }));
    expect(response.status).toBe(200);
    // p/same 有自身历史 → 不跳过。q/same 本次请求内先被选中 → scheduledHere 标记但 p/same hasOwnHistory=true 拦截。
    const payload = await response.json();
    expect(mocks.runProbes).toHaveBeenCalledTimes(1);
    // 两个模型都应该进 probe，因为 p/same 的 hasOwnHistory 优先级更高。
    expect(mocks.runProbes.mock.calls[0][0].models).toEqual(["q/same", "p/same"]);
    // excluded 里不应该有任何 duplicate_name_skipped。
    expect(payload.excluded.find((item) => item.reason === "duplicate_name_skipped")).toBeUndefined();
  });

  it("跨请求历史覆盖不再触发 allReused=true，必须实际跑探针", async () => {
    // 旧逻辑：历史同名覆盖全部能力时，跳过所有请求模型返回 allReused=true。
    // 新逻辑：跨请求不跳过任何模型。即使历史有同名覆盖，也必须实际跑探针。
    mocks.buildCatalog.mockResolvedValue([
      { id: "p/same", owned_by: "p", capabilities: {} },
      { id: "q/same", owned_by: "q", capabilities: {} },
    ]);
    // 历史 p/same 已经通过全部能力。
    mocks.getLatestAssessments.mockResolvedValue([
      { model: "p/same", capability: "text", status: "pass", evidenceSource: "probe", assessedAt: "2026-12-01T00:00:00Z" },
      { model: "p/same", capability: "code", status: "pass", evidenceSource: "probe", assessedAt: "2026-12-01T00:00:00Z" },
      { model: "p/same", capability: "tool", status: "pass", evidenceSource: "probe", assessedAt: "2026-12-01T00:00:00Z" },
      { model: "p/same", capability: "vision", status: "pass", evidenceSource: "probe", assessedAt: "2026-12-01T00:00:00Z" },
    ]);
    mocks.runProbes.mockImplementation(async ({ models, capabilities }) => ({
      results: models.flatMap((model) => capabilities.map((capability) => ({ model, capability, status: "pass", evidenceSource: "probe" }))),
      skipped: [],
      stoppedReason: null,
    }));
    // 只请求 q/same（跨供应商同名完全覆盖场景）。
    const result = await evaluateModule.POST(new Request("http://localhost", {
      method: "POST",
      body: JSON.stringify({ models: ["q/same"] }),
    }));
    expect(result.status).toBe(200);
    // q/same 必须实际跑探针，不管 p/same 历史是否覆盖所有能力。
    expect(mocks.runProbes).toHaveBeenCalledTimes(1);
    expect(mocks.runProbes.mock.calls[0][0].models).toEqual(["q/same"]);
    // 必须创建评估运行。
    expect(mocks.createRun).toHaveBeenCalled();
    // 返回值不应该有 allReused=true（这个分支已被移除）。
    const payload = await result.json();
    expect(payload.allReused).toBeUndefined();
    expect(payload.run).toBeTruthy();
  });

  it("三供应商同名混合：q/same 本次跳过，p/same hasOwnHistory 保留，r/same 最后保留", async () => {
    // 更完整的同名混合同名：三个供应商，两个有自身历史，第一个保留作为本次代表。
    mocks.buildCatalog.mockResolvedValue([
      { id: "p/same", owned_by: "p", capabilities: {} },
      { id: "q/same", owned_by: "q", capabilities: {} },
      { id: "r/same", owned_by: "r", capabilities: {} },
    ]);
    // p/same 和 r/same 有自身历史，q/same 没有。
    mocks.getLatestAssessments.mockResolvedValue([
      { model: "p/same", capability: "text", status: "pass", assessedAt: "2026-12-01T00:00:00Z" },
      { model: "r/same", capability: "text", status: "pass", assessedAt: "2026-12-01T00:00:00Z" },
    ]);
    mocks.runProbes.mockImplementation(async ({ models }) => ({ results: models.map((model) => ({ model, capability: "text", status: "pass" })), skipped: [], stoppedReason: null }));
    // 顺序：p/same (有历史) → q/same (无历史) → r/same (有历史)。
    const response = await evaluateModule.POST(new Request("http://localhost", {
      method: "POST",
      body: JSON.stringify({ models: ["p/same", "q/same", "r/same"], capabilities: ["text"] }),
    }));
    expect(response.status).toBe(200);
    const payload = await response.json();
    // p/same 先选中 → scheduledNames.add("same")。
    // q/same 无历史 → scheduledHere("same"已标记) → 跳过。
    // r/same hasOwnHistory=true → 即使 scheduledHere 也不跳过。
    expect(mocks.runProbes.mock.calls[0][0].models).toEqual(["p/same", "r/same"]);
    expect(payload.excluded).toEqual(expect.arrayContaining([
      { model: "q/same", reason: "duplicate_name_skipped", reusable: true },
    ]));
    expect(payload.excluded).not.toContainEqual(expect.objectContaining({ model: "p/same", reason: "duplicate_name_skipped" }));
    expect(payload.excluded).not.toContainEqual(expect.objectContaining({ model: "r/same", reason: "duplicate_name_skipped" }));
  });

  it("评估等待结果落库并返回完整记录", async () => {
    mocks.runProbes.mockImplementation(async ({ onResult }) => {
      await onResult({ model: "p/a", capability: "text", status: "pass" });
      return { results: [{ model: "p/a", capability: "text", status: "pass" }], skipped: [], stoppedReason: null };
    });
    const response = await evaluateModule.POST(new Request("http://localhost", { method: "POST", body: JSON.stringify({ models: ["p/a"], capabilities: ["text", "bad"] }) }));
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.results[0].id).toBe("assessment-1");
    expect(data.run.status).toBe("completed");
    expect(mocks.runProbes.mock.calls[0][0].capabilities).toEqual(["text"]);
  });
});
