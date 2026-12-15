import fs from "node:fs";
import path from "node:path";

const data = JSON.parse(fs.readFileSync(path.join(process.cwd(), "scripts", "models-for-rescore.json"), "utf8"));

const byComp = {};
for (const m of data) {
  if (m.composite == null) continue;
  const band = Math.floor(m.composite / 10) * 10;
  byComp[band] = (byComp[band] || 0) + 1;
}
console.log("--- composite 分数分布 ---");
Object.entries(byComp).sort((a, b) => Number(b[0]) - Number(a[0])).forEach(([b, c]) => {
  const range = b.padStart(4) + "-" + (Number(b) + 9);
  console.log(`  ${range}: ${c} 个模型`);
});

const visionOnly = data.filter(m => m.composite == null && m.vision != null).length;
const audioCount = data.filter(m => m.audio != null).length;
const compCount = data.filter(m => m.composite != null).length;
console.log(`\n有 composite: ${compCount} / ${data.length}`);
console.log(`仅 vision 有分 (composite=null): ${visionOnly}`);
console.log(`有 audio 评分: ${audioCount}`);
console.log(`完全无分: ${data.filter(m => m.composite == null && m.vision == null && m.audio == null).length}`);
