// 历史日志策略建议的证据阈值、范围和可编辑结构测试。
import { describe, expect, it } from "vitest";
// 导入被测纯函数，不读取真实用户日志。
import { buildHistoryStrategy } from "@/lib/optimizer/historyAdvisor.js";

// 构造带分钟分布的模型桶。
function model(key, category, count, minute) {
  return {
    key,
    categoryCounts: { [category]: count, unknown: 9999 },
    categoryMinutes: { [category]: { [minute]: count } },
    lastSeen: `${minute}:00.000Z`,
    maxRetryAfterSeconds: 60,
  };
}

describe("optimizer history advisor", () => {
  it("只为当前组合成员生成建议并保存通俗依据", () => {
    // 一个当前模型近期限流，另一个无关供应商即使错误很多也不能进入候选。
    const report = buildHistoryStrategy({
      days: 3,
      from: "2026-12-11",
      to: "2026-12-13",
      generatedAt: "2026-12-14T00:00:00.000Z",
      combos: [{ name: "daily", models: ["p/a"] }],
      models: [
        model("p/a", "short_rate_limit", 20, "2026-12-13T12:00"),
        model("other/x", "short_rate_limit", 500, "2026-12-13T12:00"),
      ],
    });
    expect(report.recommendations).toHaveLength(1);
    const item = report.recommendations[0];
    expect(item.model).toBe("p/a");
    expect(item.comboNames).toEqual(["daily"]);
    expect(item.rule).toMatchObject({ enabled: false, action: "avoid", scope: "combo", models: ["p/a"], comboNames: ["daily"] });
    expect(item.rule.evidence.metrics).toMatchObject({ rateLimits: 20, unknownEvents: 9999 });
    expect(item.rule.evidence.summary).toContain("20 次限流");
    expect(item.rule.evidence.method).toContain("unknown 日志不参与降权");
  });

  it("unknown 很多但没有明确异常时不生成降权策略", () => {
    const report = buildHistoryStrategy({
      combos: [{ name: "daily", models: ["p/a"] }],
      models: [{ key: "p/a", categoryCounts: { unknown: 50000 }, lastSeen: "2026-12-13T12:00:00.000Z" }],
    });
    expect(report.recommendations).toEqual([]);
    expect(report.summary).toContain("unknown");
  });

  it("最近未复现的历史故障只生成观察建议", () => {
    const report = buildHistoryStrategy({
      combos: [{ name: "daily", models: ["p/a"] }],
      models: [model("p/a", "server_error", 30, "2026-12-01T01:00")],
    });
    // 最后事件本身就是 12 月 1 日，因此相对它仍在最近 24 小时；再加入一个较新的正常模型作为时间基准。
    const withNewest = buildHistoryStrategy({
      combos: [{ name: "daily", models: ["p/a", "p/ok"] }],
      models: [
        model("p/a", "server_error", 30, "2026-12-01T01:00"),
        { key: "p/ok", categoryCounts: {}, lastSeen: "2026-12-13T01:00:00.000Z" },
      ],
    });
    expect(report.recommendations[0].rule.action).toBe("avoid");
    expect(withNewest.recommendations[0].rule.action).toBe("observe");
    expect(withNewest.recommendations[0].defaultSelected).toBe(false);
  });

  it("网络和授权问题优先观察，不直接降权", () => {
    const report = buildHistoryStrategy({
      combos: [{ name: "daily", models: ["p/net", "p/auth"] }],
      models: [
        model("p/net", "transport", 20, "2026-12-13T12:00"),
        model("p/auth", "auth_or_forbidden", 20, "2026-12-13T12:00"),
      ],
    });
    expect(report.recommendations.map((item) => item.rule.action)).toEqual(["observe", "observe"]);
  });

  it("同一模型跨多个组合只生成一条规则并保留全部组合", () => {
    const report = buildHistoryStrategy({
      combos: [{ name: "daily", models: ["p/a"] }, { name: "complex", models: ["p/a"] }],
      models: [model("p/a", "short_rate_limit", 20, "2026-12-13T12:00")],
    });
    expect(report.recommendations).toHaveLength(1);
    expect(report.recommendations[0].rule.comboNames).toEqual(["daily", "complex"]);
  });
});
