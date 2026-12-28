// 验证繁忙度 tooltip 的冷却剩余时间计算（P0-1：运算符优先级）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// tooltip 只依赖翻译函数；identity 翻译让断言直接对应模板占位符替换结果。
vi.mock("@/i18n/runtime", () => ({
  translate: (text) => text,
  onLocaleChange: () => () => {},
}));

// 导入待测函数；组件命名导出不影响 Next 默认导出。
const { busynessTooltip } = await import("@/app/(dashboard)/dashboard/model-tools/ModelToolsClient.js");

describe("busynessTooltip 冷却剩余时间", () => {
  beforeEach(() => {
    // 固定系统时间，避免真实时钟让断言出现 1 秒漂移。
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-19T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("coolingUntil 为 now + 90s 时输出 1m 30s left", () => {
    const now = Date.now();
    const text = busynessTooltip({ cooling: true, coolingUntil: now + 90_000, count1h: 0, count24h: 0 });
    // 必须减去当前时间，而不是把 epoch 毫秒直接除以 1000。
    expect(text).toContain("1m 30s left");
    expect(text).not.toMatch(/\d{3,}h/);
  });

  it("已到期或缺失冷却时间时剩余时长为 0", () => {
    const now = Date.now();
    expect(busynessTooltip({ cooling: true, coolingUntil: now - 1000 })).toContain("0m 0s left");
    expect(busynessTooltip({ cooling: true })).toContain("0m 0s left");
  });
});
