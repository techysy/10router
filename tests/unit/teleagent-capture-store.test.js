import { afterEach, describe, expect, it } from "vitest";
import {
  __test__,
  authorizeTeleagentCapture,
  createTeleagentCaptureSession,
  getTeleagentCaptureStatus,
  peekTeleagentCaptureCredential,
  storeTeleagentCapture,
  takeTeleagentCaptureCredential,
} from "@/app/api/oauth/teleagent/captureStore.js";

function b64url(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

const PORTAL = `h.${b64url({ tokenType: "portal", userId: "portal-user-123" })}.s`;
const SSO = `h.${b64url({ tokenType: "uc_auth_token_ty", sub: "portal-user-123" })}.s`;
const CREDENTIAL = `operationToken=${PORTAL}; userId=portal-user-123; accessToken=${SSO}`;

afterEach(() => __test__.reset());

describe("teleagent capture store", () => {
  it("authorizes the one-time ot exactly once", () => {
    const { captureId, ot } = createTeleagentCaptureSession();
    expect(authorizeTeleagentCapture(ot)).toBe(captureId);
    expect(authorizeTeleagentCapture(ot)).toBeNull();
  });

  it("stores credentials without exposing them in status", () => {
    const { captureId, ot } = createTeleagentCaptureSession();
    authorizeTeleagentCapture(ot);
    storeTeleagentCapture(captureId, CREDENTIAL, { slot: 2 });
    const status = getTeleagentCaptureStatus(captureId);
    expect(status).toMatchObject({
      status: "captured",
      slot: 2,
      hasSso: true,
      hasPortal: true,
      portalUserIdMasked: "por****123",
    });
    expect(JSON.stringify(status)).not.toContain(PORTAL);
    expect(JSON.stringify(status)).not.toContain(SSO);
  });

  it("peeks without consuming so a failed save can retry", () => {
    const { captureId, ot } = createTeleagentCaptureSession();
    authorizeTeleagentCapture(ot);
    storeTeleagentCapture(captureId, CREDENTIAL);
    expect(peekTeleagentCaptureCredential(captureId)).toBe(CREDENTIAL);
    expect(peekTeleagentCaptureCredential(captureId)).toBe(CREDENTIAL);
    expect(getTeleagentCaptureStatus(captureId).status).toBe("captured");
    expect(takeTeleagentCaptureCredential(captureId)).toBe(CREDENTIAL);
    expect(peekTeleagentCaptureCredential(captureId)).toBeNull();
  });

  it("takes the credential once", () => {
    const { captureId, ot } = createTeleagentCaptureSession();
    authorizeTeleagentCapture(ot);
    storeTeleagentCapture(captureId, CREDENTIAL);
    expect(takeTeleagentCaptureCredential(captureId)).toBe(CREDENTIAL);
    expect(takeTeleagentCaptureCredential(captureId)).toBeNull();
    expect(getTeleagentCaptureStatus(captureId).status).toBe("expired");
  });

  it("rejects expired sessions and reports expired status", () => {
    const { captureId, ot } = createTeleagentCaptureSession();
    authorizeTeleagentCapture(ot);
    const session = __test__.sessions.get(captureId);
    session.expiresAt = Date.now() - 1;
    expect(storeTeleagentCapture(captureId, CREDENTIAL)).toBeNull();
    expect(getTeleagentCaptureStatus(captureId).status).toBe("expired");
  });
});
