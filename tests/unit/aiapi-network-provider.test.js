// AI API (aiapi.network): OpenAI-compatible gateway whose /v1/models needs a
// valid key, so listing models proves the credential. Also pins that only text
// models are listed. fetch is mocked throughout; no live call is made.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const MODELS_URL = "https://api.aiapi.network/v1/models";
const originalDataDir = process.env.DATA_DIR;
let db;

beforeAll(async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "10router-aiapi-network-test-"));
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
});

afterAll(() => {
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

afterEach(() => vi.unstubAllGlobals());

function stubFetch(routes) {
  const mock = vi.fn(async (url) => {
    const [body, status] = routes[String(url)] || [{}, 404];
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", mock);
  return mock;
}

const connect = (apiKey) =>
  db.createProviderConnection({ provider: "aiapi-network", authType: "apikey", name: "aiapi-network", apiKey });

describe("aiapi-network provider", () => {
  it("validates keys against /v1/models", async () => {
    const { PROVIDERS } = await import("open-sse/providers/index.js");
    expect(PROVIDERS["aiapi-network"].validateUrl).toBe(MODELS_URL);
  });

  it.each([
    [200, true, null],
    [401, false, "Invalid API key"],
  ])("connection test: %i from /v1/models", async (status, valid, error) => {
    const mock = stubFetch({ [MODELS_URL]: [{ data: [] }, status] });
    const conn = await connect(`aiapi_test_${status}`);
    const { testSingleConnection } = await import("@/app/api/providers/[id]/test/testUtils.js");
    const result = await testSingleConnection(conn.id);
    expect(result.valid).toBe(valid);
    expect(result.error).toBe(error);
    const probe = mock.mock.calls.find(([url]) => String(url) === MODELS_URL);
    expect(probe[1].headers.Authorization).toBe(`Bearer aiapi_test_${status}`);
  });

  it.each([
    [200, true],
    [401, false],
  ])("add-key validation: %i from /v1/models", async (status, valid) => {
    stubFetch({ [MODELS_URL]: [{ data: [] }, status] });
    const { POST } = await import("@/app/api/providers/validate/route.js");
    const res = await POST(
      new Request("http://localhost/api/providers/validate", {
        method: "POST",
        body: JSON.stringify({ provider: "aiapi-network", apiKey: "aiapi_test" }),
      })
    );
    expect((await res.json()).valid).toBe(valid);
  });

  it("model list keeps the text models of /v1/models", async () => {
    stubFetch({
      [MODELS_URL]: [
        {
          data: [
            { id: "deepseek-v4.1-flash", type: "text" },
            { id: "glm-5.3-flash", type: "text" },
            { id: "z-image-turbo", type: "image" },
            { id: "untyped" },
            { id: "null-typed", type: null },
          ],
        },
        200,
      ],
    });
    const conn = await connect("aiapi_test_models");
    const { GET } = await import("@/app/api/providers/[id]/models/route.js");
    const res = await GET(new Request(`http://localhost/api/providers/${conn.id}/models`), {
      params: Promise.resolve({ id: conn.id }),
    });
    const ids = (await res.json()).models.map((m) => m.id);
    expect(ids).toEqual(["deepseek-v4.1-flash", "glm-5.3-flash", "untyped", "null-typed"]);
  });

  it("bare model names never resolve to it", async () => {
    const { getModelInfoCore } = await import("open-sse/services/model.js");
    for (const model of ["deepseek-v4.1-flash", "glm-5.3-flash", "gpt-6.1-terra"]) {
      expect((await getModelInfoCore(model, {})).provider).not.toBe("aiapi-network");
      expect(await getModelInfoCore(`aiapi-network/${model}`, {})).toEqual({ provider: "aiapi-network", model });
    }
  });
});
