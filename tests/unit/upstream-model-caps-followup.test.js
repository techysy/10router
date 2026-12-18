/**
 * PR #220 follow-up regressions (2026-12-17):
 *  1. a failed caps save keeps the editor open (handleSaveModelCaps → false);
 *  2. an upstream /models-emitted window reaches /v1/models for a compatible
 *     node instead of being dropped by the 200K catalogue floor;
 *  3. a combo member that is a compatible-node custom row resolves its stored
 *     caps even though the row is keyed by node UUID and the member spells
 *     the display prefix;
 *  4. node prefix rename / node delete clear the prefix-keyed modelCaps pins
 *     so no stale override survives to a reused prefix.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getProviderNodes: vi.fn(),
  getCombos: vi.fn(),
  getCustomModels: vi.fn(),
  getModelAliases: vi.fn(),
  getDisabledModels: vi.fn(),
  getSettings: vi.fn(),
  getAllModelCaps: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  getProviderNodes: mocks.getProviderNodes,
  getCombos: mocks.getCombos,
  getCustomModels: mocks.getCustomModels,
  getModelAliases: mocks.getModelAliases,
  getSettings: mocks.getSettings,
}));
vi.mock("@/lib/modelCapsDb", () => ({ getAllModelCaps: mocks.getAllModelCaps }));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: mocks.getDisabledModels }));

const LLM = "llm";
const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");

const abs = (rel) => fileURLToPath(new URL(`../../${rel}`, import.meta.url));
const read = (rel) => readFileSync(abs(rel), "utf8");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getProviderConnections.mockResolvedValue([]);
  mocks.getProviderNodes.mockResolvedValue([]);
  mocks.getCombos.mockResolvedValue([]);
  mocks.getCustomModels.mockResolvedValue([]);
  mocks.getModelAliases.mockResolvedValue({});
  mocks.getDisabledModels.mockResolvedValue({});
  mocks.getAllModelCaps.mockResolvedValue({});
  mocks.getSettings.mockResolvedValue({});
});

describe("fix 1 — failed caps save keeps the editor open", () => {
  const rowSrc = read("src/app/(dashboard)/dashboard/providers/[id]/ModelRow.js");
  const pageSrc = read("src/app/(dashboard)/dashboard/providers/[id]/page.js");

  it("CapsEditor only closes when onSave did not report failure", () => {
    expect(rowSrc).toContain("if (ok !== false) setOpen(false)");
  });

  it("handleSaveModelCaps resolves false on failure, true on success", () => {
    const fn = pageSrc.slice(pageSrc.indexOf("const handleSaveModelCaps"), pageSrc.indexOf("const handleDeleteCustomModel"));
    expect(fn).toContain("return false;");
    expect(fn).toContain("return true;");
  });
});

describe("fix 2 — upstream-reported window reaches /v1/models on the dynamic path", () => {
  it("publishes the upstream window instead of the 200K floor", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      {
        id: "conn-1",
        provider: "openai-compatible-chat-node1",
        isActive: true,
        apiKey: "sk-test",
        providerSpecificData: { baseUrl: "https://upstream.example/v1", prefix: "mynode" },
      },
    ]);
    // Dynamic discovery fetch: /v1/models has no static PROVIDER_MODELS for a
    // compatible node, so buildModelsList calls fetchCompatibleModels(conn).
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({ data: [{ id: "big-ctx", context_length: 4194304, max_output_tokens: 32000 }] }),
    })));
    try {
      const models = await buildModelsList([LLM]);
      const entry = models.find((m) => m.id === "mynode/big-ctx");
      expect(entry).toBeDefined();
      expect(entry.context_length).toBe(4194304);
      expect(entry.context_window).toBe(4194304);
      expect(entry.max_completion_tokens).toBe(32000);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a manual pin still beats the upstream-reported number", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      {
        id: "conn-1",
        provider: "openai-compatible-chat-node1",
        isActive: true,
        apiKey: "sk-test",
        providerSpecificData: { baseUrl: "https://upstream.example/v1", prefix: "mynode" },
      },
    ]);
    mocks.getAllModelCaps.mockResolvedValue({ mynode: { "big-ctx": { contextWindow: 777000 } } });
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({ data: [{ id: "big-ctx", context_length: 4194304 }] }),
    })));
    try {
      const models = await buildModelsList([LLM]);
      const entry = models.find((m) => m.id === "mynode/big-ctx");
      expect(entry).toBeDefined();
      expect(entry.context_window).toBe(777000);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("fix 3 — combo member keyed by node UUID resolves custom-row caps", () => {
  it("prefix-spelled member finds the custom row stored under the node id", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      {
        id: "conn-1",
        provider: "openai-compatible-chat-node1",
        isActive: true,
        apiKey: "sk-test",
        providerSpecificData: { baseUrl: "https://upstream.example/v1", prefix: "mynode", enabledModels: ["big-ctx"] },
      },
    ]);
    // Custom row is stored under the node UUID (the storage alias), not the
    // display prefix that combo members spell.
    mocks.getCustomModels.mockResolvedValue([
      { providerAlias: "openai-compatible-chat-node1", id: "big-ctx", type: "llm", contextWindow: 1048576 },
    ]);
    mocks.getCombos.mockResolvedValue([
      { name: "my-combo", models: ["mynode/big-ctx", "codebuddy-cn/kimi-k2.8-preview"] },
    ]);
    const models = await buildModelsList([LLM]);
    const combo = models.find((m) => m.id === "my-combo");
    expect(combo).toBeDefined();
    // 1,048,576 (custom row) vs 256,000 (kimi) → min = 256000.
    expect(combo.context_window).toBe(256000);
  });
});

describe("fix 4 — node rename / delete clear prefix-keyed modelCaps pins", () => {
  const routeSrc = read("src/app/api/provider-nodes/[id]/route.js");

  it("rename moves pins from the old prefix to the new one", () => {
    expect(routeSrc).toContain("getModelCapsForProvider(node.prefix)");
    expect(routeSrc).toContain("setModelCaps(normalizedPrefix, modelId, caps)");
    expect(routeSrc).toContain("setModelCaps(node.prefix, modelId, { contextWindow: null, maxOutput: null })");
  });

  it("delete clears pins under the node prefix and node id", () => {
    expect(routeSrc).toContain("clearModelCaps(node.prefix)");
    expect(routeSrc).toContain("clearModelCaps(id)");
  });
});
