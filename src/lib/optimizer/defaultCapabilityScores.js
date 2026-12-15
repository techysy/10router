// 默认模型能力评分：基座级模式匹配，覆盖 provider 的同系列变体。
// 分数来源：用户提供的启发式评分（非实测），0-100；null 表示不适用。
// registry 有新模型加入时，按基座名匹配自动套用对应分数。
//
// 匹配逻辑：provider 用小写精确匹配；modelId 先转 lowercase 后逐条尝试 patterns 中
// 的 regex 或字符串子串（大小写无关），命中第一条就采用。

// 每个条目：{ provider, patterns: [ /regex/, "keyword" ], composite, vision, audio }
// composite = 综合分（text/code/tool 平均）；vision/audio 单独分；null = 不适用。
// 顺序按 provider 分组：OpenAI → Anthropic → Google → 国产 → 开源 → Cloudflare/Fireworks。
export const DEFAULT_SCORE_BASES = [
  // ============ OpenAI ============
  // GPT-6 顶级系列（text=99, code=98, tool=97 → composite=98, vision=96）
  { provider: "openai", patterns: [/gpt-6(\.|-)?2.?-?astra/i, /gpt-6(\.|-)?2.?-?sol/i, /gpt-6(\.|-)?1.?-?sol/i, /gpt-6(\.|-)?sol/i, /gpt-6(\.|-)?luna/i, /gpt-6.*terra/i, /gpt-6.*review/i, /gpt-6.*1m/i], composite: 98, vision: 96 },
  // GPT-5.5/5.4/5.3-codex/5.2/5/4.1（96/95/94 → 95, vision=94）
  { provider: "openai", patterns: [/gpt-5(\.|-)?5/i, /gpt-5(\.|-)?4/i, /gpt-5(\.|-)?3.?codex/i, /gpt-5(\.|-)?2/i, /gpt-5(\.|-)?0/i, /gpt-4(\.|-)?1/i], composite: 95, vision: 94 },
  // GPT-5.4/4.1 mini/nano 以及 5-mini/nano（84/82/80 → 82, vision=80）
  { provider: "openai", patterns: [/gpt-.*mini/i, /gpt-.*nano/i], composite: 82, vision: 80 },
  // GPT-OSS 开源变体（78/80/76 → 78）
  { provider: "openai", patterns: [/gpt-oss/i, /250805/i], composite: 78 },

  // GPT-Image 视觉生成（vision=95 基座覆盖全系列：2.5 / 2 / 1.5 / 6-sol-image / flare / sunburst）
  { provider: "openai", patterns: [/gpt-image/i, /gpt.*sol.*image/i], composite: null, vision: 95 },
  // Imagen 3.0（Google 系列，但 provider 可能被归为 openai 托管）
  { provider: "openai", patterns: [/imagen-?3/i, /imagen.*generate.*002/i], composite: null, vision: 91 },

  // ============ Anthropic ============
  // Opus 顶级系列（98/97/96 → 97, vision=95）
  { provider: "anthropic", patterns: [/opus/i], composite: 97, vision: 95 },
  // Sonnet 系列（94/94/92 → 93, vision=92）
  { provider: "anthropic", patterns: [/sonnet/i], composite: 93, vision: 92 },
  // Haiku 系列（88/86/84 → 86, vision=84）
  { provider: "anthropic", patterns: [/haiku/i], composite: 86, vision: 84 },
  // Fable 系列（90/88/88 → 89, vision=86）
  { provider: "anthropic", patterns: [/fable/i], composite: 89, vision: 86 },

  // ============ Google / Gemini ============
  // Gemini 4 顶级系列：Argon/Hydrogen/Carbon（97/95/94 → 95, vision=97）
  { provider: "google", patterns: [/gemini-?4.*argon/i, /gemini-?4.*hydrogen/i, /gemini-?4.*carbon/i, /gemini-?4.*pro/i], composite: 95, vision: 97 },
  // Gemini 3.8/3.7/3.6 Flash（92/89/88 → 90, vision=92）
  { provider: "google", patterns: [/gemini-?3(\.|-)?[678].*flash/i], composite: 90, vision: 92 },
  // Gemini 3.1 Pro/pro-agent/preview（94/91/90 → 92, vision=93）
  { provider: "google", patterns: [/gemini-?3(\.|-)?1.*pro/i, /gemini-?3(\.|-)?1.*agent/i, /gemini-?3(\.|-)?1.*preview/i], composite: 92, vision: 93 },
  // Gemini 2.5 Pro/Flash/2.0 Flash（88/86/84 → 86, vision=88）
  { provider: "google", patterns: [/gemini-?2(\.|-)?5.*pro/i, /gemini-?2(\.|-)?5.*flash/i, /gemini-?2(\.|-)?0.*flash/i], composite: 86, vision: 88 },
  // Gemini 3.1/3.5 Flash-Lite（82/79/78 → 80, vision=84）
  { provider: "google", patterns: [/flash-?lite/i], composite: 80, vision: 84 },
  // Gemini 3.1 Flash Image / 3 Pro Image / 2.5 Flash Image → 视觉生成专用
  { provider: "google", patterns: [/gemini.*flash.*image/i, /gemini.*pro.*image/i], composite: null, vision: 93 },
  // Nova 音频系列（audio=93/90/87）
  { provider: "google", patterns: [/nova-?3/i], composite: null, audio: 93 },
  { provider: "google", patterns: [/nova-?2/i], composite: null, audio: 90 },
  { provider: "google", patterns: [/nova[^0-9]/i], composite: null, audio: 87 },
  // Gemini TTS / Native Audio
  { provider: "google", patterns: [/gemini.*tts/i, /native.*audio/i], composite: null, audio: 92 },

  // ============ Qwen（阿里云 / DashScope） ============
  // Qwen3.8 Max / Qwen4 Max / 3.8-Max-Preview（95/94/92 → 94, vision=90）
  { provider: "qwen", patterns: [/qwen-?4.*max/i, /qwen-?3(\.|-)?8.*max/i], composite: 94, vision: 90 },
  // Qwen3.7 Max/Plus（92/91/89 → 91, vision=88）
  { provider: "qwen", patterns: [/qwen-?3(\.|-)?7.*max/i, /qwen-?3(\.|-)?7.*plus/i], composite: 91, vision: 88 },
  // Qwen3.5 Plus/397B/35B/27B（87/86/84 → 86, vision=84）
  { provider: "qwen", patterns: [/qwen-?3(\.|-)?5.*plus/i, /qwen-?3(\.|-)?5.*397/i, /qwen-?3(\.|-)?5.*35/i, /qwen-?3(\.|-)?5.*27/i], composite: 86, vision: 84 },
  // Qwen3 Flash 系列：3.8 Flash/27B/Flash-Next（88/86/84 → 86, vision=84）
  { provider: "qwen", patterns: [/qwen.*flash.*next/i, /qwen.*flash/i], composite: 86, vision: 84 },
  // Qwen3.6 Plus/Flash/Max-Preview（86/85/83 → 85, vision=84）
  { provider: "qwen", patterns: [/qwen-?3(\.|-)?6.*plus/i, /qwen-?3(\.|-)?6.*max.*preview/i], composite: 85, vision: 84 },
  // Qwen3 Coder Next/Plus/32B（89/94/90 → 91）
  { provider: "qwen", patterns: [/qwen.*coder.*next/i, /qwen.*coder.*plus/i, /qwen.*coder.*32/i], composite: 91 },
  // Qwen3 Max/235B/235B-A22B/32B/turbo（86/84/82 → 84, vision=80）
  { provider: "qwen", patterns: [/qwen-?3(\.|-)?0.*max/i, /qwen.*235/i, /qwen.*turbo/i], composite: 84, vision: 80 },
  // Qwen2.5 72B/Coder-32B/QwQ-32B（80/82/78 → 80）
  { provider: "qwen", patterns: [/qwen-?2(\.|-)?5.*72/i, /qwq-?32/i], composite: 80 },
  // Qwen3-VL-Plus / Qwen2.5-VL-32B（86/82/80 → 83, vision=88）
  { provider: "qwen", patterns: [/qwen.*vl.*plus/i, /qwen.*vl.*32/i, /qwen.*vl/i], composite: 83, vision: 88 },

  // ============ DeepSeek ============
  // DeepSeek V4 Pro/Pro-Max/Pro-None（94/95/92 → 94）
  { provider: "deepseek", patterns: [/deepseek.*v4.*pro/i, /deepseek.*v4.*max/i], composite: 94 },
  // DeepSeek V4.1 Flash/V4 Flash/Flash-0731/V41-Flash（90/91/88 → 90）
  { provider: "deepseek", patterns: [/deepseek.*v4.*flash/i, /deepseek.*flash.*0731/i, /deepseek.*v41.*flash/i], composite: 90 },
  // DeepSeek V3.2/R1-0528/Chat/Reasoner（86/85/82 → 84）
  { provider: "deepseek", patterns: [/deepseek.*v3/i, /deepseek.*r1/i, /deepseek.*chat/i, /deepseek.*reasoner/i], composite: 84 },

  // ============ 国产：GLM / Zhipu ============
  // GLM-5.4（93/92/90 → 92, vision=86）
  { provider: "glm", patterns: [/glm-?5(\.|-)?4/i], composite: 92, vision: 86 },
  // GLM-5.3/5.2/5.1/5/5-turbo（90/89/87 → 89, vision=84）
  { provider: "glm", patterns: [/glm-?5(\.|-)?[0-3]/i, /glm-?5.*turbo/i], composite: 89, vision: 84 },
  // GLM-5.3-Flash/4.7/4.6/4.5-Air（84/83/80 → 82, vision=80）
  { provider: "glm", patterns: [/glm.*flash/i, /glm.*air/i, /glm-?4(\.|-)?[5-9]/i], composite: 82, vision: 80 },
  // GLM-4.6V（82/78/76 → 79, vision=86）
  { provider: "glm", patterns: [/glm.*4(\.|-)?6v/i, /glm.*vision/i], composite: 79, vision: 86 },

  // ============ 国产：Kimi / Moonshot ============
  // Kimi K3.1 Pro/K3/K3.1-Pro-Highspeed（94/93/90 → 92, vision=85）
  { provider: "kimi", patterns: [/kimi.*k3(\.|-)?1.*pro/i, /kimi.*k3(\.|-)?0/i, /kimi.*k3/i], composite: 92, vision: 85 },
  // Kimi K2.8/K2.7-Code/K2.6/K2.5/K2（88/89/86 → 88, vision=80）
  { provider: "kimi", patterns: [/kimi.*k2/i], composite: 88, vision: 80 },

  // ============ 国产：MiniMax ============
  // MiniMax M4/M3.1-Flash/M3/M2.7/M2.5/M2.1（92/90/88 → 90, vision=84）
  { provider: "minimax", patterns: [/minimax.*m4/i, /minimax.*m3/i, /minimax.*m2(\.|-)?[5-9]/i], composite: 90, vision: 84 },
  // MiniMax M2.1 及更早（86/84/82 → 84, vision=80）
  { provider: "minimax", patterns: [/minimax.*m2/i, /minimax.*m1/i], composite: 84, vision: 80 },
  // MiniMax Speech 音频系列
  { provider: "minimax", patterns: [/speech.*2(\.|-)?8/i], composite: null, audio: 95 },
  { provider: "minimax", patterns: [/speech.*turbo/i, /speech.*2(\.|-)?6/i], composite: null, audio: 92 },
  { provider: "minimax", patterns: [/speech.*02/i], composite: null, audio: 88 },
  { provider: "minimax", patterns: [/speech.*01/i, /speech/i], composite: null, audio: 84 },

  // ============ Grok / xAI ============
  // Grok 4.7/4.6/4.5/4.3/4.20（95/93/90 → 93, vision=90）
  { provider: "grok", patterns: [/grok.*4(\.|-)?[5-9]/i], composite: 93, vision: 90 },
  // Grok Build/Code-Fast/4/4.1/3/3-mini（84/85/82 → 84, vision=80）
  { provider: "grok", patterns: [/grok.*build/i, /grok.*code.*fast/i, /grok.*3(\.|-)?0/i, /grok.*4(\.|-)?[0-2]/i, /grok.*mini/i], composite: 84, vision: 80 },
  // Grok Image
  { provider: "grok", patterns: [/grok.*image/i], composite: null, vision: 88 },

  // ============ 国产：Doubao / ByteDance ============
  // Seed 2.0 Pro/Code-Preview/Mini/Lite（88/87/84 → 86, vision=80）
  { provider: "doubao", patterns: [/seed-?2(\.|-)?0.*pro/i, /seed-?2(\.|-)?0.*code/i, /seed-?2(\.|-)?0.*mini/i, /seed-?2(\.|-)?0.*lite/i], composite: 86, vision: 80 },
  // Doubao Seed 2.1 Pro（87/86/84 → 86, vision=82）
  { provider: "doubao", patterns: [/seed-?2(\.|-)?1.*pro/i, /seed-?2(\.|-)?1/i], composite: 86, vision: 82 },

  // ============ 国产：ERNIE / Baidu ============
  // ERNIE 4.5 Turbo VL 32K（80/76/74 → 77, vision=82）
  { provider: "ernie", patterns: [/ernie.*4(\.|-)?5.*turbo.*vl/i, /ernie.*vl/i], composite: 77, vision: 82 },

  // ============ 国产：Hunyuan / Tencent ============
  // Hunyuan hy4/hy4-preview/hy4-flash/hy3（90/88/86 → 88, vision=84）
  { provider: "hunyuan", patterns: [/hunyuan.*hy4/i, /hunyuan.*hy3/i, /hunyuan/i], composite: 88, vision: 84 },

  // ============ 国产：Step / StepFun ============
  // Step-5-Preview/3.7-Flash/3.5-Flash（88/87/84 → 86, vision=80）
  { provider: "step", patterns: [/step-?5.*preview/i, /step-?3(\.|-)?7.*flash/i, /step-?3(\.|-)?5.*flash/i], composite: 86, vision: 80 },

  // ============ 国产：MiMo / MiniMax ============
  // MiMo v2.6 Pro/Flash/v2.5（88/87/84 → 86, vision=82）
  { provider: "mimo", patterns: [/mimo/i], composite: 86, vision: 82 },

  // ============ 国产：Mercury ============
  // Mercury 3/2.5（86/84/82 → 84）
  { provider: "mercury", patterns: [/mercury/i], composite: 84 },

  // ============ 国产：LongCat ============
  // LongCat 2.5/2.0（85/83/80 → 83）
  { provider: "longcat", patterns: [/longcat/i], composite: 83 },

  // ============ 国产：Spark / 讯飞 ============
  // Spark X2.6（84/82/80 → 82）
  { provider: "spark", patterns: [/spark/i], composite: 82 },

  // ============ Universal ============
  // Universal-3-Pro/2/best/nano（90/88/86 → 88）
  { provider: "universal", patterns: [/universal/i], composite: 88 },

  // ============ SWE ============
  // SWE-1.6/1.6-fast/1.5（92/94/90 → 92）
  { provider: "swe", patterns: [/swe/i], composite: 92 },

  // ============ 开源：Llama ============
  // Llama 3.3-70B/4-Scout/3.1-70B/8B/3B/1B（72/68/64 → 68, vision=65）
  { provider: "llama", patterns: [/llama-?4/i, /llama-?3(\.|-)?3/i, /llama-?3(\.|-)?1/i, /llama-?3/i, /llama/i], composite: 68, vision: 65 },

  // ============ 开源：Mistral ============
  // Mistral Small 3.1 24B（60/58/56 → 58）
  { provider: "mistral", patterns: [/mistral/i], composite: 58 },

  // ============ 开源：Nemotron / Nvidia ============
  // Nemotron 3 Ultra/Super/Ultra-550B（88/86/84 → 86）
  { provider: "nemotron", patterns: [/nemotron/i], composite: 86 },

  // ============ 开源：Cohere ============
  // Command R+/R/A（80/78/76 → 78）
  { provider: "cohere", patterns: [/command/i], composite: 78 },

  // ============ 视觉生成单独条目 ============
  // Agnes Image 2.5/2.1/2.0
  { provider: "agnes", patterns: [/agnes.*2(\.|-)?5/i], composite: null, vision: 88 },
  { provider: "agnes", patterns: [/agnes.*2(\.|-)?1/i], composite: null, vision: 86 },
  { provider: "agnes", patterns: [/agnes/i], composite: null, vision: 82 },
  // FLUX 系列（Pro 1.1 Ultra / Pro 1.1 / Pro / Dev / Kontext Max / Kontext Pro）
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

  // ============ Whisper ============
  { provider: "whisper", patterns: [/whisper.*large.*v3/i, /whisper.*large.*3/i], composite: null, audio: 91 },
  { provider: "whisper", patterns: [/whisper.*turbo/i], composite: null, audio: 89 },
  { provider: "whisper", patterns: [/whisper.*small/i], composite: null, audio: 82 },
  { provider: "whisper", patterns: [/whisper.*distil/i], composite: null, audio: 80 },
  { provider: "whisper", patterns: [/whisper/i], composite: null, audio: 85 },

  // ============ Acestep ============
  { provider: "acestep", patterns: [/acestep/i], composite: null, audio: 85 },

  // ============ Cloudflare Workers AI 托管条目（provider: cf） ============
  // @cf Llama 70B / DeepSeek-R1-Distill-32B / QwQ-32B / Qwen2.5-Coder-32B → composite=68
  { provider: "cf", patterns: [/llama.*70b/i, /deepseek.*r1.*distill/i, /qwq-?32/i, /qwen.*coder.*32/i], composite: 68 },
  // @cf Kimi-K2.5/K2.6 / GLM-4.7-Flash → composite=76
  { provider: "cf", patterns: [/kimi.*k2(\.|-)?[56]/i, /glm.*4(\.|-)?7.*flash/i], composite: 76 },

  // ============ Fireworks 托管条目 ============
  // Fireworks DeepSeek-V3p1 / Llama-3.3-70B / Qwen3-235B → composite=76
  { provider: "fireworks", patterns: [/deepseek.*v3.*p1/i, /llama-?3(\.|-)?3.*70b/i, /qwen.*235/i], composite: 76 },
];
