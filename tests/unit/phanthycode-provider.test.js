/**
 * PhanthyCode provider: registry wiring, OAuth PKCE paste-code shape,
 * desktop proof signing (ed25519 canonicals), device registration,
 * inference-token exchange, catalog and usage mapping.
 * Protocol per PROTOCOL-INFERENCE.md (magpie-PhanthyCode, MIT).
 * No network: fetch is stubbed / injected.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import crypto from "crypto";

const mockProxyAwareFetch = vi.fn();
vi.mock("../../open-sse/utils/proxyFetch.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    proxyAwareFetch: (...args) => mockProxyAwareFetch(...args),
  };
});

import REGISTRY from "../../open-sse/providers/registry/index.js";
import { PROVIDERS, PROVIDER_OAUTH } from "../../open-sse/providers/index.js";
import {
  generateEd25519KeyPair,
  installationIdFromPublicKey,
  deviceCanonical,
  v1Canonical,
  inferenceCanonical,
  signCanonical,
  verifyCanonical,
  sha256B64Url,
} from "../../open-sse/shared/phanthycode/proof.js";
import {
  createPhanthyDevice,
  ensurePhanthyDevice,
  getPhanthyInferenceToken,
  phanthyDeviceData,
  refreshPhanthyToken,
  clearPhanthyInferenceTokenCache,
} from "../../open-sse/shared/phanthycode/auth.js";
import { normalizePhanthyCodeModels } from "../../open-sse/services/phanthycodeModels.js";
import { getPhanthyCodeUsage } from "../../open-sse/services/usage/phanthycode.js";
import phanthycodeOAuth from "../../src/lib/oauth/providers/phanthycode.js";

describe("PhanthyCode registry", () => {
  const entry = REGISTRY.find((e) => e.id === "phanthycode");
  it("is an OAuth provider with paste-code client config", () => {
    expect(entry).toBeDefined();
    expect(entry.alias).toBe("pc");
    expect(entry.category).toBe("oauth");
    expect(entry.hasOAuth).toBe(true);
    expect(entry.transport.baseUrl).toBe("https://code.phanthy.com/v1/messages?beta=true");
    expect(entry.passthroughModels).toBe(true);
    expect(entry.oauth.clientId).toBe("phanthy-code-cli");
    expect(entry.oauth.authorizeUrl).toBe("https://code.phanthy.com/oauth/authorize");
    expect(entry.oauth.tokenUrl).toBe("https://code.phanthy.com/oauth/token");
    expect(entry.oauth.scope).toContain("user:inference");
    expect(PROVIDER_OAUTH["phanthycode"]).toEqual(entry.oauth);
    expect(PROVIDERS["phanthycode"].format).toBe("claude");
    expect(entry.models.map((m) => m.id)).toContain("Phai-A1");
    expect(entry.models).toHaveLength(19);
  });

  it("keeps the published credit multiplier on the registry rows", () => {
    // The detail page and the model picker render their multiplier badges
    // straight off the registry entry — dropping the field here left the
    // whole roster badge-less until a live catalogue landed.
    const byId = Object.fromEntries(entry.models.map((m) => [m.id, m]));
    expect(byId["kimi-k3"].rateMultiplier).toBe(1);
    expect(byId["Phano-6.3a"].rateMultiplier).toBe(1.33);
    expect(byId["Phai-A1"].rateMultiplier).toBe(0);
    expect(byId["Phanthy-fast"].promotion?.badge?.zh).toBe("限时免费");
  });

  it("points both Get API Key entry points at the referral landing page", () => {
    // The dashboard renders two "Get API Key" links from the registry
    // (provider page header + notice banner); both read apiKeyUrl, so the
    // referral must live there or a signup started from this dashboard
    // loses the referral credit.
    const REFERRAL = "https://code.phanthy.com/r/j40NSFn5FSIA7AvmRxeMnZ722I7U3u5w";
    expect(entry.display.notice.apiKeyUrl).toBe(REFERRAL);
    expect(entry.display.notice.signupUrl).toBe(REFERRAL);
    expect(entry.display.notice.apiKeyUrl).toMatch(/^https:\/\/code\.phanthy\.com\/r\/[A-Za-z0-9_-]+$/);
  });
});

describe("proof canonicals", () => {
  it("installationId derives from raw identity public key", () => {
    const { publicKey } = generateEd25519KeyPair();
    const der = Buffer.from(publicKey, "base64url");
    expect(der.length).toBe(44);
    const expected = "di_" + crypto.createHash("sha256").update(der.subarray(12)).digest("base64url");
    expect(installationIdFromPublicKey(publicKey)).toBe(expected);
  });

  it("device canonical is 7 LF segments with inference key fifth", () => {
    const c = deviceCanonical({
      accountScope: "scope", installationId: "di_x",
      publicKey: "idpub", inferencePublicKey: "infpub",
      timestamp: "123", nonce: "n",
    });
    expect(c.split("\n")).toEqual([
      "desktop-device-v1", "scope", "di_x", "idpub", "infpub", "123", "n",
    ]);
  });

  it("v1 canonical keeps method verbatim and hashes body", () => {
    const c = v1Canonical({
      method: "POST", upstreamPath: "/api/oauth/activities/summary",
      timestamp: "1", nonce: "n", body: "{}", idempotencyKey: "",
    });
    expect(c.split("\n")).toEqual([
      "v1", "POST", "/api/oauth/activities/summary", "1", "n", sha256B64Url("{}"), "",
    ]);
  });

  it("inference canonical is 12 segments, method uppercased, tails kept", () => {
    const c = inferenceCanonical({
      method: "post", pathname: "/v1/messages",
      timestamp: "1", nonce: "n", body: "{}", authorization: "Bearer t",
      inferenceToken: "jwt",
    });
    const parts = c.split("\n");
    expect(parts).toHaveLength(12);
    expect(parts[0]).toBe("desktop-inference-v2");
    expect(parts[1]).toBe("POST");
    expect(parts[5]).toBe(sha256B64Url("{}"));
    expect(parts[6]).toBe(sha256B64Url("Bearer t"));
    expect(parts[7]).toBe(sha256B64Url("jwt"));
    expect(parts.slice(8)).toEqual(["", "", "", ""]);
  });

  it("sign/verify round-trips and rejects tampering", () => {
    const { publicKey, privateKey } = generateEd25519KeyPair();
    const sig = signCanonical(privateKey, "hello\nworld");
    expect(verifyCanonical(publicKey, "hello\nworld", sig)).toBe(true);
    expect(verifyCanonical(publicKey, "hello\nworle", sig)).toBe(false);
  });
});

function jsonRes(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  };
}

describe("device registration + inference token", () => {
  afterEach(() => clearPhanthyInferenceTokenCache());

  it("registers once, then exchanges inference token with v1 signature", async () => {
    const calls = [];
    const fetchImpl = vi.fn(async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith("/api/oauth/profile")) {
        return jsonRes({ account: { uuid: "scope-1" }, organization: { name: "PhanthyCode" } });
      }
      if (url.endsWith("/desktop-installations/register")) return jsonRes({ ok: true });
      if (url.endsWith("/activities/summary")) {
        const psd = JSON.parse(calls.find((c) => c.url.endsWith("/register")).init.body);
        const payload = Buffer.from(JSON.stringify({
          proof_version: 2,
          inference_public_key: psd.inference_public_key,
          exp: Math.floor(Date.now() / 1000) + 180,
        })).toString("base64url");
        return jsonRes({ desktop_inference_token: `h.${payload}.s` });
      }
      throw new Error("unexpected " + url);
    });
    const credentials = { accessToken: "at", providerSpecificData: createPhanthyDevice() };
    const { providerSpecificData: psd } = await ensurePhanthyDevice(credentials, { fetchImpl });
    expect(psd.phanthyAccountScope).toBe("scope-1");
    expect(psd.phanthyRegisteredAt).toBeTruthy();
    expect(psd.phanthyIdentitySecret).toBeTruthy();
    // register body field order + device signature verifies
    const reg = calls.find((c) => c.url.endsWith("/register"));
    const body = JSON.parse(reg.init.body);
    expect(Object.keys(body)).toEqual([
      "public_key", "edition", "platform", "version",
      "device_public_key", "device_signature", "inference_public_key",
    ]);
    expect(body.public_key).not.toBe(body.device_public_key);
    expect(reg.init.headers["idempotency-key"]).toBe(`register:${psd.phanthyInstallationId}`);
    expect(reg.init.headers["user-agent"]).toBe("phanthy-code-cli/2.51.0");

    const token = await getPhanthyInferenceToken(credentials, { fetchImpl });
    expect(token.split(".")).toHaveLength(3);
    const summary = calls.find((c) => c.url.endsWith("/activities/summary"));
    expect(summary.init.headers["x-desktop-signature"]).toBeTruthy();
    expect(summary.init.headers["idempotency-key"]).toBeUndefined();
    // second call hits cache
    const before = calls.length;
    await getPhanthyInferenceToken(credentials, { fetchImpl });
    expect(calls.length).toBe(before);
  });

  it("409 conflict records cooldown and stops registering", async () => {
    const fetchImpl = vi.fn(async (url) => {
      if (url.endsWith("/api/oauth/profile")) return jsonRes({ account: { uuid: "s" } });
      return jsonRes({ error: { code: "desktop_installation_conflict" } }, 409);
    });
    const credentials = { accessToken: "at", providerSpecificData: createPhanthyDevice() };
    await expect(ensurePhanthyDevice(credentials, { fetchImpl })).rejects.toThrow();
    expect(credentials.providerSpecificData.phanthyRegisterConflictAt).toBeTruthy();
    const n = fetchImpl.mock.calls.length;
    await expect(ensurePhanthyDevice(credentials, { fetchImpl })).rejects.toThrow();
    expect(fetchImpl.mock.calls.length).toBe(n);
  });
});

describe("refresh", () => {
  it("form-encodes, keeps old refresh token when not rotated", async () => {
    const fetchImpl = vi.fn(async () => jsonRes({ access_token: "new-at", expires_in: 3600 }));
    const r = await refreshPhanthyToken("old-rt", null, null, fetchImpl);
    expect(r.accessToken).toBe("new-at");
    expect(r.refreshToken).toBe("old-rt");
    const body = new URLSearchParams(fetchImpl.mock.calls[0][1].body);
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("client_id")).toBe("phanthy-code-cli");
    expect(body.get("scope")).toContain("user:inference");
  });

  it("classifies invalid_grant in both error shapes", async () => {
    const f1 = vi.fn(async () => jsonRes({ error: "invalid_grant" }, 400));
    expect((await refreshPhanthyToken("rt1", null, null, f1)).error).toBe("invalid_grant");
    const f2 = vi.fn(async () => jsonRes({ error: { code: "invalid_grant" } }, 400));
    expect((await refreshPhanthyToken("rt2", null, null, f2)).error).toBe("invalid_grant");
  });
});

describe("OAuth paste-code flow", () => {
  it("buildAuthUrl carries code=true and PKCE", () => {
    const url = new URL(phanthycodeOAuth.buildAuthUrl(
      { clientId: "phanthy-code-cli", authorizeUrl: "https://code.phanthy.com/oauth/authorize",
        scope: "user:inference", codeChallengeMethod: "S256" },
      "https://code.phanthy.com/oauth/code/success", "state1", "challenge1",
    ));
    expect(url.searchParams.get("code")).toBe("true");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("code_challenge")).toBe("challenge1");
    expect(url.searchParams.get("redirect_uri")).toBe("https://code.phanthy.com/oauth/code/success");
  });

  it("exchangeToken splits code#state and form-encodes", async () => {
    const original = global.fetch;
    global.fetch = vi.fn(async () => jsonRes({ access_token: "at", refresh_token: "rt", expires_in: 1800 }));
    try {
      const tokens = await phanthycodeOAuth.exchangeToken(
        { clientId: "phanthy-code-cli", tokenUrl: "https://code.phanthy.com/oauth/token" },
        "thecode#thestate", "https://code.phanthy.com/oauth/code/success", "verifier", "state1",
      );
      expect(tokens.access_token).toBe("at");
      const body = new URLSearchParams(global.fetch.mock.calls[0][1].body);
      expect(body.get("code")).toBe("thecode");
      expect(body.get("state")).toBe("thestate");
      expect(body.get("code_verifier")).toBe("verifier");
    } finally {
      global.fetch = original;
    }
  });
});

describe("catalog normalization", () => {
  it("requires schema_version 1 and applies context fallback chain", () => {
    expect(normalizePhanthyCodeModels({ schema_version: 2, models: [] })).toBeNull();
    const models = normalizePhanthyCodeModels({
      schema_version: 1,
      models: [
        { id: "Phai-A1", label: "Phai A1", context_window: 1048576, limits: { max_output_tokens: 128000 } },
        { id: "x", context_window_tokens: 262144 },
        { label: "no-id" },
      ],
    });
    expect(models.map((m) => m.id)).toEqual(["Phai-A1", "x"]);
    expect(models[0].contextWindow).toBe(1048576);
    expect(models[1].contextWindow).toBe(262144);
  });
});

describe("inference headers", () => {
  it("always sends x-request-id + anthropic-version and signs segment 9", async () => {
    const { inferenceHeaders } = await import("../../open-sse/shared/phanthycode/proof.js");
    const { publicKey, privateKey } = generateEd25519KeyPair();
    const body = JSON.stringify({ model: "Phai-A1", max_tokens: 16, messages: [{ role: "user", content: "hello" }] });
    const headers = inferenceHeaders({
      accessToken: "at", inferenceToken: "jwt", inferenceSecret: privateKey, body,
    });
    expect(headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(headers["x-claude-code-session-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    expect(headers["anthropic-beta"]).toBe("claude-code-20250219");
    expect(headers["user-agent"]).toBe("claude-cli/2.1.92 (external, cli)");
    expect(headers["x-phanthy-desktop-session"]).toBe("jwt");
    const canonical = inferenceCanonical({
      method: "POST", pathname: "/v1/messages",
      timestamp: headers["x-phanthy-proof-timestamp"],
      nonce: headers["x-phanthy-proof-nonce"],
      body, authorization: "Bearer at", inferenceToken: "jwt",
      requestId: headers["x-request-id"],
      sessionId: headers["x-claude-code-session-id"],
    });
    expect(verifyCanonical(publicKey, canonical, headers["x-phanthy-proof-signature"])).toBe(true);
  });
});

describe("device nesting compatibility and read-only usage", () => {
  it("phanthyDeviceData unwraps legacy nested providerSpecificData and prefers top-level device", () => {
    const legacy = createPhanthyDevice();
    const unwrapped = phanthyDeviceData({
      providerSpecificData: { customMeta: "keep", providerSpecificData: legacy },
    });
    expect(unwrapped.phanthyInstallationId).toBe(legacy.phanthyInstallationId);
    expect(unwrapped.phanthyIdentitySecret).toBe(legacy.phanthyIdentitySecret);
    expect(unwrapped.customMeta).toBe("keep");

    const fresh = createPhanthyDevice();
    const preferred = phanthyDeviceData({
      providerSpecificData: { ...fresh, providerSpecificData: legacy },
    });
    expect(preferred.phanthyInstallationId).toBe(fresh.phanthyInstallationId);
  });

  it("postExchange stores unwrapped device fields directly on providerSpecificData", async () => {
    mockProxyAwareFetch.mockReset().mockImplementation(async (url) => {
      if (String(url).endsWith("/api/oauth/profile")) {
        return jsonRes({ account: { uuid: "scope-post" } });
      }
      if (String(url).endsWith("/desktop-installations/register")) return jsonRes({ ok: true });
      throw new Error("unexpected " + url);
    });
    const psd = await phanthycodeOAuth.postExchange({ access_token: "at" });
    expect(psd.phanthyInstallationId).toMatch(/^di_/);
    expect(psd.phanthyRegisteredAt).toBeTruthy();
    expect(psd.providerSpecificData).toBeUndefined();
    expect(mockProxyAwareFetch).toHaveBeenCalledTimes(2);
  });

  it("getPhanthyCodeUsage stays read-only and never triggers daily-login claim", async () => {
    const calledUrls = [];
    const fetchImpl = vi.fn(async (url) => {
      calledUrls.push(String(url));
      if (String(url).includes("/api/oauth/usage/summary")) {
        return jsonRes({ plan: { name: "Free", expires_at: "2027-01-31T00:00:00Z" } });
      }
      if (String(url).includes("/api/oauth/rewards")) {
        return jsonRes({ wallet: { availablePoints: 1200, totalPoints: 3000 } });
      }
      throw new Error("unexpected " + url);
    });
    const device = createPhanthyDevice();
    const res = await getPhanthyCodeUsage("at", { fetchImpl }, { accessToken: "at", providerSpecificData: device });
    expect(calledUrls.some((u) => u.includes("daily-login/claim"))).toBe(false);
    expect(res.plan).toBe("Free");
    expect(res.quotas["积分"].remaining).toBe(1200);
    expect(res.quotas["积分"].total).toBe(3000);
  });
});
