// Loomy 2.0 Core credential compatibility: pasting a short-lived
// `/api/workspace/auth/model-session` result into a connection must switch chat
// to Bearer on that credential's baseUrl, while an ordinary 1.x session keeps
// the existing Bearer-on-registry-endpoint / token-on-models behavior.
import { describe, it, expect } from "vitest";
import { loomyCoreTransportFromPsd, LOOMY_LEGACY_CHAT_URL } from "../../src/sse/services/loomyCoreCredential.js";

const future = () => Date.now() + 3600_000;

describe("loomyCoreTransportFromPsd", () => {
  it("keeps the 1.x behavior for a normal CD-synced session", () => {
    expect(loomyCoreTransportFromPsd({ token: "14day-session" })).toBeNull();
    expect(loomyCoreTransportFromPsd({})).toBeNull();
    expect(loomyCoreTransportFromPsd(null)).toBeNull();
  });

  it("maps a 2.0 Core credential to Bearer on its own baseUrl", () => {
    const mapped = loomyCoreTransportFromPsd({
      loomyCoreSession: {
        session: "core-short-lived",
        baseUrl: "https://loomyad.xunfei.cn/api/v1",
        expiresAt: future(),
      },
    });
    expect(mapped?.token).toBe("core-short-lived");
    expect(mapped?.runtimeTransport).toEqual({
      baseUrl: LOOMY_LEGACY_CHAT_URL,
      format: "openai",
      auth: { combined: true, header: "Authorization", scheme: "bearer" },
    });
  });

  it("accepts an accessToken alias and a custom https baseUrl", () => {
    const mapped = loomyCoreTransportFromPsd({
      loomyCoreSession: { accessToken: "abc", baseUrl: "https://loomyad-alt.xfinfr.com/api/v1/", expiresAt: future() },
    });
    expect(mapped?.token).toBe("abc");
    expect(mapped?.runtimeTransport.baseUrl).toBe("https://loomyad-alt.xfinfr.com/api/v1/chat/completions");
  });

  it("ignores expired or incomplete Core credentials (never route with a dead session)", () => {
    expect(loomyCoreTransportFromPsd({ loomyCoreSession: { session: "old", expiresAt: Date.now() - 1000 } })).toBeNull();
    expect(loomyCoreTransportFromPsd({ loomyCoreSession: { expiresAt: future() } })).toBeNull();
    expect(loomyCoreTransportFromPsd({ loomyCoreSession: "not-an-object" })).toBeNull();
  });

  it("accepts a pasted session with no expiresAt rather than falling back to a stale 1.x token", () => {
    const mapped = loomyCoreTransportFromPsd({ loomyCoreSession: { session: "pasted-no-expiry" } });
    expect(mapped?.token).toBe("pasted-no-expiry");
    expect(mapped?.runtimeTransport.baseUrl).toBe(LOOMY_LEGACY_CHAT_URL);
  });
});
