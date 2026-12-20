import { describe, expect, it } from "vitest";
import {
  redactErrorValue,
  redactSecrets,
  redactUpstreamErrorResponse,
} from "../../src/sse/services/errorRedaction.js";

const PORTAL = "portal-token-abc123";
const SSO = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1c2VyIn0.c2lnbmF0dXJl";
<<<<<<< HEAD
const API_KEY = "REDACTED_TEST_SECRET";
=======
const API_KEY = "sk-gateway-123456";
>>>>>>> origin/fix/model-tools-reachability

describe("上游错误响应脱敏", () => {
  it("掩码文本里的 operationToken / Bearer / JWT", () => {
    const text = `upstream failed: operationToken=${PORTAL}; Authorization: Bearer ${SSO}; raw=${SSO}`;
    const masked = redactSecrets(text);
    expect(masked).not.toContain(PORTAL);
    expect(masked).not.toContain(SSO);
    expect(masked).toContain("operationToken=***");
    expect(masked).toContain("Authorization: ***");
    expect(redactSecrets(`Bearer ${SSO}`)).toBe("Bearer ***");
  });

  it("递归掩码敏感 key，不误伤 tokens 类计数字段", () => {
    const masked = redactErrorValue({
      error: {
        message: `bad cookie=${PORTAL}`,
        apiKey: API_KEY,
        authorization: `Bearer ${SSO}`,
        usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
        tokenType: "uc_auth_token_ty",
      },
    });
    expect(masked.error.apiKey).toBe("***");
    expect(masked.error.authorization).toBe("***");
    expect(masked.error.message).not.toContain(PORTAL);
    expect(masked.error.usage).toEqual({ prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 });
    expect(masked.error.tokenType).toBe("uc_auth_token_ty");
  });

  it("包装 JSON 错误响应，保留状态码并清掉凭据", async () => {
    const response = new Response(JSON.stringify({
      type: "error",
      error: { message: `upstream 400: operationToken=${PORTAL}`, apiKey: API_KEY },
    }), { status: 502, headers: { "Content-Type": "application/json" } });

    const wrapped = redactUpstreamErrorResponse(response);
    expect(wrapped.status).toBe(502);
    const body = await wrapped.json();
    expect(JSON.stringify(body)).not.toContain(PORTAL);
    expect(JSON.stringify(body)).not.toContain(API_KEY);
    expect(body.error.message).toContain("operationToken=***");
  });

  it("包装 SSE error 事件，正常正文原样透传", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "普通回复" } }] })}\n\n`));
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: { message: `401 operationToken=${PORTAL}` } })}\n\n`));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });
    const response = new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });

    const text = await redactUpstreamErrorResponse(response).text();
    expect(text).toContain("普通回复");
    expect(text).not.toContain(PORTAL);
    expect(text).toContain("operationToken=***");
    expect(text).toContain("[DONE]");
  });

  it("成功 JSON 响应不重写，避免影响正常业务体", () => {
    const response = new Response(JSON.stringify({ data: "ok" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
    expect(redactUpstreamErrorResponse(response)).toBe(response);
  });
});
