import { describe, expect, it } from "vitest";
import entry from "../../open-sse/providers/registry/codebuddy-intl.js";
import cnEntry from "../../open-sse/providers/registry/codebuddy-cn.js";
import { isPromoFree } from "../../src/shared/utils/promoFree.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";

// 2026-11-16（第四版）：以带徽章的客户端清单为准（用户三张截图拼全）。
// 徽章语义：Free now = 限时免费窗口（每日赠送额度）；Pro Only = 仅 Pro 订阅
// 可用；无徽章 = 所有人可用。较第三版（11-05）：Hy3 下架撤行、Hy4 限免续窗
// 11-30；Highspeed 拼写经 tooltip 印证。Max（1.33x）与 Hy4 flash（0.00x new
// Free now）在清单上但暂不收录 —— Max 是路由型目标（11-05 Auto 教训），
// hy4-flash 的 id 拼写未经现网探测，两者待探测后另行处理。
// 2026-12-09（第五版，用户四张截图拼全）：新增 MiniMax-M4(0.35)、GPT-6.2-Astra(4.34)、
// GPT-6.2-Sol(1.09)、GPT-6.1-Terra(0.54)、Gemini-4-Hydrogen(1.38)、Gemini-4-Argon(2.04)
// ——全部 Pro Only——与 GLM-5.4(0.69)、Step-5(0.33)；Hy4 flash 限免续到 Dec 31；
// 预设档只剩 Fast 0.15 / Max 1.33。本版新增行的 id 全部未经现网复核（无凭据）。
// 2026-12-22（第六版，用户四张 WorkBuddy **国际版**客户端截图）：新增
// GPT-6.3-Astra(4.34、Pro Only)与 Qwen4-Max(0.53、无徽章)；DeepSeek-V4.1-Flash
// 限免窗口确认为 12月1日-12月31日（原价 0.11x 保留，窗口由 promoFreeUntil 表达）；
// Kimi-K3.1-Pro 卡面无皇冠 → 摘掉 Pro-Only 锁（只有 -Highspeed 带皇冠）。
describe("CodeBuddy international static model catalog", () => {
  it("lists exactly the models the client publishes (2026-12-23 international screenshots, 7th edition)", () => {
    expect(entry.models.map((model) => model.id)).toEqual([
      "auto",
      "hy4-preview",
      "hy4-flash",
      "minimax-m4",
      "deepseek-v4.1-flash",
      "gpt-6.3-astra",
      "gpt-6.2-astra",
      "gpt-6-astra",
      "gpt-6.2-sol",
      "gpt-6.1-sol",
      "gpt-6-sol",
      "gpt-6.1-terra",
      "gpt-6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.6-luna",
      "grok-4.7",
      "gemini-3.8-flash",
      "gemini-4-hydrogen",
      "gemini-4-argon",
      "glm-5.4",
      "glm-5.3",
      "glm-5.3-flash",
      "kimi-k3.1-pro",
      "kimi-k3.2-flash",
      "kimi-k3.1-pro-highspeed",
      "kimi-k3",
      "qwen4-max",
      "step-5-preview",
      "minimax-m3.1-flash",
    ]);
  });

  it("carries the client's published credit multiplier on every model", () => {
    const rates = Object.fromEntries(entry.models.map((m) => [m.id, m.rateMultiplier]));
    expect(rates).toEqual({
      auto: 0.15,
      "hy4-preview": 0.29,
      "hy4-flash": 0,
      "minimax-m4": 0.35,
      "deepseek-v4.1-flash": 0.11,
      "gpt-6.3-astra": 4.34,
      "gpt-6.2-astra": 4.34,
      "gpt-6-astra": 6.67,
      "gpt-6.2-sol": 1.09,
      "gpt-6.1-sol": 1.33,
      "gpt-6-sol": 1.33,
      "gpt-6.1-terra": 0.54,
      "gpt-6-luna": 0.07,
      "gpt-5.6-sol": 3.47,
      "gpt-5.6-terra": 1.39,
      "gpt-5.6-luna": 0.14,
      "grok-4.7": 1.90,
      "gemini-3.8-flash": 0.95,
      "gemini-4-hydrogen": 1.38,
      "gemini-4-argon": 2.04,
      "glm-5.4": 0.69,
      "glm-5.3": 0.69,
      "glm-5.3-flash": 0.08,
      "kimi-k3.1-pro": 0.97,
      "kimi-k3.2-flash": 0.1,
      "kimi-k3.1-pro-highspeed": 1.56,
      "kimi-k3": 1.62,
      "qwen4-max": 0.53,
      "step-5-preview": 0.33,
      "minimax-m3.1-flash": 0.08,
    });
  });

  it("marks the Free-now window on Hy4 flash, not Hy4 (2026-11-18 client screenshot)", () => {
    // 2026-11-18 用户纠正（国际版截图）：Hy4 与 Hy4 flash 是两个独立模型。
    // 选择器里 Hy4 = 0.29x（无徽章、正常计费）；「Free now」徽标属于
    // hy4-flash（0.00x）。此前 hy4-preview 被误记成 Hy4 本体且挂限免——现拆分。
    // 2026-12-09：窗口续期，tooltip「Nov 16-Dec 31: Receive a daily free
    // allowance. Subscribers enjoy higher quotas.」→ 12-31。
    // 2026-12-24：升级显示为 Hy4.1 flash（new + 限时免费 0.00x），限免延至
    // 1月31日（11月16日–1月31日）；保留 hy4-flash id 兼容存量调用方。
    const hy4 = entry.models.find((x) => x.id === "hy4-preview");
    expect(hy4.promoFreeUntil).toBeUndefined();
    expect(hy4.rateMultiplier).toBeGreaterThan(0);
    const flash = entry.models.find((x) => x.id === "hy4-flash");
    expect(flash.name).toBe("Hy4.1 flash");
    expect(flash.promoFreeUntil).toBe("2027-02-01T00:00:00+08:00");
    expect(flash.promoFreeNote).toMatch(/每日赠送/);
    expect(flash.promoFreeNote).toMatch(/11月16日/);
    expect(flash.promoFreeNote).toMatch(/1月31日/);
    for (const id of ["hy4flash", "hy4.1-flash"]) {
      expect(getCapabilitiesForModel("codebuddy-intl", id)).toMatchObject({
        vision: true,
        reasoning: true,
        thinkingFormat: "openai",
        contextWindow: 1048576,
        maxOutput: 65536,
      });
    }
  });

  it("carries the dated 12-01–12-31 limited-free window on DeepSeek-V4.1-Flash", () => {
    // 保留既有 it 标题以兼容 known-inventory.json 基线。
    // 2026-12-22 国际版截图曾为 12月1日–12月31日；2026-12-31 第九版截图更新为
    // 「12月31日–1月14日，每日赠送免费额度，订阅用户享更高额度」（与 CN 同窗），
    // GLM-5.3-Flash 同步挂同款限免窗（保留原价 0.08x，无 subPriority），到期自动回落。
    for (const [id, rate] of [["deepseek-v4.1-flash", 0.11], ["glm-5.3-flash", 0.08]]) {
      const m = entry.models.find((x) => x.id === id);
      expect(m.rateMultiplier).toBe(rate);
      expect(m.subPriority).toBeUndefined();
      expect(m.promoFreeUntil).toBe("2027-01-15T00:00:00+08:00");
      expect(m.promoFreeNote).toMatch(/每日赠送/);
      expect(m.promoFreeNote).toMatch(/12月31日/);
      expect(m.promoFreeNote).toMatch(/1月14日/);
      expect(isPromoFree(m, Date.parse("2027-01-14T23:59:59+08:00"))).toBe(true);
      expect(isPromoFree(m, Date.parse("2027-01-15T00:00:01+08:00"))).toBe(false);
    }
  });

  it("carries the 3-day limited-free window (12-23–12-26) on Kimi-K3.2-Flash", () => {
    const k32 = entry.models.find((m) => m.id === "kimi-k3.2-flash");
    expect(k32.rateMultiplier).toBe(0.1);
    expect(k32.promoFreeUntil).toBe("2026-12-27T00:00:00+08:00");
    expect(k32.promoFreeNote).toMatch(/12月23日–12月26日/);
    expect(isPromoFree(k32, Date.parse("2026-12-26T23:59:59+08:00"))).toBe(true);
    expect(isPromoFree(k32, Date.parse("2026-12-27T00:00:01+08:00"))).toBe(false);
    // CN 侧截图为正常 0.10x，不带限免窗
    expect(cnEntry.models.find((m) => m.id === "kimi-k3.2-flash").promoFreeUntil).toBeUndefined();
  });

  it("retires Hy3 — the client picker no longer lists it (4th edition)", () => {
    // 「没有的就下掉」口径：这次证据是客户端模型选择器本身（不是积分页——
    // 那种缺席曾被 kimi-k2.7 教训证明不构成下线依据）。现网 11102 与否待复核。
    expect(entry.models.find((m) => m.id === "hy3")).toBeUndefined();
  });

  it("flags the Pro-Only models", () => {
    const proOnly = entry.models.filter((m) => m.proOnly).map((m) => m.id);
    expect(proOnly).toEqual([
      "gpt-6.3-astra",
      "gpt-6.2-astra",
      "gpt-6-astra",
      "gpt-6.2-sol",
      "gpt-6.1-sol",
      "gpt-6-sol",
      "gpt-6.1-terra",
      "gpt-6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.6-luna",
      "grok-4.7",
      "gemini-3.8-flash",
      "gemini-4-hydrogen",
      "gemini-4-argon",
      "kimi-k3.1-pro-highspeed",
    ]);
    // 无徽章模型不得带 proOnly（qwen4-max 为 12-22 新见、无徽章；kimi-k3.1-pro
    // 本轮卡面同样无皇冠 → 12-09 版按整族 Pro Only 记是错的，本版摘掉）。
    for (const id of ["auto", "hy4-preview", "minimax-m4", "deepseek-v4.1-flash", "glm-5.4", "glm-5.3", "glm-5.3-flash", "kimi-k3", "kimi-k3.1-pro", "kimi-k3.2-flash", "qwen4-max", "step-5-preview", "minimax-m3.1-flash"]) {
      expect(entry.models.find((m) => m.id === id).proOnly).toBeUndefined();
    }
  });

  it("gpt-6.1-sol finally has a published multiplier (was blank through 10-08)", () => {
    // 2026-10-08 那批 6.x 行因「积分页无数字、禁推算」而留空；本版客户端
    // 直接给出 1.33 —— 推算禁令解除，但只允许用页面值，仍不许从别的行推导。
    expect(entry.models.find((m) => m.id === "gpt-6.1-sol").rateMultiplier).toBe(1.33);
  });

  it("does not carry ids the client dropped", () => {
    const ids = entry.models.map((model) => model.id);
    for (const retired of [
      "gpt-5.5",
      "gpt-5.4",
      "gpt-5.3-codex",
      "gemini-3.5-flash",
      "glm-5.2",
      "glm-5.1",
      "kimi-k2.6",
      "kimi-k2.7",
      "kimi-k2.8-preview",
      "minimax-m3",
      "space-bunny",
      "glm-5v-turbo",
      "claude-opus-5.5",
      "claude-sonnet-4.6",
      "hy3",
    ]) {
      expect(ids, retired).not.toContain(retired);
    }
  });

  it("records the agent presets as reference data, never as model rows", () => {
    const byId = Object.fromEntries(entry.models.map((model) => [model.id, model]));
    for (const preset of ["fast", "balanced", "primary", "deep", "max"]) {
      expect(byId[preset]).toBeUndefined();
    }
    // `auto` 是真实模型行（自动 0.15x）；预设档只作倍率参考。
    // 2026-12-09 卡面只剩 Fast 0.15 / Max 1.33 两项（自动/均衡/优选不再出现）。
    expect(byId["auto"]).toBeDefined();
    expect(entry.presets.map((p) => p.id)).toEqual(["fast", "max"]);
    expect(Object.fromEntries(entry.presets.map((p) => [p.id, p.rateMultiplier]))).toEqual({ fast: 0.15, max: 1.33 });
  });

  it("treats CN and intl as fully independent catalogs and rate cards", () => {
    // 用户 2026-11-05 两次确认。glm-5.3 本版两侧同步到 0.69 属巧合级别的一致
    // （各自独立调价后暂同值），不构成「必须一致」的依据。
    const cnById = Object.fromEntries(cnEntry.models.map((model) => [model.id, model]));
    expect(entry.models.find((m) => m.id === "glm-5.3").rateMultiplier).toBe(0.69);
    expect(cnById["glm-5.3"].rateMultiplier).toBe(0.69);
    // hy3：2026-11-16 第四版两侧客户端同日撤下（intl 选择器 + CN 选择器均不
    // 再列出）——独立演化原则不变，这次是巧合级同步。
    expect(entry.models.find((m) => m.id === "hy3")).toBeUndefined();
    expect(cnById.hy3).toBeUndefined();
  });
});
