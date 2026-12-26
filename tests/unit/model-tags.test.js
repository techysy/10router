// 验证模型推荐/价格标签的预置匹配、手动覆盖与归一化。
import { describe, expect, it } from "vitest";

// 被测模块：预置规则、解析与归一化。
import {
  MODEL_PRICE_TAGS,
  MODEL_ROLE_TAGS,
  defaultModelTag,
  normalizeModelTags,
  resolveModelTag,
} from "@/lib/optimizer/modelTags.js";

describe("model tags", () => {
  it("预置标签按去前缀模型名匹配且忽略大小写", () => {
    // 日常主力命中预置。
    expect(defaultModelTag("vendor/DeepSeek-V4.1-Flash")).toEqual({ role: "daily_main", price: "value" });
    // 高耗费模型标注为严控。
    expect(defaultModelTag("p/GLM-5.3-Flash")).toEqual({ role: "restricted", price: "expensive" });
    // 未命中的模型没有预置标签。
    expect(defaultModelTag("p/unknown-model")).toBeNull();
  });

  it("解析标签：手动条目优先，未设置时回退预置，显式清空不回退", () => {
    // 没有手动条目时使用预置值。
    expect(resolveModelTag("p/deepseek-v4-pro", {})).toEqual({ role: "complex", price: "value" });
    // 手动条目覆盖预置值。
    expect(resolveModelTag("p/deepseek-v4-pro", { "p/deepseek-v4-pro": { role: "restricted", price: null } }))
      .toEqual({ role: "restricted", price: null });
    // 手动全空条目视为显式清空，不再回退预置。
    expect(resolveModelTag("p/deepseek-v4-pro", { "p/deepseek-v4-pro": { role: null, price: null } }))
      .toEqual({ role: null, price: null });
    // 既无手动也无预置时返回空标签。
    expect(resolveModelTag("p/whatever", null)).toEqual({ role: null, price: null });
  });

  it("归一化：丢弃非法枚举但保留合法的显式清空条目", () => {
    // 混合合法、非法与全空条目。
    const normalized = normalizeModelTags({
      "p/a": { role: "daily_main", price: "not_a_price" },
      "p/b": { role: null, price: null },
      "p/c": { role: "wrong" },
      "": { role: "backup" },
    });
    // 键按模型名归一（去供应商前缀、小写），跨供应商共享；合法维度保留，非法维度置空。
    expect(normalized.a).toEqual({ role: "daily_main", price: null });
    // 全空条目保留，用于覆盖预置标签。
    expect(normalized.b).toEqual({ role: null, price: null });
    // 全非法条目仍保留空对象，不会崩到卡片渲染。
    expect(normalized.c).toEqual({ role: null, price: null });
    // 空模型 ID 被丢弃。
    expect(Object.keys(normalized)).not.toContain("");
    // 非对象输入返回空映射。
    expect(normalizeModelTags(null)).toEqual({});
    expect(normalizeModelTags([])).toEqual({});
  });

  it("枚举集合保持稳定：四个推荐标签与五个价格标签", () => {
    // 推荐标签枚举。
    expect(MODEL_ROLE_TAGS).toEqual(["daily_main", "backup", "complex", "restricted"]);
    // 价格标签枚举。
    expect(MODEL_PRICE_TAGS).toEqual(["free", "value", "premium", "expensive", "not_recommended"]);
  });
});
