// Guards the opt-in DEBUG_CB_REQUEST_SHAPE diagnostic:
//   - default off: logCbRequestShape returns null and logs nothing;
//   - when on, only a 11128 hit produces one REDACTED line — counts, field
//     names and a structural hash; never message text, tool schemas, headers
//     or credentials;
//   - isCodeBuddy11128 is 400-only and never matches 403 [11140] (the account
//     block whose wording is also "request illegal").
import { afterEach, describe, expect, it, vi } from "vitest";
import { describeCbRequestShape, logCbRequestShape, isCbRequestShapeDebugEnabled, isCbRequestShapeEnvEnabled } from "../../open-sse/utils/cbRequestShape.js";
import { isCodeBuddy11128 } from "../../open-sse/services/accountFallback.js";

const SECRET_TEXT = "SUPER_SECRET_USER_PROMPT_TEXT";
const SECRET_TOOL_DESC = "SECRET_TOOL_DESCRIPTION_SHOULD_NOT_LEAK";

function sampleBody() {
  return {
    model: "hy4-flash",
    stream: true,
    max_tokens: 4096,
    reasoning_effort: "high",
    messages: [
      { role: "system", content: "system prompt that must not leak" },
      { role: "user", content: SECRET_TEXT },
      { role: "assistant", content: [{ type: "text", text: "a" }], tool_calls: [{ id: "t1", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", content: "tool result", tool_call_id: "t1" },
    ],
    tools: [
      { type: "function", function: { name: "read", description: SECRET_TOOL_DESC, parameters: { type: "object", properties: { path: { type: "string" } } } } },
    ],
  };
}

afterEach(() => {
  delete process.env.DEBUG_CB_REQUEST_SHAPE;
});

describe("DEBUG_CB_REQUEST_SHAPE flag", () => {
  it("is off by default", () => {
    expect(isCbRequestShapeDebugEnabled()).toBe(false);
    expect(isCbRequestShapeEnvEnabled()).toBe(false);
  });

  it("turns on with DEBUG_CB_REQUEST_SHAPE=1 (legacy env var)", () => {
    process.env.DEBUG_CB_REQUEST_SHAPE = "1";
    expect(isCbRequestShapeDebugEnabled()).toBe(true);
    expect(isCbRequestShapeEnvEnabled()).toBe(true);
  });

  it("turns on with the dashboard settings flag alone (settings.debugCbRequestShape)", () => {
    expect(isCbRequestShapeDebugEnabled(true)).toBe(true);
    expect(isCbRequestShapeDebugEnabled(false)).toBe(false);
  });

  it("is ON when either the settings flag or the env var is true", () => {
    expect(isCbRequestShapeDebugEnabled(true)).toBe(true);
    process.env.DEBUG_CB_REQUEST_SHAPE = "1";
    expect(isCbRequestShapeDebugEnabled(false)).toBe(true);
    expect(isCbRequestShapeDebugEnabled(true)).toBe(true);
  });

  it("does not log anything while off", () => {
    const log = { warn: vi.fn() };
    expect(logCbRequestShape(log, "CB_SHAPE", { body: sampleBody(), provider: "codebuddy-cn" })).toBeNull();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("logs when settingsEnabled is true even with the env var off", () => {
    const log = { warn: vi.fn() };
    const line = logCbRequestShape(log, "CB_SHAPE", {
      body: sampleBody(),
      provider: "codebuddy-cn",
      settingsEnabled: true,
    });
    expect(line).toContain("msgs=4");
    expect(log.warn).toHaveBeenCalledTimes(1);
  });
});

describe("describeCbRequestShape — redacted structural summary", () => {
  it("contains counts, field names and a hash — and no message/tool text", () => {
    const line = describeCbRequestShape({
      body: sampleBody(),
      provider: "codebuddy-cn",
      model: "hy4-flash",
      sourceFormat: "claude",
      targetFormat: "openai",
      clientTool: "claude",
    });
    expect(line).toContain("provider=codebuddy-cn");
    expect(line).toContain("model=hy4-flash");
    expect(line).toContain("fmt=claude→openai");
    expect(line).toContain("msgs=4");
    expect(line).toContain('"system":1');
    expect(line).toContain('"tool":1');
    expect(line).toContain('"count":1');
    expect(line).toMatch(/shape hash=[0-9a-f]{12}/);
    expect(line).toContain("keys=[");
    // privacy: no prompt text, no tool description, no raw content
    expect(line).not.toContain(SECRET_TEXT);
    expect(line).not.toContain(SECRET_TOOL_DESC);
    expect(line).not.toContain("system prompt that must not leak");
    expect(line).not.toContain("tool result");
    expect(line).not.toContain("arguments");
  });

  it("is deterministic for the same structural shape and differs when structure differs", () => {
    const a = describeCbRequestShape({ body: sampleBody() });
    const b = describeCbRequestShape({ body: sampleBody() });
    expect(a).toBe(b);
    const different = sampleBody();
    different.tools.push({ type: "function", function: { name: "write", description: "", parameters: { type: "object", properties: { p: { type: "string" } } } } });
    const c = describeCbRequestShape({ body: different });
    expect(c).not.toBe(a);
  });

  it("logs one line through the log when enabled", () => {
    process.env.DEBUG_CB_REQUEST_SHAPE = "1";
    const log = { warn: vi.fn() };
    const line = logCbRequestShape(log, "CB_SHAPE", { body: sampleBody(), provider: "codebuddy-cn" });
    expect(line).toContain("msgs=4");
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0][0]).toBe("CB_SHAPE");
    expect(log.warn.mock.calls[0][1]).toBe(line);
  });
});

describe("isCodeBuddy11128", () => {
  it("matches the 400 11128 unapproved-channel payload", () => {
    const text = '[400]: [11128] Illegal API invocation from an unapproved channel';
    expect(isCodeBuddy11128(400, text)).toBe(true);
    expect(isCodeBuddy11128(400, '{"code":11128,"msg":"conversation id missing"}')).toBe(true);
    expect(isCodeBuddy11128(400, "Illegal API invocation from an unapproved channel")).toBe(true);
  });

  it("does not match 403 [11140] request illegal", () => {
    expect(isCodeBuddy11128(403, "[403]: [11140] request illegal")).toBe(false);
    expect(isCodeBuddy11128(403, '{"code":11140,"msg":"request illegal"}')).toBe(false);
    // a 400 that somehow carries 11140 is still not 11128
    expect(isCodeBuddy11128(400, "[400]: [11140] request illegal")).toBe(false);
  });

  it("does not match unrelated errors", () => {
    expect(isCodeBuddy11128(400, "[400]: [11133] the request parameters were rejected by the model provider")).toBe(false);
    expect(isCodeBuddy11128(429, "rate limit")).toBe(false);
    expect(isCodeBuddy11128(400, "")).toBe(false);
  });
});
