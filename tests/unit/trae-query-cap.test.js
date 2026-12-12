// #212 —— Trae query 长度上限（open-sse/executors/traeQuery.js）。
//
// 上游对 initial_message.query 的 content 有硬上限（社区实测 20000 字符），
// 超限回 409 / 991210，而**拒绝的副作用不回滚**：上游已经落库了一个 status=1
// 的僵尸会话。所以本地必须在发请求之前就把 query 压到上限以内。
import { describe, it, expect } from "vitest";

import { buildTraeQuery } from "../../open-sse/executors/traeQuery.js";
import { TRAE_QUERY_MAX_CHARS, TRAE_QUERY_TRIM_NOTE } from "../../open-sse/config/traeConfig.js";

const TOOLS = [
  { type: "function", function: { name: "Read", description: "读文件", parameters: { type: "object", properties: { path: { type: "string" } } } } },
  { type: "function", function: { name: "Write", description: "写文件", parameters: { type: "object", properties: { path: { type: "string" } } } } },
];

function longConversation(turns, size) {
  const msgs = [{ role: "system", content: "系统提示：你在终端里干活。" }];
  for (let i = 0; i < turns; i++) {
    msgs.push({ role: i % 2 === 0 ? "user" : "assistant", content: `第${i}轮`.padEnd(size, "内容") });
  }
  return msgs;
}

describe("buildTraeQuery —— #212 长度上限", () => {
  it("短会话：原样保留，顺序与内容都不变", () => {
    const msgs = [
      { role: "system", content: "SYS" },
      { role: "user", content: "U1" },
      { role: "assistant", content: "A1" },
    ];
    const r = buildTraeQuery(msgs, null);
    expect(r.trimmed).toBe(false);
    expect(r.content).toBe("[System]\nSYS\n\nU1\n\n[Assistant]\nA1");
  });

  it("超长会话：成品压在上限以内，且明确告知模型裁过", () => {
    const r = buildTraeQuery(longConversation(62, 400), TOOLS);
    expect(r.content.length).toBeLessThanOrEqual(TRAE_QUERY_MAX_CHARS);
    expect(r.trimmed).toBe(true);
    expect(r.content).toContain(TRAE_QUERY_TRIM_NOTE);
  });

  it("超长会话：工具协议块的调用格式声明完整保留（工具路径不能失效）", () => {
    const r = buildTraeQuery(longConversation(62, 400), TOOLS);
    expect(r.content).toContain("HOW TO CALL");
    expect(r.content).toContain("[Host Tools (authoritative)]");
    // allowedNames 必须仍是全部工具名——出口恢复器按它判定 marker 块里的名字。
    expect(r.allowedNames.has("Read")).toBe(true);
    expect(r.allowedNames.has("Write")).toBe(true);
  });

  it("超长会话：system 提示保留（行为契约不能被裁掉）", () => {
    const r = buildTraeQuery(longConversation(62, 400), TOOLS);
    expect(r.content).toContain("[System]");
    expect(r.content).toContain("系统提示");
  });

  it("超长会话：最新的对话轮次保留（模型当下要用的上下文）", () => {
    const r = buildTraeQuery(longConversation(62, 400), TOOLS);
    expect(r.content).toContain("第61轮");
  });

  it("单条超长消息：裁短保留而不是整条丢掉（用户的原始请求不能消失）", () => {
    const r = buildTraeQuery([{ role: "user", content: "X".repeat(50000) }], null);
    expect(r.content.length).toBeLessThanOrEqual(TRAE_QUERY_MAX_CHARS);
    expect(r.content.length).toBeGreaterThan(1000);
    expect(r.content).toContain("X");
  });

  it("工具很多时：schema 按工具数摊薄，整块仍在上限以内", () => {
    const many = Array.from({ length: 18 }, (_, i) => ({
      type: "function",
      function: {
        name: `tool_${i}`,
        description: "描述".repeat(40),
        parameters: { type: "object", properties: { arg: { type: "string", description: "说明".repeat(60) } } },
      },
    }));
    const r = buildTraeQuery(longConversation(30, 300), many);
    expect(r.content.length).toBeLessThanOrEqual(TRAE_QUERY_MAX_CHARS);
    expect(r.content).toContain("HOW TO CALL");
    expect(r.allowedNames.size).toBe(18);
  });

  it("中文字符也按字符数算（上游限的是 Unicode 字符数，不是字节数）", () => {
    const r = buildTraeQuery([{ role: "user", content: "中".repeat(30000) }], null);
    expect(r.content.length).toBeLessThanOrEqual(TRAE_QUERY_MAX_CHARS);
  });
});
