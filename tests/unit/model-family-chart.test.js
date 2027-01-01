// Model-family distribution chart: model ids normalize to gateway-agnostic
// families (provider prefix stripped, NO version segment), and getChartData
// buckets carry byModel token series with the tail folded into "other".
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
let tempDir;
let usageRepo;
let modelFamily;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-model-family-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  const db = await import("@/lib/db/index.js");
  await db.initDb();
  usageRepo = await import("@/lib/db/repos/usageRepo.js");
  modelFamily = await import("@/shared/utils/modelFamily.js");
});

afterAll(() => {
  if (tempDir) { try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {} }
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("modelFamilyName normalization", () => {
  it("maps acceptance examples to families", () => {
    const { modelFamilyName } = usageRepo;
    expect(modelFamilyName("openai/gpt-4")).toBe("gpt");
    expect(modelFamilyName("OpenAI/GPT-4")).toBe("gpt");
    expect(modelFamilyName("Xiaomi/MiMo-V2.5")).toBe("mimo");
    expect(modelFamilyName("mimo-x-flash-preview")).toBe("mimo");
    expect(modelFamilyName("bai/glm-5.3-flash")).toBe("glm");
    expect(modelFamilyName("claude-opus-4-6-thinking")).toBe("claude");
    // Alphabetic qualifiers collapse to the product family — one category.
    expect(modelFamilyName("gemini-pro")).toBe("gemini");
    expect(modelFamilyName("nemotron-3.5-lightning-free")).toBe("nemotron");
    expect(modelFamilyName("deepseek-v4.1-flash")).toBe("deepseek");
    expect(modelFamilyName("Molotov-1206/mimo-x-flash-preview")).toBe("mimo");
    // Qoder opaque codenames map to real product families
    expect(modelFamilyName("qfmodel")).toBe("qwen");
    expect(modelFamilyName("qdc/qfmodel")).toBe("qwen");
    expect(modelFamilyName("qd/qmodel_38max")).toBe("qwen");
    expect(modelFamilyName("qmodel_latest")).toBe("qwen");
    expect(modelFamilyName("dfmodel")).toBe("deepseek");
    expect(modelFamilyName("kmodel")).toBe("kimi");
    expect(modelFamilyName("gfmodel")).toBe("glm");
    // Zhipu/GLM stealth preview codenames (GLM-5.3-Flash): x-preview-f-free / ox-alpha.
    expect(modelFamilyName("x-preview-f-free")).toBe("glm");
    expect(modelFamilyName("opencode/x-preview-f-free")).toBe("glm");
    expect(modelFamilyName("x-preview-f")).toBe("glm");
    expect(modelFamilyName("x-preview")).toBe("glm");
    expect(modelFamilyName("ox-alpha")).toBe("glm");
    expect(modelFamilyName("stealth/ox-alpha")).toBe("glm");
    expect(modelFamilyName("85d2a64e-c610-4b3b-8c12-b857b6367207:abcd", "x-preview-f-free")).toBe("glm");
    // Guard against matching `max-preview` suffixes or unconfirmed codenames.
    expect(modelFamilyName("qwen3.8-max-preview")).toBe("qwen");
    expect(modelFamilyName("qwen3-max-preview")).toBe("qwen");
    expect(modelFamilyName("big-pickle")).toBe("big");
    expect(modelFamilyName("mmodel")).toBe("minimax");
    // 2026-11-11 live-traffic gaps: lmodel (QoDuck) is Qoder's Qwen-family test
    // model, q37fmodel is Qwen3.7-Flash, jmodel is Step-5-Preview. Without these
    // each leaked out as its own chart legend entry (lmodel was visible at 37.8M
    // tokens in the daily chart — bigger than most real families).
    expect(modelFamilyName("lmodel")).toBe("qwen");
    expect(modelFamilyName("qoder-cn/lmodel")).toBe("qwen");
    expect(modelFamilyName("q37fmodel")).toBe("qwen");
    expect(modelFamilyName("jmodel")).toBe("step");
    expect(modelFamilyName("ultimate")).toBe("claude");
    expect(modelFamilyName("qwq-32b-preview")).toBe("qwen");
    // Custom-channel UUID-ish ids collapse into "other".
    expect(modelFamilyName("85d2a64e-c610-4b3b-8c12-b857b6367207:323e6d8d")).toBe("other");
  });

  it("never splits one product line across integer and decimal majors", () => {
    // Regression: the old "keep a pure-integer version segment" rule kept
    // `gpt-6-astra` as gpt-6 but folded `gpt-5.6-sol` into gpt, so the legend
    // showed `gpt` AND `gpt-6` side by side (same split for gemini/claude).
    const { modelFamilyName } = usageRepo;
    expect(modelFamilyName("gpt-6-astra")).toBe("gpt");
    expect(modelFamilyName("gpt-5.6-sol")).toBe("gpt");
    expect(modelFamilyName("gpt-5.5")).toBe("gpt");
    expect(modelFamilyName("gpt-4")).toBe("gpt");
    expect(modelFamilyName("gpt-5")).toBe("gpt");
    expect(modelFamilyName("gemini-3-flash")).toBe("gemini");
    expect(modelFamilyName("gemini-3.5-flash")).toBe("gemini");
    expect(modelFamilyName("claude-3-sonnet")).toBe("claude");
    expect(modelFamilyName("claude-3.5-sonnet")).toBe("claude");
  });

  it("folds one brand's product-line prefixes into a single family", () => {
    // StepFun ships `step-*` (LLM/vision/image) and `stepaudio-*` (TTS/ASR).
    // Same brand — the Model Type chart must show ONE "step" bar, not "step" +
    // "stepaudio" side by side. Provider prefix is stripped before matching.
    const { modelFamilyName } = usageRepo;
    expect(modelFamilyName("step-5-preview")).toBe("step");
    expect(modelFamilyName("step-router-v1")).toBe("step");
    expect(modelFamilyName("step-image-edit-2")).toBe("step");
    expect(modelFamilyName("stepaudio-3-tts")).toBe("step");
    expect(modelFamilyName("stepaudio-2.5-asr")).toBe("step");
    expect(modelFamilyName("stepp-cn/stepaudio-2.5-tts")).toBe("step");
    // AutoClaw / Z.ai underscore routing prefixes must never leak into the legend.
    expect(modelFamilyName("zai_glm-5.3-flash")).toBe("glm");
    expect(modelFamilyName("zai_glm-x-preview")).toBe("glm");
    expect(modelFamilyName("zaicoding_glm-5.3")).toBe("glm");
    expect(modelFamilyName("zhipu_glm-5")).toBe("glm");
    expect(modelFamilyName("tdpsk_deepseek-v4")).toBe("deepseek");
    expect(modelFamilyName("zai_auto")).toBe("auto");
    // Underscore / colon / dot variants from Lingxi, Bazaarlink, etc.
    expect(modelFamilyName("qwen3.8_flash")).toBe("qwen");
    expect(modelFamilyName("qwen3.8_max")).toBe("qwen");
    expect(modelFamilyName("minimax_m3")).toBe("minimax");
    expect(modelFamilyName("minimax_m4")).toBe("minimax");
    expect(modelFamilyName("doubao_seed_2_1_pro_260628")).toBe("doubao");
    expect(modelFamilyName("auto:free")).toBe("auto");
    expect(modelFamilyName("black-forest-labs/FLUX.1-schnell")).toBe("flux");
    // Same-brand aliases fold into one canonical family.
    expect(modelFamilyName("qwork-auto")).toBe("qwen");
    expect(modelFamilyName("qwork-advanced")).toBe("qwen");
    expect(modelFamilyName("hy4-flash")).toBe("hunyuan");
    expect(modelFamilyName("hy3")).toBe("hunyuan");
    expect(modelFamilyName("hunyuan-turbo")).toBe("hunyuan");
    expect(modelFamilyName("chatglm-6b")).toBe("glm");
    expect(modelFamilyName("zhipu-4")).toBe("glm");
    // Case-insensitive grouping for recent models.
    expect(modelFamilyName("MiniMax-M3.1-Flash")).toBe("minimax");
    expect(modelFamilyName("minimax-m4")).toBe("minimax");
    expect(modelFamilyName("qwen38-flash")).toBe("qwen");
    expect(modelFamilyName("qwen4-max")).toBe("qwen");
    expect(modelFamilyName("kimi-k3.2-flash")).toBe("kimi");
    expect(modelFamilyName("gemini-4-hydrogen-high")).toBe("gemini");
    expect(modelFamilyName("gemini-helium")).toBe("gemini");
    // Drex System One decision-model family (drex.nace.ai / console.nace.ai).
    expect(modelFamilyName("drex-v1.0")).toBe("drex");
    expect(modelFamilyName("drex-v1.1")).toBe("drex");
    expect(modelFamilyName("drex-v1.5")).toBe("drex");
    expect(modelFamilyName("drex-latest")).toBe("drex");
    expect(modelFamilyName("drex-max")).toBe("drex");
    expect(modelFamilyName("drex-v2.0")).toBe("drex");
    expect(modelFamilyName("Drex-v1.0")).toBe("drex");
    expect(modelFamilyName("drex/drex-latest")).toBe("drex");
    expect(modelFamilyName("nace/drex-max")).toBe("drex");
    expect(modelFamilyName("drex-console/drex-v2.0")).toBe("drex");
    expect(modelFamilyName("custom-prefix-drex-v1.1")).toBe("drex");
    expect(modelFamilyName("85d2a64e-c610-4b3b-8c12-b857b6367207:abcd", "Drex v1.1")).toBe("drex");
    // Jev System One decision-model family (OpenCode / OpenRouter / TypeSafe).
    expect(modelFamilyName("jev-1.13-free")).toBe("jev");
    expect(modelFamilyName("typesafe/jev-1.13")).toBe("jev");
    expect(modelFamilyName("jev-1.14")).toBe("jev");
    expect(modelFamilyName("jev-1.16")).toBe("jev");
    expect(modelFamilyName("Jev-1.13-Free")).toBe("jev");
    expect(modelFamilyName("custom-prefix-jev-1.13")).toBe("jev");
    expect(modelFamilyName("85d2a64e-c610-4b3b-8c12-b857b6367207:ef01", "Jev 1.13 Free")).toBe("jev");
    // Remaining System One decision-model families (Codiv / v1m / THX-01).
    expect(modelFamilyName("openjev-latest")).toBe("codiv");
    expect(modelFamilyName("openjev-0.1")).toBe("codiv");
    expect(modelFamilyName("laya-1.0")).toBe("codiv");
    expect(modelFamilyName("verdict-1.4")).toBe("codiv");
    expect(modelFamilyName("clm-v0.1")).toBe("codiv");
    expect(modelFamilyName("jevk5-0.3")).toBe("codiv");
    expect(modelFamilyName("clef-flash-1.0")).toBe("codiv");
    expect(modelFamilyName("codiv/openjev-latest")).toBe("codiv");
    expect(modelFamilyName("codiv/diffusiongemma-26b")).toBe("diffusiongemma"); // chat model, not decision
    expect(modelFamilyName("rev-latest")).toBe("v1m");
    expect(modelFamilyName("v1m-decision-engine")).toBe("v1m");
    expect(modelFamilyName("v1m/rev-latest")).toBe("v1m");
    expect(modelFamilyName("thx-01")).toBe("thx");
    expect(modelFamilyName("hal-x/thx-01")).toBe("thx");
    // Rerank / cross-encoder models (Cohere, Jina, SiliconFlow BAAI).
    expect(modelFamilyName("rerank-v4.0-pro")).toBe("rerank");
    expect(modelFamilyName("rerank-v3.5")).toBe("rerank");
    expect(modelFamilyName("cohere/rerank-v3.5")).toBe("rerank");
    expect(modelFamilyName("jina-reranker-v3.5")).toBe("rerank");
    expect(modelFamilyName("jina-reranker-v2-base-multilingual")).toBe("rerank");
    expect(modelFamilyName("BAAI/bge-reranker-v2-m3")).toBe("rerank");
    expect(modelFamilyName("BAAI/bge-reranker-v2-gemma")).toBe("rerank");
    expect(modelFamilyName("reranker-v1")).toBe("rerank");
    expect(modelFamilyName("custom-prefix-bge-reranker-v2")).toBe("rerank");
  });
});

describe("getChartData byModel series", () => {
  it("aggregates same-family models into one series and folds tail into other", async () => {
    const todayIso = new Date().toISOString();
    for (const [model, tokens] of [
      ["mimo-x-flash-preview", 100],
      ["mimo-v2.5", 50],          // same family → merged
      ["glm-5.3-flash", 30],
      ["deepseek-v4-flash", 20],
      ["nemotron-3.5-lightning-free", 10],
      ["qwen3.8-flash", 10],
      ["longcat-2.0-free", 10],
      ["kimi-k2.5", 10],          // tied tail families → one folds into other (top-7 cap)
      ["big-pickle", 10],
    ]) {
      await usageRepo.saveRequestUsage({
        timestamp: todayIso, provider: "acmefam", model, status: "ok",
        tokens: { prompt_tokens: 0, completion_tokens: tokens },
      });
    }

    const data = await usageRepo.getChartData("today");
    const byModel = data.reduce((acc, b) => {
      for (const [f, t] of Object.entries(b.byModel || {})) acc[f] = (acc[f] || 0) + t;
      return acc;
    }, {});
    expect(byModel.mimo).toBe(150);
    expect(byModel.glm).toBe(30);
    expect(byModel["gpt-4"]).toBeUndefined();
    // Eight families compete for top-7; among the five tied at 10 tokens
    // exactly one folds into "other" (which one is tie-order dependent).
    expect(byModel.other).toBe(10);
    const total = Object.values(byModel).reduce((a, b) => a + b, 0);
    expect(total).toBe(250); // nothing lost in the fold
  });

  it("folds x-preview-f-free and ox-alpha into the glm chart series", async () => {
    const todayIso = new Date().toISOString();
    for (const [model, tokens] of [
      ["x-preview-f-free", 40],
      ["stealth/ox-alpha", 15],
      ["glm-5.3-flash", 25],
    ]) {
      await usageRepo.saveRequestUsage({
        timestamp: todayIso, provider: "opencode", model, status: "ok",
        tokens: { prompt_tokens: 0, completion_tokens: tokens },
      });
    }
    const data = await usageRepo.getChartData("today");
    const byModel = data.reduce((acc, b) => {
      for (const [f, t] of Object.entries(b.byModel || {})) acc[f] = (acc[f] || 0) + t;
      return acc;
    }, {});
    // Includes earlier test's glm-5.3-flash (30) + 40 + 15 + 25 = 110.
    expect(byModel.glm).toBe(110);
    expect(byModel.x).toBeUndefined();
    expect(byModel.ox).toBeUndefined();
  });
});

describe("shared modelFamily utility and usage page wiring", () => {
  it("re-exports the shared normalizer and keeps chart, table, and endpoint cards aligned", () => {
    expect(usageRepo.modelFamilyName).toBe(modelFamily.modelFamilyName);

    const { getModelFamilyInfo, activeModelFamily, formatFamilyLabel, FAMILY_META } = modelFamily;
    // Brand aliases fold consistently across all surfaces.
    expect(getModelFamilyInfo("zai_glm-5.3-flash")).toEqual({
      key: "glm",
      label: "GLM",
      icon: "zhipu",
      iconSrc: "/providers/feige-zhipu.png",
    });
    expect(getModelFamilyInfo("zcode-auto").key).toBe("glm");
    expect(getModelFamilyInfo("anthropic-claude-4").key).toBe("claude");
    expect(getModelFamilyInfo("moonshot-v1-8k")).toEqual({
      key: "kimi",
      label: "Kimi",
      icon: "kimi",
      iconSrc: "/providers/kimi.png",
    });
    expect(getModelFamilyInfo("hy4-flash")).toEqual({
      key: "hunyuan",
      label: "Hunyuan",
      icon: "hunyuan",
      iconSrc: "/providers/feige-hunyuan.png",
    });
    expect(getModelFamilyInfo("custom-prefix-gemini-4").key).toBe("gemini");
    expect(getModelFamilyInfo("kmodel_latest", "Kimi K3.2").key).toBe("kimi");
    expect(activeModelFamily("kmodel_latest")).toEqual({
      key: "kimi",
      icon: "kimi",
      iconSrc: "/providers/kimi.png",
      label: "Kimi",
    });
    expect(getModelFamilyInfo("nemotron-3-ultra")).toEqual({
      key: "nemotron",
      label: "Nemotron",
      icon: "nvidia",
      iconSrc: "/providers/nvidia.png",
    });
    expect(activeModelFamily("nemotron-3-ultra")).toEqual({
      key: "nemotron",
      icon: "nvidia",
      iconSrc: "/providers/nvidia.png",
      label: "Nemotron",
    });
    expect(getModelFamilyInfo("mimo-v2.6-flash")).toEqual({
      key: "mimo",
      label: "MiMo",
      icon: "xiaomimimo",
      iconSrc: "/providers/xiaomi-mimo.png",
    });
    expect(getModelFamilyInfo("mistral-large-latest")).toEqual({
      key: "mistral",
      label: "Mistral",
      icon: "mistral",
      iconSrc: "/providers/mistral.png",
    });
    expect(activeModelFamily("big-pickle")).toEqual({ key: "other", icon: null, label: "Other" });
    // Grok reuses public/providers/xai.png with dark-mode brightness adjustment.
    expect(getModelFamilyInfo("grok-3")).toEqual({
      key: "grok",
      label: "Grok",
      icon: "xai",
      iconSrc: "/providers/xai.png",
      iconClassName: "dark:brightness-[1.75]",
    });
    expect(activeModelFamily("grok-4.5")).toEqual({
      key: "grok",
      icon: "xai",
      iconSrc: "/providers/xai.png",
      iconClassName: "dark:brightness-[1.75]",
      label: "Grok",
    });
    // Agnes reuses public/providers/agnes-ai.png.
    expect(getModelFamilyInfo("agnes-2.5-flash")).toEqual({
      key: "agnes",
      label: "Agnes",
      icon: "agnes-ai",
      iconSrc: "/providers/agnes-ai.png",
    });
    expect(getModelFamilyInfo("agnes/agnes-image-2.1-flash")).toEqual({
      key: "agnes",
      label: "Agnes",
      icon: "agnes-ai",
      iconSrc: "/providers/agnes-ai.png",
    });
    expect(activeModelFamily("agnes-3.0-flash")).toEqual({
      key: "agnes",
      icon: "agnes-ai",
      iconSrc: "/providers/agnes-ai.png",
      label: "Agnes",
    });
    expect(formatFamilyLabel("agnes")).toBe("Agnes");
    // Stealth GLM preview codenames resolve to full GLM metadata with Zhipu logo.
    expect(getModelFamilyInfo("x-preview-f-free")).toEqual({
      key: "glm",
      label: "GLM",
      icon: "zhipu",
      iconSrc: "/providers/feige-zhipu.png",
    });
    expect(activeModelFamily("x-preview-f-free")).toEqual({
      key: "glm",
      icon: "zhipu",
      label: "GLM",
    });
    // Drex is an independent System One decision-model family reusing public/providers/drex.png.
    expect(getModelFamilyInfo("drex-v1.1")).toEqual({
      key: "drex",
      label: "Drex",
      icon: "drex",
      iconSrc: "/providers/drex.png",
      kind: "decision",
    });
    expect(activeModelFamily("drex-latest")).toEqual({
      key: "drex",
      icon: "drex",
      iconSrc: "/providers/drex.png",
      label: "Drex",
      kind: "decision",
    });
    expect(activeModelFamily("drex-v1.0").key).toBe("drex");
    expect(formatFamilyLabel("drex")).toBe("Drex");
    // Jev is a standalone System One decision-model family (no bundled PNG logo yet).
    expect(getModelFamilyInfo("jev-1.13-free")).toEqual({
      key: "jev",
      label: "Jev",
      icon: null,
      iconSrc: null,
      kind: "decision",
    });
    expect(activeModelFamily("jev-1.13-free")).toEqual({
      key: "jev",
      icon: null,
      label: "Jev",
      kind: "decision",
    });
    expect(formatFamilyLabel("jev")).toBe("Jev");
    // Codiv / v1m / THX-01 reuse existing public/providers/*.png logos and share the decision badge.
    expect(getModelFamilyInfo("jevk5-0.3")).toEqual({
      key: "codiv",
      label: "Codiv",
      icon: "codiv",
      iconSrc: "/providers/codiv.png",
      kind: "decision",
    });
    expect(activeModelFamily("rev-latest")).toEqual({
      key: "v1m",
      icon: "v1m",
      iconSrc: "/providers/v1m.png",
      label: "v1m",
      kind: "decision",
    });
    expect(getModelFamilyInfo("thx-01")).toEqual({
      key: "thx",
      label: "THX",
      icon: "thx",
      iconSrc: "/providers/thx.png",
      kind: "decision",
    });
    expect(activeModelFamily("codiv/diffusiongemma-26b")).toEqual({ key: "other", icon: null, label: "Other" });
    // Rerank is a standalone family covering rerank-* and *-reranker-* models.
    expect(getModelFamilyInfo("BAAI/bge-reranker-v2-m3")).toEqual({
      key: "rerank",
      label: "Rerank",
      icon: null,
      iconSrc: null,
      kind: "rerank",
    });
    expect(activeModelFamily("jina-reranker-v3.5")).toEqual({
      key: "rerank",
      icon: null,
      label: "Rerank",
      kind: "rerank",
    });
    expect(formatFamilyLabel("rerank")).toBe("Rerank");
    expect(modelFamily.getFamilyKindMeta("decision")).toMatchObject({ label: "Decision", fallbackIcon: "psychology" });
    expect(modelFamily.getFamilyKindMeta("rerank")).toMatchObject({ label: "Rerank", fallbackIcon: "sort" });
    expect(modelFamily.getFamilyKindMeta("llm")).toBeNull();
    expect(formatFamilyLabel("minimax")).toBe("MiniMax");
    expect(formatFamilyLabel("unknown-xyz")).toBe("unknown-xyz");

    // Every icon declared in FAMILY_META must map to a real PNG on disk.
    const checked = new Set();
    for (const [key, meta] of Object.entries(FAMILY_META)) {
      const iconSrc = meta.iconSrc || (meta.icon ? `/providers/feige-${meta.icon}.png` : null);
      if (!iconSrc || checked.has(iconSrc)) continue;
      checked.add(iconSrc);
      const asset = path.join(repoRoot, "public", iconSrc.replace(/^\/+/, ""));
      expect(fs.existsSync(asset), `missing ${iconSrc} for ${key}`).toBe(true);
    }
  });

  it("aligns UsageChart cap/labels, UsageStats family grouping, UsageTable hook, and palette", () => {
    const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
    const chartSrc = read("src/app/(dashboard)/dashboard/usage/components/UsageChart.js");
    const tableSrc = read("src/app/(dashboard)/dashboard/usage/components/UsageTable.js");
    const statsSrc = read("src/shared/components/UsageStats.js");
    const cssSrc = read("src/app/globals.css");

    expect(chartSrc).toContain('import { formatFamilyLabel } from "@/shared/utils/modelFamily";');
    expect(chartSrc).toContain("const MAX_LEGEND_SERIES = 8;");
    expect(tableSrc).toContain("renderGroupLabel");
    expect(statsSrc).toContain('import { getModelFamilyInfo, getFamilyKindMeta } from "@/shared/utils/modelFamily";');
    expect(statsSrc).toContain('case "modelFamily":');
    expect(statsSrc).toContain('storageKey: "usage-stats:expanded-model-families"');
    expect(statsSrc).toContain("renderGroupLabel:");
    expect(statsSrc).toContain("group.groupMeta?.iconSrc");
    expect(statsSrc).toContain("group.groupMeta?.iconClassName");
    expect(statsSrc).toContain("getFamilyKindMeta(group.groupMeta?.kind)");
    expect(statsSrc).toContain("translate(kindMeta.label)");

    // Slot 5 must NOT share indigo/violet hues with slot 1 (fixes MiniMax vs Gemini collision).
    expect(cssSrc).toContain("--chart-5: #0891b2;");
    expect(cssSrc).toContain("--chart-5: #22d3ee;");
  });
});
