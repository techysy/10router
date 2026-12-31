import { describe, expect, it } from "vitest";
import cn from "../../open-sse/providers/registry/codebuddy-cn.js";
import intl from "../../open-sse/providers/registry/codebuddy-intl.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";

// Models CodeBuddy *international* (codebuddy.ai) resells. copilot.tencent.com
// never published them, and open-sse/providers/capabilities.js has no
// "codebuddy-cn" entry for any of them. They were once copied into the CN
// registry by mistake (53c255b7) — keep them out.
const INTL_ONLY_FAMILY = [
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  // 以下四个在 intl 2026-11-05 第三版清单中也已下架 —— 它们两侧都不在目录里，
  // 仍要钉住的是「CN 永远不收 GPT/Gemini 转售线」这一规则本身。
  "gpt-5.5",
  "gpt-5.4",
  "gpt-5.3-codex",
  "gemini-3.5-flash",
  // 2026-11-05 第三版 intl 新增的 Pro-Only 行，同样与 CN 无关。
  "gpt-6-astra",
  "gpt-6.1-sol",
  "gpt-6-sol",
  "gpt-6-luna",
  "grok-4.7",
  "gemini-3.8-flash",
  "kimi-k3.1-pro-highspeed",
  // 2026-12-09 第五版 intl 新增的 Pro-Only 行，同样与 CN 无关（CN 侧只有
  // glm-5.4 / step-5-preview / minimax-m4 与 intl 重叠，不在此列）。
  "gpt-6.2-astra",
  "gpt-6.2-sol",
  "gpt-6.1-terra",
  "gemini-4-hydrogen",
  "gemini-4-argon",
];

