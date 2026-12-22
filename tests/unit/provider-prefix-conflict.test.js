import { describe, expect, it } from "vitest";
import REGISTRY from "../../open-sse/providers/registry/index.js";
import { checkPrefixConflict, getReservedProviderPrefixes } from "../../src/shared/utils/providerPrefix.js";
import { getProviderNameOwner, getProviderNames } from "../../src/shared/utils/providerNames.js";

/**
 * A custom provider node's prefix is the left half of "prefix/model" in every
 * request. It must not collide with a name the built-in registry already
 * claims, or the router resolves the prefix to the built-in provider and the
 * node is silently bypassed (201 at creation, models listed, requests 404 with
 * "No active credentials for provider: <builtin>" — issue #227 / #228).
 *
 * The registry publishes a provider under FOUR spellings (id, alias, uiAlias,
 * aliases[]). The guard used to read only `id` + `alias` off AI_PROVIDERS,
 * which never carries `aliases[]` at all — so every alias-only spelling was
 * let through.
 */

describe("checkPrefixConflict", () => {
  it("returns null for a fresh, non-colliding prefix", () => {
    expect(checkPrefixConflict("my-api", [])).toBeNull();
  });

  it("rejects a prefix colliding with a built-in provider id", () => {
    const r = checkPrefixConflict("openai", []);
    expect(r).not.toBeNull();
    expect(r.error).toMatch(/conflicts with a built-in provider/);
  });

  it("rejects a prefix colliding with a built-in provider alias", () => {
    const r = checkPrefixConflict("ds", []);
    expect(r).not.toBeNull();
    expect(r.error).toMatch(/conflicts with a built-in provider/);
  });

  it("rejects a prefix used by another existing node", () => {
    const nodes = [
      { id: "node-1", prefix: "dup" },
      { id: "node-2", prefix: "other" },
    ];
    const r = checkPrefixConflict("dup", nodes);
    expect(r).not.toBeNull();
    expect(r.error).toMatch(/already used by another custom provider/);
  });

  it("allows a prefix when it only matches the node being edited (excludeNodeId)", () => {
    const nodes = [
      { id: "node-1", prefix: "myapi" },
      { id: "node-2", prefix: "other" },
    ];
    expect(checkPrefixConflict("myapi", nodes, "node-1")).toBeNull();
  });

  it("treats whitespace-colliding prefixes as duplicates", () => {
    const nodes = [{ id: "node-1", prefix: "  myapi  " }];
    expect(checkPrefixConflict("myapi", nodes)).not.toBeNull();
  });

  it("rejects a built-in id case-insensitively (OPENAI collides with openai)", () => {
    const r = checkPrefixConflict("OPENAI", []);
    expect(r).not.toBeNull();
    expect(r.error).toMatch(/conflicts with a built-in provider/);
  });

  it("rejects a built-in alias case-insensitively (DS collides with ds)", () => {
    const r = checkPrefixConflict("DS", []);
    expect(r).not.toBeNull();
    expect(r.error).toMatch(/conflicts with a built-in provider/);
  });

  it("rejects a duplicate node prefix case-insensitively (MyAPI vs myapi)", () => {
    const nodes = [{ id: "node-1", prefix: "myapi" }];
    const r = checkPrefixConflict("MyAPI", nodes);
    expect(r).not.toBeNull();
    expect(r.error).toMatch(/already used by another custom provider/);
  });

  it("names the conflicting built-in provider in the error", () => {
    const r = checkPrefixConflict("gweb", []);
    expect(r).not.toBeNull();
    expect(r.error).toContain("gemini-web");
  });
});

describe("alias-only prefixes (issue #227 / #228)", () => {
  // Every spelling the registry publishes must be reserved. The regression:
  // `aliases[]` never reached AI_PROVIDERS, so these were accepted at
  // creation and then hijacked at request time.
  it("rejects the alias-only prefixes reported in the issue", () => {
    for (const prefix of ["gweb", "sf", "vn", "th", "b.ai", "b-ai", "ernie", "du", "ms", "lx"]) {
      const r = checkPrefixConflict(prefix, []);
      expect(r, `prefix "${prefix}" must be rejected`).not.toBeNull();
      expect(r.error).toMatch(/conflicts with a built-in provider/);
    }
  });

  it("rejects EVERY registry spelling, including all aliases[] entries", () => {
    const failures = [];
    for (const entry of REGISTRY) {
      const spellings = [
        entry.id,
        entry.alias,
        entry.uiAlias,
        ...(Array.isArray(entry.aliases) ? entry.aliases : []),
      ].filter(Boolean);
      for (const s of spellings) {
        if (!checkPrefixConflict(s, [])) failures.push(`${entry.id}: ${s}`);
      }
    }
    expect(failures, `unreserved spellings:\n${failures.join("\n")}`).toEqual([]);
  });

  it("keeps the guard and the request router in sync", () => {
    // The router resolves a prefix through id / alias / aliases[]; the guard
    // must reserve at least that whole set, or a node can be created with a
    // prefix the router will steal.
    const routerNames = new Set();
    for (const entry of REGISTRY) {
      if (entry.id) routerNames.add(entry.id.toLowerCase());
      if (entry.alias) routerNames.add(entry.alias.toLowerCase());
      for (const a of Array.isArray(entry.aliases) ? entry.aliases : []) {
        routerNames.add(a.toLowerCase());
      }
    }
    const reserved = getReservedProviderPrefixes();
    const missing = [...routerNames].filter((n) => !reserved.has(n));
    expect(missing, `router resolves these but the guard allows them:\n${missing.join("\n")}`).toEqual([]);
  });

  it("lets a node keep its own (already conflicting) prefix while editing", () => {
    // A node created before the guard knew about the name must stay editable,
    // otherwise the user cannot rename it out of the conflict.
    const nodes = [{ id: "node-1", prefix: "gweb" }];
    expect(checkPrefixConflict("gweb", nodes, "node-1")).toBeNull();
    // …but changing it TO a reserved name is still rejected.
    expect(checkPrefixConflict("sf", nodes, "node-1")).not.toBeNull();
  });
});

describe("provider name universe", () => {
  it("maps a name to the provider that owns it", () => {
    expect(getProviderNameOwner("gweb")).toBe("gemini-web");
    expect(getProviderNameOwner("openai")).toBe("openai");
    expect(getProviderNameOwner("not-a-provider")).toBeNull();
  });

  it("is case-insensitive", () => {
    expect(getProviderNameOwner("GWEB")).toBe("gemini-web");
    expect(getReservedProviderPrefixes().has("gweb")).toBe(true);
  });

  it("covers the local xmtp alias override", () => {
    // src/sse/services/model.js maps xmtp → xiaomi-tokenplan locally.
    expect(getReservedProviderPrefixes().has("xmtp")).toBe(true);
  });

  it("exposes a cached, stable universe", () => {
    const a = getProviderNames();
    const b = getProviderNames();
    expect(a).toBe(b);
    expect(a.names.size).toBeGreaterThan(100);
  });
});
