import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let sessionCapture;
let cookieSiteCapture;
let getConnections;

function b64url(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

const PORTAL = `h.${b64url({ tokenType: "portal", userId: "portal-user-123" })}.s`;
const SSO = `h.${b64url({ tokenType: "uc_auth_token_ty", sub: "portal-user-123" })}.s`;
const COOKIE = `operationToken=${PORTAL}; operToken=oper-1; userId=portal-user-123; accessToken=${SSO}`;

function captureRequest(body, token = "cli-test-token") {
  return new Request("http://localhost/api/oauth/teleagent/session-capture", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { "x-10r-cli-token": token } : {}),
    },
    body: JSON.stringify(body),
  });
}

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-teleagent-capture-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  const db = await import("@/lib/db/index.js");
  await db.initDb();
  const repo = await import("@/lib/db/repos/connectionsRepo.js");
  getConnections = (opts) => repo.getProviderConnections(opts);
  ({ POST: sessionCapture } = await import("@/app/api/oauth/teleagent/session-capture/route.js"));
  ({ POST: cookieSiteCapture } = await import("@/app/api/cookie-sites/[id]/route.js"));
});

afterAll(() => {
  if (tempDir) { try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {} }
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("POST /api/oauth/teleagent/session-capture", () => {
  it("rejects requests without the shell CLI token", async () => {
    const res = await sessionCapture(captureRequest({ cookie: COOKIE }, ""));
    expect(res.status).toBe(401);
  });

  it("stores SSO and portal tokens separately with a slot", async () => {
    const res = await sessionCapture(captureRequest({ cookie: COOKIE, slot: 2 }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.connection).toMatchObject({ hasSso: true, hasPortal: true, portalUserIdMasked: "por****123" });

    const rows = await getConnections({ provider: "teleagent" });
    expect(rows).toHaveLength(1);
    expect(rows[0].accessToken).toBe(SSO);
    expect(rows[0].providerSpecificData.portalToken).toBe(PORTAL);
    expect(rows[0].providerSpecificData.cookieSlot).toBe(2);
    expect(rows[0].providerSpecificData.authMethod).toBe("browser-session");
  });

  it("never returns tokens in the response", async () => {
    const res = await sessionCapture(captureRequest({ cookie: COOKIE, slot: 3 }));
    expect(res.status).toBe(200);
    const dump = JSON.stringify(await res.json());
    expect(dump).not.toContain(PORTAL);
    expect(dump).not.toContain(SSO);
  });
});

describe("POST /api/cookie-sites/teleagent", () => {
  it("uses the TeleAgent-specific split instead of writing apiKey only", async () => {
    const req = new Request("http://localhost/api/cookie-sites/teleagent", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-10r-cli-token": "cli-test-token" },
      body: JSON.stringify({ cookie: COOKIE, slot: 4 }),
    });
    const res = await cookieSiteCapture(req, { params: Promise.resolve({ id: "teleagent" }) });
    expect(res.status).toBe(200);
    const rows = (await getConnections({ provider: "teleagent" }))
      .filter((c) => c.providerSpecificData.cookieSlot === 4);
    expect(rows).toHaveLength(1);
    expect(rows[0].accessToken).toBe(SSO);
    expect(rows[0].providerSpecificData.portalToken).toBe(PORTAL);
    expect(rows[0].apiKey).toContain("operationToken=");
  });
});
