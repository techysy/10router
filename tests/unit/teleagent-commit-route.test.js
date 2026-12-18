import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let commit;
let paste;
let getConnections;
let getById;

function b64url(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function jwt(payload) {
  return `${b64url({ alg: "none", typ: "JWT" })}.${b64url(payload)}.signature`;
}

const PORTAL = jwt({ tokenType: "portal", userId: "portal-user-123" });
const PORTAL_ONLY = jwt({ tokenType: "portal", userId: "portal-only-999" });
const SSO = jwt({ tokenType: "uc_auth_token_ty", sub: "portal-user-123" });

const RISK = {
  version: "teleagent-risk-2026-12-18.1",
  agreedAt: "2026-12-18T00:00:00.000Z",
  source: "paste",
};

function withRisk(body) {
  return { riskNotice: { ...RISK, source: body.source || "paste" }, ...body };
}

function jsonRequest(url, body) {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-teleagent-commit-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  const db = await import("@/lib/db/index.js");
  await db.initDb();
  const repo = await import("@/lib/db/repos/connectionsRepo.js");
  getConnections = (opts) => repo.getProviderConnections(opts);
  getById = (id) => repo.getProviderConnectionById(id);
  ({ POST: commit } = await import("@/app/api/oauth/teleagent/commit/route.js"));
  ({ POST: paste } = await import("@/app/api/oauth/teleagent/paste/route.js"));
});

