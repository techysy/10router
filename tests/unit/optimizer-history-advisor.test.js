// 历史日志策略建议的证据阈值、供应商聚合范围和可编辑结构测试。
import { afterAll, describe, expect, it } from "vitest";
// 异步扫描需要真实临时目录，才验证得到“不再同步读整份日志”。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// 导入被测纯函数，不读取真实用户日志。
import { buildHistoryStrategy, scanHistoryStrategy } from "@/lib/optimizer/historyAdvisor.js";
import { parseLogSnapshot } from "@/lib/optimizer/logParser.js";

// 构造带分钟分布的模型桶。
function model(key, category, count, minute, provider) {
  return {
    key,
    provider: provider || key.split("/")[0],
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
    // 规则按供应商维度生成：model 固定为 provider，而不是具体模型。
    expect(item.model).toBe("p");
    expect(item.provider).toBe("p");
    expect(item.models).toEqual(["p/a"]);
    expect(item.comboNames).toEqual(["daily"]);
    expect(item.rule).toMatchObject({ enabled: false, action: "avoid", provider: "p" });
    // 规则不再包含模型数组，只保留供应商目标。
    expect(item.rule.models).toBeUndefined();
    expect(item.rule.evidence.metrics).toMatchObject({ rateLimits: 20, unknownEvents: 9999 });
    expect(item.rule.evidence.summary).toContain("20 次限流");
    expect(item.rule.evidence.summary).toContain("供应商 p");
    expect(item.rule.evidence.method).toContain("unknown 日志不参与降权");
  });

  it("同一供应商的多个模型合并成一条供应商级策略", () => {
    // 三个模型同属供应商 p，历史会把它们拆成三条规则；这里必须合并成一条。
    const report = buildHistoryStrategy({
      combos: [{ name: "daily", models: ["p/a", "p/b", "p/c"] }],
      models: [
        model("p/a", "short_rate_limit", 10, "2026-12-13T12:00"),
        model("p/b", "short_rate_limit", 5, "2026-12-13T12:05"),
        model("p/c", "queue", 4, "2026-12-13T12:10"),
      ],
    });
    expect(report.recommendations).toHaveLength(1);
    const item = report.recommendations[0];
    expect(item.provider).toBe("p");
    expect(item.modelCount).toBe(3);
    expect(item.rule.evidence.metrics).toMatchObject({ rateLimits: 15, queues: 4 });
    expect(report.providerCount).toBe(1);
  });

  it("供应商别名归一化后仍只生成一条策略", () => {
    // 日志可能写成 qoder-cn，组合使用 qdc；别名必须落到同一供应商。
    const report = buildHistoryStrategy({
      combos: [{ name: "daily", models: ["qdc/model_x", "qdc/model_y"] }],
      models: [
        model("qoder-cn/model_x", "short_rate_limit", 12, "2026-12-13T12:00", "qoder-cn"),
        model("qoder-cn/model_y", "short_rate_limit", 8, "2026-12-13T12:05", "qoder-cn"),
      ],
    });
    expect(report.recommendations).toHaveLength(1);
    // registry 的正式 id 是 qoder-cn，qdc 是其 uiAlias。
    expect(report.recommendations[0].provider).toBe("qoder-cn");
  });

  it("unknown 很多但没有明确异常时不生成降权策略", () => {
    const report = buildHistoryStrategy({
      combos: [{ name: "daily", models: ["p/a"] }],
      models: [{ key: "p/a", provider: "p", categoryCounts: { unknown: 50000 }, lastSeen: "2026-12-13T12:00:00.000Z" }],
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
        { key: "p/ok", provider: "p", categoryCounts: {}, lastSeen: "2026-12-13T01:00:00.000Z" },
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
    // 同一供应商合并后仍是一条观察策略，而不是两个模型两条。
    expect(report.recommendations.map((item) => item.rule.action)).toEqual(["observe"]);
    expect(report.recommendations[0].models).toEqual(["p/net", "p/auth"]);
  });

  it("同一模型跨多个组合只生成一条规则并保留全部组合", () => {
    const report = buildHistoryStrategy({
      combos: [{ name: "daily", models: ["p/a"] }, { name: "complex", models: ["p/a"] }],
      models: [model("p/a", "short_rate_limit", 20, "2026-12-13T12:00")],
    });
    expect(report.recommendations).toHaveLength(1);
    expect(report.recommendations[0].rule.evidence.combos).toEqual(["daily", "complex"]);
  });
});

// 临时日志目录只用于本文件的扫描用例，结束后删除。
const scanDir = fs.mkdtempSync(path.join(os.tmpdir(), "optimizer-history-scan-"));

afterAll(() => {
  fs.rmSync(scanDir, { recursive: true, force: true });
});

// 生成一条带明确时间戳的 429 日志行。
function limitLine(index, minute = "12:00") {
  return `2026-12-13T${minute}:00Z [p/m${index}] ERROR 429 retryAfterSeconds:60 #${index}`;
}

