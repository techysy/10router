import { describe, expect, it } from "vitest";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { MODEL_PRICING, getPricingForModel } from "../../open-sse/providers/pricing.js";
import { PROVIDER_MODELS, getModelSupportedFormats, getModelTargetFormat } from "../../open-sse/config/providerModels.js";
import minimax from "../../open-sse/providers/registry/minimax.js";
import minimaxCn from "../../open-sse/providers/registry/minimax-cn.js";
import minimaxCode from "../../open-sse/providers/registry/minimax-code.js";
import minimaxCodeGlobal from "../../open-sse/providers/registry/minimax-code-global.js";
import minimaxFree from "../../open-sse/providers/registry/minimax-free.js";
import opencodeGo from "../../open-sse/providers/registry/opencode-go.js";
import crowllm from "../../open-sse/providers/registry/crowllm.js";

/**
 * MiniMax M4（2026-12-03 发布）登记（2026-12-09，用户口径「先补已确认的 7 家」）。
 *
 * 上游依据：
 *   - 官方文档 platform.minimax.io/docs/guides/text-generation：「Use the model ID
 *     MiniMax-M4 in API requests」，1M 上下文；同页写明 M4 同时上线 MiniMax API、M Plan、
 *     MiniMax Code（→ 官方 5 条线）。
 *   - opencode-go 公开目录 /zen/go/v1/models 实拉含 `minimax-m4`，条目自报
 *     api = chat-completions + messages。
 *   - crowllm 公开目录 /v1/models 实拉含 `minimax-m4`（付费，model_ratio 0.4）。
 *
 * 钉住三件事：
 *   1. 七家都登记了 M4，且各线首位模型不变（`getDefaultModel` 取 models[0] 当连接校验的
 *      ping 模型，M4 不占首位）；
 *   2. 任何 M4 拼写都命中 1M / 262144 / 多模态 / 不可关思考，不得落到 `*minimax*` 兜底
 *      （vision:false、200K、131072——静默掉档，与 issue #71 同类）；
 *   3. 价格落到官方 $0.80 / $3.10 / 缓存读 $0.05，不得落到 `minimax-*` 通配价 0.50 / 2.00。
 */

const OFFICIAL = [
  ["minimax", minimax],
  ["minimax-cn", minimaxCn],
  ["minimax-code", minimaxCode],
  ["minimax-code-global", minimaxCodeGlobal],
  ["minimax-free", minimaxFree],
];

const M4_CAPS = {
  vision: true,
  videoInput: true,
  reasoning: true,
  thinkingFormat: "minimax",
  thinkingCanDisable: false,
  contextWindow: 1000000,
  maxOutput: 262144,
};

describe("MiniMax M4 登记", () => {
  it("官方 5 条线都登记了 MiniMax-M4", () => {
    for (const [name, entry] of OFFICIAL) {
      const row = entry.models.find((m) => m.id === "MiniMax-M4");
      expect(row, name).toBeDefined();
      expect(row.name, name).toBe("MiniMax M4");
    }
  });

  it("API key 双线的 M4 走 claude 直连，与 M3 / M3.1-Flash 一致", () => {
    for (const [name, entry] of [["minimax", minimax], ["minimax-cn", minimaxCn]]) {
      expect(entry.models.find((m) => m.id === "MiniMax-M4").targetFormat, name).toBe("claude");
    }
    expect(getModelTargetFormat("minimax", "MiniMax-M4")).toBe("claude");
    expect(getModelTargetFormat("minimax-cn", "MiniMax-M4")).toBe("claude");
  });

  it("M4 不占各线首位（连接校验 ping 仍用 M3.1-Flash）", () => {
    for (const [name, entry] of OFFICIAL) {
      expect(entry.models[0].id, name).toBe("MiniMax-M3.1-Flash");
    }
  });

  it("opencode-go 登记小写 minimax-m4，端点与 MiniMax 家族一致", () => {
    const row = opencodeGo.models.find((m) => m.id === "minimax-m4");
    expect(row).toBeDefined();
    expect(row.name).toBe("MiniMax M4");
    expect(getModelSupportedFormats("opencode-go", "minimax-m4")).toEqual(["openai", "claude"]);
  });

  it("crowllm 锚定付费 minimax-m4；-thinking 变体不锚定（仍走透传）", () => {
    const ids = crowllm.models.map((m) => m.id);
    expect(ids).toContain("minimax-m4");
    expect(ids).not.toContain("minimax-m4-thinking");
  });

  it("七家都能从 PROVIDER_MODELS 看到 M4", () => {
    for (const [alias, id] of [
      ["minimax", "MiniMax-M4"],
      ["minimax-cn", "MiniMax-M4"],
      ["mcode", "MiniMax-M4"],
      ["minimax-code-global", "MiniMax-M4"],
      ["minimax-free", "MiniMax-M4"],
      ["opencode-go", "minimax-m4"],
      ["crowllm", "minimax-m4"],
    ]) {
      expect((PROVIDER_MODELS[alias] || []).some((m) => m.id === id), `${alias}/${id}`).toBe(true);
    }
  });
});