afterAll(() => {
  if (tempDir) { try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {} }
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("POST /api/oauth/teleagent/paste", () => {
  it("previews a full cookie without echoing secrets", async () => {
    const res = await paste(jsonRequest("http://localhost/api/oauth/teleagent/paste", {
      credential: `operationToken=${PORTAL}; operToken=oper-1; userId=portal-user-123; accessToken=${SSO}`,
    }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      ok: true,
      hasSso: true,
      hasPortal: true,
      operToken: true,
      portalUserIdMasked: "por****123",
    });
    const dump = JSON.stringify(body);
    expect(dump).not.toContain(PORTAL);
    expect(dump).not.toContain(SSO);
    expect(dump).not.toContain("oper-1");
  });

  it("warns when only the portal token is pasted", async () => {
    const res = await paste(jsonRequest("http://localhost/api/oauth/teleagent/paste", { credential: PORTAL }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.hasSso).toBe(false);
    expect(body.warnings[0]).toContain("SSO JWT missing");
  });
});

describe("POST /api/oauth/teleagent/commit", () => {
  it("creates a connection with stable identity and redacted response", async () => {
    const res = await commit(jsonRequest("http://localhost/api/oauth/teleagent/commit", withRisk({
      credential: `operationToken=${PORTAL}; operToken=oper-1; userId=portal-user-123; accessToken=${SSO}`,
      source: "paste",
      gatewayApiKey: "gateway-test-key-123",
    })));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.created).toBe(true);
    expect(body.connection).toMatchObject({
      hasSso: true,
      hasPortal: true,
      portalUserIdMasked: "por****123",
      authMethod: "paste",
    });
    expect(JSON.stringify(body)).not.toContain(PORTAL);
    expect(JSON.stringify(body)).not.toContain(SSO);

    const stored = await getById(body.connection.id);
    expect(stored.accessToken).toBe(SSO);
    expect(stored.providerSpecificData.portalToken).toBe(PORTAL);
    expect(stored.providerSpecificData.deviceId).toBe(body.connection.deviceId);
    expect(stored.providerSpecificData.installId).toBe(body.connection.installId);
    expect(stored.providerSpecificData.appVersion).toBe("3.0.1");
    expect(stored.providerSpecificData.gatewayApiKey).toBe("gateway-test-key-123");
    expect(stored.providerSpecificData.chatEnabled).toBe(true);
    expect(stored.providerSpecificData.riskNotice).toMatchObject({
      version: "teleagent-risk-2026-12-18.1",
      agreedAt: "2026-12-18T00:00:00.000Z",
      source: "paste",
    });
  });

  it("re-commits into the same account and never rotates device identity", async () => {
    const first = (await getConnections({ provider: "teleagent" }))[0];
    const res = await commit(jsonRequest("http://localhost/api/oauth/teleagent/commit", withRisk({
      credential: `operationToken=${PORTAL}; userId=portal-user-123; accessToken=${SSO}`,
      source: "browser-session",
    })));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.created).toBe(false);
    expect(body.connection.id).toBe(first.id);
    expect(body.connection.deviceId).toBe(first.providerSpecificData.deviceId);
    expect(body.connection.installId).toBe(first.providerSpecificData.installId);
    expect((await getConnections({ provider: "teleagent" })).length).toBe(1);
  });

  it("rejects a commit without a risk consent record", async () => {
    const res = await commit(jsonRequest("http://localhost/api/oauth/teleagent/commit", {
      credential: `operationToken=${PORTAL}; userId=portal-user-123; accessToken=${SSO}`,
      source: "paste",
    }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("TELEAGENT_RISK_NOTICE_REQUIRED");
  });

  it("rejects a stale risk notice version", async () => {
    const res = await commit(jsonRequest("http://localhost/api/oauth/teleagent/commit", {
      credential: `operationToken=${PORTAL}; userId=portal-user-123; accessToken=${SSO}`,
      source: "paste",
      riskNotice: { ...RISK, version: "teleagent-risk-2026-01-01.0" },
    }));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("TELEAGENT_RISK_NOTICE_REQUIRED");
  });

  it("stores a portal-only credential with chatEnabled=false instead of pretending chat works", async () => {
    const res = await commit(jsonRequest("http://localhost/api/oauth/teleagent/commit", withRisk({
      credential: PORTAL_ONLY,
      source: "paste",
      portalUserId: "portal-only-999",
    })));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.connection).toMatchObject({
      hasSso: false,
      hasPortal: true,
      chatEnabled: false,
      portalUserIdMasked: "por****999",
    });
    const stored = await getById(body.connection.id);
    expect(stored.providerSpecificData.chatEnabled).toBe(false);
    expect(stored.accessToken).toBeFalsy();
  });

  it("keeps an existing SSO JWT when a later portal-only commit refreshes check-in", async () => {
    const existing = (await getConnections({ provider: "teleagent" }))[0];
    const res = await commit(jsonRequest("http://localhost/api/oauth/teleagent/commit", withRisk({
      connectionId: existing.id,
      credential: `operationToken=${PORTAL}; userId=portal-user-123`,
      source: "paste",
    })));
    expect(res.status).toBe(200);
    const stored = await getById(existing.id);
    expect(stored.accessToken).toBe(SSO);
    expect(stored.providerSpecificData.portalToken).toBe(PORTAL);
    expect(stored.providerSpecificData.chatEnabled).toBe(true);
    expect(stored.providerSpecificData.riskNotice).toMatchObject({
      version: "teleagent-risk-2026-12-18.1",
      agreedAt: "2026-12-18T00:00:00.000Z",
      source: "paste",
    });
  });

  it("keeps the captured credential when a commit fails, so the user can retry", async () => {
    const {
      createTeleagentCaptureSession,
      authorizeTeleagentCapture,
      storeTeleagentCapture,
    } = await import("@/app/api/oauth/teleagent/captureStore.js");
    const session = createTeleagentCaptureSession();
    authorizeTeleagentCapture(session.ot);
    storeTeleagentCapture(session.captureId, `operationToken=${PORTAL}; userId=portal-user-123; accessToken=${SSO}`);

    const repo = await import("@/lib/db/repos/connectionsRepo.js");
    const other = await repo.createProviderConnection({
      provider: "lingxi",
      authType: "cookie",
      name: "retry-target",
      apiKey: "cookie",
    });
    const failed = await commit(jsonRequest("http://localhost/api/oauth/teleagent/commit", withRisk({
      captureId: session.captureId,
      connectionId: other.id,
      source: "browser-session",
    })));
    expect(failed.status).toBe(404);

    // 同一个 captureId 再提交：凭据没有被消费掉。
    const retried = await commit(jsonRequest("http://localhost/api/oauth/teleagent/commit", withRisk({
      captureId: session.captureId,
      source: "browser-session",
    })));
    expect(retried.status).toBe(200);
    expect((await retried.json()).ok).toBe(true);
  });

  it("records the risk notice bundled with the desktop-shell capture session", async () => {
    const { createTeleagentCaptureSession } = await import("@/app/api/oauth/teleagent/captureStore.js");
    const session = createTeleagentCaptureSession({ riskNotice: RISK });
    const { POST: sessionCapture } = await import("@/app/api/oauth/teleagent/session-capture/route.js");
    const res = await sessionCapture(new Request("http://localhost/api/oauth/teleagent/session-capture", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-10r-cli-token": "test" },
      body: JSON.stringify({
        cookie: `operationToken=${PORTAL}; userId=portal-user-123; accessToken=${SSO}`,
        captureId: session.captureId,
      }),
    }));
    expect(res.status).toBe(200);
    const body = await res.json();
    const stored = await getById(body.connection.id);
    expect(stored.providerSpecificData.riskNotice).toMatchObject({
      version: RISK.version,
      agreedAt: RISK.agreedAt,
    });
  });

  it("rejects an unknown source and a non-teleagent target", async () => {
    const badSource = await commit(jsonRequest("http://localhost/api/oauth/teleagent/commit", withRisk({
      credential: `operationToken=${PORTAL}; userId=portal-user-123; accessToken=${SSO}`,
      source: "magic",
    })));
    expect(badSource.status).toBe(400);

    const repo = await import("@/lib/db/repos/connectionsRepo.js");
    const other = await repo.createProviderConnection({
      provider: "lingxi",
      authType: "cookie",
      name: "other",
      apiKey: "cookie",
    });
    const badTarget = await commit(jsonRequest("http://localhost/api/oauth/teleagent/commit", withRisk({
      connectionId: other.id,
      credential: `operationToken=${PORTAL}; userId=portal-user-123; accessToken=${SSO}`,
      source: "paste",
    })));
    expect(badTarget.status).toBe(404);
  });
});
