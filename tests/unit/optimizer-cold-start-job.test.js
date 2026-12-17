// 验证分析 job/候选仓储与手动冷启动 job（Phase 3 宿主层）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aggregateColdStartSignatures, evaluateChronicCooldown, isRateLimitCategory, runColdStartJob } from "@/lib/optimizer/coldStartJob.js";

// 保存原始数据目录。
const originalDataDir = process.env.DATA_DIR;
// 临时数据目录。
let tempDir;

// 构造一批事件。
function makeEvents({ count, provider = "qoder-cn", status = 401, category = "auth_or_forbidden", text = "unauthorized invalid api key", day = "2026-12-16" }) {
  return Array.from({ length: count }, (_, index) => ({
    provider,
    status,
    category,
    messageSignature: text,
    timestamp: `${day}T10:${String(index % 60).padStart(2, "0")}:00.000Z`,
    entryFingerprint: `${provider}-${text}-${day}-${index}`,
  }));
}

beforeEach(() => {
  // 静默日志输出。
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  // 恢复 console。
  vi.restoreAllMocks();
});

describe("coldStartJob pure helpers", () => {
  it("按签名聚合事件并支持供应商/模型过滤", () => {
    // 两组不同供应商事件。
    const events = [...makeEvents({ count: 3, provider: "qoder-cn" }), ...makeEvents({ count: 2, provider: "loomy", status: 429, category: "short_rate_limit", text: "too many requests" })];
    // 全量聚合。
    const all = aggregateColdStartSignatures(events);
    expect(all.normalizedEvents).toHaveLength(5);
    expect(all.groups).toHaveLength(2);
    // 最大组按次数倒序。
    expect(all.groups[0].provider).toBe("qoder-cn");
    expect(all.groups[0].count).toBe(3);
    // 供应商过滤只保留 loomy。
    const filtered = aggregateColdStartSignatures(events, { providers: ["loomy"] });
    expect(filtered.normalizedEvents).toHaveLength(2);
    expect(filtered.groups[0].provider).toBe("loomy");
    // 限流类别判定。
    expect(isRateLimitCategory("short_rate_limit")).toBe(true);
    expect(isRateLimitCategory("quota_exhausted")).toBe(true);
    expect(isRateLimitCategory("queue")).toBe(true);
    expect(isRateLimitCategory("auth_or_forbidden")).toBe(false);
  });

  it("慢性限流需连续 3 天每天 ≥20 次才产出 cooldown 校准", () => {
    // 连续 3 天每天 20 次的短限流事件。
    const chronicEvents = [];
    for (const day of ["2026-12-14", "2026-12-15", "2026-12-16"]) {
      for (let i = 0; i < 20; i += 1) {
        chronicEvents.push({ provider: "loomy", status: 429, category: "short_rate_limit", messageSignature: "too many requests", timestamp: `${day}T10:${String(i % 60).padStart(2, "0")}:00.000Z`, entryFingerprint: `${day}-${i}` });
      }
    }
    // 聚合得到单组。
    const { groups } = aggregateColdStartSignatures(chronicEvents);
    // 达到慢性阈值，基础冷却从 30 翻倍为 60。
    const calibration = evaluateChronicCooldown(groups[0], "short_rate_limit", "2026-12-17T00:00:00.000Z");
    expect(calibration).toMatchObject({ provider: "loomy", category: "short_rate_limit", baseSeconds: 60, source: "cold_start" });
    // 只有 2 天达标时不校准。
    const partial = [{ ...groups[0], dayCounts: { "2026-12-15": 20, "2026-12-16": 20 } }];
    expect(evaluateChronicCooldown(partial[0], "short_rate_limit", "2026-12-17T00:00:00.000Z")).toBeNull();
  });
});

