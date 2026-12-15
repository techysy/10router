import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const toFileURL = p => pathToFileURL(p).href;

const { DEFAULT_SCORE_BASES } = await import(toFileURL(path.join(ROOT, "src/lib/optimizer/defaultCapabilityScores.js")));

console.log("✅ 模块导入成功");
console.log(`条目数: ${DEFAULT_SCORE_BASES.length}`);

const providers = new Set(DEFAULT_SCORE_BASES.map(b => b.provider));
console.log(`覆盖 provider 数: ${providers.size}`);

// 验证每条 pattern 都是有效 regex/string
let err = 0;
for (const base of DEFAULT_SCORE_BASES) {
  for (const p of base.patterns) {
    if (!(p instanceof RegExp) && typeof p !== "string") {
      console.log(`❌ 无效 pattern: ${p} 在 provider: ${base.provider}`);
      err++;
    }
  }
}
console.log(`无效 pattern 数: ${err}`);

// 验证每个条目至少有 composite/vision/audio 之一
let noScore = 0;
for (const base of DEFAULT_SCORE_BASES) {
  if (base.composite == null && base.vision == null && base.audio == null) {
    console.log(`⚠️ provider ${base.provider} 有条目三个分数都是 null`);
    noScore++;
  }
}
console.log(`全 null 条目数: ${noScore}`);

// 打印各 provider 覆盖条目数
console.log("\n--- 各 provider 条目数 ---");
const byProvider = {};
for (const base of DEFAULT_SCORE_BASES) {
  (byProvider[base.provider] ||= []).push(base);
}
for (const [p, list] of Object.entries(byProvider).sort((a, b) => b[1].length - a[1].length)) {
  console.log(`  ${p.padEnd(20)} ${list.length} 条`);
}
