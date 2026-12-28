import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import REGISTRY from "../../open-sse/providers/registry/index.js";
import { resolveProviderAlias } from "open-sse/services/model.js";
import { getPricingForModel } from "../../src/shared/constants/pricing.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * River AI 供应商注册（2026-10 联调）：apikey 按量计费 + OpenAI 兼容双端点。
 * 事实源：docs.river.ai/guides/inference(-models) + /v1/models 实测——模型 id 是
 * 命名空间全名（org/Model），上下文/输出上限与官方价目表一致，钉死防漂移。
 */
describe("river provider registration", () => {
  const river = REGISTRY.find((p) => p.id === "river");

  it("is registered as an apikey provider with dual OpenAI-compatible endpoints", () => {
    expect(river).toBeTruthy();
    expect(river.category).toBe("apikey");
    expect(river.transport.baseUrl).toBe("https://api.river.ai/v1/chat/completions");
    expect(river.transport.validateUrl).toBe("https://api.river.ai/v1/models");
    const formats = (river.transports || []).map((t) => t.format).sort();
    expect(formats).toEqual(["openai", "responses"]);
    for (const t of river.transports) {
      expect(t.baseUrl).toMatch(/^https:\/\/api\.river\.ai\/v1\//);
      expect(t.auth.scheme).toBe("bearer");
    }
  });

  it("publishes the public inference catalog with official context/output ceilings", () => {
    const byId = Object.fromEntries((river.models || []).map((m) => [m.id, m]));
    expect(Object.keys(byId).sort()).toEqual([
      "GLM-5.3",
      "Qwen/Qwen3.8-27B-FP8",
      "deepseek-ai/DeepSeek-V4.1-Flash",
      "deepseek-ai/DeepSeek-V4.1-Flash-1017",
      "deepseek-ai/DeepSeek-V4.1-Flash-1214",
      "moonshotai/Kimi-K3",
      "moonshotai/Kimi-K3.1-Pro",
      "nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-NVFP4",
      "zai-org/GLM-5.3-Flash",
      "zai-org/GLM-5.4",
    ]);
    // models[0] stays on the previously verified ping model.
    expect(river.models[0].id).toBe("deepseek-ai/DeepSeek-V4.1-Flash");
    expect(byId["deepseek-ai/DeepSeek-V4.1-Flash"]).toMatchObject({ contextWindow: 1048576, maxOutput: 393216 });
    expect(byId["zai-org/GLM-5.3-Flash"]).toMatchObject({ contextWindow: 1048576, maxOutput: 131072 });
    expect(byId["zai-org/GLM-5.4"]).toMatchObject({ contextWindow: 262144, maxOutput: 131072 });
    expect(byId["moonshotai/Kimi-K3.1-Pro"]).toMatchObject({ contextWindow: 1048576, maxOutput: 1048575 });
    expect(byId["Qwen/Qwen3.8-27B-FP8"]).toMatchObject({ contextWindow: 262144, maxOutput: 262143 });
    expect(byId["nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-NVFP4"]).toMatchObject({ contextWindow: 1048576, maxOutput: 1048575 });
  });

  it("resolves rv / river spellings and carries official USD pricing", () => {
    expect(resolveProviderAlias("river")).toBe("river");
    expect(resolveProviderAlias("rv")).toBe("river");
    // console.river.ai/api/public/pricing：USD per 1M tokens，推理按输出计费
    expect(getPricingForModel("river", "deepseek-ai/DeepSeek-V4.1-Flash")).toMatchObject({
      input: 0.12, output: 0.48, cached: 0.0024,
    });
    expect(getPricingForModel("river", "zai-org/GLM-5.3-Flash")).toMatchObject({
      input: 0.12, output: 0.40, cached: 0.024,
    });
    expect(getPricingForModel("river", "GLM-5.3")).toMatchObject({
      input: 1.12, output: 3.52, cached: 0.13,
    });
    expect(getPricingForModel("river", "zai-org/GLM-5.4")).toMatchObject({
      input: 1.12, output: 3.52, cached: 0.208,
    });
    expect(getPricingForModel("river", "moonshotai/Kimi-K3.1-Pro")).toMatchObject({
      input: 2.0, output: 10.0, cached: 0.2,
    });
    expect(getPricingForModel("river", "moonshotai/Kimi-K3")).toMatchObject({
      input: 3.0, output: 15.0, cached: 0.3,
    });
    expect(getPricingForModel("river", "nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-NVFP4")).toMatchObject({
      input: 0.15, output: 0.45, cached: 0.02,
    });
    expect(getPricingForModel("river", "Qwen/Qwen3.8-27B-FP8")).toMatchObject({
      input: 0.1, output: 2.0, cached: 0.02,
    });
  });

  it("ships the 128×128 RGBA brand tile", () => {
    const icon = path.join(root, "public", "providers", "river.png");
    expect(fs.existsSync(icon)).toBe(true);
    const buf = fs.readFileSync(icon);
    expect(buf.readUInt32BE(16)).toBe(128);
    expect(buf[25]).toBe(6);
  });
});
