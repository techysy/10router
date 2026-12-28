// P0-6：规则查询失败必须保留旧快照，不能用空数组清空请求路径上的规则。
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listActions: vi.fn(),
  listAssessments: vi.fn(),
  getSettings: vi.fn(),
  listRules: vi.fn(),
  listCooldowns: vi.fn(),
}));

vi.mock("@/lib/db/index.js", () => ({
  listActiveOptimizerActions: mocks.listActions,
  getLatestOptimizerAssessments: mocks.listAssessments,
}));
vi.mock("@/lib/db/repos/settingsRepo.js", () => ({ getSettings: mocks.getSettings }));
vi.mock("@/lib/optimizer/ruleRepository.js", () => ({ listActiveErrorRules: mocks.listRules }));
vi.mock("@/lib/optimizer/cooldownPolicy.js", () => ({ listCooldownConfigs: mocks.listCooldowns }));

const runtime = await import("@/sse/services/optimizerRuntime.js");

describe("refreshOptimizerRuntime 规则查询失败", () => {
  beforeEach(() => {
    global._optimizerRuntimeState.snapshot = {
      actions: [],
      assessments: [],
      errorRules: [{ ruleId: "old-rule" }],
      traffic: {},
      loadedAt: 123,
    };
    global._optimizerRuntimeState.lastError = null;
    mocks.getSettings.mockResolvedValue({ autoOptimizer: { enabled: true } });
    mocks.listActions.mockResolvedValue([]);
    mocks.listAssessments.mockResolvedValue([]);
    mocks.listCooldowns.mockResolvedValue({});
  });

  it("查询失败时保留旧 errorRules", async () => {
    mocks.listRules.mockRejectedValue(new Error("db locked"));
    await runtime.refreshOptimizerRuntime({ force: true });
    expect(global._optimizerRuntimeState.snapshot.errorRules.map((rule) => rule.ruleId)).toEqual(["old-rule"]);
    expect(global._optimizerRuntimeState.lastError).toBeNull();
  });

  it("查询成功时用新结果替换旧规则", async () => {
    mocks.listRules.mockResolvedValue([{ ruleId: "new-rule", action: "observe" }]);
    await runtime.refreshOptimizerRuntime({ force: true });
    expect(global._optimizerRuntimeState.snapshot.errorRules.map((rule) => rule.ruleId)).toEqual(["new-rule"]);
  });
});
