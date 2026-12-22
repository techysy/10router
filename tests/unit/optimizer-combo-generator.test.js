// 验证证据化组合生成的过滤、排序、理由和名称边界。
import { describe, expect, it } from "vitest";
import { generateComboPreview, validateGeneratedComboName } from "@/lib/optimizer/comboGenerator.js";

// 构造覆盖实测、目录、无数据、禁用和越界模型的固定输入。
function createEvidenceInput(overrides = {}) {
  // 返回每次测试均可安全修改的评估和目录数据。
  return {
    targetCapability: "tool",
    models: ["A", "B", "C", "D", "E"],
    assessments: [
      {
        model: "A",
        capability: "tool",
        status: "pass",
        evidenceSource: "probe",
        latencyMs: 120,
        assessedAt: "2026-12-13T00:00:00.000Z",
      },
    ],
    catalogCapabilities: {
      B: { vision: true },
    },
    allowedModels: ["A", "B", "C"],
    manuallyDisabled: ["D"],
    existingNames: [],
    ...overrides,
  };
}

describe("validateGeneratedComboName", () => {
  it("接受 trim 后 1-80 字符的名称并拒绝重名、空名、超长和控制字符", () => {
    // 合法名称应通过校验。
    expect(validateGeneratedComboName("  optimizer-tool  ", ["other"])).toEqual({ valid: true, error: null });
    // 已有组合对象中的同名名称应被识别。
    expect(validateGeneratedComboName("main", [{ name: " main " }])).toEqual({ valid: false, error: "组合名称已存在" });
    // 空字符串和纯空白均不合法。
    expect(validateGeneratedComboName("   ").valid).toBe(false);
    // 80 个字符是允许的上限。
    expect(validateGeneratedComboName("a".repeat(80)).valid).toBe(true);
    // 81 个字符超过长度上限。
    expect(validateGeneratedComboName("a".repeat(81)).valid).toBe(false);
    // 换行等控制字符不能进入组合名称。
    expect(validateGeneratedComboName("bad\nname").valid).toBe(false);
    // 非字符串不能被静默转换为合法名称。
    expect(validateGeneratedComboName(null).valid).toBe(false);
  });

  it("预览保留 trim 后名称并返回重名或非法名称错误，但不自动改名", () => {
    // 使用已存在的名称生成预览。
    const duplicate = generateComboPreview(createEvidenceInput({ name: " optimizer-tool ", existingNames: ["optimizer-tool"] }));
    // 名称本身应去除首尾空白。
    expect(duplicate.name).toBe("optimizer-tool");
    // 默认不得覆盖或绕过已有名称。
    expect(duplicate.nameError).toBe("组合名称已存在");
    // 名称错误不应影响只读候选预览。
    expect(duplicate.models).toEqual(["A", "B", "C"]);
    // 控制字符名称应返回明确错误。
    expect(generateComboPreview(createEvidenceInput({ name: "bad\u0000name" })).nameError).toContain("控制字符");
  });
});

