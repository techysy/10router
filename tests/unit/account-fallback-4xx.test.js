// Regression: an unmatched 4xx is a REQUEST-scoped failure (context overflow,
// malformed body, unsupported parameter) — it says nothing about the credential.
// Cooling the account down for it removes a healthy connection from rotation, and
// with a single connection every later request in the window is answered with a
// copy of that first error ("all 1 accounts locked for <model> | lastError=[400]"),
// which hides the real cause and makes unrelated sessions look like they hit the
// same limit.
//
// Account-scoped statuses keep their rules (401/402/403/404/429), and the text
// rules still win when the body carries rate-limit / quota / capacity wording.
import { describe, expect, it } from "vitest";
import { checkFallbackError } from "../../open-sse/services/accountFallback.js";
import { isCapabilityMismatchError } from "../../open-sse/services/errorSignature.js";

describe("checkFallbackError — request-scoped vs account-scoped failures", () => {
  it("does not cool the account down for a 400 caused by the request", () => {
    const result = checkFallbackError(400, JSON.stringify({
      error: {
        message: "This model's maximum context length is 1048576 tokens. However, you requested 1186139 tokens",
        type: "invalid_request_error",
      },
    }));

    expect(result.shouldFallback).toBe(false);
    expect(result.cooldownMs).toBe(0);
  });

  it("does not cool down for other request-scoped 4xx either", () => {
    for (const status of [400, 405, 406, 409, 413, 415, 422]) {
      expect(checkFallbackError(status, "invalid request body").shouldFallback).toBe(false);
    }
  });

  it("still falls back for account-scoped statuses", () => {
    for (const status of [401, 402, 403, 429]) {
      expect(checkFallbackError(status, "nope").shouldFallback).toBe(true);
    }
  });

  it("still honours rate-limit / quota wording on any 4xx", () => {
    // Text rules must win over the request-scoped short-circuit.
    expect(checkFallbackError(400, "rate limit reached").shouldFallback).toBe(true);
    expect(checkFallbackError(422, "quota exceeded").shouldFallback).toBe(true);
  });

  it("keeps the transient cooldown for unmatched server errors", () => {
    const result = checkFallbackError(503, "upstream exploded");

    expect(result.shouldFallback).toBe(true);
    expect(result.cooldownMs).toBeGreaterThan(0);
  });

  it("classifies a capability-mismatch 404 as a member switch, not an account lock", () => {
    // numes 实测：请求带图，纯文本端点回 404 "No endpoints found that support image input"。
    // auth.js / combo.js 在调用 checkFallbackError 前先命中这个 helper，只切成员、不锁账号。
    expect(isCapabilityMismatchError(404, "[404]: No endpoints found that support image input")).toBe(true);
    // 普通 404（模型不存在/路径错误）仍然按账号级处理。
    expect(isCapabilityMismatchError(404, "Not found")).toBe(false);
    expect(checkFallbackError(404, "Not found").shouldFallback).toBe(true);
  });

  it("always returns the channelScope field callers rely on", () => {
    expect(checkFallbackError(400, "invalid request")).toHaveProperty("channelScope", false);
  });
});

// issue #187: volume/context overflow is still request-scoped at the account
// layer (no cooldown — the credential is healthy), but the combo loop needs a
// separate hint that it MAY move on to a member with a larger window instead of
// ending the whole round. shouldFallback keeps its account-layer meaning.
describe("checkFallbackError — volume/context overflow member-switch hint (issue #187)", () => {
  it("tags 413 and overflow-worded 4xx with switchMember without cooling the account", () => {
    const cases = [
      [413, "[413]: request entity too large, check bodyParser config"],
      [400, "[11115] prompt is too long: 100001 tokens > 100000 maximum"],
      [400, "input token limit is 1048576"],
      [400, "This model's maximum context length is 1048576 tokens. However, you requested 1186139 tokens"],
      [400, '{"error":{"code":"context_length_exceeded","message":"too long"}}'],
    ];
    for (const [status, text] of cases) {
      const result = checkFallbackError(status, text);
      expect(result.shouldFallback).toBe(false);
      expect(result.cooldownMs).toBe(0);
      expect(result.switchMember).toBe(true);
      expect(result.accountAction).toBe("none");
      expect(result.comboAction).toBe("switchMember");
    }
  });

  it("413 triggers the hint regardless of the body wording", () => {
    const result = checkFallbackError(413, "invalid request body");
    expect(result.shouldFallback).toBe(false);
    expect(result.switchMember).toBe(true);
  });

  it("tags 406/415/422 and incompatible-worded 400 with switchMember without cooling the account", () => {
    const cases = [
      [406, '{"error":{"code":"model_not_supported","message":"Model not supported"}}'],
      [406, "invalid request body"],
      [415, "unsupported media type"],
      [422, "unprocessable entity: unsupported parameter"],
      [400, "this model does not support this parameter"],
      [400, "不支持该模型"],
    ];
    for (const [status, text] of cases) {
      const result = checkFallbackError(status, text);
      expect(result.shouldFallback).toBe(false);
      expect(result.cooldownMs).toBe(0);
      expect(result.switchMember).toBe(true);
      expect(result.accountAction).toBe("none");
      expect(result.comboAction).toBe("switchMember");
    }
  });

  it("does not hint a member switch for overflow-unrelated request-scoped 4xx", () => {
    for (const status of [400, 405, 409]) {
      const result = checkFallbackError(status, "invalid request body");
      expect(result.shouldFallback).toBe(false);
      expect(result.switchMember).toBeFalsy();
      expect(result.comboAction).toBe("abort");
    }
  });

  it("text rules still win: explicit cooldown rules return before the hint", () => {
    // CodeBuddy extreme-size wording has its own cooldownMs:0 rule upstream in
    // ERROR_RULES — its return shape (shouldFallback:true) is unchanged.
    const result = checkFallbackError(413, "请求体积已达极端量级");
    expect(result.shouldFallback).toBe(true);
    expect(result.comboAction).toBe("retry");
  });

  it("account-scoped statuses never carry the hint", () => {
    for (const status of [401, 402, 403, 404, 429]) {
      expect(checkFallbackError(status, "nope").switchMember).toBeFalsy();
    }
  });
});
