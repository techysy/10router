// P1-12：规则引擎模块只加载一次，高频错误下复用同一个 Promise。
import { describe, expect, it } from "vitest";
import { _getRuleEngineModulePromise } from "@/sse/services/optimizerRuntime.js";

describe("ruleEngine 预加载", () => {
  it("重复调用返回同一个 Promise，模块只解析一次", async () => {
    const first = _getRuleEngineModulePromise();
    const second = _getRuleEngineModulePromise();
    // 同一个 Promise 实例，不再每次 onResult 都创建新的。
    expect(first).toBe(second);
    const mod = await first;
    expect(typeof mod.handleRuleEngineOutcome).toBe("function");
    // 解析完成后仍复用同一个 Promise。
    expect(_getRuleEngineModulePromise()).toBe(first);
  });
});
