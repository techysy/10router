import { describe, expect, it } from "vitest";
import kimi from "../../open-sse/providers/registry/kimi.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getPricingForModel } from "../../open-sse/providers/pricing.js";

/**
 * 2026-12-29 Kimi 官方目录对齐（platform.kimi.ai/docs/models.md +
 * www.kimi.com/code/docs/en/kimi-code/models.html）：
 *   - 保持 models[0] 为 kimi-k3（连接校验 ping 安全）
 *   - 补齐平台活跃款：kimi-k3.1-pro / kimi-k3.1-pro-highspeed / kimi-k3.2-flash
 *   - 补齐 Kimi Code OAuth 活跃款：k3.2-flash / k3.1-pro / k3.1-pro-highspeed / k3-256k
 *   - 移除无豁免的已弃用 id：kimi-latest
 */
describe("Kimi official catalog alignment (2026-12-29)", () => {
  const ids = kimi.models.map((m) => m.id);

  it("keeps kimi-k3 at models[0] for validation ping safety", () => {
    expect(kimi.models[0].id).toBe("kimi-k3");
  });

  it("includes active platform and Kimi Code model ids", () => {
    for (const id of [
      "kimi-k3",
      "kimi-k3.1-pro",
      "kimi-k3.1-pro-highspeed",
      "kimi-k3.2-flash",
      "k3.2-flash",
      "k3.1-pro",
      "k3.1-pro-highspeed",
      "k3",
      "k3-256k",
    ]) {
      expect(ids, id).toContain(id);
    }
  });

  it("removes deprecated kimi-latest", () => {
    expect(ids).not.toContain("kimi-latest");
  });

  it("resolves capabilities accurately for all K3 series models", () => {
    for (const id of [
      "kimi-k3.1-pro",
      "kimi-k3.1-pro-highspeed",
      "kimi-k3.2-flash",
      "k3.1-pro",
      "k3.1-pro-highspeed",
      "k3.2-flash",
    ]) {
      expect(getCapabilitiesForModel("kimi", id), id).toMatchObject({
        vision: true,
        videoInput: true,
        reasoning: true,
        thinkingFormat: "kimi",
        thinkingCanDisable: false,
        contextWindow: 1048576,
        maxOutput: 131072,
      });
    }

    expect(getCapabilitiesForModel("kimi", "k3-256k")).toMatchObject({
      vision: true,
      reasoning: true,
      thinkingFormat: "kimi",
      thinkingCanDisable: false,
      contextWindow: 262144,
      maxOutput: 131072,
    });
    expect(getCapabilitiesForModel("kimi", "k3-256k").videoInput).toBeFalsy();

    expect(getCapabilitiesForModel("kimi", "kimi-for-coding")).toMatchObject({
      contextWindow: 1048576,
      thinkingCanDisable: false,
    });
  });

  it("resolves official pricing for K3.1 Pro, Highspeed, K3.2 Flash and K3-256K", () => {
    for (const id of ["kimi-k3.1-pro", "k3.1-pro"]) {
      expect(getPricingForModel("kimi", id), id).toMatchObject({
        input: 2.0,
        output: 10.0,
        cached: 0.2,
      });
    }
    for (const id of ["kimi-k3.1-pro-highspeed", "k3.1-pro-highspeed"]) {
      expect(getPricingForModel("kimi", id), id).toMatchObject({
        input: 4.0,
        output: 20.0,
        cached: 0.2,
      });
    }
    for (const id of ["kimi-k3.2-flash", "k3.2-flash"]) {
      expect(getPricingForModel("kimi", id), id).toMatchObject({
        input: 0.3,
        output: 1.2,
        cached: 0.006,
      });
    }
    expect(getPricingForModel("kimi", "k3-256k")).toMatchObject({
      input: 3.0,
      output: 15.0,
      cached: 0.3,
    });
  });
});
