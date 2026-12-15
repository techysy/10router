// 默认模型能力评分：基座级模式匹配，覆盖 provider 的同系列变体。
// 分数来源：AI 重新评估（2026-12-15 版本），0-100；null 表示不适用。
// registry 有新模型加入时，按基座名匹配自动套用对应分数。
//
// 匹配逻辑：provider 用小写精确匹配；modelId 先转 lowercase 后逐条尝试 patterns 中
// 的 regex 或字符串子串（大小写无关），命中第一条就采用。
//
// ⚠️ 关键排序原则：更具体的 pattern 必须放在更宽泛的 pattern 前面。
// 比如 mini/nano 变体 pattern 必须在 GPT-5.4 主版本 pattern 之前，否则
// "gpt-5.4-mini" 会先匹配到 /gpt-5(\.|-)?4/i 拿到 full 分数 95，而非 mini 分数 82。

// 每个条目：{ provider, patterns: [ /regex/, "keyword" ], composite, vision, audio }
// composite = 综合分（text/code/tool 平均）；vision/audio 单独分；null = 不适用。
// 顺序按 provider 分组：OpenAI → Anthropic → Google → 国产 → 开源 → 视觉生成 → 音频 → Cloudflare/Fireworks。
export const DEFAULT_SCORE_BASES = [
  // ============ OpenAI ============
  // ① mini/nano 轻量变体（必须在所有主版本之前，防止被抢先匹配）
  { provider: "openai", patterns: [/gpt-.*mini/i, /gpt-.*nano/i], composite: 82, vision: 80 },
  // O 系列 mini/nano（o3-mini / o4-mini 等推理轻量版）
  { provider: "openai", patterns: [/^o.*mini/i, /^o.*nano/i], composite: 84, vision: null },
  // GPT-6 顶级系列（Astra / Sol / Luna / Terra / Review / 1M）
  { provider: "openai", patterns: [/gpt-6(\.|-)?2.?-?astra/i, /gpt-6(\.|-)?2.?-?sol/i, /gpt-6(\.|-)?1.?-?astra/i, /gpt-6(\.|-)?1.?-?sol/i, /gpt-6(\.|-)?sol/i, /gpt-6(\.|-)?luna/i, /gpt-6.*terra/i, /gpt-6.*review/i, /gpt-6.*1m/i], composite: 98, vision: 96 },
  // GPT-5.6 新增系列
  { provider: "openai", patterns: [/gpt-5(\.|-)?6/i], composite: 95, vision: 94 },
  // GPT-5.5/5.4/5.3-codex/5.2/5.1/5 主力（96/95/94 → 95, vision=94）
  { provider: "openai", patterns: [/gpt-5(\.|-)?5/i, /gpt-5(\.|-)?4/i, /gpt-5(\.|-)?3.?codex/i, /gpt-5(\.|-)?2/i, /gpt-5(\.|-)?1/i, /gpt-5(\.|-)?0/i], composite: 95, vision: 94 },
  // GPT-4.1 系列
  { provider: "openai", patterns: [/gpt-4(\.|-)?1/i], composite: 95, vision: 94 },
  // O 系列推理模型（O1/O3/O3-mini/O3-pro/O4-mini）
  { provider: "openai", patterns: [/^o3/i, /^o4/i, /^o1/i], composite: 94, vision: null },
  // GPT-OSS 开源变体
  { provider: "openai", patterns: [/gpt-oss/i, /250805/i], composite: 78 },
  // GPT-4o / GPT-4o-mini / GPT-4 Turbo
  { provider: "openai", patterns: [/gpt-4o/i, /gpt-4.*turbo/i], composite: 88, vision: 90 },

  // GPT-Image 视觉生成（vision=95 基座覆盖全系列：2.5 / 2 / 1.5 / 6-sol-image / flare / sunburst）
  { provider: "openai", patterns: [/gpt-image/i, /gpt.*sol.*image/i], composite: null, vision: 95 },
  // Imagen 3.0（Google 系列，但 provider 可能被归为 openai 托管）
  { provider: "openai", patterns: [/imagen-?3/i, /imagen.*generate.*002/i], composite: null, vision: 91 },

  // ============ Anthropic ============
  // Opus 顶级系列（4/4.5/4.6/4.7/4.8/5/5.5）
  { provider: "anthropic", patterns: [/opus/i], composite: 97, vision: 95 },
  // Sonnet 全系列（3.5/3.7/4/4.5/4.6/5/5.5）
  { provider: "anthropic", patterns: [/sonnet/i], composite: 93, vision: 92 },
  // Fable 系列（5/5.1）
  { provider: "anthropic", patterns: [/fable/i], composite: 89, vision: 86 },
  // Haiku 全系列
  { provider: "anthropic", patterns: [/haiku/i], composite: 86, vision: 84 },

  // ============ Google / Gemini ============
  // ① flash-lite 轻量（必须在任何 flash pattern 之前，防止被抢先匹配）
  { provider: "google", patterns: [/flash-?lite/i], composite: 85, vision: 87 },
  // Gemini 4 顶级系列（Argon/Hydrogen/Carbon/Pro）
  { provider: "google", patterns: [/gemini-?4.*argon/i, /gemini-?4.*hydrogen/i, /gemini-?4.*carbon/i, /gemini-?4.*pro/i], composite: 95, vision: 97 },
  // Gemini 3.1 Pro/pro-agent/preview（强多模态与代理）
  { provider: "google", patterns: [/gemini-?3(\.|-)?1.*pro/i, /gemini-?3(\.|-)?1.*agent/i, /gemini-?3(\.|-)?1.*preview/i], composite: 92, vision: 93 },
  // Gemini 3.8/3.7/3.6 Flash（高速多模态主力）
  { provider: "google", patterns: [/gemini-?3(\.|-)?[678].*flash/i], composite: 90, vision: 92 },
  // Gemini 3 Flash 通用（覆盖没有小版本号的 gemini-3-flash）
  { provider: "google", patterns: [/gemini-?3(\.|-)?0.*flash/i, /gemini-?3-flash/i], composite: 87, vision: 89 },
  // Gemini 2.5 Pro/Flash/2.0 Flash（成熟多模态基线）
  { provider: "google", patterns: [/gemini-?2(\.|-)?5.*pro/i, /gemini-?2(\.|-)?5.*flash/i, /gemini-?2(\.|-)?0.*flash/i], composite: 86, vision: 88 },
  // Gemini 3 Pro / Flash Image → 视觉生成专用
  { provider: "google", patterns: [/gemini.*pro.*image/i, /gemini.*flash.*image/i], composite: null, vision: 93 },
  // Nova 音频系列
  { provider: "google", patterns: [/nova-?3/i], composite: null, audio: 93 },
  { provider: "google", patterns: [/nova-?2/i], composite: null, audio: 90 },
  { provider: "google", patterns: [/nova[^0-9]/i], composite: null, audio: 87 },
  // Gemini TTS / Native Audio
  { provider: "google", patterns: [/gemini.*tts/i, /native.*audio/i], composite: null, audio: 92 },

  // ============ Qwen（阿里云 / DashScope） ============
  // Qwen4 Max / Qwen3.8 Max（国产旗舰）
  { provider: "qwen", patterns: [/qwen-?4.*max/i, /qwen-?3(\.|-)?8.*max/i], composite: 94, vision: 90 },
  // Qwen3.7 Max/Plus
  { provider: "qwen", patterns: [/qwen-?3(\.|-)?7.*max/i, /qwen-?3(\.|-)?7.*plus/i], composite: 91, vision: 88 },
  // Qwen3 Coder Next/Plus/32B（代码专精）
  { provider: "qwen", patterns: [/qwen.*coder.*next/i, /qwen.*coder.*plus/i, /qwen.*coder.*32/i], composite: 91 },
  // Qwen3 Flash-Next / Flash 系列（3.8 Flash/3.7 Flash）
  { provider: "qwen", patterns: [/qwen.*flash.*next/i], composite: 87, vision: 85 },
  { provider: "qwen", patterns: [/qwen.*flash/i], composite: 86, vision: 84 },
  // Qwen3.6 Plus/Max-Preview
  { provider: "qwen", patterns: [/qwen-?3(\.|-)?6.*plus/i, /qwen-?3(\.|-)?6.*max.*preview/i], composite: 85, vision: 84 },
  // Qwen3.5 Plus/397B/35B/27B
  { provider: "qwen", patterns: [/qwen-?3(\.|-)?5.*plus/i, /qwen-?3(\.|-)?5.*397/i, /qwen-?3(\.|-)?5.*35/i, /qwen-?3(\.|-)?5.*27/i], composite: 86, vision: 84 },
  // Qwen3-VL-Plus / Qwen2.5-VL-32B（视觉理解）
  { provider: "qwen", patterns: [/qwen.*vl.*plus/i, /qwen.*vl.*32/i, /qwen.*vl/i], composite: 83, vision: 88 },
  // Qwen3 Max/235B/235B-A22B/32B/turbo（开源/轻量通用）
  { provider: "qwen", patterns: [/qwen-?3(\.|-)?0.*max/i, /qwen.*235/i, /qwen.*turbo/i], composite: 84, vision: 80 },
  // Qwen2.5 72B / QwQ-32B（开源通用/推理）
  { provider: "qwen", patterns: [/qwen-?2(\.|-)?5.*72/i, /qwq-?32/i], composite: 80 },

  // ============ DeepSeek ============
  // DeepSeek V4 Pro（代码/推理强）
  { provider: "deepseek", patterns: [/deepseek.*v4.*pro/i, /deepseek.*v4.*max/i], composite: 94 },
  // DeepSeek V4.1 Flash / V4 Flash（高性价比）
  { provider: "deepseek", patterns: [/deepseek-flash/i, /deepseek.*v4.*flash/i, /deepseek.*flash.*0731/i, /deepseek.*v41.*flash/i], composite: 90 },
  // DeepSeek V3.2 / R1 / Chat / Reasoner
  { provider: "deepseek", patterns: [/deepseek.*v3/i, /deepseek.*r1/i, /deepseek.*chat/i, /deepseek.*reasoner/i], composite: 84 },

  // ============ 国产：GLM / Zhipu ============
  // ① flash/air 轻量（必须在主版本之前）
  { provider: "glm", patterns: [/glm.*flash/i, /glm.*air/i], composite: 82, vision: 80 },
  // GLM-5.4（旗舰通用）
  { provider: "glm", patterns: [/glm-?5(\.|-)?4/i], composite: 92, vision: 86 },
  // GLM-5.3/5.2/5.1/5（主力通用）
  { provider: "glm", patterns: [/glm-?5(\.|-)?[0-3]/i, /glm-?5.*turbo/i], composite: 89, vision: 84 },
  // GLM-4.7 / 4.6 / 4.5（中低成本）
  { provider: "glm", patterns: [/glm-?4(\.|-)?[5-9]/i], composite: 82, vision: 80 },
  // GLM-4.6V / Vision（视觉理解）
  { provider: "glm", patterns: [/glm.*vision/i, /glm.*4(\.|-)?6v/i], composite: 79, vision: 86 },

  // ============ 国产：Kimi / Moonshot ============
  // Kimi K3.1 Pro / K3（长上下文旗舰）
  { provider: "kimi", patterns: [/kimi.*k3(\.|-)?1.*pro/i, /kimi.*k3(\.|-)?0/i, /kimi.*k3/i], composite: 92, vision: 85 },
  // Kimi K2.8/K2.7/K2.6/K2.5/K2（代码与长文本主力）
  { provider: "kimi", patterns: [/kimi.*k2/i], composite: 88, vision: 80 },

  // ============ 国产：MiniMax ============
  // MiniMax M4/M3/M2.5/M2.7（通用/代理中上）
  { provider: "minimax", patterns: [/minimax.*m4/i, /minimax.*m3/i, /minimax.*m2(\.|-)?[5-9]/i], composite: 90, vision: 84 },
  // MiniMax M2.1 及更早
  { provider: "minimax", patterns: [/minimax.*m2/i, /minimax.*m1/i], composite: 84, vision: 80 },

  // ============ Grok / xAI ============
  // Grok 4.5/4.6/4.7（通用与工具强）
  { provider: "grok", patterns: [/grok.*4(\.|-)?[5-9]/i], composite: 93, vision: 90 },
  // Grok 4.20/4.1/4/3 及 mini/Build/Code-Fast
  { provider: "grok", patterns: [/grok.*build/i, /grok.*code.*fast/i, /grok.*3(\.|-)?0/i, /grok.*4(\.|-)?[0-2]/i, /grok.*mini/i], composite: 84, vision: 80 },
  // Grok Image
  { provider: "grok", patterns: [/grok.*image/i], composite: null, vision: 88 },

  // ============ 国产：Doubao / ByteDance ============
  // Seed 2.1 Pro
  { provider: "doubao", patterns: [/seed-?2(\.|-)?1.*pro/i, /seed-?2(\.|-)?1/i], composite: 87, vision: 82 },
  // Seed 2.0 Pro/Code/Mini/Lite
  { provider: "doubao", patterns: [/seed-?2(\.|-)?0.*pro/i, /seed-?2(\.|-)?0.*code/i, /seed-?2(\.|-)?0.*mini/i, /seed-?2(\.|-)?0.*lite/i], composite: 86, vision: 80 },

  // ============ 国产：ERNIE / Baidu ============
  // ERNIE 4.5 Turbo VL
  { provider: "ernie", patterns: [/ernie.*4(\.|-)?5.*turbo.*vl/i, /ernie.*vl/i], composite: 77, vision: 82 },

  // ============ 国产：Hunyuan / Tencent ============
  // Hunyuan hy4/hy3
  { provider: "hunyuan", patterns: [/hunyuan.*hy4/i, /hunyuan.*hy3/i, /hunyuan/i], composite: 88, vision: 84 },

  // ============ 国产：Step / StepFun ============
  // Step-5-Preview / 3.7-Flash / 3.5-Flash
  { provider: "step", patterns: [/step-?5.*preview/i, /step-?3(\.|-)?7.*flash/i, /step-?3(\.|-)?5.*flash/i], composite: 86, vision: 80 },

  // ============ 国产：MiMo ============
  // MiMo v2.6 Pro/Flash/v2.5
  { provider: "mimo", patterns: [/mimo/i], composite: 86, vision: 82 },

  // ============ 国产：Mercury ============
  // Mercury 3/2.5
  { provider: "mercury", patterns: [/mercury/i], composite: 84 },

  // ============ 国产：LongCat ============
  // LongCat 2.5/2.0
  { provider: "longcat", patterns: [/longcat/i], composite: 83 },

  // ============ 国产：Spark / 讯飞 ============
  // Spark X2.6 等
  { provider: "spark", patterns: [/spark/i], composite: 82 },

  // ============ Universal ============
  { provider: "universal", patterns: [/universal/i], composite: 88 },

  // ============ SWE ============
  // SWE-1.6/1.5（代码专精）
  { provider: "swe", patterns: [/swe/i], composite: 92 },

  // ============ 开源：Llama ============
  // Llama 4-Scout / 3.3-70B / 3.1-70B / 3.x / 2.x
  { provider: "llama", patterns: [/llama-?4/i, /llama-?3(\.|-)?3/i, /llama-?3(\.|-)?1/i, /llama-?3/i, /llama/i], composite: 68, vision: 65 },

  // ============ 开源：Mistral ============
  // Mistral Small / Large
  { provider: "mistral", patterns: [/mistral/i], composite: 58 },

  // ============ 开源：Nemotron / Nvidia ============
  { provider: "nemotron", patterns: [/nemotron/i], composite: 86 },

  // ============ 开源：Cohere ============
  // Command R+/R/A（企业/RAG 向）
  { provider: "cohere", patterns: [/command/i], composite: 78 },

  // ============ 视觉生成单独条目 ============
  // Agnes Image 系列
  { provider: "agnes", patterns: [/agnes.*2(\.|-)?5/i], composite: null, vision: 88 },
  { provider: "agnes", patterns: [/agnes.*2(\.|-)?1/i], composite: null, vision: 86 },
  { provider: "agnes", patterns: [/agnes/i], composite: null, vision: 82 },
  // FLUX 系列
  { provider: "flux", patterns: [/flux.*1(\.|-)?1.*ultra/i], composite: null, vision: 93 },
  { provider: "flux", patterns: [/flux.*1(\.|-)?1/i], composite: null, vision: 91 },
  { provider: "flux", patterns: [/kontext.*max/i], composite: null, vision: 92 },
  { provider: "flux", patterns: [/flux.*pro/i, /kontext.*pro/i], composite: null, vision: 90 },
  { provider: "flux", patterns: [/flux.*dev/i], composite: null, vision: 88 },
  { provider: "flux", patterns: [/flux.*klein.*9/i], composite: null, vision: 88 },
  { provider: "flux", patterns: [/flux.*klein.*4/i], composite: null, vision: 84 },
  { provider: "flux", patterns: [/flux.*klein/i], composite: null, vision: 82 },
  { provider: "flux", patterns: [/flux.*schnell/i], composite: null, vision: 82 },
  { provider: "flux", patterns: [/flux/i], composite: null, vision: 89 },
  // SD 系列
  { provider: "stable-diffusion", patterns: [/sd-?xl/i], composite: null, vision: 84 },
  { provider: "stable-diffusion", patterns: [/sd3(\.|-)?5.*large/i, /sd-?3.*large/i], composite: null, vision: 86 },
  { provider: "stable-diffusion", patterns: [/sd-?1(\.|-)?5/i], composite: null, vision: 76 },
  { provider: "stable-diffusion", patterns: [/lightning/i], composite: null, vision: 82 },
  { provider: "stable-diffusion", patterns: [/dreamshaper/i], composite: null, vision: 78 },
  { provider: "stable-diffusion", patterns: [/sd/i, /stable.*diffusion/i], composite: null, vision: 80 },
  // Recraft / Ideogram / Leonardo
  { provider: "recraft", patterns: [/recraft/i], composite: null, vision: 88 },
  { provider: "ideogram", patterns: [/ideogram/i], composite: null, vision: 87 },
  { provider: "leonardo", patterns: [/lucid.*origin/i], composite: null, vision: 86 },
  { provider: "leonardo", patterns: [/phoenix.*1(\.|-)?0/i], composite: null, vision: 85 },
  { provider: "leonardo", patterns: [/leonardo/i], composite: null, vision: 84 },

  // ============ 音频模型 ============
  // Whisper STT 系列
  { provider: "whisper", patterns: [/whisper.*large.*v3/i, /whisper.*large.*3/i], composite: null, audio: 91 },
  { provider: "whisper", patterns: [/whisper.*turbo/i], composite: null, audio: 89 },
  { provider: "whisper", patterns: [/whisper.*small/i], composite: null, audio: 82 },
  { provider: "whisper", patterns: [/whisper.*distil/i], composite: null, audio: 80 },
  { provider: "whisper", patterns: [/whisper/i], composite: null, audio: 85 },
  // ElevenLabs TTS（业界顶级克隆）
  { provider: "elevenlabs", patterns: [/turbo.*v2/i, /eleven_turbo_v2/i], composite: null, audio: 95 },
  { provider: "elevenlabs", patterns: [/multilingual.*v2/i, /eleven_multilingual_v2/i], composite: null, audio: 93 },
  { provider: "elevenlabs", patterns: [/eleven_multilingual/i], composite: null, audio: 88 },
  { provider: "elevenlabs", patterns: [/elevenlabs.*flash/i, /eleven_flash/i], composite: null, audio: 86 },
  { provider: "elevenlabs", patterns: [/elevenlabs/i, /eleven-?turbo/i], composite: null, audio: 85 },
  // Cartesia TTS
  { provider: "cartesia", patterns: [/cartesia.*v2/i, /cartesia.*sonic/i], composite: null, audio: 91 },
  { provider: "cartesia", patterns: [/cartesia/i], composite: null, audio: 87 },
  // Fish Audio TTS
  { provider: "fish", patterns: [/fish.*speech.*v3/i, /fish.*audio.*v3/i], composite: null, audio: 90 },
  { provider: "fish", patterns: [/fish/i], composite: null, audio: 85 },
  // PlayHT TTS
  { provider: "playht", patterns: [/playht.*v2/i], composite: null, audio: 87 },
  { provider: "playht", patterns: [/playht/i], composite: null, audio: 85 },
  // Coqui TTS
  { provider: "coqui", patterns: [/coqui/i], composite: null, audio: 80 },
  // Tortoise TTS
  { provider: "tortoise", patterns: [/tortoise/i], composite: null, audio: 82 },
  // Edge TTS（微软免费）
  { provider: "edge-tts", patterns: [/edge/i], composite: null, audio: 78 },
  // MiniMax Speech 音频系列
  { provider: "minimax", patterns: [/speech.*2(\.|-)?8/i], composite: null, audio: 95 },
  { provider: "minimax", patterns: [/speech.*turbo/i, /speech.*2(\.|-)?6/i], composite: null, audio: 92 },
  { provider: "minimax", patterns: [/speech.*02/i], composite: null, audio: 88 },
  { provider: "minimax", patterns: [/speech.*01/i, /speech/i], composite: null, audio: 84 },
  // Acestep STT
  { provider: "acestep", patterns: [/acestep/i], composite: null, audio: 85 },
  // Deepgram STT
  { provider: "deepgram", patterns: [/deepgram.*nova-?2/i], composite: null, audio: 93 },
  { provider: "deepgram", patterns: [/deepgram.*nova/i], composite: null, audio: 90 },
  { provider: "deepgram", patterns: [/deepgram/i], composite: null, audio: 86 },
  // AssemblyAI STT
  { provider: "assemblyai", patterns: [/assemblyai.*aura/i], composite: null, audio: 91 },
  { provider: "assemblyai", patterns: [/assemblyai/i], composite: null, audio: 85 },

  // ============ Cloudflare Workers AI 托管条目（provider: cf） ============
  // @cf Llama 70B / DeepSeek-R1-Distill-32B / QwQ-32B / Qwen2.5-Coder-32B → 开源中档
  { provider: "cf", patterns: [/llama.*70b/i, /deepseek.*r1.*distill/i, /qwq-?32/i, /qwen.*coder.*32/i], composite: 68 },
  // @cf Kimi-K2.5/K2.6 / GLM-4.7-Flash → 开源偏上
  { provider: "cf", patterns: [/kimi.*k2(\.|-)?[56]/i, /glm.*4(\.|-)?7.*flash/i], composite: 76 },

  // ============ Fireworks 托管条目 ============
  // Fireworks DeepSeek-V3p1 / Llama-3.3-70B / Qwen3-235B → 开源偏上
  { provider: "fireworks", patterns: [/deepseek.*v3.*p1/i, /llama-?3(\.|-)?3.*70b/i, /qwen.*235/i], composite: 76 },
];
