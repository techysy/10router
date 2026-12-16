// 事件身份必须跨重启稳定：进程内自增的 entryId 重号会让旧 user_override 吞掉新建议。
import { describe, expect, it } from "vitest";
import { parseLogSnapshot } from "@/lib/optimizer/logParser.js";
import { buildDeterministicSuggestions } from "@/lib/optimizer/analyzer.js";
import { isMatchingUserOverride } from "@/lib/optimizer/runtimeActions.js";

// 合成一条可识别的 429 日志，避免真实账号信息进入测试。
const LIMIT_LINE = "2026-12-13T00:00:00Z [qoder-cn/auto] ERROR 429 retryAfterSeconds:60";

// 用给定日志与内部 ID 生成一条供应商级建议；entryIds 模拟不同进程分配的 ID。
function suggestionFor(lines, entryIds) {
  const parsed = parseLogSnapshot(lines, { entryIds, nowIso: "2026-12-13T00:10:00.000Z" });
  const stats = { ...parsed.stats, models: parsed.modelList };
  const allowedModels = new Set(parsed.modelList.map((item) => item.key).filter(Boolean));
  const { suggestions } = buildDeterministicSuggestions(stats, { settings: {}, allowedModels });
  return suggestions[0];
}

// 构造一条覆盖记录（用户提前恢复/撤销后写入的审计行）。
function overrideFor(eventKey) {
  return {
    type: "user_override",
    status: "override",
    model: "qoder-cn",
    scope: "optimizer",
    comboName: null,
    evidence: { eventKey },
  };
}

describe("optimizer event identity", () => {
  it("同一行日志在不同进程 ID 下得到同一个事件键", () => {
    // 第一进程分配 id=7，重启后的第二进程分配 id=200：身份必须一致且不含进程内 ID。
    const first = suggestionFor([LIMIT_LINE], [7]);
    const second = suggestionFor([LIMIT_LINE], [200]);
    expect(first.eventKey).toMatch(/^entry:[0-9a-f]{16}$/);
    expect(second.eventKey).toBe(first.eventKey);
  });

  it("不同日志行得到不同事件键", () => {
    const first = suggestionFor([LIMIT_LINE], [7]);
    const other = suggestionFor(["2026-12-13T00:05:00Z [qoder-cn/auto] ERROR 429 retryAfterSeconds:90"], [7]);
    expect(other.eventKey).not.toBe(first.eventKey);
  });

  it("旧式 entry:<自增ID> 覆盖不再误吞新建议", () => {
    // 历史版本写入的覆盖键是 entry:200；重启后的新事件不可能等于它。
    const suggestion = suggestionFor([LIMIT_LINE], [200]);
    expect(isMatchingUserOverride([overrideFor("entry:200")], { ...suggestion, scope: "optimizer" })).toBe(false);
  });

  it("同一事件的覆盖仍然生效（正向对照）", () => {
    const suggestion = suggestionFor([LIMIT_LINE], [200]);
    expect(isMatchingUserOverride([overrideFor(suggestion.eventKey)], { ...suggestion, scope: "optimizer" })).toBe(true);
  });

  it("同一供应商不同时间的限流事件各自独立，不会被同一条覆盖连带屏蔽", () => {
    // 两个不同事件一起出现时，建议的键必须取最近一条事件的身份。
    const parsed = parseLogSnapshot([
      LIMIT_LINE,
      "2026-12-13T00:02:00Z [qoder-cn/auto] ERROR 429 retryAfterSeconds:120",
    ], { entryIds: [1, 2], nowIso: "2026-12-13T00:10:00.000Z" });
    const stats = { ...parsed.stats, models: parsed.modelList };
    const allowedModels = new Set(parsed.modelList.map((item) => item.key).filter(Boolean));
    const [suggestion] = buildDeterministicSuggestions(stats, { settings: {}, allowedModels }).suggestions;
    const firstEventOnly = suggestionFor([LIMIT_LINE], [1]);
    expect(suggestion.eventKey).not.toBe(firstEventOnly.eventKey);
  });
});