describe("generateComboPreview 分数档位", () => {
  // 构造高档 85、中档 75、低档 65 和一个无评分模型。
  const tierInput = (scoreTier) => ({
    targetCapability: "text",
    scoreDimension: "composite",
    scoreTier,
    models: ["p/high", "p/mid", "p/low", "p/none"],
    assessments: [
      { model: "p/high", capability: "text", score: 85, assessedAt: "2026-12-13T00:00:00.000Z" },
      { model: "p/mid", capability: "text", score: 75, assessedAt: "2026-12-13T00:00:00.000Z" },
      { model: "p/low", capability: "text", score: 65, assessedAt: "2026-12-13T00:00:00.000Z" },
    ],
    maxPerProvider: 2,
    maxTotalModels: 16,
  });

  it("快速档只收 70–79，高级档只收 80+；低于 70 被排除，无评分保留并标注", () => {
    // 快速档保留中档模型；无评分模型保留为候选（限流熔断跳过探针时不整条消失）。
    const fast = generateComboPreview(tierInput("fast"));
    expect(fast.models).toEqual(["p/mid", "p/none"]);
    expect(fast.excluded).toEqual(expect.arrayContaining([
      { model: "p/high", reason: "above_tier_max" },
      { model: "p/low", reason: "below_tier_min" },
    ]));
    // 无评分候选带 unscored 标注，并排在已评分候选之后。
    const unscored = fast.reasons.find((reason) => reason.model === "p/none");
    expect(unscored.unscored).toBe(true);
    expect(fast.evidenceSummary.unscoredModels).toEqual(["p/none"]);
    // 高级档只保留高档模型，中档不能越界进入；无评分同样保留。
    const advanced = generateComboPreview(tierInput("advanced"));
    expect(advanced.models).toEqual(["p/high", "p/none"]);
    expect(advanced.excluded).toContainEqual({ model: "p/mid", reason: "below_tier_min" });
    // 自动档接受两档且低分在前（从低到高）；每供应商上限 2 只影响入选，不影响候选展示。
    const auto = generateComboPreview(tierInput("auto"));
    expect(auto.models).toEqual(["p/mid", "p/high"]);
    expect(auto.excluded).toEqual([{ model: "p/low", reason: "below_tier_min" }]);
    expect(auto.reasons.map((reason) => reason.model)).toEqual(["p/high", "p/mid", "p/none"]);
  });

  it("限流（rate_limited）只标注不排除", () => {
    const input = {
      ...tierInput("auto"),
      models: ["p/limited", "p/ok"],
      assessments: [
        { model: "p/limited", capability: "text", status: "rate_limited", evidenceSource: "probe", assessedAt: "2026-12-18T00:00:00.000Z" },
        { model: "p/ok", capability: "text", score: 88, assessedAt: "2026-12-18T00:00:00.000Z" },
      ],
    };
    const preview = generateComboPreview(input);
    // 限流模型不会出现在 excluded 里。
    expect(preview.excluded).toEqual([]);
    const limited = preview.reasons.find((reason) => reason.model === "p/limited");
    expect(limited.rateLimited).toBe(true);
    // 探针限流且无分 → 标注 unscored，仍然保留在候选列表。
    expect(limited.unscored).toBe(true);
    expect(preview.evidenceSummary.rateLimitedModels).toEqual(["p/limited"]);
  });

  it("两个档位都受每供应商上限和组合总数上限约束", () => {
    // 同一供应商三个高分模型，每供应商上限 2 时只入选两个。
    const input = {
      ...tierInput("advanced"),
      models: ["p/a", "p/b", "p/c"],
      assessments: [
        { model: "p/a", capability: "text", score: 90, assessedAt: "2026-12-13T00:00:00.000Z" },
        { model: "p/b", capability: "text", score: 88, assessedAt: "2026-12-13T00:00:00.000Z" },
        { model: "p/c", capability: "text", score: 86, assessedAt: "2026-12-13T00:00:00.000Z" },
      ],
      maxPerProvider: 2,
    };
    const advanced = generateComboPreview(input);
    expect(advanced.models).toHaveLength(2);
    // 总数上限 1 时同样生效。
    const capped = generateComboPreview({ ...input, maxTotalModels: 1 });
    expect(capped.models).toHaveLength(1);
  });
});

