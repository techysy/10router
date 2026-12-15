// 验证发送给 AI 的载荷不包含凭证、账号和对话正文。
import { describe, expect, it } from "vitest";
import { buildOptimizerAiPayload, redactOptimizerText } from "@/lib/optimizer/redaction.js";

describe("optimizer redaction", () => {
  it("递归移除秘密、邮箱、认证头和对话内容", () => {
    const secretMarker = "sk-test-secret-123456789";
    const emailMarker = "private-user@example.com";
    const conversationMarker = "USER: 请把这段秘密对话正文完整保留";
    const text = `Authorization: Bearer abcdef123456\nCookie: session=secret\n${secretMarker} ${emailMarker}\n${conversationMarker}`;
    const redacted = redactOptimizerText(text);
    expect(redacted).not.toContain(secretMarker);
    expect(redacted).not.toContain(emailMarker);
    expect(redacted).not.toContain("abcdef123456");
    expect(redacted).not.toContain("请把这段秘密对话正文完整保留");
  });

  it("AI payload 只保留聚合统计而不保留原始日志行", () => {
    const payload = buildOptimizerAiPayload({
      stats: { totalLines: 10, byCategory: { short_rate_limit: 2 }, rawLine: "USER: sensitive prompt" },
      models: [{ key: "p/m", count: 2, categoryCounts: { short_rate_limit: 2 }, raw: "secret response" }],
      events: [{ key: "p/m", category: "short_rate_limit", status: 429, messageSignature: "rate_limit", rawLine: "Bearer abcdef" }],
      suggestions: [{ type: "pause_model", model: "p/m", reason: "safe reason with email a@b.com", evidenceKeys: ["model:p/m"] }],
    });
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain("sensitive prompt");
    expect(serialized).not.toContain("secret response");
    expect(serialized).not.toContain("Bearer abcdef");
    expect(serialized).not.toContain("a@b.com");
    expect(payload.models[0].key).toBe("p/m");
    expect(payload.eventAggregates[0].category).toBe("short_rate_limit");
  });
});
