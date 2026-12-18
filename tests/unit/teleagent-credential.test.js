import { describe, expect, it } from "vitest";
import {
  buildTeleagentRequestCookie,
  decodeTeleagentJwtPayload,
  maskTeleagentUserId,
  parseTeleagentCredential,
  readTeleagentCredential,
} from "@/sse/services/teleagentCredential.js";

function b64url(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function jwt(payload) {
  return `${b64url({ alg: "none", typ: "JWT" })}.${b64url(payload)}.signature`;
}

const sso = jwt({ tokenType: "uc_auth_token_ty", sub: "sso-user", exp: 4102444800 });
const portal = jwt({ tokenType: "portal", userId: "portal-user-123", exp: 4102444800 });

describe("parseTeleagentCredential", () => {
  it("splits a full cookie header into SSO and portal tokens", () => {
    const parsed = parseTeleagentCredential(`operationToken=${portal}; operToken=oper-1; userId=pasted-user; accessToken=${sso}`);
    expect(parsed.ssoToken).toBe(sso);
    expect(parsed.portalToken).toBe(portal);
    expect(parsed.operationToken).toBe(portal);
    expect(parsed.operToken).toBe("oper-1");
    expect(parsed.portalUserId).toBe("pasted-user");
    expect(parsed.cookieHeader).toBe(`operToken=oper-1; operationToken=${portal}`);
  });

  it("treats a bare SSO JWT as chat credential, never as portal token", () => {
    const parsed = parseTeleagentCredential(sso);
    expect(parsed.ssoToken).toBe(sso);
    expect(parsed.portalToken).toBe("");
    expect(parsed.operationToken).toBe("");
  });

  it("treats a bare portal JWT as portal credential", () => {
    const parsed = parseTeleagentCredential(portal);
    expect(parsed.ssoToken).toBe("");
    expect(parsed.portalToken).toBe(portal);
    expect(parsed.portalUserId).toBe("portal-user-123");
  });

  it("moves an SSO token mistakenly stored under operationToken into ssoToken", () => {
    const parsed = parseTeleagentCredential(`operationToken=${sso}; userId=u1`);
    expect(parsed.ssoToken).toBe(sso);
    expect(parsed.portalToken).toBe("");
  });

  it("parses Cookie-Editor JSON arrays", () => {
    const parsed = parseTeleagentCredential(JSON.stringify([
      { name: "operationToken", value: portal },
      { name: "userId", value: "json-user" },
    ]));
    expect(parsed.portalToken).toBe(portal);
    expect(parsed.portalUserId).toBe("json-user");
  });
});

describe("readTeleagentCredential", () => {
  it("prefers structured psd over the legacy apiKey string", () => {
    const cred = readTeleagentCredential({
      apiKey: `operationToken=${portal}`,
      accessToken: sso,
      providerSpecificData: {
        portalToken: "structured-portal",
        operToken: "structured-oper",
        portalUserId: "structured-user",
      },
    });
    expect(cred.portalToken).toBe("structured-portal");
    expect(cred.operToken).toBe("structured-oper");
    expect(cred.portalUserId).toBe("structured-user");
    expect(cred.hasSso).toBe(true);
    expect(cred.hasPortal).toBe(true);
    expect(cred.legacyPortalAsChat).toBe(false);
  });

  it("flags a legacy row whose accessToken is the portal token", () => {
    const cred = readTeleagentCredential({
      apiKey: `operationToken=${portal}`,
      accessToken: portal,
      providerSpecificData: {},
    });
    expect(cred.hasSso).toBe(false);
    expect(cred.legacyPortalAsChat).toBe(true);
    expect(cred.portalToken).toBe(portal);
  });
});

describe("helpers", () => {
  it("decodes payloads and masks user ids without leaking the middle", () => {
    expect(decodeTeleagentJwtPayload(portal)?.userId).toBe("portal-user-123");
    expect(maskTeleagentUserId("portal-user-123")).toBe("por****123");
    expect(maskTeleagentUserId("abcd")).toBe("a****d");
    expect(maskTeleagentUserId("")).toBe("");
  });

  it("builds the portal request cookie with only the two documented keys", () => {
    expect(buildTeleagentRequestCookie({ portalToken: "p", operToken: "o" })).toBe("operToken=o; operationToken=p");
    expect(buildTeleagentRequestCookie({ portalToken: "", operToken: "o" })).toBe("operToken=o");
  });
});
