// #216：Claude 格式请求里夹在 messages 中的 role:"system" 被原样透传给 Anthropic
// 兼容上游（deepseek 等），thinking 模式下上游按 tool-call ID 恢复思考失败，返回
// 400 "content[].thinking in the thinking mode must be passed back"。
// 折叠逻辑此前只在 passthrough 分支执行（normalizeClaudePassthrough），而 deepseek
// 的 Anthropic 兼容通道 isNativePassthrough 为 false、走 translateRequest()，完全
// 没经过。现在两条出口共用 foldSystemMessagesIntoTurns。
import { describe, it, expect } from "vitest";
import {
  prepareClaudeRequest,
  normalizeClaudePassthrough,
  foldSystemMessagesIntoTurns,
} from "../../open-sse/translator/formats/claude.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { isNativePassthrough } from "../../open-sse/utils/clientDetector.js";

const T = (text) => ({ type: "text", text });
const roles = (body) => body.messages.map((m) => m.role);
const types = (msg) => (Array.isArray(msg.content) ? msg.content : []).map((b) => b.type);
const texts = (msg) => (Array.isArray(msg.content) ? msg.content : []).filter((b) => b.type === "text").map((b) => b.text);

const TOOL_ID = "call_00_xxxxxxxx";

// issue #216 的最小复现：system 夹在 user 与带 tool_use 的 assistant 之间
const repro = () => ({
  model: "deepseek-v4-pro",
  max_tokens: 2048,
  thinking: { type: "enabled" },
  messages: [
    { role: "user", content: "call ping" },
    { role: "system", content: [T("# Environment update ...")] },
    { role: "assistant", content: [{ type: "tool_use", id: TOOL_ID, name: "ping", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: TOOL_ID, content: "pong" }] },
  ],
});

const translate = (body, provider = "deepseek", model = "deepseek-v4-pro") =>
  translateRequest("claude", "claude", model, body, true, null, provider);

