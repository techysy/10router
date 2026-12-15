// 导出所有供应商的模型列表及其当前评分
// 用法：node scripts/export-models-score.mjs

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const toFileURL = p => pathToFileURL(p).href;

// 动态 import PROVIDER_MODELS（这是 registry 构建的完整模型表）
const { PROVIDER_MODELS } = await import(toFileURL(path.join(ROOT, "open-sse/providers/index.js")));
// 动态 import 默认评分匹配函数
const { getDefaultCapabilityScore } = await import(toFileURL(path.join(ROOT, "src/lib/optimizer/capabilityScore.js")));

// 定义过滤掉的模型类型（非对话主模型）
const EXCLUDED_KINDS = new Set(["embedding", "tts", "stt", "image", "music", "rerank"]);

// 收集所有模型
const rows = [];

for (const [providerAlias, models] of Object.entries(PROVIDER_MODELS)) {
  if (!Array.isArray(models)) continue;
  for (const m of models) {
    // 跳过非对话类模型（只保留 kind 为 undefined、null 或非排除类型的主模型）
    if (m.kind && EXCLUDED_KINDS.has(m.kind)) continue;
    // 匹配默认评分（composite/vision/audio）
    const composite = getDefaultCapabilityScore(providerAlias, m.id, "composite");
    const vision = getDefaultCapabilityScore(providerAlias, m.id, "vision");
    const audio = getDefaultCapabilityScore(providerAlias, m.id, "audio");
    rows.push({
      provider: providerAlias,
      modelId: m.id,
      modelName: m.name || m.id,
      kind: m.kind || "chat",
      composite: composite,
      vision: vision,
      audio: audio,
    });
  }
}

// 按 provider → modelId 排序
rows.sort((a, b) => {
  if (a.provider !== b.provider) return a.provider.localeCompare(b.provider);
  return a.modelId.localeCompare(b.modelId);
});

// 输出 JSON
const outPath = path.join(ROOT, "scripts/models-for-rescore.json");
fs.writeFileSync(outPath, JSON.stringify(rows, null, 2), "utf-8");

// 同时输出 CSV（方便用户用 Excel 打开）
const csvPath = path.join(ROOT, "scripts/models-for-rescore.csv");
const header = "provider,modelId,modelName,kind,composite,vision,audio\n";
const lines = rows.map(r =>
  [
    r.provider,
    r.modelId,
    (r.modelName || "").replace(/"/g, '""'),
    r.kind,
    r.composite ?? "",
    r.vision ?? "",
    r.audio ?? "",
  ].map(v => `"${v}"`).join(",")
).join("\n");
fs.writeFileSync(csvPath, header + lines + "\n", "utf-8");

// 控制台汇总
const providers = new Set(rows.map(r => r.provider));
const noScore = rows.filter(r => r.composite == null && r.vision == null && r.audio == null);
const noComposite = rows.filter(r => r.composite == null);
console.log(`✅ 导出完成`);
console.log(`   供应商数: ${providers.size}`);
console.log(`   模型总数: ${rows.length}`);
console.log(`   无任何评分的模型: ${noScore.length}`);
console.log(`   无综合评分(composite)的模型: ${noComposite.length}`);
console.log(`   JSON: ${outPath}`);
console.log(`   CSV:  ${csvPath}`);
