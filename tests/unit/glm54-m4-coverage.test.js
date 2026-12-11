import { describe, expect, it } from "vitest";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getPricingForModel } from "../../open-sse/providers/pricing.js";

import glm from "../../open-sse/providers/registry/glm.js";
import glmCn from "../../open-sse/providers/registry/glm-cn.js";
import opencodeGo from "../../open-sse/providers/registry/opencode-go.js";
import tokenbom from "../../open-sse/providers/registry/tokenbom.js";
import ollama from "../../open-sse/providers/registry/ollama.js";
import clinepass from "../../open-sse/providers/registry/clinepass.js";
import qwenwork from "../../open-sse/providers/registry/qwenwork.js";
import qwenworkCn from "../../open-sse/providers/registry/qwenwork-cn.js";
import quwork from "../../open-sse/providers/registry/quwork.js";
import lingxi from "../../open-sse/providers/registry/lingxi.js";
import qoder from "../../open-sse/providers/registry/qoder.js";
import qoderCn from "../../open-sse/providers/registry/qoder-cn.js";
import tokenrouter from "../../open-sse/providers/registry/tokenrouter.js";
import bai from "../../open-sse/providers/registry/bai.js";
import ark from "../../open-sse/providers/registry/volcengine-ark.js";
import traeFree from "../../open-sse/providers/registry/trae-free.js";
import apinex from "../../open-sse/providers/registry/apinex.js";

/**
 * 2026-12-10 补齐 GLM-5.4 / MiniMax M4 的登记覆盖。每一行加行前都用真实
 * 凭据、公开目录或官方文档核过上游 id（详见 CHANGELOG 与提交说明）；没拿到
 * 证据的家（无有效 key / 连不上 / 目录里确实没有）一律不加，避免死行。
 *
 * 本测试钉住三件事：
 *   1. 确认有型号的各家都登记了对应 id，且 id 形状与上游完全一致
 *      （大写 GLM-5.4 / 下划线 minimax_m4 / 别名 mmodel_latest 都不改写）；
 *   2. 新行不占 models[0]——那是连接校验 ping 用的模型；
 *   3. 四种拼写（glm-5.4 / GLM-5.4 / minimax-m4 / minimax_m4）都落到
 *      1M / 多模态 / 官方价，不 silent 掉档到 200K、vision:false。
 */
const GLM54_ADDED = [
  ["glm", glm, "glm-5.4"],
  ["glm-cn", glmCn, "glm-5.4"],
  ["opencode-go", opencodeGo, "glm-5.4"],
  ["tokenbom", tokenbom, "glm-5.4"],
  ["ollama", ollama, "glm-5.4"],
  ["clinepass", clinepass, "cline-pass/glm-5.4"],
  ["quwork", quwork, "glm-5.4"],
  ["tokenrouter", tokenrouter, "z-ai/glm-5.4"],
  ["bai", bai, "glm-5.4"],
  ["volcengine-ark", ark, "glm-5-4-261123"],
  ["trae-free", traeFree, "glm-5.4"],
  ["apinex", apinex, "glm-5.4"],
];

const M4_ADDED = [
  ["qwenwork", qwenwork, "minimax-m4"],
  ["qwenwork-cn", qwenworkCn, "minimax-m4"],
  ["quwork", quwork, "MiniMax-M4"],
  ["lingxi", lingxi, "minimax_m4"],
  ["qoder", qoder, "mmodel_latest"],
  ["qoder-cn", qoderCn, "mmodel_latest"],
  ["tokenrouter", tokenrouter, "minimax/minimax-m4"],
  ["bai", bai, "minimax-m4"],
  ["apinex", apinex, "minimax-m4"],
];

const GLM54_CAPS = {
  vision: true, videoInput: true, pdf: true, reasoning: true,
  thinkingFormat: "zai", contextWindow: 1000000, maxOutput: 131072,
};
const M4_CAPS = {
  vision: true, videoInput: true, reasoning: true, thinkingFormat: "minimax",
  thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 262144,
};

function expectCaps(provider, model, expected) {
  const caps = getCapabilitiesForModel(provider, model);
  for (const [key, value] of Object.entries(expected)) {
    expect(caps[key], `${provider}/${model} ${key}`).toBe(value);
  }
}

