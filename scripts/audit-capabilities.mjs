#!/usr/bin/env node
/**
 * Capability audit — offline. No network, no dependencies, no writes.
 *
 * Walks every model in the provider registry and replays the same fallback chain
 * as getCapabilitiesForModel() (open-sse/providers/capabilities.js) to report which
 * models resolve where, and to flag four classes of problem:
 *
 *   1. floor     — nothing declared anywhere, so the model silently inherits
 *                  DEFAULT_CAPABILITIES (vision:false strips images in
 *                  open-sse/translator/concerns/modality.js, contextWindow 200000,
 *                  maxOutput 64000 clamps max_tokens in translator/formats/claude.js)
 *   2. vision    — the id reads as multimodal (…-vision-…, -vl-, omni) but resolves
 *                  to vision:false, i.e. the model name and the table disagree
 *   3. image-out — the id reads as an image generator but imageOutput is not true
 *   4. dead      — a row declared for an id the provider no longer offers
 *   5. duplicate — the same model id listed twice in one provider, where the
 *                  later row silently wins (and no other check notices)
 *
 * This module is also the single source of truth for the floor allowlist: the
 * guard test (tests/unit/capability-floor-allowlist.test.js) imports the tables
 * below, and CI runs the report as a step. Keep them here rather than duplicating.
 *
 * Usage:
 *   node scripts/audit-capabilities.mjs          # report
 *   node scripts/audit-capabilities.mjs --check  # exit 1 if an invariant is broken
 */
import { pathToFileURL } from "node:url";
import REGISTRY from "../open-sse/providers/registry/index.js";
import {
  DEFAULT_CAPABILITIES,
  MODEL_CAPABILITIES,
  PROVIDER_CAPABILITIES,
  PATTERN_CAPABILITIES,
  getCapabilitiesForModel,
} from "../open-sse/providers/capabilities.js";
import { matchPattern } from "../open-sse/providers/pricing.js";

/** Replay of the resolver chain that also names the winning step. */
export function resolveStep(provider, model) {
  const baseModel = model.includes("/") ? model.split("/").pop() : model;
  if (provider) {
    const pc = PROVIDER_CAPABILITIES[provider];
    if (pc?.[model]) return { step: "provider", key: model, caps: pc[model] };
    if (pc?.[baseModel]) return { step: "provider", key: baseModel, caps: pc[baseModel] };
  }
  if (MODEL_CAPABILITIES[baseModel]) return { step: "canonical", key: baseModel, caps: MODEL_CAPABILITIES[baseModel] };
  if (MODEL_CAPABILITIES[model]) return { step: "canonical", key: model, caps: MODEL_CAPABILITIES[model] };
  // canonical_ci: resolver step 2b — case-insensitive recovery of a canonical
  // row a reseller's casing would miss, for NAMESPACE-STRIPPED ids only (must
  // mirror getCapabilitiesForModel: a bare id keeps its pattern resolution).
  if (model.includes("/")) {
    const ciKey = Object.keys(MODEL_CAPABILITIES).find(
      (k) => k.toLowerCase() === baseModel.toLowerCase(),
    );
    if (ciKey) return { step: "canonical_ci", key: ciKey, caps: MODEL_CAPABILITIES[ciKey] };
  }
  for (const { pattern, caps } of PATTERN_CAPABILITIES) {
    if (matchPattern(pattern, baseModel) || matchPattern(pattern, model)) return { step: "pattern", key: pattern, caps };
  }
  return { step: "floor", key: null, caps: null };
}

// Non-chat modal endpoints: dispatched by the media handlers, no chat caps needed.
const NON_CHAT = /embed|bge-|e5-|gte-|nomic|m2-bert|voyage|rerank|tts|speech|voice|whisper|parakeet|fastpitch|tacotron|deepgram|assemblyai|silero|kokoro|playht|cartesia|inworld|polly|fish-|flux|stable-diffusion|stable-image|sd3\.|sdxl|dall-e|gpt-image|imagen|seedream|ideogram|recraft|lucid|phoenix|dreamshaper|gen4_|gen3a|happyhorse|mai-image|topaz|kling|veo|pika/i;
// Providers that only resell media endpoints.
const MEDIA_ONLY = new Set(["cloudflare-ai", "fal-ai", "stability-ai", "black-forest-labs", "runwayml", "comfyui", "sdwebui", "recraft", "agnes-ai", "agnes-ai-cn", "topaz", "selfhosted-stt", "selfhosted-tts", "selfhosted-embedding", "voyage-ai", "assemblyai", "deepgram", "elevenlabs", "aws-polly", "cartesia", "playht", "inworld", "coqui", "tortoise", "fish-audio", "google-tts", "edge-tts"]);

