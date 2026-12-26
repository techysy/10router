// TrustedRouter: OpenAI-compatible gateway with a public /v1/models. Pins the
// two things that differ from the plain OpenAI-style entries: the key is checked
// against /v1/key, and the fetched catalogue keeps only the chat models.
// fetch is mocked throughout; no live call is made.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const KEY_URL = "https://api.trustedrouter.com/v1/key";
const MODELS_URL = "https://api.trustedrouter.com/v1/models";
const originalDataDir = process.env.DATA_DIR;
let db;

beforeAll(async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "10router-trustedrouter-test-"));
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
  db.createProviderConnection({ provider: "trustedrouter", authType: "apikey", name: "trustedrouter", apiKey });

describe("trustedrouter provider", () => {
  it("sends X-Title on chat requests", async () => {
    const { PROVIDERS } = await import("open-sse/providers/index.js");
    expect(PROVIDERS.trustedrouter.headers).toEqual({ "X-Title": "10Router" });
  });

  it.each([
    [200, true, null],
    [401, false, "Invalid API key"],
  ])("connection test: %i from /v1/key", async (status, valid, error) => {
    // /v1/models answers 200 to everyone, so it must not decide the verdict.
    const mock = stubFetch({ [KEY_URL]: [{}, status], [MODELS_URL]: [{ data: [] }, 200] });
    const conn = await connect(`sk-test-${status}`);
    const { testSingleConnection } = await import("@/app/api/providers/[id]/test/testUtils.js");
    const result = await testSingleConnection(conn.id);
    expect(result.valid).toBe(valid);
    expect(result.error).toBe(error);
    const probe = mock.mock.calls.find(([url]) => String(url) === KEY_URL);
    expect(probe[1].headers.Authorization).toBe(`Bearer sk-test-${status}`);
  });

  it.each([
    [200, true],
    [401, false],
  ])("add-key validation: %i from /v1/key", async (status, valid) => {
    stubFetch({ [KEY_URL]: [{}, status], [MODELS_URL]: [{ data: [] }, 200] });
    const { POST } = await import("@/app/api/providers/validate/route.js");
    const res = await POST(
      new Request("http://localhost/api/providers/validate", {
        method: "POST",
        body: JSON.stringify({ provider: "trustedrouter", apiKey: "sk-test" }),
      })
    );
    expect((await res.json()).valid).toBe(valid);
  });

  it("model list keeps chat models only", async () => {
    stubFetch({
      [MODELS_URL]: [
        {
          data: [
            { id: "deepseek/deepseek-v4-flash", trustedrouter: { supports_chat: true } },
            { id: "openai/text-embedding-3-small", trustedrouter: { supports_chat: false } },
            { id: "vendor/no-metadata" },
          ],
        },
        200,
      ],
    });
    const conn = await connect("sk-test-models");
    const { GET } = await import("@/app/api/providers/[id]/models/route.js");
    const res = await GET(new Request(`http://localhost/api/providers/${conn.id}/models`), {
      params: Promise.resolve({ id: conn.id }),
    });
    const ids = (await res.json()).models.map((m) => m.id);
    expect(ids).toContain("deepseek/deepseek-v4-flash");
    expect(ids).toContain("vendor/no-metadata");
    expect(ids).not.toContain("openai/text-embedding-3-small");
  });
});
