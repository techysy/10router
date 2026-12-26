// 验证智能路由日志只保留决策相关内容，并能从 PREFILTER/router 行解析摘要。
import { describe, expect, it } from "vitest";
import {
  buildRoutingSummary,
  filterRotationLogs,
  filterRoutingLogs,
  isRotationLogLine,
  isRoutingLogLine,
  parsePrefilterLine,
  parseRouterLine,
} from "@/lib/optimizer/routingLog.js";

const PREFILTER = "[12:00:05] ℹ️  [PREFILTER] req=p1 combo=main kind=chat 模型：10 个候选 → 3 个可用；冷却：p/a 到 12:00:35（429） | p/b 到 12:01:00（rate_limited）；首选：q/x；备选：q/y；跳过：p/a（冷却中，30s 后恢复）；尝试：第 1 次 q/x → 200；结果：第 1 个模型 q/x 成功（200）";

describe("routing log filter", () => {
  it("保留决策行并过滤调试、Token、压缩和供应商专属噪音", () => {
    const lines = [
      PREFILTER,
      "[12:00:01] ℹ️  [CHAT] Combo \"main\" router → q/x",
      "[12:00:02] ℹ️  [COMBO] router: p/router → q/x of 10 candidates (conf 0.98, next q/y 0.34)",
      "[12:00:03] ℹ️  [COMBO] Trying model 1/3: q/x",
      "[12:00:04] ⚠️  [COMBO] Model q/x failed, trying next {\"status\":500}",
      "[12:00:04] ℹ️  [COMBO] Model q/y succeeded",
      "[12:00:04] ⚠️  [AUTH] p | all 2 accounts locked for p/a (30s)",
      "[12:00:05] 🐛 [DBG:STREAM] chunk noise",
      "[12:00:05] 🐛 [DBG:FETCH] fetch noise",
      "[12:00:05] ℹ️  [TOKEN] input=1 output=2",
      "[12:00:05] ℹ️  [QODER] internal",
      "[12:00:05] ℹ️  [RTK] saved 100B",
      "[12:00:05] ℹ️  CAVEMAN:full",
      "[12:00:05] ℹ️  [COMBO] auto-switch for [vision] → p/x",
      "[12:00:05] ℹ️  [PREFILTER] 首选=q/x | 后续=q/y",
    ];
    const filtered = filterRoutingLogs(lines);
    expect(filtered).toEqual([
      PREFILTER,
      lines[1],
      lines[2],
      lines[3],
      lines[4],
      lines[5],
      lines[6],
    ]);
    // 噪音行单行判断同样返回 false。
    expect(isRoutingLogLine(lines[7])).toBe(false);
    expect(isRoutingLogLine(lines[8])).toBe(false);
    expect(isRoutingLogLine(lines[9])).toBe(false);
    expect(isRoutingLogLine(lines[10])).toBe(false);
    expect(isRoutingLogLine(lines[11])).toBe(false);
    expect(isRoutingLogLine(lines[12])).toBe(false);
    // debug 级完整候选名单没有 req=，不作为摘要行。
    expect(isRoutingLogLine(lines[14])).toBe(false);
  });
});

describe("rotation log filter", () => {
  it("同时保留成员级与供应商级轮换日志，其余行不进入轮换视图", () => {
    // 供应商级轮换的入口行与换序行（真实日志样本）。
    const inputLine = "[05:53:26] ℹ️  [COMBO-PROVIDER-ROTATION] autoModel | input providers=[qd,cbcn] order=[qd/dmodel > cbcn/deepseek-v4-pro]";
    const advanceLine = "[05:53:26] ℹ️  [COMBO-PROVIDER-ROTATION] autoModel | qd → cbcn | ring=1/2 (advance) order=[cbcn/deepseek-v4-pro > qd/dmodel]";
    const unchangedLine = "[05:53:59] ℹ️  [COMBO-PROVIDER-ROTATION] autoModel | qd → qd | ring=0/6 (advance, unchanged) order=[qd/dmodel]";
    // 成员级 sticky 窗口轮换行。
    const memberLine = "[05:53:30] ℹ️  [COMBO-ROTATION] autoModel | idle_window_expired | member q/a → q/b | window=5m, sticky=3";
    // 普通决策行不应被轮换视图收录。
    const noiseLine = "[05:53:31] ℹ️  [COMBO] Model q/a succeeded";
    expect(isRotationLogLine(inputLine)).toBe(true);
    expect(isRotationLogLine(advanceLine)).toBe(true);
    expect(isRotationLogLine(unchangedLine)).toBe(true);
    expect(isRotationLogLine(memberLine)).toBe(true);
    expect(isRotationLogLine(noiseLine)).toBe(false);
    // 过滤结果保持原始顺序，只留四种轮换行。
    expect(filterRotationLogs([inputLine, advanceLine, noiseLine, memberLine, unchangedLine])).toEqual([
      inputLine,
      advanceLine,
      memberLine,
      unchangedLine,
    ]);
  });
});

