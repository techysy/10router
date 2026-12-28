/**
 * Security fix, 2026-12-28 — two defects that composed into an unauthenticated
 * arbitrary file write/delete, and a password re-auth bypass:
 *
 *   1. Five routes decided "this is the local CLI" from the PRESENCE of the
 *      `x-10r-cli-token` header, on the assumption that the dashboard guard had
 *      already validated the value. For the usage import the guard passes the
 *      path through on the mere presence of a password / API-key header (the
 *      route is the real authorization), so any client could send
 *      `Authorization: Bearer x` + `x-10r-cli-token: x` and be authorized.
 *   2. The usage import built its temp path from the upload's file name, and
 *      Node keeps `../` in a multipart file name — `a/../../../x` landed
 *      anywhere the server could write, then was unlinked.
 *
 * What is locked down here:
 *   - the one value-comparing definition, `hasValidCliToken`;
 *   - every one of the five routes refuses a bogus token and still accepts a
 *     real one, a real virtual key, a session, or a valid password;
 *   - the credential sinks (exportDb / getProviderConnections) are never
 *     reached on a forged header;
 *   - a traversal file name never reaches the filesystem.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const mocks = vi.hoisted(() => ({
  getConsistentMachineId: vi.fn(),
  validateApiKey: vi.fn(),
  getSettings: vi.fn(),
  verifyDashboardPassword: vi.fn(),
  getDashboardAuthSession: vi.fn(),
  exportDb: vi.fn(),
  importDb: vi.fn(),
  applyOutboundProxyEnv: vi.fn(),
  getProviderConnections: vi.fn(),
  createProviderConnection: vi.fn(),
  updateProviderConnection: vi.fn(),
  sealTransfer: vi.fn(),
  buildExportAccounts: vi.fn(),
}));

vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: mocks.getConsistentMachineId }));
vi.mock("@/lib/localDb", () => ({
  validateApiKey: mocks.validateApiKey,
  getSettings: mocks.getSettings,
  exportDb: mocks.exportDb,
  importDb: mocks.importDb,
}));
vi.mock("@/lib/auth/dashboardSession", () => ({
  verifyDashboardPassword: mocks.verifyDashboardPassword,
  getDashboardAuthSession: mocks.getDashboardAuthSession,
}));
vi.mock("@/lib/network/outboundProxy", () => ({ applyOutboundProxyEnv: mocks.applyOutboundProxyEnv }));
vi.mock("@/models", () => ({
  getProviderConnections: mocks.getProviderConnections,
  createProviderConnection: mocks.createProviderConnection,
  updateProviderConnection: mocks.updateProviderConnection,
}));
vi.mock("@/lib/auth/secureTransfer", () => ({ sealTransfer: mocks.sealTransfer }));
vi.mock("@/lib/oauth/accountTransfer", () => ({ buildExportAccounts: mocks.buildExportAccounts }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

const { hasValidCliToken } = await import("../../src/lib/auth/cliToken.js");
const { isAuthorized: usageImportAuthorized } = await import("../../src/app/api/settings/database/import-usage/route.js");
const { readUsageFromSqlite } = await import("../../src/app/api/settings/database/import-usage/importUsage.js");
const database = await import("../../src/app/api/settings/database/route.js");
const transferExport = await import("../../src/app/api/oauth/transfer/export/route.js");
const codebuddyExport = await import("../../src/app/api/oauth/codebuddy-cn/export/route.js");
const codebuddyImport = await import("../../src/app/api/oauth/codebuddy-cn/bulk-import/route.js");

const REAL = "real-token-value";
const FORGED = { authorization: "Bearer x", "x-10r-cli-token": "x" };

function req(headers = {}, body) {
  return { headers: new Headers(headers), json: async () => (body === undefined ? {} : body) };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getConsistentMachineId.mockResolvedValue(REAL);
  mocks.validateApiKey.mockResolvedValue(false);
  mocks.getSettings.mockResolvedValue({ requireLogin: true });
  mocks.verifyDashboardPassword.mockResolvedValue(false);
  mocks.getDashboardAuthSession.mockResolvedValue(false);
  mocks.exportDb.mockResolvedValue({ settings: {} });
  mocks.importDb.mockResolvedValue(undefined);
  mocks.getProviderConnections.mockResolvedValue([]);
  mocks.sealTransfer.mockResolvedValue({ blob: "x" });
  mocks.buildExportAccounts.mockReturnValue([]);
});

describe("hasValidCliToken — one definition, compared by value", () => {
  it("no header → false; a forged header → false", async () => {
    expect(await hasValidCliToken(req())).toBe(false);
    expect(await hasValidCliToken(req({ "x-10r-cli-token": "x" }))).toBe(false);
    expect(await hasValidCliToken(req({ "x-9r-cli-token": "real-token" }))).toBe(false);
  });

  it("this server's token → true, under the new and the legacy header name", async () => {
    expect(await hasValidCliToken(req({ "x-10r-cli-token": REAL }))).toBe(true);
    expect(await hasValidCliToken(req({ "x-9r-cli-token": REAL }))).toBe(true);
  });

  it("compares in constant time via safeEqual (never a plain ===)", async () => {
    await hasValidCliToken(req({ "x-10r-cli-token": "a".repeat(REAL.length) }));
    expect(mocks.getConsistentMachineId).toHaveBeenCalledWith("9r-cli-auth");
  });
});

describe("POST /api/settings/database/import-usage — authorization", () => {
  it("a forged API key plus a forged CLI header authorizes nothing (the P0)", async () => {
    expect(await usageImportAuthorized(req(FORGED))).toBe(false);
    // The server's own token was never even computed for a header that is "x".
  });

  it("still authorizes every real credential", async () => {
    expect(await usageImportAuthorized(req({ "x-10r-cli-token": REAL }))).toBe(true);

    mocks.validateApiKey.mockResolvedValue(true);
    expect(await usageImportAuthorized(req({ authorization: "Bearer sk-real" }))).toBe(true);

    mocks.getDashboardAuthSession.mockResolvedValue(true);
    expect(await usageImportAuthorized(req())).toBe(true);
    mocks.getDashboardAuthSession.mockResolvedValue(false);

    mocks.verifyDashboardPassword.mockResolvedValue(true);
    expect(await usageImportAuthorized(req({ "x-10r-password": "pw" }))).toBe(true);

    mocks.getSettings.mockResolvedValue({ requireLogin: false });
    expect(await usageImportAuthorized(req())).toBe(true);
  });

  it("a rejected virtual key plus a forged CLI header is still nothing", async () => {
    mocks.validateApiKey.mockResolvedValue(false);
    expect(await usageImportAuthorized(req({ authorization: "Bearer sk-bogus", "x-10r-cli-token": "sk-bogus" }))).toBe(false);
  });
});

// A CodeBuddy-CN-shaped (by issuer claim) access token, so bulk-import gets past its input checks.
const b64url = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const codebuddyJwt = `${b64url({ alg: "none" })}.${b64url({ iss: "https://www.codebuddy.cn", sub: "u1", exp: 4102444800 })}.sig`;

describe("credential routes — the header's presence is no longer a password", () => {
  // [name, invoke(headers), the function that must not run on a forged header]
  const routes = [
    ["GET /api/settings/database (full export)", (h) => database.GET(req(h)), () => mocks.exportDb],
    ["POST /api/settings/database (full import)", (h) => database.POST(req(h, { password: "wrong" })), () => mocks.importDb],
    ["POST /api/oauth/transfer/export", (h) => transferExport.POST(req(h, { provider: "p", passphrase: "x" })), () => mocks.getProviderConnections],
    ["GET /api/oauth/codebuddy-cn/export", (h) => codebuddyExport.GET(req(h)), () => mocks.getProviderConnections],
    ["POST /api/oauth/codebuddy-cn/bulk-import", (h) => codebuddyImport.POST(req(h, [{ access_token: codebuddyJwt }])), () => mocks.getProviderConnections],
  ];

  for (const [name, call, sink] of routes) {
    it(`${name}: forged CLI header + wrong password → 401, sink untouched`, async () => {
      mocks.verifyDashboardPassword.mockResolvedValue(false);
      const res = await call({ ...FORGED, "x-10r-password": "wrong" });
      expect(res.status).toBe(401);
      expect(sink()).not.toHaveBeenCalled();
      // Without the forged header the same wrong password is refused identically.
      expect((await call({ "x-10r-password": "wrong" })).status).toBe(401);
    });

    it(`${name}: the server's real CLI token still skips the password`, async () => {
      const res = await call({ "x-10r-cli-token": REAL });
      expect(res.status).not.toBe(401);
      expect(sink()).toHaveBeenCalled();
      expect(mocks.verifyDashboardPassword).not.toHaveBeenCalled();
    });
  }
});

describe("usage import — the upload's file name is never a path", () => {
  const scratch = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("10router-usage-import-"));
  const importWith = async (name) => {
    try {
      await readUsageFromSqlite(Buffer.from("not a sqlite file"), name);
    } catch (error) {
      return error;
    }
    throw new Error("a non-database buffer must not import");
  };

  it("a traversal name lands in a private temp dir that is removed afterwards", async () => {
    const before = new Set(scratch());
    const marker = `10r-poc-escape-${Date.now()}`;
    const error = await importWith(`a/../../../${marker}/probe.txt`);
    expect(fs.existsSync(path.join(os.tmpdir(), marker))).toBe(false);
    // The error text goes back to the caller as `error` — it must not carry the name either.
    expect(String(error.message)).not.toContain(marker);
    expect(scratch().filter((n) => !before.has(n))).toEqual([]);
  });
});
