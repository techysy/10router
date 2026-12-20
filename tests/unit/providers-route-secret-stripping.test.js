// GET /api/providers AND GET/PUT /api/providers/[id] strip credential VALUES
// from the payload but keep capability BOOLEANS so connection badges can
// reflect what a row holds.
// Regression guard: the Xiaomi desktop session cookie (mimoPassToken) lived
// inside providerSpecificData, which rode along wholesale — any dashboard
// consumer could read it in plaintext from the list response. The single-
// connection route had the same hole (fixed alongside this test). Edit safety
// is preserved because the PUT route ([id]/route.js) merges into existing
// providerSpecificData instead of replacing it, so a roundtrip that no
// longer carries the value cannot wipe the stored token.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let connectionsRepo;
let get;
let getById;
let putById;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-providers-route-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  const db = await import("@/lib/db/index.js");
  await db.initDb();
  connectionsRepo = await import("@/lib/db/repos/connectionsRepo.js");
  ({ GET: get } = await import("@/app/api/providers/route.js"));
  ({ GET: getById, PUT: putById } = await import("@/app/api/providers/[id]/route.js"));
});

afterAll(() => {
  if (tempDir) { try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {} }
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

const PASS_TOKEN = "session-cookie-secret-abc123";
const REAL_KEY = "sk-real-key-xyz789";

async function listConnections() {
  const res = await get();
  expect(res.status).toBe(200);
  const body = await res.json();
  return body.connections;
}

describe("GET /api/providers credential stripping", () => {
  it("hides mimoPassToken value but exposes hasDesktopSession", async () => {
    await connectionsRepo.createProviderConnection({
      provider: "xiaomi-mimo",
      name: "MiMo session",
      accessToken: "mimo-desktop-session-123456",
      providerSpecificData: {
        authMethod: "desktop-session",
        mimoPassToken: PASS_TOKEN,
        mimoUserId: "123456",
      },
    });

    const conns = await listConnections();
    const conn = conns.find((c) => c.provider === "xiaomi-mimo");
    expect(conn).toBeTruthy();
    expect(conn.hasDesktopSession).toBe(true);
    expect(conn.hasAccessToken).toBe(false); // placeholder is not a key
    expect(conn.accessToken).toBeUndefined();
    // The secret itself must never travel in the response.
    expect(conn.providerSpecificData?.mimoPassToken).toBeUndefined();
    expect(JSON.stringify(conn)).not.toContain(PASS_TOKEN);
    // Non-sensitive specific data still reaches the UI.
    expect(conn.providerSpecificData?.mimoUserId).toBe("123456");
  });

  it("dual-credential row reports both booleans without leaking either secret", async () => {
    await connectionsRepo.createProviderConnection({
      provider: "xiaomi-mimo",
      name: "MiMo dual",
      accessToken: REAL_KEY,
      apiKey: "api-key-secret-000",
      providerSpecificData: {
        authMethod: "oauth",
        mimoPassToken: PASS_TOKEN,
      },
    });

    const conns = await listConnections();
    const conn = conns.find((c) => c.name === "MiMo dual");
    expect(conn.hasAccessToken).toBe(true);
    expect(conn.hasDesktopSession).toBe(true);
    expect(conn.providerSpecificData?.mimoPassToken).toBeUndefined();
    const dump = JSON.stringify(conn);
    expect(dump).not.toContain(REAL_KEY);
    expect(dump).not.toContain("api-key-secret-000");
    expect(dump).not.toContain(PASS_TOKEN);
  });

  it("strips legacy teleagent token fields unconditionally", async () => {
    // 残留 teleagent 连接可能带三类旧凭据字段，按字段名无条件剥离。
    await connectionsRepo.createProviderConnection({
      provider: "xiaomi-mimo",
      name: "MiMo legacy tokens",
      accessToken: REAL_KEY,
      providerSpecificData: {
<<<<<<< HEAD
        portalToken: "REDACTED_TEST_SECRET",
        operToken: "REDACTED_TEST_SECRET",
        gatewayApiKey: "REDACTED_TEST_SECRET",
=======
        portalToken: "portal-secret",
        operToken: "oper-secret",
        gatewayApiKey: "gateway-secret",
>>>>>>> origin/fix/model-tools-reachability
        mimoUserId: "777",
      },
    });

    const conns = await listConnections();
    const conn = conns.find((c) => c.name === "MiMo legacy tokens");
    expect(conn).toBeTruthy();
    // 三个旧凭据字段都不应回显。
    expect(conn.providerSpecificData?.portalToken).toBeUndefined();
    expect(conn.providerSpecificData?.operToken).toBeUndefined();
    expect(conn.providerSpecificData?.gatewayApiKey).toBeUndefined();
    // 其他非敏感字段仍正常返回。
    expect(conn.providerSpecificData?.mimoUserId).toBe("777");
  });
});

describe("GET/PUT /api/providers/[id] credential stripping", () => {
  const routeParams = (id) => ({ params: Promise.resolve({ id }) });

  async function idByName(name) {
    const rows = await connectionsRepo.getProviderConnections();
    const row = rows.find((c) => c.name === name);
    expect(row).toBeTruthy();
    return row.id;
  }

  it("single GET hides mimoPassToken but reports capability booleans", async () => {
    await connectionsRepo.createProviderConnection({
      provider: "xiaomi-mimo",
      name: "MiMo single-get",
      accessToken: "mimo-desktop-session-654321",
      providerSpecificData: {
        authMethod: "desktop-session",
        mimoPassToken: PASS_TOKEN,
        mimoUserId: "654321",
      },
    });
    const id = await idByName("MiMo single-get");

    const res = await getById(null, routeParams(id));
    expect(res.status).toBe(200);
    const { connection } = await res.json();
    expect(connection.hasDesktopSession).toBe(true);
    expect(connection.hasAccessToken).toBe(false); // placeholder is not a key
    expect(connection.providerSpecificData?.mimoPassToken).toBeUndefined();
    expect(JSON.stringify(connection)).not.toContain(PASS_TOKEN);
    // Non-sensitive specific data still reaches the UI.
    expect(connection.providerSpecificData?.mimoUserId).toBe("654321");
  });

  it("PUT response is redacted and a partial edit cannot wipe the stored token", async () => {
    await connectionsRepo.createProviderConnection({
      provider: "xiaomi-mimo",
      name: "MiMo single-put",
      accessToken: REAL_KEY,
      providerSpecificData: {
        authMethod: "oauth",
        mimoPassToken: PASS_TOKEN,
        mimoUserId: "111222",
      },
    });
    const id = await idByName("MiMo single-put");

    // Simulate the real edit roundtrip: the client only saw the redacted row,
    // so its PUT carries partial specific data WITHOUT the token key.
    const req = new Request("http://localhost/api/providers/x", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "MiMo single-put renamed",
        providerSpecificData: { mimoUserId: "333444" },
      }),
    });
    const res = await putById(req, routeParams(id));
    expect(res.status).toBe(200);
    const { connection } = await res.json();
    // Response carries no secret values.
    expect(connection.providerSpecificData?.mimoPassToken).toBeUndefined();
    expect(JSON.stringify(connection)).not.toContain(PASS_TOKEN);
    expect(JSON.stringify(connection)).not.toContain(REAL_KEY);
    expect(connection.hasDesktopSession).toBe(true);
    expect(connection.hasAccessToken).toBe(true);

    // Merge semantics: the stored session token must SURVIVE the partial edit.
    const stored = await connectionsRepo.getProviderConnectionById(id);
    expect(stored.providerSpecificData?.mimoPassToken).toBe(PASS_TOKEN);
    expect(stored.providerSpecificData?.mimoUserId).toBe("333444");
    expect(stored.name).toBe("MiMo single-put renamed");
  });

  it("PUT with no providerSpecificData at all leaves stored token intact", async () => {
    await connectionsRepo.createProviderConnection({
      provider: "xiaomi-mimo",
      name: "MiMo single-put-plain",
      accessToken: "mimo-desktop-session-999888",
      providerSpecificData: { authMethod: "desktop-session", mimoPassToken: PASS_TOKEN },
    });
    const id = await idByName("MiMo single-put-plain");

    const req = new Request("http://localhost/api/providers/x", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isActive: false }),
    });
    const res = await putById(req, routeParams(id));
    expect(res.status).toBe(200);
    const { connection } = await res.json();
    expect(JSON.stringify(connection)).not.toContain(PASS_TOKEN);

    const stored = await connectionsRepo.getProviderConnectionById(id);
    expect(stored.providerSpecificData?.mimoPassToken).toBe(PASS_TOKEN);
    expect(stored.isActive).toBe(false);
  });

  it("single GET strips legacy teleagent token fields unconditionally", async () => {
    // 单条查询路由与列表路由保持同样的字段剥离。
    await connectionsRepo.createProviderConnection({
      provider: "xiaomi-mimo",
      name: "MiMo single legacy tokens",
      providerSpecificData: {
<<<<<<< HEAD
        portalToken: "REDACTED_TEST_SECRET",
        operToken: "REDACTED_TEST_SECRET",
        gatewayApiKey: "REDACTED_TEST_SECRET",
=======
        portalToken: "portal-secret",
        operToken: "oper-secret",
        gatewayApiKey: "gateway-secret",
>>>>>>> origin/fix/model-tools-reachability
      },
    });
    const id = await idByName("MiMo single legacy tokens");
    const res = await getById(null, routeParams(id));
    expect(res.status).toBe(200);
    const { connection } = await res.json();
    // 三个旧凭据字段都不应回显。
    expect(connection.providerSpecificData?.portalToken).toBeUndefined();
    expect(connection.providerSpecificData?.operToken).toBeUndefined();
    expect(connection.providerSpecificData?.gatewayApiKey).toBeUndefined();
  });
});

