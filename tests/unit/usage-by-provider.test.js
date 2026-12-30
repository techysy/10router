import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import {
  UNKNOWN_PROVIDER_KEY,
  UNKNOWN_PROVIDER_LABEL,
  CUSTOM_PROVIDER_GROUP_KEY,
  CUSTOM_PROVIDER_GROUP_LABEL,
  CUSTOM_PROVIDER_BADGE,
  CUSTOM_COMPATIBLE_PREFIXES,
  EXTERNAL_APP_BADGE,
  EXTERNAL_APP_PROVIDERS,
  matchCustomCompatibleProvider,
  matchExternalAppProvider,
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
      iconProviderId: "anthropic",
      label: "Anthropic",
      isUnknown: false,
      isKnown: true,
      isCompatible: false,
      isCustomCompatibleGroup: false,
      compatibleProtocol: null,
      isExternalApp: false,
      externalAppKey: null,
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

  it("resolves external app import families (including delisted zcode-free / zcode-cn) without shadowing built-ins or compatible nodes", () => {
    const fullProviderMap = {
      ...providerMap,
      qwenwork: { id: "qwenwork", name: "QwenWork", color: "#FF6A00", textIcon: "QW" },
      "qwenwork-cn": { id: "qwenwork-cn", name: "QwenWork CN", color: "#E11D48", textIcon: "QW" },
      opencode: { id: "opencode", name: "OpenCode Free", color: "#E87040", textIcon: "OC" },
      "opencode-go": { id: "opencode-go", name: "OpenCode Go", color: "#111827", textIcon: "OG" },
      "opencode-zen": { id: "opencode-zen", name: "OpenCode Zen", color: "#111827", textIcon: "OZ" },
      "mimo-desktop": { id: "mimo-desktop", name: "MiMo Desktop", color: "#FF6900", textIcon: "XMD" },
      "mimo-free": { id: "mimo-free", name: "MiMo Code Free", color: "#FF6600", textIcon: "MM" },
      autoclaw: { id: "autoclaw", name: "AutoClaw", color: "#18181B", textIcon: "AC" },
      "autoclaw-cn": { id: "autoclaw-cn", name: "AutoClaw CN", color: "#1D4ED8", textIcon: "AC" },
      lobsterai: { id: "lobsterai", name: "LobsterAI", color: "#F26522", textIcon: "LA" },
    };
    const extendedNodeMap = {
      ...nodeMap,
      "zcode-custom-node": { name: "Custom ZCode Relay", website: "https://z.example.com" },
    };

    // Screenshot entries
    expect(resolveProviderMeta({ providerId: "mirasim-antigravity", providerMap: fullProviderMap, nodeMap: extendedNodeMap })).toMatchObject({
      groupKey: "external:mirasim",
      providerId: "mirasim-antigravity",
      iconProviderId: "mirasim",
      label: "Mira",
      isKnown: true,
      isExternalApp: true,
      externalAppKey: "mirasim",
    });
    for (const legacyId of ["mirasim", "Mirasim-anthropic"]) {
      expect(resolveProviderMeta({ providerId: legacyId, providerMap: fullProviderMap, nodeMap: extendedNodeMap })).toMatchObject({
        groupKey: "external:mirasim",
        providerId: legacyId,
        iconProviderId: "mirasim",
        label: "Mira",
        isKnown: true,
        isExternalApp: true,
        externalAppKey: "mirasim",
      });
    }
    expect(resolveProviderMeta({ providerId: "zcode-zai-start-plan", providerMap: fullProviderMap, nodeMap: extendedNodeMap })).toMatchObject({
      groupKey: "external:zcode",
      providerId: "zcode-zai-start-plan",
      iconProviderId: "zcode",
      label: "ZCode",
      isKnown: true,
      isExternalApp: true,
      externalAppKey: "zcode",
    });
    expect(resolveProviderMeta({ providerId: "zcode-bigmodel-start-plan", providerMap: fullProviderMap, nodeMap: extendedNodeMap })).toMatchObject({
      groupKey: "external:zcode",
      providerId: "zcode-bigmodel-start-plan",
      iconProviderId: "zcode",
      label: "ZCode",
      isKnown: true,
      isExternalApp: true,
      externalAppKey: "zcode",
    });
    expect(resolveProviderMeta({ providerId: "qwenwork-cn-openai-compatible", providerMap: fullProviderMap, nodeMap: extendedNodeMap })).toMatchObject({
      groupKey: "external:qwenwork-cn",
      providerId: "qwenwork-cn-openai-compatible",
      iconProviderId: "qwenwork-cn",
      label: "QwenWork CN",
      isKnown: true,
      isExternalApp: true,
      externalAppKey: "qwenwork-cn",
    });

    // Delisted ZCode providers fold into the zcode family
    for (const delisted of ["zcode-free", "zcode-cn", "zcode"]) {
      expect(resolveProviderMeta({ providerId: delisted, providerMap: fullProviderMap, nodeMap: extendedNodeMap })).toMatchObject({
        groupKey: "external:zcode",
        providerId: delisted,
        iconProviderId: "zcode",
        label: "ZCode",
        isExternalApp: true,
        externalAppKey: "zcode",
      });
    }

    // Other supported external import sources (plus case-insensitive matching)
    expect(resolveProviderMeta({ providerId: "qwenwork-openai-compatible", providerMap: fullProviderMap, nodeMap: extendedNodeMap })).toMatchObject({
      groupKey: "external:qwenwork",
      iconProviderId: "qwenwork",
      label: "QwenWork",
      isExternalApp: true,
    });
    expect(resolveProviderMeta({ providerId: "opencode-anthropic", providerMap: fullProviderMap, nodeMap: extendedNodeMap })).toMatchObject({
      groupKey: "external:opencode",
      iconProviderId: "opencode",
      label: "OpenCode",
      isExternalApp: true,
    });
    expect(resolveProviderMeta({ providerId: "mimo-mimo", providerMap: fullProviderMap, nodeMap: extendedNodeMap })).toMatchObject({
      groupKey: "external:mimo",
      iconProviderId: "mimo-desktop",
      label: "MiMo Desktop",
      isExternalApp: true,
    });
    expect(resolveProviderMeta({ providerId: "catpaw-catx", providerMap: fullProviderMap, nodeMap: extendedNodeMap })).toMatchObject({
      groupKey: "external:catpaw",
      iconProviderId: "catpaw",
      label: "CatPaw",
      isExternalApp: true,
    });
    expect(resolveProviderMeta({ providerId: "autoclaw-cn-glm", providerMap: fullProviderMap, nodeMap: extendedNodeMap })).toMatchObject({
      groupKey: "external:autoclaw-cn",
      iconProviderId: "autoclaw-cn",
      label: "AutoClaw CN",
      isExternalApp: true,
    });
    expect(resolveProviderMeta({ providerId: "autoclaw-glm", providerMap: fullProviderMap, nodeMap: extendedNodeMap })).toMatchObject({
      groupKey: "external:autoclaw",
      iconProviderId: "autoclaw",
      label: "AutoClaw",
      isExternalApp: true,
    });
    expect(resolveProviderMeta({ providerId: "lobsterai-personal", providerMap: fullProviderMap, nodeMap: extendedNodeMap })).toMatchObject({
      groupKey: "external:lobsterai",
      providerId: "lobsterai-personal",
      iconProviderId: "lobsterai",
      label: "LobsterAI",
      isKnown: true,
      isExternalApp: true,
      externalAppKey: "lobsterai",
      color: "#F26522",
      textIcon: "LA",
    });
    expect(resolveProviderMeta({ providerId: "lobsterai-enterprise", providerMap: fullProviderMap, nodeMap: extendedNodeMap })).toMatchObject({
      groupKey: "external:lobsterai",
      providerId: "lobsterai-enterprise",
      iconProviderId: "lobsterai",
      label: "LobsterAI",
      isKnown: true,
      isExternalApp: true,
      externalAppKey: "lobsterai",
      color: "#F26522",
      textIcon: "LA",
    });
    expect(matchExternalAppProvider("Mirasim-antigravity")?.key).toBe("mirasim");
    expect(matchExternalAppProvider("ZCode-zai-start-plan")?.key).toBe("zcode");
    expect(matchExternalAppProvider("LobsterAI-personal")?.key).toBe("lobsterai");

    // Built-ins sharing prefixes must stay non-external built-in groups
    for (const builtinId of ["qwenwork", "qwenwork-cn", "opencode", "opencode-go", "opencode-zen", "mimo-desktop", "mimo-free", "autoclaw", "autoclaw-cn", "lobsterai"]) {
      const meta = resolveProviderMeta({ providerId: builtinId, providerMap: fullProviderMap, nodeMap: extendedNodeMap });
      expect(meta.groupKey, builtinId).toBe(builtinId);
      expect(meta.isExternalApp, builtinId).toBe(false);
    }

    // Custom compatible node wins over external prefix rule
    expect(resolveProviderMeta({ providerId: "zcode-custom-node", providerMap: fullProviderMap, nodeMap: extendedNodeMap })).toMatchObject({
      groupKey: "zcode-custom-node",
      label: "Custom ZCode Relay",
      isCompatible: true,
      isExternalApp: false,
    });

    // Every external app icon asset exists under public/providers
    for (const app of EXTERNAL_APP_PROVIDERS) {
      const iconPath = path.join(repoRoot, "public/providers", `${app.iconProviderId}.png`);
      expect(fs.existsSync(iconPath), `missing icon: ${iconPath}`).toBe(true);
    }
    expect(EXTERNAL_APP_BADGE.label).toBe("External App");
  });

  it("preserves uncovered sibling provider ids from byProvider inside the same external app group", () => {
    const byModel = {
      "glm-5.3 (zcode-zai-start-plan)": {
        rawModel: "glm-5.3",
        modelDisplay: "GLM-5.3",
        provider: "zcode-zai-start-plan",
        providerId: "zcode-zai-start-plan",
        requests: 431,
        promptTokens: 1000,
        completionTokens: 500,
        cachedTokens: 0,
        cost: 0,
      },
    };
    const byProvider = {
      "zcode-zai-start-plan": { requests: 431, promptTokens: 1000, completionTokens: 500, cachedTokens: 0, cost: 0, providerId: "zcode-zai-start-plan" },
      "zcode-bigmodel-start-plan": { requests: 440, promptTokens: 2000, completionTokens: 800, cachedTokens: 0, cost: 0, providerId: "zcode-bigmodel-start-plan" },
      "zcode-free": { requests: 12, promptTokens: 300, completionTokens: 100, cachedTokens: 0, cost: 0, providerId: "zcode-free" },
    };

    const merged = collectProviderDataMap(byModel, byProvider, providerMap, nodeMap);
    expect(Object.keys(merged).sort()).toEqual([
      "glm-5.3 (zcode-zai-start-plan)",
      "provider:zcode-bigmodel-start-plan",
      "provider:zcode-free",
    ]);
    expect(merged["glm-5.3 (zcode-zai-start-plan)"].providerGroupKey).toBe("external:zcode");
    expect(merged["provider:zcode-bigmodel-start-plan"]).toMatchObject({
      requests: 440,
      providerId: "zcode-bigmodel-start-plan",
      providerGroupKey: "external:zcode",
      provider: "zcode-bigmodel-start-plan",
      isSummaryOnly: true,
    });
    expect(merged["provider:zcode-free"]).toMatchObject({
      requests: 12,
      providerId: "zcode-free",
      providerGroupKey: "external:zcode",
      provider: "zcode-free",
      isSummaryOnly: true,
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

  it("covers all custom compatible node prefixes defined in providers.js", () => {
    const providersSrc = fs.readFileSync(path.join(repoRoot, "src/shared/constants/providers.js"), "utf8");
    const prefixMatches = [...providersSrc.matchAll(/export const (?:OPENAI_COMPATIBLE|ANTHROPIC_COMPATIBLE|CUSTOM_EMBEDDING)_PREFIX = "([^"]+)";/g)];
    expect(prefixMatches.length).toBeGreaterThanOrEqual(3);
    const covered = new Set(CUSTOM_COMPATIBLE_PREFIXES.map((entry) => entry.prefix));
    for (const [, prefix] of prefixMatches) {
      expect(covered.has(prefix), `missing prefix in CUSTOM_COMPATIBLE_PREFIXES: ${prefix}`).toBe(true);
    }
    expect(matchCustomCompatibleProvider("anthropic-compatible-26da6bea-33c8-4ee7-81ea-6a5edac46e33")).toEqual({
      prefix: "anthropic-compatible-",
      protocolLabel: "Anthropic Compatible",
    });
    expect(matchCustomCompatibleProvider("openai-compatible-chat-ebe75834-679f-4faa-938f-2265c438b6bd")).toEqual({
      prefix: "openai-compatible-chat-",
      protocolLabel: "OpenAI Chat Compatible",
    });
    expect(matchCustomCompatibleProvider("openai-compatible-responses-11111111-2222-3333-4444-555555555555")).toEqual({
      prefix: "openai-compatible-responses-",
      protocolLabel: "OpenAI Responses Compatible",
    });
    expect(matchCustomCompatibleProvider("custom-embedding-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")).toEqual({
      prefix: "custom-embedding-",
      protocolLabel: "Custom Embedding",
    });
    expect(matchCustomCompatibleProvider("OPENAI-COMPATIBLE-CHAT-UPPER")).toEqual({
      prefix: "openai-compatible-chat-",
      protocolLabel: "OpenAI Chat Compatible",
    });
    expect(matchCustomCompatibleProvider("qwenwork-cn-openai-compatible")).toBeNull();
    expect(matchCustomCompatibleProvider("anthropic")).toBeNull();
  });

  it("aggregates unresolved custom compatible nodes into one group while keeping named nodes separate", () => {
    const anthropicOrphan = "anthropic-compatible-26da6bea-33c8-4ee7-81ea-6a5edac46e33";
    const openaiChatOrphan = "openai-compatible-chat-ebe75834-679f-4faa-938f-2265c438b6bd";
    const openaiRespOrphan = "openai-compatible-responses-11111111-2222-3333-4444-555555555555";
    const embeddingOrphan = "custom-embedding-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const liveCaseDriftId = "openai-compatible-chat-live-upper";
    const serverNamedOnlyId = "anthropic-compatible-server-named";

    const extendedNodeMap = {
      ...nodeMap,
      "openai-compatible-chat-LIVE-UPPER": { name: "Case Drift Relay", website: "https://drift.example.com" },
    };

    // Unresolved custom compatible nodes fold into the shared group with protocol preserved
    for (const [id, expectedProtocol] of [
      [anthropicOrphan, "Anthropic Compatible"],
      [openaiChatOrphan, "OpenAI Chat Compatible"],
      [openaiRespOrphan, "OpenAI Responses Compatible"],
      [embeddingOrphan, "Custom Embedding"],
    ]) {
      expect(resolveProviderMeta({ providerId: id, providerLabel: id, providerMap, nodeMap: extendedNodeMap })).toEqual({
        groupKey: CUSTOM_PROVIDER_GROUP_KEY,
        providerId: id,
        iconProviderId: "",
        label: CUSTOM_PROVIDER_GROUP_LABEL,
        isUnknown: false,
        isKnown: false,
        isCompatible: true,
        isCustomCompatibleGroup: true,
        compatibleProtocol: expectedProtocol,
        isExternalApp: false,
        externalAppKey: null,
        isUnrecognized: false,
        color: "#6b7280",
        textIcon: "CP",
        faviconSrc: null,
      });
    }

    // Named nodes in nodeMap stay independent (including case-insensitive matches)
    expect(resolveProviderMeta({
      providerId: liveCaseDriftId,
      providerLabel: liveCaseDriftId,
      providerMap,
      nodeMap: extendedNodeMap,
    })).toMatchObject({
      groupKey: liveCaseDriftId,
      label: "Case Drift Relay",
      isCompatible: true,
      isCustomCompatibleGroup: false,
      compatibleProtocol: "OpenAI Chat Compatible",
      faviconSrc: "https://drift.example.com/favicon.ico",
    });

    // If nodeMap hasn't loaded yet but backend already resolved a display name, keep it standalone
    expect(resolveProviderMeta({
      providerId: serverNamedOnlyId,
      providerLabel: "Live Relay Name",
      providerMap,
      nodeMap: extendedNodeMap,
    })).toMatchObject({
      groupKey: serverNamedOnlyId,
      label: "Live Relay Name",
      isCompatible: true,
      isCustomCompatibleGroup: false,
      compatibleProtocol: "Anthropic Compatible",
      isKnown: true,
    });

    // Collect merged map with multiple unresolved compatible nodes + byProvider-only sibling + live node + built-in + external + unknown
    const byModel = {
      [`claude-sonnet-4 (${anthropicOrphan})`]: {
        rawModel: "claude-sonnet-4",
        modelDisplay: "Claude Sonnet 4",
        provider: anthropicOrphan,
        providerId: anthropicOrphan,
        requests: 5,
        promptTokens: 500,
        completionTokens: 250,
        cachedTokens: 50,
        cost: 0.25,
      },
      [`gpt-5 (${openaiChatOrphan})`]: {
        rawModel: "gpt-5",
        modelDisplay: "GPT-5",
        provider: openaiChatOrphan,
        providerId: openaiChatOrphan,
        requests: 1,
        promptTokens: 100,
        completionTokens: 40,
        cachedTokens: 0,
        cost: 0.05,
      },
      [`gpt-5-resp (${openaiRespOrphan})`]: {
        rawModel: "gpt-5-resp",
        modelDisplay: "GPT-5 Resp",
        provider: openaiRespOrphan,
        providerId: openaiRespOrphan,
        requests: 2,
        promptTokens: 200,
        completionTokens: 80,
        cachedTokens: 10,
        cost: 0.1,
      },
      [`live-model (openai-compatible-custom)`]: {
        rawModel: "live-model",
        modelDisplay: "Live Model",
        provider: "My Relay",
        providerId: "openai-compatible-custom",
        requests: 4,
        promptTokens: 400,
        completionTokens: 100,
        cachedTokens: 0,
        cost: 0.2,
      },
      "claude-sonnet-4 (anthropic)": {
        rawModel: "claude-sonnet-4",
        modelDisplay: "Claude Sonnet 4",
        provider: "anthropic",
        providerId: "anthropic",
        requests: 3,
        promptTokens: 300,
        completionTokens: 150,
        cachedTokens: 0,
        cost: 0.15,
      },
      "qwen3 (qwenwork-cn-openai-compatible)": {
        rawModel: "qwen3",
        modelDisplay: "Qwen 3",
        provider: "qwenwork-cn-openai-compatible",
        providerId: "qwenwork-cn-openai-compatible",
        requests: 6,
        promptTokens: 600,
        completionTokens: 200,
        cachedTokens: 0,
        cost: 0,
      },
      "mystery-model": {
        rawModel: "mystery-model",
        modelDisplay: "mystery-model",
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
      [anthropicOrphan]: { requests: 5, promptTokens: 500, completionTokens: 250, cachedTokens: 50, cost: 0.25, providerId: anthropicOrphan },
      [openaiChatOrphan]: { requests: 1, promptTokens: 100, completionTokens: 40, cachedTokens: 0, cost: 0.05, providerId: openaiChatOrphan },
      [openaiRespOrphan]: { requests: 2, promptTokens: 200, completionTokens: 80, cachedTokens: 10, cost: 0.1, providerId: openaiRespOrphan },
      [embeddingOrphan]: { requests: 3, promptTokens: 300, completionTokens: 0, cachedTokens: 0, cost: 0.03, providerId: embeddingOrphan },
    };

    const merged = collectProviderDataMap(byModel, byProvider, providerMap, extendedNodeMap);
    const customGroupItems = Object.values(merged).filter((item) => item.providerGroupKey === CUSTOM_PROVIDER_GROUP_KEY);
    expect(customGroupItems).toHaveLength(4);
    expect(customGroupItems.reduce((sum, item) => sum + item.requests, 0)).toBe(11);
    expect(customGroupItems.reduce((sum, item) => sum + item.promptTokens, 0)).toBe(1100);
    expect(customGroupItems.reduce((sum, item) => sum + item.completionTokens, 0)).toBe(370);
    expect(customGroupItems.reduce((sum, item) => sum + item.cachedTokens, 0)).toBe(60);
    expect(customGroupItems.reduce((sum, item) => sum + item.cost, 0)).toBeCloseTo(0.43, 6);
    expect(merged[`provider:${embeddingOrphan}`]).toMatchObject({
      isSummaryOnly: true,
      providerGroupKey: CUSTOM_PROVIDER_GROUP_KEY,
      providerMeta: { compatibleProtocol: "Custom Embedding" },
    });

    // Existing named node, built-in, external app (T-494), and unknown remain separate
    expect(merged["live-model (openai-compatible-custom)"].providerGroupKey).toBe("openai-compatible-custom");
    expect(merged["claude-sonnet-4 (anthropic)"].providerGroupKey).toBe("anthropic");
    expect(merged["qwen3 (qwenwork-cn-openai-compatible)"].providerGroupKey).toBe("external:qwenwork-cn");
    expect(merged["mystery-model"].providerGroupKey).toBe(UNKNOWN_PROVIDER_KEY);
    expect(CUSTOM_PROVIDER_BADGE.label).toBe("Removed / Unnamed");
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
    expect(src).toContain("CUSTOM_PROVIDER_BADGE");
    expect(src).toContain("EXTERNAL_APP_BADGE");
    expect(src).toContain("meta.iconProviderId || meta.providerId");
    expect(src).toContain("meta.isExternalApp");
    expect(src).toContain("meta.isCustomCompatibleGroup");
    expect(src).toContain("meta.compatibleProtocol");
    expect(src).toContain("distinctProviderIds");
    expect(src).toContain("ProviderIcon");
    expect(src).toContain("help_outline");
    expect(src).toContain("hub");
    expect(src).toContain('(keyField === "provider" && sortBy === "provider")');
    expect(src).toContain('fetch("/api/provider-nodes", { cache: "no-store" })');
    expect(src).toContain("providerNodeMap");
  });

  it("ships zh-CN and zh-TW translations for all new literals", () => {
    const keys = [
      "Usage by Provider",
      "Unknown Provider",
      "No provider usage recorded yet.",
      "External App",
      "Custom Providers",
      "Removed / Unnamed",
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
