import { describe, expect, it } from "vitest";
import cn from "../../open-sse/providers/registry/codebuddy-cn.js";
import intl from "../../open-sse/providers/registry/codebuddy-intl.js";
import qwc from "../../open-sse/providers/registry/qwenwork-cn.js";
import ocg from "../../open-sse/providers/registry/opencode-go.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getPricingForModel } from "../../open-sse/providers/pricing.js";

/**
 * Kimi K3.2 Flash（2026-12-22 官方发布）登记落地。
 *
 * 官方形态（platform.moonshot.ai/docs/guide/kimi-k3-2-flash-quickstart）：
 *   id `kimi-k3.2-flash`、Kimi 首个 Flash 模型、1M 上下文、原生图片+视频输入、
 *   always-on reasoning（effort low/high/max）、工具调用。
 *   价格表：输入 $0.30 / 输出 $1.20 / 缓存命中 $0.006 / 5m 写 $0.30（每 MTok）。
 *   ⚠️ 官方 API 平台**尚未开放**（文档原文：isn't available on the Kimi API
 *   Platform yet — contact sales），只有转售渠道在供。
 *
 * 现网实拉复核（2026-12-23，NAS 真实凭据，令牌不出机）：
 *   · codebuddy-cn   —— 五个号 `kimi-k3.2-flash` 全部 200 出字
 *   · codebuddy-intl —— 两个可用号 200 出字（另三个号 11140 是账号级，对照模型同红）
 *   · qwenwork-cn    —— live 目录 chat-modes 下发独立一行
 *   · opencode-go    —— 公开目录 /zen/go/v1/models 有该条目
 *   错拼写（kimi-k3.2 / kimi-k3-2-flash / Kimi-K3.2-Flash / kimi-k3.2-pro /
 *   kimi-k3.2-flash-highspeed）在 CodeBuddy 两侧一律 11102。
 */

const ID = "kimi-k3.2-flash";

describe("Kimi K3.2 Flash registration", () => {
  it("registers the model on every channel confirmed live", () => {
    expect(cn.models.find((m) => m.id === ID)).toMatchObject({
      name: "Kimi-K3.2-Flash",
      rateMultiplier: 0.1,
    });
    expect(intl.models.find((m) => m.id === ID)).toMatchObject({
      name: "Kimi-K3.2-Flash",
      rateMultiplier: 0.1,
    });
    expect(qwc.models.find((m) => m.id === ID)).toMatchObject({
      name: "Kimi-K3.2-Flash",
      rateMultiplier: 0.35,
    });
    expect(ocg.models.find((m) => m.id === ID)).toMatchObject({
      name: "Kimi K3.2 Flash",
      supportedFormats: ["openai"],
    });
  });

  it("does not invent Pro / Highspeed variants (they answered 11102 upstream)", () => {
    for (const entry of [cn, intl, qwc, ocg]) {
      const ids = entry.models.map((m) => m.id);
      expect(ids).not.toContain("kimi-k3.2-pro");
      expect(ids).not.toContain("kimi-k3.2-flash-highspeed");
      expect(ids).not.toContain("kimi-k3.2");
    }
  });

  it("keeps the CodeBuddy card multiplier (0.10x) apart from the QwenWork one (0.35x)", () => {
    // 两个是不同渠道各自的积分倍率，不要互相外推，也不要与 token 单价混谈。
    expect(cn.models.find((m) => m.id === ID).rateMultiplier).toBe(0.1);
    expect(intl.models.find((m) => m.id === ID).rateMultiplier).toBe(0.1);
    expect(qwc.models.find((m) => m.id === ID).rateMultiplier).toBe(0.35);
  });

  it("carries the canonical 1M / multimodal / always-on-reasoning shape", () => {
    // canonical 行服务直连与转售渠道（opencode-go / qwenwork-cn / 未来的平台版）。
    expect(getCapabilitiesForModel("opencode-go", ID)).toMatchObject({
      vision: true,
      videoInput: true,
      reasoning: true,
      thinkingFormat: "kimi",
      thinkingCanDisable: false,
      contextWindow: 1048576,
    });
    // CodeBuddy 网关把思考压成 openai 形状（transport 写死 openai），窗口按
    // 客户端卡片的 1M 声明，输出上限取同族 kimi-k3 档（product-config 未取到）。
    expect(getCapabilitiesForModel("codebuddy-cn", ID)).toMatchObject({
      vision: true,
      reasoning: true,
      thinkingFormat: "openai",
      thinkingCanDisable: false,
      contextWindow: 1000000,
      maxOutput: 32000,
    });
    expect(getCapabilitiesForModel("codebuddy-intl", ID)).toMatchObject({
      vision: true,
      reasoning: true,
      thinkingFormat: "openai",
      thinkingCanDisable: false,
      contextWindow: 1000000,
      maxOutput: 32000,
    });
  });

  it("prices the model at the official Moonshot rates, not the K3 pattern rate", () => {
    // 官方价（platform.moonshot.ai/docs/pricing/chat 的 K3 系列价格表）：
    // $0.30 / $1.20 / 缓存命中 $0.006 / 5m 写 $0.30 每 MTok。
    // ⚠️ 通配行 `kimi-k3*` 会给 $3.00/$15.00（K3 本体的价）——高 10 倍，必须
    // 有精确行兜住，否则用量成本统计全错。
    expect(getPricingForModel("opencode-go", ID)).toMatchObject({
      input: 0.30,
      output: 1.20,
      cached: 0.006,
      reasoning: 1.20,
      cache_creation: 0.30,
    });
    // K3 本体与 K3.1-Pro 的既有价不能被这行带偏。
    expect(getPricingForModel("opencode-go", "kimi-k3")).toMatchObject({ input: 3.0, output: 15.0 });
    expect(getPricingForModel("opencode-go", "kimi-k3.1-pro")).toMatchObject({ input: 2.0, output: 10.0 });
  });
});
