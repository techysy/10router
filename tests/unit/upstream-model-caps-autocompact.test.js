/**
 * PR #220 follow-up: auto-compaction window resolution for compatible-node
 * custom rows. The custom row is stored under the node UUID (providerAlias),
 * while the request spells the display prefix — the resolver must map
 * prefix → provider id via the connection's providerSpecificData.prefix.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getCustomModels: vi.fn(),
  getCombos: vi.fn(),
  getProviderConnections: vi.fn(),
  getAllModelCaps: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getCustomModels: mocks.getCustomModels,
  getCombos: mocks.getCombos,
  getProviderConnections: mocks.getProviderConnections,
}));
vi.mock("@/lib/modelCapsDb", () => ({ getAllModelCaps: mocks.getAllModelCaps }));
vi.mock("@/sse/utils/logger.js", () => ({
  info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn(),
}));

const { resolveModelWindow, invalidateWindowCache } = await import("@/sse/services/autoCompact.js");

beforeEach(() => {
  vi.clearAllMocks();
  invalidateWindowCache();
  mocks.getCustomModels.mockResolvedValue([]);
  mocks.getCombos.mockResolvedValue([]);
  mocks.getProviderConnections.mockResolvedValue([]);
  mocks.getAllModelCaps.mockResolvedValue({});
});

describe("resolveModelWindow — compatible-node custom rows", () => {
  it("finds a custom row stored under the node UUID from the display prefix", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      { id: "c1", provider: "openai-compatible-chat-node1", providerSpecificData: { prefix: "mynode" } },
    ]);
    mocks.getCustomModels.mockResolvedValue([
      { providerAlias: "openai-compatible-chat-node1", id: "big-ctx", type: "llm", contextWindow: 1048576, maxOutput: 64000 },
    ]);

    const win = await resolveModelWindow("mynode/big-ctx");
    expect(win.contextWindow).toBe(1048576);
    expect(win.maxOutput).toBe(64000);
  });

  it("combo member spelled with the display prefix resolves its custom row caps", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      { id: "c1", provider: "openai-compatible-chat-node1", providerSpecificData: { prefix: "mynode" } },
    ]);
    mocks.getCustomModels.mockResolvedValue([
      { providerAlias: "openai-compatible-chat-node1", id: "small", type: "llm", contextWindow: 50000 },
    ]);
    mocks.getCombos.mockResolvedValue([
      { name: "c", models: ["mynode/small", "openai/gpt-4o"] },
    ]);

    const win = await resolveModelWindow("c");
    expect(win).not.toBeNull();
    expect(win.contextWindow).toBe(50000);
  });

  it("a user pin beats the custom row under either spelling", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      { id: "c1", provider: "openai-compatible-chat-node1", providerSpecificData: { prefix: "mynode" } },
    ]);
    mocks.getCustomModels.mockResolvedValue([
      { providerAlias: "openai-compatible-chat-node1", id: "big-ctx", type: "llm", contextWindow: 1048576 },
    ]);
    mocks.getAllModelCaps.mockResolvedValue({ mynode: { "big-ctx": { contextWindow: 4096 } } });

    const win = await resolveModelWindow("mynode/big-ctx");
    expect(win.contextWindow).toBe(4096);
  });
});
