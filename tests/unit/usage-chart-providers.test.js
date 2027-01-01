import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");

function hexToRgb(hex) {
  const clean = hex.replace("#", "").trim();
  const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
  const n = parseInt(full, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function relativeLuminance([r, g, b]) {
  const channel = (v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(fgHex, bgHex) {
  const l1 = relativeLuminance(hexToRgb(fgHex));
  const l2 = relativeLuminance(hexToRgb(bgHex));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function extractCssVars(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([\\s\\S]*?)\\n\\}`);
  const match = css.match(re);
  if (!match) return {};
  const vars = {};
  for (const line of match[1].split(/\r?\n/)) {
    const m = line.match(/^\s*(--[a-z0-9-]+)\s*:\s*([^;]+);/i);
    if (m) vars[m[1]] = m[2].trim();
  }
  return vars;
}

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let usageRepo;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-chart-prov-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  const db = await import("@/lib/db/index.js");
  await db.initDb();
  usageRepo = await import("@/lib/db/repos/usageRepo.js");
});

afterAll(() => {
  if (tempDir) {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

function sumField(buckets, field) {
  const out = {};
  for (const b of buckets) {
    for (const [k, v] of Object.entries(b[field] || {})) {
      out[k] = (out[k] || 0) + v;
    }
  }
  return out;
}

describe("getChartData byProvider series", () => {
  it("aggregates providers, normalizes empty/null to unknown, keeps top 7 + other, and covers all 6 periods", async () => {
    const now = new Date();
    const hoursAgo = (h) => new Date(now.getTime() - h * 3600000).toISOString();
    const daysAgoNoon = (d) => {
      const dt = new Date(now);
      dt.setDate(dt.getDate() - d);
      dt.setHours(12, 0, 0, 0);
      return dt.toISOString();
    };

    // Today / 24h rows: 9 distinct providers (8 named + blank -> unknown) + an "other" literal
    const recentRows = [
      ["p1", 120],
      ["p2", 110],
      ["p3", 100],
      ["p4", 90],
      ["p5", 80],
      ["p6", 70],
      ["p7", 60],
      ["p8", 25],     // folded into other
      ["", 15],       // normalized to unknown, folded into other
      ["other", 10],  // must NOT steal a top-7 slot
    ];
    for (const [provider, tokens] of recentRows) {
      await usageRepo.saveRequestUsage({
        timestamp: hoursAgo(0.1),
        provider,
        model: "gpt-4.1",
        status: "ok",
        tokens: { prompt_tokens: tokens, completion_tokens: 0 },
      });
    }

    // Historical row for 7d / 30d / 60d / all windows
    await usageRepo.saveRequestUsage({
      timestamp: daysAgoNoon(4),
      provider: "codebuddy-cn",
      model: "glm-5.3-flash",
      status: "ok",
      tokens: { prompt_tokens: 300, completion_tokens: 50 },
    });
    await usageRepo.saveRequestUsage({
      timestamp: daysAgoNoon(20),
      provider: "lingxi",
      model: "deepseek-v4",
      status: "ok",
      tokens: { prompt_tokens: 400, completion_tokens: 0 },
    });

    // Verify `today` & `24h` keep Top 7 named providers + folded `other` without losing tokens
    for (const period of ["today", "24h"]) {
      const data = await usageRepo.getChartData(period);
      expect(data).toHaveLength(24);
      const byProvider = sumField(data, "byProvider");
      const byModel = sumField(data, "byModel");
      const totalTokens = data.reduce((s, b) => s + b.tokens, 0);

      for (const [k, v] of [["p1", 120], ["p2", 110], ["p3", 100], ["p4", 90], ["p5", 80], ["p6", 70], ["p7", 60]]) {
        expect(byProvider[k], `${period} ${k}`).toBe(v);
      }
      expect(byProvider.p8).toBeUndefined();
      expect(byProvider.unknown).toBeUndefined();
      expect(byProvider.other, `${period} other`).toBe(50); // 25 + 15 + 10
      expect(Object.keys(byProvider)).toHaveLength(8);
      expect(Object.values(byProvider).reduce((a, b) => a + b, 0)).toBe(totalTokens);
      expect(byModel.gpt).toBe(totalTokens);
    }

    // Verify `7d`: includes codebuddy-cn (350) + recent top 6 + folded tail into other
    const d7 = await usageRepo.getChartData("7d");
    expect(d7).toHaveLength(7);
    const p7 = sumField(d7, "byProvider");
    expect(p7["codebuddy-cn"]).toBe(350);
    expect(p7.lingxi).toBeUndefined();
    expect(Object.keys(p7)).toHaveLength(8); // top 7 + other
    expect(Object.values(p7).reduce((a, b) => a + b, 0)).toBe(d7.reduce((s, b) => s + b.tokens, 0));

    // Verify `30d`, `60d`, and `all`: include lingxi (400) and codebuddy-cn (350)
    const d30 = await usageRepo.getChartData("30d");
    expect(d30).toHaveLength(30);
    const p30 = sumField(d30, "byProvider");
    expect(p30.lingxi).toBe(400);
    expect(p30["codebuddy-cn"]).toBe(350);
    expect(Object.keys(p30)).toHaveLength(8);
    expect(Object.values(p30).reduce((a, b) => a + b, 0)).toBe(d30.reduce((s, b) => s + b.tokens, 0));

    const d60 = await usageRepo.getChartData("60d");
    expect(d60).toHaveLength(60);
    const p60 = sumField(d60, "byProvider");
    expect(p60.lingxi).toBe(400);
    expect(p60["codebuddy-cn"]).toBe(350);
    expect(Object.keys(p60)).toHaveLength(8);

    const dAll = await usageRepo.getChartData("all");
    expect(dAll.length).toBeGreaterThanOrEqual(21);
    const pAll = sumField(dAll, "byProvider");
    expect(pAll.lingxi).toBe(400);
    expect(pAll["codebuddy-cn"]).toBe(350);
    expect(Object.keys(pAll)).toHaveLength(8);
    expect(Object.values(pAll).reduce((a, b) => a + b, 0)).toBe(dAll.reduce((s, b) => s + b.tokens, 0));
  });

  it("preserves unknown key when fewer than 8 providers exist", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-chart-unk-"));
    const prev = process.env.DATA_DIR;
    const prevAdapter = global._dbAdapter;
    try {
      process.env.DATA_DIR = dir;
      global._dbAdapter = undefined;
      vi.resetModules();
      const db = await import("@/lib/db/index.js");
      await db.initDb();
      const repo = await import("@/lib/db/repos/usageRepo.js");
      await repo.saveRequestUsage({
        timestamp: new Date().toISOString(),
        provider: "",
        model: "claude-sonnet-4",
        status: "ok",
        tokens: { prompt_tokens: 42, completion_tokens: 8 },
      });
      const data = await repo.getChartData("7d");
      const byProvider = sumField(data, "byProvider");
      expect(byProvider.unknown).toBe(50);
      expect(byProvider.other).toBeUndefined();
      global._dbAdapter?.instance?.close?.();
    } finally {
      global._dbAdapter = prevAdapter;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
      process.env.DATA_DIR = prev;
      vi.resetModules();
    }
  });
});

describe("UsageChart & chart theme contracts", () => {
  it("wires providers tab, shared provider display resolver, responsive tabs, and theme tokens", () => {
    const chartSrc = read("src/app/(dashboard)/dashboard/usage/components/UsageChart.js");
    const statsSrc = read("src/shared/components/UsageStats.js");
    const pxpipeSrc = read("src/app/(dashboard)/dashboard/pxpipe/PxpipeClient.js");

    // Providers tab & shared resolver
    expect(chartSrc).toContain('{ key: "providers", label: "Provider" }');
    expect(chartSrc).toContain("sm:grid-cols-4");
    expect(chartSrc).toContain('import { AI_PROVIDERS } from "@/shared/constants/providers";');
    expect(chartSrc).toContain('import { resolveProviderMeta } from "@/shared/utils/usageByProvider";');
    expect(chartSrc).toContain('import { translate } from "@/i18n/runtime";');
    expect(chartSrc).toContain('viewMode === "providers" ? "byProvider" : "byModel"');
    expect(chartSrc).toContain("providerNodeMap = {}");
    expect(statsSrc).toContain("<UsageChart period={period} providerNodeMap={providerNodeMap} />");

    // Theme-bound grid, axis, tooltip, and activeDot
    expect(chartSrc).toContain('stroke="var(--color-border)"');
    expect(chartSrc).toContain('fill: "var(--color-text-muted)"');
    expect(chartSrc).toContain('backgroundColor: "var(--chart-tooltip-bg, var(--color-surface))"');
    expect(chartSrc).toContain('color: "var(--color-text-main)"');
    expect(chartSrc).toContain('stroke: "var(--color-surface)"');

    // PxpipeClient follows the same theme bindings
    expect(pxpipeSrc).toContain('stroke="var(--color-border)"');
    expect(pxpipeSrc).toContain('fill: "var(--color-text-muted)"');
    expect(pxpipeSrc).toContain('backgroundColor: "var(--chart-tooltip-bg, var(--color-surface))"');
  });

  it("maintains >= 3.0:1 chart series contrast on every solid theme surface and handles glass overrides", () => {
    const css = read("src/app/globals.css");
    const light = extractCssVars(css, ":root");
    const dark = extractCssVars(css, ".dark");
    const brutal = { ...light, ...extractCssVars(css, ".brutal") };
    const gruvbox = { ...dark, ...extractCssVars(css, ".theme-gruvbox") };
    const nord = { ...dark, ...extractCssVars(css, ".theme-nord") };
    const dracula = { ...dark, ...extractCssVars(css, ".theme-dracula") };

    const slots = [
      "--chart-1", "--chart-2", "--chart-3", "--chart-4",
      "--chart-5", "--chart-6", "--chart-7", "--chart-8",
      "--chart-other", "--chart-tokens", "--chart-cost", "--chart-saved",
    ];
    for (const [name, vars] of [
      ["light", light],
      ["dark", dark],
      ["brutal", brutal],
      ["gruvbox", gruvbox],
      ["nord", nord],
      ["dracula", dracula],
    ]) {
      const surface = vars["--color-surface"];
      expect(surface, `${name} missing --color-surface`).toMatch(/^#[0-9a-f]{3,6}$/i);
      for (const slot of slots) {
        const value = vars[slot];
        expect(value, `${name} missing ${slot}`).toMatch(/^#[0-9a-f]{3,6}$/i);
        const ratio = contrastRatio(value, surface);
        expect(ratio, `${name} ${slot} (${value}) on ${surface} = ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(3.0);
      }
      expect(vars["--chart-grid-opacity"], `${name} missing --chart-grid-opacity`).toBeTruthy();
    }

    // Glass themes override tooltip bg & light glass replaces white border grid
    const glassLight = extractCssVars(css, ".theme-glass-light");
    const glassDark = extractCssVars(css, ".theme-glass-dark");
    expect(glassLight["--chart-tooltip-bg"]).toBeTruthy();
    expect(glassDark["--chart-tooltip-bg"]).toBeTruthy();
    expect(css).toContain(".theme-glass-light .recharts-cartesian-grid line");
  });
});