describe("generateComboPreview", () => {
  it("工具生成只把 A 的实测 pass 视为强证据，并排除 D/E", () => {
    // 生成工具能力组合预览。
    const result = generateComboPreview(createEvidenceInput({ name: "tool-preview" }));
    // 实测通过的 A 排第一，B/C 保持原始相对顺序。
    expect(result.models).toEqual(["A", "B", "C"]);
    // 手动禁用和授权范围外的模型不得进入结果。
    expect(result.excluded).toEqual([
      { model: "D", reason: "manually_disabled" },
      { model: "E", reason: "outside_allowed_models" },
    ]);
    // 第一名排名从 1 开始。
    expect(result.reasons[0].rank).toBe(1);
    // A 的工具状态和实测来源可追溯。
    expect(result.reasons[0].capabilityStatuses.tool).toBe("pass");
    // 只有探针实测通过才是强证据。
    expect(result.reasons[0].strongEvidence).toBe(true);
    // A 的证据来源必须保留 probe。
    expect(result.reasons[0].evidenceSources).toEqual(["probe"]);
    // 未提供评估分数时保持 null，不能编造分数。
    expect(result.reasons[0].score).toBeNull();
    // B 的工具状态仍为 unknown，不能因其有视觉目录声明而写成工具强项。
    expect(result.reasons[1].capabilityStatuses.tool).toBe("unknown");
    // C 没有任何工具证据。
    expect(result.reasons[2].evidenceSources).toEqual([]);
    // A 已覆盖目标能力，因此不缺失工具能力。
    expect(result.missingCapabilities).toEqual([]);
    // 摘要中的强模型只有 A。
    expect(result.evidenceSummary.strongModels).toEqual(["A"]);
  });

  it("视觉生成将仅 catalog 声明的 B 前置，但不写成实测强项", () => {
    // 基于同一批候选生成视觉组合。
    const result = generateComboPreview(createEvidenceInput({ targetCapability: "vision", name: "vision-preview" }));
    // 目录支持的 B 优先于没有视觉证据的 A/C。
    expect(result.models).toEqual(["B", "A", "C"]);
    // 第一名是仅目录声明的 B。
    expect(result.reasons[0].model).toBe("B");
    // B 的视觉状态没有实测记录，必须保持 unknown。
    expect(result.reasons[0].capabilityStatuses.vision).toBe("unknown");
    // B 的证据来源只能是 catalog，不能冒充实测。
    expect(result.reasons[0].evidenceSources).toEqual(["catalog"]);
    // catalog 不等于强证据。
    expect(result.reasons[0].strongEvidence).toBe(false);
    // 理由需要明确说明仅有目录声明。
    expect(result.reasons[0].rationale).toContain("仅有 catalog 目录声明，尚无实测通过证据");
    // 目录声明已覆盖视觉能力，因此没有整体缺失项。
    expect(result.missingCapabilities).toEqual([]);
    // 摘要应把 B 放入 catalogOnlyModels。
    expect(result.evidenceSummary.catalogOnlyModels).toEqual(["B"]);
    // 没有任何视觉实测通过模型。
    expect(result.evidenceSummary.strongModels).toEqual([]);
    // 风险标签需要提示目录证据有限。
    expect(result.riskTags).toContain("catalog_only");
    // 风险标签还需要提示缺少强证据。
    expect(result.riskTags).toContain("no_strong_evidence");
  });

  it("无证据时保持原始顺序，并稳定排除空模型和重复模型", () => {
    // 输入包含乱序候选、重复项和空值。
    const result = generateComboPreview({ models: ["B", "A", "C", "A", "", null] });
    // 首次出现的 B/A/C 保留原顺序，重复和空值不进入组合。
    expect(result.models).toEqual(["B", "A", "C"]);
    // 重复模型给出明确排除原因。
    expect(result.excluded).toContainEqual({ model: "A", reason: "duplicate_model" });
    // 空模型给出明确排除原因。
    expect(result.excluded).toContainEqual({ model: "", reason: "empty_model" });
    // 没有任何能力证据时保留目标能力缺失提示。
    expect(result.missingCapabilities).toEqual(["text"]);
  });

  it("同证据等级按真实成功率、延迟和原始顺序排序，缺失成功率不当作零", () => {
    // 准备四个只有流量辅助数据的候选。
    const result = generateComboPreview({
      targetCapability: "text",
      models: ["low", "high", "slow", "fast"],
      trafficStats: [
        { model: "low", successRate: 0.4, latencyMs: 100 },
        { model: "high", successRate: 0.9, latencyMs: 200 },
        { model: "slow", successRate: 0.9, latencyMs: 300 },
        { model: "fast", successRate: 0.9, latencyMs: 100 },
      ],
    });
    // 高成功率组优先，同成功率内低延迟优先，低成功率最后。
    expect(result.models).toEqual(["fast", "high", "slow", "low"]);
    // 流量来源仅作为辅助证据记录。
    expect(result.reasons[0].evidenceSources).toEqual(["traffic"]);
    // 有流量数据不等于文本能力实测通过。
    expect(result.reasons[0].strongEvidence).toBe(false);
    // 另一个输入中只有 zero 有真实零成功率，missing 没有统计。
    const missingRate = generateComboPreview({
      models: ["missing", "zero"],
      trafficStats: { zero: { successRate: 0 } },
    });
    // 缺失成功率不能被当成零而错误后置。
    expect(missingRate.models).toEqual(["missing", "zero"]);
  });

  it("scoreDimension 只按所选综合/图片/音频聚合分排序，不改变目标能力证据", () => {
    // 两个模型都没有实测证据，确保排序差异只来自分数维度。
    const assessments = [
      { model: "a", capability: "text", status: "unknown", evidenceSource: "probe", score: 90 },
      { model: "a", capability: "vision", status: "unknown", evidenceSource: "probe", score: 40 },
      { model: "b", capability: "text", status: "unknown", evidenceSource: "probe", score: 60 },
      { model: "b", capability: "vision", status: "unknown", evidenceSource: "probe", score: 95 },
    ];
    // 综合分 a=90、b=60，低分在前 → b 在前。
    const composite = generateComboPreview({ targetCapability: "text", scoreDimension: "composite", models: ["a", "b"], assessments });
    expect(composite.models).toEqual(["b", "a"]);
    // 图片分 a=40、b=95，切换维度后低分在前 → a 在前。
    const vision = generateComboPreview({ targetCapability: "text", scoreDimension: "vision", models: ["a", "b"], assessments });
    expect(vision.models).toEqual(["a", "b"]);
    // 目标能力仍是 text，unknown 不会被误标为实测强项。
    expect(vision.reasons.every((reason) => reason.strongEvidence === false)).toBe(true);
    expect(vision.scoreDimension).toBe("vision");
  });

  it("手动评分覆盖评估记录并影响排序", () => {
    // 评估记录里 a=90，但手动评分把 a 降到 20、b 提到 80。
    const assessments = [{ model: "a", capability: "text", status: "unknown", evidenceSource: "probe", score: 90 }];
    const scoreOverrides = { a: { composite: 20 }, b: { composite: 80 } };
    const result = generateComboPreview({ targetCapability: "text", scoreDimension: "composite", models: ["a", "b"], assessments, scoreOverrides });
    // 手动评分优先，低分在前 → a 排在 b 前面。
    expect(result.models).toEqual(["a", "b"]);
  });

  it("unknown 和非探针 pass 均不能进入实测强项，真实分数原样保留", () => {
    // U 为 unknown，K 的 pass 仅来自 traffic。
    const result = generateComboPreview({
      targetCapability: "code",
      models: ["U", "K"],
      assessments: [
        { model: "U", capability: "code", status: "unknown", evidenceSource: "probe" },
        { model: "K", capability: "code", status: "pass", evidenceSource: "traffic", score: 0.65 },
      ],
    });
    // 非实测 pass 的 K 排在 unknown 前，但仍不是强证据。
    expect(result.models).toEqual(["K", "U"]);
    // K 的真实评估分数可以保留。
    expect(result.reasons[0].score).toBe(0.65);
    // traffic 来源的 pass 不能标记为实测通过。
    expect(result.reasons[0].strongEvidence).toBe(false);
    // 找到 U 的理由对象。
    const unknownReason = result.reasons.find((reason) => reason.model === "U");
    // U 的状态必须保持 unknown。
    expect(unknownReason.capabilityStatuses.code).toBe("unknown");
    // U 不得被描述为具备实测强项。
    expect(unknownReason.strongEvidence).toBe(false);
    // U 没有分数时仍为 null。
    expect(unknownReason.score).toBeNull();
    // unknown 理由需要明确未验证边界。
    expect(unknownReason.rationale).toContain("暂无 code 的实测通过或目录支持证据");
    // 没有探针 pass 时强模型列表为空。
    expect(result.evidenceSummary.strongModels).toEqual([]);
    // U 应出现在 unknown 模型列表。
    expect(result.evidenceSummary.unknownModels).toContain("U");
    // 缺少实测或目录支持时保留 code 缺失项。
    expect(result.missingCapabilities).toEqual(["code"]);
  });

  it("对象模型、供应商别名和嵌套目录声明可匹配授权与评估", () => {
    // 使用带 provider 和内嵌目录的对象模型。
    const result = generateComboPreview({
      targetCapability: "tool",
      models: [{ id: "p|A", model: "A", name: "A", provider: "p", catalogCapabilities: { tools: { supported: true } } }],
      allowedModels: ["A"],
      assessments: [{ model: "A", capability: "function_calling", status: "unknown", evidenceSource: "probe" }],
    });
    // 对象模型应输出可路由的 id。
    expect(result.models).toEqual(["p|A"]);
    // 工具别名和嵌套目录应被识别为 catalog。
    expect(result.reasons[0].evidenceSources).toContain("catalog");
    // function_calling 评估应归入标准 tool 能力。
    expect(result.reasons[0].capabilityStatuses.tool).toBe("unknown");
  });

  it("同名模型只复用通过证据，不继承其他供应商的失败，并输出技能标签", () => {
    // p/a 有一次真实工具通过，q/a 最近工具失败且代码通过。
    const result = generateComboPreview({
      targetCapability: "tool",
      models: ["p/a", "q/a", "r/other"],
      assessments: [
        { model: "p/a", capability: "tool", status: "pass", evidenceSource: "probe", assessedAt: "2026-12-13T00:00:00.000Z" },
        { model: "q/a", capability: "tool", status: "fail", evidenceSource: "probe", assessedAt: "2026-12-13T01:00:00.000Z" },
        { model: "q/a", capability: "code", status: "pass", evidenceSource: "probe", assessedAt: "2026-12-13T01:00:00.000Z" },
      ],
      catalogCapabilities: { "r/other": { vision: true } },
      extraMembers: 0,
    });
    // 三个不同供应商的代表都必须保留。
    expect(result.models).toEqual(["p/a", "r/other", "q/a"]);
    // p/a 是当前供应商自己的实测通过。
    const primary = result.reasons.find((reason) => reason.model === "p/a");
    expect(primary.strongEvidence).toBe(true);
    expect(primary.skills).toContainEqual(expect.objectContaining({ capability: "tool", level: "verified" }));
    // q/a 的直接失败不能被 p/a 的通过覆盖。
    const failed = result.reasons.find((reason) => reason.model === "q/a");
    expect(failed.capabilityStatuses.tool).toBe("fail");
    expect(failed.strongEvidence).toBe(false);
    expect(failed.skills).toContainEqual(expect.objectContaining({ capability: "code", level: "verified" }));
    // 没有直接工具记录的 r/other 可以复用范围外同名记录；这里改用单独输入验证。
    const reused = generateComboPreview({
      targetCapability: "tool",
      models: ["q/a"],
      assessments: [{ model: "p/a", capability: "tool", status: "pass", evidenceSource: "probe" }],
    }).reasons[0];
    // 同名记录只标记为参考，不冒充 q/a 实测。
    expect(reused.strongEvidence).toBe(false);
    expect(reused.reusedEvidence).toBe(true);
    expect(reused.evidenceLevel).toBe("reused_name");
    expect(reused.skills).toContainEqual(expect.objectContaining({ capability: "tool", level: "reused", sourceModel: "p/a" }));
    // 目录视觉能力也进入技能标签，但等级不能写成实测。
    const catalog = result.reasons.find((reason) => reason.model === "r/other");
    expect(catalog.skills).toContainEqual(expect.objectContaining({ capability: "vision", level: "catalog" }));
  });

  it("默认保证每个供应商一个代表并限制额外备用，显式 all 才返回全部", () => {
    // 三个供应商共七个候选，其中两个是同名副本。
    const models = ["p/a", "p/b", "p/c", "q/a", "q/d", "r/e", "r/f"];
    const input = {
      targetCapability: "text",
      models,
      // q/d 有实测通过而 q/a 没有，确保 q 供应商代表是 q/d。
      assessments: models.filter((model) => model !== "q/a").map((model) => ({ model, capability: "text", status: "pass", evidenceSource: "probe" })),
      extraMembers: 1,
    };
    // 三个供应商代表加一个不同名备用，共四个成员。
    const result = generateComboPreview(input);
    expect(result.models).toHaveLength(4);
    expect(new Set(result.reasons.filter((reason) => reason.selected).map((reason) => reason.provider))).toEqual(new Set(["p", "q", "r"]));
    // p/a 已作为同名代表后，q/a 不应占用额外的不同名备用名额。
    expect(result.models).not.toContain("q/a");
    // 裁剪原因和供应商/成本摘要可追溯。
    expect(result.omittedByCost.length).toBe(3);
    expect(result.selectionPolicy).toMatchObject({ providerCount: 3, extraMembers: 1, selectedCount: 4, omittedCount: 3 });
    expect(result.selectionPolicy.note).toContain("决策请求");
    expect(result.reasons.find((reason) => reason.selected === false).selectionReason).toBeTruthy();
    // 显式全量时保留所有合格模型，不做数量裁剪。
    const all = generateComboPreview({ ...input, extraMembers: "all" });
    expect(all.models).toHaveLength(models.length);
    expect(new Set(all.models)).toEqual(new Set(models));
    expect(all.omittedByCost).toEqual([]);
    expect(all.selectionPolicy.mode).toBe("all");
  });

  it("供应商很多时先保留全部代表，额外备用受八成员软预算压缩", () => {
    // 九个供应商各有两个不同模型，用户请求两个额外备用。
    const models = Array.from({ length: 9 }, (_, index) => `p${index}/a${index}`);
    const result = generateComboPreview({ models, extraMembers: 2 });
    // 九个供应商代表不能因总预算被丢弃，额外备用压缩为 0。
    expect(result.models).toEqual(models);
    expect(result.selectionPolicy).toMatchObject({ providerCount: 9, requestedExtra: 2, extraMembers: 0, budgetLimited: true });
    expect(result.selectionPolicy.note).toContain("软预算");
  });

  it("全局禁用和组合内软禁用均不进入生成结果", () => {
    // p/b 被全局禁用，p/c 只在当前组合中软禁用。
    const result = generateComboPreview({
      models: ["p/a", "p/b", "p/c", "p/d"],
      manuallyDisabled: { p: ["b"] },
      comboDisabledModels: ["p/c"],
      extraMembers: "all",
    });
    // 只有未禁用成员进入组合。
    expect(result.models).toEqual(["p/a", "p/d"]);
    // 两种禁用原因分别保留，便于界面解释。
    expect(result.excluded).toContainEqual({ model: "p/b", reason: "manually_disabled" });
    expect(result.excluded).toContainEqual({ model: "p/c", reason: "combo_disabled" });
  });

  it("全部候选被排除或没有输入时返回空集合和缺失能力且不抛异常", () => {
    // 所有模型分别因禁用和越界而不合格。
    const result = generateComboPreview({
      targetCapability: "vision",
      models: ["D", "E"],
      allowedModels: [],
      manuallyDisabled: ["D"],
    });
    // 空候选必须返回空模型数组。
    expect(result.models).toEqual([]);
    // 没有理由项。
    expect(result.reasons).toEqual([]);
    // 缺失能力仍需保留。
    expect(result.missingCapabilities).toEqual(["vision"]);
    // 两个模型都应有排除原因。
    expect(result.excluded).toHaveLength(2);
    // 空集合需要明确风险标签。
    expect(result.riskTags).toContain("no_eligible_models");
    // 完全缺省参数也应安全返回。
    expect(generateComboPreview().models).toEqual([]);
    // 未知目标能力不能被静默当成已支持能力。
    expect(generateComboPreview({ targetCapability: "smell", models: [] }).riskTags).toContain("unsupported_target_capability");
  });

  it("直接 text 评估 fail 的模型被排除，rate_limited 和 reusedFrom 模型保留", () => {
    // 场景：p/fail 的 text 直接评估 fail（找不到/鉴权错误），应被排除；
    // p/rate 的 text 评估 rate_limited（临时），应保留；
    // q/reuse 的 text 只有 reusedFrom 记录（同名 pass），应保留。
    const result = generateComboPreview({
      targetCapability: "text",
      models: ["p/fail", "p/rate", "q/reuse"],
      assessments: [
        // 直接 text 评估 fail → 永久不可用，排除。
        { model: "p/fail", capability: "text", status: "fail", evidenceSource: "probe", assessedAt: "2026-12-14T00:00:00.000Z" },
        // 直接 text 评估 rate_limited → 临时问题，保留。
        { model: "p/rate", capability: "text", status: "rate_limited", evidenceSource: "probe", assessedAt: "2026-12-14T00:00:00.000Z" },
        // 只有 reusedFrom 记录（同名 pass）→ 没有直接评估，保留让后续评估覆盖。
        { model: "other/reuse", capability: "text", status: "pass", evidenceSource: "probe", assessedAt: "2026-12-14T00:00:00.000Z" },
      ],
    });
    // p/fail 必须被排除且 reason 正确。
    const failExcluded = result.excluded.find((item) => item.model === "p/fail");
    expect(failExcluded).toBeTruthy();
    expect(failExcluded.reason).toBe("unavailable_failed_probe");
    // p/rate 和 q/reuse 不应在 excluded 里。
    expect(result.excluded.find((item) => item.model === "p/rate")).toBeFalsy();
    expect(result.excluded.find((item) => item.model === "q/reuse")).toBeFalsy();
  });

  it("跨供应商同名 text fail 不互杀，provider 不匹配的评估不应用来排除", () => {
    // p/a 的 text 评估 fail，但 q/a 没有自己的 text 评估。
    // indexAssessments 会因 provider 不匹配而不把 p/a 的评估挂到 q/a 的 latestAssessments 上。
    // 所以 q/a 不会被排除，它的 text 能力是 unknown 状态。
    const result = generateComboPreview({
      targetCapability: "text",
      models: ["p/a", "q/a"],
      assessments: [
        // p/a 的 text 直接评估 fail（带 provider=p）。
        { model: "p/a", provider: "p", capability: "text", status: "fail", evidenceSource: "probe", assessedAt: "2026-12-14T00:00:00.000Z" },
      ],
    });
    // p/a 被排除。
    expect(result.excluded.find((item) => item.model === "p/a")?.reason).toBe("unavailable_failed_probe");
    // q/a 保留（它没有自己的 text 评估 → text unknown → 不被排除）。
    expect(result.excluded.find((item) => item.model === "q/a")).toBeFalsy();
    // q/a 的 text 状态保持 unknown（不受 p/a fail 影响）。
    const qaReason = result.reasons.find((reason) => reason.model === "q/a");
    expect(qaReason?.capabilityStatuses.text).toBe("unknown");
  });

  it("同时有 text fail 但 tool pass 的模型也被排除（text 是可用性探针，不看其他能力）", () => {
    // 场景：某模型 text 能力直接 fail（路由可达性存疑），但 tool 能力单独 pass。
    // 当前设计决策：text 是最便宜的可用性探针，text fail = 模型不可用，一刀切排除。
    // 理由：如果连最简单的 text probe 都 fail，说明路由/鉴权/模型存在性有根本问题；
    // tool pass 可能只是某次历史记录，不能抵消这个根本问题。
    const result = generateComboPreview({
      targetCapability: "tool",
      models: ["p/broken", "p/ok"],
      assessments: [
        // p/broken：text fail 但 tool pass（矛盾状态，text 优先级更高）。
        { model: "p/broken", capability: "text", status: "fail", evidenceSource: "probe", assessedAt: "2026-12-14T00:00:00.000Z" },
        { model: "p/broken", capability: "tool", status: "pass", evidenceSource: "probe", assessedAt: "2026-12-14T00:00:00.000Z" },
        // p/ok 正常通过 text 和 tool。
        { model: "p/ok", capability: "text", status: "pass", evidenceSource: "probe", assessedAt: "2026-12-14T00:00:00.000Z" },
        { model: "p/ok", capability: "tool", status: "pass", evidenceSource: "probe", assessedAt: "2026-12-14T00:00:00.000Z" },
      ],
    });
    // p/broken 被排除，即使 tool 能力自己 pass 了。
    expect(result.excluded.find((item) => item.model === "p/broken")?.reason).toBe("unavailable_failed_probe");
    // p/ok 正常入组合。
    expect(result.models).toContain("p/ok");
    expect(result.excluded.find((item) => item.model === "p/ok")).toBeFalsy();
  });

  it("text 评估 error 和 unsupported 状态也触发排除，pass/unknown/timeout 保留", () => {
    // 覆盖所有状态分支的排除/保留决策：
    // 排除：fail, failed, unsupported, error（后两者与 fail 同等处理）
    // 保留：pass, unknown, rate_limited, timeout（临时问题或不确定）
    const result = generateComboPreview({
      targetCapability: "text",
      models: ["p/error", "p/unsupported", "p/pass", "p/unknown", "p/timeout", "p/none"],
      assessments: [
        { model: "p/error", capability: "text", status: "error", evidenceSource: "probe", assessedAt: "2026-12-14T00:00:00.000Z" },
        { model: "p/unsupported", capability: "text", status: "unsupported", evidenceSource: "probe", assessedAt: "2026-12-14T00:00:00.000Z" },
        { model: "p/pass", capability: "text", status: "pass", evidenceSource: "probe", assessedAt: "2026-12-14T00:00:00.000Z" },
        { model: "p/unknown", capability: "text", status: "unknown", evidenceSource: "probe", assessedAt: "2026-12-14T00:00:00.000Z" },
        { model: "p/timeout", capability: "text", status: "timeout", evidenceSource: "probe", assessedAt: "2026-12-14T00:00:00.000Z" },
        // p/none 没有 text 评估 → 保留。
      ],
      // 只有 error 和 unsupported 应该被排除。
    });
    expect(result.excluded.map((item) => item.model).sort()).toEqual(["p/error", "p/unsupported"]);
    // 其他四个都保留（没有在 excluded 里出现）。
    const excludedSet = new Set(result.excluded.map((item) => item.model));
    ["p/pass", "p/unknown", "p/timeout", "p/none"].forEach((model) => {
      expect(excludedSet.has(model)).toBe(false);
    });
    // pass 模型应正常入最终组合。
    expect(result.models).toContain("p/pass");
  });

  it("生成只按档位过滤分数，额外的 minScore 参数不再生效", () => {
    // 高分、低分和没有分数的模型各一个。
    const result = generateComboPreview({
      targetCapability: "text",
      scoreDimension: "composite",
      // 旧参数被删除后即使被外部传入也不能再过滤候选。
      minScore: 50,
      models: ["p/high", "p/low", "p/none"],
      assessments: [
        { model: "p/high", capability: "text", status: "pass", evidenceSource: "probe", score: 80 },
        { model: "p/low", capability: "text", status: "pass", evidenceSource: "probe", score: 30 },
      ],
    });
    // 未指定档位时不做分数过滤，三个模型都保留。
    expect(new Set(result.models)).toEqual(new Set(["p/high", "p/low", "p/none"]));
    expect(result.excluded.some((item) => item.reason === "below_min_score")).toBe(false);
  });

  it("每供应商和组合总数上限可配置，显式全量也受上限约束", () => {
    // 两个供应商共五个候选。
    const models = ["p/a", "p/b", "p/c", "q/a", "q/b"];
    const result = generateComboPreview({ models, extraMembers: "all", maxPerProvider: 2, maxTotalModels: 3 });
    // 总数不超过 3，p 最多 2 个，其余名额留给 q。
    expect(result.models).toHaveLength(3);
    expect(result.models.filter((model) => model.startsWith("p/"))).toHaveLength(2);
    expect(result.models.filter((model) => model.startsWith("q/"))).toHaveLength(1);
    // 上限回显在策略摘要中，未入选原因可追溯。
    expect(result.selectionPolicy).toMatchObject({ maxPerProvider: 2, maxTotalModels: 3 });
    expect(result.omittedByCost.some((item) => item.reason.includes("上限"))).toBe(true);
  });
});
