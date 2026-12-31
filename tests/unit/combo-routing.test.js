import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { getRotatedModels, getProviderRotatedModels, resetComboRotation, DEFAULT_COMBO_STICKY_WINDOW_MINUTES } from "../../open-sse/services/combo.js";

describe("combo round-robin routing", () => {
  beforeEach(() => {
    resetComboRotation();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sticks to one member by default (time-window sticky, no count cap)", () => {
    const models = ["provider/model-a", "provider/model-b"];

    const firstChoices = Array.from({ length: 4 }, () => (
      getRotatedModels(models, "code-xhigh", "round-robin")[0]
    ));

    // No count cap + window never expires (no idle gap within the same ms) —
    // every request pins to the first member.
    expect(firstChoices).toEqual([
      "provider/model-a",
      "provider/model-a",
      "provider/model-a",
      "provider/model-a",
    ]);
  });

  it("steps the ring after an idle gap beyond the window", () => {
    const models = ["provider/model-a", "provider/model-b", "provider/model-c"];

    expect(getRotatedModels(models, "grp", "round-robin")[0]).toBe("provider/model-a");

    // Idle past the default window (5 min) → exactly one step, however long the gap.
    vi.useFakeTimers();
    vi.advanceTimersByTime(DEFAULT_COMBO_STICKY_WINDOW_MINUTES * 60_000 + 1);
    expect(getRotatedModels(models, "grp", "round-robin")[0]).toBe("provider/model-b");

    // A long quiet stretch still steps only one member.
    vi.advanceTimersByTime(60 * 60_000);
    expect(getRotatedModels(models, "grp", "round-robin")[0]).toBe("provider/model-c");

    // Back to a within-window burst — stays.
    vi.advanceTimersByTime(30_000);
    expect(getRotatedModels(models, "grp", "round-robin")[0]).toBe("provider/model-c");
  });

  it("honors a per-combo window override", () => {
    const models = ["provider/model-a", "provider/model-b"];

    expect(getRotatedModels(models, "grp2", "round-robin", 0, 1)[0]).toBe("provider/model-a");

    vi.useFakeTimers();
    vi.advanceTimersByTime(90_000); // > 1 min override, < 5 min default
    expect(getRotatedModels(models, "grp2", "round-robin", 0, 1)[0]).toBe("provider/model-b");
  });

  it("still rotates per request when an explicit count cap is set", () => {
    const models = ["provider/model-a", "provider/model-b"];

    const firstChoices = Array.from({ length: 6 }, () => (
      getRotatedModels(models, "code-xhigh", "round-robin", 2)[0]
    ));

    expect(firstChoices).toEqual([
      "provider/model-a",
      "provider/model-a",
      "provider/model-b",
      "provider/model-b",
      "provider/model-a",
      "provider/model-a",
    ]);
  });

  it("count cap switches members even inside the window", () => {
    const models = ["provider/model-a", "provider/model-b"];

    vi.useFakeTimers();
    getRotatedModels(models, "grp3", "round-robin", 2)[0];
    vi.advanceTimersByTime(1_000); // well inside any window
    expect(getRotatedModels(models, "grp3", "round-robin", 2)[0]).toBe("provider/model-a");
    vi.advanceTimersByTime(1_000);
    expect(getRotatedModels(models, "grp3", "round-robin", 2)[0]).toBe("provider/model-b");
  });

  it("tracks sticky rotation independently per combo", () => {
    const models = ["provider/model-a", "provider/model-b"];

    expect(getRotatedModels(models, "code-high", "round-robin", 2)[0]).toBe("provider/model-a");
    expect(getRotatedModels(models, "code-xhigh", "round-robin", 2)[0]).toBe("provider/model-a");
    expect(getRotatedModels(models, "code-high", "round-robin", 2)[0]).toBe("provider/model-a");
    expect(getRotatedModels(models, "code-high", "round-robin", 2)[0]).toBe("provider/model-b");
    expect(getRotatedModels(models, "code-xhigh", "round-robin", 2)[0]).toBe("provider/model-a");
  });

  it("does not rotate fallback combos", () => {
    const models = ["provider/model-a", "provider/model-b"];

    expect(getRotatedModels(models, "code-xhigh", "fallback", 2)).toEqual(models);
    expect(getRotatedModels(models, "code-xhigh", "fallback", 2)).toEqual(models);
  });
});

