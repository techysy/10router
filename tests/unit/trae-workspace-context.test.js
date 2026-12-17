// 工作区上下文回归：长对话不能把工具结果静默挤掉；必需工具 schema 不能被截；
// system 里的工作区段落不能被拦腰裁掉。
import { describe, it, expect } from "vitest";

import { buildTraeQuery } from "../../open-sse/executors/traeQuery.js";
import { buildTraeToolPrompt } from "../../open-sse/executors/traeToolProtocol.js";
import {
  TRAE_TOOL_PROMPT_MAX_CHARS,
  TRAE_TOOL_PROMPT_MAX_CHARS_CEILING,
  TRAE_TOOL_HISTORY_TRIM_NOTE,
} from "../../open-sse/config/traeConfig.js";

const READ_TOOL = {
  type: "function",
  function: {
    name: "read_file",
    description: "读取项目文件；必须给出 path。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "绝对或相对路径" },
        start_line: { type: "number" },
        end_line: { type: "number" },
      },
      required: ["path"],
    },
  },
};

function conversationWithTools(resultCount) {
  const messages = [{ role: "system", content: "workspace: /repo/project\ncwd: /repo/project" }];
  for (let i = 0; i < 40; i++) {
    messages.push({ role: i % 2 === 0 ? "user" : "assistant", content: `第${i}轮 ` + "上下文".repeat(180) });
  }
  for (let i = 0; i < resultCount; i++) {
    messages.push({
      role: "assistant",
      content: "",
      tool_calls: [{
        id: `call_${i}`,
        type: "function",
        function: { name: "read_file", arguments: JSON.stringify({ path: `/repo/project/file-${i}.js` }) },
      }],
    });
    messages.push({
      role: "tool",
      tool_call_id: `call_${i}`,
      content: `TOOL_RESULT_${i}_` + "FILE_CONTENT_".repeat(90),
    });
  }
  return messages;
}

describe("buildTraeQuery —— 工作区/工具历史", () => {
  it("长对话 + 多条工具结果：最近工具结果仍在，且明确标记工具历史被裁", () => {
    const r = buildTraeQuery(conversationWithTools(8), [READ_TOOL]);
    // 最近的工具结果必须以 marker 形态保留，不能只剩对话正文。
    expect(r.content).toContain("[Tool Result");
    expect(r.content).toContain("TOOL_RESULT_7_");
    // 不再静默：有明确原因和给模型的说明。
    expect(r.trimmed).toBe(true);
    expect(r.trimReasons).toContain("tool_history_truncated");
    expect(r.content).toContain(TRAE_TOOL_HISTORY_TRIM_NOTE);
    expect(r.content.length).toBeLessThanOrEqual(19800);
  });

  it("工具很多：read_file 的 required/path 参数完整保留，总块不超过 ceiling", () => {
    const manyTools = [READ_TOOL];
    for (let i = 0; i < 30; i++) {
      manyTools.push({
        type: "function",
        function: {
          name: `tool_${i}`,
          description: "描述".repeat(80),
          parameters: {
            type: "object",
            properties: {
              arg: { type: "string", description: "说明".repeat(80) },
              optional_payload: { type: "string", description: "payload".repeat(80) },
            },
            required: ["arg"],
          },
        },
      });
    }
    const { prompt } = buildTraeToolPrompt(manyTools, { maxChars: TRAE_TOOL_PROMPT_MAX_CHARS });
    expect(prompt).toContain('"read_file"');
    // parameters 在 prompt 里是 JSON 字符串，因此 required/path 以转义形态出现；
    // 关键是它们没有被切掉。
    expect(prompt).toContain('\\"required\\":[\\"path\\"]');
    expect(prompt).toContain('\\"path\\":{\\"type\\":\\"string\\"');
    expect(prompt).toContain("HOW TO CALL");
    expect(prompt.length).toBeLessThanOrEqual(TRAE_TOOL_PROMPT_MAX_CHARS_CEILING);
  });

  it("超长 system 含工作区/cwd 段落：整段保留，不从中间裁掉", () => {
    const protectedBlock = [
      "WORKSPACE: /repo/project",
      "cwd: /repo/project",
      "Tools: read_file, list_dir, search, run_command",
    ].join("\n");
    const filler = "FILLER ".repeat(1200);
    const r = buildTraeQuery([
      { role: "system", content: `${filler}\n\n${protectedBlock}\n\n${filler}` },
      { role: "user", content: "读取项目文件" },
    ], null);
    expect(r.content).toContain("WORKSPACE: /repo/project");
    expect(r.content).toContain("cwd: /repo/project");
    expect(r.content).toContain("Tools: read_file, list_dir, search, run_command");
    expect(r.trimReasons).toContain("system_truncated");
    expect(r.content.length).toBeLessThanOrEqual(19800);
  });
});
