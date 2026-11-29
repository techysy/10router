import { describe, it, expect } from "vitest";
import { resolveEndpointAuthHeaders } from "../../src/shared/utils/endpointAuthHeaders.js";

describe("resolveEndpointAuthHeaders (Issue #92)", () => {
  const defaultHeaders = {
    "Content-Type": "application/json",
    "Authorization": "Bearer my-secret-key-123",
  };

  it("returns default headers when authHeaders is missing, null, or empty", () => {
    expect(resolveEndpointAuthHeaders(null, "models", "my-secret-key-123", defaultHeaders)).toEqual(defaultHeaders);
    expect(resolveEndpointAuthHeaders(undefined, "models", "my-secret-key-123", defaultHeaders)).toEqual(defaultHeaders);
    expect(resolveEndpointAuthHeaders({}, "models", "my-secret-key-123", defaultHeaders)).toEqual(defaultHeaders);
    expect(resolveEndpointAuthHeaders({ chat: { "x-custom": "1" } }, "models", "my-secret-key-123", defaultHeaders)).toEqual(defaultHeaders);
  });

  it("replaces {apiKey} placeholder and strips default Authorization when template defines custom token header (Loomy case)", () => {
    const authHeaders = {
      models: {
        token: "{apiKey}",
      },
    };

    const result = resolveEndpointAuthHeaders(authHeaders, "models", "loomy-session-token-xyz", defaultHeaders);

    expect(result).toEqual({
      "Content-Type": "application/json",
      token: "loomy-session-token-xyz",
    });
    expect(result.Authorization).toBeUndefined();
  });

  it("supports {token} placeholder as alias to {apiKey}", () => {
    const authHeaders = {
      models: {
        "x-api-token": "{token}",
      },
    };

    const result = resolveEndpointAuthHeaders(authHeaders, "models", "my-token-456", defaultHeaders);

    expect(result).toEqual({
      "Content-Type": "application/json",
      "x-api-token": "my-token-456",
    });
    expect(result.Authorization).toBeUndefined();
  });

  it("preserves Authorization header if the template explicitly specifies it", () => {
    const authHeaders = {
      models: {
        Authorization: "Token {apiKey}",
        "x-client": "10router",
      },
    };

    const result = resolveEndpointAuthHeaders(authHeaders, "models", "custom-key-789", defaultHeaders);

    expect(result).toEqual({
      "Content-Type": "application/json",
      Authorization: "Token custom-key-789",
      "x-client": "10router",
    });
  });

  it("handles empty apiKey safely", () => {
    const authHeaders = {
      models: {
        token: "{apiKey}",
      },
    };

    const result = resolveEndpointAuthHeaders(authHeaders, "models", "", defaultHeaders);

    expect(result.token).toBe("");
    expect(result.Authorization).toBeUndefined();
  });
});

// Issue #180: only "models" is consumed at request time. Save paths normalize
// authHeaders and surface dropped keys as a warning, instead of persisting a
// "chat"/"responses" key that is accepted, echoed and silently does nothing.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  normalizeAuthHeaders,
  droppedAuthHeaderEndpoints,
  authHeadersDropWarning,
} from "../../src/shared/utils/endpointAuthHeaders.js";

describe("authHeaders save-time normalization (Issue #180)", () => {
  it("keeps only consumed endpoint keys", () => {
    expect(normalizeAuthHeaders({ models: { token: "{apiKey}" }, responses: { Authorization: "Bearer x" } }))
      .toEqual({ models: { token: "{apiKey}" } });
    expect(normalizeAuthHeaders({ models: { token: "{apiKey}" } }))
      .toEqual({ models: { token: "{apiKey}" } });
  });

  it("drops non-object values and returns null when nothing usable remains", () => {
    expect(normalizeAuthHeaders({ responses: { Authorization: "Bearer x" } })).toBeNull();
    expect(normalizeAuthHeaders({ models: "not-an-object" })).toBeNull();
    expect(normalizeAuthHeaders(null)).toBeNull();
    expect(normalizeAuthHeaders(undefined)).toBeNull();
  });

  it("reports which unknown endpoint keys would be dropped", () => {
    expect(droppedAuthHeaderEndpoints({ models: {}, responses: {}, chat: {} })).toEqual(["responses", "chat"]);
    expect(droppedAuthHeaderEndpoints({ models: {} })).toEqual([]);
    expect(droppedAuthHeaderEndpoints(null)).toEqual([]);
    expect(droppedAuthHeaderEndpoints(undefined)).toEqual([]);
  });

  it("builds the shared warning string naming the endpoint and the surviving one", () => {
    const w = authHeadersDropWarning(["responses"]);
    expect(w).toContain("responses");
    expect(w).toContain("models");
  });

  it("both node save paths normalize authHeaders and surface the warning (source contract)", () => {
    for (const p of ["src/app/api/provider-nodes/route.js", "src/app/api/provider-nodes/[id]/route.js"]) {
      const src = readFileSync(resolve(__dirname, "../../", p), "utf8");
      // Asserting usage alone let a missing import ship green once — pin the
      // import list alongside the call sites.
      expect(src).toContain('from "@/shared/utils/endpointAuthHeaders"');
      expect(src).toContain("normalizeAuthHeaders(");
      expect(src).toContain("authHeadersDropWarning(");
    }
  });
});