// "systemone" = Jev decision models (native /v1/systemone JSON, no chat layer —
// a vision/context contract would be meaningless for them).
export const MEDIA_KIND = new Set(["image", "video", "embedding", "tts", "stt", "audio", "systemone", "rerank"]);
export const ALL_MODELS = REGISTRY.flatMap((entry) =>
  (entry.models || [])
    .map((m) => (typeof m === "string" ? { id: m } : m))
    .filter((m) => m.id)
    .map((m) => ({ provider: entry.id, id: m.id, kind: m.kind }))
);
// A model the registry explicitly declares as a media kind (image / video / tts / …)
// is dispatched by the media handlers and needs no chat capabilities — trusting the
// declaration beats guessing from the id, which breaks on every new naming scheme
// (e.g. SiliconFlow's "Kwai-Kolors/Kolors", "zai-org/Z-Image-Turbo", "Wan-AI/Wan2.2-*").
export const CHAT_MODELS = ALL_MODELS.filter(
  (m) => !MEDIA_KIND.has(m.kind) && !NON_CHAT.test(m.id) && !MEDIA_ONLY.has(m.provider),
);

/** Ids that read as multimodal and must therefore not resolve to vision:false. */
export const VISION_NAME = /vision|(^|[-_/])vl([-_/]|$)|omni/i;
/** Ids that read as image generators and must therefore set imageOutput. */
export const IMAGE_NAME = /-image$|imagen|image-generation/i;