describe("MiniMax M4 能力", () => {
  it("官方拼写命中精确能力行（1M / 262144 / 多模态 / 不可关思考）", () => {
    for (const [name] of OFFICIAL) {
      expect(getCapabilitiesForModel(name, "MiniMax-M4"), name).toMatchObject(M4_CAPS);
    }
  });

  it("小写 / 命名空间 / -thinking 拼写都不落 *minimax* 兜底", () => {
    for (const [provider, id] of [
      ["opencode-go", "minimax-m4"],
      ["crowllm", "minimax-m4"],
      ["crowllm", "minimax-m4-thinking"],
      ["tokenrouter", "minimax/minimax-m4"],
      ["modelscope", "MiniMax/MiniMax-M4"],
      ["nvidia", "minimaxai/minimax-m4"],
    ]) {
      const caps = getCapabilitiesForModel(provider, id);
      expect(caps, `${provider}/${id}`).toMatchObject(M4_CAPS);
      expect(caps.contextWindow, `${provider}/${id}`).not.toBe(200000);
      expect(caps.maxOutput, `${provider}/${id}`).not.toBe(131072);
    }
  });

  it("不回归 M3 / M3.1-Flash 的既有能力行", () => {
    expect(getCapabilitiesForModel("minimax", "MiniMax-M3")).toMatchObject({ thinkingCanDisable: true, contextWindow: 1000000, maxOutput: 131072 });
    expect(getCapabilitiesForModel("minimax", "MiniMax-M3.1-Flash")).toMatchObject({ thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 512000 });
  });
});

describe("MiniMax M4 价格", () => {
  it("MODEL_PRICING 两种拼写都是官方价 $0.80 / $3.10 / 缓存读 $0.05", () => {
    for (const id of ["MiniMax-M4", "minimax-m4"]) {
      expect(MODEL_PRICING[id], id).toMatchObject({ input: 0.80, output: 3.10, cached: 0.05 });
    }
  });

  it("各线解析到官方价，不落 minimax-* 通配价 0.50 / 2.00", () => {
    for (const [provider, id] of [
      ["minimax", "MiniMax-M4"],
      ["minimax-cn", "MiniMax-M4"],
      ["minimax-code", "MiniMax-M4"],
      ["minimax-code-global", "MiniMax-M4"],
      ["minimax-free", "MiniMax-M4"],
      ["opencode-go", "minimax-m4"],
      ["crowllm", "minimax-m4"],
      ["tokenrouter", "minimax/minimax-m4"],
    ]) {
      const pricing = getPricingForModel(provider, id);
      expect(pricing, `${provider}/${id}`).toMatchObject({ input: 0.80, output: 3.10, cached: 0.05 });
    }
  });

  it("官方未公布 reasoning / cache_creation：不写，缺省回落 output / input", () => {
    const pricing = MODEL_PRICING["MiniMax-M4"];
    expect(pricing.reasoning).toBeUndefined();
    expect(pricing.cache_creation).toBeUndefined();
  });
});
