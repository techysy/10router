// 用户输入的模型评分入口。
// 原始设计是从 probe status（pass/fail/rate_limited）+ latency 自动派生 0-100 分；
// 现改为 **只读 optimizer_assessments.score 字段**，由用户或外部 AI 手动写入。
// 当 score 为 null 时不做任何派生——保持评分缺失，不在运行时猜测。
// 唯一的 fallback：当 assessments 完全没有 score 记录时，用 defaultCapabilityScores.js
// 的静态基座级默认评分表按 provider + modelId 模式匹配兜底。

import { DEFAULT_SCORE_BASES } from "./defaultCapabilityScores.js";

// 有效的能力分组：text/code/tool 合并为 composite（综合分）；vision/audio 保留单独分。
// 其他能力（structured/pdf/video）在综合分里不参与，单独也不追踪。
export const SCORE_CAPABILITY_GROUPS = {
  composite: ["text", "code", "tool"],
  vision: ["vision"],
  audio: ["audio"],
};

// 判断评估记录是否由真实可达性探针产出（而不是手动写的评分）。
function isProbeAssessment(assessment) {
  return assessment && assessment.evidenceSource === "probe" && typeof assessment.score !== "number";
}

// 优先返回用户/外部 AI 写入的 score；score 缺失且是 probe 时 fallback 返回 null（不派生）。
export function scoreAssessment(assessment) {
  if (!assessment || typeof assessment !== "object") return null;
  // 有效 score 直接返回，夹取到 0-100。
  if (typeof assessment.score === "number" && Number.isFinite(assessment.score)) {
    return Math.max(0, Math.min(100, Math.round(assessment.score)));
  }
  // probe 记录但无 score：返回 null，不再自动派生。
  return null;
}

// 从一组评估记录聚合出 (model, capability) → 分数的映射。
// 同一 (model, capability) 可能有多次评估（用户可能更新评分），取最近一次有 score 的。
export function aggregateModelCapabilityScores(assessments = []) {
  // 按评估时间从旧到新排序，新记录覆盖旧记录。
  const sorted = [...assessments].sort((a, b) => Date.parse(a.assessedAt || 0) - Date.parse(b.assessedAt || 0));
  const map = new Map();
  for (const assessment of sorted) {
    const model = String(assessment.model || "").trim();
    const capability = String(assessment.capability || "").trim();
    if (!model || !capability) continue;
    const score = scoreAssessment(assessment);
    if (score == null) continue;
    const key = `${model}|${capability}`;
    map.set(key, { score, assessedAt: assessment.assessedAt, source: assessment.evidenceSource });
  }
  return map;
}

// ============ 默认评分表 fallback ============

// 在 DEFAULT_SCORE_BASES 里找 provider + modelId 命中任意 pattern 的基座条目。
// provider 匹配是宽松的：先精确相等，再检查 base.provider 是否出现在 provider 里（子串）。
// 真正决定匹配的是 modelId 的 patterns——provider 只是用来缩小范围，不命中也不阻碍 pattern 匹配。
// 找到第一条就返回（DEFAULT_SCORE_BASES 已按优先级排好序）。
export function matchDefaultBase(provider, modelId) {
  if (!modelId) return null;
  const pl = String(provider || "").toLowerCase();
  const ml = String(modelId).toLowerCase();
  // 完整 ID 是「provider/模型名」，而 patterns 里大量用 ^...$ 锚定裸模型名。
  // 两个候选串都试：完整 ID 匹配带前缀语义的 pattern（如 /zai.*glm-?5/i），
  // 叶子名匹配锚定裸名的 pattern（如 /^dmodel$/i）。两者取首个命中，保持数组顺序语义。
  const candidates = [ml, ml.split("/").pop()];
  for (const base of DEFAULT_SCORE_BASES) {
    // 有 provider 时先过一层子串匹配；没 provider 或不命中也继续尝试 pattern。
    const providerHint = base.provider ? pl.includes(base.provider) || base.provider.includes(pl) : true;
    if (!providerHint) continue;
    for (const pat of base.patterns) {
      if (pat instanceof RegExp) {
        if (candidates.some((c) => pat.test(c))) return base;
      } else if (typeof pat === "string") {
        if (candidates.some((c) => c.includes(pat.toLowerCase()))) return base;
      }
    }
  }
  // provider hint 挡掉了所有 base 时，退回到只看 modelId pattern 兜底。
  for (const base of DEFAULT_SCORE_BASES) {
    for (const pat of base.patterns) {
      if (pat instanceof RegExp) {
        if (candidates.some((c) => pat.test(c))) return base;
      } else if (typeof pat === "string") {
        if (candidates.some((c) => c.includes(pat.toLowerCase()))) return base;
      }
    }
  }
  return null;
}

