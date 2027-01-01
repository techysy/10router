import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const balance = "https://api.onerouter.pro/v1/balance";
const catalog = "https://llm.onerouter.pro/v1/models";
const model = "openai/gpt-4o-mini";
const previousDir = process.env.DATA_DIR;
let db;

beforeAll(async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "10router-infron-"));
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
});

afterAll(() => {
  if (previousDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = previousDir;
});

afterEach(() => vi.unstubAllGlobals());

function connect(apiKey) {
  return db.createProviderConnection({ provider: "infron", authType: "apikey", name: "infron", apiKey });
}

describe("Infron", () => {
  it("strips the gateway prefix and keeps the upstream vendor", async () => {
    const { parseModel } = await import("open-sse/services/model.js");
    expect(parseModel("infron/" + model)).toMatchObject({ provider: "infron", model });
  });

  it.each([
    [200, true, null],
    [401, false, "Invalid API key or insufficient permissions"],
    [403, false, "Invalid API key or insufficient permissions"],
    [429, false, "Infron balance check failed (HTTP 429)"],
    [503, false, "Infron balance check failed (HTTP 503)"],
  ])("checks new and saved keys without generating tokens (HTTP %i)", async (status, valid, error) => {
    const apiKey = "test-key-" + status;
    const mock = vi.fn(async () => Response.json(status === 200 ? { credit_balance: 0 } : {}, { status }));
    vi.stubGlobal("fetch", mock);
    const { POST } = await import("@/app/api/providers/validate/route.js");
    const res = await POST(new Request("http://localhost/api/providers/validate", {
      method: "POST",
      body: JSON.stringify({ provider: "infron", apiKey }),
    }));
    expect(await res.json()).toMatchObject({ valid, error });

    const { testSingleConnection } = await import("@/app/api/providers/[id]/test/testUtils.js");
    const conn = await connect(apiKey);
    expect(await testSingleConnection(conn.id)).toMatchObject({ valid, error });
    expect(mock).toHaveBeenCalledTimes(2);
    for (const [url, init] of mock.mock.calls) {
      expect(String(url)).toBe(balance);
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + apiKey);
    }
  });

  it("lists only active chat models without sending the key", async () => {
    const chat = { category_type: "LLM", supported_endpoint_types: ["openai"] };
    const data = [
      { ...chat, id: model, display_name: "GPT-4o Mini" },
      { ...chat, id: "example/old", deprecated: true },
      { ...chat, id: "example/listing", is_display_only: true },
      { ...chat, id: "example/non-chat", supported_endpoint_types: ["openai-response"] },
      { ...chat, id: "example/image", category_type: "Image" },
      { ...chat, id: "" },
      null,
    ];
    const mock = vi.fn(async () => Response.json({ data }));
    vi.stubGlobal("fetch", mock);
    const { GET } = await import("@/app/api/providers/[id]/models/route.js");
    const { id } = await connect("catalog-test");
    const res = await GET(new Request("http://localhost/api/providers/" + id + "/models"), {
      params: Promise.resolve({ id }),
    });
    expect((await res.json()).models).toEqual([{ id: model, name: "GPT-4o Mini" }]);
    expect(mock).toHaveBeenCalledTimes(1);
    const [url, init] = mock.mock.calls[0];
    expect(String(url)).toBe(catalog);
    expect(new Headers(init.headers).has("authorization")).toBe(false);
  });
});