// Models with no declaration anywhere. They resolve to DEFAULT_CAPABILITIES, which
// means vision:false (the modality layer strips images), reasoning:false,
// contextWindow 200000 and maxOutput 64000 (a real clamp via claude.js
// adjustMaxTokens) — so every entry here is a conscious decision not to declare,
// never an oversight. Adding a provider model lands it here and fails the suite
// until it is either given a row or listed below.
export const ALLOWLIST = {
  // Aggregator / meta-selector ids: the upstream picks the real model per request,
  // so no static capability row can be accurate. Same treatment as before the audit.
  // (qoder / qoder-cn 的 auto、efficient 曾在本表；现为它们写了保守超集的 provider
  // 行——见 capabilities.js 的虚拟档注释——故按「gained a row → 删除条目」规约移除。)
  "cursor/default": "aggregator",
  "bazaarlink/auto:free": "aggregator",

  // Inception Labs dLLM: models.dev 未收录（官方 docs 是唯一规格源）。
  // 注册表行已按 docs 写全（ctx/out/reasoning），地板判定来自其余默认字段。
  "inception/mercury-3": "no-models-dev-entry",
  "inception/mercury-2.5": "no-models-dev-entry",

  // muse-web: muse.ai Hatch 网页端会话模型，无 models.dev 条目，作为内部 agent 渠道
  "muse-web/muse-chat": "no-models-dev-entry",

  // Private codenames with no public spec and no models.dev entry.
  "github/oswe-vscode-prime": "codename",

  // Windsurf SWE 系列（windsurf.js 与 devin-cli.js 同载 4 款）:无公开规格
  // （models.dev 截至 2026-10-03 亦未收录）,保留地板值。
  "windsurf/swe-1.5": "no public spec",
  "windsurf/swe-1.5-fast": "no public spec",
  "windsurf/swe-1.6": "no public spec",
  "windsurf/swe-1.6-fast": "no public spec",
  "devin-cli/swe-1.5": "no public spec",
  "devin-cli/swe-1.5-fast": "no public spec",
  "devin-cli/swe-1.6": "no public spec",
  "devin-cli/swe-1.6-fast": "no public spec",
  // Trae 虚拟档:server 按请求挑真实模型（Auto Mode）——同 cursor/default
  // 与 kilo-auto 的 aggregator 性质,静态能力行不可能准确。
  // （trae/work 已随 2026-11-10 国际线目录对齐撤下,官方客户端清单无此档。）
  "trae/auto": "aggregator",
  "github/goldeneye-free-auto": "codename",
  "iflow/iflow-rome-30ba3b": "codename",
  "morph/morph-dsv4flash": "codename",
  "tokenrouter/miromind/mirothinker-1-7-deepresearch": "codename",
  "tokenrouter/miromind/mirothinker-1-7-deepresearch-mini": "codename",
  // Present in opencode-go's public /models catalog, absent from their endpoint table and
  // from every first-party source (models.dev marks it deprecated and carries it only under
  // opencode-go itself, which is the same catalog — not independent evidence). It gets no
  // supportedFormats either, so it keeps the sourceFormat-matched transport untouched.
  "opencode-go/omen-alpha": "codename",
  "opencode-zen/union-alpha": "codename",

  // Sources disagree — held until a first-party spec settles it.
  // kat-coder-pro-v2.5: vercel says 256000/80000 text+image+reasoning, while
  // kilo/openrouter say 262144/235929 text-only without reasoning.
  "kilo-gateway/kwaipilot/kat-coder-pro-v2.5:free": "conflict",
  "cline/kwaipilot/kat-coder-pro": "conflict", // v1 vs v2/v2.5, same split

  // Loomy (讯飞) 免费活动池：无公开 API 规格、无 models.dev 条目；spark-x2.6 为
  // 讯飞自家模型，规格只能以客户端实测为准。2026-12-08 Loomy 2.0 已给它显式
  // 声明（保守 200K/64K）并移出 floor，本条仅作历史备注，不再算 allowlist 键。

  // DuMate (百度搭子) internal selectors: the platform routes "model-text" and
  // the dm-auto-model/text.L* tiers to a concrete upstream per request — same
  // aggregator nature as cursor/default and trae/auto.
  "dumate/model-text": "aggregator",
  "dumate/dm-auto-model/text.L2": "aggregator",
  "dumate/dm-auto-model/text.L1": "aggregator",
  "dumate/dm-auto-model/text.L0": "aggregator",

  // WPS 灵犀 (web 会话线): "auto" 让服务端按请求挑真实模型（plans 目录的
  // aggregator 性质）; plan_pro/plan_max 是计费档位选择器，不是具体模型——
  // 同 cursor/default 的 aggregator 口径。doubao_seed_2_1_pro_260628 的
  // 日期后缀 id 无 models.dev 条目，规格只能以 plans 接口为准，保留地板值。
  "lingxi/auto": "aggregator",
  "lingxi/plan_pro": "aggregator",
  "lingxi/plan_max": "aggregator",
  "lingxi/doubao_seed_2_1_pro_260628": "no-models-dev-entry",

  // CrowLLM (one-hub 中转) :free 全量锚定（2026-11-21 实拉 /v1/models）。以下 10 款
  // 中转站上架的小众/内部模型无 models.dev 条目、无公开规格（站方只给 id 与零倍率），
  // 保留地板值——与 loomy/spark-x2.6 同口径。
  "crowllm/flint-v1.0:free": "no public spec",
  "crowllm/hy4-flash:free": "no public spec",
  "crowllm/jais-3-mova-36b-a4b:free": "no public spec",
  "crowllm/k2-horizon-375b-a23b:free": "no public spec",
  "crowllm/liquid/lfm-2.5-2.6b-thinking:free": "no public spec",
  "crowllm/liquid/lfm-2.5-2.6b:free": "no public spec",
  "crowllm/longcat-2.5:free": "no public spec",
  "crowllm/particle-1:free": "no public spec",
  "crowllm/solar-mini4:free": "no public spec",
  "crowllm/xing4.0-29b-a4b:free": "no public spec",

  // Capy 自家模型（agent 平台内免费档）：无公开规格、无 models.dev 条目，
  // 能力以私有 API 实测为准，保留地板值。其余 capy 模型（anthropic/* 等
  // vendor 前缀 id）走 canonical/CI 层正常解析。
  "capy/particle/particle-1": "no public spec",

  // FreePi 自家模型（广告赞助的免费档，id 无任何 pattern 命中）：无公开规格、
  // 无 models.dev 条目，保留地板值——与 capy/particle/particle-1 同口径。
  "freepi/particle": "no public spec",

  // 小浣熊（#169）自家 Raccoon 系列：内部版本号 id（raccoon-090dd3 等），官方无
  // 公开规格，无 pattern 命中 → 保留地板值。sn-sensenova 两款 flash 带 sn- 前缀
  // 剥不掉（canonical 只有带点 sensenova-6.8-flash-lite 键），同样落地板。
  "xiaohuanxiong/raccoon-090dd3": "no public spec (internal id)",
  "xiaohuanxiong/raccoon-19b265": "no public spec (internal id)",
  "xiaohuanxiong/raccoon-405a1c": "no public spec (internal id)",
  "xiaohuanxiong/sn-sensenova-6-8-flash": "no public spec (sn- prefixed)",
  "xiaohuanxiong/sn-sensenova-6-8-flash-lite": "no public spec (sn- prefixed)",

  // TeleAgent（天翼 AI 消费端）2026-12-18 目录：模型 id 与上下文/输出上限来自
  // 桌面端 TeleAgent.jsonc 与参考实现公开表，能力字段（vision/tools/reasoning）
  // 尚需真机逐模型核对，因此保留地板值。复核日期 2026-12-18；核对后删除对应条目。
  "teleagent/chat-pro": "no public spec (catalog 2026-12-18, review pending)",
  "teleagent/chat-flagship": "no public spec (catalog 2026-12-18, review pending)",
  "teleagent/chat-flash": "no public spec (catalog 2026-12-18, review pending)",
  "teleagent/chat-lite": "no public spec (catalog 2026-12-18, review pending)",
  "teleagent/chat-nano": "no public spec (catalog 2026-12-18, review pending)",
};