describe("combo provider-level rotation", () => {
  // 收集轮换日志，便于断言 reset / advance 语义。
  function createLogger() {
    const lines = [];
    return {
      lines,
      info: (tag, message) => lines.push(`${tag} ${message}`),
    };
  }

  beforeEach(() => {
    resetComboRotation();
  });

  it("keeps the ring advancing when a cooled provider drops out of the candidates", () => {
    const logger = createLogger();

    // 三个供应商，首位取 p1。
    expect(getProviderRotatedModels(["p1/m1", "p2/m2", "p3/m3"], "combo-a", logger)[0]).toBe("p1/m1");

    // p2 被冷却剔除 → 候选只剩 p1/p3，ring 不应被重置，仍推进到 p3。
    expect(getProviderRotatedModels(["p1/m1", "p3/m3"], "combo-a", logger)[0]).toBe("p3/m3");

    // 冷却恢复 → 三个供应商回到候选，ring 继续推进到 p1。
    expect(getProviderRotatedModels(["p1/m1", "p2/m2", "p3/m3"], "combo-a", logger)[0]).toBe("p1/m1");

    // 没有任何 reset：只有第一次是 reset（首次行带 ", unchanged"）。
    expect(logger.lines.filter((line) => line.includes("(reset"))).toHaveLength(1);
  });

  it("resets the ring when a new provider joins the candidate set", () => {
    const logger = createLogger();

    getProviderRotatedModels(["p1/m1", "p2/m2"], "combo-b", logger);

    // 新增成员 p3 → 视为集合变化 → 重置到 0。
    expect(getProviderRotatedModels(["p1/m1", "p2/m2", "p3/m3"], "combo-b", logger)[0]).toBe("p1/m1");
    expect(logger.lines.filter((line) => line.includes("(reset"))).toHaveLength(2);
  });

  it("tracks each combo independently", () => {
    const logger = createLogger();

    expect(getProviderRotatedModels(["p1/m1", "p2/m2"], "combo-c", logger)[0]).toBe("p1/m1");
    expect(getProviderRotatedModels(["p1/m1", "p2/m2"], "combo-d", logger)[0]).toBe("p1/m1");
    expect(getProviderRotatedModels(["p1/m1", "p2/m2"], "combo-c", logger)[0]).toBe("p2/m2");
  });

  it("peek 预览只读：不推进供应商轮换游标", () => {
    const logger = createLogger();
    const input = ["p1/m1", "p2/m2", "p3/m3"];
    // 多次 peek 都返回首次顺序（p1），说明游标未推进。
    expect(getProviderRotatedModels(input, "combo-peek", logger, { peek: true })[0]).toBe("p1/m1");
    expect(getProviderRotatedModels(input, "combo-peek", logger, { peek: true })[0]).toBe("p1/m1");
    // 第一次真实请求仍从 p1 开始，随后才推进到 p2。
    expect(getProviderRotatedModels(input, "combo-peek", logger)[0]).toBe("p1/m1");
    expect(getProviderRotatedModels(input, "combo-peek", logger)[0]).toBe("p2/m2");
  });

  it("exempts fallback strategy from provider-level rotation and preserves member order (#261)", () => {
    const logger = createLogger();
    const input = ["p1/m1", "p2/m2", "p3/m3"];

    // 连续多次 fallback 调用都应原样返回顺序，不推进游标也不输出轮换日志。
    expect(getProviderRotatedModels(input, "combo-fb", logger, { strategy: "fallback" })).toEqual(input);
    expect(getProviderRotatedModels(input, "combo-fb", logger, { strategy: "fallback" })).toEqual(input);
    expect(getProviderRotatedModels(input, "combo-fb", logger, { strategy: "fallback" })).toEqual(input);
    expect(logger.lines).toHaveLength(0);

    // 切换为轮询/路由/融合策略后仍应正常轮换（游标未被 fallback 消耗，首次仍从 p1 起再推到 p2）。
    expect(getProviderRotatedModels(input, "combo-fb", logger, { strategy: "round-robin" })[0]).toBe("p1/m1");
    expect(getProviderRotatedModels(input, "combo-fb", logger, { strategy: "router" })[0]).toBe("p2/m2");
    expect(getProviderRotatedModels(input, "combo-fb", logger, { strategy: "fusion" })[0]).toBe("p3/m3");
    expect(getProviderRotatedModels(input, "combo-fb", logger, { strategy: "session-round-robin" })[0]).toBe("p1/m1");
  });

  it("gates provider-level rotation on non-fallback strategy in chat handler (#261)", () => {
    const chatSrc = readFileSync(
      resolve(__dirname, "../../src/sse/handlers/chat.js"),
      "utf8",
    );
    expect(chatSrc).toContain('comboStrategy !== "fallback" && rawOptimizedModels.length > 1');
    expect(chatSrc).toContain("getProviderRotatedModels(rawOptimizedModels, modelStr, log, { strategy: comboStrategy })");
  });
});