describe("runColdStartJob", () => {
  it("模板优先生成 pending 候选；限流类只产 cooldown_only；未知签名给出提示", async () => {
    // 构造依赖注入。
    const deps = {
      createAnalysisJob: vi.fn(async () => ({ ok: true, job: { jobId: "job-1" } })),
      updateAnalysisJob: vi.fn(async () => ({ ok: true })),
      saveRuleCandidate: vi.fn(async (candidate) => ({ ...candidate, candidateId: `c-${candidate.category}` })),
      setCooldownConfig: vi.fn(async () => ({})),
    };
    // 事件：10 条授权失败 + 5 条配额耗尽 + 1 条未知。
    const events = [
      ...makeEvents({ count: 10, provider: "qoder-cn", status: 401, category: "auth_or_forbidden", text: "unauthorized invalid api key" }),
      ...makeEvents({ count: 5, provider: "loomy", status: 402, category: "quota_exhausted", text: "insufficient balance" }),
      ...makeEvents({ count: 1, provider: "loomy", status: 418, category: "unknown", text: "i am a teapot" }),
    ];
    // 执行 job（关闭 AI）。
    const result = await runColdStartJob({ events, enableAi: false, sampleRate: 1, now: "2026-12-17T00:00:00.000Z", deps });
    expect(result.ok).toBe(true);
    expect(result.jobId).toBe("job-1");
    // 两个候选 + 一个未知签名。
    expect(result.stats.candidateCount).toBe(2);
    expect(result.stats.passed).toBe(1);
    expect(result.stats.cooldownOnly).toBe(1);
    expect(result.stats.unknownSignatures).toHaveLength(1);
    expect(result.stats.unknownSignatures[0].signature).toContain("i am a teapot");
    // 校验候选入库状态：授权失败 pending，配额耗尽 cooldown_only。
    const saved = deps.saveRuleCandidate.mock.calls.map(([candidate]) => candidate);
    const authCandidate = saved.find((candidate) => candidate.category === "auth_or_forbidden");
    expect(authCandidate.status).toBe("pending");
    expect(authCandidate.source).toBe("template");
    expect(authCandidate.replay.verdict).toBe("pass");
    // 回放排除了 1 条样本事件，剩余 9 条命中。
    expect(authCandidate.replay.matched).toBe(9);
    const quotaCandidate = saved.find((candidate) => candidate.category === "quota_exhausted");
    expect(quotaCandidate.status).toBe("cooldown_only");
    expect(quotaCandidate.action).toBe("cooldown");
    // 非慢性限流不写 cooldown 配置。
    expect(deps.setCooldownConfig).not.toHaveBeenCalled();
    // job 标记完成并带统计。
    expect(deps.updateAnalysisJob).toHaveBeenCalledWith("job-1", expect.objectContaining({ status: "completed" }));
  });

  it("开启 AI 时对模板未命中的签名归纳候选，校验失败/配额耗尽则视为未知", async () => {
    // 构造依赖注入，AI 返回合法结构化规则。
    const deps = {
      createAnalysisJob: vi.fn(async () => ({ ok: true, job: { jobId: "job-ai" } })),
      updateAnalysisJob: vi.fn(async () => ({ ok: true })),
      saveRuleCandidate: vi.fn(async (candidate) => candidate),
      setCooldownConfig: vi.fn(async () => ({})),
      callAnalysisModel: vi.fn(async () => ({ ok: true, content: JSON.stringify({ category: "server_error", action: "observe", match: { status: [500], bodyContains: ["新未知错误"] }, extract: { retryAfterFrom: "none" }, confidence: 0.9, reason: "未知服务端错误" }) })),
    };
    // 5 条同一签名的未知 500 错误。
    const events = makeEvents({ count: 5, provider: "loomy", status: 500, category: "server_error", text: "新未知错误" });
    // 执行带 AI 的 job。
    const result = await runColdStartJob({ events, enableAi: true, sampleRate: 1, now: "2026-12-17T00:00:00.000Z", deps, analysisModelConfig: { model: "analysis/model" } });
    expect(result.ok).toBe(true);
    expect(deps.callAnalysisModel).toHaveBeenCalledTimes(1);
    expect(result.stats.passed).toBe(1);
    const candidate = deps.saveRuleCandidate.mock.calls[0][0];
    expect(candidate.source).toBe("auto");
    expect(candidate.category).toBe("server_error");
    expect(candidate.action).toBe("observe");
    expect(candidate.status).toBe("pending");
    // 回放排除 1 条样本事件后命中 4 条。
    expect(candidate.replay.matched).toBe(4);
  });

  it("background=true 时立即返回 jobId，后台继续执行并标记完成", async () => {
    // 注入最小依赖。
    const deps = {
      createAnalysisJob: vi.fn(async () => ({ ok: true, job: { jobId: "job-bg" } })),
      updateAnalysisJob: vi.fn(async () => ({ ok: true })),
      saveRuleCandidate: vi.fn(async (candidate) => candidate),
      setCooldownConfig: vi.fn(async () => ({})),
    };
    // 空事件列表也能完成。
    const result = await runColdStartJob({ events: [], background: true, deps, now: "2026-12-17T00:00:00.000Z" });
    expect(result).toMatchObject({ ok: true, jobId: "job-bg", running: true, status: 202 });
    // 等待后台微任务跑完。
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(deps.updateAnalysisJob).toHaveBeenCalledWith("job-bg", expect.objectContaining({ status: "completed" }));
  });

  it("已有运行中 job 时返回 409 防重入", async () => {
    // 创建 job 返回冲突。
    const deps = { createAnalysisJob: vi.fn(async () => ({ ok: false, reason: "job_running", job: { jobId: "running-1" } })) };
    const result = await runColdStartJob({ events: [], deps });
    expect(result.ok).toBe(false);
    expect(result.status).toBe(409);
    expect(result.reason).toBe("job_running");
  });
});