describe("routing summary parse", () => {
  it("解析候选数、冷却剩余秒数、首选/次选、尝试和最终结果", () => {
    const trace = parsePrefilterLine(PREFILTER);
    expect(trace).toMatchObject({
      reqId: "p1",
      comboName: "main",
      kind: "chat",
      candidatesBefore: 10,
      candidatesAfter: 3,
      primary: "q/x",
      secondary: "q/y",
      result: "第 1 个模型 q/x 成功（200）",
    });
    expect(trace.cooling).toEqual([
      { models: ["p/a"], expiresAt: "12:00:35", reason: "429", remainingSeconds: 30 },
      { models: ["p/b"], expiresAt: "12:01:00", reason: "rate_limited", remainingSeconds: 55 },
    ]);
    expect(trace.attempts).toEqual([{ index: 1, model: "q/x", status: "200" }]);
  });

  it("合并 router 详情与 CHAT 结果，判断决策已生效", () => {
    const summary = buildRoutingSummary([
      "[12:00:01] ℹ️  [COMBO] router: p/router → q/x of 10 candidates (conf 0.98, next q/y 0.34)",
      "[12:00:01] ℹ️  [CHAT] Combo \"main\" router → q/x",
      PREFILTER,
    ]);
    expect(summary.router).toMatchObject({ picked: "q/x", confidence: 0.98, runnerUp: "q/y" });
    expect(summary).toMatchObject({ primary: "q/x", secondary: "q/y", decision: "applied", finalModel: "q/x" });
  });

  it("router 降级或首选未进入实际尝试时标记为 fallback/degraded", () => {
    const degraded = buildRoutingSummary([
      "[12:00:01] ℹ️  [CHAT] Combo \"main\" router degraded → fallback order",
      "[12:00:01] ℹ️  [CHAT] Combo \"main\" with 3 models (strategy: fallback, sticky: 0, window: 5m)",
      PREFILTER,
    ]);
    expect(degraded.decision).toBe("degraded");
    const mismatch = buildRoutingSummary([
      "[12:00:01] ℹ️  [COMBO] router: p/router → q/z of 10 candidates (conf 0.40)",
      "[12:00:01] ℹ️  [CHAT] Combo \"main\" router → q/z",
      PREFILTER,
    ]);
    expect(mismatch.decision).toBe("fallback");
  });

  it("普通 fallback 请求会清掉上一条 router 结论", () => {
    const summary = buildRoutingSummary([
      "[12:00:01] ℹ️  [CHAT] Combo \"main\" router → q/x",
      "[12:00:02] ℹ️  [CHAT] Combo \"main\" with 3 models (strategy: fallback, sticky: 0, window: 5m)",
      PREFILTER,
    ]);
    expect(summary.router).toBeNull();
    expect(summary.decision).toBe("none");
  });

  it("解析账号锁只读标注并合并到同一 req 的摘要里", () => {
    const lockLine = "[12:00:04] ℹ️  [PREFILTER] req=p9 账号锁：quwork（2/2，余额不足，96s 后恢复）、autoclaw（2/2，繁忙，66s）";
    const trace = parsePrefilterLine(lockLine);
    expect(trace.accountLocks).toEqual([
      { provider: "quwork", lockedCount: 2, totalCount: 2, reason: "余额不足", remainingSeconds: 96 },
      { provider: "autoclaw", lockedCount: 2, totalCount: 2, reason: "繁忙", remainingSeconds: 66 },
    ]);
    const summary = buildRoutingSummary([lockLine, PREFILTER.replace("req=p1", "req=p9")]);
    // 账号锁只补充标注，候选数与结果仍来自真正的摘要行。
    expect(summary.candidatesBefore).toBe(10);
    expect(summary.accountLocks.map((entry) => entry.provider)).toEqual(["quwork", "autoclaw"]);
    // 普通摘要没有账号锁段时保持空数组，视图按“无”展示。
    expect(parsePrefilterLine(PREFILTER).accountLocks).toEqual([]);
  });

  it("没有 PREFILTER 摘要时返回 null", () => {
    expect(buildRoutingSummary(["[12:00:01] ℹ️  [CHAT] Combo \"main\" router → q/x"])).toBeNull();
    expect(parseRouterLine("[12:00:01] ℹ️  [COMBO] router: unknown routerModel 'x', using fallback order")).toMatchObject({
      status: "degraded",
    });
  });
});