describe("#216 in-message role:\"system\" never reaches a Claude-format upstream", () => {
  it("routing premise: Claude Code → deepseek is not native passthrough (it goes through translateRequest)", () => {
    expect(isNativePassthrough("claude", "deepseek")).toBe(false);
    expect(isNativePassthrough("claude", "anthropic-compatible-foo")).toBe(true);
  });

  it("issue repro (deepseek): folded into the previous user turn, thinking + tool pair intact", () => {
    const out = translate(repro());
    expect(roles(out)).toEqual(["user", "assistant", "user"]);
    expect(texts(out.messages[0])).toEqual(["call ping", "# Environment update ..."]);
    // assistant 轮照旧补 thinking 占位，tool_result 仍紧跟 tool_use
    expect(types(out.messages[1])).toEqual(["thinking", "tool_use"]);
    expect(out.messages[2].content[0]).toMatchObject({ type: "tool_result", tool_use_id: TOOL_ID });
    expect(out.thinking).toEqual({ type: "enabled" });
  });

  it("holds for every Claude-format target: claude / anthropic-compatible-*", () => {
    for (const [provider, model] of [["claude", "claude-sonnet-4-6"], ["anthropic-compatible-foo", "claude-sonnet-4-6"]]) {
      const out = translate(repro(), provider, model);
      expect(roles(out)).toEqual(["user", "assistant", "user"]);
      expect(texts(out.messages[0])).toEqual(["call ping", "# Environment update ..."]);
    }
  });

  // 注：prepareClaudeRequest 的 fixToolUseOrdering 会把相邻的同角色轮合并成一轮，
  // 所以下面断言的是最终线形状（折叠后的中间形状是 user / user 两轮）。
  it("system between tool_use and tool_result: tool_result first, text after, no orphan tool turn", () => {
    const body = repro();
    body.messages.splice(1, 1);                                   // 去掉原 system 轮
    body.messages.splice(2, 0, { role: "system", content: [T("env")] });
    expect(roles(body)).toEqual(["user", "assistant", "system", "user"]);
    const out = translate(body);
    expect(roles(out)).toEqual(["user", "assistant", "user"]);
    expect(types(out.messages[2])).toEqual(["tool_result", "text"]);
    expect(texts(out.messages[2])).toEqual(["env"]);
    // 不产生孤儿 tool 轮：没有空的 role:"tool" 被 fixMissingToolResponses 插进来
    expect(out.messages.every((m) => m.role === "user" || m.role === "assistant")).toBe(true);
  });

  it("trailing system: becomes a user turn and no longer strips thinking", () => {
    const body = {
      model: "deepseek-v4-pro",
      max_tokens: 2048,
      thinking: { type: "enabled" },
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: [T("hello")] },
        { role: "system", content: "be brief" },
      ],
    };
    const out = translate(body);
    expect(roles(out)).toEqual(["user", "assistant", "user"]);
    expect(texts(out.messages[2])).toEqual(["be brief"]);
    expect(out.thinking).toEqual({ type: "enabled" });
  });

  it("leading system: folded into the first user turn, not hoisted into top-level system", () => {
    const out = translate({
      model: "deepseek-v4-pro",
      max_tokens: 2048,
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: "hi" },
      ],
    });
    expect(roles(out)).toEqual(["user"]);
    expect(texts(out.messages[0])).toEqual(["be brief", "hi"]);
    expect(out.system).toBeUndefined();
  });

  it("consecutive system turns after an assistant collapse into one user turn, order kept", () => {
    const body = repro();
    body.messages.splice(1, 1);                                   // 去掉原 system 轮
    body.messages.splice(2, 0,
      { role: "system", content: "s1" },
      { role: "system", content: [T("s2")] },
    );
    expect(roles(body)).toEqual(["user", "assistant", "system", "system", "user"]);
    const out = translate(body);
    expect(roles(out)).toEqual(["user", "assistant", "user"]);
    expect(texts(out.messages[2])).toEqual(["s1", "s2"]);
    expect(types(out.messages[2])[0]).toBe("tool_result");
  });

  it("blank and non-text-only system turns are dropped, never forwarded as empty text", () => {
    const out = translate({
      model: "deepseek-v4-pro",
      max_tokens: 2048,
      messages: [
        { role: "user", content: "hi" },
        { role: "system", content: "" },
        { role: "system", content: [T("   ")] },
        { role: "system", content: [] },
        { role: "system", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } }] },
        { role: "user", content: "again" },
      ],
    });
    expect(roles(out)).toEqual(["user"]); // 相邻 user 轮合并
    expect(texts(out.messages[0])).toEqual(["hi", "again"]);
    expect(JSON.stringify(out.messages)).not.toContain("\"text\":\"\"");
  });

  it("prepareClaudeRequest alone normalizes too (the final step for any Claude-target body)", () => {
    const out = prepareClaudeRequest(repro(), "deepseek");
    expect(roles(out)).toEqual(["user", "assistant", "user"]);
    expect(texts(out.messages[0])).toEqual(["call ping", "# Environment update ..."]);
  });

  it("a bare-object neighbor survives the fold (string and array neighbors both keep content)", () => {
    const out = translate({
      model: "deepseek-v4-pro",
      max_tokens: 2048,
      messages: [
        { role: "user", content: T("u1") },
        { role: "system", content: [T("reminder")] },
        { role: "user", content: [T("q")] },
      ],
    });
    expect(roles(out)).toEqual(["user"]);
    expect(texts(out.messages[0])).toEqual(["u1", "reminder", "q"]);
  });

  it("fold is copy-on-write: the caller's own messages array and turns are left untouched", () => {
    // chat.js 在账号回退时会复用同一个 body 重试，折叠不能改写调用方手里的对象。
    const body = { messages: [{ role: "user", content: "hi" }, { role: "system", content: "note" }] };
    const original = body.messages;
    const originalFirst = original[0];
    foldSystemMessagesIntoTurns(body);
    expect(original).toHaveLength(2);
    expect(original[0]).toBe(originalFirst);
    expect(original[0].content).toBe("hi");
    expect(body.messages).not.toBe(original);
    expect(body.messages).toEqual([{ role: "user", content: [{ type: "text", text: "hi" }, { type: "text", text: "note" }] }]);
  });

  it("intentional assistant prefill is untouched", () => {
    const out = translate({
      model: "deepseek-v4-pro",
      max_tokens: 2048,
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: [T("Sure:")] },
      ],
    });
    expect(roles(out)).toEqual(["user", "assistant"]);
  });

  it("OpenAI clients keep the existing hoist into top-level system", () => {
    const out = translateRequest("openai", "claude", "claude-sonnet-4-6", {
      model: "x",
      max_tokens: 100,
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: "hi" },
        { role: "system", content: "and kind" },
      ],
    }, true, null, "claude");
    expect(roles(out)).toEqual(["user"]);
    expect(JSON.stringify(out.system)).toContain("be brief");
    expect(JSON.stringify(out.system)).toContain("and kind");
  });

  it("passthrough branch is unchanged: still folds through the shared helper", () => {
    const out = normalizeClaudePassthrough(repro(), "claude-sonnet-4-6");
    expect(roles(out)).toEqual(["user", "assistant", "user"]);
    expect(texts(out.messages[0])).toEqual(["call ping", "# Environment update ..."]);
  });
});