// 根据 provider + modelId + capability 查默认评分表，返回 0-100 数字或 null。
// capability 支持 "composite" / "vision" / "audio"，对应 DEFAULT_SCORE_BASES 条目上的同名字段。
export function getDefaultCapabilityScore(provider, modelId, capability) {
  const base = matchDefaultBase(provider, modelId);
  if (!base) return null;
  const val = base[capability];
  return typeof val === "number" ? val : null;
}

// 把 raw capability 分（text/code/tool/vision/audio）聚合成最终评分结构：
//   { composite: 平均分 | null, vision: score | null, audio: score | null }
// composite 只取 text/code/tool 三个分数的平均值，其他能力不参与。
// 当某个分组在 scoreMap 里完全没有记录时，若提供了 provider 参数则用默认评分表兜底。
export function buildCapabilityScores(scoreMap, model, provider) {
  const scores = {};
  for (const [groupName, capabilities] of Object.entries(SCORE_CAPABILITY_GROUPS)) {
    const groupScores = [];
    for (const capability of capabilities) {
      const entry = scoreMap.get(`${model}|${capability}`);
      if (entry?.score != null) groupScores.push(entry.score);
    }
    if (groupScores.length) {
      scores[groupName] = Math.round(groupScores.reduce((sum, s) => sum + s, 0) / groupScores.length);
    } else if (provider) {
      // assessments 完全没有 score 记录 → 用默认评分表 fallback
      scores[groupName] = getDefaultCapabilityScore(provider, model, groupName);
    } else {
      scores[groupName] = null;
    }
  }
  return scores;
}

// 读取某个模型在一组能力上的平均能力分。
// 保持向后兼容调用方（optimizerPolicy.js、comboGenerator.js 的旧签名）。
export function modelAverageCapabilityScores(model, capabilities, scoreMap) {
  let total = 0;
  let count = 0;
  for (const capability of capabilities) {
    const key = `${model}|${capability}`;
    const entry = scoreMap.get(key);
    if (entry?.score != null) {
      total += entry.score;
      count += 1;
    }
  }
  return count > 0 ? Math.round(total / count) : null;
}

// 将用户在面板中手动编辑的评分写入 scoreMap，覆盖评估记录与默认评分表。
// composite 通过 text/code/tool 三个能力写入同一个值，使 buildCapabilityScores 的平均结果等于用户输入。
export function applyManualScoreOverrides(scoreMap, overrides, assessedAt = new Date().toISOString()) {
  // 非对象配置没有任何覆盖。
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) return scoreMap;
  // 逐个模型写入三类评分。
  for (const [model, values] of Object.entries(overrides)) {
    // 模型 ID 必须非空，评分必须是普通对象。
    if (!model || !values || typeof values !== "object" || Array.isArray(values)) continue;
    // 综合分写入 text/code/tool，保持与 buildCapabilityScores 的分组口径一致。
    const composite = values.composite;
    if (typeof composite === "number" && Number.isFinite(composite)) {
      const score = Math.max(0, Math.min(100, Math.round(composite)));
      for (const capability of SCORE_CAPABILITY_GROUPS.composite) scoreMap.set(`${model}|${capability}`, { score, assessedAt, source: "manual" });
    }
    // 图片与音频各自独立写入。
    for (const group of ["vision", "audio"]) {
      const value = values[group];
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      scoreMap.set(`${model}|${group}`, { score: Math.max(0, Math.min(100, Math.round(value))), assessedAt, source: "manual" });
    }
  }
  return scoreMap;
}
