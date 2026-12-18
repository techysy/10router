import { describe, expect, it } from "vitest";
import {
  TELEAGENT_LOCAL_LIMIT_CODE,
  mapTeleagentFailure,
  teleagentLocalLimitBody,
} from "@/sse/services/teleagentErrors.js";

describe("mapTeleagentFailure", () => {
  it("maps a missing gateway apiKey to 40105 guidance, not a bare 401", () => {
    const mapped = mapTeleagentFailure({
      status: 401,
      error: "TeleAgent gateway apiKey is not configured. 在连接里填入网关 apiKey",
    });
    expect(mapped).toMatchObject({
      status: 401,
      code: "gateway_key_missing",
      teleagentCode: 40105,
      noFallback: true,
      markNeedsReauth: false,
    });
    expect(mapped.message).toContain("未配置");
    expect(mapped.message).toContain("不是你的账号密码");
  });

  it("maps 40104 to a version/signature mismatch with actionable wording", () => {
    const mapped = mapTeleagentFailure({
      status: 401,
      error: JSON.stringify({ code: 40104, message: "app version mismatch" }),
    });
    expect(mapped.status).toBe(401);
    expect(mapped.code).toBe("protocol_mismatch");
    expect(mapped.noFallback).toBe(true);
    expect(mapped.message).toContain("客户端版本或签名协议");
  });

  it("maps plain 401 to re-authorization and stops fallback", () => {
    const mapped = mapTeleagentFailure({ status: 401, error: JSON.stringify({ code: 401, message: "unauthorized" }) });
    expect(mapped).toMatchObject({ status: 401, noFallback: true, markNeedsReauth: true });
    expect(mapped.message).toContain("重新授权");
  });

  it("maps 40109/40110 to account restriction", () => {
    for (const [code, word] of [[40109, "封禁"], [40110, "停用"]]) {
      const mapped = mapTeleagentFailure({ status: 200, error: JSON.stringify({ code, message: "blocked" }) });
      expect(mapped.status).toBe(403);
      expect(mapped.code).toBe("account_restricted");
      expect(mapped.message).toContain(word);
    }
  });

  it("maps 40105 to a risk-control block", () => {
    const mapped = mapTeleagentFailure({ status: 200, error: JSON.stringify({ code: 40105, message: "risk" }) });
    expect(mapped.status).toBe(403);
    expect(mapped.code).toBe("account_restricted");
    expect(mapped.message).toContain("风控");
  });

  it("maps insufficient points to 402", () => {
    const mapped = mapTeleagentFailure({ status: 402, error: JSON.stringify({ code: 4029, message: "积分不足" }) });
    expect(mapped.status).toBe(402);
    expect(mapped.code).toBe("payment_required");
    expect(mapped.message).toContain("签到");
  });

  it("maps upstream 404/403 to model_not_allowed without fallback", () => {
    const notFound = mapTeleagentFailure({ status: 404, error: JSON.stringify({ message: "model not found" }) });
    expect(notFound).toMatchObject({ status: 403, code: "model_not_allowed", noFallback: true });
    const forbidden = mapTeleagentFailure({ status: 403, error: JSON.stringify({ message: "no permission" }) });
    expect(forbidden).toMatchObject({ status: 403, code: "model_not_allowed" });
  });

  it("keeps 429/5xx retryable through the normal fallback path", () => {
    const limited = mapTeleagentFailure({ status: 429, error: JSON.stringify({ message: "slow down" }) });
    expect(limited).toMatchObject({ status: 429, noFallback: false, retryable: true });
    const server = mapTeleagentFailure({ status: 502, error: "bad gateway" });
    expect(server).toMatchObject({ status: 502, retryable: true });
  });
});

describe("teleagentLocalLimitBody", () => {
  it("marks the 429 as local so clients do not blame upstream", () => {
    const body = teleagentLocalLimitBody("本地限流", 1500);
    expect(body.error.code).toBe(TELEAGENT_LOCAL_LIMIT_CODE);
    expect(body.error.local).toBe(true);
    expect(body.error.retry_after_ms).toBe(1500);
  });
});
