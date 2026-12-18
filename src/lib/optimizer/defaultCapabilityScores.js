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
  { provider: "openai", patterns: [/gpt-.*mini/i, /gpt-.*nano/i], composite: 72, vision: 70 },
  // O 系列 mini/nano（o3-mini / o4-mini 等推理轻量版）
  { provider: "openai", patterns: [/^o.*mini/i, /^o.*nano/i], composite: 74, vision: null },
  // GPT-6 顶级系列（Astra / Sol / Luna / Terra / Review / 1M）
  { provider: "openai", patterns: [/gpt-6(\.|-)?2.?-?astra/i, /gpt-6(\.|-)?2.?-?sol/i, /gpt-6(\.|-)?1.?-?astra/i, /gpt-6(\.|-)?1.?-?sol/i, /gpt-6(\.|-)?sol/i, /gpt-6(\.|-)?luna/i, /gpt-6.*terra/i, /gpt-6.*review/i, /gpt-6.*1m/i], composite: 88, vision: 86 },
  // GPT-5.6 新增系列
  { provider: "openai", patterns: [/gpt-5(\.|-)?6/i], composite: 85, vision: 84 },
  // GPT-5.5/5.4/5.3-codex/5.2/5.1/5 主力（96/95/94 → 95, vision=94）
  { provider: "openai", patterns: [/gpt-5(\.|-)?5/i, /gpt-5(\.|-)?4/i, /gpt-5(\.|-)?3.?codex/i, /gpt-5(\.|-)?2/i, /gpt-5(\.|-)?1/i, /gpt-5(\.|-)?0/i], composite: 85, vision: 84 },
  // GPT-4.1 系列
  { provider: "openai", patterns: [/gpt-4(\.|-)?1/i], composite: 85, vision: 84 },
  // O 系列推理模型（O1/O3/O3-mini/O3-pro/O4-mini）
  { provider: "openai", patterns: [/^o3/i, /^o4/i, /^o1/i], composite: 84, vision: null },
  // GPT-OSS 开源变体
  { provider: "openai", patterns: [/gpt-oss/i, /250805/i], composite: 68 },
  // GPT-4o / GPT-4o-mini / GPT-4 Turbo
  { provider: "openai", patterns: [/gpt-4o/i, /gpt-4.*turbo/i], composite: 78, vision: 80 },

  // GPT-Image 视觉生成（vision=95 基座覆盖全系列：2.5 / 2 / 1.5 / 6-sol-image / flare / sunburst）
  { provider: "openai", patterns: [/gpt-image/i, /gpt.*sol.*image/i], composite: null, vision: 85 },
  // Imagen 3.0（Google 系列，但 provider 可能被归为 openai 托管）
  { provider: "openai", patterns: [/imagen-?3/i, /imagen.*generate.*002/i], composite: null, vision: 81 },

  // ============ Anthropic ============
  // Opus 顶级系列（4/4.5/4.6/4.7/4.8/5/5.5）
  { provider: "anthropic", patterns: [/opus/i], composite: 87, vision: 85 },
  // Sonnet 全系列（3.5/3.7/4/4.5/4.6/5/5.5）
  { provider: "anthropic", patterns: [/sonnet/i], composite: 83, vision: 82 },
  // Fable 系列（5/5.1）
  { provider: "anthropic", patterns: [/fable/i], composite: 79, vision: 76 },
  // Haiku 全系列
  { provider: "anthropic", patterns: [/haiku/i], composite: 76, vision: 74 },

  // ============ Google / Gemini ============
  // ① flash-lite 轻量（必须在任何 flash pattern 之前，防止被抢先匹配）
  { provider: "google", patterns: [/flash-?lite/i], composite: 75, vision: 77 },
  // Gemini 4 顶级系列（Argon/Hydrogen/Carbon/Pro）
  { provider: "google", patterns: [/gemini-?4.*argon/i, /gemini-?4.*hydrogen/i, /gemini-?4.*carbon/i, /gemini-?4.*pro/i], composite: 85, vision: 87 },
  // Gemini 3.1 Pro/pro-agent/preview（强多模态与代理）
  { provider: "google", patterns: [/gemini-?3(\.|-)?1.*pro/i, /gemini-?3(\.|-)?1.*agent/i, /gemini-?3(\.|-)?1.*preview/i], composite: 82, vision: 83 },
  // Gemini 3.8/3.7/3.6 Flash（高速多模态主力）
  { provider: "google", patterns: [/gemini-?3(\.|-)?[678].*flash/i], composite: 81, vision: 83 },
  // Gemini 3 Flash 通用（覆盖没有小版本号的 gemini-3-flash，降档处理，与 3.8 Flash 拉开）
  { provider: "google", patterns: [/gemini-?3(\.|-)?0.*flash/i, /gemini-?3-flash/i], composite: 72, vision: 74 },
  // Gemini 2.5 Pro/Flash/2.0 Flash（成熟多模态基线）
  { provider: "google", patterns: [/gemini-?2(\.|-)?5.*pro/i, /gemini-?2(\.|-)?5.*flash/i, /gemini-?2(\.|-)?0.*flash/i], composite: 76, vision: 78 },
  // Gemini 3 Pro / Flash Image → 视觉生成专用
  { provider: "google", patterns: [/gemini.*pro.*image/i, /gemini.*flash.*image/i], composite: null, vision: 83 },
  // Nova 音频系列
  { provider: "google", patterns: [/nova-?3/i], composite: null, audio: 83 },
  { provider: "google", patterns: [/nova-?2/i], composite: null, audio: 80 },
  { provider: "google", patterns: [/nova[^0-9]/i], composite: null, audio: 77 },
  // Gemini TTS / Native Audio
  { provider: "google", patterns: [/gemini.*tts/i, /native.*audio/i], composite: null, audio: 82 },

  // ============ Qwen（阿里云 / DashScope） ============
  // Qwen4 Max / Qwen3.8 Max（国产旗舰）
  { provider: "qwen", patterns: [/qwen-?4.*max/i, /qwen-?3(\.|-)?8.*max/i], composite: 84, vision: 80 },
  // Qwen3.7 Max/Plus
  { provider: "qwen", patterns: [/qwen-?3(\.|-)?7.*max/i, /qwen-?3(\.|-)?7.*plus/i], composite: 81, vision: 78 },
  // Qwen3 Coder Next/Plus/32B（代码专精）
  { provider: "qwen", patterns: [/qwen.*coder.*next/i, /qwen.*coder.*plus/i, /qwen.*coder.*32/i], composite: 81 },
  // Qwen3 Flash-Next / Flash 系列（3.8 Flash/3.7 Flash）
  { provider: "qwen", patterns: [/qwen.*flash.*next/i], composite: 77, vision: 75 },
  { provider: "qwen", patterns: [/qwen.*flash/i], composite: 76, vision: 74 },
  // Qwen3.6 Plus/Max-Preview
  { provider: "qwen", patterns: [/qwen-?3(\.|-)?6.*plus/i, /qwen-?3(\.|-)?6.*max.*preview/i], composite: 75, vision: 74 },
  // Qwen3.5 Plus/397B/35B/27B
  { provider: "qwen", patterns: [/qwen-?3(\.|-)?5.*plus/i, /qwen-?3(\.|-)?5.*397/i, /qwen-?3(\.|-)?5.*35/i, /qwen-?3(\.|-)?5.*27/i], composite: 76, vision: 74 },
  // Qwen3-VL-Plus / Qwen2.5-VL-32B（视觉理解）
  { provider: "qwen", patterns: [/qwen.*vl.*plus/i, /qwen.*vl.*32/i, /qwen.*vl/i], composite: 73, vision: 78 },
  // Qwen3 Max/235B/235B-A22B/32B/turbo（开源/轻量通用）
  { provider: "qwen", patterns: [/qwen-?3(\.|-)?0.*max/i, /qwen.*235/i, /qwen.*turbo/i], composite: 74, vision: 70 },
  // Qwen2.5 72B / QwQ-32B（开源通用/推理）
  { provider: "qwen", patterns: [/qwen-?2(\.|-)?5.*72/i, /qwq-?32/i], composite: 70 },

  // ============ DeepSeek ============
  // DeepSeek V4 Pro（代码/推理旗舰）
  { provider: "deepseek", patterns: [/deepseek.*v4.*pro/i, /deepseek.*v4.*max/i], composite: 84 },
  // DeepSeek V4.1 Flash / V4 Flash（高性价比主力，比 Pro 低 10 分拉开档次）
  { provider: "deepseek", patterns: [/deepseek-flash/i, /deepseek.*v4.*flash/i, /deepseek.*flash.*0731/i, /deepseek.*v41.*flash/i], composite: 74 },
  // DeepSeek V3.2 / R1 / Chat / Reasoner（上一代，比 V4 Flash 再低 6 分）
  { provider: "deepseek", patterns: [/deepseek.*v3/i, /deepseek.*r1/i, /deepseek.*chat/i, /deepseek.*reasoner/i], composite: 68 },

  // ============ 国产：GLM / Zhipu ============
  // ① flash/air 轻量（必须在主版本之前）
  { provider: "glm", patterns: [/glm.*flash/i, /glm.*air/i], composite: 72, vision: 70 },
  // GLM-5.4（旗舰通用）
  { provider: "glm", patterns: [/glm-?5(\.|-)?4/i], composite: 82, vision: 76 },
  // GLM-5.3/5.2/5.1/5（主力通用）
  { provider: "glm", patterns: [/glm-?5(\.|-)?[0-3]/i, /glm-?5.*turbo/i], composite: 79, vision: 74 },
  // GLM-4.7 / 4.6 / 4.5（中低成本）
  { provider: "glm", patterns: [/glm-?4(\.|-)?[5-9]/i], composite: 72, vision: 70 },
  // GLM-4.6V / Vision（视觉理解）
  { provider: "glm", patterns: [/glm.*vision/i, /glm.*4(\.|-)?6v/i], composite: 69, vision: 76 },

  // ============ 国产：Kimi / Moonshot ============
  // Kimi K3.1 Pro / K3（长上下文旗舰）
  { provider: "kimi", patterns: [/kimi.*k3(\.|-)?1.*pro/i, /kimi.*k3(\.|-)?0/i, /kimi.*k3/i], composite: 82, vision: 75 },
  // Kimi K2.8/K2.7/K2.6（主力，比 K3 低 6 分拉开档次）
  { provider: "kimi", patterns: [/kimi.*k2(\.|-)?[5-8]/i], composite: 76, vision: 68 },
  // Kimi K2.5 及更早（轻量）
  { provider: "kimi", patterns: [/kimi.*k2/i], composite: 72, vision: 65 },

  // ============ TeleAgent（天翼 AI 消费端网关） ============
  // 真实基座模型：能力与对应供应商原生端点一致，分数复用基座评分
  // xing4.1-preview - 电信星辰 4.1 Preview，1M context / 128K maxOutput，
  //   比现有 xing4.0(29B MoE) 强不少，composite 高于 xing4.0 的 72 给 76
  { provider: "teleagent", patterns: [/xing4(\.|-)?1.*preview/i, /xing.*4(\.|-)?1/i], composite: 76, vision: null },
  // qwen4-max - 阿里巴巴通义千问 4 Max，与 DashScope 原生端点基座相同
  { provider: "teleagent", patterns: [/qwen4-?max/i], composite: 84, vision: 80 },
  // kimi-k3.1-pro-a - Moonshot Kimi K3.1 Pro 的 TeleAgent 专属变体（带 -a 后缀）
  { provider: "teleagent", patterns: [/kimi.*k3(\.|-)?1.*pro.*-a$/i, /kimi.*k3(\.|-)?1.*pro/i], composite: 82, vision: 75 },
  //
  // 档位别名（代理层动态路由，不固定到某个基座）：能力取决于网关调度策略，
  // 分数略低于对应档位可能路由到的最强真实基座，体现路由层的不确定性
  // chat-flagship - 旗舰档，路由到最强可用模型（qwen4-max / kimi-k3.1-pro / xing4.1-preview）
  { provider: "teleagent", patterns: [/^chat-flagship$/i], composite: 80, vision: 75 },
  // chat-pro - 智能档，路由到主力模型
  { provider: "teleagent", patterns: [/^chat-pro$/i], composite: 76, vision: 70 },
  // chat-flash - 极速档，高速低延迟（config 无 vision 标记）
  { provider: "teleagent", patterns: [/^chat-flash$/i], composite: 70, vision: null },
  // chat-lite - 轻量档，低 context（100K）低成本
  { provider: "teleagent", patterns: [/^chat-lite$/i], composite: 66, vision: null },
  // chat-nano - 轻速档，最低成本档位
  { provider: "teleagent", patterns: [/^chat-nano$/i], composite: 62, vision: null },

  // ============ 国产：MiniMax ============
  // MiniMax M4（旗舰 Pro 档）
  { provider: "minimax", patterns: [/minimax.*m4/i], composite: 82, vision: 75 },
  // MiniMax M3（主力 Pro 档）
  { provider: "minimax", patterns: [/minimax.*m3(\.|-)?0/i], composite: 80, vision: 74 },
  // MiniMax M3.1-Flash（Flash 轻量档 —— 必须在 m3 之前匹配）
  { provider: "minimax", patterns: [/minimax.*m3(\.|-)?1.*flash/i, /minimax.*m3(\.|-)?1/i], composite: 72, vision: 68 },
  // MiniMax M2.7/M2.5（上一代主力）
  { provider: "minimax", patterns: [/minimax.*m2(\.|-)?[5-9]/i], composite: 74, vision: 70 },
  // MiniMax M2.1 及更早
  { provider: "minimax", patterns: [/minimax.*m2/i, /minimax.*m1/i], composite: 68, vision: 65 },

  // ============ Grok / xAI ============
  // Grok 4.5/4.6/4.7（通用与工具强）
  { provider: "grok", patterns: [/grok.*4(\.|-)?[5-9]/i], composite: 83, vision: 80 },
  // Grok 4.20/4.1/4/3 及 mini/Build/Code-Fast
  { provider: "grok", patterns: [/grok.*build/i, /grok.*code.*fast/i, /grok.*3(\.|-)?0/i, /grok.*4(\.|-)?[0-2]/i, /grok.*mini/i], composite: 74, vision: 70 },
  // Grok Image
  { provider: "grok", patterns: [/grok.*image/i], composite: null, vision: 78 },

  // ============ 国产：Doubao / ByteDance ============
  // Seed 2.1 Pro（豆包旗舰）
  { provider: "doubao", patterns: [/seed-?2[._-]?1.*pro/i, /seed-?2[._-]?1/i], composite: 77, vision: 72 },
  // Seed 2.0 Pro/Code/Mini/Lite
  { provider: "doubao", patterns: [/seed-?2(\.|-)?0.*pro/i, /seed-?2(\.|-)?0.*code/i, /seed-?2(\.|-)?0.*mini/i, /seed-?2(\.|-)?0.*lite/i], composite: 76, vision: 70 },

  // ============ 国产：ERNIE / Baidu ============
  // ERNIE 4.5 Turbo VL
  { provider: "ernie", patterns: [/ernie.*4(\.|-)?5.*turbo.*vl/i, /ernie.*vl/i], composite: 67, vision: 72 },

  // ============ 国产：Hunyuan / Tencent ============
  // Hunyuan hy4/h4（旗舰 Pro 档）
  { provider: "hunyuan", patterns: [/hunyuan.*hy4/i, /hunyuan.*h4/i, /hunyuan.*pro/i], composite: 80, vision: 75 },
  // Hunyuan hy3/h3（主力档）
  { provider: "hunyuan", patterns: [/hunyuan.*hy3/i, /hunyuan.*h3/i, /hunyuan.*turbo/i], composite: 74, vision: 70 },
  // Hunyuan lite / 其他（轻量）
  { provider: "hunyuan", patterns: [/hunyuan/i], composite: 68, vision: 65 },

  // ============ 国产：Step / StepFun ============
  // Step-5-Preview（Agent 旗舰，用户评估 4.5/4 → 90/87）
  { provider: "step", patterns: [/step-?5.*preview/i], composite: 80, vision: 77 },
  // Step 3.7/3.5 Flash（轻量主力）
  { provider: "step", patterns: [/step-?3(\.|-)?7.*flash/i, /step-?3(\.|-)?5.*flash/i], composite: 76, vision: 70 },

  // ============ 国产：MiMo ============
  // MiMo v2.6 Pro/Flash/v2.5
  { provider: "mimo", patterns: [/mimo/i], composite: 76, vision: 72 },

  // ============ 国产：Mercury ============
  // Mercury 3/2.5
  { provider: "mercury", patterns: [/mercury/i], composite: 74 },

  // ============ 国产：LongCat ============
  // LongCat 2.5/2.0
  { provider: "longcat", patterns: [/longcat/i], composite: 73 },

  // ============ 国产：Spark / 讯飞 ============
  // Spark X2.6 等
  { provider: "spark", patterns: [/spark/i], composite: 72 },

  // ============ Universal ============
  { provider: "universal", patterns: [/universal/i], composite: 78 },

  // ============ SWE ============
  // SWE-1.6/1.5（代码专精）
  { provider: "swe", patterns: [/swe/i], composite: 82 },

  // ============ 开源：Llama ============
  // Llama 4-Scout / 3.3-70B / 3.1-70B / 3.x / 2.x
  { provider: "llama", patterns: [/llama-?4/i, /llama-?3(\.|-)?3/i, /llama-?3(\.|-)?1/i, /llama-?3/i, /llama/i], composite: 58, vision: 55 },

  // ============ 开源：Mistral ============
  // Mistral Small / Large
  { provider: "mistral", patterns: [/mistral/i], composite: 48 },

  // ============ 开源：Nemotron / Nvidia ============
  { provider: "nemotron", patterns: [/nemotron/i], composite: 76 },

  // ============ 开源：Cohere ============
  // Command R+/R/A（企业/RAG 向）
  { provider: "cohere", patterns: [/command/i], composite: 68 },

  // ============ 视觉生成单独条目 ============
  // Agnes Image 系列
  { provider: "agnes", patterns: [/agnes.*2(\.|-)?5/i], composite: null, vision: 78 },
  { provider: "agnes", patterns: [/agnes.*2(\.|-)?1/i], composite: null, vision: 76 },
  { provider: "agnes", patterns: [/agnes/i], composite: null, vision: 72 },
  // FLUX 系列
  { provider: "flux", patterns: [/flux.*1(\.|-)?1.*ultra/i], composite: null, vision: 83 },
  { provider: "flux", patterns: [/flux.*1(\.|-)?1/i], composite: null, vision: 81 },
  { provider: "flux", patterns: [/kontext.*max/i], composite: null, vision: 82 },
  { provider: "flux", patterns: [/flux.*pro/i, /kontext.*pro/i], composite: null, vision: 80 },
  { provider: "flux", patterns: [/flux.*dev/i], composite: null, vision: 78 },
  { provider: "flux", patterns: [/flux.*klein.*9/i], composite: null, vision: 78 },
  { provider: "flux", patterns: [/flux.*klein.*4/i], composite: null, vision: 74 },
  { provider: "flux", patterns: [/flux.*klein/i], composite: null, vision: 72 },
  { provider: "flux", patterns: [/flux.*schnell/i], composite: null, vision: 72 },
  { provider: "flux", patterns: [/flux/i], composite: null, vision: 79 },
  // SD 系列
  { provider: "stable-diffusion", patterns: [/sd-?xl/i], composite: null, vision: 74 },
  { provider: "stable-diffusion", patterns: [/sd3(\.|-)?5.*large/i, /sd-?3.*large/i], composite: null, vision: 76 },
  { provider: "stable-diffusion", patterns: [/sd-?1(\.|-)?5/i], composite: null, vision: 66 },
  { provider: "stable-diffusion", patterns: [/lightning/i], composite: null, vision: 72 },
  { provider: "stable-diffusion", patterns: [/dreamshaper/i], composite: null, vision: 68 },
  { provider: "stable-diffusion", patterns: [/sd/i, /stable.*diffusion/i], composite: null, vision: 70 },
  // Recraft / Ideogram / Leonardo
  { provider: "recraft", patterns: [/recraft/i], composite: null, vision: 78 },
  { provider: "ideogram", patterns: [/ideogram/i], composite: null, vision: 77 },
  { provider: "leonardo", patterns: [/lucid.*origin/i], composite: null, vision: 76 },
  { provider: "leonardo", patterns: [/phoenix.*1(\.|-)?0/i], composite: null, vision: 75 },
  { provider: "leonardo", patterns: [/leonardo/i], composite: null, vision: 74 },

  // ============ 音频模型 ============
  // Whisper STT 系列
  { provider: "whisper", patterns: [/whisper.*large.*v3/i, /whisper.*large.*3/i], composite: null, audio: 81 },
  { provider: "whisper", patterns: [/whisper.*turbo/i], composite: null, audio: 79 },
  { provider: "whisper", patterns: [/whisper.*small/i], composite: null, audio: 72 },
  { provider: "whisper", patterns: [/whisper.*distil/i], composite: null, audio: 70 },
  { provider: "whisper", patterns: [/whisper/i], composite: null, audio: 75 },
  // ElevenLabs TTS（业界顶级克隆）
  { provider: "elevenlabs", patterns: [/turbo.*v2/i, /eleven_turbo_v2/i], composite: null, audio: 85 },
  { provider: "elevenlabs", patterns: [/multilingual.*v2/i, /eleven_multilingual_v2/i], composite: null, audio: 83 },
  { provider: "elevenlabs", patterns: [/eleven_multilingual/i], composite: null, audio: 78 },
  { provider: "elevenlabs", patterns: [/elevenlabs.*flash/i, /eleven_flash/i], composite: null, audio: 76 },
  { provider: "elevenlabs", patterns: [/elevenlabs/i, /eleven-?turbo/i], composite: null, audio: 75 },
  // Cartesia TTS
  { provider: "cartesia", patterns: [/cartesia.*v2/i, /cartesia.*sonic/i], composite: null, audio: 81 },
  { provider: "cartesia", patterns: [/cartesia/i], composite: null, audio: 77 },
  // Fish Audio TTS
  { provider: "fish", patterns: [/fish.*speech.*v3/i, /fish.*audio.*v3/i], composite: null, audio: 80 },
  { provider: "fish", patterns: [/fish/i], composite: null, audio: 75 },
  // PlayHT TTS
  { provider: "playht", patterns: [/playht.*v2/i], composite: null, audio: 77 },
  { provider: "playht", patterns: [/playht/i], composite: null, audio: 75 },
  // Coqui TTS
  { provider: "coqui", patterns: [/coqui/i], composite: null, audio: 70 },
  // Tortoise TTS
  { provider: "tortoise", patterns: [/tortoise/i], composite: null, audio: 72 },
  // Edge TTS（微软免费）
  { provider: "edge-tts", patterns: [/edge/i], composite: null, audio: 68 },
  // MiniMax Speech 音频系列
  { provider: "minimax", patterns: [/speech.*2(\.|-)?8/i], composite: null, audio: 85 },
  { provider: "minimax", patterns: [/speech.*turbo/i, /speech.*2(\.|-)?6/i], composite: null, audio: 82 },
  { provider: "minimax", patterns: [/speech.*02/i], composite: null, audio: 78 },
  { provider: "minimax", patterns: [/speech.*01/i, /speech/i], composite: null, audio: 74 },
  // Acestep STT
  { provider: "acestep", patterns: [/acestep/i], composite: null, audio: 75 },
  // Deepgram STT
  { provider: "deepgram", patterns: [/deepgram.*nova-?2/i], composite: null, audio: 83 },
  { provider: "deepgram", patterns: [/deepgram.*nova/i], composite: null, audio: 80 },
  { provider: "deepgram", patterns: [/deepgram/i], composite: null, audio: 76 },
  // AssemblyAI STT
  { provider: "assemblyai", patterns: [/assemblyai.*aura/i], composite: null, audio: 81 },
  { provider: "assemblyai", patterns: [/assemblyai/i], composite: null, audio: 75 },

  // ============ Cloudflare Workers AI 托管条目（provider: cf） ============
  // @cf Llama 70B / DeepSeek-R1-Distill-32B / QwQ-32B / Qwen2.5-Coder-32B → 开源中档
  { provider: "cf", patterns: [/llama.*70b/i, /deepseek.*r1.*distill/i, /qwq-?32/i, /qwen.*coder.*32/i], composite: 58 },
  // @cf Kimi-K2.5/K2.6 / GLM-4.7-Flash → 开源偏上
  { provider: "cf", patterns: [/kimi.*k2(\.|-)?[56]/i, /glm.*4(\.|-)?7.*flash/i], composite: 66 },

  // ============ Fireworks 托管条目 ============
  // Fireworks DeepSeek-V3p1 / Llama-3.3-70B / Qwen3-235B → 开源偏上
  { provider: "fireworks", patterns: [/deepseek.*v3.*p1/i, /llama-?3(\.|-)?3.*70b/i, /qwen.*235/i], composite: 66 },

  // ============ qdc / qd / qw / qwc 路由别名兜底条目 ============
  // 这些 provider 用纯字母代号（qmodel_38max、dmodel、kmodel_latest 等）标识模型，
  // 而非真实基座名。下面的 pattern 精确锚定每个代号，在第二轮兜底匹配中生效。
  // 分数直接复用真实基座在本文件中已有的值。
  //
  // —— Qwen 系列 ——
  // qmodel_38max = Qwen3.8-Max (94/90)；qmodel_latest = Qwen4-Max (94/90)
  { provider: "qoder", patterns: [/^qmodel_38max$/i, /^qmodel_latest$/i, /^qmodel_latest_preview$/i, /^qwen4-max$/i], composite: 84, vision: 80 },
  // qmodel = Qwen3.7-Plus (91/88)
  { provider: "qoder", patterns: [/^qmodel$/i], composite: 81, vision: 78 },
  // q37fmodel = Qwen3.7-Flash；qfmodel = Qwen3.8-Flash (86/84)
  { provider: "qoder", patterns: [/^q37fmodel$/i, /^qfmodel$/i], composite: 76, vision: 74 },
  //
  // —— DeepSeek 系列 ——
  // dmodel = DeepSeek-V4-Pro (94)
  { provider: "qoder", patterns: [/^dmodel$/i], composite: 84 },
  // dfmodel / deepseek-flash = DeepSeek-Flash / V4.1-Flash (84，比 Pro 低 10 分)
  { provider: "qoder", patterns: [/^dfmodel$/i, /^deepseek-flash$/i], composite: 74 },
  //
  // —— GLM 系列 ——
  // gmodel = GLM-5.3 (89/84)；gm51model = GLM-5.2 (89/84)
  { provider: "qoder", patterns: [/^gmodel$/i, /^gm51model$/i], composite: 79, vision: 74 },
  // gmodel_latest = GLM-5.4 (92/86)
  { provider: "qoder", patterns: [/^gmodel_latest$/i], composite: 82, vision: 76 },
  // gfmodel / glm-5.3-flash = GLM-5.3-Flash (82/80)
  { provider: "qoder", patterns: [/^gfmodel$/i, /^glm-5.3-flash$/i], composite: 72, vision: 70 },
  //
  // —— Kimi 系列 ——
  // kmodel_latest = Kimi-K3.1-Pro (92/85)；kimi-k3.1-pro (92/85)
  { provider: "qoder", patterns: [/^kmodel_latest$/i, /^kimi-k3.1-pro$/i], composite: 82, vision: 75 },
  // kmodel = Kimi-K2.8-Preview (86/78，比 K3 Pro 低 6 分)
  { provider: "qoder", patterns: [/^kmodel$/i], composite: 76, vision: 68 },
  //
  // —— MiniMax 系列 ——
  // mmodel_latest = MiniMax-M4 (92/85，旗舰 Pro)
  { provider: "qoder", patterns: [/^mmodel_latest$/i, /^minimax-m4$/i], composite: 82, vision: 75 },
  // mmodel = MiniMax-M3.1-Flash (82/78，Flash 档，比 M4 低 10 分)
  { provider: "qoder", patterns: [/^mmodel$/i, /^minimax-m3.1-flash$/i], composite: 72, vision: 68 },
  //
  // —— Step 系列 ——
  // jmodel / step-5-preview = Step-5-Preview（用户评估 4.5/4 → 提升到 90/87）
  { provider: "qoder", patterns: [/^jmodel$/i, /^step-5-preview$/i], composite: 80, vision: 77 },
  // step-1o-turbo-vision（Step 1o 视觉版）
  { provider: "qoder", patterns: [/^step-1o-turbo-vision$/i], composite: 77, vision: 75 },
  // stepflash 通用：step-3.7-flash / step-3.5-flash
  { provider: "qoder", patterns: [/^step-3(\.|-)?7-?flash$/i, /^step-3(\.|-)?5-?flash$/i], composite: 76, vision: 70 },
  //
  // —— HungerG / hmodel ——
  // hmodel = HungerG（DeepSeek 新模型，1M 上下文/长文本/代码；非多模态）
  { provider: "qoder", patterns: [/^hmodel$/i, /hungerg/i], composite: 75 },
  //
  // —— Lingxi 路由别名 ——
  // lingxi 的 doubao_seed_2_1_pro_260628 = Doubao Seed 2.1 Pro (87/82)
  { provider: "lingxi", patterns: [/doubao.*seed.*2[._-]?1.*pro/i, /doubao.*seed.*2(\.|-)?1/i], composite: 77, vision: 72 },
  //
  // —— QwenWork (qw/qwc) 专属档位 ——
  // qwork-advanced = QwenWork 高级档代理层，路由到 Qwen3.8 Max 等基座
  // 能力上限由基座决定，composite 对齐 Qwen3.8 Max 基座分 84；额外的全栈多模态（音频支持）是代理层附加值
  { provider: "qoder", patterns: [/^qwork-advanced$/i], composite: 84, vision: 80, audio: 80 },
  // qwork-auto = 动态路由多模态，一致性弱于 Advanced
  { provider: "qoder", patterns: [/^qwork-auto$/i], composite: 70, vision: 75, audio: 65 },
  //
  // —— Ling-3.1-Flash（纯文本！不支持多模态） ——
  // 用户明确标注：Ling-3.1-flash 仅支持文本输入，560B MoE / 1M 上下文
  { provider: "lingxi", patterns: [/^ling-3(\.|-)?1-?flash$/i, /ling.*3(\.|-)?1.*flash/i], composite: 68 },
  //
  // —— StepAudio 音频系列 ——
  { provider: "step", patterns: [/stepaudio.*3.*tts/i, /stepaudio.*3.*music/i], composite: null, audio: 78 },
  { provider: "step", patterns: [/stepaudio.*2(\.|-)?5.*tts/i, /stepaudio.*2(\.|-)?5.*asr/i], composite: null, audio: 75 },
  { provider: "step", patterns: [/step-tts-2/i, /step-tts-mini/i], composite: null, audio: 72 },

  // ============ 通用跨 provider 兜底 pattern（覆盖 openrouter-style 短名） ============
  // 第二轮 provider 不匹配时会尝试所有 pattern，这些宽匹配能覆盖各种
  // provider 下的基座短名（不带 providerHint 限制）。
  //

  // —— OpenAI 系列短名 ——
  // gpt-6-astra / gpt-6-sol / gpt-6-terra 等（openrouter 格式没有小版本号）
  { provider: "qoder", patterns: [/gpt-6.*astra/i, /gpt-6.*sol/i, /gpt-6.*terra/i, /gpt-6.*luna/i, /gpt-6.*1m/i], composite: 88, vision: 86 },
  // gpt-5 / gpt-5-codex（纯短名，没有 .0/.5 版本号；排除 mini/nano 变体，它们由基座 pattern 处理）
  { provider: "qoder", patterns: [/gpt-5(?!-mini|-nano|-codex-mini)(-|$)/i, /gpt-5-codex(?!-mini)/i], composite: 85, vision: 84 },
  // gpt-5-image / gpt-audio / gpt-daybreak / gpt-reserve 等新变体（排除 mini 后缀）
  { provider: "qoder", patterns: [/gpt.*image(?!-mini)/i, /gpt.*daybreak/i, /gpt.*reserve/i, /gpt.*audio(?!-mini)/i], composite: 85, vision: 84 },

  // —— Anthropic 短名 ——
  // claude-mythos / claude-* 新变体
  { provider: "qoder", patterns: [/claude.*mythos/i], composite: 85, vision: 82 },

  // —— Google / Gemini / Gemma ——
  // gemini-3.5-flash（3.5 不在 [678] 里）
  { provider: "qoder", patterns: [/gemini-?3(\.|-)?5.*flash/i, /gemini-?3(\.|-)?4.*flash/i], composite: 78, vision: 80 },
  // gemini-4-neon / gemini-pro-agent（Gemini 4 新变体）
  { provider: "qoder", patterns: [/gemini-?4.*neon/i, /gemini.*pro.*agent/i], composite: 83, vision: 85 },
  // gemma-4 / gemma-2 系列
  { provider: "qoder", patterns: [/gemma-?4/i, /gemma-?2/i], composite: 70, vision: 68 },

  // —— Qwen 各种短名 / 开源变体 ——
  // qwen3-max / qwen3-max-preview（没有小版本号的 Qwen 3 Max 短名）
  { provider: "qoder", patterns: [/^qwen3-?max/i, /qwen-?3.*next.*80b/i], composite: 84, vision: 80 },
  // qwen3.8-27b / qwen3.6-27b / qwen3.5-122b / qwen3-32b（开源中大型）
  { provider: "qoder", patterns: [/qwen.*27b/i, /qwen.*122b/i, /qwen.*122b.*a10b/i, /qwen.*32b/i], composite: 72, vision: 70 },
  // qwen3.5 / qwen3-next（无小版本号短名）
  { provider: "qoder", patterns: [/^qwen3(\.|-)?5$/i, /qwen3.*next/i], composite: 78, vision: 75 },
  // qwen-3-32b (cerebras 风格)
  { provider: "qoder", patterns: [/qwen-?3(\.|-)?32b/i], composite: 72, vision: 70 },

  // —— DeepSeek ——
  // deepseek-v4（不带 -pro/-flash 后缀的纯短名，默认按 Pro 算）
  { provider: "qoder", patterns: [/^deepseek-?v4$/i], composite: 84 },
  // deepseek-3.2（不在原有 pattern 里）
  { provider: "qoder", patterns: [/deepseek-?3(\.|-)?2/i], composite: 68 },

  // —— GLM 纯短名 ——
  // glm-5（不带小版本号，默认按 5.3 算；排除 glm-4.x 系列）
  { provider: "qoder", patterns: [/(?<!4\.)glm-?5(-|$)/i, /glm-?5-?maas/i], composite: 79, vision: 74 },
  // zai-glm-5 / z-ai/glm-5 等前缀变体；排除 zai-glm-4.7 / zai-org/glm-4.5-air 等 4.x
  { provider: "qoder", patterns: [/zai.*glm-?5/i, /z-ai.*glm-?5/i, /zai-org.*glm-?5/i], composite: 79, vision: 74 },

  // —— Hunyuan 纯短名（不带 hunyuan 前缀） ——
  // hy3 / hy3-preview / hy3-paid（主力档；去掉 ^ 锚点，tencent/hy3-paid 也能匹配）
  { provider: "qoder", patterns: [/hy3(-|$)/i, /hy3.*preview/i, /hy3.*paid/i], composite: 74, vision: 70 },
  // hy4 / hy4-preview / hy4-paid（旗舰档）
  { provider: "qoder", patterns: [/hy4(-|$)/i, /hy4.*preview/i, /hy4.*paid/i], composite: 80, vision: 75 },
  // hy4-flash（轻量档）
  { provider: "qoder", patterns: [/hy4-?flash/i], composite: 72, vision: 68 },

  // —— MiniMax 纯短名（各种大小写变体 + 下划线） ——
  // MiniMax-M3 / minimax_m3 / minimax-m3 / minimaxai-minimax-m3（纯 M3 不带 .0 后缀）
  { provider: "qoder", patterns: [/MiniMax-?M3(-|$)/i, /minimax_?m3(-|$)/i, /minimax-?m3(-|$)/i, /MiniMaxAI.*M3/i, /minimaxai.*m3/i, /minimax-code.*m3/i], composite: 80, vision: 74 },
  // MiniMax-Hailuo-2.3 / minimax-hailuo（Hailuo 是 MiniMax 新旗舰）
  { provider: "qoder", patterns: [/hailuo/i], composite: 85, vision: 82 },

  // —— Grok 纯短名 ——
  // grok-3 / grok-3-thinking（Grok 3）
  { provider: "qoder", patterns: [/^grok-?3(-|$)/i, /grok-?3.*thinking/i], composite: 64, vision: 60 },
  // grok-4 / grok-4-heavy / grok-4-fast-reasoning（Grok 4 基础版，不是 4.5-4.9 高级档）
  { provider: "qoder", patterns: [/^grok-?4(-|$)/i, /grok-?4.*heavy/i, /grok-?4.*fast.*reasoning/i], composite: 74, vision: 70 },
  // grok-4.3 / grok-4.4（在 4.2 之后，不在 4.5+ 之前）
  { provider: "qoder", patterns: [/grok-?4(\.|-)?[34]/i], composite: 78, vision: 74 },

  // —— Doubao / Seed 各种前缀变体 ——
  // Doubao-Seed-Evolving / Doubao-Seed-Code
  { provider: "qoder", patterns: [/seed.*evolving/i], composite: 80, vision: 75 },
  { provider: "qoder", patterns: [/seed.*code/i], composite: 80, vision: 75 },

  // —— 其他高频缺失基座 ——
  // ERNIE-4.5-300B / ERNIE-5.5-Flash
  { provider: "qoder", patterns: [/ernie-?5(\.|-)?5.*flash/i, /ernie-?4(\.|-)?5.*300/i], composite: 67, vision: 72 },
  // Ling-flash-2.0 / Ling-3.0-Flash（蚂蚁数科，纯文本）
  { provider: "qoder", patterns: [/ling.*flash.*2/i, /ling.*3(\.|-)?0.*flash/i, /ling.*flash.*fin/i], composite: 64 },
  // Solar Mini 4
  { provider: "qoder", patterns: [/solar.*mini.*4/i], composite: 64 },
  // Sonar / Sonar Pro（Perplexity 搜索引擎）
  { provider: "qoder", patterns: [/sonar.*pro/i], composite: 70, vision: 68 },
  { provider: "qoder", patterns: [/sonar$/i, /^sonar/i], composite: 68, vision: 65 },
  // Laguna S 2.1 / XS 2.1（Poolside 开源小型模型）
  { provider: "qoder", patterns: [/laguna.*s-?2(\.|-)?1/i], composite: 62 },
  { provider: "qoder", patterns: [/laguna.*xs-?2(\.|-)?1/i], composite: 58 },
  // K2-horizon（Kimi 开源大型变体）
  { provider: "qoder", patterns: [/k2.*horizon/i], composite: 74, vision: 70 },
  // Junie / Junie-Lite
  { provider: "qoder", patterns: [/junie/i], composite: 60, vision: 58 },
  // space-bunny（未知基座，给个基础分）
  { provider: "qoder", patterns: [/space.*bunny/i], composite: 62 },
  // particle-1 / particle（未知基座）
  { provider: "qoder", patterns: [/particle.*1/i, /^particle$/i], composite: 65 },

  // —— 零星遗漏 ——
  // gemini-3-pro-preview（Gemini 3 Pro 通用预览，不在 3.1 里）
  { provider: "qoder", patterns: [/gemini-?3(\.|-)?0.*preview/i, /gemini-?3-?pro/i], composite: 82, vision: 85 },
  // MiniCPM5-2B（面壁智能小模型）
  { provider: "qoder", patterns: [/minicpm.*5.*2b/i, /minicpm.*5/i], composite: 55, vision: 52 },
  // Codestral-latest（Mistral 代码基座）
  { provider: "qoder", patterns: [/codestral/i], composite: 68, vision: 62 },
  // Kimi K3 纯短名 / kimi-latest / kimi-for-coding
  { provider: "qoder", patterns: [/^k3$/i, /kimi.*coding/i, /kimi.*latest/i], composite: 82, vision: 75 },
  // thinkingmachines/inkling（AI 公司小模型）
  { provider: "qoder", patterns: [/inkling/i], composite: 68, vision: 64 },
  // Perplexity pplx-* 代理（内部用 GPT-5.4 / Gemini 3.1 Pro）
  { provider: "qoder", patterns: [/pplx.*gpt/i, /pplx.*gemini/i], composite: 85, vision: 82 },
  // qwen3.5-9b（开源小模型）
  { provider: "qoder", patterns: [/qwen.*3(\.|-)?5.*9b/i], composite: 62 },

  // —— 经查公开信息可评估的小众模型 ——
  // o3 reasoning（纯推理专用，不支持多模态；排除 o3-mini）
  { provider: "qoder", patterns: [/o3(?!-mini)(-|$)/i], composite: 82 },
  // Liquid AI LFM 2.5 2.6B（本地 agent 小模型，2.6B 参数，256K context，太小只能做边缘 agent）
  { provider: "qoder", patterns: [/lfm-?2(\.|-)?5/i], composite: 52 },
  // Xing4.0-29B-A4B（中国电信星辰，29B 开源 MoE，256K context，国产中等开源大模型）
  { provider: "qoder", patterns: [/xing.*4(\.|-)?0.*29b/i, /xing4(\.|-)?0/i], composite: 72 },
  // Jais 3 Mova 36B A4B（阿联酋开源 36B MoE，地区性模型）
  { provider: "qoder", patterns: [/jais.*3.*mova/i], composite: 65 },
  // Sakana Fugu Ultra（Sakana AI 小模型家族）
  { provider: "qoder", patterns: [/fugu/i], composite: 58 },
  // KAT Coder Pro（代码专用模型）
  { provider: "qoder", patterns: [/kat.*coder/i], composite: 68 },
  // Mirothinker 1.7 Deepresearch / Mini（MiroMind 深度研究，32B 上下文）
  { provider: "qoder", patterns: [/mirothinker/i], composite: 72 },
  // qwork-ultimate（QwenWork 旗舰档，代理层选更强基座；比 advanced 高 1 分但不超过真实最高档 GPT-6 的 88）
  { provider: "qoder", patterns: [/qwork.*ultimate/i], composite: 85, vision: 81, audio: 82 },
  // Dots3 Note（dots3 系列）
  { provider: "qoder", patterns: [/dots.*3.*note/i, /dots3/i], composite: 62 },
  // Flint v1.0（小众基座，给基础分）
  { provider: "qoder", patterns: [/flint.*1(\.|-)?0/i], composite: 58 },
  // Muse Chat / Muse Ember / Muse Wonder（DeepAI Muse 系列）
  { provider: "qoder", patterns: [/muse.*ember/i], composite: 55 },
  { provider: "qoder", patterns: [/muse.*wonder/i], composite: 58 },
  { provider: "qoder", patterns: [/muse.*chat/i], composite: 60 },
  // Venice Uncensored（Venice AI 无限制模型，基座可能是 Qwen/LLaMA 系）
  { provider: "qoder", patterns: [/venice.*uncensored/i], composite: 62 },
  // Big Pickle / Union Alpha / Exo Free / Omen Alpha / Atria Dawn / iFlow ROME / Raccoon / GoldenEye / DeepAI Cyber / Glyph Cluster
  // —— 这些查不到任何公开基座信息，给 55 的基础兜底分（不适合高性能路由，能聊但能力不确定）
  { provider: "qoder", patterns: [/big.*pickle/i, /union.*alpha/i, /exo.*free/i, /omen.*alpha/i, /atria.*dawn/i, /iflow.*rome/i, /raccoon/i, /goldeneye/i, /deepai.*cyber/i, /glyph.*cluster/i, /model-text/i], composite: 55 },

  // —— Morph 代理层（路由到真实基座） ——
  // morph-dsv4flash → DeepSeek V4 Flash (74)
  { provider: "qoder", patterns: [/morph.*dsv4flash/i], composite: 74 },
  // morph-minimax27-230b → MiniMax M2.7 (84→74)
  { provider: "qoder", patterns: [/morph.*minimax.*27/i, /morph.*minimax/i], composite: 74 },
  // morph-v3-large / morph-v3-fast（Morph 自己的 v3 模型，给中间档）
  { provider: "qoder", patterns: [/morph.*v3.*large/i], composite: 72 },
  { provider: "qoder", patterns: [/morph.*v3.*fast/i], composite: 68 },

  // —— DuMate Auto 层级（L2 > L1 > L0，给基础分层） ——
  { provider: "qoder", patterns: [/dm-auto-model.*text.*l2/i], composite: 65 },
  { provider: "qoder", patterns: [/dm-auto-model.*text.*l1/i], composite: 60 },
  { provider: "qoder", patterns: [/dm-auto-model.*text.*l0/i], composite: 55 },
];

