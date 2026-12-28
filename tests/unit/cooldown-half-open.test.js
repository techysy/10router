// 第 4 步冷却半开探测：状态迁移、租约互斥与超时、回调归属校验、combo 接入与持久化。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acquireProbe,
  clearProviderRateLimit,
  getCooldownState,
  inspectModelRateLimits,
  onProbeFailure,
  onProbeSuccess,
  recordModelRateLimitSuccess,
  recordRuleCooldown,
  releaseProbeLease,
} from "../../open-sse/services/modelRateLimitCooldown.js";
import { handleComboChat } from "../../open-sse/services/combo.js";
import { beginTrace, clearTraces, getTrace } from "../../open-sse/services/prefilterTrace.js";
import { restoreCooldowns, snapshotCooldowns } from "../../src/sse/services/cooldownPersistence.js";

// 收集日志，避免真实 logger 输出干扰。
function makeLog(lines) {
  // 只实现需要的级别。
  return {
    info: (tag, message) => lines.push(`${tag} ${message}`),
    warn: (tag, message) => lines.push(`${tag} ${message}`),
    debug() {},
    error() {},
  };
}

// 构造成功响应。
function okResponse() {
  // 返回标准 OpenAI 风格成功体。
  return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

// 构造指定状态码响应。
function statusResponse(status) {
  // 返回失败体。
  return new Response(JSON.stringify({ error: { message: `upstream ${status}` } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// 每个用例前清空全局冷却与 trace。
beforeEach(() => {
  clearProviderRateLimit("all");
  clearTraces();
});

// 用例结束后再次清理，避免残留影响其它测试文件。
afterEach(() => {
  clearProviderRateLimit("all");
  clearTraces();
});

describe("冷却半开状态与租约", () => {
  it("冷却到期后进入 half_open，读取路径只读不占用名额", () => {
    // 固定基准时间。
    const now = 1_000_000;
    // 写入 60 秒 provider 冷却。
    recordRuleCooldown("p/a", { cooldownMs: 60_000, category: "short_rate_limit", scope: "provider", now });
    // 窗口内状态 open。
    expect(getCooldownState("p/a", { now })).toMatchObject({ state: "open", expiresAt: now + 60_000 });
    // 到期后状态 half_open，且没有探测在途。
    const half = getCooldownState("p/a", { now: now + 60_000 });
    expect(half).toMatchObject({ state: "half_open", probeInFlight: false, probeLeaseUntil: 0 });
    // 多次读取不会迁移状态或生成租约。
    expect(getCooldownState("p/a", { now: now + 61_000 }).probeInFlight).toBe(false);
    // 无记录的供应商按 closed 处理。
    expect(getCooldownState("z/a", { now })).toMatchObject({ state: "closed" });
  });

  it("只放行一个半开探测，第二个并发占用返回 probe_in_flight", () => {
    // 固定基准时间。
    const now = 2_000_000;
    // 写入已到期（半开）的冷却。
    recordRuleCooldown("p/a", { cooldownMs: 1000, category: "short_rate_limit", scope: "provider", now: now - 5000 });
    // 第一次占用成功。
    const first = acquireProbe("p/a", { now, leaseMs: 30_000 });
    expect(first).toMatchObject({ state: "half_open", granted: true, probeLeaseUntil: now + 30_000 });
    // 第二次占用被拒绝。
    const second = acquireProbe("p/a", { now: now + 1000 });
    expect(second).toMatchObject({ state: "half_open", granted: false, reason: "probe_in_flight" });
    // 读取状态显示探测在途。
    expect(getCooldownState("p/a", { now: now + 1000 })).toMatchObject({ state: "half_open", probeInFlight: true });
    // 租约过期后允许新的探测占用。
    const third = acquireProbe("p/a", { now: now + 31_000 });
    expect(third).toMatchObject({ state: "half_open", granted: true });
  });

  it("无记录或普通可用供应商 acquireProbe 返回 closed", () => {
    // 无记录。
    expect(acquireProbe("z/a")).toMatchObject({ state: "closed", granted: false });
    // 仍在冷却窗口内返回 open。
    const now = 3_000_000;
    recordRuleCooldown("p/a", { cooldownMs: 60_000, category: "short_rate_limit", scope: "provider", now });
    expect(acquireProbe("p/a", { now })).toMatchObject({ state: "open", granted: false });
  });

  it("探测成功关闭半开并保留历史统计；旧租约或新探测占用时旧回调被忽略", () => {
    // 固定基准时间。
    const now = 4_000_000;
    // 写入冷却并构造历史字段。
    recordRuleCooldown("p/a", { cooldownMs: 1000, category: "short_rate_limit", scope: "provider", now: now - 5000 });
    // 占用探测租约。
    const first = acquireProbe("p/a", { now, leaseMs: 10_000, leaseId: "probe-1" });
    // 成功回调关闭半开。
    const closed = onProbeSuccess("p/a", { leaseId: first.leaseId, now: now + 100, model: "p/a" });
    // 状态关闭且租约清空。
    expect(closed.cooldownStatus).toBe("closed");
    expect(closed.probeLeaseId).toBeNull();
    expect(closed.probeLeaseUntil).toBe(0);
    // 历史统计保留。
    expect(closed.total).toBeGreaterThan(0);
    expect(closed.lastRateLimitAt).toBe(now - 5000);
    expect(closed.modelUntil).toBeTruthy();
    // 读取状态 closed。
    expect(getCooldownState("p/a", { now: now + 200 }).state).toBe("closed");
    // 再次半开并模拟租约过期后被新探测占用。
    recordRuleCooldown("p/b", { cooldownMs: 1000, category: "short_rate_limit", scope: "provider", now: now - 5000 });
    expect(acquireProbe("p/b", { now, leaseMs: 1000, leaseId: "old-probe" }).granted).toBe(true);
    // 租约过期后新探测占用新的 leaseId。
    expect(acquireProbe("p/b", { now: now + 2000, leaseId: "new-probe" }).granted).toBe(true);
    // 旧探测迟到的成功回调必须被忽略。
    expect(onProbeSuccess("p/b", { leaseId: "old-probe", now: now + 2100 })).toBeNull();
    // 半开与租约仍属于新探测。
    expect(getCooldownState("p/b", { now: now + 2100 })).toMatchObject({ state: "half_open", probeLeaseId: "new-probe" });
    // 新探测可以正常结算。
    expect(onProbeSuccess("p/b", { leaseId: "new-probe", now: now + 2200 })?.cooldownStatus).toBe("closed");
  });

  it("探测失败重新打开冷却并翻倍退避，旧回调不能覆盖新探测", () => {
    // 固定基准时间。
    const now = 5_000_000;
    // 写入 30 秒冷却并等到过期。
    recordRuleCooldown("p/a", { cooldownMs: 30_000, category: "short_rate_limit", scope: "provider", now: now - 40_000 });
    // 占用租约。
    const probe = acquireProbe("p/a", { now, leaseId: "probe-fail" });
    // 失败回调重新打开 60 秒冷却。
    const reopened = onProbeFailure("p/a", { leaseId: probe.leaseId, now: now + 100 });
    expect(reopened.cooldownStatus).toBe("open");
    expect(reopened.expiresAt).toBe(now + 100 + 60_000);
    expect(reopened.probeLeaseId).toBeNull();
    expect(reopened.probeFailures).toBe(1);
    // 状态回到 open。
    expect(getCooldownState("p/a", { now: now + 200 }).state).toBe("open");
    // 租约不匹配的回调全部忽略。
    expect(onProbeFailure("p/a", { leaseId: "wrong", now: now + 300 })).toBeNull();
    expect(onProbeSuccess("p/a", { leaseId: "wrong", now: now + 300 })).toBeNull();
  });

  it("releaseProbeLease 只释放自己的租约", () => {
    // 固定基准时间。
    const now = 6_000_000;
    // 写入已到期的冷却。
    recordRuleCooldown("p/a", { cooldownMs: 1000, category: "short_rate_limit", scope: "provider", now: now - 5000 });
    // 占用租约。
    const probe = acquireProbe("p/a", { now, leaseMs: 30_000, leaseId: "lease-x" });
    // 错误 leaseId 不释放。
    expect(releaseProbeLease("p/a", { leaseId: "other" })).toBeNull();
    // 正确 leaseId 释放后仍保持半开但无租约。
    expect(releaseProbeLease("p/a", { leaseId: probe.leaseId })).not.toBeNull();
    expect(getCooldownState("p/a", { now })).toMatchObject({ state: "half_open", probeInFlight: false });
    // 释放后新的请求可以重新探测。
    expect(acquireProbe("p/a", { now, leaseId: "lease-y" }).granted).toBe(true);
  });

  it("recordModelRateLimitSuccess 关闭已到期的半开状态，但冷却窗口内的成功保持 open", () => {
    // 固定基准时间。
    const now = 7_000_000;
    // 已到期的 open 记录。
    recordRuleCooldown("p/a", { cooldownMs: 1000, category: "short_rate_limit", scope: "provider", now: now - 5000 });
    // 过期后的成功关闭半开。
    expect(recordModelRateLimitSuccess("p/a", { now }).cooldownStatus).toBe("closed");
    // 仍在窗口内的记录成功不关闭。
    recordRuleCooldown("q/a", { cooldownMs: 60_000, category: "short_rate_limit", scope: "provider", now });
    expect(recordModelRateLimitSuccess("q/a", { now: now + 1000 }).cooldownStatus).toBe("open");
  });
});

describe("combo 半开探测接入", () => {
  it("冷却到期后 combo 放行探测并在成功后关闭半开", async () => {
    // 构造已到期的冷却记录。
    const now = Date.now();
    recordRuleCooldown("p/a", { cooldownMs: 1000, category: "short_rate_limit", scope: "provider", now: now - 5000 });
    // 开启 trace。
    const traceId = beginTrace({ comboName: "autoModel" });
    // 记录上游调用。
    const tried = [];
    // 调用组合。
    const response = await handleComboChat({
      body: { stream: false, messages: [{ role: "user", content: "ping" }] },
      models: ["p/a"],
      handleSingleModel: async (_b, model) => {
        // 记录尝试。
        tried.push(model);
        // 返回成功。
        return okResponse();
      },
      log: makeLog([]),
      comboName: "autoModel",
      comboStrategy: "fallback",
      comboStickyLimit: 0,
      modelRateLimitPolicy: { enabled: true, filter: true, prefilterTraceId: traceId },
    });
    // 探测请求成功。
    expect(response.status).toBe(200);
    expect(tried).toEqual(["p/a"]);
    // 半开已被关闭。
    expect(getCooldownState("p/a").state).toBe("closed");
    // 没有产生半开占用跳过记录。
    expect(getTrace(traceId).skipped.some((item) => item.reasonCode === "half_open_busy")).toBe(false);
  });

  it("半开探测在途时并发请求本地跳过并返回统一 429，不请求上游", async () => {
    // 构造已到期的冷却记录。
    const now = Date.now();
    recordRuleCooldown("p/a", { cooldownMs: 1000, category: "short_rate_limit", scope: "provider", now: now - 5000 });
    // 预先占用探测租约，模拟另一个并发请求正在探测。
    expect(acquireProbe("p/a", { now, leaseMs: 60_000, leaseId: "holder" }).granted).toBe(true);
    // 开启 trace。
    const traceId = beginTrace({ comboName: "autoModel" });
    // 上游调用 spy。
    const handleSingleModel = vi.fn(async () => okResponse());
    // 调用组合。
    const response = await handleComboChat({
      body: { stream: false, messages: [{ role: "user", content: "ping" }] },
      models: ["p/a"],
      handleSingleModel,
      log: makeLog([]),
      comboName: "autoModel",
      comboStrategy: "fallback",
      comboStickyLimit: 0,
      modelRateLimitPolicy: { enabled: true, filter: true, prefilterTraceId: traceId },
    });
    // 返回 429。
    expect(response.status).toBe(429);
    // 带 Retry-After。
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
    // 未请求上游。
    expect(handleSingleModel).not.toHaveBeenCalled();
    // trace 记录 half_open_busy 跳过，且没有 attempt。
    const trace = getTrace(traceId);
    expect(trace.skipped.find((item) => item.model === "p/a").reasonCode).toBe("half_open_busy");
    expect(trace.attempts).toHaveLength(0);
    // 未写入冷却或清除原租约。
    expect(getCooldownState("p/a")).toMatchObject({ state: "half_open", probeInFlight: true, probeLeaseId: "holder" });
  });

  it("半开探测遇到 429 会重新打开冷却窗口", async () => {
    // 构造已到期的冷却记录。
    const now = Date.now();
    recordRuleCooldown("p/a", { cooldownMs: 1000, category: "short_rate_limit", scope: "provider", now: now - 5000 });
    // 开启 trace。
    const traceId = beginTrace({ comboName: "autoModel" });
    // 调用组合，上游返回 429。
    const response = await handleComboChat({
      body: { stream: false, messages: [{ role: "user", content: "ping" }] },
      models: ["p/a"],
      handleSingleModel: async () => statusResponse(429),
      log: makeLog([]),
      comboName: "autoModel",
      comboStrategy: "fallback",
      comboStickyLimit: 0,
      modelRateLimitPolicy: { enabled: true, filter: true, prefilterTraceId: traceId },
    });
    // 组合最终返回失败或冷却响应。
    expect(response.status).toBeGreaterThanOrEqual(400);
    // 半开已重新打开为冷却。
    expect(getCooldownState("p/a").state).toBe("open");
    // 历史统计保留且租约已清空。
    expect(getCooldownState("p/a").probeInFlight).toBe(false);
  });
});

describe("半开状态持久化", () => {
  it("仅持久化带未过期租约的半开记录，恢复后过期租约自动失效", () => {
    // 固定基准时间。
    const now = 8_000_000;
    // 写入可持久化类别的冷却并等到过期，形成半开。
    recordRuleCooldown("p/a", { cooldownMs: 1000, category: "transport", scope: "provider", scopeKind: "provider", now: now - 5000 });
    // 占用一个在途租约。
    expect(acquireProbe("p/a", { now, leaseMs: 30_000, leaseId: "restore-lease" }).granted).toBe(true);
    // 快照包含半开在途记录。
    const snap = snapshotCooldowns(now);
    expect(snap).toHaveLength(1);
    expect(snap[0]).toMatchObject({ provider: "p", scope: "provider", cooldownStatus: "open", probeLeaseId: "restore-lease" });
    // 清空内存模拟重启。
    clearProviderRateLimit("all");
    // 未过期租约恢复后半开仍在途。
    expect(restoreCooldowns(snap, { nowMs: now + 1000 })).toBe(1);
    expect(getCooldownState("p/a", { now: now + 1000 })).toMatchObject({
      state: "half_open",
      probeInFlight: true,
      probeLeaseId: "restore-lease",
    });
    // 再次清空并在租约过期后恢复：租约自动失效，允许重新探测。
    clearProviderRateLimit("all");
    expect(restoreCooldowns(snap, { nowMs: now + 31_000 })).toBe(1);
    expect(getCooldownState("p/a", { now: now + 31_000 })).toMatchObject({
      state: "half_open",
      probeInFlight: false,
    });
  });

  it("已过期且无租约的半开记录不进入快照（保持过期窗口不入快照语义）", () => {
    // 固定基准时间。
    const now = 9_000_000;
    // 写入已过期的可持久化冷却，但没有在途租约。
    recordRuleCooldown("p/a", { cooldownMs: 1000, category: "transport", scope: "provider", scopeKind: "provider", now: now - 5000 });
    // 快照为空。
    expect(snapshotCooldowns(now)).toEqual([]);
  });
});
