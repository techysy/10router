// 快速验证关键模型的分数匹配是否正确
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const toFileURL = p => pathToFileURL(p).href;

const { matchDefaultBase } = await import(toFileURL(path.join(ROOT, "src/lib/optimizer/capabilityScore.js")));
const { getDefaultCapabilityScore } = await import(toFileURL(path.join(ROOT, "src/lib/optimizer/capabilityScore.js")));

function show(provider, modelId, expectedComp, expectedVis) {
  const base = matchDefaultBase(provider, modelId);
  const comp = base?.composite ?? "null";
  const vis = base?.vision ?? "null";
  const audio = base?.audio ?? "null";
  let status = "✅";
  if (expectedComp != null && comp !== expectedComp) status = "❌";
  console.log(`${status} ${provider.padEnd(12)} ${modelId.padEnd(48)} comp=${String(comp).padEnd(5)} vis=${String(vis).padEnd(5)} audio=${String(audio).padEnd(4)}${expectedComp != null ? ` (期望 comp=${expectedComp})` : ""}`);
}

console.log("========== 关键验证点 ==========\n");

console.log("--- 1. GPT mini/nano 应该命中 mini pattern (82) ---");
show("openai", "gpt-5.4-mini", 82);
show("openai", "gpt-5.4-nano", 82);
show("openai", "gpt-5.5-mini", 82);
show("openai", "gpt-4.1-mini", 82);
show("openai", "gpt-4o-mini", null, 90);

console.log("\n--- 2. GPT 主版本 ---");
show("openai", "gpt-5.4", 95, 94);
show("openai", "gpt-5.5", 95, 94);
show("openai", "gpt-5.6-sol", 95, 94);
show("openai", "gpt-6-sol", 98, 96);
show("openai", "gpt-6.1-astra", 98, 96);
show("openai", "gpt-6.2-sol", 98, 96);
show("openai", "gpt-4.1", 95, 94);

console.log("\n--- 3. GPT O 系列推理 ---");
show("openai", "o1", 94);
show("openai", "o3", 94);
show("openai", "o3-mini", 82);

console.log("\n--- 4. Gemini flash-lite 应该命中 lite (85) 而非 flash (90) ---");
show("google", "gemini-3.1-flash-lite", 85, 87);
show("google", "gemini-3.5-flash-lite", 85, 87);

console.log("\n--- 5. Gemini 主版本 ---");
show("google", "gemini-3.8-flash", 90, 92);
show("google", "gemini-3.1-pro", 92, 93);
show("google", "gemini-4-argon", 95, 97);
show("google", "gemini-3-flash", 87, 89);

console.log("\n--- 6. GLM flash 应该命中 flash (82) 而非主版本 (89) ---");
show("glm", "glm-5.3-flash", 82, 80);
show("glm", "glm-5.4", 92, 86);
show("glm", "glm-5.3", 89, 84);
show("glm", "glm-4.7-flash", 82, 80);

console.log("\n--- 7. Qwen flash ---");
show("qwen", "qwen3.8-flash", 86, 84);
show("qwen", "qwen3.8-max", 94, 90);

console.log("\n--- 8. DeepSeek ---");
show("deepseek", "deepseek-v4-pro", 94);
show("deepseek", "deepseek-flash", 90);
show("deepseek", "deepseek-v4-flash", 90);
show("deepseek", "deepseek-chat", 84);

console.log("\n--- 9. 音频模型 audio 分数 ---");
show("google", "nova-3", null, null);
show("minimax", "speech-2.8-hd", null, null);
show("elevenlabs", "eleven_turbo_v2_5", null, null);
show("cartesia", "cartesia-sonic-2", null, null);
show("fish", "fish-speech-v3", null, null);
show("deepgram", "deepgram-nova-2", null, null);
show("assemblyai", "assemblyai-aura", null, null);
show("whisper", "whisper-large-v3", null, null);

console.log("\n--- 10. Hunyuan (之前无 pattern) ---");
show("tencent", "hunyuan-hy4", 88, 84);
show("tencent", "hunyuan-lite", 88, 84);
