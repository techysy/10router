// 验证 AI JSON 提取和建议白名单，不发起真实网络请求。
import { describe, expect, it, vi } from "vitest";

// 固定本机机器标识，避免测试读取真实机器信息。
vi.mock("@/shared/utils/machineId.js", () => ({ getConsistentMachineId: vi.fn(async () => "valid-token") }));
// 内部模块的 API Key 读取不应初始化数据库。
vi.mock("@/lib/localDb", () => ({ getApiKeys: vi.fn(async () => []) }));

import { isVerifiedOptimizerRequest, parseOptimizerJson } from "@/sse/services/optimizerInternal.js";
import { sanitizeAiSuggestions } from "@/lib/optimizer/analyzer.js";

describe("optimizer AI boundaries", () => {
  it("内部请求只在专用头和有效 CLI token 同时存在时受信任", async () => {
    expect(await isVerifiedOptimizerRequest(new Request("http://localhost"))).toBe(false);
    expect(await isVerifiedOptimizerRequest(new Request("http://localhost", { headers: { "x-10r-internal-optimizer": "1" } }))).toBe(false);
    expect(await isVerifiedOptimizerRequest(new Request("http://localhost", { headers: { "x-10r-internal-optimizer": "1", "x-10r-cli-token": "forged" } }))).toBe(false);
    expect(await isVerifiedOptimizerRequest(new Request("http://localhost", { headers: { "x-10r-internal-optimizer": "1", "x-10r-cli-token": "valid-token" } }))).toBe(true);
  });

  it("解析纯 JSON、Markdown 代码块和带解释文本的对象", () => {
    expect(parseOptimizerJson('{"summary":"ok","suggestions":[]}').summary).toBe("ok");
    expect(parseOptimizerJson("```json\n{\"suggestions\":[]}\n```").suggestions).toEqual([]);
    expect(parseOptimizerJson('结果如下：{"suggestions":[]} 完成')).toEqual({ suggestions: [] });
    expect(() => parseOptimizerJson("not json")).toThrow();
  });

  it("拒绝非法动作、越界组合和异常结构，并夹取暂停时长", () => {
    const result = sanitizeAiSuggestions([
      { type: "delete_combo", model: "p/a" },
      { type: "pause_model", model: "p/a", comboName: "other", durationSeconds: 1 },
      { type: "pause_model", model: "p/a", durationSeconds: 99999999, confidence: 9 },
      { type: "reorder_model", model: "p/a", priority: 120 },
      { type: "reorder_model", model: "p/a", priority: 0 },
      null,
    ], {
      allowedModels: new Set(["p/a"]),
      allowedCombos: new Set(["main"]),
      settings: { minPauseSeconds: 60, maxPauseSeconds: 3600 },
    });
    expect(result.accepted).toHaveLength(3);
    expect(result.accepted[0].durationSeconds).toBe(3600);
    expect(result.accepted[0].confidence).toBe(1);
    // 重排强度必须保留并夹取，显式 0 不能被当成缺省值。
    expect(result.accepted[1].priority).toBe(100);
    expect(result.accepted[2].priority).toBe(0);
    expect(result.rejected.map((item) => item.reason)).toEqual(["unsupported_type", "combo_out_of_scope", "invalid_item"]);
  });
});
