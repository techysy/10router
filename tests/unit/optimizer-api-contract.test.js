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
    // 同一时刻的两次 429 属于同一轮事件：P0-2 规定窗口内重复不抬高连续次数。
    expect(initial.rateLimits.find((item) => item.provider === "p")).toMatchObject({ lastModel: "p/b", consecutive: 1, total: 2, source: "retry_after" });
    // provider 参数只删除 p，不影响 q。
    const deletedOne = await rateLimitsModule.DELETE(new Request("http://localhost/api/optimizer/rate-limits?provider=p", { method: "DELETE" }));
    expect(deletedOne.status).toBe(200);
    expect((await deletedOne.json()).rateLimits.map((item) => item.provider)).toEqual(["q"]);
    // all 清空剩余记录；旧 model=all 参数仍兼容。
    const deletedAll = await rateLimitsModule.DELETE(new Request("http://localhost/api/optimizer/rate-limits?model=all", { method: "DELETE" }));
    expect((await deletedAll.json()).rateLimits).toEqual([]);
  });

  it("窗口内重复 429 不递增，窗口过期后才升级，成功恢复后从 1 重新计", () => {
    // 固定时间轴，避免依赖真实时钟。
    const T = 5_000_000;
    rateLimitStore.clearProviderRateLimit();
    // 首次限流：连续次数 1。
    const first = rateLimitStore.recordModelRateLimit("p/a", { baseSeconds: 10, now: T });
    expect(first.consecutive).toBe(1);
    // 窗口内（T+1s，窗口到 T+10s）同供应商再次 429：同一轮事件，保持 1。
    const inWindow = rateLimitStore.recordModelRateLimit("p/b", { baseSeconds: 10, now: T + 1000 });
    expect(inWindow.consecutive).toBe(1);
    expect(inWindow.cooldownMs).toBe(10000);
    // 窗口过期后再限流：视为新一轮，升到 2（P0-2：过期才 +1）。
    const afterExpiry = rateLimitStore.recordModelRateLimit("p/a", { baseSeconds: 10, now: T + 11000 });
    expect(afterExpiry.consecutive).toBe(2);
    expect(afterExpiry.cooldownMs).toBe(20000);
    // 成功后连续次数清零，下一次限流重新从 1 开始。
    rateLimitStore.recordModelRateLimitSuccess("p/b", { now: T + 40000 });
    const afterRecovery = rateLimitStore.recordModelRateLimit("p/a", { baseSeconds: 10, now: T + 41000 });
    expect(afterRecovery.consecutive).toBe(1);
    expect(afterRecovery.cooldownMs).toBe(10000);
    rateLimitStore.clearProviderRateLimit();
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

  it("创建和更新按提交的排序值升序落库（小=优先），同分保持预览顺序", async () => {
    mocks.createCombo.mockImplementation(async (data) => ({ id: "created", ...data }));
    // 手动改过的排序值必须影响最终落库顺序，而不是服务端评分顺序。
    const created = await generateModule.POST(new Request("http://localhost", {
      method: "POST",
      body: JSON.stringify({ mode: "create", models: ["p/a", "p/b"], name: "sorted", sortValues: { "p/a": 70, "p/b": 90 } }),
    }));
    expect(created.status).toBe(200);
    // 排序值 70 < 90，p/a 更优先，因此排在前面。
    expect(mocks.createCombo.mock.calls[0][0].models).toEqual(["p/a", "p/b"]);
    // 同分时保持预览中的原始顺序。
    mocks.createCombo.mockClear();
    const tied = await generateModule.POST(new Request("http://localhost", {
      method: "POST",
      body: JSON.stringify({ mode: "create", models: ["p/a", "p/b"], name: "tied", sortValues: { "p/a": 75, "p/b": 75 } }),
    }));
    expect(tied.status).toBe(200);
    expect(mocks.createCombo.mock.calls[0][0].models).toEqual(["p/a", "p/b"]);
    // 覆盖更新同样按排序值升序写入组合成员。
    const target = { id: "c1", name: "main", models: ["p/a", "p/b"], updatedAt: "2026-12-13T00:00:00.000Z" };
    mocks.listCombos.mockResolvedValue([target]);
    const updated = await generateModule.POST(new Request("http://localhost", {
      method: "POST",
      body: JSON.stringify({ mode: "update", comboId: "c1", confirmUpdate: true, overwrite: true, expectedUpdatedAt: target.updatedAt, models: ["p/a", "p/b"], sortValues: { "p/a": 60, "p/b": 95 } }),
    }));
    expect(updated.status).toBe(200);
    expect(mocks.updateCombo.mock.calls[0][1].models).toEqual(["p/a", "p/b"]);
  });

  it("工作台更新可用显式候选覆盖成员，未覆盖时保留原成员并处理版本冲突", async () => {
    // 目标组合包含两个成员，目录中另有一个不属于该组合的模型。
    const target = { id: "c1", name: "main", models: ["p/a", "p/c"], updatedAt: "2026-12-13T00:00:00.000Z" };
    mocks.listCombos.mockResolvedValue([target]);
    // 显式候选可用于更新预览，允许把组合替换成新的成员集合。
    const preview = await generateModule.POST(new Request("http://localhost", { method: "POST", body: JSON.stringify({ mode: "preview", comboId: "c1", models: ["p/b"], targetCapability: "tool" }) }));
    expect(preview.status).toBe(200);
    expect((await preview.json()).preview.models).toEqual(["p/b"]);
    // 覆盖更新会用预览成员完整替换目标成员，p/c 不再保留。
    const updated = await generateModule.POST(new Request("http://localhost", { method: "POST", body: JSON.stringify({ mode: "update", comboId: "c1", confirmUpdate: true, overwrite: true, expectedUpdatedAt: target.updatedAt, models: ["p/b"], targetCapability: "tool" }) }));
    expect(updated.status).toBe(200);
    expect(mocks.updateCombo.mock.calls[0][1].models).toEqual(["p/b"]);
    expect(mocks.updateCombo.mock.calls[0][2]).toEqual({ expectedUpdatedAt: target.updatedAt });
    // 未传候选时回退目标原成员，默认合并语义仍保留未入选的原成员。
    mocks.updateCombo.mockClear();
    const merged = await generateModule.POST(new Request("http://localhost", { method: "POST", body: JSON.stringify({ mode: "update", comboId: "c1", confirmUpdate: true, expectedUpdatedAt: target.updatedAt, targetCapability: "tool" }) }));
    expect(merged.status).toBe(200);
    expect(mocks.updateCombo.mock.calls[0][1].models).toEqual(["p/a", "p/c"]);
    // 仓储报告版本冲突时返回 409，且不伪造成功动作。
    mocks.updateCombo.mockResolvedValueOnce({ conflict: true, current: { ...target, models: ["p/c"] } });
    const conflict = await generateModule.POST(new Request("http://localhost", { method: "POST", body: JSON.stringify({ mode: "update", comboId: "c1", confirmUpdate: true, expectedUpdatedAt: target.updatedAt, targetCapability: "tool" }) }));
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).current.models).toEqual(["p/c"]);
  });

  it("评估只执行用户勾选的模型，不做同名跳过，全量参数不再生效", async () => {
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
    // 三个模型同名或同供应商，但用户勾选的每个可达模型都必须实测。
    const response = await evaluateModule.POST(new Request("http://localhost", {
      method: "POST",
      body: JSON.stringify({ models: ["p/same", "q/same", "p/disabled"], capabilities: ["text"] }),
    }));
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(mocks.runProbes.mock.calls.at(-1)[0].models).toEqual(["p/same", "q/same"]);
    // 只有禁用/不可路由被排除，不存在同名跳过。
    expect(payload.excluded).toEqual([{ model: "p/disabled", reason: "manually_disabled", reusable: false }]);
    expect(payload.excluded.find((item) => item.reason === "duplicate_name_skipped")).toBeUndefined();
    // 旧的全量参数被忽略，不会改变执行集合。
    const withLegacyFlag = await evaluateModule.POST(new Request("http://localhost", {
      method: "POST",
      body: JSON.stringify({ models: ["p/same", "q/same"], capabilities: ["text"], fullEvaluation: true }),
    }));
    expect(withLegacyFlag.status).toBe(200);
    expect(mocks.runProbes.mock.calls.at(-1)[0].models).toEqual(["p/same", "q/same"]);
  });

  it("其他供应商的历史同名覆盖不影响本次勾选模型的实测", async () => {
    // 历史有 p/same 的 text pass，但 q/same 仍需自己跑探针。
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
    const payload = await result.json();
    expect(payload.allReused).toBeUndefined();
    expect(payload.run).toBeTruthy();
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
