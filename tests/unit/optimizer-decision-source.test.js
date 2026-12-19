// P1-2 / P1-11：decision.source 显式化；failed_open 不入未知队列、不触发 AI 解析。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const NOW = 1_800_000_000_000;
let tempDir;
let originalDataDir;

beforeEach(async () => {
  originalDataDir = process.env.DATA_DIR;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-decision-source-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  const { clearProviderRateLimit } = await import("open-sse/services/modelRateLimitCooldown.js");
  clearProviderRateLimit("all");
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  try { await global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

// 构造命中指定类别的规则运行时。
function runtimeFor(category, status) {
  return {
    enabled: true,
    rules: [{ ruleId: `r-${category}`, provider: "p", category, action: "cooldown", matchJson: { status: [status] } }],
    cooldownConfigs: {},
  };
}

// 不变式：result.source 始终有值；decision 非空时与 decision.source 一致；
// decision 为空时只能是 none / failed_open。
function expectSourceInvariant(result) {
  expect(typeof result.source).toBe("string");
  expect(result.source.length).toBeGreaterThan(0);
  if (result.decision) {
    expect(result.source).toBe(result.decision.source);
  } else {
    expect(["none", "failed_open"]).toContain(result.source);
  }
}

describe("decision.source", () => {
  it("规则命中为 rule，自动分类为 auto，未命中为 none", async () => {
    const { evaluateRoutingError } = await import("open-sse/services/errorRouter.js");
    // 规则命中。
    const ruleHit = evaluateRoutingError({
      provider: "p", model: "p/a", status: 429, rawText: "busy", nowMs: NOW,
    }, runtimeFor("short_rate_limit", 429));
    expect(ruleHit.matched).toBe(true);
    expect(ruleHit.decision.source).toBe("rule");
    expect(ruleHit.source).toBe("rule");
    expectSourceInvariant(ruleHit);
    // 规则未命中、自动分类兜底。
    const auto = evaluateRoutingError({
      provider: "p", model: "p/a", status: 502, rawText: "socket hang up", nowMs: NOW,
    }, { enabled: true, rules: [], cooldownConfigs: {} });
    expect(auto.matched).toBe(false);
    expect(auto.decision.source).toBe("auto");
    expect(auto.source).toBe("auto");
    expect(auto.decision.autoClassified).toBe(true);
    expectSourceInvariant(auto);
    // 两者都未命中：决策为空，来源 none。
    const none = evaluateRoutingError({
      provider: "p", model: "p/a", status: 400, rawText: "invalid request", nowMs: NOW,
    }, { enabled: true, rules: [], cooldownConfigs: {} });
    expect(none.decision).toBeNull();
    expect(none.source).toBe("none");
    expectSourceInvariant(none);
  });

  it("引擎异常时回调 result.source 为 failed_open", async () => {
    const { evaluateRoutingError } = await import("open-sse/services/errorRouter.js");
    const onResult = vi.fn();
    const runtime = { enabled: true, cooldownConfigs: {}, onResult, get rules() { throw new Error("boom"); } };
    const result = evaluateRoutingError({
      provider: "p", model: "p/a", status: 500, rawText: "server error", nowMs: NOW,
    }, runtime);
    expect(result).toBeNull();
    expect(onResult).toHaveBeenCalledTimes(1);
    const failed = onResult.mock.calls[0][0].result;
    expect(failed.source).toBe("failed_open");
    expectSourceInvariant(failed);
  });
});