describe("optimizer history scan (async, bounded)", () => {
  it("异步读取归档日志，输出与纯函数构建的结果一致", async () => {
    // 每个模型 6 条限流事件，覆盖多模型/单供应商聚合。
    const lines = [];
    for (let index = 0; index < 6; index += 1) lines.push(limitLine(index));
    const logFile = path.join(scanDir, "app-2026-12-13.log");
    fs.writeFileSync(logFile, lines.join("\n"), "utf8");
    const report = await scanHistoryStrategy({
      days: 1,
      generatedAt: "2026-12-13T13:00:00.000Z",
      combos: [{ name: "daily", models: ["p/m1", "p/m2"] }],
      logDir: scanDir,
    });
    expect(report.totalLines).toBe(6);
    expect(report.eventCount).toBe(6);
    expect(report.comboModelCount).toBe(2);
    expect(report.providerCount).toBe(1);
    expect(report.from).toBe("2026-12-13");
    expect(report.to).toBe("2026-12-13");
    // 异步实现必须与“解析后交给纯函数”的结果完全一致，保证输出语义不变。
    const parsed = parseLogSnapshot(fs.readFileSync(logFile, "utf8"), {
      nowIso: "2026-12-13T13:00:00.000Z",
      explicitTimestampsOnly: true,
    });
    const expected = buildHistoryStrategy({
      models: parsed.modelList,
      combos: [{ name: "daily", models: ["p/m1", "p/m2"] }],
      days: 1,
      generatedAt: "2026-12-13T13:00:00.000Z",
      from: "2026-12-13",
      to: "2026-12-13",
    });
    expect(report.recommendations).toEqual(expected.recommendations);
  });

  it("超过单文件字节上限时只读取开头部分，不整份载入", async () => {
    // 每行约 70 字节，写 400 行 ≈ 28KB；上限设 2KB 时只能读到一小部分。
    const lines = Array.from({ length: 400 }, (_, index) => limitLine(index));
    fs.writeFileSync(path.join(scanDir, "app-2026-12-14.log"), lines.join("\n"), "utf8");
    const report = await scanHistoryStrategy({
      days: 1,
      generatedAt: "2026-12-14T13:00:00.000Z",
      combos: [{ name: "daily", models: ["p/m1"] }],
      logDir: scanDir,
      maxBytesPerFile: 2048,
    });
    expect(report.totalLines).toBeGreaterThan(0);
    expect(report.totalLines).toBeLessThan(lines.length);
  });

  it("日志目录不存在时返回空报告而不是抛错", async () => {
    const report = await scanHistoryStrategy({
      days: 1,
      combos: [{ name: "daily", models: ["p/a"] }],
      logDir: path.join(scanDir, "missing"),
    });
    expect(report.recommendations).toEqual([]);
    expect(report.totalLines).toBe(0);
  });

  it("账号级 2～5 秒短锁按次数聚合到组合里的唯一供应商", async () => {
    // 账号锁日志只有裸模型名，没有 provider；必须按当前组合唯一归属补齐。
    const shortLockDir = fs.mkdtempSync(path.join(os.tmpdir(), "optimizer-history-shortlock-"));
    const lines = Array.from({ length: 5 }, (_, index) => `2026-12-15T12:0${index}:00.000Z [warn] [12:0${index}:00] ⚠️  [AUTH] Loomy-18784012064 locked modelLock_spark-x2.6 for 2s [429]`);
    fs.writeFileSync(path.join(shortLockDir, "app-2026-12-15.log"), lines.join("\n"), "utf8");
    const report = await scanHistoryStrategy({
      hours: 4,
      generatedAt: "2026-12-15T13:00:00.000Z",
      combos: [{ name: "daily", models: ["loomy/spark-x2.6"] }],
      logDir: shortLockDir,
    });
    // 供应商从组合反查成功，短锁按次数生成独立建议。
    expect(report.providerCount).toBe(1);
    expect(report.recommendations).toHaveLength(1);
    expect(report.recommendations[0].provider).toBe("loomy");
    expect(report.recommendations[0].title).toContain("短时繁忙");
    expect(report.recommendations[0].metrics.shortLocks).toBe(5);
    expect(report.recommendations[0].recent.shortLocks).toBe(5);
    fs.rmSync(shortLockDir, { recursive: true, force: true });
  });

  it("同名模型属于多个供应商时不按账号锁猜归属", async () => {
    // 组合里 p/a 与 q/a 同名时无法判断锁属于谁，宁可不生成建议。
    const ambiguousDir = fs.mkdtempSync(path.join(os.tmpdir(), "optimizer-history-ambiguous-"));
    const lines = Array.from({ length: 5 }, (_, index) => `2026-12-15T12:0${index}:00.000Z [warn] [12:0${index}:00] ⚠️  [AUTH] x locked modelLock_a for 2s [429]`);
    fs.writeFileSync(path.join(ambiguousDir, "app-2026-12-15.log"), lines.join("\n"), "utf8");
    const report = await scanHistoryStrategy({
      hours: 4,
      generatedAt: "2026-12-15T13:00:00.000Z",
      combos: [{ name: "daily", models: ["p/a", "q/a"] }],
      logDir: ambiguousDir,
    });
    expect(report.providerCount).toBe(0);
    expect(report.recommendations).toEqual([]);
    fs.rmSync(ambiguousDir, { recursive: true, force: true });
  });
});
