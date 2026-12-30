// Model capabilities — what each model can read/do beyond plain text.
//
// Fallback order (first match wins), result merged over DEFAULT_CAPABILITIES:
//   1. PROVIDER_CAPABILITIES[provider][model]  — provider-specific override
//   2. MODEL_CAPABILITIES[model]               — canonical exact id (handles exceptions)
//   3. PATTERN_CAPABILITIES                     — glob match, ordered specific -> generic
//   4. DEFAULT_CAPABILITIES                     — safe floor (always returned)
//
// ── HOW TO ADD / UPDATE A MODEL ──────────────────────────────────────
// Authoritative data source: https://models.dev/api.json (145 providers, 4000+
// models, MIT). Each model exposes the exact fields we map below:
//   modalities.input  ["text","image","pdf","audio","video"] -> vision / pdf / audioInput / videoInput
//   modalities.output ["text","image","audio"]               -> imageOutput / audioOutput
//   reasoning   -> reasoning      tool_call    -> tools
//   limit.context -> contextWindow   limit.output -> maxOutput
// Look up the model id, then:
//   • If a PATTERN below already covers it correctly -> nothing to do.
//   • If it is an exception (pattern would mis-match) -> add an exact entry to
//     MODEL_CAPABILITIES (only the fields that differ from DEFAULT).
//   • If a whole new family -> add an ordered PATTERN (specific before generic).
// NOTE: models.dev has NO "search" flag (web search is a runtime tool, not a
// model spec); set `search` from vendor docs (Claude 4.x+, GPT-5.x/4o, Gemini
// 2.0+, Grok, Perplexity). Verify with: curl -s https://models.dev/api.json

import { matchPattern } from "./pricing.js";
import { ORCATERM_CONFIG, ORCATERM_MODELS } from "../config/orcaterm.js";
import { ATOMCODE_MODELS } from "../config/atomcode.js";
import { PHANTHYCODE_CONFIG } from "../config/phanthycode.js";

/**
 * Safe floor — every resolved result is merged over this so consumers
 * never need null-checks. Most modern LLMs meet these limits.
 */
export const DEFAULT_CAPABILITIES = {
  // input modalities
  vision: false,        // read images
  pdf: false,           // read PDF / documents
  audioInput: false,    // read audio
  videoInput: false,    // read video
  // output modalities
  imageOutput: false,   // generate images
  audioOutput: false,   // generate audio
  // features
  search: false,        // built-in web search tool / grounding
  tools: true,          // function / tool calling
  reasoning: false,     // thinking / reasoning
  // thinking wire format (only meaningful when reasoning:true). null → derive from transport.format.
  // enum: openai|claude-adaptive|claude-budget|gemini-level|gemini-budget|zai|qwen|deepseek|kimi|minimax|hunyuan|step
  thinkingFormat: null,
  thinkingCanDisable: true,  // false → model cannot turn thinking off (clamp to min instead of disable)
  thinkingRange: null,       // { min, max } for budget formats; null = no clamp
  // limits (tokens)
  contextWindow: 200000,
  maxOutput: 64000,
};

// User-added model metadata can carry dashboard service kinds instead of the
// runtime capability names used here. Map those typed model kinds into input /
// output capabilities so custom vision models are not treated as text-only.
const SERVICE_KIND_CAPABILITIES = {
  imageToText: { vision: true },
  image: { imageOutput: true },
  stt: { audioInput: true },
  tts: { audioOutput: true },
  embedding: { tools: false },
  // Rerank takes a query + candidate documents and returns scores — no chat
  // surface at all, same posture as embedding (which declares tools:false).
  rerank: { tools: false },
};

export function capabilitiesFromServiceKind(kind) {
  return SERVICE_KIND_CAPABILITIES[kind] || null;
}

/**
 * Canonical exact-id overrides — used for exceptions that patterns would
 * otherwise mis-match. Only declare deltas vs DEFAULT.
 */