// Media-kind models (kind: "image" | "video" | "tts" | …) are excluded from
// CHAT_MODELS generically, so they need no allowlist entry of their own — the
// registry declaration is the single source of truth. Previously each such model
// with an id the NON_CHAT regex could not guess had to be listed here by hand.

// Multimodal-looking ids whose resolved value is knowingly disputed. nvidia
// (first-party) + deepinfra / crusoe / kilo / openrouter report the nano-omni as
// text+image+video+audio; vultr and requesty report text-only. It currently
// inherits the text-only *nemotron* pattern and is left alone deliberately.
export const DISPUTED = new Set([
  "tokenrouter/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
  // nemotron-3.5-super-vl-120b-a12b：nvidia VL（vision-language）系确实带视觉，但
  // crowllm 经 nvidia 池直答纯文本端点，*nemotron* pattern 的 vision 判据在此误报；
  // 与 nano-omni 同类——knowingly disputed，留着不动。
  "crowllm/nvidia/nemotron-3.5-super-vl-120b-a12b:free",
]);

export function audit() {
  const rows = CHAT_MODELS.map((m) => ({ ...m, ...resolveStep(m.provider, m.id), caps: getCapabilitiesForModel(m.provider, m.id) }));
  const key = (r) => `${r.provider}/${r.id}`;

  const floor = rows.filter((r) => r.step === "floor");
  const floorUnlisted = floor.filter((r) => !(key(r) in ALLOWLIST));
  const staleAllowlist = Object.keys(ALLOWLIST).filter((k) => !floor.some((r) => key(r) === k));
  const wrongVision = rows.filter((r) => VISION_NAME.test(r.id) && r.caps.vision === false && !DISPUTED.has(key(r)));
  const wrongImageOut = rows.filter((r) => (IMAGE_NAME.test(r.id) ? r.caps.imageOutput !== true : false));
  const badMediaClaim = Object.entries(ALLOWLIST)
    .filter(([, reason]) => reason === "media")
    .filter(([k]) => CHAT_MODELS.find((m) => `${m.provider}/${m.id}` === k)?.kind !== "image");

  // A provider row keyed by a vendor-prefixed id must be compared after the same
  // baseModel strip the resolver applies, or every prefixed row looks dead.
  const dead = [];
  for (const [provider, caps] of Object.entries(PROVIDER_CAPABILITIES)) {
    const entry = REGISTRY.find((e) => e.id === provider);
    if (!entry) continue;
    const offered = new Set();
    for (const m of entry.models || []) {
      const id = typeof m === "string" ? m : m.id;
      if (!id) continue;
      offered.add(id);
      offered.add(id.includes("/") ? id.split("/").pop() : id);
      // Display-name aliases are legitimate provider-row keys (qoder derives them
      // via aliased() in capabilities.js), so a row keyed by `name` is not dead.
      const name = typeof m === "string" ? null : m.name;
      if (name) offered.add(name);
    }
    const keys = Object.keys(caps).filter((k) => !offered.has(k));
    if (keys.length) dead.push({ provider, keys });
  }

  // The same model id listed twice in one provider **for the same kind**. A
  // copy-paste when editing a block adds a row that no other check notices: the
  // capability and dead-row passes both collapse the duplicates into a Set, so
  // the second row is invisible until a hand-count notices the count is off
  // (cost us one confusing test failure). Which row wins is then simply
  // "whichever is last", so a differing rateMultiplier or flag is a coin flip.
  //
  // `kind` is part of the key on purpose: gemini-2.5-pro is legitimately listed
  // twice — once as the chat model, once as `kind: "stt"` for the transcription
  // endpoint — and those are different routes to different upstream endpoints.
  // Only an exact repeat (same id AND same kind) is a mistake.
  const dupModels = [];
  for (const entry of REGISTRY) {
    const seen = new Set();
    const dups = new Set();
    for (const m of entry.models || []) {
      const id = typeof m === "string" ? m : m.id;
      if (!id) continue;
      const key = `${id}\x00${(m && m.kind) || "chat"}`;
      if (seen.has(key)) dups.add(id);
      seen.add(key);
    }
    if (dups.size) dupModels.push({ provider: entry.id, ids: [...dups] });
  }

  const steps = {};
  for (const r of rows) steps[r.step] = (steps[r.step] || 0) + 1;

  return { rows, steps, floor, floorUnlisted, staleAllowlist, wrongVision, wrongImageOut, badMediaClaim, dead, dupModels };
}

