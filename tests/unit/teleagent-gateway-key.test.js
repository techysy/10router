import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  gatewayKeyFromAsarText,
  gatewayKeyFromJsoncConfig,
  maskTeleagentGatewayKey,
  parseTeleagentJsonc,
  readTeleagentGatewayKeyFromClient,
} from "@/sse/services/teleagentGatewayKey.js";
import { resolveTeleagentGatewayApiKey } from "open-sse/config/teleagentConfig.js";

let tempHome;

beforeAll(() => {
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "10router-teleagent-gateway-"));
});

afterAll(() => {
  if (tempHome) { try { fs.rmSync(tempHome, { recursive: true, force: true }); } catch {} }
});

describe("JSONC config", () => {
  it("parses comments/trailing commas and reads provider.NewApi.options.apiKey", () => {
    const config = parseTeleagentJsonc(`{
      // comment
      "provider": { "NewApi": { "options": { "apiKey": "gateway-key-123456" } } },
    }`);
    expect(gatewayKeyFromJsoncConfig(config)).toBe("gateway-key-123456");
  });

  it("returns empty for missing/malformed config", () => {
    expect(gatewayKeyFromJsoncConfig({})).toBe("");
    expect(parseTeleagentJsonc("{ broken")).toBeNull();
  });
});

describe("app.asar anchor", () => {
  it("finds apiKey after the new-api anchor", () => {
    const text = `...{ id: "new-api", options: { apiKey: "asar-gateway-key-999" } }...`;
    expect(gatewayKeyFromAsarText(text)).toBe("asar-gateway-key-999");
  });

  it("does not return keys from unrelated providers", () => {
    expect(gatewayKeyFromAsarText(`{ id: "other", apiKey: "should-not-match" }`)).toBe("");
  });
});

describe("readTeleagentGatewayKeyFromClient", () => {
  it("reads users/<scope>/TeleAgent.jsonc first", () => {
    const file = path.join(tempHome, ".config", "TeleAgent", "users", "scope-1", "TeleAgent.jsonc");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ provider: { NewApi: { options: { apiKey: "jsonc-key-123456" } } } }));
    const found = readTeleagentGatewayKeyFromClient({
      platform: "linux",
      home: tempHome,
      env: {},
    });
    expect(found).toMatchObject({ key: "jsonc-key-123456", source: file });
  });

  it("falls back to app.asar and otherwise returns empty", () => {
    const home = path.join(tempHome, "asar-home");
    const file = path.join(home, ".config", "TeleAgent", "resources", "app.asar");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `const p={id: "new-api",options:{apiKey:"asar-key-abcdef"}};`);
    expect(readTeleagentGatewayKeyFromClient({ platform: "linux", home, env: {} }).key).toBe("asar-key-abcdef");
    expect(readTeleagentGatewayKeyFromClient({ platform: "linux", home: path.join(tempHome, "empty"), env: {} }).key).toBe("");
  });
});

describe("resolveTeleagentGatewayApiKey", () => {
  it("prefers the connection value over the environment", () => {
    const credentials = { providerSpecificData: { gatewayApiKey: "from-connection" } };
    expect(resolveTeleagentGatewayApiKey({ TELEAGENT_GATEWAY_API_KEY: "from-env" }, credentials)).toBe("from-connection");
    expect(resolveTeleagentGatewayApiKey({ TELEAGENT_GATEWAY_API_KEY: "from-env" }, {})).toBe("from-env");
    expect(resolveTeleagentGatewayApiKey({}, {})).toBe("");
  });
});

describe("maskTeleagentGatewayKey", () => {
  it("never returns the full key", () => {
    expect(maskTeleagentGatewayKey("1234567890abcdef")).toBe("1234****cdef");
    expect(maskTeleagentGatewayKey("short")).toBe("****");
    expect(maskTeleagentGatewayKey("")).toBe("");
  });
});

describe("gateway key persistence", () => {
  const originalDataDir = process.env.DATA_DIR;
  let tempDir;
  let save;
  let getById;
  let routePost;
  let routeGet;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-teleagent-gateway-db-"));
    process.env.DATA_DIR = tempDir;
    vi.resetModules();
    const db = await import("@/lib/db/index.js");
    await db.initDb();
    const repo = await import("@/lib/db/repos/connectionsRepo.js");
    getById = (id) => repo.getProviderConnectionById(id);
    ({ saveTeleagentGatewayKey: save } = await import("@/sse/services/teleagentGatewayKey.js"));
    ({ POST: routePost, GET: routeGet } = await import("@/app/api/oauth/teleagent/gateway-key/route.js"));
  });

  afterAll(() => {
    if (tempDir) { try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {} }
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
  });

  it("saves into providerSpecificData without touching the credential outlet", async () => {
    const repo = await import("@/lib/db/repos/connectionsRepo.js");
    const conn = await repo.createProviderConnection({
      provider: "teleagent",
      authType: "cookie",
      name: "gateway-test",
      accessToken: "a.b.c",
      providerSpecificData: { portalUserId: "u1" },
    });
    await save(conn.id, "gateway-key-abcdef");
    const stored = await getById(conn.id);
    expect(stored.providerSpecificData.gatewayApiKey).toBe("gateway-key-abcdef");
    expect(stored.providerSpecificData.portalUserId).toBe("u1");
    expect(stored.accessToken).toBe("a.b.c");
  });

  it("GET returns stored key for prefill and POST rejects non-TeleAgent rows", async () => {
    const repo = await import("@/lib/db/repos/connectionsRepo.js");
    const rows = (await repo.getProviderConnections({ provider: "teleagent" }))
      .filter((c) => c.name === "gateway-test");
    const res = await routeGet(new Request(`http://localhost/api/oauth/teleagent/gateway-key?connectionId=${rows[0].id}`));
    expect((await res.json()).apiKey).toBe("gateway-key-abcdef");

    const other = await repo.createProviderConnection({
      provider: "lingxi", authType: "cookie", name: "other", apiKey: "cookie",
    });
    const post = await routePost(new Request("http://localhost/api/oauth/teleagent/gateway-key", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ connectionId: other.id, apiKey: "x" }),
    }));
    expect(post.status).toBe(404);
  });
});
