// P1-10：自动分类器补 transport / server_error，模板未覆盖时也能写冷却。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { autoClassifyError } from "../../open-sse/services/errorSignature.js";
import { evaluateRoutingError } from "../../open-sse/services/errorRouter.js";
import { clearProviderRateLimit } from "../../open-sse/services/modelRateLimitCooldown.js";

beforeEach(() => {
  clearProviderRateLimit("all");
  vi.spyOn(console, "log").mockImplementation(() => {});
});

// 无规则运行时：只走自动分类兜底。
const RUNTIME = { enabled: true, rules: [], cooldownConfigs: {} };

describe("自动分类 transport / server_error", () => {
  it("ECONNRESET / socket hang up / ETIMEDOUT 归类为 transport", () => {
    expect(autoClassifyError({ status: 502, errorText: "read ECONNRESET" })?.category).toBe("transport");
    expect(autoClassifyError({ status: 502, errorText: "socket hang up" })?.category).toBe("transport");
    expect(autoClassifyError({ status: 504, errorText: "connect ETIMEDOUT" })?.category).toBe("transport");
    expect(autoClassifyError({ status: 502, errorText: "connect ECONNREFUSED" })?.category).toBe("transport");
  });

  it("其余 5xx 归类为 server_error", () => {
    expect(autoClassifyError({ status: 500, errorText: "internal server error" })?.category).toBe("server_error");
    expect(autoClassifyError({ status: 503, errorText: "service unavailable" })?.category).toBe("server_error");
  });

  it("模板未覆盖时 evaluateRoutingError 仍写 transport 冷却", () => {
    const result = evaluateRoutingError({
      provider: "p", model: "p/a", status: 502, rawText: "socket hang up", nowMs: 1_000_000,
    }, RUNTIME);
    expect(result.matched).toBe(false);
    expect(result.decision.category).toBe("transport");
    expect(result.decision.cooldownMs).toBe(15_000);
    expect(result.cooldown?.lastCategory).toBe("transport");
  });

  it("模板未覆盖时 evaluateRoutingError 仍写 server_error 冷却", () => {
    const result = evaluateRoutingError({
      provider: "p", model: "p/a", status: 500, rawText: "internal server error", nowMs: 1_000_000,
    }, RUNTIME);
    expect(result.decision.category).toBe("server_error");
    expect(result.decision.cooldownMs).toBe(15_000);
    expect(result.cooldown?.lastCategory).toBe("server_error");
  });
});
