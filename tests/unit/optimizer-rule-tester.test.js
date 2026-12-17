import { describe, it, expect } from "vitest";
import { normalizeDraftRule } from "../../src/lib/optimizer/ruleDraft.js";
import { POST as testRulePost } from "../../src/app/api/optimizer/rules/test/route.js";
import { POST as replayRulePost } from "../../src/app/api/optimizer/rules/replay/route.js";

// 最小 Request 替身：只需要 json()。
function fakeRequest(payload) {
  // 返回带 json 方法的对象。
  return { json: async () => payload };
}

describe("optimizer rule draft + tester + replay", () => {
  it("normalizeDraftRule 拒绝裸正则与空匹配条件", () => {
    // 含 bodyRegex 必须被拒绝。
    const withRegex = normalizeDraftRule({ provider: "loomy", category: "server_error", action: "avoid", match: { bodyRegex: "foo", status: [500] } });
    expect(withRegex.ok).toBe(false);
    expect(withRegex.errors).toContain("body_regex_forbidden");
    // 空条件必须被拒绝。
    const empty = normalizeDraftRule({ provider: "loomy", category: "server_error", action: "avoid", match: {} });
    expect(empty.ok).toBe(false);
    expect(empty.errors).toContain("match_condition_required");
  });

  it("normalizeDraftRule 规范化合法草稿", () => {
    // 合法草稿。
    const result = normalizeDraftRule({ provider: "loomy", category: "server_error", action: "avoid", match: { status: ["500"], bodyContains: [" internal "] } });
    expect(result.ok).toBe(true);
    expect(result.rule.match).toEqual({ status: [500], bodyContains: ["internal"], bodyNotContains: [], headerContains: [] });
    expect(result.rule.confidence).toBe(1);
  });

  it("单行测试器：命中草稿规则并返回决策", async () => {
    // 构造请求。
    const response = await testRulePost(fakeRequest({
      rule: { provider: "loomy", category: "server_error", action: "avoid", match: { status: [500], bodyContains: ["internal error"] } },
      event: { provider: "loomy", status: 500, body: "Internal Error: upstream overloaded" },
    }));
    const data = await response.json();
    expect(response.status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.matched).toBe(true);
    expect(data.decision.action).toBe("avoid");
    expect(data.signature).toContain("loomy|500|");
  });

  it("单行测试器：未命中时返回 matched=false", async () => {
    // 构造不匹配事件。
    const response = await testRulePost(fakeRequest({
      rule: { provider: "loomy", category: "server_error", action: "avoid", match: { status: [500], bodyContains: ["internal error"] } },
      event: { provider: "loomy", status: 429, body: "rate limited" },
    }));
    const data = await response.json();
    expect(response.status).toBe(200);
    expect(data.matched).toBe(false);
    expect(data.decision).toBeNull();
  });

  it("单行测试器：缺少 event 时 400", async () => {
    // 缺 event。
    const response = await testRulePost(fakeRequest({ rule: { provider: "loomy", category: "server_error", action: "avoid", match: { status: [500] } } }));
    expect(response.status).toBe(400);
  });

  it("批量回放：非法时间范围返回 400", async () => {
    // 非法 hours。
    const response = await replayRulePost(fakeRequest({
      rule: { provider: "loomy", category: "server_error", action: "avoid", match: { status: [500] } },
      hours: 99,
    }));
    expect(response.status).toBe(400);
  });
});