describe("GLM-5.4 / MiniMax M4 补齐登记（2026-12-10）", () => {
  it.each(GLM54_ADDED)("%s 登记了上游确认的 glm-5.4 id", (name, entry, id) => {
    const row = entry.models.find((m) => m.id === id);
    expect(row, name).toBeDefined();
    expect(entry.models[0].id, `${name} ping 模型不能是新行`).not.toBe(id);
  });

  it.each(M4_ADDED)("%s 登记了上游确认的 M4 id", (name, entry, id) => {
    const row = entry.models.find((m) => m.id === id);
    expect(row, name).toBeDefined();
    expect(entry.models[0].id, `${name} ping 模型不能是新行`).not.toBe(id);
  });

  it("灵犀大写 GLM-5.4 与下划线 minimax_m4 保住 1M / 多模态能力", () => {
    expectCaps("lingxi", "GLM-5.4", GLM54_CAPS);
    expectCaps("lingxi", "minimax_m4", M4_CAPS);
  });

  it("qoder 双端 mmodel_latest 保住 1M / 262144 / 视觉能力", () => {
    // qoder 的 mmodel_latest 行与 canonical MiniMax-M4 同规格（显示名别名
    // 「MiniMax-M4」走 canonical 行，两者必须一致，否则 qoder-capabilities 测试红）。
    const EXPECTED = M4_CAPS;
    expectCaps("qoder", "mmodel_latest", EXPECTED);
    expectCaps("qoder-cn", "mmodel_latest", EXPECTED);
  });

  it("火山方舟带日期后缀的 glm-5-4-261123 保住 1M / 多模态能力", () => {
    expectCaps("volcengine-ark", "glm-5-4-261123", {
      vision: true, videoInput: true, reasoning: true,
      thinkingFormat: "zai", contextWindow: 1000000, maxOutput: 131072,
    });
  });

  it("APInex 的 glm-5.4 走本家 openai 思考形状，不落 canonical 的 zai 形状", () => {
    // 站点公开目录实拉（2026-12-11）：裸 id、1M 上下文、supportsVision/SupportsTools
    // 均 true。整家 thinkingFormat 是 openai（网关原样转发 reasoning_effort），
    // 落 canonical 的 zai 形状会让上游收到它不认的 thinking 字段。
    expectCaps("apinex", "glm-5.4", {
      vision: true, reasoning: true, thinkingFormat: "openai",
      contextWindow: 1000000, maxOutput: 128000,
    });
  });

  it("APInex 的 minimax-m4 走本家 openai 思考形状，不落 canonical 的 minimax 形状", () => {
    // 站点公开目录实拉（2026-12-11）：裸 id、1M 上下文、视觉与工具均 true、
    // $0.10/$0.10。整家 thinkingFormat 是 openai（历史实测网关原样转发
    // reasoning_effort），落 canonical 的 minimax 形状会发上游不认的专用字段；
    // M4 思考不可关，显式钉住 thinkingCanDisable:false。
    expectCaps("apinex", "minimax-m4", {
      vision: true, videoInput: true, reasoning: true,
      thinkingFormat: "openai", thinkingCanDisable: false,
      contextWindow: 1000000, maxOutput: 262144,
    });
  });

  it("各入口 GLM-5.4 / M4 都拿官方价，不落通配价", () => {
    for (const [provider, model] of [
      ["glm", "glm-5.4"], ["glm-cn", "glm-5.4"],
      ["opencode-go", "glm-5.4"], ["tokenbom", "glm-5.4"],
      ["ollama", "glm-5.4"], ["clinepass", "cline-pass/glm-5.4"],
      ["quwork", "glm-5.4"], ["tokenrouter", "z-ai/glm-5.4"],
      ["lingxi", "GLM-5.4"], ["bai", "glm-5.4"],
      ["volcengine-ark", "glm-5-4-261123"], ["trae-free", "glm-5.4"],
      ["apinex", "glm-5.4"],
    ]) {
      const price = getPricingForModel(provider, model);
      expect(price, `${provider}/${model}`).toBeDefined();
      expect([price.input, price.output], `${provider}/${model}`).toEqual([1, 4]);
    }
    for (const [provider, model] of [
      ["qwenwork", "minimax-m4"], ["qwenwork-cn", "minimax-m4"],
      ["quwork", "MiniMax-M4"], ["lingxi", "minimax_m4"],
      ["tokenrouter", "minimax/minimax-m4"], ["bai", "minimax-m4"],
      ["apinex", "minimax-m4"],
    ]) {
      const price = getPricingForModel(provider, model);
      expect(price, `${provider}/${model}`).toBeDefined();
      expect([price.input, price.output, price.cached], `${provider}/${model}`).toEqual([0.8, 3.1, 0.05]);
    }
  });

  it("没有被证据确认的家不锚定 M4 —— 目录里确实没有或拿不到凭据", () => {
    for (const [name, entry] of [
      ["bazaarlink", null], // 公开目录 164 项，MiniMax 只到 m3
      ["nvidia", null], // /v1/models 实拉，只到 minimaxai/minimax-m3.1-flash
      ["siliconflow", null], // /v1/models 实拉，MiniMax 只到 M3.1-Flash
      ["modelscope", null], // /v1/models 实拉，MiniMax 只到 MiniMax-M3
      ["clinepass", clinepass], // /v1/models 实拉，MiniMax 只到 minimax-m3.1-flash
      ["oxion", null], // 新 key 实拉 33 项，GLM 只到 5.3，无 MiniMax
      ["morph", null], // 新 key 实拉 29 项，只到 morph-glm53，无 M4
      ["kimchi", null], // 新 token 实拉 12 项，MiniMax 只到 m3.1-flash
      ["volcengine-ark", ark], // 新 key 实拉 50 项，MiniMax 只到 M2.7
    ]) {
      if (!entry) continue;
      expect(entry.models.map((m) => m.id), name).not.toContain("minimax-m4");
      expect(entry.models.map((m) => m.id), name).not.toContain("cline-pass/minimax-m4");
    }
  });
});
