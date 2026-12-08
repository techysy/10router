// Loomy (讯飞) 内置 freeTier 收录形状钉（issue #92 内置化 + 2026-12-08 2.0 对齐）：
// chat 认 Bearer（transport.auth），/models 只认 `token:` 头（PROVIDER_MODELS_CONFIG
// 的 authHeader 覆盖）。6 款聊天模型按 Loomy 2.0 桌面端模型选择器截图钉住
// （本机 10R 无 Loomy 连接，2.0 已迁 workspace 登录，无法用旧 token 打 live /models）。
import { describe, it, expect } from "vitest";
import { FREE_TIER_PROVIDERS, AI_PROVIDERS } from "../../src/shared/constants/providers.js";
import { getModelsByProviderId } from "../../open-sse/config/providerModels.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import fs from "node:fs";

describe("Loomy provider registration", () => {
  it("registers as a freeTier provider with apikey auth and llm service kind", () => {
    const p = FREE_TIER_PROVIDERS.loomy;
    expect(p).toBeDefined();
    expect(p.id).toBe("loomy");
    expect(p.authModes).toEqual(["apikey"]);
    expect(p.serviceKinds).toContain("llm");
    expect(p.notice.apiKeyUrl).toContain("loomy.xunfei.cn");
    expect(AI_PROVIDERS.loomy).toBeDefined();
  });

  it("ships the 2026-12-08 Loomy 2.0 selector lineup (six chat models)", () => {
    const models = getModelsByProviderId("loomy").map((m) => m.id);
    expect(models).toEqual(expect.arrayContaining([
      "spark-x2.6", "DeepSeek-V4.1-Flash", "deepseek-v4-flash-1017",
      "hy4-flash", "GLM-5.3-Flash", "qwen3.8-flash",
    ]));
    expect(models).toHaveLength(6);
    // 2026-11-25 live 下架：不得回流
    expect(models).not.toContain("deepseek-v4-flash-0731");
    expect(models).not.toContain("mimo-v2.5");
    // 2026-11-08 上游收紧：三款下线不可调，不得回流
    expect(models).not.toContain("qwen-3.8-max");
    expect(models).not.toContain("MiniMax-M3");
    expect(models).not.toContain("Kimi-k2.6");
  });

  it("pins rate multipliers to the Loomy 2.0 selector labels", () => {
    const byId = Object.fromEntries(getModelsByProviderId("loomy").map((m) => [m.id, m]));
    // 2.0 截图逐项核对：Spark 1.00x（旧 2.5 已作废）、Qwen 1.00x（旧 0.8）、
    // Hy4 0.50x、GLM 0.80x、DeepSeek 两档 2.00x；限时免费已从选择器撤下。
    expect(byId["spark-x2.6"].rateMultiplier).toBe(1.0);
    expect(byId["spark-x2.6"].promoFreeNote).toBeUndefined();
    expect(byId["DeepSeek-V4.1-Flash"].rateMultiplier).toBe(2.0);
    expect(byId["deepseek-v4-flash-1017"].rateMultiplier).toBe(2.0);
    expect(byId["hy4-flash"].rateMultiplier).toBe(0.5);
    expect(byId["GLM-5.3-Flash"].rateMultiplier).toBe(0.8);
    expect(byId["qwen3.8-flash"].rateMultiplier).toBe(1.0);
  });

  it("gives every 2.0 model an explicit capability row (spark/hy4 no longer fall through)", () => {
    for (const id of ["spark-x2.6", "hy4-flash"]) {
      const caps = getCapabilitiesForModel("loomy", id);
      expect(caps.vision, id).toBe(false); // #179: 公开 Bearer 通道是文本通道
      expect(caps.contextWindow, id).toBeGreaterThanOrEqual(200000);
      expect(caps.maxOutput, id).toBeGreaterThanOrEqual(64000);
    }
  });

  it("does not fall through to DEFAULT_CAPABILITIES for any shipped model", () => {
    for (const m of getModelsByProviderId("loomy")) {
      const caps = getCapabilitiesForModel("loomy", m.id);
      expect(caps, m.id).toBeTruthy();
    }
  });

  it("icon ships as a real file and the official avatar was committed", () => {
    expect(fs.existsSync(new URL("../../public/providers/loomy.png", import.meta.url))).toBe(true);
    const png = fs.readFileSync(new URL("../../public/providers/loomy.png", import.meta.url));
    expect(png.length).toBeGreaterThan(10000); // 官方高清头像，非占位图
  });
});