// TeleAgent 供应商整体移除后，历史备份/未跑 017 的库里仍可能残留
// portalToken / operToken / gatewayApiKey。这两个路由必须在读路径无条件
// 剥离，不能假设迁移一定成功。
describe("removed TeleAgent portal secrets are stripped unconditionally", () => {
  const PORTAL = "portal-token-secret";
  const OPER = "oper-token-secret";
  const GATEWAY = "gateway-api-key-secret";
  const residual = () => ({
    portalToken: PORTAL,
    operToken: OPER,
    gatewayApiKey: GATEWAY,
    nodeName: "kept-field",
  });

  it("list route strips all three secrets but keeps other specific data", async () => {
    await connectionsRepo.createProviderConnection({
      provider: "openai",
      name: "residual portal list",
      authType: "apikey",
<<<<<<< HEAD
      apiKey: "REDACTED_TEST_SECRET",
=======
      apiKey: "sk-residual-list",
>>>>>>> origin/fix/model-tools-reachability
      providerSpecificData: residual(),
    });

    const conns = await listConnections();
    const conn = conns.find((c) => c.name === "residual portal list");
    expect(conn).toBeTruthy();
    expect(conn.providerSpecificData?.portalToken).toBeUndefined();
    expect(conn.providerSpecificData?.operToken).toBeUndefined();
    expect(conn.providerSpecificData?.gatewayApiKey).toBeUndefined();
    expect(conn.providerSpecificData?.nodeName).toBe("kept-field");
    const dump = JSON.stringify(conn);
    expect(dump).not.toContain(PORTAL);
    expect(dump).not.toContain(OPER);
    expect(dump).not.toContain(GATEWAY);

    // Response-only redaction: the stored row keeps the bytes, so the next
    // PUT roundtrip cannot wipe them by accident.
    const stored = (await connectionsRepo.getProviderConnections()).find(
      (c) => c.name === "residual portal list",
    );
    expect(stored.providerSpecificData?.portalToken).toBe(PORTAL);
    expect(stored.providerSpecificData?.operToken).toBe(OPER);
    expect(stored.providerSpecificData?.gatewayApiKey).toBe(GATEWAY);
  });

  it("single-connection route strips all three secrets", async () => {
    await connectionsRepo.createProviderConnection({
      provider: "openai",
      name: "residual portal single",
      authType: "apikey",
<<<<<<< HEAD
      apiKey: "REDACTED_TEST_SECRET",
=======
      apiKey: "sk-residual-single",
>>>>>>> origin/fix/model-tools-reachability
      providerSpecificData: residual(),
    });
    const row = (await connectionsRepo.getProviderConnections()).find(
      (c) => c.name === "residual portal single",
    );
    expect(row).toBeTruthy();

    const res = await getById(null, { params: Promise.resolve({ id: row.id }) });
    expect(res.status).toBe(200);
    const { connection } = await res.json();
    expect(connection.providerSpecificData?.portalToken).toBeUndefined();
    expect(connection.providerSpecificData?.operToken).toBeUndefined();
    expect(connection.providerSpecificData?.gatewayApiKey).toBeUndefined();
    expect(connection.providerSpecificData?.nodeName).toBe("kept-field");
    const dump = JSON.stringify(connection);
    expect(dump).not.toContain(PORTAL);
    expect(dump).not.toContain(OPER);
    expect(dump).not.toContain(GATEWAY);
  });
});