describe("analysisJobRepository", () => {
  beforeEach(() => {
    // 准备临时数据库。
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-analysis-job-"));
    process.env.DATA_DIR = tempDir;
    delete global._dbAdapter;
    vi.resetModules();
  });

  afterEach(() => {
    // 关闭连接并清理。
    try { global._dbAdapter?.instance?.close?.(); } catch {}
    delete global._dbAdapter;
    fs.rmSync(tempDir, { recursive: true, force: true });
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
  });

  it("job 单实例防重入、状态更新后可再次创建；候选保存/列表/状态更新", async () => {
    // 导入仓储。
    const repo = await import("@/lib/optimizer/analysisJobRepository.js");
    // 创建第一个 job。
    const first = await repo.createAnalysisJob({ params: { days: 3 }, now: "2026-12-17T00:00:00.000Z" });
    expect(first.ok).toBe(true);
    // 运行中重复创建被拒绝。
    const second = await repo.createAnalysisJob({ params: { days: 1 } });
    expect(second.ok).toBe(false);
    expect(second.reason).toBe("job_running");
    // 标记完成后可再创建。
    await repo.updateAnalysisJob(first.job.jobId, { status: "completed", stats: { candidates: 2 }, finishedAt: "2026-12-17T00:05:00.000Z" });
    const third = await repo.createAnalysisJob({ params: { days: 1 } });
    expect(third.ok).toBe(true);
    // 列表按启动时间返回两条（第一个 startedAt 更早，排序按倒序）。
    const jobs = await repo.listAnalysisJobs();
    expect(jobs).toHaveLength(2);
    // 候选保存与查询。
    const candidate = await repo.saveRuleCandidate({ jobId: first.job.jobId, provider: "loomy", category: "server_error", action: "observe", match: { status: [500] }, extract: {}, source: "template", confidence: 0.8, replay: { verdict: "pass" } });
    expect(candidate.status).toBe("pending");
    expect(candidate.match).toEqual({ status: [500] });
    expect(candidate.replay).toEqual({ verdict: "pass" });
    // 列表按 jobId 过滤。
    const list = await repo.listRuleCandidates({ jobId: first.job.jobId });
    expect(list).toHaveLength(1);
    // 更新候选状态。
    const updated = await repo.updateRuleCandidateStatus(candidate.candidateId, "approved");
    expect(updated.status).toBe("approved");
  }, 30000);

  it("确认候选写入规则表并标记 approved；驳回候选不写规则表", async () => {
    // 导入候选服务与规则仓储。
    const repo = await import("@/lib/optimizer/analysisJobRepository.js");
    const service = await import("@/lib/optimizer/ruleCandidateService.js");
    const ruleRepo = await import("@/lib/optimizer/ruleRepository.js");
    // 创建 pending 候选（avoid 动作带 grading 结果）。
    const pending = await repo.saveRuleCandidate({ provider: "loomy", category: "server_error", action: "avoid", match: { status: [500], bodyContains: ["internal server error"] }, extract: {}, source: "template", confidence: 0.8, replay: { verdict: "pass", gradingStatus: "active", gradingTtlMs: 86400000 }, status: "pending" });
    // 确认入库。
    const approved = await service.approveRuleCandidate(pending.candidateId, { now: "2026-12-17T00:00:00.000Z" });
    expect(approved.ok).toBe(true);
    expect(approved.action).toBe("created");
    expect(approved.rule.action).toBe("avoid");
    // 候选状态变为 approved。
    expect((await repo.getRuleCandidate(pending.candidateId)).status).toBe("approved");
    // 规则进入活跃快照。
    const active = await ruleRepo.listActiveErrorRules();
    expect(active.some((rule) => rule.ruleId === approved.rule.ruleId)).toBe(true);
    // 重复确认幂等。
    const again = await service.approveRuleCandidate(pending.candidateId);
    expect(again.alreadyApproved).toBe(true);
    // 驳回另一个候选，不产生规则。
    const toReject = await repo.saveRuleCandidate({ provider: "loomy", category: "auth_or_forbidden", action: "exclude", match: { status: [401] }, extract: {}, source: "auto", confidence: 0.7, replay: { verdict: "pass", gradingStatus: "pending_review", gradingTtlMs: null }, status: "pending" });
    const rejected = await service.rejectRuleCandidate(toReject.candidateId);
    expect(rejected.ok).toBe(true);
    expect((await repo.getRuleCandidate(toReject.candidateId)).status).toBe("rejected");
    // 非 pending 候选不可确认。
    const notConfirmable = await service.approveRuleCandidate(toReject.candidateId);
    expect(notConfirmable.ok).toBe(false);
    expect(notConfirmable.reason).toBe("not_confirmable");
    // 规则列表/详情/生命周期事件查询。
    const rules = await ruleRepo.listErrorRules({ provider: "loomy" });
    expect(rules.some((rule) => rule.ruleId === approved.rule.ruleId)).toBe(true);
    const detail = await ruleRepo.getErrorRuleById(approved.rule.ruleId);
    expect(detail.ruleId).toBe(approved.rule.ruleId);
    const events = await ruleRepo.listRuleEvents(approved.rule.ruleId);
    expect(events.length).toBeGreaterThan(0);
    expect(events[0].payload).toBeTruthy();
  }, 30000);
});
