/**
 * 商汤小浣熊 (SenseTime Raccoon) live model catalog.
 *
 * GET /api/web/llm/v2/model_catalog returns categories[].models[] under
 * { code, data } (or the root when data is absent). Rows carry tags, optional
 * context/output limits and the effective billing multiplier; the catalog
 * drives the provider page, combo picker and /v1/models without a registry bump.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const mocks = vi.hoisted(() => ({
  proxyAwareFetch: vi.fn(),
  getProviderConnectionById: vi.fn(),
  getProviderNodeById: vi.fn(),
  nextJson: vi.fn((body, init) => ({ status: init?.status || 200, body })),
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: mocks.proxyAwareFetch }));
vi.mock("next/server", () => ({ NextResponse: { json: mocks.nextJson } }));
vi.mock("@/models", () => ({
  getProviderConnectionById: mocks.getProviderConnectionById,
  getProviderNodeById: mocks.getProviderNodeById,
}));
vi.mock("@/sse/services/tokenRefresh", () => ({
  refreshGoogleToken: vi.fn(),
  refreshCodexToken: vi.fn(),
  updateProviderCredentials: vi.fn(),
}));

import {
  normalizeXiaohuanxiongModels,
  resolveXiaohuanxiongModels,
  invalidateXiaohuanxiongCatalog,
  clearXiaohuanxiongCatalog,
} from "../../open-sse/services/xiaohuanxiongModels.js";

const CATALOG_URL = "https://xiaohuanxiong.com/api/web/llm/v2/model_catalog";

const jsonResponse = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

const catalog = {
  code: 0,
  data: {
    categories: [
      {
        type: "chat",
        models: [
          {
            name: "raccoon-090dd3",
            display_description: "Raccoon 090dd3",
            description: "chat model",
            tags: ["Vision", " REASONING ", "vision"],
            visible: false,
            context_window: 256000,
            max_tokens: 16384,
            billing_effective_multiplier: 0,
            billing_multiplier: 2,
          },
          {
            model_name: "sn-qwen4-max",
            display_description: "Qwen4 Max",
            params: { context_window: 1000000, max_tokens: 65536 },
            billing_effective_multiplier: 0.8,
          },
        ],
      },
      {
        type: "hidden",
        models: [
          { name: "RACCOON-090DD3", display_description: "duplicate" },
          { name: "   ", model_name: "" },
          { name: "sn-glm-5-3", description: "GLM 5.3" },
        ],
      },
    ],
  },
};

describe("normalizeXiaohuanxiongModels", () => {
  it("flattens categories, keeps hidden rows, dedupes by id and maps fields", () => {
    const models = normalizeXiaohuanxiongModels(catalog);
    expect(models.map((m) => m.id)).toEqual(["raccoon-090dd3", "sn-qwen4-max", "sn-glm-5-3"]);

    expect(models[0]).toMatchObject({
      id: "raccoon-090dd3",
      name: "Raccoon 090dd3",
      description: "Raccoon 090dd3",
      contextLength: 256000,
      maxOutputTokens: 16384,
      isVL: true,
      isReasoning: true,
      tags: ["vision", "reasoning"],
      rateMultiplier: 0,
    });
    expect(models[1]).toMatchObject({
      id: "sn-qwen4-max",
      name: "Qwen4 Max",
      contextLength: 1000000,
      maxOutputTokens: 65536,
      isVL: false,
      isReasoning: false,
      rateMultiplier: 0.8,
    });
    expect(models[2]).toMatchObject({
      id: "sn-glm-5-3",
      name: "GLM 5.3",
      description: "GLM 5.3",
      isVL: false,
      isReasoning: false,
      rateMultiplier: null,
    });
  });

  it("falls back to the root when data is absent or null", () => {
    const root = {
      categories: [{ models: [{ model_name: "root-model", description: "Root model", context_window: "64000" }] }],
    };
    expect(normalizeXiaohuanxiongModels(root)).toEqual([
      expect.objectContaining({
        id: "root-model",
        name: "Root model",
        contextLength: 64000,
        maxOutputTokens: undefined,
      }),
    ]);
    expect(normalizeXiaohuanxiongModels({ ...root, data: null })).toHaveLength(1);
  });

  it("prefers top-level limits over params and ignores booleans/non-numeric rates", () => {
    const models = normalizeXiaohuanxiongModels({
      categories: [{
        models: [
          {
            name: "limits",
            context_window: 128000,
            max_tokens: 8192,
            params: { context_window: 999999, max_tokens: 99999 },
            billing_effective_multiplier: true,
            billing_multiplier: "1.5",
          },
          { name: "bad-limits", context_window: 0, params: { context_window: -1, max_tokens: "not-a-number" } },
        ],
      }],
    });
    expect(models[0]).toMatchObject({ contextLength: 128000, maxOutputTokens: 8192, rateMultiplier: 1.5 });
    expect(models[1]).toMatchObject({ contextLength: undefined, maxOutputTokens: undefined, rateMultiplier: null });
  });

  it("truncates the display name to 64 characters and falls back to the id", () => {
    const long = "浣".repeat(80);
    const [truncated, fallback] = normalizeXiaohuanxiongModels({
      categories: [{ models: [{ name: "long", display_description: long }, { name: "bare" }] }],
    });
    expect(Array.from(truncated.name)).toHaveLength(64);
    expect(truncated.description).toBe(long);
    expect(fallback.name).toBe("bare");
    expect(fallback.description).toBe("");
  });

  it("rejects malformed bodies and nonzero numeric codes", () => {
    expect(normalizeXiaohuanxiongModels(null)).toEqual([]);
    expect(normalizeXiaohuanxiongModels([])).toEqual([]);
    expect(normalizeXiaohuanxiongModels({ data: {} })).toEqual([]);
    expect(normalizeXiaohuanxiongModels({ ...catalog, code: 1 })).toEqual([]);
    expect(normalizeXiaohuanxiongModels({ ...catalog, code: "500" })).toEqual([]);
    expect(normalizeXiaohuanxiongModels({ ...catalog, code: "OK" })).toHaveLength(3);
  });
});

describe("resolveXiaohuanxiongModels", () => {
  beforeEach(() => {
    clearXiaohuanxiongCatalog();
    vi.clearAllMocks();
  });

  it("fetches the catalog with the IAM Bearer token and registry fingerprint headers", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(catalog));
    const result = await resolveXiaohuanxiongModels(
      { connectionId: "conn-1", accessToken: "iam-token" },
      { fetchImpl },
    );

    expect(result.models.map((m) => m.id)).toEqual(["raccoon-090dd3", "sn-qwen4-max", "sn-glm-5-3"]);
    expect(result.fetched).toBe(true);
    expect(result.expiresAt).toBeGreaterThan(Date.now());

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(CATALOG_URL);
    expect(init.method).toBe("GET");
    expect(init.headers).toMatchObject({
      Accept: "application/json",
      Authorization: "Bearer iam-token",
      Referer: "https://office.xiaohuanxiong.com/home",
      Origin: "https://office.xiaohuanxiong.com",
      "X-Raccoon-Language": "zh",
    });
    expect(init.headers["User-Agent"]).toContain("Chrome/136");
    expect(init.signal).toBeTruthy();
  });

  it("returns null without fetching when the connection has no token", async () => {
    const fetchImpl = vi.fn();
    expect(await resolveXiaohuanxiongModels({ connectionId: "conn-none" }, { fetchImpl })).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("caches per credential, bypasses with forceRefresh and supports invalidation", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse(catalog))
      .mockResolvedValueOnce(jsonResponse({ categories: [{ models: [{ name: "new-model" }] }] }))
      .mockResolvedValueOnce(jsonResponse(catalog));
    const credentials = { connectionId: "conn-cache", accessToken: "t1" };

    const first = await resolveXiaohuanxiongModels(credentials, { fetchImpl });
    const second = await resolveXiaohuanxiongModels(credentials, { fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);

    const refreshed = await resolveXiaohuanxiongModels(credentials, { fetchImpl, forceRefresh: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(refreshed.models.map((m) => m.id)).toEqual(["new-model"]);

    invalidateXiaohuanxiongCatalog(credentials);
    const afterInvalidate = await resolveXiaohuanxiongModels(credentials, { fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(afterInvalidate.models.map((m) => m.id)).toContain("raccoon-090dd3");
  });

  it("coalesces concurrent in-flight fetches", async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const fetchImpl = vi.fn(async () => {
      await gate;
      return jsonResponse(catalog);
    });
    const credentials = { connectionId: "conn-inflight", accessToken: "t2" };

    const p1 = resolveXiaohuanxiongModels(credentials, { fetchImpl });
    const p2 = resolveXiaohuanxiongModels(credentials, { fetchImpl });
    release();
    const [a, b] = await Promise.all([p1, p2]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
  });

  it("fails closed without caching HTTP errors, empty catalogues, nonzero codes or network errors", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse({}, 401))
      .mockResolvedValueOnce(jsonResponse({ code: 0, data: { categories: [] } }))
      .mockResolvedValueOnce(jsonResponse({ ...catalog, code: 9 }))
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce(jsonResponse(catalog));
    const credentials = { connectionId: "conn-fail", accessToken: "t3" };

    expect(await resolveXiaohuanxiongModels(credentials, { fetchImpl })).toBeNull();
    expect(await resolveXiaohuanxiongModels(credentials, { fetchImpl })).toBeNull();
    expect(await resolveXiaohuanxiongModels(credentials, { fetchImpl })).toBeNull();
    expect(await resolveXiaohuanxiongModels(credentials, { fetchImpl })).toBeNull();
    const ok = await resolveXiaohuanxiongModels(credentials, { fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(5);
    expect(ok.models).toHaveLength(3);
  });
});

describe("GET /api/providers/[id]/models — Xiaohuanxiong live catalog", () => {
  const connection = {
    id: "conn-xhx",
    provider: "xiaohuanxiong",
    accessToken: "iam-token",
    providerSpecificData: {},
  };

  beforeEach(() => {
    clearXiaohuanxiongCatalog();
    vi.clearAllMocks();
    mocks.getProviderNodeById.mockResolvedValue(null);
    mocks.getProviderConnectionById.mockResolvedValue(connection);
  });

  const getModels = async (id = connection.id) => {
    const { GET } = await import("../../src/app/api/providers/[id]/models/route.js");
    return GET(new Request(`http://localhost/api/providers/${id}/models`), {
      params: Promise.resolve({ id }),
    });
  };

  it("returns bare live catalogue ids plus metadata for the dashboard", async () => {
    mocks.proxyAwareFetch.mockResolvedValue(jsonResponse(catalog));
    const res = await getModels();

    expect(res.status).toBe(200);
    expect(res.body.provider).toBe("xiaohuanxiong");
    expect(res.body.connectionId).toBe(connection.id);
    expect(res.body.warning).toBeUndefined();
    expect(res.body.models.map((m) => m.id)).toEqual(["raccoon-090dd3", "sn-qwen4-max", "sn-glm-5-3"]);
    expect(res.body.models[0]).toMatchObject({
      name: "Raccoon 090dd3",
      contextLength: 256000,
      maxOutputTokens: 16384,
      isVL: true,
      isReasoning: true,
      rateMultiplier: 0,
    });

    const [url, init] = mocks.proxyAwareFetch.mock.calls[0];
    expect(url).toBe(CATALOG_URL);
    expect(init.headers.Authorization).toBe("Bearer iam-token");
  });

  it("falls back with a warning when upstream rejects the token", async () => {
    mocks.proxyAwareFetch.mockResolvedValue(jsonResponse({}, 401));
    const res = await getModels();
    expect(res.status).toBe(200);
    expect(res.body.models).toEqual([]);
    expect(res.body.warning).toMatch(/returned no models; falling back to static catalog/);
  });
});

describe("Xiaohuanxiong catalogue wiring (source scan)", () => {
  const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
  const routeSrc = readFileSync(`${repoRoot}src/app/api/providers/[id]/models/route.js`, "utf8");
  const v1Src = readFileSync(`${repoRoot}src/app/api/v1/models/route.js`, "utf8");
  const pageSrc = readFileSync(`${repoRoot}src/app/(dashboard)/dashboard/providers/[id]/page.js`, "utf8");
  const modalSrc = readFileSync(`${repoRoot}src/shared/components/ModelSelectModal.js`, "utf8");

  it("registers the bare-id resolver in the provider models route", () => {
    expect(routeSrc).toMatch(/import \{ resolveXiaohuanxiongModels \}/);
    expect(routeSrc).toMatch(/["']?xiaohuanxiong["']?:\s*\{\s*customResolver:\s*resolveXiaohuanxiongCatalog/);
    const resolverBody = routeSrc.slice(
      routeSrc.indexOf("const resolveXiaohuanxiongCatalog"),
      routeSrc.indexOf("const PROVIDER_MODELS_CONFIG"),
    );
    expect(resolverBody).toContain("id: m.id");
    expect(resolverBody).not.toMatch(/id:\s*`\$\{connection\.provider\}\/\$\{m\.id\}`/);
  });

  it("adds xiaohuanxiong to /v1/models live discovery with capabilities", () => {
    expect(v1Src).toMatch(/xiaohuanxiong:\s*async \(conn\)/);
    expect(v1Src).toMatch(/capabilities\.vision = m\.isVL/);
    expect(v1Src).toMatch(/capabilities\.contextWindow = m\.contextLength/);
  });

  it("wires the provider page, import button and combo picker live catalogue", () => {
    expect(pageSrc).toContain('const isXiaohuanxiong = providerId === "xiaohuanxiong"');
    expect(pageSrc).toContain("!isPhanthyFamily && !isXiaohuanxiong");
    expect(pageSrc).toMatch(/supportsCatalogImport[\s\S]{0,260}isXiaohuanxiong/);
    expect(pageSrc).toMatch(/liveCatalogOnly[\s\S]{0,160}isXiaohuanxiong/);
    expect(pageSrc).toContain('"Fetch Xiaohuanxiong Models"');
    expect(pageSrc).toMatch(/staticModels\.some\(\(official\) => official\.id === cleanModelId\)/);
    expect(modalSrc).toMatch(/LIVE_CATALOG_PROVIDERS\s*=\s*\[[^\]]*"xiaohuanxiong"/);
  });
});
