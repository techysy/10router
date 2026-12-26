// 验证规则仓储 upsert/归档/7天冷却期/命中计数刷盘、cooldown 策略与错误事件评估（Phase 1 宿主层）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 保存原始数据目录。
const originalDataDir = process.env.DATA_DIR;
// 临时数据目录。
let tempDir;

beforeEach(() => {
  // 创建临时数据目录。
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-rule-repo-"));
  // 指向临时数据库。
  process.env.DATA_DIR = tempDir;
  // 清理全局连接。
  delete global._dbAdapter;
  // 重置模块缓存。
  vi.resetModules();
  // 静默测试期间的规则引擎日志输出。
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  // 恢复 console。
  vi.restoreAllMocks();
  // 关闭连接。
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  // 清理全局适配器。
  delete global._dbAdapter;
  // 删除临时目录。
  fs.rmSync(tempDir, { recursive: true, force: true });
  // 恢复环境变量。
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("cooldownPolicy", () => {
  it("quota 不被 900s 截断，短限流封顶 900s，账号锁不被短信号覆盖", async () => {
    // 导入冷却策略。
    const { computeCooldownMs, getDefaultCooldownConfig } = await import("@/lib/optimizer/cooldownPolicy.js");
    // 配额耗尽：2 小时 Retry-After 不被 900s 截断，也不低于 6h 基准。
    expect(computeCooldownMs({ category: "quota_exhausted", extracted: { retryAfterMs: 7200000 } }).cooldownMs).toBe(21600000);
    // 上游更长的 Retry-After（12h）仍然生效。
    expect(computeCooldownMs({ category: "quota_exhausted", extracted: { retryAfterMs: 43200000 } }).cooldownMs).toBe(43200000);
    // 短限流：1 小时 Retry-After 封顶 900s。
    expect(computeCooldownMs({ category: "short_rate_limit", extracted: { retryAfterMs: 3600000 } }).cooldownMs).toBe(900000);
    // 账号锁 120s 优先于 5s Retry-After。
    const lock = computeCooldownMs({ category: "short_rate_limit", extracted: { accountLockMs: 120000, retryAfterMs: 5000 } });
    expect(lock.cooldownMs).toBe(120000);
    expect(lock.reason).toBe("account_lock");
    // 配额耗尽的 resetAt 同样按 6h 基准兜底（30s 后恢复的“额度”不可信）。
    const reset = computeCooldownMs({ category: "quota_exhausted", extracted: { resetAtMs: 1000000 + 30000 }, nowMs: 1000000 });
    expect(reset.cooldownMs).toBe(21600000);
    expect(reset.reason).toBe("quota_backoff");
    // 非额度类别的 resetAt 仍按差值计算并封顶。
    const resetShort = computeCooldownMs({ category: "short_rate_limit", extracted: { resetAtMs: 1000000 + 30000 }, nowMs: 1000000 });
    expect(resetShort.cooldownMs).toBe(30000);
    expect(resetShort.reason).toBe("reset_at");
    // 无任何信号走指数退避。
    const backoff = computeCooldownMs({ category: "short_rate_limit", extracted: {}, attempt: 1 });
    expect(backoff.cooldownMs).toBe(getDefaultCooldownConfig("short_rate_limit").baseSeconds * 1000 * 2);
    expect(backoff.reason).toBe("exponential_backoff");
  });

  it("provider/category 覆盖配置可读写，缺省回退默认值", async () => {
    // 导入覆盖表读写。
    const { getCooldownConfig, setCooldownConfig } = await import("@/lib/optimizer/cooldownPolicy.js");
    // 无覆盖时返回默认值。
    const defaults = await getCooldownConfig("loomy", "short_rate_limit");
    expect(defaults.source).toBe("default");
    expect(defaults.maxSeconds).toBe(900);
    // 写入覆盖配置。
    const saved = await setCooldownConfig({ provider: "loomy", category: "short_rate_limit", baseSeconds: 45, maxSeconds: 1800, now: "2026-12-17T00:00:00.000Z" });
    expect(saved.baseSeconds).toBe(45);
    expect(saved.maxSeconds).toBe(1800);
    expect(saved.source).toBe("manual");
    // 再次读取命中覆盖值。
    const loaded = await getCooldownConfig("loomy", "short_rate_limit");
    expect(loaded.baseSeconds).toBe(45);
    expect(loaded.maxSeconds).toBe(1800);
  }, 20000);
});

describe("ruleRepository", () => {
  it("upsertRule 幂等：重复同 ruleKey 更新同一行并递增版本", async () => {
    // 导入规则仓储。
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    // 首次创建自动规则。
    const first = await repo.upsertRule({ provider: "loomy", category: "short_rate_limit", action: "avoid", weight: 70, matchJson: { status: [429], bodyContains: ["繁忙"] }, source: "auto", namespace: "auto", confidence: 0.8, now: "2026-12-17T00:00:00.000Z" });
    expect(first.ok).toBe(true);
    expect(first.action).toBe("created");
    expect(first.rule.ruleKey).toBe("auto|loomy|short_rate_limit");
    // 再次 upsert 同一 ruleKey。
    const second = await repo.upsertRule({ provider: "loomy", category: "short_rate_limit", action: "avoid", weight: 50, matchJson: { status: [429] }, source: "auto", namespace: "auto", confidence: 0.9, version: 1, now: "2026-12-17T01:00:00.000Z" });
    expect(second.ok).toBe(true);
    expect(second.action).toBe("updated");
    expect(second.rule.ruleId).toBe(first.rule.ruleId);
    expect(second.rule.version).toBe(2);
    expect(second.rule.weight).toBe(50);
    // 不产生重复行。
    const active = await repo.listActiveErrorRules();
    expect(active.filter((rule) => rule.ruleKey === first.rule.ruleKey)).toHaveLength(1);
    // 乐观锁版本不匹配时拒绝更新。
    const stale = await repo.upsertRule({ provider: "loomy", category: "short_rate_limit", action: "avoid", version: 1, source: "auto", namespace: "auto" });
    expect(stale.ok).toBe(false);
    expect(stale.reason).toBe("version_conflict");
  }, 20000);

  it("用户规则不被自动规则覆盖；exclude/excludeAll 新建默认进入 pending_review", async () => {
    // 导入规则仓储。
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    // 用户手动规则。
    const userRule = await repo.upsertRule({ provider: "qoder-cn", category: "short_rate_limit", action: "avoid", namespace: "user", source: "user", now: "2026-12-17T00:00:00.000Z" });
    expect(userRule.ok).toBe(true);
    // 用户规则 key 带 user 前缀。
    const sameKey = repo.buildRuleKey({ namespace: "user", provider: "qoder-cn", category: "short_rate_limit", action: "avoid" });
    expect(userRule.rule.ruleKey).toBe(sameKey);
    // 自动规则即使显式传同一 ruleKey 也不得覆盖用户规则。
    const protectedAttempt = await repo.upsertRule({ ruleKey: sameKey, provider: "qoder-cn", category: "short_rate_limit", action: "avoid", namespace: "auto", source: "auto", weight: 10, now: "2026-12-17T01:00:00.000Z" });
    expect(protectedAttempt.ok).toBe(false);
    expect(protectedAttempt.reason).toBe("user_namespace_protected");
    // exclude 动作自动生成默认进入 pending_review。
    const excludeRule = await repo.upsertRule({ provider: "qoder-cn", category: "auth_or_forbidden", action: "exclude", namespace: "auto", source: "auto", now: "2026-12-17T00:00:00.000Z" });
    expect(excludeRule.rule.status).toBe("pending_review");
    // pending_review 不会进入活跃内存快照。
    const active = await repo.listActiveErrorRules();
    expect(active.some((rule) => rule.ruleId === excludeRule.rule.ruleId)).toBe(false);
  }, 20000);

  it("降权到期归档时按写入前基线恢复权重并记录 restored 事件", async () => {
    // 导入规则仓储。
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    // 创建带 1 小时 TTL 的降权规则，并记录写入前基线 42。
    const created = await repo.upsertRule({
      provider: "loomy",
      category: "server_error",
      action: "avoid",
      namespace: "auto",
      source: "auto",
      ttlMs: 60 * 60 * 1000,
      maxTtlMs: 7 * 24 * 60 * 60 * 1000,
      baselineWeight: 42,
      baselineStatus: "decaying",
      now: "2026-12-01T00:00:00.000Z",
    });
    expect(created.ok).toBe(true);
    // 到期前不归档。
    expect((await repo.archiveExpiredErrorRules("2026-12-01T00:59:00.000Z")).expired).toBe(0);
    // 到期后归档并恢复基线。
    expect((await repo.archiveExpiredErrorRules("2026-12-01T01:01:00.000Z")).expired).toBe(1);
    const archived = await repo.getErrorRuleById(created.rule.ruleId);
    expect(archived.status).toBe("archived");
    expect(archived.restoredWeight).toBe(42);
    expect(archived.restoredAt).toBe("2026-12-01T01:01:00.000Z");
    // 恢复事件可追溯恢复前后的权重与状态。
    const events = await repo.listRuleEvents(created.rule.ruleId);
    const restored = events.find((event) => event.eventType === "restored");
    expect(restored).toBeTruthy();
    expect(restored.payload).toMatchObject({ reason: "ttl", restoredWeight: 42, previousStatus: "active", baselineStatus: "decaying" });
  }, 20000);

  it("归档后 7 天内禁止同 ruleKey 重新生成，超过后允许", async () => {
    // 导入规则仓储。
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    // 创建规则。
    const created = await repo.upsertRule({ provider: "loomy", category: "transport", action: "avoid", namespace: "auto", source: "auto", now: "2026-12-01T00:00:00.000Z" });
    // 手动归档进入 7 天重建冷却；ttl/max_ttl/cooldown_expired 生命周期归档不冷却，
    // 该分支由 optimizer-review-archive-cooldown.test.js 单独覆盖。
    const archived = await repo.archiveRule(created.rule.ruleId, "manual", "2026-12-10T00:00:00.000Z");
    expect(archived.ok).toBe(true);
    expect(archived.rule.status).toBe("archived");
    expect(archived.rule.archiveReason).toBe("manual");
    // 3 天后处于冷却期，禁止重新生成。
    const blocked = await repo.upsertRule({ provider: "loomy", category: "transport", action: "avoid", namespace: "auto", source: "auto", now: "2026-12-13T00:00:00.000Z" });
    expect(blocked.ok).toBe(false);
    expect(blocked.reason).toBe("archive_cooldown");
    // 8 天后冷却期结束，允许重新创建新行。
    const allowed = await repo.upsertRule({ provider: "loomy", category: "transport", action: "avoid", namespace: "auto", source: "auto", now: "2026-12-18T00:00:00.000Z" });
    expect(allowed.ok).toBe(true);
    expect(allowed.action).toBe("created");
    expect(allowed.rule.ruleId).not.toBe(created.rule.ruleId);
  }, 20000);

  it("命中计数仅在内存累计，flushHitCounters 批量写回数据库", async () => {
    // 导入规则仓储。
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    // 创建规则并清零计数。
    repo.resetHitCounters();
    const created = await repo.upsertRule({ provider: "loomy", category: "server_error", action: "observe", namespace: "auto", source: "auto", now: "2026-12-17T00:00:00.000Z" });
    const ruleId = created.rule.ruleId;
    // 累计 3 次命中、1 次误伤。
    repo.recordRuleHit(ruleId, "2026-12-17T00:01:00.000Z");
    repo.recordRuleHit(ruleId, "2026-12-17T00:02:00.000Z");
    repo.recordRuleHit(ruleId, "2026-12-17T00:03:00.000Z");
    repo.recordRuleFalsePositive(ruleId, "2026-12-17T00:03:00.000Z");
    // 未刷盘前数据库仍为 0。
    const before = (await repo.listActiveErrorRules()).find((rule) => rule.ruleId === ruleId);
    expect(before.hitCount).toBe(0);
    // 刷盘。
    const flushed = await repo.flushHitCounters();
    expect(flushed.flushed).toBe(1);
    // 刷盘后命中/误伤计数写回。
    const after = (await repo.listActiveErrorRules()).find((rule) => rule.ruleId === ruleId);
    expect(after.hitCount).toBe(3);
    expect(after.falsePositiveCount).toBe(1);
    expect(after.lastHitAt).toBe("2026-12-17T00:03:00.000Z");
  }, 20000);

  it("TTL 到期归档；分段衰减每周期减半并在步进耗尽后归档", async () => {
    // 导入规则仓储。
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    // 创建 1 小时 TTL 的观察规则。
    const ttlRule = await repo.upsertRule({ provider: "loomy", category: "unknown", action: "observe", namespace: "auto", source: "auto", ttlMs: 3600000, now: "2026-12-17T00:00:00.000Z" });
    // 到期前不归档。
    expect((await repo.archiveExpiredErrorRules("2026-12-17T00:30:00.000Z")).expired).toBe(0);
    // 到期后归档。
    expect((await repo.archiveExpiredErrorRules("2026-12-17T01:00:00.000Z")).expired).toBe(1);
    // 已不在活跃列表。
    expect((await repo.listActiveErrorRules()).some((rule) => rule.ruleId === ttlRule.rule.ruleId)).toBe(false);
    // 创建带分段衰减配置的 avoid 规则：每 6h ×0.5，3 步归档。
    const decayRule = await repo.upsertRule({ provider: "loomy", category: "server_error", action: "avoid", weight: 100, namespace: "auto", source: "auto", decayJson: { intervalMs: 6 * 3600000, factor: 0.5, maxSteps: 3 }, now: "2026-12-17T00:00:00.000Z" });
    // 未到周期不衰减。
    expect(await repo.decayErrorRules("2026-12-17T03:00:00.000Z")).toEqual({ decayed: 0, archived: 0 });
    // 6h 后权重减半进入 decaying。
    expect((await repo.decayErrorRules("2026-12-17T06:00:00.000Z")).decayed).toBe(1);
    let current = (await repo.listActiveErrorRules()).find((rule) => rule.ruleId === decayRule.rule.ruleId);
    expect(current.weight).toBe(50);
    expect(current.currentStep).toBe(1);
    expect(current.status).toBe("decaying");
    // 12h 后再次减半。
    await repo.decayErrorRules("2026-12-17T12:00:00.000Z");
    current = (await repo.listActiveErrorRules()).find((rule) => rule.ruleId === decayRule.rule.ruleId);
    expect(current.weight).toBe(25);
    expect(current.currentStep).toBe(2);
    // 18h 后达到最大步进归档退出。
    expect((await repo.decayErrorRules("2026-12-17T18:00:00.000Z")).archived).toBe(1);
    expect((await repo.listActiveErrorRules()).some((rule) => rule.ruleId === decayRule.rule.ruleId)).toBe(false);
  }, 20000);
});

describe("ruleEngine.evaluateErrorEvent", () => {
  it("命中规则时返回 cooldown 决策；未命中时进入未知签名队列", async () => {
    // 导入评估器与队列仓储。
    const engine = await import("@/lib/optimizer/ruleEngine.js");
    const queue = await import("@/lib/db/repos/unknownSignaturesRepo.js");
    // 注入一条短限流规则。
    const rule = { ruleId: "rule-1", provider: "loomy", category: "short_rate_limit", action: "cooldown", namespace: "user", source: "user", confidence: 0.9, matchJson: { status: [429], bodyContains: ["繁忙"] } };
    // 带 Retry-After 的 429 事件。
    const hit = await engine.evaluateErrorEvent({ provider: "loomy", status: 429, rawText: "模型服务当前繁忙", headers: { "Retry-After": "120" }, rules: [rule], nowMs: 1000000 });
    expect(hit.matched).toBe(true);
    expect(hit.decision.action).toBe("cooldown");
    expect(hit.decision.cooldownMs).toBe(120000);
    // 未命中事件进入未知签名队列。
    const miss = await engine.evaluateErrorEvent({ provider: "loomy", status: 500, rawText: "全新未知错误", rules: [rule], nowMs: 1000000 });
    expect(miss.matched).toBe(false);
    // 队列中能查到该签名。
    const record = await queue.getUnknownSignature(miss.signature);
    expect(record.count).toBe(1);
    // 清理内存命中计数。
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    repo.resetHitCounters();
  }, 20000);

  it("pending_review 规则审核通过转 active，审计接口汇总命中与误伤", async () => {
    // 导入规则仓储与审计路由。
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    const auditRoute = await import("@/app/api/optimizer/rules/audit/route.js");
    // 创建一条待审 exclude 规则。
    const created = await repo.upsertRule({ provider: "loomy", category: "auth_or_forbidden", action: "exclude", namespace: "user", source: "user", status: "pending_review", matchJson: { status: [403], bodyContains: ["banned"] }, now: "2026-12-17T00:00:00.000Z" });
    const ruleId = created.rule.ruleId;
    // 非待审规则不可重复审核通过。
    const nonPending = await repo.upsertRule({ provider: "loomy", category: "server_error", action: "observe", namespace: "auto", source: "auto" });
    expect((await repo.approvePendingRule(nonPending.rule.ruleId)).reason).toBe("not_pending_review");
    // 审核通过后转 active 并记录事件。
    const approved = await repo.approvePendingRule(ruleId, "manual_approve", "2026-12-17T00:05:00.000Z");
    expect(approved.ok).toBe(true);
    expect(approved.rule.status).toBe("active");
    // 审计接口返回待审队列与汇总。
    const response = await auditRoute.GET();
    const data = await response.json();
    expect(response.status).toBe(200);
    expect(data.totals.rules).toBeGreaterThanOrEqual(2);
    expect(data.totals.pendingReview).toBe(0);
    expect(Array.isArray(data.topHits)).toBe(true);
    expect(Array.isArray(data.unknownSignatures)).toBe(true);
  }, 20000);

  it("请求路径结果回调：写 COOLDOWN_SET/RULE_HIT 日志与错误事件表供 traceId 查询", async () => {
    // 导入规则仓储、规则引擎与引擎层路由。
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    const engine = await import("@/lib/optimizer/ruleEngine.js");
    const router = await import("open-sse/services/errorRouter.js");
    // 创建一条 active cooldown 规则。
    const created = await repo.upsertRule({ provider: "loomy", category: "server_error", action: "cooldown", namespace: "auto", source: "template", status: "active", matchJson: { status: [500], bodyContains: ["boom"] }, now: "2026-12-17T00:00:00.000Z" });
    const rule = created.rule;
    // 构造请求路径输入与运行时。
    const input = { traceId: "trace-phase12", provider: "loomy", model: "loomy/a", status: 500, rawText: "boom error happened", nowMs: 3000000 };
    const result = router.evaluateRoutingError(input, { enabled: true, rules: [rule], cooldownConfigs: {}, onResult: () => {} });
    expect(result.matched).toBe(true);
    expect(result.cooldown?.provider).toBe("loomy");
    // 执行宿主结果回调。
    await engine.handleRuleEngineOutcome({ input, result });
    // 日志包含 COOLDOWN_SET 与 RULE_HIT。
    const logs = console.log.mock.calls.map((args) => String(args[0]));
    expect(logs.some((line) => line.includes("[COOLDOWN_SET]"))).toBe(true);
    expect(logs.some((line) => line.includes("[RULE_HIT]"))).toBe(true);
    // 错误事件表可按 traceId 查询。
    const events = await repo.listErrorEventsByTraceId("trace-phase12");
    expect(events.length).toBe(1);
    expect(events[0]).toMatchObject({ traceId: "trace-phase12", matchedRuleId: rule.ruleId, signature: result.signature });
    // 清理内存命中计数与冷却状态。
    repo.resetHitCounters();
  }, 20000);
});
