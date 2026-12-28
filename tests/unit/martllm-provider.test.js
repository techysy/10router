// MartLLM: OpenAI-compatible gateway with a public /v1/models. Pins the one
// thing that differs from the plain OpenAI-style entries: the key is checked
// against /v1/balance (401 without a valid key), not /v1/models. Also pins
// the model-list fetch. fetch is mocked throughout; no live call is made.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const BALANCE_URL = "https://api.martllm.com/v1/balance";
const MODELS_URL = "https://api.martllm.com/v1/models";
const originalDataDir = process.env.DATA_DIR;
let db;

beforeAll(async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "10router-martllm-test-"));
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
  db.createProviderConnection({ provider: "martllm", authType: "apikey", name: "martllm", apiKey });

describe("martllm provider", () => {
  it("validates keys against /v1/balance", async () => {
    const { PROVIDERS } = await import("open-sse/providers/index.js");
    expect(PROVIDERS.martllm.validateUrl).toBe(BALANCE_URL);
  });

  it.each([
    [200, true, null],
    [401, false, "Invalid API key"],
  ])("connection test: %i from /v1/balance", async (status, valid, error) => {
    // /v1/models answers 200 to everyone, so it must not decide the verdict.
    const mock = stubFetch({ [BALANCE_URL]: [{}, status], [MODELS_URL]: [{ data: [] }, 200] });
    const conn = await connect(`mart_test_${status}`);
    const { testSingleConnection } = await import("@/app/api/providers/[id]/test/testUtils.js");
    const result = await testSingleConnection(conn.id);
    expect(result.valid).toBe(valid);
    expect(result.error).toBe(error);
    const probe = mock.mock.calls.find(([url]) => String(url) === BALANCE_URL);
    expect(probe[1].headers.Authorization).toBe(`Bearer mart_test_${status}`);
  });

  it.each([
    [200, true],
    [401, false],
  ])("add-key validation: %i from /v1/balance", async (status, valid) => {
    stubFetch({ [BALANCE_URL]: [{}, status], [MODELS_URL]: [{ data: [] }, 200] });
    const { POST } = await import("@/app/api/providers/validate/route.js");
    const res = await POST(
      new Request("http://localhost/api/providers/validate", {
        method: "POST",
        body: JSON.stringify({ provider: "martllm", apiKey: "mart_test" }),
      })
    );
    expect((await res.json()).valid).toBe(valid);
  });

  it("model list comes from /v1/models", async () => {
    stubFetch({
      [MODELS_URL]: [{ data: [{ id: "deepseek/deepseek-v4.1-flash" }, { id: "z-ai/glm-5.3" }] }, 200],
    });
    const conn = await connect("mart_test_models");
    const { GET } = await import("@/app/api/providers/[id]/models/route.js");
    const res = await GET(new Request(`http://localhost/api/providers/${conn.id}/models`), {
      params: Promise.resolve({ id: conn.id }),
    });
    const ids = (await res.json()).models.map((m) => m.id);
    expect(ids).toEqual(expect.arrayContaining(["deepseek/deepseek-v4.1-flash", "z-ai/glm-5.3"]));
  });
});
