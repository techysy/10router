import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import {
  UNKNOWN_PROVIDER_KEY,
  UNKNOWN_PROVIDER_LABEL,
  normalizeProviderId,
  resolveProviderMeta,
  collectProviderDataMap,
} from "@/shared/utils/usageByProvider.js";

const originalDataDir = process.env.DATA_DIR;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
let tempDir;
let db;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-usage-by-provider-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
});

afterAll(() => {
  if (tempDir) {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("usageByProvider helpers", () => {
  const providerMap = {
    anthropic: { id: "anthropic", name: "Anthropic", color: "#D97757", textIcon: "AN" },
    openai: { id: "openai", name: "OpenAI", color: "#10A37F" },
  };
  const nodeMap = {
    "openai-compatible-custom": { name: "My Relay", website: "https://relay.example.com/docs" },
    "anthropic-compatible-nofav": { name: "NoFav Node", website: null },
  };

  it("normalizes empty and placeholder provider ids to empty string", () => {
    expect(normalizeProviderId("")).toBe("");
    expect(normalizeProviderId("  ")).toBe("");
    expect(normalizeProviderId("unknown")).toBe("");
    expect(normalizeProviderId("UNKNOWN")).toBe("");
    expect(normalizeProviderId("null")).toBe("");
    expect(normalizeProviderId("undefined")).toBe("");
    expect(normalizeProviderId(null)).toBe("");
    expect(normalizeProviderId(undefined)).toBe("");
    expect(normalizeProviderId("anthropic")).toBe("anthropic");
    expect(normalizeProviderId("  openai  ")).toBe("openai");
  });

  it("resolves built-in, compatible node, unrecognized, and unknown providers", () => {
    expect(resolveProviderMeta({ providerId: "anthropic", providerLabel: "anthropic", providerMap, nodeMap })).toEqual({
      groupKey: "anthropic",
      providerId: "anthropic",
      label: "Anthropic",
      isUnknown: false,
      isKnown: true,
      isCompatible: false,
      isUnrecognized: false,
      color: "#D97757",
      textIcon: "AN",
      faviconSrc: null,
    });

    expect(resolveProviderMeta({ providerId: "openai", providerLabel: "", providerMap, nodeMap })).toMatchObject({
      groupKey: "openai",
      providerId: "openai",
      label: "OpenAI",
      isKnown: true,
      textIcon: "OP",
    });

    expect(resolveProviderMeta({
      providerId: "openai-compatible-custom",
      providerLabel: "My Relay",
      providerMap,
      nodeMap,
    })).toMatchObject({
      groupKey: "openai-compatible-custom",
      providerId: "openai-compatible-custom",
      label: "My Relay",
      isCompatible: true,
      isKnown: true,
      faviconSrc: "https://relay.example.com/favicon.ico",
    });

    expect(resolveProviderMeta({
      providerId: "anthropic-compatible-nofav",
      providerLabel: "anthropic-compatible-nofav",
      providerMap,
      nodeMap,
    })).toMatchObject({
      label: "NoFav Node",
      isCompatible: true,
      faviconSrc: null,
    });

    expect(resolveProviderMeta({
      providerId: "retired-provider",
      providerLabel: "retired-provider",
      providerMap,
      nodeMap,
    })).toMatchObject({
      groupKey: "retired-provider",
      providerId: "retired-provider",
      label: "retired-provider",
      isKnown: false,
      isUnrecognized: true,
      textIcon: "RE",
    });

    expect(resolveProviderMeta({ providerId: "", providerLabel: "", providerMap, nodeMap })).toMatchObject({
      groupKey: UNKNOWN_PROVIDER_KEY,
      providerId: "",
      label: UNKNOWN_PROVIDER_LABEL,
      isUnknown: true,
      isKnown: false,
    });
  });

  it("merges byModel rows with uncovered byProvider fallback entries without double counting", () => {
    const byModel = {
      "claude-sonnet-4 (anthropic)": {
        rawModel: "claude-sonnet-4",
        modelDisplay: "Claude Sonnet 4",
        provider: "anthropic",
        providerId: "anthropic",
        requests: 3,
        promptTokens: 300,
        completionTokens: 150,
        cachedTokens: 0,
        cost: 0.1,
      },
      "gpt-5 (openai)": {
        rawModel: "gpt-5",
        modelDisplay: "GPT-5",
        // Legacy shape without providerId falls back to provider label
        provider: "openai",
        requests: 2,
        promptTokens: 200,
        completionTokens: 100,
        cachedTokens: 0,
        cost: 0.05,
      },
      "orphan-model": {
        rawModel: "orphan-model",
        modelDisplay: "orphan-model",
        provider: "",
        providerId: "",
        requests: 1,
        promptTokens: 10,
        completionTokens: 5,
        cachedTokens: 0,
        cost: 0,
      },
    };
    const byProvider = {
      anthropic: { requests: 3, promptTokens: 300, completionTokens: 150, cachedTokens: 0, cost: 0.1, providerId: "anthropic", provider: "anthropic" },
      openai: { requests: 2, promptTokens: 200, completionTokens: 100, cachedTokens: 0, cost: 0.05 },
      unknown: { requests: 1, promptTokens: 10, completionTokens: 5, cachedTokens: 0, cost: 0 },
      "legacy-only": { requests: 4, promptTokens: 400, completionTokens: 200, cachedTokens: 0, cost: 0.2 },
    };

    const merged = collectProviderDataMap(byModel, byProvider, providerMap, nodeMap);
    expect(Object.keys(merged).sort()).toEqual([
      "claude-sonnet-4 (anthropic)",
      "gpt-5 (openai)",
      "orphan-model",
      "provider:legacy-only",
    ]);
    expect(merged["claude-sonnet-4 (anthropic)"].providerMeta.label).toBe("Anthropic");
    expect(merged["claude-sonnet-4 (anthropic)"].isSummaryOnly).toBe(false);
    expect(merged["gpt-5 (openai)"].providerMeta.label).toBe("OpenAI");
    expect(merged["orphan-model"].providerGroupKey).toBe(UNKNOWN_PROVIDER_KEY);
    expect(merged["provider:legacy-only"]).toMatchObject({
      requests: 4,
      providerId: "legacy-only",
      providerGroupKey: "legacy-only",
      isSummaryOnly: true,
    });
  });
});

describe("getUsageStats byProvider metadata and daily/live parity", () => {
  it("populates providerId, provider, and lastUsed on live and daily paths and avoids 'null' bucket keys", async () => {
    const nowIso = new Date().toISOString();
    const olderToday = new Date(Date.now() - 1000).toISOString();

    await db.saveRequestUsage({
      provider: "anthropic",
      model: "claude-sonnet-4",
      connectionId: "conn-1",
      apiKey: "sk-prov-1",
      endpoint: "/v1/messages",
      status: "ok",
      timestamp: olderToday,
      tokens: { prompt_tokens: 100, completion_tokens: 40 },
      usageKey: "prov-test-1",
    });
    await db.saveRequestUsage({
      provider: "anthropic",
      model: "claude-haiku-4",
      connectionId: "conn-1",
      apiKey: "sk-prov-1",
      endpoint: "/v1/messages",
      status: "ok",
      timestamp: nowIso,
      tokens: { prompt_tokens: 50, completion_tokens: 20 },
      usageKey: "prov-test-2",
    });
    await db.saveRequestUsage({
      provider: null,
      model: "mystery-model",
      connectionId: null,
      apiKey: null,
      endpoint: "/v1/chat/completions",
      status: "ok",
      timestamp: nowIso,
      tokens: { prompt_tokens: 30, completion_tokens: 10 },
      usageKey: "prov-test-3",
    });

    for (const period of ["today", "24h"]) {
      const liveStats = await db.getUsageStats(period);
      expect(liveStats.byProvider.anthropic).toMatchObject({
        requests: 2,
        promptTokens: 150,
        completionTokens: 60,
        providerId: "anthropic",
        provider: "anthropic",
      });
      expect(new Date(liveStats.byProvider.anthropic.lastUsed).getTime()).toBe(new Date(nowIso).getTime());
      expect(liveStats.byProvider.null).toBeUndefined();
      expect(liveStats.byProvider.unknown).toMatchObject({
        requests: 1,
        providerId: "",
        provider: "Unknown",
      });
      expect(liveStats.byModel["claude-sonnet-4 (anthropic)"].providerId).toBe("anthropic");
      expect(liveStats.byModel["mystery-model"].providerId).toBe("");
    }

    const dailyStats = await db.getUsageStats("7d");
    expect(dailyStats.byProvider.anthropic).toMatchObject({
      requests: 2,
      promptTokens: 150,
      completionTokens: 60,
      providerId: "anthropic",
      provider: "anthropic",
    });
    expect(new Date(dailyStats.byProvider.anthropic.lastUsed).getTime()).toBe(new Date(nowIso).getTime());
    expect(dailyStats.byModel["claude-sonnet-4 (anthropic)"].providerId).toBe("anthropic");
  });
});

describe("UsageStats by-provider wiring and i18n", () => {
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");

  it("wires the dropdown option, columns, grouping, icon fallback, and sort handling", () => {
    const src = read("src/shared/components/UsageStats.js");
    expect(src).toContain('{ value: "provider", label: "Usage by Provider" }');
    expect(src).toContain("const PROVIDER_COLUMNS = [");
    expect(src).toContain('case "provider":');
    expect(src).toContain('storageKey: "usage-stats:expanded-providers"');
    expect(src).toContain('emptyMessage: "No provider usage recorded yet."');
    expect(src).toContain("collectProviderDataMap(");
    expect(src).toContain("ProviderIcon");
    expect(src).toContain("help_outline");
    expect(src).toContain('(keyField === "provider" && sortBy === "provider")');
    expect(src).toContain("providerNodeMap");
  });

  it("ships zh-CN and zh-TW translations for all new literals", () => {
    const keys = [
      "Usage by Provider",
      "Unknown Provider",
      "No provider usage recorded yet.",
    ];
    for (const locale of ["zh-CN", "zh-TW"]) {
      const dict = JSON.parse(read(`public/i18n/literals/${locale}.json`));
      for (const key of keys) {
        expect(dict[key], `${locale}: ${key}`).toBeTruthy();
        expect(dict[key], `${locale}: ${key}`).not.toBe(key);
      }
    }
  });
});