function main() {
  const { rows, steps, floor, floorUnlisted, staleAllowlist, wrongVision, wrongImageOut, badMediaClaim, dead, dupModels } = audit();
  const byProvider = (list) => {
    const out = {};
    for (const r of list) (out[r.provider] ||= []).push(r.id);
    return Object.entries(out).sort((a, b) => b[1].length - a[1].length);
  };

  console.log(`registry: ${REGISTRY.length} providers, ${ALL_MODELS.length} models, ${CHAT_MODELS.length} chat models`);
  console.log(`resolution: ${Object.entries(steps).map(([k, v]) => `${k} ${v}`).join(" · ")}`);

  console.log(`\n## floor (no declaration anywhere) — ${floor.length}`);
  for (const [provider, ids] of byProvider(floor)) {
    console.log(`  ${provider} (${ids.length}): ${ids.map((id) => {
      const reason = ALLOWLIST[`${provider}/${id}`];
      return reason ? `${id} [${reason}]` : `${id} ❌`;
    }).join(", ")}`);
  }

  console.log(`\n## multimodal id resolving to vision:false — ${wrongVision.length}`);
  for (const r of wrongVision) console.log(`  ❌ ${r.provider}/${r.id} [${r.step}:${r.key}]`);
  if (DISPUTED.size) console.log(`  (knowingly disputed, not counted: ${[...DISPUTED].join(", ")})`);

  console.log(`\n## image-output id without imageOutput:true — ${wrongImageOut.length}`);
  for (const r of wrongImageOut) console.log(`  ❌ ${r.provider}/${r.id} vision=${r.caps.vision}`);

  console.log(`\n## dead provider rows — ${dead.length}`);
  for (const d of dead) console.log(`  ${d.provider}: ${d.keys.join(", ")}`);

  console.log(`\n## duplicate model ids within a provider — ${dupModels.length}`);
  for (const d of dupModels) console.log(`  ❌ ${d.provider}: ${d.ids.join(", ")}`);

  const problems = [
    ...floorUnlisted.map((r) => `floor not on the allowlist: ${r.provider}/${r.id}`),
    ...staleAllowlist.map((k) => `stale allowlist entry (model resolved elsewhere): ${k}`),
    ...wrongVision.map((r) => `multimodal id resolves to vision:false: ${r.provider}/${r.id}`),
    ...wrongImageOut.map((r) => `image id without imageOutput: ${r.provider}/${r.id}`),
    ...badMediaClaim.map(([k]) => `allowlisted as media but registry kind is not image: ${k}`),
    ...dead.flatMap((d) => d.keys.map((k) => `dead provider row: ${d.provider}/${k}`)),
    ...dupModels.flatMap((d) => d.ids.map((id) => `duplicate model id: ${d.provider}/${id}`)),
  ];
  console.log(`\n${problems.length === 0 ? "✅ no invariant broken" : `❌ ${problems.length} problem(s)`}`);
  for (const p of problems) console.log(`  - ${p}`);

  if (process.argv.includes("--check") && problems.length) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
