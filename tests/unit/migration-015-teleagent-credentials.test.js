import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let encryptConnectionData;
let decryptConnectionData;
let migration;

function b64url(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function jwt(payload) {
  return `${b64url({ alg: "none", typ: "JWT" })}.${b64url(payload)}.signature`;
}

const PORTAL = jwt({ tokenType: "portal", userId: "portal-user-123" });
const SSO = jwt({ tokenType: "uc_auth_token_ty", sub: "sso-user" });

function makeRow(data, id = "conn-1") {
  return { id, data: JSON.stringify(encryptConnectionData(data)) };
}

function readRow(row) {
  const { data, error } = decryptConnectionData(JSON.parse(row.data));
  expect(error).toBeFalsy();
  return data;
}

function makeDb(rows) {
  return {
    all() {
      return rows;
    },
    run(_sql, params) {
      rows[0].data = params[0];
    },
  };
}

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-teleagent-migration-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  ({ encryptConnectionData, decryptConnectionData } = await import("@/lib/db/crypto/credentialCipher.js"));
  ({ default: migration } = await import("@/lib/db/migrations/015-teleagent-credentials.js"));
});

afterAll(() => {
  if (tempDir) { try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {} }
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("migration 015 teleagent credentials", () => {
  it("quarantines a legacy row that uses the portal token as chat JWT", () => {
    const row = makeRow({
      apiKey: `operationToken=${PORTAL}; userId=portal-user-123`,
      accessToken: PORTAL,
      testStatus: "active",
      providerSpecificData: { name: "legacy" },
    });
    migration.up(makeDb([row]));

    const data = readRow(row);
    expect(data.accessToken).toBeUndefined();
    expect(data.providerSpecificData.portalToken).toBe(PORTAL);
    expect(data.providerSpecificData.legacyPortalAsChat).toBe(true);
    expect(data.providerSpecificData.authMethod).toBe("paste-legacy");
    expect(data.providerSpecificData.portalUserId).toBe("portal-user-123");
    expect(data.providerSpecificData.deviceId).toMatch(/^[0-9a-f]{12}$/);
    expect(data.providerSpecificData.installId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(data.providerSpecificData.appVersion).toBe("3.0.1");
    expect(data.testStatus).toBe("needs-reauth");
    expect(data.errorCode).toBe(401);
    expect(data.lastError).toContain("重新授权");
  });

  it("keeps a valid SSO accessToken and only fills structured portal fields", () => {
    const row = makeRow({
      apiKey: `operationToken=${PORTAL}; operToken=oper-9; userId=portal-user-123`,
      accessToken: SSO,
      testStatus: "active",
      providerSpecificData: {},
    });
    migration.up(makeDb([row]));

    const data = readRow(row);
    expect(data.accessToken).toBe(SSO);
    expect(data.providerSpecificData.portalToken).toBe(PORTAL);
    expect(data.providerSpecificData.operToken).toBe("oper-9");
    expect(data.providerSpecificData.legacyPortalAsChat).toBeUndefined();
    expect(data.testStatus).toBe("active");
    expect(data.providerSpecificData.deviceId).toMatch(/^[0-9a-f]{12}$/);
  });

  it("is idempotent", () => {
    const row = makeRow({
      apiKey: `operationToken=${PORTAL}; userId=portal-user-123`,
      accessToken: PORTAL,
      providerSpecificData: {},
    });
    migration.up(makeDb([row]));
    const once = row.data;
    migration.up(makeDb([row]));
    expect(row.data).toBe(once);
  });

  it("skips undecryptable rows instead of overwriting the ciphertext", () => {
    const row = {
      id: "broken",
      data: JSON.stringify({
        accessToken: "enc:v1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAA:AAAA",
        providerSpecificData: {},
      }),
    };
    const before = row.data;
    migration.up(makeDb([row]));
    expect(row.data).toBe(before);
  });

  it("leaves a row with no TeleAgent credentials untouched", () => {
    const row = makeRow({ providerSpecificData: { name: "empty" } });
    const before = row.data;
    migration.up(makeDb([row]));
    expect(row.data).toBe(before);
  });
});
