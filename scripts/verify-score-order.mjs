// 验证 pattern 顺序问题导致 mini/nano、flash 与 full 同分的模型
import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const toFileURL = p => pathToFileURL(p).href;

const { PROVIDER_MODELS } = await import(toFileURL(path.join(ROOT, "open-sse/providers/index.js")));
const { DEFAULT_SCORE_BASES } = await import(toFileURL(path.join(ROOT, "src/lib/optimizer/defaultCapabilityScores.js")));

const EXCLUDED_KINDS = new Set(["embedding", "tts", "stt", "image", "music", "rerank"]);

// 模拟 matchDefaultBase 逻辑
function matchBase(provider, modelId) {
  const pl = String(provider || "").toLowerCase();
  const ml = String(modelId).toLowerCase();
  for (const base of DEFAULT_SCORE_BASES) {
    const providerHint = base.provider ? pl.includes(base.provider) || base.provider.includes(pl) : true;
    if (!providerHint) continue;
    for (const pat of base.patterns) {
      if (pat instanceof RegExp) { if (pat.test(ml)) return base; }
      else if (typeof pat === "string") { if (ml.includes(pat.toLowerCase())) return base; }
    }
  }
  return null;
}

// 收集所有 chat 模型
const allModels = [];
for (const [provider, models] of Object.entries(PROVIDER_MODELS)) {
  if (!Array.isArray(models)) continue;
  for (const m of models) {
    if (m.kind && EXCLUDED_KINDS.has(m.kind)) continue;
    allModels.push({ provider, modelId: m.id, modelName: m.name || m.id });
  }
}

// 问题1：mini/nano 变体应该匹配 mini pattern 但被主版本 pattern 抢先
const miniNanoScores = [];
for (const m of allModels) {
  const id = m.modelId.toLowerCase();
  if (!id.includes("mini") && !id.includes("nano")) continue;
  const base = matchBase(m.provider, m.modelId);
  // 找 mini/nano 专属 pattern
  const miniBase = DEFAULT_SCORE_BASES.find(b => b.patterns.some(p => (p instanceof RegExp ? p.test(id) : id.includes(p.toLowerCase()))));
  miniNanoScores.push({ provider: m.provider, modelId: m.modelId, modelName: m.modelName, actualComposite: base?.composite, actualVision: base?.vision, matchedPattern: base?.patterns?.map(String).join(" | ") });
}

// 问题2：flash/lite/air 轻量变体被主版本 pattern 抢先
const flashScores = [];
for (const m of allModels) {
  const id = m.modelId.toLowerCase();
  if (!id.includes("flash") && !id.includes("lite") && !id.includes("air")) continue;
  const base = matchBase(m.provider, m.modelId);
  flashScores.push({ provider: m.provider, modelId: m.modelId, modelName: m.modelName, actualComposite: base?.composite, actualVision: base?.vision });
}

// 按 provider 分组打印
function printGroup(title, rows) {
  console.log(`\n===== ${title} (${rows.length}) =====`);
  const byProvider = {};
  for (const r of rows) {
    (byProvider[r.provider] ||= []).push(r);
  }
  for (const [p, list] of Object.entries(byProvider).sort((a, b) => b[1].length - a[1].length)) {
    console.log(`\n  [${p}] ${list.length} 个`);
    for (const r of list.slice(0, 15)) {
      console.log(`    ${r.modelId.padEnd(50)} composite=${String(r.actualComposite ?? "null").padEnd(4)} vision=${r.actualVision ?? "null"}`);
    }
    if (list.length > 15) console.log(`    ... and ${list.length - 15} more`);
  }
}

printGroup("MINI/NANO 变体", miniNanoScores);
printGroup("FLASH/LITE/AIR 变体", flashScores);
