import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let upsert;
let safe;
let getConnections;
let getProviderCredentials;
let buildModelsList;
let getDisabledByProvider;

function b64url(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function jwt(payload) {
  return `${b64url({ alg: "none", typ: "JWT" })}.${b64url(payload)}.signature`;
}

const PORTAL_ONLY = jwt({ tokenType: "portal", userId: "portal-only-999" });
const PORTAL = jwt({ tokenType: "portal", userId: "portal-user-123" });
const SSO = jwt({ tokenType: "uc_auth_token_ty", sub: "portal-user-123" });

const RISK = {
  version: "teleagent-risk-2026-12-18.1",
  agreedAt: "2026-12-18T00:00:00.000Z",
  source: "paste",
};

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-teleagent-portal-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  const db = await import("@/lib/db/index.js");
  await db.initDb();
  const repo = await import("@/lib/db/repos/connectionsRepo.js");
  getConnections = (opts) => repo.getProviderConnections(opts);
  ({ getProviderCredentials } = await import("@/sse/services/auth.js"));
  ({ buildModelsList } = await import("@/app/api/v1/models/route.js"));
  ({ getDisabledByProvider } = await import("@/lib/db/repos/disabledModelsRepo.js"));
  ({ upsertTeleagentConnection: upsert, safeTeleagentConnection: safe } = await import(
    "@/sse/services/teleagentConnection.js"
  ));
});

afterAll(() => {
  if (tempDir) { try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {} }
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

async function createConnection({ ssoToken, portalToken, portalUserId }) {
  const result = await upsert({
    ssoToken,
    portalToken,
    portalUserId,
    source: "paste",
    riskNotice: RISK,
  });
  return result.connection;
}

describe("TeleAgent 纯门户连接降级", () => {
  it("纯门户凭据可保存，但显式标记 chatEnabled=false", async () => {
    const connection = await createConnection({
      portalToken: PORTAL_ONLY,
      portalUserId: "portal-only-999",
    });
    expect(connection.providerSpecificData.chatEnabled).toBe(false);
    expect(connection.accessToken).toBeFalsy();
    expect(safe(connection)).toMatchObject({
      hasSso: false,
      hasPortal: true,
      chatEnabled: false,
    });
    expect(safe(connection).riskNotice).toMatchObject({ version: RISK.version, agreedAt: RISK.agreedAt });
  });

  it("聊天建连时不列出它的模型，且新连接模型默认启用（不做默认禁用）", async () => {
    const models = await buildModelsList(["llm"]);
    expect(models.some((m) => m.id.startsWith("teleagent/"))).toBe(false);
    // 首次连接不会再把 TeleAgent 目录模型写进 disabledModels。
    expect(await getDisabledByProvider("teleagent")).toEqual([]);
  });

  it("聊天选号跳过纯门户连接，并给出可读的 TELEAGENT_SSO_MISSING 说明", async () => {
    const credentials = await getProviderCredentials("teleagent", new Set(), "Xing4.1-Preview");
    expect(credentials?.portalOnlyChat).toBe(true);
    expect(credentials?.lastErrorCode).toBe(401);
    expect(credentials?.lastError).toContain("TELEAGENT_SSO_MISSING");
    expect(credentials?.lastError).toContain("仅");
  });

  it("加入带 SSO 的连接后恢复聊天选号与模型列表", async () => {
    const connection = await createConnection({
      ssoToken: SSO,
      portalToken: PORTAL,
      portalUserId: "portal-user-123",
    });
    expect(connection.providerSpecificData.chatEnabled).toBe(true);
    expect(safe(connection).chatEnabled).toBe(true);

    const credentials = await getProviderCredentials("teleagent", new Set(), "Xing4.1-Preview");
    expect(credentials?.portalOnlyChat).toBeUndefined();
    expect(credentials?.connectionId).toBe(connection.id);

    const models = await buildModelsList(["llm"]);
    const ids = models.map((m) => m.id);
    expect(ids).toContain("teleagent/Xing4.1-Preview");
    expect((await getConnections({ provider: "teleagent" })).length).toBe(2);
  });
});