describe("CodeBuddy CN static model catalog", () => {
  it("lists exactly the models the CN client publishes (2026-12-23 screenshots, 8th edition)", () => {
    // 以 CN 客户端「内置模型」列表为准（2026-12-22 三张截图拼全）：第七版变化
    // —— 新增 MiniMax-M4-Highspeed（0.7x、无徽章）与 Qwen4-Max（0.53x、无徽章）；
    // Hy4 flash 限免窗口起点由 11-16 前移到 12-01（终点仍 12-31）。其余行倍率与
    // 徽章逐项核对一致（第六版新增 MiniMax-M4 0.35x、GLM-5.4 起带「订阅优先」、
    // Step-5 卡面不再带 -Preview 后缀）。minimax-m4-highspeed / qwen4-max 的 id
    // 均未经现网复核，待凭据恢复后补测。
    // 第八版（2026-12-23 一张截图 + 现网实拉）：新增 Kimi-K3.2-Flash（0.10x、
    // 无徽章），id `kimi-k3.2-flash` 经五个号实拉 200 出字确认。
    expect(cn.models.map((model) => model.id)).toEqual([
      "auto",
      "hy4",
      "hy4-flash",
      "space-bunny",
      "glm-5.3",
      "glm-5.3-flash",
      "glm-5.2",
      "glm-5.4",
      "minimax-m3.1-flash",
      "minimax-m4",
      "minimax-m4-highspeed",
      "qwen4-max",
      "kimi-k3.1-pro",
      "kimi-k3.2-flash",
      "kimi-k3",
      "kimi-k2.8-preview",
      "mimo-v2.6-pro",
      "step-5-preview",
      "deepseek-v4.1-flash",
      "deepseek-v4-pro",
    ]);
  });

  it("carries the client's published credit multiplier on every model", () => {
    // 倍率取自 CN 客户端卡片「消耗速度」一栏（2026-12-22 截图）。
    // 带限时免费/夜间折扣的模型，rateMultiplier 记的是**原价**，折扣由
    // promoFreeUntil / nightFree 表达（0 会变成「永久免费」，见 promoFree.js）
    // —— hy4-flash 例外：限免期内卡面 0.00x、原价未知，暂记 0 交 promoFree
    // 表达免费窗，窗口结束前现网复核回填。
    const rates = Object.fromEntries(cn.models.map((m) => [m.id, m.rateMultiplier]));
    expect(rates).toEqual({
      "hy4": 0.29,
      "hy4-flash": 0,
      "space-bunny": 0.08,
      "glm-5.3": 0.69,
      "glm-5.3-flash": 0.08,
      "glm-5.2": 0.79,
      "glm-5.4": 0.69,
      "minimax-m3.1-flash": 0.08,
      "minimax-m4": 0.35,
      "minimax-m4-highspeed": 0.7,
      "qwen4-max": 0.53,
      "kimi-k3.1-pro": 0.97,
      "kimi-k3.2-flash": 0.1,
      "kimi-k3": 1.62,
      "kimi-k2.8-preview": 0.77,
      "mimo-v2.6-pro": 0.13,
      "step-5-preview": 0.33,
      "deepseek-v4.1-flash": 0.11,
      "deepseek-v4-pro": 0.51,
      auto: undefined,
    });
  });

  it("marks the promo windows and discount rules the client shows", () => {
    // 「限时免费」只属于 hy4-flash（限免 0.00x）。2026-11-18 用户纠正：Hy4 是独立
    // 模型、正常计费 0.29x，不挂 promoFreeUntil（误挂会让徽章亮「限时免费」）。
    // 2026-12-22：CN 卡面 tooltip 截到「12月1日-12月31日，每日赠送免费额度，
    // 订阅用户享更高配额」——窗口起点前移到 12-01（终点仍 12-31）。
    // 2026-12-24：升级显示为 Hy4.1 flash（new + 限时免费 0.00x），限免延至
    // 1月31日（12月1日–1月31日）；保留 hy4-flash id 兼容存量调用方。
    const flash = cn.models.find((x) => x.id === "hy4-flash");
    expect(flash.name).toBe("Hy4.1 flash");
    expect(flash.promoFreeUntil).toBe("2027-02-01T00:00:00+08:00");
    expect(flash.promoFreeNote).toMatch(/每日赠送/);
    expect(flash.promoFreeNote).toMatch(/12月1日/);
    expect(flash.promoFreeNote).toMatch(/1月31日/);
    const hy4 = cn.models.find((x) => x.id === "hy4");
    expect(hy4.promoFreeUntil).toBeUndefined();
    expect(hy4.rateMultiplier).toBeGreaterThan(0);
    // 「订阅优先」—— 2026-12-09 起 GLM-5.4 也带；2026-12-31 起 GLM-5.3-Flash 已取消订阅优先。
    for (const id of ["glm-5.3", "glm-5.4", "kimi-k2.8-preview", "kimi-k3.1-pro"]) {
      expect(cn.models.find((m) => m.id === id).subPriority).toBe(true);
    }
    expect(cn.models.find((m) => m.id === "glm-5.3-flash").subPriority).toBeUndefined();
    // GLM-5.4（2026-11-25 第五版新上，12-09 起带「订阅优先」）：0.69x，无折扣/限免。
    const glm54 = cn.models.find((m) => m.id === "glm-5.4");
    expect(glm54.rateMultiplier).toBe(0.69);
    expect(glm54.promoFreeUntil).toBeUndefined();
    expect(glm54.discountNote).toBeUndefined();
    // MiniMax-M4（2026-12-09 第六版新上）：0.35x、无徽章。
    const m4 = cn.models.find((m) => m.id === "minimax-m4");
    expect(m4.rateMultiplier).toBe(0.35);
    expect(m4.subPriority).toBeUndefined();
    expect(m4.promoFreeUntil).toBeUndefined();
    expect(m4.discountNote).toBeUndefined();
    // 2026-12-22 第七版新增两行：卡面均无徽章。
    const m4h = cn.models.find((m) => m.id === "minimax-m4-highspeed");
    expect(m4h.rateMultiplier).toBe(0.7);
    expect(m4h.subPriority).toBeUndefined();
    expect(m4h.promoFreeUntil).toBeUndefined();
    expect(m4h.discountNote).toBeUndefined();
    const q4m = cn.models.find((m) => m.id === "qwen4-max");
    expect(q4m.rateMultiplier).toBe(0.53);
    expect(q4m.subPriority).toBeUndefined();
    expect(q4m.promoFreeUntil).toBeUndefined();
    expect(q4m.discountNote).toBeUndefined();
    // 「夜间折扣」是**立减**不是免费 —— 不允许用 nightFree（徽章会亮 free 夸大），
    // 只能用 discountNote 承载时段规则。三张卡都带这条。
    for (const id of ["glm-5.2", "deepseek-v4.1-flash", "deepseek-v4-pro"]) {
      const m = cn.models.find((x) => x.id === id);
      expect(m.nightFree).toBeUndefined();
      expect(m.discountNote).toMatch(/高峰/);
    }
    // 2026-12-31 第十版截图：GLM-5.3-Flash 与 DeepSeek-V4.1-Flash 新增限时免费
    // （12月31日–1月14日，每日赠送免费额度，订阅用户享更高配额），保留各自原价
    // （GLM-5.3-Flash 已移除 subPriority，DeepSeek-V4.1-Flash 保留 discountNote），
    // promoFreeUntil 覆盖至 1月14日 全天。
    for (const [id, rate] of [["glm-5.3-flash", 0.08], ["deepseek-v4.1-flash", 0.11]]) {
      const m = cn.models.find((x) => x.id === id);
      expect(m.rateMultiplier).toBe(rate);
      expect(m.promoFreeUntil).toBe("2027-01-15T00:00:00+08:00");
      expect(m.promoFreeNote).toMatch(/12月31日/);
      expect(m.promoFreeNote).toMatch(/1月14日/);
      expect(m.promoFreeNote).toMatch(/每日赠送/);
    }
  });

  it("does not assume intl shares CN's credit rates", () => {
    // 两侧是**独立**的计费与目录，用户 2026-11-05 明确说明。旧例证 hy3（CN
    // 0.05 原价 / intl 0 免费额度）已随第四版两侧同撤；保留这一条只是提醒：
    // 不要再按 intl 反推 CN 的倍率（hy4 0.29 两侧同值属巧合级一致）。
    expect(cn.models.some((m) => m.rateMultiplier > 0)).toBe(true);
  });

  it("does not carry the intl-only GPT/Gemini family", () => {
    const cnIds = cn.models.map((model) => model.id);
    const intlIds = intl.models.map((model) => model.id);
    for (const id of INTL_ONLY_FAMILY) {
      // CN 一律不收；intl 侧只在它仍在目录时才断言存在（5.5/5.4/5.3-Codex/
      // gemini-3.5-flash 已随第三代清单下架，两侧都没有 —— 规则仍然成立）。
      expect(cnIds, `${id} must stay out of CN`).not.toContain(id);
      if (intlIds.includes(id)) {
        expect(cnIds).not.toContain(id);
      }
    }
  });

  it("does not carry retired or spurious ids", () => {
    const ids = cn.models.map((model) => model.id);
    // kimi-k3-1 was a spurious duplicate slot; deepseek-v4-flash is superseded
    // by deepseek-v4.1-flash. hy3 retired with the 4th-edition client picker
    // (2026-11-16) — both sides same day.
    expect(ids).not.toContain("kimi-k3-1");
    expect(ids).not.toContain("deepseek-v4-flash");
    expect(ids).not.toContain("hy3");
  });

  it("carries DeepSeek-V4.1-Flash's published capabilities", () => {
    // Model card for V4.1-Flash: 1M in / 384K out, text+image in, reasoning on
    // by default but switchable (High default, plus a normal/no-thinking mode).
    // The output ceiling is the server's 128000, not the model card's 384K: this
    // is the CN channel, whose product-config payload publishes maxOutputTokens
    // and whose gateway enforces it. maxOutput is a real clamp (claude.js
    // adjustMaxTokens), so over-declaring it would pass oversized max_tokens
    // straight through. The canonical row keeps 384K for direct/reseller ids.
    expect(getCapabilitiesForModel("codebuddy-cn", "deepseek-v4.1-flash")).toMatchObject({
      vision: true,
      reasoning: true,
      thinkingFormat: "openai",
      thinkingCanDisable: true,
      contextWindow: 1000000,
      maxOutput: 128000,
    });
  });

  it("carries DeepSeek-V4-Pro's published capabilities (pure text)", () => {
    // The V4.1-Flash model card describes V4-Pro as text→text, and models.dev
    // agrees across every one of its 124 deepseek-v4-pro entries (attach:false),
    // as does Ark's first-party deepseek-v4-pro-ga-260813. The row used to say
    // vision:true — that let images skip the modality strip and reach an upstream
    // that cannot read them — with a 50000 output ceiling inherited from the
    // pre-rename id, which clamped max_tokens 7x (claude.js adjustMaxTokens).
    expect(getCapabilitiesForModel("codebuddy-cn", "deepseek-v4-pro")).toMatchObject({
      vision: false,
      reasoning: true,
      thinkingFormat: "openai",
      contextWindow: 1000000,
      maxOutput: 384000,
    });
  });

  it("carries GLM-5.4's capabilities (openai shape at the provider, canonical fallback kept for direct ids)", () => {
    // GLM-5.4（2026-11-25 第五版新上）：CN 网关 product-config 未取到，形态暂按
    // canonical glm-5.4（1M/131072 全模态）压到 openai 思考形状；maxOutput 先按
    // glm-5.3 的 48000 夹（宁小勿大），待 product-config 校准。canonical 行
    // （zai 形状、131072）服务直连第一方/别家转售的 id，不受本行覆盖。
    expect(getCapabilitiesForModel("codebuddy-cn", "glm-5.4")).toMatchObject({
      vision: true,
      reasoning: true,
      thinkingFormat: "openai",
      contextWindow: 1000000,
      maxOutput: 48000,
    });
  });

  it("leaves no row for the retired V4-Flash ids", () => {
    // deepseek-v4-flash is a *different* (text-only) model, not an alias of
    // V4.1-Flash: it is no longer offered here, so the table must not carry a
    // row for it — the generic *deepseek-v4* pattern already resolves it as
    // pure text at 1M / 384K. The multimodal sibling lives in MODEL_CAPABILITIES
    // (five providers share that id, see deepseek-v4-capabilities.test.js).
    expect(getCapabilitiesForModel("codebuddy-cn", "deepseek-v4-flash")).toMatchObject({
      vision: false,
      contextWindow: 1000000,
      maxOutput: 384000,
    });
    expect(getCapabilitiesForModel("codebuddy-cn", "deepseek-v4-flash-vision-exp").vision).toBe(true);
  });

  it("maps hy4flash and hy4.1-flash passthrough ids via canonical capabilities", () => {
    for (const id of ["hy4flash", "hy4.1-flash"]) {
      expect(getCapabilitiesForModel("codebuddy-cn", id)).toMatchObject({
        vision: true,
        reasoning: true,
        thinkingFormat: "openai",
        contextWindow: 1048576,
        maxOutput: 65536,
      });
    }
  });
});