export const MODEL_CAPABILITIES = {
  // ERNIE 4.5 Turbo VL (Baidu) — the -vl variant is vision-language; the generic
  // *ernie* pattern would under-declare it as text-only.
  "ernie-4.5-turbo-vl-32k": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 32768, maxOutput: 8192 },
  // Claude Opus 5, 4.6/4.7/4.8, and Kiro Sonnet 5 have 1M context + adaptive thinking (override generic claude pattern)
  // Claude Fable 5.1 has 1M context + adaptive thinking (override generic claude pattern)
  "claude-fable-5-1":  {pdf: true,  vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-5":     {pdf: true,  vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-5-thinking": {pdf: true,  vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-5-agentic": {pdf: true,  vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  // opus-5.5 (upstream 2026-09-23): family envelope carried over from opus-5 —
  // the *claude*opus* pattern would under-declare it as 200K/claude-budget.
  // Opus 5.5 rejects thinking.type "disabled" and forced tool_choice (any/tool) with 400.
  // Sonnet 5.5 turns thinking off with between_tools and caps effort at high.
  // Upstream declares these quirks on the shared rows (v0.5.104:97-101) — every
  // channel serving these ids inherits the same upstream restrictions.
  "claude-opus-5-5":   { pdf: true, vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
  "claude-opus-5-5-thinking": { pdf: true, vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
  "claude-opus-5-5-high": { pdf: true, vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
  "claude-opus-5-5-medium": { pdf: true, vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
  "claude-opus-5-5-low": { pdf: true, vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
  // Claude Opus 5.5 / Sonnet 5.5 dotted ids: Kiro preview (rateMultiplier: 2.0, 1M context) (#4410),
  // GitHub Copilot and Token Harbor. Same models as the dashed rows above, so the same 400s
  // apply: Opus 5.5 rejects thinking.type "disabled", Sonnet 5.5 takes "between_tools" in its
  // place, and both reject forced tool_choice (any/tool).
  "claude-opus-5.5":                   { pdf: true, vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
  "claude-opus-5.5-thinking":          { pdf: true, vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
  "claude-opus-5.5-agentic":           { pdf: true, vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
  "claude-opus-5.5-thinking-agentic":  { pdf: true, vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
  "claude-sonnet-5.5":                 { pdf: true, vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },

  // OpenCode Free Muse Spark — multimodal (text+image per models.dev meta/muse-spark)
  // via OpenAI Responses input_image; reasoning supports up to xhigh.
  "muse-spark-1.2-contributor-free": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
  "muse-spark-1.3-contributor-free": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
  // OpenCode Free limited-time free catalog (opencode.ai/docs/zen). Metadata
  // is conservative: plain chat/completions, no advertised vision, moderate
  // context — the *gemini*/*-3* etc. patterns do NOT apply to these ids.
  "big-pickle":                { reasoning: true, thinkingFormat: "openai", contextWindow: 262144, maxOutput: 65536 },
  "mimo-v2.5-free":            { reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 65536 },
  "ling-3.0-flash-fin-free":   { reasoning: true, thinkingFormat: "openai", contextWindow: 131072, maxOutput: 32768 },
  // 3.1 窗口翻倍到 256K（models.dev opencode 262144/32768），仍纯文本进。
  "ling-3.1-flash-free":       { reasoning: true, thinkingFormat: "openai", contextWindow: 262144, maxOutput: 32768 },
  // 裸键 ling-3.1-flash（无 -free 后缀）：QwenWork CN live 目录 2026-11-25 上架
  // （限时1折 0.1x，is_vl:false 纯文本）。models.dev llmgateway 条目报 1M/32768。
  // 不写会落 `*ling-*` 兜底（128K、无 thinkingFormat），窗口被砍 1/8。
  "ling-3.1-flash":            { reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 32768 },
  "nemotron-3-ultra-free":     { reasoning: true, thinkingFormat: "openai", contextWindow: 262144, maxOutput: 65536 },
  "nemotron-3.5-lightning-free": { reasoning: true, thinkingFormat: "openai", contextWindow: 262144, maxOutput: 65536 },
  "claude-opus-5-thinking-agentic": {pdf: true,  vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-4.6":   {pdf: true,  vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-4.7":   {pdf: true,  vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-4-7":   {pdf: true,  vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-4.8":   {pdf: true,  vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-4-6":   {pdf: true,  vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-4-8":   {pdf: true,  vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-4.8-thinking": {pdf: true,  vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-4-8-thinking": {pdf: true,  vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  // 4.6 的 thinking 变体必须显式列出（2026-09-26）：antigravity 的 id 是横杠形态
  // `claude-opus-4-6-thinking`，点号 pattern `*claude*opus-4.6*` 匹配不上，会落到
  // `*claude*opus*` → DEFAULT 200000/64000。第一方 1M/128000 三处一致（anthropic、
  // google-vertex claude-opus-4-6@default、bedrock anthropic.claude-opus-4-6-v1）；
  // antigravity 正是 vertex 中转（上游 400 报文里 req_vrtx 佐证）。
  "claude-opus-4.6-thinking": { vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-4-6-thinking": { vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-sonnet-4.6": {pdf: true,  vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-sonnet-4-6": {pdf: true,  vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-sonnet-5": {pdf: true,  vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  // sonnet-5-5 注册到 claude registry（翻译器归一化另行处理）；精确键与
  // `*claude*sonnet-5*` pattern 同值，锁死解析结果不受 pattern 顺序调整影响。
  "claude-sonnet-5-5": { pdf: true, vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
  "claude-sonnet-5-5-thinking": { pdf: true, vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
  "claude-sonnet-5-5-high": { pdf: true, vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
  "claude-sonnet-5-5-medium": { pdf: true, vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
  "claude-sonnet-5-5-low": { pdf: true, vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
  "claude-sonnet-5-thinking": {pdf: true,  vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-sonnet-5-agentic": {pdf: true,  vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-sonnet-5-thinking-agentic": {pdf: true,  vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  // Haiku 5.5 与 Opus 5.x / Sonnet 5.x 同为 1M/128000 adaptive 第一方规格
  // （models.dev anthropic/claude-haiku-5-5）。必须落到本键而不是下方
  // `*claude*haiku*` 的 claude-budget 200K/64K——见上一条 sonnet-5 的说明。
  "claude-haiku-5-5": { vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },

  // Gemini image-gen / OpenAI image / xai image variants
  "gpt-image-1":       { imageOutput: true, tools: false },

  // GLM vision variant (text GLM has no vision)
  "glm-4.6v":          { vision: true, reasoning: true, thinkingFormat: "zai", contextWindow: 128000 },
  "GLM-4.6V-Flash":    { vision: true, reasoning: true, thinkingFormat: "zai", contextWindow: 200000 },
  "glm-5.3-flash":     { vision: true, videoInput: true, pdf: true, reasoning: true, thinkingFormat: "zai", contextWindow: 1000000, maxOutput: 131072 },
  // x 变体与基础版同规格（models.dev zai 与 zhipuai 两条都报 text+image+video+pdf、
  // 1M/131072）。不加这行会落到 `*glm-5*` 兜底：200K 窗口、无多模态。
  "glm-5.3-flashx":    { vision: true, videoInput: true, pdf: true, reasoning: true, thinkingFormat: "zai", contextWindow: 1000000, maxOutput: 131072 },

  // Qwen plain coder/text (no vision) — registry "vision-model" / "coder-model" aliases
  "vision-model":      { vision: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000 },
  "coder-model":       { reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000 },

  // opencode-go 公开目录里这批 id 都是「模型自己的名字」（换一家转售商也是同一个
  // 模型），所以写 canonical 而不是 provider 行。通配 `*glm-5*` / `*qwen*max*` /
  // `*qwen*` / `*mimo*` / `hy3*` / `*grok-4.5*` / `*gpt-5*` 都是跨供应商共享的兜底，
  // 改它们会波及别人，因此只加精确行。来源都是第一方 models.dev 条目；与转售商冲突时
  // 取第一方。
  "glm-5.3":        { reasoning: true, thinkingFormat: "zai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 131072 }, // zai + zhipuai 一致；thinking 不可关闭
  "glm-5.3-fast":   { reasoning: true, thinkingFormat: "zai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 131072 },
  // GLM-5.4（2026-11-23 发布，models.dev zai/zhipuai-coding-plan 两条一致）：多模态旗舰
  // text+image+video+pdf、1M/131072、reasoning effort low/high/max。QwenWork CN live 目录
  // 同日上架（2026-11-25 探测，1.2x 首发上线），id 与第一方同名——与 glm-5.3 同理由写
  // canonical。不写会落 `*glm-5*` 兜底：200K 窗口、vision:false，图片被剥。
  "glm-5.4":        { vision: true, videoInput: true, pdf: true, reasoning: true, thinkingFormat: "zai", contextWindow: 1000000, maxOutput: 131072 },
  // 火山方舟 Coding Plan 的 GLM-5.4 用带上线日后缀的 id `glm-5-4-261123`
  // （2026-12-10 实拉目录元数据：context_window 1048576 / max_output 131072 /
  // input_modalities text+image+video / thinking types auto,enabled,disabled）。
  // 连字符数字形状不匹配 `*glm-5.4*`，会落 `*glm-5*` 的 200K/无视觉兜底。
  "glm-5-4-261123": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "zai", contextWindow: 1000000, maxOutput: 131072 },
  "glm-5.2":        { reasoning: true, thinkingFormat: "zai", contextWindow: 1000000, maxOutput: 131072 }, // zhipuai：窗口 1M
  "glm-5.1":        { reasoning: true, thinkingFormat: "zai", contextWindow: 200000, maxOutput: 131072 }, // zhipuai：窗口与兜底同值，只有输出上限要改
  "glm-5":          { reasoning: true, thinkingFormat: "zai", contextWindow: 204800, maxOutput: 131072 }, // zai + zhipuai（models.dev 已标 deprecated）
  "qwen3.8-max":    { vision: true, videoInput: true, pdf: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 131072 }, // alibaba：text+image+video+pdf
  "qwen3.8-flash":  { vision: true, videoInput: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 131072 }, // alibaba：text+image+video
  "mimo-v2-pro":    { contextWindow: 1048576, maxOutput: 131072 }, // xiaomi：纯文本；`*mimo*` 既误标 vision 又把窗口写成 262144
  "mimo-v2.5-pro":  { contextWindow: 1048576, maxOutput: 131072 }, // xiaomi：纯文本；`*mimo*v2.5*` 误标 vision+audioInput+videoInput（同族非 pro 才是多模态）
  // V2.6（mimo.mi.com 模型列表，页面更新 2026-09-21）：pro 与 flash **都**标「全模态理解」
  // ——与纯文本的 v2.5-pro 不同；窗口 1M、最大输出 128K。必须显式列出：两者都不匹配
  // `*mimo*v2.5*`，只会落到最泛的 `*mimo*`，那条兜底把窗口写成 262144 且只给 vision，
  // headroom/上下文压缩就会按真实窗口的 1/4 计算。未标 pdf：官方只列图片/音频/视频理解。
  // 也**未**标 reasoning：上游用非标准的 `thinking:{type:"enabled"|"disabled"}`（文档明说
  // 「不是标准 OpenAI 参数」），本仓库没有 thinkingFormat 能发出这个形状，而 `"openai"` 会发
  // `reasoning_effort`——小米文档未收录，贸然发送有 400 风险。深度思考上游默认开启，故当前
  // 表现为「有思考、无档位控制」；要补档位需新增 mimo 专用 thinkingFormat（见提交说明）。
  "mimo-v2.6-pro":   { vision: true, audioInput: true, videoInput: true, contextWindow: 1048576, maxOutput: 131072 },
  "mimo-v2.6-flash": { vision: true, audioInput: true, videoInput: true, contextWindow: 1048576, maxOutput: 131072 },
  // OpenCode zen 免费档的 v2.6 flash（官方 /zen/v1/models 2026-09-30 在列）：
  // 与付费 mimo-v2.6-flash 同一族全模态规格；不显式声明会落 *mimo* 兜底被压成
  // vision-only / 262144 窗口。
  "mimo-v2.6-flash-free": { vision: true, audioInput: true, videoInput: true, contextWindow: 1048576, maxOutput: 131072 },
  // UltraSpeed 是 pro 的加速档，模态/窗口相同；显式列出，否则同样只落到 `*mimo*` 兜底。
  "mimo-v2.6-pro-ultraspeed": { vision: true, audioInput: true, videoInput: true, contextWindow: 1048576, maxOutput: 131072 },
  // Token Plan 的 Claude 原生变体：upstreamModelId 就是 mimo-v2.6-pro，能力相同。必须显式
  // 列出，否则 id 里的 "claude" 会命中 `*claude*` 兜底（200K/64K），headroom 按真实窗口 1/5 计。
  "mimo-v2.6-pro-claude": { vision: true, audioInput: true, videoInput: true, contextWindow: 1048576, maxOutput: 131072 },
  "mimo-v2-omni":   { vision: true, audioInput: true, videoInput: true, pdf: true, contextWindow: 262144, maxOutput: 131072 }, // xiaomi：text+image+audio+video+pdf
  "hy3":            { reasoning: true, thinkingFormat: "hunyuan", contextWindow: 256000, maxOutput: 128000 }, // tencent-tokenhub；`hy3*` 的 262144/262144（输出=窗口）无来源
  "hy3-preview":    { reasoning: true, thinkingFormat: "hunyuan", contextWindow: 256000, maxOutput: 64000 }, // tencent-tokenhub：预览版输出（64000）比正式版（128000）更小
  // StepFun 第一方（platform.stepfun.com，2026-09 文档）：兜底模式 `*step-*` 是 128K 旧值；
  // 这里按官方页标注修正窗口并补视觉/视频输入。maxOutput 官方未给确定值（step-5-preview
  // 明说 max_tokens 默认不限）→ 省略，走 DEFAULT 兜底。转售行（tokenrouter/commandcode 的
  // stepfun/step-*）经 baseModel 同键命中，取第一方与旧惯例一致。
  "step-5-preview":     { vision: true, videoInput: true, reasoning: true, thinkingFormat: "step", contextWindow: 1000000 },
  "step-5":             { vision: true, videoInput: true, reasoning: true, thinkingFormat: "step", contextWindow: 1000000, maxOutput: 65536 },
  "step-3.7-flash":     { vision: true, videoInput: true, reasoning: true, thinkingFormat: "step", contextWindow: 256000 },
  "step-3.5-flash":     { reasoning: true, thinkingFormat: "step", contextWindow: 256000 }, // 仅文本（官方：不支持图片输入）
  "step-3.5-flash-2603": { reasoning: true, thinkingFormat: "step", contextWindow: 256000 },
  "step-1o-turbo-vision": { vision: true, contextWindow: 32000 },
  "step-router-v1":     { reasoning: true, thinkingFormat: "step", contextWindow: 256000 }, // Step Plan 专属智能路由模型；官方未标注窗口，与 step-3.x 同档（否则 `*step-*` 兜底给 128K）
  "grok-4.5":       { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 500000, maxOutput: 500000 }, // xai：输出上限等于窗口，与 `*grok-4.6*` 同值
  "grok-4.6":       { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 500000, maxOutput: 500000 }, // xai：与 `*grok-4.6*` 同值，仅补 pdf
  "grok-4.7":       { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 500000, maxOutput: 500000 }, // xai 第一方（2026-09-26）：与 grok-4.6 同规格（500000/500000，text+image+pdf）；opencode-go 端点表将其列入 /responses
  "gpt-5.6-luna":   { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 1050000, maxOutput: 128000 }, // openai（第一方）；`*gpt-5*` 给的 400000 是 codex 系列的保守值
  "gpt-6-luna":     { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 1050000, maxOutput: 128000 }, // openai（2026-09-26）：与 gpt-5.6-luna 同规格（azure/aihubmix/opencode-go 条目一致，1050000/128000，text+image+pdf）
  "kimi-k2.6":      { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", contextWindow: 262144, maxOutput: 262144 }, // moonshotai：与 `*kimi*k2*` 同值，仅补 videoInput

  // Kimi flagship + coding (platform + Kimi Code ids) — vision/video native
  "kimi-k3":           { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
  "k3":                { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
  "k3-256k":           { vision: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 262144, maxOutput: 131072 },
  "kimi-k3.1-pro":     { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
  "k3.1-pro":          { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
  "kimi-k3.1-pro-highspeed": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
  "k3.1-pro-highspeed":{ vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
  "kimi-k3.1-pro-fast":{ vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
  // Kimi K3.2 Flash（2026-12-22 官方发布，platform.kimi.ai/docs/models.md +
  // www.kimi.com/code/docs/en/kimi-code/models.html）：Kimi 首个 Flash 模型——
  // 1M 上下文（1,048,576）、原生图片+视频输入、always-on reasoning（effort low/high/max）。
  "kimi-k3.2-flash":   { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
  "k3.2-flash":        { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
  // StepAudio 3 Music（stepfun 原生 /v1/audio/music 异步任务，docs 2026-11-05）：
  // 输入 自然语言+歌词+可选参考音频，输出音乐；非 chat 模型，无上下文口径——
  // audioInput/audioOutput 声明给 UI 徽章，窗口/输出取保守占位（kind:"music" 不进
  // chat 能力审计的 floor 回放）。
  "stepaudio-3-music-preview": { audioInput: true, audioOutput: true, contextWindow: 32000, maxOutput: 32000 },
  "kimi-for-coding":   { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 65536 },
  "kimi-for-coding-highspeed": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 262144, maxOutput: 65536 },
  "kimi-k2.7-code":    { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 262144, maxOutput: 65536 },
  "kimi-k2.7-code-highspeed": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 262144, maxOutput: 65536 },

  // Agnes AI (agnes-ai / agnes-ai-cn) — OpenAI-compatible gateway; multimodal
  // (text+image input) + reasoning. Specs from official docs
  // agnes-ai.com/zh-Hans/docs/{agnes-25-flash,agnes-25-pro}. agnes-2.0-flash &
  // 2.5-pro-alpha are deprecated upstream — not registered here (migrate to
  // 2.5-flash / 2.5-pro).
  "agnes-2.5-flash":  { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 512000, maxOutput: 65536 },
  "agnes-2.5-pro":    { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 65536 },

  // DeepSeek V4 视觉实验版。写成 canonical（而非 provider 行）是因为同一个 id
  // 被四家同时上架——commandcode、deepseek、opencode-go 与 B.AI——而它们原本
  // 全部落到 `*deepseek-v4*` 通配，那条通配不声明 vision，于是这个名字里就写着
  // vision 的模型被判为纯文本、图片会在 modality 层被静默剥掉。
  // 值取自 19 条 models.dev 条目（nano-gpt / orcarouter / above / crossmodel /
  // huggingface `deepseek-ai/DeepSeek-V4-Flash-Vision-Exp` 等），一致报
  // text+image、1M 输入、384K 输出。thinkingFormat 沿用通配的 deepseek 形状，
  // 不改动这四家现有的请求报文。
  // ⚠️ 裸的 `deepseek-v4-flash` 不是这个模型——转售商端它是纯文本（Ark 第一方
  // `deepseek-v4-flash-ga-260731` 报 attach:false），因此刻意不给它写行，让它继续
  // 落通配的 vision:false。注意 DeepSeek 第一方自 2026-09-10 起把这个 id（连同
  // `deepseek-v4-pro`）临时路由到多模态的 V4.1 Flash，但转售商仍挂纯文本
  // V4-Flash，所以这里仍取保守值；需要视觉请走 `deepseek-flash`。
  "deepseek-v4-flash-vision-exp": { vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 1000000, maxOutput: 384000 },

  // DeepSeek-V4.1-Flash 有两个官方 id，各占一行，都写成 canonical（模型自身的名字，
  // 多家 reseller 会复用）：
  //   · `deepseek-flash` —— 第一方 2026-09-10 更新日志定的新名（「Change the model
  //     name to deepseek-flash to call the latest V4.1 Flash model」），opencode-go
  //     的 /models 目录里也挂着同名 id。
  //   · `deepseek-v4.1-flash` —— opencode-go 官方文档表主推的 id；codebuddy-cn 的同名
  //     模型走它自己的 provider 行（openai 思考格式，provider 行优先）。
  // 两行同源：更新日志写明是 native multimodal，同页 Models & Pricing 表逐项给出
  // 1M 输入 / MAX OUTPUT 384K / Vision ✓ / 思考默认开且可切非思考；models.dev 上
  // `deepseek-v4.1-flash` 的 24 条条目一致报 text+image 1M/384000。
  // 不写的话：`deepseek-flash` 落到 `*deepseek*` 通配（V3 时代的 128K / 64000 /
  // vision:false），`deepseek-v4.1-flash` 落到 `*deepseek-v4*` 通配（1M/384000 但
  // vision:false）——两者都会把图片在 modality 层静默剥掉。
  "deepseek-flash": { vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 1000000, maxOutput: 384000 },
  "deepseek-v4.1-flash": { vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 1000000, maxOutput: 384000 },
  "deepseek-v4.1-flash-fast": { vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 1000000, maxOutput: 384000 },
  "deepseek-v4.1-flash-ultra-fast": { vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 1000000, maxOutput: 384000 },
  "deepseek-v4.1-flash-ultrafast": { vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 1048576, maxOutput: 384000 },
  "deepseek-v4.1-flash-free": { vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 200000, maxOutput: 32000 },
  // 横杠形态别名：部分转售商以 `deepseek-v4-1-flash`（点号换成横杠）暴露同一模型；
  // 裸配会落 `*deepseek-v4*` 通配（vision:false），图片在 modality 层被静默剥掉。
  "deepseek-v4-1-flash": { vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 1000000, maxOutput: 384000 },

  // ── models.dev 补齐（此前这些 id 全部落 DEFAULT_CAPABILITIES：vision 被剥、
  // contextWindow 200000、maxOutput 64000）──
  // 写 canonical 而非 provider 行的理由：这些 id 是模型自身的名字，reseller
  // （commandcode / tokenrouter / kilo / cline …）随时可能挂同一个 id，一行即可
  // 覆盖；带 vendor 前缀的写法（sakana/fugu-ultra、meta/muse-spark-1.1）按
  // baseModel 也能命中。thinkingFormat 一律 openai——这些上游都是 OpenAI 兼容
  // 网关，与本文件 big-pickle / agnes-2.5-* 等既有行同一口径；非 OpenAI 兼容的
  // 上游（DeepSeek 官方、Kimi、GLM）各走已有的 provider 行或专用 pattern。
  // 来源：models.dev 快照，逐条注明条目；多家冲突时取保守值并说明。
  "muse-spark-1.1":            { vision: true, videoInput: true, pdf: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 }, // meta/muse-spark-1.1；与既有-1.2-contributor-free(-1.3) 行同值
  "muse-spark-1.2":            { vision: true, videoInput: true, pdf: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 }, // meta/muse-spark-1.2
  "muse-spark-1.3":            { vision: true, videoInput: true, pdf: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 }, // meta/muse-spark-1.3（付费档，opencode-zen /zen/v1 在列）
  "muse-spark-1.2-contributor":{ vision: true, videoInput: true, pdf: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 }, // meta/muse-spark-1.2-contributor
  "muse-spark-1.3-contributor":{ vision: true, videoInput: true, pdf: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 }, // meta/muse-spark-1.3-contributor（第一方）；与 -1.2-contributor 同值（另有 -free 变体行）
  // Sakana Fugu Ultra：各家都报 text+image、1M 输入；输出上限有两派——第一方
  // sakana 报 1000000（等于“无上限”），pioneer/requesty/empiriolabs 一致报 131072，
  // 取后者作保守上限（maxOutput 是 claude.js adjustMaxTokens 的硬夹子）。
  "fugu-ultra":                 { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 131072 },
  // （曾为 stealth/ox-alpha 写过一行：该 id 已下架，实为 glm-5.3-flash 的测试马甲——
  // 同一家的 z-ai/glm-5.3-flash 才是正式 id。已知马甲不再声明，否则将来它作为
  // “私有代号”重新出现在某家 reseller 列表里会被误当成独立模型。）
  // 腾讯混元 Hy4 Preview：9 处条目（含第一方 tencent-tokenhub）全部 in:text——
  // “预览版”名字里没有多模态线索，早先按视觉模型写过 vision:true 是错的。
  // 此处覆盖 commandcode / codebuddy-intl；codebuddy-cn 另有 provider 行
  // （thinkingCanDisable:false 是服务端口径，保留）。
  "hy4-preview":                { reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 64000 },
  "hy4":                        { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 65536 },
  "hy4-flash":                  { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 65536 },
  "hy4flash":                   { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 65536 },
  "hy4.1-flash":                { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 65536 },
  "hy4-flash-free":             { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 65536 },
  "gpt-6.3-astra":              { vision: true, pdf: true, audioInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1050000, maxOutput: 128000 },
  "gemini-helium":              { vision: true, videoInput: true, audioInput: true, pdf: true, reasoning: true, thinkingFormat: "gemini-level", contextWindow: 1048576, maxOutput: 65536 },
  "muse-ember-1.1":             { vision: true, videoInput: true, pdf: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 270000 },
  "muse-ember-1.1-free":        { vision: true, videoInput: true, pdf: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 270000 },
  "subq-savant-1.4-free":       { vision: true, pdf: true, reasoning: true, thinkingFormat: "openai", contextWindow: 4194304, maxOutput: 4194304 },
  "beam-contributor":           { reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
  "iceman-contributor-free":    { reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
  "flint-v1.1-free":            { reasoning: true, thinkingFormat: "openai", contextWindow: 262144, maxOutput: 262144 },
  "amazon-ergo-1.0":            { reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
  // 2026-12-29 Command Code 目录同步补齐（来源：https://commandcode.ai/models 官方规格；
  // maxOutput 无公开值时取保守值 131072 / 128000 / 65536 或同族已有行）。
  "ergo-1.0":                   { reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
  "muse-ember":                 { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
  "muse-spark-open":            { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
  "muse-wonder-1.0":            { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 128000 },
  "ornith-1.5-122b":            { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 262144, maxOutput: 65536 },
  "flint-v1.1:free":            { reasoning: true, thinkingFormat: "openai", contextWindow: 262144, maxOutput: 262144 },
  "beam-contributor:free":      { reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
  "crux-alpha:free":            { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
  "glyph-cluster:free":         { reasoning: true, thinkingFormat: "openai", contextWindow: 256000, maxOutput: 131072 },
  "subq-savant-1.4":            { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 4194304, maxOutput: 128000 },
  "subq-savant-1.5":            { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 4194304, maxOutput: 128000 },
  "nemotron-3.5-super-vl":      { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 262144, maxOutput: 131072 },
  "claude-fable-5-2":           { vision: true, pdf: true, reasoning: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "qwen3.8-omni-flash":         { vision: true, audioInput: true, videoInput: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 131072 },
  // OpenAI gpt-audio：输入 text+audio(+pdf)、输出 text+audio，无视觉。
  "gpt-audio":                  { audioInput: true, audioOutput: true, contextWindow: 128000, maxOutput: 16384 },
  "gpt-audio-mini":             { audioInput: true, audioOutput: true, contextWindow: 128000, maxOutput: 16384 },
  "LongCat-2.0":                { reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 131072 }, // longcat/LongCat-2.0（第一方）；纯文本
  // LongCat-2.5-Preview（2026-09-25 上线，第一方）：快速开始限流规则 1M/128K；
  // 视觉理解文档确认图片（image_url 块）+ 视频（video_url 块）输入；chat 文档
  // 确认 thinking {type:enabled|disabled} 开关与 reasoning_content 响应。
  "LongCat-2.5-Preview":        { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 131072 },
  // LongCat-2.5 正式版（2026-11 GA，第一方）：官方《模型参数参考》页——上下文
  // 1,048,576(1M)、max_tokens 上限 262,144(256K)、thinking_budget 上限 262,144、
  // 思考开关 thinking {type:enabled|disabled}；视觉理解文档确认 image_url +
  // video_url 输入。能力面与 2.5-Preview 同族，但窗口/输出上限按正式版文档放宽
  // （Preview 那行的 1M/128K 是 Preview 期的限流口径）。
  "LongCat-2.5":                { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 262144 },
  // 同上，小写裸 id（与 longcat-2.0 同理由：canonical 查表区分大小写；转售商的
  // "meituan/longcat-2.5" 走命名空间回退已由上一行覆盖，此行给裸小写 id 兜底）。
  "longcat-2.5":                { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 262144 },
  // opencode-go 的目录用小写 longcat-2.0，而 canonical 查表区分大小写 → 必须单独一行
  // （同值，来源同上；models.dev 的 opencode-go 条目 1000000/131072 与第一方一致）。
  "longcat-2.0":                { reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 131072 }, // 同上，小写 id
  // LongCat 2.5 Preview 免费档（2026-09-26）：models.dev 的 opencode-go/opencode 条目
  // 一致报 text+image、1M/131072 —— 比 2.0 多了图像输入。
  "longcat-2.5-preview-free":   { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 131072 },
  // opencode-go 的免费 id：models.dev（opencode-go/opencode 两处条目一致）报
  // text+image+video、1048576 窗口、输入/输出各 524288。名字读不出多模态，
  // 必须显式声明，否则 vision 落 false 图片被剥。
  "space-bunny-free":           { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 524288 },
  // 付费版 Space-Bunny（opencode-go 目录；models.dev opencode-go 1048576/524288，
  // text+image+video 进）。codebuddy-cn 的同名条目在 provider 层优先，不受影响。
  "space-bunny":               { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 524288 },
  // MiniMax Code（CreditDaddy MiniMax 线实测 + 官方客户端设置面板 2026-10-03）：
  //   - M3.1-Flash：思考深度五档（default/low/medium/high/xhigh/max，
  //     无 off → canDisable:false），thinking.effort 由 minimax 形态透传；
  //   - M3：思考是开/关切换（客户端有「思考」开关、无档位）→ canDisable:true,
  //     显式成行修正 *minimax-m3* pattern 的 canDisable:false（该行写于 M3 无
  //     开关的旧认知）；上下文 512K/1M 两档是 MiniMax 侧的用量分档（1M 用量
  //     较高），能力表按上限声明。
  // 正式 id 与旧 -Preview 各占一行、数值一致（issue #71）：不写正式行会落到
  // `*minimax-m3*` 家族兜底，videoInput 丢失（视频块被剥）、maxOutput 压到
  // 131072、thinkingCanDisable 语义错位——全是静默掉档，没有任何报错。
  // MiniMax M4（2026-12-03 发布）：官方文档写明 API 型号 `MiniMax-M4`、1M 上下文、原生多模态；
  // Anthropic 兼容页写明 M4 与 M3.1-Flash 一样 always think（发 disabled 回 400）→ canDisable:false，
  // 思考深度走 effort 五档（low/medium/high/xhigh/max，默认 max）。图片/视频输入按该页
  // 「Messages Field Support」（image、video 均 Supported，示例即用 M4）声明。
  // maxOutput 262144 官方文档未给，取 models.dev 的 minimax/minimax-cn 与 opencode-go 公开目录
  // （两处一致）。不写这行会落到 `*minimax*` 兜底：vision 丢、上下文 200K、输出 131072。
  "MiniMax-M4":                 { vision: true, videoInput: true, reasoning: true, thinkingFormat: "minimax", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 262144 },
  "MiniMax-M4-Highspeed":       { vision: true, videoInput: true, reasoning: true, thinkingFormat: "minimax", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 262144 },
  "MiniMax-M3.1-Flash":         { vision: true, videoInput: true, reasoning: true, thinkingFormat: "minimax", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 512000 },
  // `-Preview` 已于 2026-11-25 从三条 minimax-code 线下架（用户口径，正式 id 上位满
  // 一个周期），但本行与下面的小写行**故意留着**：注册表不是请求闸（`isValidModel`
  // 无调用方、`getModelUpstreamId` 原样透传），存量组合 / modelLock / disabledModels
  // 里写过旧 id 的请求仍会带着它走到这里；删行就落 `*minimax-m3*` 兜底，踩回 #71
  // 那个静默掉档的坑（剥 videoInput、512000→131072）。转售商目录若还在下发该 id 同理。
  "MiniMax-M3.1-Flash-Preview": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "minimax", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 512000 },
  // 小写 / 命名空间拼写（tokenrouter 的 `minimax/minimax-m3.1-flash` 一类）。
  // canonical 查表区分大小写，不写这两行会落到 `*minimax-m3*` 家族兜底：
  // videoInput 丢、maxOutput 从 512000 压到 131072——与 #71 同一类静默掉档。
  "minimax-m3.1-flash":         { vision: true, videoInput: true, reasoning: true, thinkingFormat: "minimax", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 512000 },
  "minimax-m3.1-flash-preview": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "minimax", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 512000 },
  // tokenrouter 的 `:free` 变体是独立 id（不是别名）：不单独成行会落到
  // `*minimax-m3*` 兜底，videoInput 丢、maxOutput 压到 131072——踩的正是 #71 那个坑。
  "minimax-m3.1-flash:free":    { vision: true, videoInput: true, reasoning: true, thinkingFormat: "minimax", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 512000 },
  "MiniMax-M3":                 { vision: true, videoInput: true, reasoning: true, thinkingFormat: "minimax", thinkingCanDisable: true, contextWindow: 1000000, maxOutput: 131072 },
  // Fledge Alpha Free（opencode zen 目录；models.dev opencode 条目 2026-10-02）：
  // text+image 进、1M/131072、reasoning/tool_call 均 true——与 space-bunny-free
  // 同形（openai 转发，thinkingFormat: openai）。
  "fledge-alpha-free":          { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
  // Exo Free（opencode zen 目录；models.dev opencode 条目）：与 fledge-alpha-free
  // 同形——text+image 进、1M/131072、reasoning/tool_call 均 true。
  "exo-free":                   { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
  "sensenova-6.8-flash-lite":   { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 262144, maxOutput: 65536 }, // sensenova（第一方）
  "venice-uncensored-1-2":      { vision: true, contextWindow: 128000, maxOutput: 8192 }, // venice（第一方）；无 reasoning
  // Morph：第一方明说纯文本且 **不支持工具调用**（tools:false 必须显式写，
  // DEFAULT_CAPABILITIES 里 tools 默认为 true）。
  "morph-v3-large":             { tools: false, contextWindow: 32000, maxOutput: 32000 }, // morph（第一方）
  "morph-v3-fast":              { tools: false, contextWindow: 16000, maxOutput: 16000 }, // morph（第一方）
  // Dots (小红书 Dots Studio dots3-note-prev): 512K context, multimodal vision, reasoning
  "dots3-note-prev":            { vision: true, reasoning: true, contextWindow: 524288, maxOutput: 64000 },
};

// Case-insensitive index over MODEL_CAPABILITIES for the resolver's step-2b
// fallback (see getCapabilitiesForModel). Exact-cased lookups still win first,
// so this only recovers rows a reseller's casing would otherwise miss. On a
// case-collision the first-declared row wins (deterministic; today's only
// collisions — LongCat-2.0 vs longcat-2.0 and LongCat-2.5 vs longcat-2.5 —
// carry byte-identical caps).
const MODEL_CAPABILITIES_CI = (() => {
  const idx = {};
  for (const [key, caps] of Object.entries(MODEL_CAPABILITIES)) {
    const lk = key.toLowerCase();
    if (!(lk in idx)) idx[lk] = caps;
  }
  return idx;
})();

const KIRO_GPT_5_6_CAPABILITIES = { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 272000, maxOutput: 128000 };

// Codex OAuth (ChatGPT backend) — per-model context window reported by upstream
// (lower than OpenAI API's 1.05M). Sol differs from Terra/Luna. #2720
const CODEX_GPT_56_SOL_CAPS  = { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 372000, maxOutput: 128000 };
const CODEX_GPT_56_DEFAULT_CAPS = { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 272000, maxOutput: 128000 };
// [1m] 长上下文变体（上游 9f41ee75）：同一上游模型，窗口放宽到 872k。
const CODEX_EXTENDED_CAPS = { ...CODEX_GPT_56_DEFAULT_CAPS, contextWindow: 872000 };

// Devin CLI 的 registry 给这批 GPT 档位模型标了 200k 窗口（registry/devin-cli.js）。
// provider 行是短路语义（不与 pattern 合并），所以 GPT 的特性/输出字段要带全，
// 否则回落到 `*gpt-5*` 通配时 vision/search 字段会丢（上游 89ffac5a）。
const DEVIN_CLI_GPT_CAPS = { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 200000, maxOutput: 128000 };

// Gemini 4 Hydrogen (Sonar) on Antigravity — one profile, four registry ids
// (the bare live entity + three tier aliases routed onto it, #174). Values come
// from the live fetchAvailableModels row (2026-11-26, identical on 3 accounts):
// maxTokens 1048576 / maxOutputTokens 65536 / supportsImages / supportsVideo /
// supportsThinking with minThinkingBudget 32. Image input was additionally
// confirmed with a real 32×32 two-colour PNG (answered the correct colour);
// video rests on the catalog declaration only, not probed. thinkingCanDisable:
// false matches the 400 "Thinking level MINIMAL is not supported for this
// model" the live entity answers — same always-on contract as the *gemini-4*
// pattern, restated here because the output ceiling differs.
const GEMINI_4_HYDROGEN_CAPS = {
  vision: true,
  videoInput: true,
  // supportedMimeTypes on the same row carries application/pdf — declared here
  // so replacing the *gemini-4* pattern (which also said pdf:true) does not
  // quietly start stripping documents.
  pdf: true,
  reasoning: true,
  search: true,
  thinkingFormat: "gemini-level",
  thinkingCanDisable: false,
  contextWindow: 1048576,
  maxOutput: 65536,
};

// Qoder 的客户端还可以按 registry 的显示名寻址（如 "qoder/Qwen3.8-Max"）。没有
// 别名时这些名字会绕过 provider 行，落进通用族 pattern（*qwen*max* 等）或地板，
// 拿到的是「思考可关」的通用语义——与 qoder 执行器丢弃客户端 thinking 意图、
// 上游 modelConfig 固定的事实冲突。
//
// aliased(map, aliasOf)：map 是 literal 单行真源（内部 id → 能力）；aliasOf 是
// 显示名 → 内部 id。返回真源 + 程序化派生的别名列（别名与真源指向同一对象，改
// 真源即同步全部别名）。
function aliased(map, aliasOf) {
  const out = { ...map };
  for (const [alias, id] of Object.entries(aliasOf)) out[alias] = map[id];
  return out;
}

// Qoder INTL 与 CN 共有的显示名 → 内部 id（以两份 registry 的 `name` 字段为准逐
// 个核对）。CN 另多 Qwen3.7-Flash / GLM-5.2 两款，见 QODER_CN_NAME_ALIASES。
const QODER_NAME_ALIASES = {
  "Qwen3.8-Max": "qmodel_38max",
  // 2026-11-11: QoDuck 转正 Qwen4-Max-Preview（key 复用 qmodel_latest）。
  // 旧名 alias（Qwen3.7-Max / QoDuck）按 dfmodel→DeepSeek-V4-Flash 的先例一并
  // 移除——别名键必须能在 registry 找到对应条目，留着会被 audit 判 dead row。
  // 2026-11-18 live 探测：qmodel_latest = Qwen4-Max（0.4x），
  // qmodel_latest_preview = Qwen4-Max-Preview（0.1x）。
  "Qwen4-Max": "qmodel_latest",
  "Qwen4-Max-Preview": "qmodel_latest_preview",
  "Qwen3.7-Plus": "qmodel",
  "Qwen3.8-Flash": "qfmodel",
  "Kimi-K3.1-Pro": "kmodel_latest",
  "Kimi-K2.8-Preview": "kmodel",
  "GLM-5.3": "gmodel",
  // 2026-11-25 live 探测双端：GLM-5.4 是独立 key `gmodel_latest`（0.8x、
  // tags:[new]），不是 GLM-5.3 的别名。
  "GLM-5.4": "gmodel_latest",
  "GLM-5.3-Flash": "gfmodel",
  "DeepSeek-V4-Pro": "dmodel",
  // Qoder 2026-10 起把 dfmodel 显示为 DeepSeek-V4.1-Flash-1017（客户端模型卡确认）。
  // 旧名 DeepSeek-V4-Flash 不再出现在模型表里，别名一并移除——留着会被
  // audit-capabilities 判成 dead provider row（别名键必须能在 registry 找到对应条目）。
  // 2026-11-18 live 探测：dfmodel 显示名已是「DeepSeek-Flash」；旧名
  // DeepSeek-V4.1-Flash 1017 不再出现在目录，别名移除（dead row 会被 audit 判）。
  "DeepSeek-Flash": "dfmodel",
  "MiniMax-M3.1-Flash": "mmodel",
  // HungerG（`hmodel`）双端官方选型器都有（Free 徽章 / 0x），目录按
  // Cosy-Clienttype 门控，QODER_CATALOG_CLIENT_TYPE 起才下发。
  "HungerG": "hmodel",
};
const QODER_CN_NAME_ALIASES = {
  ...QODER_NAME_ALIASES,
  "快速": "fast",
  "Step-5-Preview": "jmodel",
  "Qwen3.7-Flash": "q37fmodel",
  "GLM-5.2": "gm51model",
};

/**
 * Provider-specific capability overrides. Keyed by provider alias/id.
 */
export const PROVIDER_CAPABILITIES = {
  orcaterm: Object.fromEntries(ORCATERM_MODELS.map((model) => [model.id, {
    vision: model.vision === true,
    reasoning: true,
    thinkingFormat: "openai",
    contextWindow: 128000,
    maxOutput: ORCATERM_CONFIG.maxOutputTokens,
    tools: true,
  }])),
  atomcode: Object.fromEntries(ATOMCODE_MODELS.map((model) => [model.id, {
    vision: model.vision === true,
    reasoning: true,
    thinkingFormat: "openai",
    contextWindow: model.contextWindow,
    maxOutput: model.maxOutput,
    tools: true,
  }])),
  // PhanthyCode — rows built from the static catalog in
  // config/phanthycode.js (contextWindow/maxOutput per model), same
  // shape as atomcode above. ⚠️ 推断：reasoning 全开、thinkingFormat
  // openai —— 上游未公布逐模型能力表，待 live 目录/实测校准。
  // vision：deepseek-v4.1-flash-1017 属 V4.1-Flash 家族，按仓库既有口径
  // （deepseek-v4-capabilities.test.js 钉住的「V4.1-Flash 一律多模态」）
  // 置 true，未在本通道实测；glm-5.3-flash 推断 true，其余 false。
  phanthycode: Object.fromEntries(PHANTHYCODE_CONFIG.models.map((model) => [model.id, {
    vision: model.id === "glm-5.3-flash" || model.id === "deepseek-v4.1-flash-1017",
    reasoning: true,
    thinkingFormat: "openai",
    contextWindow: model.contextWindow,
    maxOutput: model.maxOutput,
    tools: true,
  }])),
  // LobsterAI 的 yd-fast 是服务端预设档（"balanced"，按会话解析到具体模型，
  // 2026-12-04 解析为 deepseek-flash）。id 无家族线索，按 /api/models/available
  // 行的 supportsImage/supportsThinking/contextWindow 写死，其余 id 走正常解析。
  lobsterai: {
    "yd-fast": {
      vision: true, reasoning: true, thinkingFormat: "openai",
      contextWindow: 400000, tools: true,
    },
    // yd-ultra = "ultimate" 旗舰预设（同上，按 /api/models/available 行写死）。
    "yd-ultra": {
      vision: true, reasoning: true, thinkingFormat: "openai",
      contextWindow: 400000, tools: true,
    },
    // Ark 连字符 id（2-1 而非 2.1，*seed-2.1-pro* 命中不到）；LobsterAI 目录行：
    // supportsImage/supportsThinking=true，contextWindow 256000（转售上限，低于 TRAE 的 936k）。
    "doubao-seed-2-1-pro-260915": {
      vision: true, reasoning: true, thinkingFormat: "openai",
      contextWindow: 256000,
    },
  },
  // Kilo Gateway 的 `kilo-auto/*` 是**路由器档位**（上游自己决定落到哪个模型），
  // id 里没有任何模型家族线索，因此全部落 DEFAULT_CAPABILITIES（200K/64K、
  // vision:false）。kilo 官方条目给出了每档的实际承诺（2026-10-20 models.dev
  // `kilo` provider 核对）：
  //   free 256K/32K·纯文本·reasoning；frontier 1M/128K·vision+reasoning；
  //   balanced 1M/64K·vision+reasoning。
  // 不写这两行的话，前端调 frontier/balanced 时图片会在 modality 层被剥掉。
  "kilo-gateway": {
    "kilo-auto/free": {
      vision: false, reasoning: true, thinkingFormat: "openai",
      contextWindow: 256000, maxOutput: 32768,
    },
    "kilo-auto/frontier": {
      vision: true, reasoning: true, thinkingFormat: "openai",
      contextWindow: 1000000, maxOutput: 128000,
    },
    "kilo-auto/balanced": {
      vision: true, reasoning: true, thinkingFormat: "openai",
      contextWindow: 1000000, maxOutput: 65536,
    },
  },
  // Antigravity's display id is a legacy alias for Gemini 3.1 Pro High. It
  // does not contain the `gemini-3` substring, so the generic Gemini pattern
  // cannot identify its thinking support. Keep this provider-specific entry
  // aligned with the Antigravity/CLIProxyAPI model catalog.
  "antigravity": {
    // Antigravity 上的 Claude 5.5：Opus 5.5 拒 thinking disabled 与强制
    // tool_choice；Sonnet 5.5 关 thinking 用 between_tools 且 effort 上限 high。
    // quirks 限定在本 provider——共享行保持中性，别的渠道不受影响。
    "claude-opus-5-5":         { vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
    "claude-opus-5-5-high":    { vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
    "claude-opus-5-5-medium":  { vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
    "claude-opus-5-5-low":     { vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
    "claude-sonnet-5-5":       { vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
    "claude-sonnet-5-5-high":  { vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
    "claude-sonnet-5-5-medium": { vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
    "claude-sonnet-5-5-low":   { vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
    // Gemini 4 Argon: 1M output（上游实测），且不带 3 系的多模态输入尾部。
    // 覆盖 *gemini-4* pattern 的 64K/多模态判定。
    "gemini-4-argon-high":     { vision: true, reasoning: true, search: true, thinkingFormat: "gemini-level", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 1048576 },
    "gemini-4-argon-medium":   { vision: true, reasoning: true, search: true, thinkingFormat: "gemini-level", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 1048576 },
    "gemini-4-argon-low":      { vision: true, reasoning: true, search: true, thinkingFormat: "gemini-level", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 1048576 },
    // Gemini 4 Hydrogen (Sonar): spec read off the live fetchAvailableModels row
    // (2026-11-26, 3 accounts identical): 1M in / **65536** out, images + video,
    // thinking always-on. Without these rows the id resolves through the
    // `*gemini-4*` pattern, which carries the Argon-locked 1M output and no
    // videoInput — over-promising the window (clients read
    // `max_completion_tokens` from it) and hiding a modality the catalog
    // declares. All four registry ids (the bare entity + the three tier aliases
    // that route onto it, #174) share one object.
    "gemini-4-hydrogen-sonar":  GEMINI_4_HYDROGEN_CAPS,
    "gemini-4-hydrogen":        GEMINI_4_HYDROGEN_CAPS,
    "gemini-4-hydrogen-high":   GEMINI_4_HYDROGEN_CAPS,
    "gemini-4-hydrogen-medium": GEMINI_4_HYDROGEN_CAPS,
    "gemini-4-hydrogen-low":    GEMINI_4_HYDROGEN_CAPS,
    // Gemini Helium (Antigravity v2.42.0, 2026-12-17): models.dev `google`
    // reports 1M in / 65536 out, vision/video/audio/pdf, reasoning.
    "gemini-helium":            { vision: true, videoInput: true, audioInput: true, pdf: true, reasoning: true, search: true, thinkingFormat: "gemini-level", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 65536 },
    "gemini-helium-high":       { vision: true, videoInput: true, audioInput: true, pdf: true, reasoning: true, search: true, thinkingFormat: "gemini-level", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 65536 },
    "gemini-pro-agent": {
      vision: true,
      audioInput: true,
      videoInput: true,
      reasoning: true,
      search: true,
      thinkingFormat: "gemini-level",
      thinkingCanDisable: false,
      contextWindow: 1048576,
      maxOutput: 65535,
    },
  },
  // NVIDIA NIM is OpenAI-compatible → rejects MiniMax/GLM native `thinking` field.
  // Force openai reasoning_effort format for its reasoning models. #issue
  "nvidia": {
    "minimaxai/minimax-m2.7": { reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 200000, maxOutput: 131072 },
    "minimaxai/minimax-m3": { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 512000, maxOutput: 131072 },
    "z-ai/glm-5.2": { reasoning: true, thinkingFormat: "openai", contextWindow: 200000, maxOutput: 128000 },
    "deepseek-ai/deepseek-v4-pro": { reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 65536 },
    "deepseek-ai/deepseek-v4-flash": { reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 65536 },
  },
  // AMD Token Factory (Radeon Cloud) free shared endpoints — OpenAI protocol,
  // reasoning via reasoning_effort only (native `thinking` field → 400). Every
  // value below is from AMD's own per-model pages (「本端点上的行为」, 实测，
  // 2026-09-09 修订) cross-checked against GET /v1/models; the two vision rows
  // were additionally re-verified live (prompt_tokens_details.image_tokens > 0).
  //   · DeepSeek-V4-Flash / -Vision-Exp — 1M ctx; thinking OFF unless asked;
  //     reasoning_effort takes none|minimal|low|medium|high|xhigh|max.
  //   · Qwen3.8-Flash-Next — 256K ctx, takes images, thinking ON by default and
  //     switchable off via `none` (accepts none|low|medium|xhigh).
  //   · MiniCPM5-2B — 128K ctx, text-only, returns no separate reasoning at all.
  // The id casing is upstream's (TitleCase); canonical/pattern tables are
  // case-sensitive, so the Vision-Exp row is what keeps this from falling to the
  // lowercase `*deepseek-v4*` pattern and silently stripping images.
  // maxOutput: upstream publishes no output cap (max_tokens counts the total
  // prompt+output budget) — values here are conservative UI hints, not wire limits.
  "amd": {
    "DeepSeek-V4-Flash":            { reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 65536 },
    "DeepSeek-V4-Flash-Vision-Exp": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 65536 },
    "Qwen3.8-Flash-Next":           { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: true, contextWindow: 262144, maxOutput: 32768 },
    "MiniCPM5-2B":                 { reasoning: false, contextWindow: 131072, maxOutput: 32768 },
  },
  // GitHub Copilot routes Claude to its Anthropic-native /v1/messages shim, which applies
  // Anthropic's per-model thinking rules. claude-haiku-5.5 is adaptive-only there too: the
  // budget shape the global *claude*haiku* pattern sends comes back 400 "thinking.type.enabled"
  // is not supported for this model (live probe). Limits match the synced catalog's github entry.
  "github": {
    "claude-haiku-5.5": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  },
  // Token Harbor 原样转发请求，思考格式由各模型经 capabilities 解析。
  // 2026-12-28 对齐官网 https://tokenharbor.ai/models（Free 2 + Frontier 16 + Value 13）。
  // 显式行只列 pattern/canonical 兜底会漏报、误报模态/窗口或落 floor 的 id；
  // 历史已下架 id（qwen3.8-flash:free、claude-haiku-5.5:free）移出本块以保持审计零 dead row
  // （claude-haiku-5.5* 已由 PATTERN_CAPABILITIES 兜住 1M/128K/claude-adaptive）。
  "tokenharbor": {
    "deepseek-v4.1-flash:free": { vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 1048576, maxOutput: 128000 },
    // MiMo V2.6 全模态（text+image+audio+video，Token Harbor Free 页标注 text+image）
    // 与 canonical mimo-v2.6 系一致不声明 reasoning（上游用非标准 thinking 字段）。
    "mimo-v2.6-flash:free":     { vision: true, contextWindow: 1048576, maxOutput: 128000 },
    // tokenharbor 的 Haiku 5.5 id 为点号写法(claude-haiku-5.5),不命中全局 claude-haiku-5-5 键,
    // 此处精确锁定 1M/adaptive（与 PATTERN_CAPABILITIES 中的 *claude*haiku-5.5* 一致）。
    "claude-haiku-5.5":         { vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
    "deepseek-v4.1-flash-1214": { vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 1048576, maxOutput: 128000 },
    "qwen4-max":                { vision: true, videoInput: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 128000 },
    "qwen4-35b-a3b":            { vision: true, videoInput: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1048576, maxOutput: 128000 },
    "gemini-4-hydrogen":        { vision: true, audioInput: true, reasoning: true, thinkingFormat: "gemini-level", contextWindow: 1000000, maxOutput: 128000 },
    "gemini-4-argon":           { vision: true, audioInput: true, reasoning: true, thinkingFormat: "gemini-level", contextWindow: 1000000, maxOutput: 128000 },
    // 以下 5 款无公开 reasoning_effort 配置（官网 reasoning.efforts=null），仅按实拉模态/窗口声明，不臆测 thinkingFormat。
    "muse-wonder-1.0":          { vision: true, contextWindow: 1048576, maxOutput: 128000 },
    "muse-glimmer-1.5":         { vision: true, contextWindow: 1048576, maxOutput: 128000 },
    "subq-savant-1.5":          { vision: true, contextWindow: 4194304, maxOutput: 128000 },
    "inkling-2-small":          { vision: true, contextWindow: 1048576, maxOutput: 128000 },
    "mistral-large-4":          { vision: true, contextWindow: 1048576, maxOutput: 128000 },
  },
  // River AI（2026-12-28 对齐 docs.river.ai/guides/inference-models.md +
  // inference-controls.md + models.md）。GLM 系列强制推理（none 被上游拒），
  // GLM-5.3 为纯文本（models.md 明示 text only），zai-org/GLM-5.4 窗口为 262,144。
  "river": {
    "deepseek-ai/DeepSeek-V4.1-Flash":                     { vision: true, reasoning: true, thinkingFormat: "deepseek", thinkingCanDisable: true, contextWindow: 1048576, maxOutput: 393216 },
    "deepseek-ai/DeepSeek-V4.1-Flash-1017":                { vision: true, reasoning: true, thinkingFormat: "deepseek", thinkingCanDisable: true, contextWindow: 1048576, maxOutput: 393216 },
    "deepseek-ai/DeepSeek-V4.1-Flash-1214":                { vision: true, reasoning: true, thinkingFormat: "deepseek", thinkingCanDisable: true, contextWindow: 1048576, maxOutput: 393216 },
    "moonshotai/Kimi-K3.1-Pro":                            { vision: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: true, contextWindow: 1048576, maxOutput: 1048575 },
    "moonshotai/Kimi-K3":                                  { vision: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: true, contextWindow: 1048576, maxOutput: 1048575 },
    "nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-NVFP4": { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: true, contextWindow: 1048576, maxOutput: 1048575 },
    "zai-org/GLM-5.3-Flash":                               { vision: true, reasoning: true, thinkingFormat: "zai", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
    "GLM-5.3":                                             { vision: false, reasoning: true, thinkingFormat: "zai", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
    "zai-org/GLM-5.4":                                     { vision: true, reasoning: true, thinkingFormat: "zai", thinkingCanDisable: false, contextWindow: 262144, maxOutput: 131072 },
    "Qwen/Qwen3.8-27B-FP8":                                { vision: true, reasoning: true, thinkingFormat: "qwen", thinkingCanDisable: true, contextWindow: 262144, maxOutput: 262143 },
  },
  // Nous Portal（Hermes 设备码供应商）`:free` 档：带冒号后缀使 canonical 精确键
  // 与家族 pattern 失配或错配。三个被 capability audit 点名的 id 按自家
  // canonical 同值声明（longcat-2.5 → 全局行、hy4-flash → codebuddy-cn 行、
  // solar-mini4 → deepai solar-mini-4 行；规格与 models.dev 2026-11-20 对账
  // 一致）；step-3.7-flash:free 虽不触发 audit，但会落 `*step*` 通用档
  // （128K/无 vision）而非自家 256K/全模态行——同 tokenharbor 口径「只列
  // pattern 兜底会明显低报的 id」。qwen4-max:free 命中 `*qwen*max*` 与付费
  // 档同值，不重复声明。
  "nous": {
    "meituan/longcat-2.5:free":    { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 262144 },
    "stepfun/step-3.7-flash:free": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "step", contextWindow: 256000 },
    "tencent/hy4-flash:free":      { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 960000, maxOutput: 64000 },
    "upstage/solar-mini4:free":    { reasoning: true, contextWindow: 524288, maxOutput: 131072 },
  },
  // Junie 免费车道：用户侧键 junie-lite 不命中任何 canonical/家族 pattern，
  // 不声明会落 DEFAULT（200K 且无 reasoning）。后端当前是 Qwen3.6-27B，
  // 窗口按 CLI 本地日志 AgentParameters 的 maxContextLength=229370 声明；
  // JetBrains 换后端时随 shared/junie/constants.js 一起改。
  "junie": {
    "junie-lite": { reasoning: true, thinkingFormat: "qwen", contextWindow: 229370 },
  },
  // AutoClaw（智谱澳龙）国际/国内两线同一模型目录：zai_/zaicoding_ 前缀的
  // 路由 id 不命中任何 canonical/家族 pattern（会落 DEFAULT 200K 且无
  // reasoning）。窗口/输出按客户端目录接口 autoclaw-model-config 的
  // contextWindow / maxTokens 逐行声明（2026-11-26 live）：五行 1M，
  // FlashX-Legal 只有 300K；输出 393216 / 307200 / 131072 三档，此前
  // 思考变体只有 low/high/max（无关闭档，见 thinkingLevels.js），走
  // openai reasoning_effort，executor 再钳一次。max_tokens 族在 executor
  // 里一律剥掉（上游 406），maxOutput 仅作展示。
  //
  // vision 按目录 input 数组 + 四象限判别图实测（带图 prompt_tokens
  // 59→161 且四色答对才算真视觉，Loomy #179 的教训）：五行 true，
  // zaicoding_glm-5.3 目录 input:["text"]、带图实测 500 → false。
  // 2026-12-30 双线 live 读取 autoclaw-model-config（intl 6 行 / CN 7 行）：
  // 全部行统一为 contextWindow 1048576 / maxTokens 131072；GLM-5.4 路由键
  // 已由 zai_glm-x-preview 转为 zai_glm-5.4；CN 新增 zai_glm-5.3-flashx
  // （1.4× / 限时专属）。
  // vision 按目录 input 数组：仅 zaicoding_glm-5.3 为 ["text"]（实测带图 500
  // → false），其余全部含 "image" → true。
  "autoclaw": {
    "zai_auto":                { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
    "zai_auto-fast":           { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
    "zai_glm-5.4":             { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
    "zaicoding_glm-5.3":       { vision: false, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
    "zai_glm-5.3-flash":       { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
    "zai_glm-5.3-flashx-legal":{ vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
  },
  "autoclaw-cn": {
    "zai_auto":                { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
    "zai_auto-fast":           { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
    "zai_glm-5.4":             { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
    "zaicoding_glm-5.3":       { vision: false, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
    "zai_glm-5.3-flash":       { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
    "zai_glm-5.3-flashx":      { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
    "zai_glm-5.3-flashx-legal":{ vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
  },
  // 讯飞 Loomy 免费活动池（内置 freeTier 收录）。上游模型 id 大小写敏感
  // （DeepSeek-V4.1-Flash 大写开头），大写不命中 canonical 键会掉进
  // *deepseek-v4* 文本档与 *qwen* / *glm-5* 通用档（输出被压到
  // 65536 / 128000）——窗口/输出/思考形态按各家族第一方剖面全量显式声明。
  // spark-x2.6 无公开规格（讯飞自家模型），保留 floor + allowlist。
  // 2026-11-25 live /models：spark-x2.6 限时免费结束（×2.5），0731/mimo-v2.5
  // 下架，新增 deepseek-v4-flash-1017（与 V4.1-Flash 同剖面，1M/384K）。
  // ⚠️ vision 一律 false（#179）：live /models 虽标 text+image，但公开 Bearer
  // 通道 loomyad.xunfei.cn/api/v1/chat/completions 实为文本通道——标准
  // image_url 请求 400「请求有误」，个别 200 也只是把 base64 当文本读（模型
  // 自述无法解码）。Web 客户端的附件走 /api/chat/files + file_ref 私有协议，
  // 当前 transport 够不到（404 / 409 Server Action unavailable）。声明 true
  // 会让组合把图片优先派给 Loomy 然后拿到假答案；false 则让通用视觉兜底
  // （reorderByCapabilities 硬能力分层）把图片让给真正能读图的成员。将来
  // 若做 Web 附件 executor 再恢复 vision。
  "loomy": {
    // 2026-12-08 Loomy 2.0：spark-x2.6 从 floor 转正（客户端模型选择器实测
    // 有档位），无公开窗口规格，沿用原 floor 的保守值；hy4-flash 新入列，
    // 按 Hunyuan Flash 家族剖面（canonical 1M/128K）声明，仍受本通道
    // vision:false 约束（#179：附件协议走不到，图片请求会被上游误读）。
    "spark-x2.6":               { vision: false, reasoning: true, thinkingFormat: "openai", contextWindow: 200000, maxOutput: 64000 },
    "hy4-flash":                { vision: false, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 131072 },
    "qwen3.8-flash":            { vision: false, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 131072 },
    "DeepSeek-V4.1-Flash":      { vision: false, reasoning: true, thinkingFormat: "deepseek", contextWindow: 1000000, maxOutput: 384000 },
    "deepseek-v4-flash-1017":   { vision: false, reasoning: true, thinkingFormat: "deepseek", contextWindow: 1000000, maxOutput: 384000 },
    "GLM-5.3-Flash":            { vision: false, reasoning: true, thinkingFormat: "zai", contextWindow: 1000000, maxOutput: 131072 },
  },
  // Capy 的广告档模型 id 带 `-ads` 后缀（`deepseek/deepseek-v4.1-flash-ads`、
  // `zai/glm-5.3-flash-ads`），既不是 canonical 名也不命中家族 pattern 的完整
  // 形态，会落 DEFAULT_CAPABILITIES（vision 被剥、200000/64000）。这里按 Capy
  // `/app/models` 返回的 limits 原值声明：两档广告模型的 context 都是 1048576，
  // maxOutput 65536——与第一方 V4.1-Flash 的 384000 输出上限不同，不能套
  // canonical 行，否则会把超出 65536 的输出请求发给只收 64K 的上游。
  "capy": {
    "deepseek/deepseek-v4.1-flash-ads": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 65536 },
    "zai/glm-5.3-flash-ads":            { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 131072 },
  },
  "codex": {
    "gpt-6-astra":               { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 272000, maxOutput: 128000 },
    // codex OAuth 后端把 gpt-6 家族截到 272k（不同于 OpenAI API 的 1.05M 窗口，
    // 后者由 `*gpt-6*` pattern 承担），所以 Sol/Luna 必须显式列出（上游 92c7bdd5）。
    "gpt-6.1-sol":               { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 272000, maxOutput: 128000 },
    "gpt-6.1-terra":             { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 500000, maxOutput: 128000 },
    // 6.2 (2026-11-18 上游元数据): context_window sol 500k / astra 272k,
    // max_context_window 872k → [1m] 变体。sol 模态 text+image+audio(家族
    // 首个 audioInput);astra text+image。review 行 = 本体 caps。
    "gpt-6.2-sol":               { vision: true, audioInput: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 500000, maxOutput: 128000 },
    "gpt-6.2-sol[1m]":           { vision: true, audioInput: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 872000, maxOutput: 128000 },
    "gpt-6.2-sol-review":        { vision: true, audioInput: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 500000, maxOutput: 128000 },
    "gpt-6.2-astra":             { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 272000, maxOutput: 128000 },
    "gpt-6.2-astra[1m]":         { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 872000, maxOutput: 128000 },
    "gpt-6.2-astra-review":      { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 272000, maxOutput: 128000 },
    "gpt-6-sol":                 { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 272000, maxOutput: 128000 },
    "gpt-6-luna":                { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 272000, maxOutput: 128000 },
    "gpt-6-astra[1m]":           CODEX_EXTENDED_CAPS,
    "gpt-6-sol[1m]":             CODEX_EXTENDED_CAPS,
    "gpt-6-luna[1m]":            CODEX_EXTENDED_CAPS,
    "gpt-5.6-sol[1m]":           CODEX_EXTENDED_CAPS,
    "gpt-5.6-terra[1m]":         CODEX_EXTENDED_CAPS,
    "gpt-5.6-luna[1m]":          CODEX_EXTENDED_CAPS,
    "gpt-5.6-sol":               CODEX_GPT_56_SOL_CAPS,
    "gpt-5.6-sol-review":        CODEX_GPT_56_SOL_CAPS,
    "gpt-5.6-terra":             CODEX_GPT_56_DEFAULT_CAPS,
    "gpt-5.6-terra-review":      CODEX_GPT_56_DEFAULT_CAPS,
    "gpt-5.6-luna":              CODEX_GPT_56_DEFAULT_CAPS,
    "gpt-5.6-luna-review":       CODEX_GPT_56_DEFAULT_CAPS,
    // daybreak-blue / reserve：codex 模型目录确认在线，规格未公开——按 codex 家族保守值声明，
    // 避免静默落到 DEFAULT_CAPABILITIES 地板（capability-floor 审计以此为准）。
    "gpt-daybreak-blue-latest":  CODEX_GPT_56_DEFAULT_CAPS,
    "gpt-reserve":               CODEX_GPT_56_DEFAULT_CAPS,
  },
  "kiro": {
    "gpt-5.6-sol": KIRO_GPT_5_6_CAPABILITIES,
    "gpt-5.6-terra": KIRO_GPT_5_6_CAPABILITIES,
    "gpt-5.6-luna": KIRO_GPT_5_6_CAPABILITIES,
    "gpt-5.6-sol-thinking": KIRO_GPT_5_6_CAPABILITIES,
    "gpt-5.6-terra-thinking": KIRO_GPT_5_6_CAPABILITIES,
    "gpt-5.6-luna-thinking": KIRO_GPT_5_6_CAPABILITIES,
    "gpt-5.6-sol-agentic": KIRO_GPT_5_6_CAPABILITIES,
    "gpt-5.6-terra-agentic": KIRO_GPT_5_6_CAPABILITIES,
    "gpt-5.6-luna-agentic": KIRO_GPT_5_6_CAPABILITIES,
    "gpt-5.6-sol-thinking-agentic": KIRO_GPT_5_6_CAPABILITIES,
    "gpt-5.6-terra-thinking-agentic": KIRO_GPT_5_6_CAPABILITIES,
    "gpt-5.6-luna-thinking-agentic": KIRO_GPT_5_6_CAPABILITIES,
  },
  // Devin CLI 把 GPT 5.4/5.5 档位截到 200k（registry/devin-cli.js 的
  // contextLength=200000，上游 89ffac5a）。provider 行短路优先于 `*gpt-5.4*`
  // 等新窗口 pattern（1.05M），避免出现「发布窗口比实际大 5 倍」的卡片。
  "devin-cli": {
    "gpt-5.4-high": DEVIN_CLI_GPT_CAPS,
    "gpt-5.4-medium": DEVIN_CLI_GPT_CAPS,
    "gpt-5.4-low": DEVIN_CLI_GPT_CAPS,
    "gpt-5.5-xhigh": DEVIN_CLI_GPT_CAPS,
    "gpt-5.5-high": DEVIN_CLI_GPT_CAPS,
    "gpt-5.5-medium": DEVIN_CLI_GPT_CAPS,
    "gpt-5.5-low": DEVIN_CLI_GPT_CAPS,
  },
  // APInex — ids are BARE (the 2026-09 vendor-prefix scheme was dropped
  // upstream); the free/* tier keeps its slash prefix. thinkingFormat stays
  // "openai" for the whole gateway (it forwards reasoning_effort verbatim —
  // historical live-proven shape, d603aa89). Catalog refreshed 2026-10-02.
  "apinex": {
    "claude-fable-5.1":            { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 128000 },
    "claude-opus-5":               { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 128000 },
    "claude-opus-5.5":             { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 128000 },
    "claude-sonnet-5":             { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 128000 },
    "claude-sonnet-5.5":           { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 128000 },
    "deepseek-v4-flash":           { reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 65536 },
    "deepseek-v4-pro":             { reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 65536 },
    "deepseek-v4.1-flash":         { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 128000 },
    "gemini-3.1-pro":              { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 128000 },
    "gemini-3.8-flash":            { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 128000 },
    // glm-5.4（2026-12-11 站点公开目录实拉）：裸 id、1M 上下文、supportsVision/
    // supportsTools 均 true。整家 thinkingFormat 走 openai（网关原样转发
    // reasoning_effort，历史实测形状），故不能落 canonical 的 zai 思考形状——
    // 那会让上游收到它不认的 thinking 字段。maxOutput 取本家同族行的 128000。
    "glm-5.4":                     { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 128000 },
    "glm-5.3":                     { reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 128000 },
    "glm-5.3-flash":               { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 128000 },
    "gpt-5.6-terra":               { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 128000 },
    "gpt-6-astra":                 { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 128000 },
    "gpt-6-luna":                  { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1050000, maxOutput: 128000 },
    "gpt-6.1-sol":                 { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 128000 },
    "grok-4.7":                    { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 500000, maxOutput: 128000 },
    "kimi-k3":                     { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 65536 },
    // minimax-m4（2026-12-11 站点公开目录实拉）：裸 id、1M 上下文、视觉与工具
    // 均支持。与上方 glm-5.4 同理，整家 thinkingFormat 走 openai（历史实测
    // 网关原样转发 reasoning_effort），不能落 canonical 的 minimax 形状——
    // 那会向网关发它不认的 MiniMax 专用 thinking 字段。maxOutput 取家族模式
    // 的 262144（canonical `*minimax-m4*`，能力层其余字段与之一致）。
    "minimax-m4":                  { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 262144 },
    "free/claude-opus-4.6":        { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 128000 },
    "free/claude-sonnet-4.6":      { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 128000 },
    "free/deepseek-v4-flash-0731": { reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 65536 },
    "free/deepseek-v4-pro-0813":   { reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 65536 },
    "free/deepseek-v4.1-flash":    { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 128000 },
    "free/gemini-3.1-pro":         { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 128000 },
    "free/gemini-3.8-flash":       { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 128000 },
    "free/glm-5.3-flash":          { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 128000 },
    "free/gpt-6-luna":             { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1050000, maxOutput: 128000 },
    "free/hy4":                    { reasoning: true, thinkingFormat: "openai", contextWindow: 256000, maxOutput: 65536 },
    "free/kimi-k2.8":              { reasoning: true, thinkingFormat: "openai", contextWindow: 256000, maxOutput: 65536 },
    "free/kimi-k3":                { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 65536 },
    "free/mimo-v2.6-flash":        { reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 65536 },
    "free/mimo-v2.6-pro":          { reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 65536 },
    "free/minimax-m3":             { reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 512000 },
    "free/minimax-m3.1":           { reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 512000 },
    "free/muse-spark-1.3":         { reasoning: true, thinkingFormat: "openai", contextWindow: 256000, maxOutput: 65536 },
    "free/qwen-3.8-max":           { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 65536 },
  },
  // CodeBuddy.cn — authoritative per-model metadata from the gateway's model
  // config (contextWindow=maxInputTokens, maxOutput=maxOutputTokens, vision=
  // supportsImages). Every model reasons via OpenAI-style reasoning_effort
  // (see registry thinkingFormat). For thinkingCanDisable use the server's
  // reasoning.canDisableThinking flag — see the note in the codebuddy-cn block
  // below; it is NOT the inverse of onlyReasoning.
  "codebuddy-cn": {
    // 2026-11-05：客户端目录换代，以下条目随 registry 一并移除
    // （glm-5v-turbo / glm-5.3-flashx / glm-5.1 / minimax-m3 / kimi-k2.7 / kimi-k2.6）。
    // 聊天端点对其中几个仍答 200，但客户端已不发布 —— 目录以客户端为准。
    "auto":               { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 64000 },
    "glm-5.2":            { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: true, contextWindow: 1000000, maxOutput: 48000 },
    // K2.8 预览版：models.dev 尚无条目，形态暂取 k2.7 同档（256000/32000），
    // 等 CN 网关 product-config 的 maxOutputTokens 回来校准。
    "kimi-k2.8-preview":  { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 256000, maxOutput: 32000 },
    // K3.1-Pro：2026-11-05 现网探测 200（kimi-k3.1-pro；kimi-k3-1-pro 为 11102）。
    // 形态取同族 kimi-k3 档（1M / 32000），待 product-config 校准。
    "kimi-k3.1-pro":      { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 32000 },
    // K3.2-Flash（2026-12-23 用户截图 + 现网实拉 200 出字，五个号一致）：Kimi 首个
    // Flash 模型。客户端卡片「上下文窗口 1M / 思考强度 高」；思考强制常开
    // （thinkingCanDisable:false，与 kimi-k3 档一致）。CN 网关 product-config 尚未
    // 取到，形态取同族 kimi-k3.1-pro 档（1M / 32000），待校准。
    "kimi-k3.2-flash":    { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 32000 },
    // MiniMax-M3.1-Flash：现网探测 200。窗口沿用 M3 的 512K / 128K。
    "minimax-m3.1-flash": { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 512000, maxOutput: 128000 },
    // Xiaomi MiMo-V2.6-Pro：现网探测 200（注意 id 不带 xiaomi- 前缀）。
    // 与第一方 mimo-v2.6-pro 同参数：1M 窗口 / 128K 输出。
    "mimo-v2.6-pro":      { vision: true, audioInput: true, videoInput: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 128000 },
    // Per-model values mirror the server's product-config payload (fetched
    // from copilot.tencent.com; the `models[]` entries carry
    // maxInputTokens/maxOutputTokens/supportsImages). contextWindow =
    // maxInputTokens, maxOutput = maxOutputTokens. Where the server and the
    // plugin-baked fallback disagree, the server table wins.
    // ⚠️ thinkingCanDisable maps to the server's reasoning.canDisableThinking —
    // it is NOT the inverse of onlyReasoning. onlyReasoning means "thinking is
    // on by default"; canDisableThinking means "it CAN be turned off". glm-5.3
    // and glm-5.3-flash are onlyReasoning:true BUT canDisableThinking:true, so
    // their thinking is switchable; the hy* models are forced always-on.
    // hy3 随 2026-11-16 第四版客户端下架移除（registry 同步撤行）。
    // Hy4 正式版（客户端 2026-11-05 新上，红色 new 标签）。预览版 hy4-preview
    // 仍可用但不再是注册表项。
    "hy4":                { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 64000 },
    // Hy4 flash（客户端 2026-11-16 正式发布，日常主力档）：卡片 960K 上下文，
    // 与 hy4 的 1M 不同窗。Hy 同族思考强制常开；vision/reasoning 暂按 Hy 同档
    // 声明（「Agent 任务又快又省」官方定位，待服务端 product-config 校准）。
    // 2026-12-24：客户端升级为 Hy4.1 flash（上游 hy4flash 自动路由至 4.1）；
    // 保留 `hy4-flash` id，不另加 provider 行（避免触发 dead provider row），
    // 透传的 hy4flash / hy4.1-flash 由上方 canonical MODEL_CAPABILITIES 兜底。
    "hy4-flash":          { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 960000, maxOutput: 64000 },
    // Space-Bunny（官方应用 2026-10-02 上架）：原生多模态输入 → vision:true；
    // 思考"极致"档与 Hy 系同族（强制常开，canDisable:false 待服务端
    // product-config 回来后校准）；1M 输入，输出上限暂取 Hy 同档 64000。
    "space-bunny":        { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 64000 },
    "glm-5.3":            { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: true, contextWindow: 1000000, maxOutput: 48000 },
    "glm-5.3-flash":      { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: true, contextWindow: 1000000, maxOutput: 32000 },
    // GLM-5.4（客户端 2026-11-25 第五版清单新上，0.69x）：CN 网关 product-config
    // 尚未取到，形态暂按 canonical glm-5.4 行（1M/131072、全模态）压到 openai
    // 思考形状（transport 已写死 openai，provider 行优先）；maxOutput 待
    // product-config 校准——先按 glm-5.3 的 48000 夹，宁小勿大（真夹子）。
    "glm-5.4":            { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: true, contextWindow: 1000000, maxOutput: 48000 },
    "kimi-k3":            { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 32000 },
    // DeepSeek-V4-Pro：纯文本（模型卡 text→text；models.dev 124 条命中一致报
    // attach:false，火山方舟第一方 deepseek-v4-pro-ga-260813 亦然）。1M 输入 /
    // 384K 输出。此前误标 vision:true 会让图片绕过 modality 剥离直接打到上游，
    // 而 50000 是改名前的旧值，会把 max_tokens 夹小 7 倍（claude.js adjustMaxTokens）。
    "deepseek-v4-pro":    { reasoning: true, thinkingFormat: "openai", thinkingCanDisable: true, contextWindow: 1000000, maxOutput: 384000 },
    // DeepSeek-V4.1-Flash：1M 输入 / 128K 输出，文本+图像进，思考默认开但可关
    // （模型卡：思考水平 High 默认，另有常规模式 / Low / Max）。输出上限取
    // **服务端 product-config 的 maxOutputTokens=128000**，而不是模型卡的 384K：
    // 这条通道的实际合同是 CN 网关公布的配额，与同段 glm-5.3 48000 /
    // minimax-m3 128000 的取法一致。给 384000 会让 claude.js adjustMaxTokens
    // 不夹取，把超过服务端上限的 max_tokens 原样放行（canonical 行仍是 384K，
    // 供直连第一方/别家转售的 id 使用）。
    // 模型卡把 deepseek-flash / deepseek-v4-flash 列为“别名”：deepseek-flash 正是
    // V4.1-Flash 的官方 id（第一方 2026-09-10 起），canonical 行在
    // MODEL_CAPABILITIES；裸的 deepseek-v4-flash 在转售商端仍是纯文本，落到通配
    // 即可，本表不留行。deepseek-v4-flash-vision-exp 是另一个多模态 id，走
    // MODEL_CAPABILITIES 的 canonical 行（四家共用：commandcode / deepseek /
    // opencode-go / B.AI，写这里只覆盖 CN 一家）。
    // 下面这行同样是 CAN 侧的 provider 行覆盖：canonical 行已给出同一套数值，这里是
    // 因为 CN 网关走 openai 思考格式且允许关闭思考（provider 行优先于 canonical）。
    "deepseek-v4.1-flash": { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: true, contextWindow: 1000000, maxOutput: 128000 },
  },
  // codebuddy-intl 只在 canonical 行与 CN 行都不适用时才需要条目。Space-Bunny 就是
  // 这种情况：canonical 行写的是 opencode 那份部署（1M/524288），CodeBuddy 自家
  // 的服务是 1M/64000（同 codebuddy-cn 行），差 8 倍，输出夹子不能共用。
  //
  // ⚠️ 本块目前只有 1 行，其余 intl 模型都落到 canonical / 通配行，而那些行是按
  // 各家第一方部署写的：intl 的 glm-5.2 因此报 vision:false / 200000 / 131072，
  // CN 的同一模型是 vision:true / 1M / 48000。thinkingFormat 不受影响——registry
  // transport 与 PROVIDERS 两处都写死 openai，而 resolveFormat 让 provider 覆盖
  // 优先于 capability（translator/concerns/thinkingUnified.js:130），所以那些
  // 落到 canonical 的 zai/kimi 是死值。
  // 现状是有意为之（用户决定 2026-10-09）：不要拿 CN 那张表镜像过来补全。
  // maxOutput 是真夹子（claude.js adjustMaxTokens），照抄另一条通道的数只会把
  // 夹子挪到一个没有依据的位置；真要补得先拿到 intl 自己的 product-config
  // （与 CN 同形的 maxInputTokens/maxOutputTokens/supportsImages 表），而
  // 2026-10-09 扫过 /v2/{plugin,chat,billing}/{model,config,list} 等 10 个候选
  // 路径，CN 与 intl 两边都是 404。
  // 网关侧的路由 id `auto` 也刻意不给行：它五个 prompt 全落在 glm-5.2，但落点
  // 会变，没有稳定的能力声明可写（详见 registry/codebuddy-intl.js 的说明）。
  //
  // 2026-11-05 目录换代后本块重建：space-bunny / kimi-k2.8-preview 已随客户端
  // 清单下架。`auto` 本版成为真实模型行（自动 0.15x），与 CN 侧 auto 同参保守
  // 超集；其余 intl 模型落 canonical / 通配行。
  "codebuddy-intl": {
    "auto": { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 64000 },
    // Kimi-K3.1-Pro-Highspeed：客户端档位 300K(默认)/600K/1M（2026-11-05）。
    // 能力行按上限 1M 声明 —— 300K 只是默认选择，夹取应按模型真实上限。
    // proOnly 行未做现网验证（无 Pro 账号），但能力行只影响本地夹取。
    "kimi-k3.1-pro-highspeed": { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 64000 },
    // K3.2-Flash（2026-12-23 用户截图 + 现网实拉 200 出字）：Kimi 首个 Flash 模型，
    // 客户端卡面 0.10x。形态取同族 kimi-k3 档（1M / 32000），intl 网关的
    // product-config 尚未取到，待校准。
    "kimi-k3.2-flash": { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 32000 },
    // Hy4 flash（2026-11-18 拆分：独立模型，客户端 Free now 0.00x；与 Hy4 本体
    // 不同窗，客户端卡片 300K）。vision/reasoning 按 Hy 同档声明。
    // 2026-12-24：客户端升级为 Hy4.1 flash（上游 hy4flash 自动路由至 4.1）；
    // 透传的 hy4flash / hy4.1-flash 由上方 canonical MODEL_CAPABILITIES 兜底。
    "hy4-flash": { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 960000, maxOutput: 64000 },
  },
  // Qoder — upstream exposes opaque internal ids (dfmodel, kmodel, …);
  // capability lookup matches on the raw id, while clients may also address
  // models by the registry `name` (display name) — those aliases are derived
  // programmatically by aliased() so every qoder model stays out of
  // DEFAULT_CAPABILITIES (200K) and the generic family patterns either way.
  // contextWindow follows the real model family's
  // spec: the /algo/api/v2/model/list max_input_tokens under-reports some
  // windows (GLM-5.3 / Kimi-K3 / Qwen3.8-Max claim 180K but accept more).
  // max_output_tokens arrives as 0 for every model, so outputs are
  // best-guess from the real model family. Vision tags below follow the
  // upstream is_vl flag per explicit request, even though the executor
  // currently sends image_urls:null (image pass-through over the agent_chat
  // SSE protocol is unverified). reasoning:true on all of them — every model can
  // reason; the upstream is_reasoning flag only drives model_config selection.
  // thinkingFormat keeps the true-model family for documentation/UI, but
  // thinkingCanDisable:false everywhere: the executor only forwards
  // messages/tools/max_tokens, and thinking is fixed upstream via
  // modelConfig.is_reasoning — client thinking intent is dropped, so "none"
  // must never be offered as an option.
  "qoder": aliased({
    "auto":           { vision: true, reasoning: true, thinkingFormat: "claude-adaptive", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 128000 }, // 虚拟档：家族随上游路由漂移，给保守超集
    "ultimate":       { vision: true, reasoning: true, thinkingFormat: "claude-adaptive", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 128000 }, // Claude Opus 5
    "performance":    { vision: true, reasoning: true, thinkingFormat: "claude-adaptive", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 128000 }, // Claude Sonnet 5
    "efficient":      { vision: true, reasoning: true, thinkingFormat: "claude-adaptive", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 128000 }, // 虚拟档：家族随上游路由漂移，给保守超集
    "dmodel":         { vision: true, reasoning: true, thinkingFormat: "deepseek", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 65536 },  // DeepSeek-V4-Pro（live 1M）
    "dfmodel":        { vision: true, reasoning: true, thinkingFormat: "deepseek", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 65536 },  // DeepSeek-V4.1-Flash-1017（dfmodel）
    "gmodel":         { vision: true, reasoning: true, thinkingFormat: "zai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 128000 },      // GLM-5.3
    "gmodel_latest":  { vision: true, reasoning: true, thinkingFormat: "zai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 131072 }, // GLM-5.4（2026-11-25 live 双端 gmodel_latest，is_vl true；maxOutput 跟 canonical glm-5.4 行）
    "gfmodel":        { vision: true, reasoning: true, thinkingFormat: "zai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 128000 }, // GLM-5.3-Flash（live 1M）
    "kmodel_latest":  { vision: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 65536 },      // Kimi-K3.1-Pro
    "kmodel":         { vision: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 256000, maxOutput: 65536 },  // Kimi-K2.8-Preview
    "mmodel_latest":  { vision: true, videoInput: true, reasoning: true, thinkingFormat: "minimax", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 262144 }, // MiniMax-M4（2026-12-10 live 双端 mmodel_latest，is_vl/is_reasoning true、tags:[new]；规格跟 canonical MiniMax-M4 行，显示名别名必须同形）
    "mmodel":         { vision: true, reasoning: true, thinkingFormat: "minimax", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 512000 }, // MiniMax-M3.1-Flash
    "qmodel_latest":  { vision: true, reasoning: true, thinkingFormat: "qwen", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 65536 },  // Qwen4-Max 正式版（0.4x/1M，2026-11-18 live 探测）
    "qmodel_latest_preview": { vision: true, reasoning: true, thinkingFormat: "qwen", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 65536 },  // Qwen4-Max-Preview（独立 key，2026-11-18 live 探测）
    "qmodel":         { vision: true, reasoning: true, thinkingFormat: "qwen", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 65536 },  // Qwen3.7-Plus
    "qfmodel":        { vision: true, reasoning: true, thinkingFormat: "qwen", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 65536 },  // Qwen3.8-Flash
    "qmodel_38max":   { vision: true, reasoning: true, thinkingFormat: "qwen", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 65536 },      // Qwen3.8-Max
    // HungerG（`hmodel`，2026-11-25 双端 live 探测）：is_vl/is_reasoning true、
    // 1M、price_factor 0 + tags:[free]。底座未知，thinkingFormat 取条目自己声明
    // 的 `format:"openai"`（不猜家族）；max_output_tokens 上游一律回 0，按
    // qoder 行的众数 65536 保守夹（宁小勿大），待上游给出真实上限再抬。
    "hmodel":         { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 65536 },
    // Fast（`fast`，国际版 2026-11-25 与 CN 同批上架）：虚拟路由档，同 CN 的
    // 快速与 auto/efficient 形状。注意双端 is_reasoning 不同（CN true / intl
    // false），但那是 model_config 选择用的旗标，不代表模型不能推理。
    "fast":           { vision: true, reasoning: true, thinkingFormat: "claude-adaptive", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 128000 },
    // lmodel（QoDuck）2026-11-11 转正为 Qwen4-Max-Preview（key qmodel_latest），
    // INTL live 目录已无 lmodel —— 行随注册表撤下；CN 侧（app 场景 key 可能仍
    // 下发）保留独立行。
  }, { ...QODER_NAME_ALIASES, "Auto": "auto", "Ultimate": "ultimate", "Performance": "performance", "Efficient": "efficient", "Fast": "fast" }),
  "qoder-cn": aliased({
    // 虚拟档：家族随上游路由漂移，给保守超集（与 INTL 侧的 auto/efficient 同形状）。
    "auto":           { vision: true, reasoning: true, thinkingFormat: "claude-adaptive", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 128000 }, // 虚拟档：家族随上游路由漂移，给保守超集
    "fast":           { vision: true, reasoning: true, thinkingFormat: "claude-adaptive", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 128000 }, // 快速：虚拟路由档
    "dmodel":         { vision: true, reasoning: true, thinkingFormat: "deepseek", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 65536 },  // DeepSeek-V4-Pro
    "dfmodel":        { vision: true, reasoning: true, thinkingFormat: "deepseek", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 65536 },  // DeepSeek-V4.1-Flash-1017（dfmodel）
    "gmodel":         { vision: true, reasoning: true, thinkingFormat: "zai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 128000 },      // GLM-5.3
    "gmodel_latest":  { vision: true, reasoning: true, thinkingFormat: "zai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 131072 }, // GLM-5.4（2026-11-25 live CN gmodel_latest，is_vl true）
    // HungerG（`hmodel`，2026-11-25 桌面指纹目录实测下发）：is_vl/is_reasoning
    // true、max_input_tokens 1M。底座未知，所以 thinkingFormat 直接取条目自己
    // 声明的 `format:"openai"`（不猜家族）；max_output_tokens 上游一律回 0，
    // 按 qoder 行的众数 65536 保守夹（宁小勿大，同 codebuddy-cn glm-5.4 的
    // 处理），待上游给出真实上限再抬。
    "hmodel":         { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 65536 },
    "gfmodel":        { vision: true, reasoning: true, thinkingFormat: "zai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 128000 }, // GLM-5.3-Flash
    "gm51model":      { reasoning: true, thinkingFormat: "zai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 48000 },       // GLM-5.2
    "kmodel_latest":  { vision: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 65536 },      // Kimi-K3.1-Pro
    "kmodel":         { vision: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 256000, maxOutput: 65536 },  // Kimi-K2.8-Preview
    "jmodel":         { vision: true, reasoning: true, thinkingFormat: "step", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 65536 },  // Step-5-Preview
    "mmodel_latest":  { vision: true, videoInput: true, reasoning: true, thinkingFormat: "minimax", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 262144 }, // MiniMax-M4（2026-12-10 live CN mmodel_latest，is_vl/is_reasoning true、tags:[new]；规格跟 canonical MiniMax-M4 行，显示名别名必须同形）
    "mmodel":         { vision: true, reasoning: true, thinkingFormat: "minimax", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 512000 }, // MiniMax-M3.1-Flash
    "qmodel_latest":  { vision: true, reasoning: true, thinkingFormat: "qwen", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 65536 },  // Qwen4-Max 正式版（0.4x/1M，2026-11-18 live 探测）
    "qmodel_latest_preview": { vision: true, reasoning: true, thinkingFormat: "qwen", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 65536 },  // Qwen4-Max-Preview（独立 key，2026-11-18 live 探测）
    "qmodel":         { vision: true, reasoning: true, thinkingFormat: "qwen", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 65536 },  // Qwen3.7-Plus
    "q37fmodel":      { vision: true, reasoning: true, thinkingFormat: "qwen", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 65536 },  // Qwen3.7-Flash
    "qfmodel":        { vision: true, reasoning: true, thinkingFormat: "qwen", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 65536 },  // Qwen3.8-Flash
    "qmodel_38max":   { vision: true, reasoning: true, thinkingFormat: "qwen", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 65536 },      // Qwen3.8-Max
    // lmodel（QoDuck）2026-11-11 转正为 Qwen4-Max-Preview（key qmodel_latest），
    // 双区 live 目录均已无 lmodel 且旧 key 实测 400 —— 行随注册表撤下；
    // 历史用量在类型图按 lmodel → qwen 归并（usageRepo CODENAME_FAMILIES）。
  }, { ...QODER_CN_NAME_ALIASES, "Auto": "auto" }),
  // QwenWork （千问办公） — the "qwork" scene of the shared Qoder-family
  // backend. Only the tier keys carry rows here: they are virtual routing
  // tiers over the Qwen family — conservative superset, like qoder's auto,
  // 1M context per the desktop client's catalog, thinkingCanDisable:false
  // (thinking is fixed by the catalog entry's is_reasoning in model_config;
  // the executor drops client thinking intent, same as qoder). Tier keys are
  // the 2026-11-22 live-verified client catalog (client 1.3.x): intl rides
  // qwork-* long names, CN uses flash/pro; the pre-replacement short scheme
  // (lite/flash/pro/flagship + qwork-lite) and the burned Qoder-family
  // codename qmodel_latest never existed client-side and carry no rows —
  // their old rows made the capability audit flag them dead. The direct
  // keys (qwen4-max, qwen3.8-max, glm-5.3-flash, …) deliberately carry NO
  // row: they resolve from the canonical model rows like every other
  // reseller (opencode-go etc.), so a model keeps one capability profile
  // grid-wide.
  "qwenwork": aliased({
    "qwork-auto":        { vision: true, reasoning: true, thinkingFormat: "qwen", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 65536 },
    "qwork-advanced":    { vision: true, reasoning: true, thinkingFormat: "qwen", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 65536 },
    "qwork-ultimate":    { vision: true, reasoning: true, thinkingFormat: "qwen", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 65536 },
  }, { "标准": "qwork-auto", "高级": "qwork-advanced", "旗舰": "qwork-ultimate" }),
  "qwenwork-cn": aliased({
    "flash":             { vision: true, reasoning: true, thinkingFormat: "qwen", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 65536 }, // 标准（虚拟档）
    "pro":               { vision: true, reasoning: true, thinkingFormat: "qwen", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 65536 }, // 高级（虚拟档）
  }, { "标准": "flash", "高级": "pro" }),
  // ACE Music — acemusic.ai 托管的 ACE-Step 音乐生成（/v1/models 模型卡 2026-11-05）：
  // text+audio 进、audio+text 出；context_length 4096，输出上限未公布（取上下文内
  // 保守值）。无 vision/reasoning。音频整曲走 message.audio[]/delta.audio[]（OpenAI
  // audio 方言，整曲单帧 base64）——流式过滤与 combo 判定已把它计为有效内容（见
  // streamHelpers.hasValuableContent / combo.isZeroContentResponse / sensitiveRetry）。
  // 键按 baseModel（resolver 剥掉与 provider 同名的 acemusic/ 前缀），显示名走 aliased。
  "acemusic": aliased({
    "acestep-v1.5-turbo": { audioInput: true, audioOutput: true, contextWindow: 4096, maxOutput: 4096 }, // ACE-Step
  }, { "ACE-Step": "acestep-v1.5-turbo" }),
  // Poolside Laguna — OpenAI-compatible, all reasoning-capable (32K max output).
  "poolside": {
    "laguna-s-2.1":  { reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 32000 },
    "laguna-xs-2.1": { reasoning: true, thinkingFormat: "openai", contextWindow: 200000, maxOutput: 32000 },
  },
  // deepseek-v4.1-flash-free: the backend rejects requests above ~330k prompt
  // tokens (issue #5097). Cap the published context window at 330000 so clients
  // (VS Code Copilot etc.) compact correctly instead of hard-failing mid-session.
  "opencode": {
    "deepseek-v4.1-flash-free": { vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 330000, maxOutput: 128000 },
  },
  "dots": {
    "dots3-note-prev": { vision: true, reasoning: true, contextWindow: 524288, maxOutput: 64000 },
  },
  // Meoo（秒悟）网关的 DeepSeek-V4.1-Flash 带日期后缀 id：不是 canonical 精确
  // id，裸落 *deepseek-v4* 通配行会拿到 vision:false、图片在 modality 层被剥。
  // 该模型在 Meoo 侧为原生多模态（CLI 生态目录表口径：1M 上下文 / 393216 输出）。
  "meoo": {
    "deepseek-v4.1-flash-1017": { vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 1000000, maxOutput: 393216 },
  },
  "deepai": {
    "glm-5.3-flash": { vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 131072 },
    "deepseek-v4.1-flash": { vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 131072 },
    "mimo-2.6-flash": { vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 131072 },
    "qwen-3.8-flash": { vision: true, reasoning: true, contextWindow: 991000, maxOutput: 128000 },
    "minimax-m3.1-flash": { vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 131072 },
    "muse-ember": { vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 131072 },
    "solar-mini-4": { vision: false, reasoning: true, contextWindow: 524288, maxOutput: 131072 },
    "gpt-6-luna": { vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 128000 },
    "mimo-2.6-pro": { vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 131072 },
    "glyph-cluster": { vision: false, reasoning: true, contextWindow: 256000, maxOutput: 131072 },
    "deepai-cyber": { vision: false, reasoning: true, contextWindow: 1048576, maxOutput: 131072 },
    "minimax-m3": { vision: false, reasoning: true, contextWindow: 512000, maxOutput: 131000 },
    "gpt-6.1-sol": { vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 128000 },
    "gemini-4-argon": { vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 131072 },
    "glm-5.3": { vision: false, reasoning: true, contextWindow: 1048576, maxOutput: 131072 },
    "kimi-k3": { vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 131072 },
    "kimi-k3.1-pro": { vision: true, reasoning: true, contextWindow: 1000000, maxOutput: 131072 },
    "gpt-6.1-terra": { vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 128000 },
    "muse-spark-1.3": { vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 131072 },
    "gemini-4-hydrogen": { vision: true, reasoning: true, contextWindow: 1000000, maxOutput: 131072 },
    "gemini-4-carbon": { vision: true, reasoning: true, contextWindow: 1000000, maxOutput: 131072 },
    "claude-sonnet-5-5": { vision: true, reasoning: true, contextWindow: 1000000, maxOutput: 64000 },
    "claude-opus-5-5": { vision: true, reasoning: true, contextWindow: 1000000, maxOutput: 64000 },
    "muse-wonder": { vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 131072 },
    "qwen-3.8-max-prime": { vision: true, reasoning: true, contextWindow: 1000000, maxOutput: 131072 },
    "claude-fable-5-2": { vision: true, reasoning: true, contextWindow: 1000000, maxOutput: 64000 },
    "gpt-6-astra": { vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 128000 }
  },
  // DuMate (百度搭子) 网关只注册压缩拼写的 id（qwen38-flash / glm-53 / glm-53-flash），
  // 带点的 canonical 行（qwen3.8-flash / glm-5.3*）匹配不上，会落进通用族 pattern：
  //   · qwen38-flash → *qwen* 兜底 262144/64000、vision:false（图片被 modality 层剥掉）；
  //   · glm-53 / glm-53-flash → *glm-5* 兜底 200000/128000、vision:false。
  // 窗口被砍到真实值的 1/4~1/5，autoCompact 提前压缩、/v1/models 上报偏小。这里把压缩
  // id 指回同模型带点 canonical 行（spread 复用，改 canonical 即同步），与 deepai 转售
  // 行同口径。其余 dumate id 已正确解析，不重复声明：带点的 qwen3.8-max / qwen3.5-* 命中
  // canonical，deepseek-v41-flash / kimi-k31 等命中族 pattern，model-text / dm-auto-model
  // 是 aggregator（见 audit ALLOWLIST）。DuMate 自家是否限窗无公开规格，暂对齐第一方
  // canonical，待 live 探测校准（同 qoder 探测法）。
  "dumate": {
    "qwen38-flash": { ...MODEL_CAPABILITIES["qwen3.8-flash"] },
    "glm-53":       { ...MODEL_CAPABILITIES["glm-5.3"] },
    "glm-53-flash": { ...MODEL_CAPABILITIES["glm-5.3-flash"] },
  },
  // Amazon Quick — 三个 performanceMode 虚拟档（fast/smart/advanced），后端是
  // Claude/GPT 混合路由（快=Haiku/Luna 级、均衡=Sonnet/Terra 级、智能=Opus/Sol
  // 级），官方未公布逐档窗口 → 取混合族保守下限 200k/64k。vision 开（网页端聊天
  // 支持图片附件）；search 开（agent 默认带网页搜索，chatOptions.disableWebSearch
  // 默认 false）；thinkingCanDisable:false —— 线上没有客户端思考开关字段，档位
  // 即模式，executor 不下发任何 thinking 意图，故不声明 thinkingFormat（留空 →
  // 按 transport.format 派生），避免给混合后端钉死单一思考协议。
  "amazonquick": {
    "fast":     { vision: true, search: true, reasoning: true, thinkingCanDisable: false, contextWindow: 200000, maxOutput: 64000 }, // 快（虚拟档）
    "smart":    { vision: true, search: true, reasoning: true, thinkingCanDisable: false, contextWindow: 200000, maxOutput: 64000 }, // 均衡（虚拟档，上游默认）
    "advanced": { vision: true, search: true, reasoning: true, thinkingCanDisable: false, contextWindow: 200000, maxOutput: 64000 }, // 智能（虚拟档）
  },
  // Numes（numes.ai 推理市场）—— 模型 id 是 OpenRouter 形态的 `author/model`，
  // 解析时剥掉 vendor 前缀走 canonical/pattern 表，绝大多数 id 无需 provider 行。
  // 这里只钉住三类解析不掉/会错报的 id（对账源：numes GET /models 2026-11-23）：
  //   · 点号形态的 Claude id —— canonical 表只有横杠键（claude-haiku-5-5），点号
  //     落 `*claude*haiku*` 兜底被压成 200K/claude-budget（同 tokenharbor 的坑）；
  //   · 腾讯 Hy 系 —— 两款 id 无任何 pattern 命中（只有 hy3*），会静默落地板；
  //     数值与 codebuddy-cn 的同模型行一致（Hy 家族思考强制常开）；
  //   · `:free` 变体 —— 冒号后缀使 canonical 精确键失配，裸落族 pattern：
  //     deepseek-v4.1-flash:free 拿到 *deepseek-v4* 的 vision:false（图片被剥），
  //     glm-5.3-flash:free 落 *glm-5.3* 同样丢 vision——按各自 canonical 同值钉回。
  // thinkingFormat 一律 openai：numes 是纯 OpenAI Chat Completions 网关
  // （docs/features/reasoning 明说收 reasoning_effort 简写），transport 层同值。
  "numes": {
    "anthropic/claude-haiku-5.5":        { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 128000 },
    "tencent/hy4":                       { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 64000 },
    "tencent/hy4-flash":                 { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 960000, maxOutput: 64000 },
    "deepseek/deepseek-v4.1-flash:free": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 384000 },
    "z-ai/glm-5.3-flash:free":           { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 131072 },
    "nvidia/nemotron-3-ultra-550b-a55b:free": { reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 65536 },
  },
};

// 传输/UI 别名与 provider id 共享同一张表（上游 89ffac5a）：combo 座位、gpt-6
// 通道路径等按 alias（cx / dv / devin）查能力时，必须命中与 id 相同的截断行，
// 否则同一模型换个拼写就回落到 pattern 拿到 5 倍大的窗口。
PROVIDER_CAPABILITIES.cx = PROVIDER_CAPABILITIES.codex;
PROVIDER_CAPABILITIES.dv = PROVIDER_CAPABILITIES["devin-cli"];
PROVIDER_CAPABILITIES.devin = PROVIDER_CAPABILITIES["devin-cli"];
PROVIDER_CAPABILITIES.kr = PROVIDER_CAPABILITIES.kiro;
PROVIDER_CAPABILITIES.gh = PROVIDER_CAPABILITIES.github;
PROVIDER_CAPABILITIES.ag = PROVIDER_CAPABILITIES.antigravity;
PROVIDER_CAPABILITIES.cbcn = PROVIDER_CAPABILITIES["codebuddy-cn"];
PROVIDER_CAPABILITIES.cbai = PROVIDER_CAPABILITIES["codebuddy-intl"];
// tokenharbor / poolside 的传输别名：th、thh、ps。落空时
// th/claude-haiku-5.5:free 这类 provider 钉住的行取不到，会经 MODEL →
// PATTERN 拿到 claude-budget 的 thinking 形状和 200k/64k（应为 1M/128k +
// claude-adaptive），combo 的 min() 再把整组压到 200k。
PROVIDER_CAPABILITIES.th = PROVIDER_CAPABILITIES.tokenharbor;
PROVIDER_CAPABILITIES.thh = PROVIDER_CAPABILITIES.tokenharbor;
PROVIDER_CAPABILITIES.rv = PROVIDER_CAPABILITIES.river;
PROVIDER_CAPABILITIES.ps = PROVIDER_CAPABILITIES.poolside;
// Capy 的 registry 别名 capy-ai：alias 拼写必须与 id 共享同一张表，
// 否则 capy-ai/zai/glm-5.3-flash-ads 这类钉住行取不到，会落 DEFAULT
// （vision 被剥、200k/64k），与本文件 capy 块声明的 1M/64K 不一致。
PROVIDER_CAPABILITIES["capy-ai"] = PROVIDER_CAPABILITIES.capy;
// Qoder 的传输/UI 别名（qd = INTL，qdc = CN）与上面同理：/api/models 的
// AI_MODELS 用 PROVIDER_MODELS 的 key（即 alias）拼 provider，若不在此归一化，
// 同一模型换个拼写就回落到 DEFAULT 200k（vision/reasoning 被剥、窗口砍到 1/5）。
PROVIDER_CAPABILITIES.qd = PROVIDER_CAPABILITIES.qoder;
PROVIDER_CAPABILITIES.qdc = PROVIDER_CAPABILITIES["qoder-cn"];
// QwenWork 的传输/UI 别名（qw = 国际，qwc = 国内）同理。
PROVIDER_CAPABILITIES.qw = PROVIDER_CAPABILITIES.qwenwork;
PROVIDER_CAPABILITIES.qwc = PROVIDER_CAPABILITIES["qwenwork-cn"];
PROVIDER_CAPABILITIES.kgw = PROVIDER_CAPABILITIES["kilo-gateway"];
// Amazon Quick 的传输/UI 别名 aq 同理。
PROVIDER_CAPABILITIES.aq = PROVIDER_CAPABILITIES.amazonquick;
PROVIDER_CAPABILITIES.kilogateway = PROVIDER_CAPABILITIES["kilo-gateway"];
// DuMate 的传输/UI 别名 du（registry aliases:["du"]）与 id 共享同一张压缩拼写行，
// 否则 du/qwen38-flash 会绕过 provider 行落回 *qwen* 兜底（同 qd/qdc 口径）。
PROVIDER_CAPABILITIES.du = PROVIDER_CAPABILITIES.dumate;
PROVIDER_CAPABILITIES.oc = PROVIDER_CAPABILITIES.opencode;
// PhanthyCode 的传输/UI 别名 pc 同理。
PROVIDER_CAPABILITIES.pc = PROVIDER_CAPABILITIES.phanthycode;

/**
 * Pattern fallback — glob (* = wildcard), matched case-insensitively and
 * anchored (^...$) so a pattern must match the full model id. ORDER MATTERS:
 * vision/specific variants first, text-only/generic families last, to avoid
 * a broad family pattern swallowing an exception (e.g. glm-4.6v vs glm-5).
 */
export const PATTERN_CAPABILITIES = [
  // ── Rerankers (issue #29) — BEFORE every family pattern: `*minimax-m3*`
  // would otherwise hijack bge-reranker-v2-m3 into a 1M-window chat row, and
  // any future family glob can do the same. A reranker is never a chat model:
  // no tools, tiny window, dispatched by /v1/rerank.
  { pattern: "*rerank*", caps: { tools: false, vision: false, reasoning: false, search: false, contextWindow: 8192, maxOutput: 0 } },
  // ── Dots (小红书 Dots Studio dots3 系列，512K context，多模态推理) ──
  { pattern: "*dots3*", caps: { vision: true, reasoning: true, contextWindow: 524288, maxOutput: 64000 } },
  { pattern: "*dots*", caps: { vision: true, reasoning: true, contextWindow: 524288, maxOutput: 64000 } },

  // ── Claude (4.6+ / Sonnet 5.x = adaptive thinking; older/haiku = budget) ──
  { pattern: "*claude*opus-5*",     caps: { vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 } },
  // 未知 Sonnet 5.x id（如 5.5）必须落在本行而不是下方泛化的 `*claude*sonnet*`：
  // 落后者会走 claude-budget，翻译层为 tool_use 轮伪造带签名 thinking 占位，
  // Sonnet 5.x 只认 adaptive，实测大上下文直接 refusal。
  { pattern: "*claude*sonnet-5*",   caps: { vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*opus-4.6*",   caps: { vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive" } },
  { pattern: "*claude*opus-4.7*",   caps: { vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive" } },
  { pattern: "*claude*opus-4.8*",   caps: { vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive" } },
  { pattern: "*claude*sonnet-4.6*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive" } },
  { pattern: "*claude*sonnet-4.7*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive" } },
  // Dot-version Haiku 5.5 (e.g. claude-haiku-5.5, claude-haiku-5.5:free) misses
  // the dashed canonical key `claude-haiku-5-5` and would otherwise fall into
  // `*claude*haiku*` (200K/64K/claude-budget).
  { pattern: "*claude*haiku-5.5*",  caps: { vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*haiku*",  caps: { vision: true, reasoning: true, search: true, thinkingFormat: "claude-budget" } },
  { pattern: "*claude*opus*",   caps: { vision: true, reasoning: true, search: true, thinkingFormat: "claude-budget" } },
  { pattern: "*claude*sonnet*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "claude-budget" } },
  { pattern: "*claude*fable*",  caps: { vision: true, reasoning: true, search: true, thinkingFormat: "claude-budget", contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*mythos*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "claude-budget", contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude-3*",      caps: { vision: true } },
  { pattern: "*claude*",        caps: { vision: true, reasoning: true, search: true, thinkingFormat: "claude-budget" } },

  // ── Gemini (all 2.0+ multimodal + google_search grounding, 1M ctx) ─
  { pattern: "*gemini*image*",  caps: { vision: true, imageOutput: true, contextWindow: 1048576 } },
  // Gemini 4 "Argon" (2026-09-30). Reasoning-only tier, so it carries no
  // audio/video/PDF in the announced spec — those are not claimed until a
  // source documents them. 1M context and $2/$10 per 1M confirmed via
  // Artificial Analysis; output limit also 1M, up from the 64K the rest of the
  // line carries, per the Gemini 4 announcement.
  // Gemini 4 (Argon): no "minimal" tier (400) and no thinkingBudget — LOW/MEDIUM/HIGH only, cannot disable.
  // Argon spec (early port, e578dcd0 lineage): 1M output, no audio/video tail —
  // differs from the 3.x line shape (64K + A/V), so this row is deliberately narrower.
  { pattern: "*gemini-4*",      caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "gemini-level", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 1048576 } },
  // pdf:true 按第一方数据补声明（models.dev google/google-vertex：Gemini 2.5 与 3.x
  // Flash/Pro 全系 input 含 pdf）。透传层本就放行（未声明 ≠ false，modality 只剥显式
  // false），这里补的是能力徽章的准确性——antigravity/gemini 的模型卡此前不显示 PDF。
  { pattern: "*gemini-3.8*",    caps: { vision: true, audioInput: true, videoInput: true, pdf: true, reasoning: true, search: true, thinkingFormat: "gemini-level", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 65536 } },
  { pattern: "*gemini-3.7*",    caps: { vision: true, audioInput: true, videoInput: true, pdf: true, reasoning: true, search: true, thinkingFormat: "gemini-level", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 65536 } },
  { pattern: "*gemini-3*pro*",  caps: { vision: true, audioInput: true, videoInput: true, pdf: true, reasoning: true, search: true, thinkingFormat: "gemini-level", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 65535 } },
  { pattern: "*gemini-3*",      caps: { vision: true, audioInput: true, videoInput: true, pdf: true, reasoning: true, search: true, thinkingFormat: "gemini-level", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 65536 } },
  { pattern: "*gemini-2.5*",    caps: { vision: true, audioInput: true, videoInput: true, pdf: true, reasoning: true, search: true, thinkingFormat: "gemini-budget", thinkingRange: { min: 0, max: 24576 }, contextWindow: 1048576, maxOutput: 65536 } },
  { pattern: "*gemini-2*",      caps: { vision: true, audioInput: true, videoInput: true, search: true, contextWindow: 1048576, maxOutput: 65536 } },
  { pattern: "*gemini*",        caps: { vision: true, search: true, contextWindow: 1048576 } },
  { pattern: "*gemma*",         caps: { vision: true, contextWindow: 128000 } },
  { pattern: "*nanobanana*",    caps: { vision: true, imageOutput: true } },

  // ── OpenAI GPT-6.x (vision + thinking + web search) ──────────────
  // Image variants ("-image" suffix) are image models, not chat models — first
  // match wins, so they must precede the generic family entry below.
  { pattern: "*gpt-6*image*",   caps: { imageOutput: true } },
  // 整个 gpt-6 家族（astra/luna/sol 同）的 API 窗口是 1.05M。截得更低的网关
  // 把自家数字写在 PROVIDER_CAPABILITIES（短路优先）——Kiro 272k、codex OAuth
  // 272k/372k。此前本 pattern 抄的是 Kiro 的 272k，导致其余 provider 的 gpt-6
  // 全部按真实窗口的 ~1/3.9 发布；canonical `gpt-6-luna`（1050000）与本行同口径。
  { pattern: "*gpt-6*",         caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 1050000, maxOutput: 128000 } },

  // ── OpenAI GPT-5.x (vision + thinking + web search) ──────────────
  { pattern: "*gpt-5*image*",   caps: { imageOutput: true } },
  { pattern: "*gpt-5*codex*",   caps: { reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 400000, maxOutput: 128000 } },
  // 1.05M 窗口从 gpt-5.4 起步，但 mini/nano 两档仍停在 400k——first match wins，
  // 所以这两个例外必须列在档位行之前（上游 89ffac5a）。
  { pattern: "*gpt-5.4-mini*",  caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 400000, maxOutput: 128000 } },
  { pattern: "*gpt-5.4-nano*",  caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 400000, maxOutput: 128000 } },
  { pattern: "*gpt-5.4*",       caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 1050000, maxOutput: 128000 } },
  { pattern: "*gpt-5.5*",       caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 1050000, maxOutput: 128000 } },
  { pattern: "*gpt-5.6*",       caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 1050000, maxOutput: 128000 } },
  { pattern: "*gpt-5*",         caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 400000, maxOutput: 128000 } },
  { pattern: "*gpt-4o*",        caps: { vision: true, search: true, contextWindow: 128000, maxOutput: 16384 } },
  { pattern: "*gpt-4.1*",       caps: { vision: true, contextWindow: 1000000, maxOutput: 32768 } },
  { pattern: "*gpt-4-turbo*",   caps: { vision: true, contextWindow: 128000 } },
  { pattern: "*gpt-4*",         caps: { contextWindow: 128000 } },
  { pattern: "*gpt-3.5*",       caps: { contextWindow: 16385, maxOutput: 4096 } },
  { pattern: "*gpt-oss*",       caps: { reasoning: true, thinkingFormat: "openai", contextWindow: 128000 } },

  // ── OpenAI o-series (reasoning, vision) ──────────────────────────
  { pattern: "*o1-mini*",       caps: { reasoning: true, thinkingFormat: "openai", contextWindow: 128000 } },
  { pattern: "*o1*",            caps: { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 200000, maxOutput: 100000 } },
  { pattern: "*o3*",            caps: { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 200000, maxOutput: 100000 } },
  { pattern: "*o4*",            caps: { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 200000, maxOutput: 100000 } },

  // ── Grok (vision + Live Search) ──────────────────────────────────
  { pattern: "*grok*image*",    caps: { imageOutput: true } },
  { pattern: "*grok-code*",     caps: { reasoning: true, thinkingFormat: "openai", contextWindow: 256000 } },
  // Grok 4.5 (Grok CLI / Grok Build): 500k context per cli-chat-proxy /v1/models
  // Grok 4.6: 500k context, no text output limit (docs.x.ai/developers/grok-4-6)
  { pattern: "*grok-4.6*",      caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 500000, maxOutput: 500000 } },
  { pattern: "*grok-4.5*",      caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 500000, maxOutput: 64000 } },
  { pattern: "*grok-4*",        caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 256000 } },
  { pattern: "*grok-3*",        caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 131072 } },
  { pattern: "*grok*",          caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 256000 } },

  // ── Qwen (3.5+ = native vision/video; coder & max = text-only; QwQ = thinking-only) ─
  { pattern: "*qwen*vl*",       caps: { vision: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 262144 } },
  { pattern: "*qwen*omni*",     caps: { vision: true, audioInput: true, videoInput: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 262144, maxOutput: 65536 } },
  { pattern: "*qwen*coder*",    caps: { reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000 } },
  { pattern: "*qwen*max*",      caps: { vision: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 65536 } },
  { pattern: "*qwen3.5*",       caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 65536 } },
  { pattern: "*qwen3.6*",       caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 65536 } },
  { pattern: "*qwen3.7*",       caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 65536 } },
  { pattern: "*qwen*plus*",     caps: { vision: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 65536 } },
  { pattern: "*qwen*235b*",     caps: { reasoning: true, thinkingFormat: "qwen", contextWindow: 262144 } },
  { pattern: "*qwq*",           caps: { reasoning: true, thinkingFormat: "qwen", thinkingCanDisable: false, contextWindow: 131072 } },
  { pattern: "*qwen*",          caps: { reasoning: true, thinkingFormat: "qwen", contextWindow: 262144 } },

  // ── Kimi (enabled→reasoning_effort; K2.7-code cannot disable) ─────
  { pattern: "*kimi*k3*",       caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 } },
  { pattern: "*kimi*for-coding*", caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 262144, maxOutput: 65536 } },
  { pattern: "*kimi*k2.7*code*", caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 262144, maxOutput: 65536 } },
  { pattern: "*kimi*k2*",       caps: { vision: true, reasoning: true, thinkingFormat: "kimi", contextWindow: 262144, maxOutput: 262144 } },
  { pattern: "*kimi*",          caps: { reasoning: true, thinkingFormat: "kimi", contextWindow: 262144 } },

  // ── GLM / Z.ai (thinking.enabled; disable via enable_thinking:false) ─
  // 灵犀套餐目录用大写 `GLM-5.4`（2026-12-10 Cookie 实拉，两账号一致）。裸大写 id
  // 不走 2b 的大小写恢复（那只救带命名空间的前缀剥离），会落 `*glm-5*` 的
  // 200K/无视觉兜底，所以单独列一条。数值同 canonical glm-5.4 行。
  { pattern: "GLM-5.4",         caps: { vision: true, videoInput: true, pdf: true, reasoning: true, thinkingFormat: "zai", contextWindow: 1000000, maxOutput: 131072 } },
  { pattern: "*glm-5.3*",       caps: { reasoning: true, thinkingFormat: "zai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*glm-5.2*",       caps: { reasoning: true, thinkingFormat: "zai", contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*glm-5*",         caps: { reasoning: true, thinkingFormat: "zai", contextWindow: 200000, maxOutput: 128000 } },
  { pattern: "*glm-4.7*",       caps: { reasoning: true, thinkingFormat: "zai", contextWindow: 200000, maxOutput: 128000 } },
  { pattern: "*glm-4*",         caps: { reasoning: true, thinkingFormat: "zai", contextWindow: 200000 } },
  { pattern: "*glm*",           caps: { reasoning: true, thinkingFormat: "zai", contextWindow: 200000 } },

  // ── DeepSeek (thinking.enabled + reasoning_effort; r1 = thinking-only) ─
  { pattern: "*deepseek-v4*",   caps: { reasoning: true, thinkingFormat: "deepseek", contextWindow: 1000000, maxOutput: 384000 } },
  { pattern: "*reasoner*",      caps: { reasoning: true, thinkingFormat: "deepseek", thinkingCanDisable: false, contextWindow: 128000 } },
  { pattern: "*deepseek-r*",    caps: { reasoning: true, thinkingFormat: "deepseek", thinkingCanDisable: false, contextWindow: 128000 } },
  { pattern: "*deepseek-chat*", caps: { contextWindow: 128000 } },
  { pattern: "*deepseek*",      caps: { reasoning: true, thinkingFormat: "deepseek", contextWindow: 128000 } },

  // ── MiniMax (M4 / M3.1 = effort 档位不可关; M3 = adaptive 开关; M2.x cannot disable) ─
  { pattern: "*minimax*image*", caps: { imageOutput: true } },
  // M4（2026-12-03）：小写 / 命名空间 / `-thinking` 变体（opencode-go 的 `minimax-m4`、
  // crowllm 的 `minimax-m4` 与 `minimax-m4-thinking`、tokenrouter 一类 `minimax/minimax-m4`）
  // 靠这条命中；canonical 查表区分大小写，裸小写 id 不走 2b 的 CI 恢复。数值同显式行。
  { pattern: "*minimax-m4*",    caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "minimax", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 262144 } },
  // 灵犀套餐目录拼写是下划线 `minimax_m4`（2026-12-10 Cookie 实拉），不匹配
  // `*minimax-m4*`，会落到 `*minimax*` 的 200K/无视觉兜底。数值同上。
  { pattern: "*minimax_m4*",    caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "minimax", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 262144 } },
  { pattern: "*minimax-m3*",    caps: { vision: true, reasoning: true, thinkingFormat: "minimax", contextWindow: 1000000, maxOutput: 131072 } },
  { pattern: "*minimax-m2.7*",  caps: { vision: true, reasoning: true, thinkingFormat: "minimax", thinkingCanDisable: false, contextWindow: 204800, maxOutput: 131072 } },
  { pattern: "*minimax-m2.5*",  caps: { vision: true, reasoning: true, thinkingFormat: "minimax", thinkingCanDisable: false, contextWindow: 204800, maxOutput: 131072 } },
  { pattern: "*minimax*",       caps: { reasoning: true, thinkingFormat: "minimax", thinkingCanDisable: false, contextWindow: 200000, maxOutput: 131072 } },

  // ── Xiaomi MiMo (vision + <think>-tag reasoning, always-on for the v2.5
  // generation; the v2.6 rows above stay deliberate non-declarers) ─────────
  { pattern: "*mimo*preview*",  caps: { vision: true, audioInput: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 } },
  { pattern: "*mimo*v2.5*",     caps: { vision: true, audioInput: true, videoInput: true, reasoning: true, thinkingFormat: "deepseek", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 } },
  { pattern: "*mimo*omni*",     caps: { vision: true, audioInput: true, reasoning: true, thinkingFormat: "deepseek", thinkingCanDisable: false, contextWindow: 262144, maxOutput: 131072 } },
  { pattern: "*mimo*",          caps: { vision: true, reasoning: true, thinkingFormat: "deepseek", thinkingCanDisable: false, contextWindow: 262144, maxOutput: 131072 } },

  // ── Llama (4 = vision/1M; 3.x = text-only/128K) ──────────────────
  { pattern: "*llama-4*",       caps: { vision: true, contextWindow: 1000000 } },
  { pattern: "*llama*",         caps: { contextWindow: 128000 } },

  // ── Mistral (Large 3 = vision/256K; codestral text) ──────────────
  { pattern: "*codestral*",     caps: { contextWindow: 256000 } },
  { pattern: "*mistral-large*", caps: { vision: true, contextWindow: 256000 } },
  { pattern: "*mistral*",       caps: { contextWindow: 128000 } },

  // ── Cohere (Command A Vision = vision; others text) ──────────────
  { pattern: "*command-a-vision*", caps: { vision: true, contextWindow: 128000 } },
  { pattern: "*command*",       caps: { contextWindow: 128000 } },

  // ── Perplexity (web search native) ───────────────────────────────
  { pattern: "*sonar*",         caps: { search: true, contextWindow: 128000 } },
  { pattern: "*pplx*",          caps: { search: true, contextWindow: 128000 } },
  { pattern: "*perplexity*",    caps: { search: true, contextWindow: 128000 } },

  // ── Poolside Laguna (resellers: openrouter/nvidia/kilocode/vercel/...) ──
  // Free tiers cap S 2.1 well below the paid 1M window → match the free suffix
  // (":free" or "-free", depending on reseller) before the plain id.
  { pattern: "*laguna-s-2.1*free*", caps: { reasoning: true, thinkingFormat: "openai", contextWindow: 200000, maxOutput: 32000 } },
  { pattern: "*laguna-s-2.1*",  caps: { reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 32000 } },
  { pattern: "*laguna*",        caps: { reasoning: true, thinkingFormat: "openai", contextWindow: 200000, maxOutput: 32000 } },

  // ── ByteDance Doubao-Seed 2.0 ─────────────────────────────────────────
// 第一方是火山方舟（Ark 模型列表 / models.dev volcengine）；reseller 有 byteplus /
// tokenrouter / kilo / qiniu-ai…，同一个模型在不同家写作 seed-2-0-*（带快照日期）或
// Doubao-Seed-2.0-*（Ark 控制台显示名）。历史上一律落兜底。
// 按“族”归并以避免每来一个新快照日期就补一行；值取第一方：Ark 模型列表写
// 「上下文窗口 256k / 最大输入 224k / 最大回答 128k / 最大思维链 128k」，
// models.dev 第一方 volcengine 同条目给 262144 / 131072（reseller 报的
// 32000 / 128000 一律不取）。
// Ark 模型列表里 Seed-2.0 系列共 4 款：pro / lite / mini / code，
// code 即 `doubao-seed-2-0-code-preview-260215`（能力：深度思考 / 多模态理解 /
// GUI 任务处理 / 工具调用 / 结构化输出）。
// ⚠️ `Doubao-Seed-Code`（不带 2.0）是**另一支**旧模型 `doubao-seed-code`
// （`doubao-seed-code-preview-251028`，Ark 已标「即将下线」）：上下文同为 256k，
// 但最大回答只有 32k，不要与 2.0 的 code 互相套用（见下方 *seed-code*）。
{ pattern: "*seed-2-0-pro*",   caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 256000, maxOutput: 128000 } },
{ pattern: "*seed-2.0-pro*",   caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 256000, maxOutput: 128000 } },
{ pattern: "*seed-2-0-code*",  caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 262144, maxOutput: 131072 } },
{ pattern: "*seed-2.0-code*",  caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 262144, maxOutput: 131072 } },
{ pattern: "*seed-2-0-mini*",  caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 256000, maxOutput: 131072 } },
{ pattern: "*seed-2.0-mini*",  caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 256000, maxOutput: 131072 } },
{ pattern: "*seed-2-0-lite*",  caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 256000, maxOutput: 131072 } },
{ pattern: "*seed-2.0-lite*",  caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 256000, maxOutput: 131072 } },

// 旧支 seed-code（Ark 模型列表标「即将下线」）：256k 上下文 / 224k 最大输入 /
// 32k 最大回答 / 32k 最大思维链；能力 深度思考 / 多模态理解 / 视觉定位 / 工具调用。
// output 取第一方 32k（reseller zenmux 报 64000，偏大不取）；文档未提视频，故不给
// videoInput。`*seed-code*` 与 `*seed-2-0-code*` 无公共子串，不会互相命中。
{ pattern: "*seed-code*",      caps: { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 256000, maxOutput: 32768 } },

// ── ByteDance Doubao-Seed 2.1（TRAE SOLO 2.3.87413 remote 目录，2026-10-10 采集，#54）──
// 目录原文标注 reasoning；Pro/Evolving 936k/64k,Turbo 224k/32k。
// 视觉/视频未在目录中标注 → 沿用 floor(false)；thinking 由 transport(claude) 自行推导。
{ pattern: "*seed-2.1-pro*",       caps: { reasoning: true, contextWindow: 936000, maxOutput: 64000 } },
{ pattern: "*seed-2.1-turbo*",     caps: { reasoning: true, contextWindow: 224000, maxOutput: 32000 } },
{ pattern: "*seed-evolving*",      caps: { reasoning: true, contextWindow: 936000, maxOutput: 64000 } },

// ── Others ───────────────────────────────────────────────────────
  { pattern: "*hunyuan*",       caps: { reasoning: true, thinkingFormat: "hunyuan", contextWindow: 262144, maxOutput: 262144 } },
  { pattern: "hy3*",            caps: { reasoning: true, thinkingFormat: "hunyuan", contextWindow: 262144, maxOutput: 262144 } },
  { pattern: "*step-*",         caps: { reasoning: true, thinkingFormat: "step", contextWindow: 128000 } },
  { pattern: "*ernie*",         caps: { contextWindow: 200000, maxOutput: 64000 } },
  { pattern: "*nemotron*",      caps: { reasoning: true, contextWindow: 128000 } },
  { pattern: "*ling-*",         caps: { reasoning: true, contextWindow: 128000 } },
];

/**
 * Aggregate capabilities for a combo from its constituent model IDs.
 * Each entry in comboModels is a fully-qualified "provider/model" string.
 *
 * Union:        vision, pdf, audioInput, videoInput, imageOutput, audioOutput, search
 * Intersection: tools
 * Primary:      reasoning fields from the first (primary) model
 * Conservative: contextWindow = min; maxOutput = max
 *
 * @param {string[]} comboModels
 * @param {Object|null} [comboLookup] optional map of combo name → models array for nested resolution
 * @param {Function|null} [resolveCaps] optional (fullId) → caps override. The synced model
 *   catalog is server-only (it reads a file), so a browser-side resolution cannot see the
 *   limits it supplies and silently falls back to the generic patterns below. Callers that
 *   have the server's answer (/api/models, via useModelCaps) pass it here; it is merged over
 *   the local tables, so fields it does not carry (tools, pdf, audio/video, thinking*) survive.
 * @param {number} [_depth] internal recursion depth guard
 * @returns {object|null} full capabilities object, or null for empty input
 */
export function aggregateComboCapabilities(comboModels, comboLookup = null, resolveCaps = null, _depth = 0) {
  if (!comboModels?.length || _depth > 6) return null;
  const allCaps = comboModels.map((fullId) => {
    // Nested combo: bare name (no slash) that exists in the lookup — recurse
    if (!fullId.includes("/") && comboLookup?.[fullId]) {
      return aggregateComboCapabilities(comboLookup[fullId], comboLookup, resolveCaps, _depth + 1)
          ?? resolveCaps?.(fullId)
          ?? getCapabilitiesForModel(null, fullId);
    }
    const slash = fullId.indexOf("/");
    const provider = slash === -1 ? null : fullId.slice(0, slash);
    const model = slash === -1 ? fullId : fullId.slice(slash + 1);
    const local = getCapabilitiesForModel(provider, model);
    const override = resolveCaps?.(fullId);
    return override ? { ...local, ...override } : local;
  });
  const first = allCaps[0];
  return {
    vision:      allCaps.some((c) => c.vision),
    pdf:         allCaps.some((c) => c.pdf),
    audioInput:  allCaps.some((c) => c.audioInput),
    videoInput:  allCaps.some((c) => c.videoInput),
    imageOutput: allCaps.some((c) => c.imageOutput),
    audioOutput: allCaps.some((c) => c.audioOutput),
    search:      allCaps.some((c) => c.search),
    tools:       allCaps.every((c) => c.tools),
    reasoning:          first.reasoning,
    thinkingFormat:     first.thinkingFormat,
    thinkingCanDisable: first.thinkingCanDisable,
    thinkingRange:      first.thinkingRange,
    contextWindow: Math.min(...allCaps.map((c) => c.contextWindow)),
    maxOutput:     Math.max(...allCaps.map((c) => c.maxOutput)),
  };
}

// Gemini 4 (Argon) drops sampling params and requires functionResponse-last merged user turns.
export function isGemini4Model(model) {
  return /(?:^|\/)gemini-4(?:$|[-.])/i.test(String(model || ""));
}

/**
 * Resolve capabilities for a model using the 4-step fallback chain,
 * merged over DEFAULT_CAPABILITIES so the result is always complete.
 *
 * @param {string} provider
 * @param {string} model
 * @returns {object} full capabilities object
 */
export function getCapabilitiesForModel(provider, model) {
  if (!model) return { ...DEFAULT_CAPABILITIES };

  // Canonical exact lookup strips vendor prefix: "anthropic/claude-opus-4.7" -> "claude-opus-4.7".
  const baseModel = model.includes("/") ? model.split("/").pop() : model;

  // 1. Provider-specific override
  if (provider) {
    const providerCaps = PROVIDER_CAPABILITIES[provider];
    if (providerCaps?.[model]) return { ...DEFAULT_CAPABILITIES, ...providerCaps[model] };
    if (providerCaps?.[baseModel]) return { ...DEFAULT_CAPABILITIES, ...providerCaps[baseModel] };
  }

  // 2. Canonical exact
  if (MODEL_CAPABILITIES[baseModel]) return { ...DEFAULT_CAPABILITIES, ...MODEL_CAPABILITIES[baseModel] };
  if (MODEL_CAPABILITIES[model]) return { ...DEFAULT_CAPABILITIES, ...MODEL_CAPABILITIES[model] };
  // 2b. Canonical case-insensitive — ONLY for namespace-stripped ids. Model ids
  // are case-insensitive identifiers and the pattern layer below already
  // matches with /i, but the canonical table is a plain object, so a reseller
  // that exposes a model under a different casing than the canonical row
  // misses it and falls through to a broader wildcard. That is exactly how
  // river / modelscope served `deepseek-ai/DeepSeek-V4.1-Flash`: the HF-style
  // prefix strips to `DeepSeek-V4.1-Flash`, which misses the lowercase
  // `deepseek-v4.1-flash` canonical row and lands on `*deepseek-v4*`
  // (vision:false) — silently stripping images from a multimodal model.
  // A BARE id is not recovered here: it is the provider's own declaration and
  // must keep resolving through the provider/pattern layers (volcengine-ark's
  // `GLM-5.2` deliberately clamps to its own 128K ceiling via a pattern, and
  // hijacking it onto the first-party 131072 row would over-promise).
  if (model.includes("/")) {
    const ciCaps = MODEL_CAPABILITIES_CI[baseModel.toLowerCase()];
    if (ciCaps) return { ...DEFAULT_CAPABILITIES, ...ciCaps };
  }

  // 3. Pattern match (first match wins)
  for (const { pattern, caps } of PATTERN_CAPABILITIES) {
    if (matchPattern(pattern, baseModel) || matchPattern(pattern, model)) {
      return { ...DEFAULT_CAPABILITIES, ...caps };
    }
  }

  // 4. Floor
  return { ...DEFAULT_CAPABILITIES };
}
