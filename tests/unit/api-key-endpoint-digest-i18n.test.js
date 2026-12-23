// The Endpoint & Key page's per-key digest must be wired to /api/keys and
// translated in every shipped locale (runtime DOM walker only handles text
// nodes, so the label must pass through translate() explicitly).
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => readFileSync(resolve(root, rel), "utf8");
const locales = readdirSync(resolve(root, "public/i18n/literals")).filter((f) => f.endsWith(".json"));

describe("API key endpoint digest wiring", () => {
  const keysApi = read("src/app/api/keys/route.js");
  const page = read("src/app/(dashboard)/dashboard/endpoint/EndpointPageClient.js");

  it("keys API computes and attaches per-key endpoint digests", () => {
    expect(keysApi).toContain("getAllApiKeyEndpointDigests");
    expect(keysApi).toContain("endpointDigest: endpointDigests[hash] || null");
  });

  it("endpoint page renders one active-model digest above the API keys", () => {
    expect(page).toContain("ActiveModelsDigestCard");
    expect(page).toContain("<ActiveModelsDigestCard keys={keys} keylessDigest={keylessDigest} />");
    // Synced/imported usage has no API key, so it rides beside the per-key
    // digests (keylessDigest) instead of being dropped from the card.
    expect(keysApi).toContain("KEYLESS_DIGEST_BUCKET");
    expect(keysApi).toContain("keylessDigest = digests[KEYLESS_DIGEST_BUCKET] || null");
    expect(keysApi).toContain("delete digests[KEYLESS_DIGEST_BUCKET]");
    expect(keysApi).toContain("return NextResponse.json({ keys: out, keylessDigest });");
    // 2026-12-17: the visible label is "today" again while the digest below
    // keeps counting the rolling 24h window.
    expect(page).toContain('translate("Active model families today")');
    expect(page).not.toContain('translate("Active model families (24h)")');
    expect(page).toContain('translate("requests")');
    expect(page).toContain('translate("tokens")');
    // No key/endpoint grouping remains in the digest: models are flattened
    // across every key and wire path and counted once per (rawModel, provider).
    expect(page).not.toContain("translate(\"API key endpoints today\")");
    expect(page).not.toContain("translate(\"Models used today\")");
    expect(page).not.toContain("<KeyEndpointDigest digest={key.endpointDigest} />");
  });

  it("groups normalized model ids into vendor-family cards with feige logos", () => {
    const start = page.indexOf("const ACTIVE_MODEL_FAMILIES");
    const end = page.indexOf("function translateKeyName", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const cardSource = page.slice(start, end);
    expect(cardSource).toContain("for (const k of keys || [])");
    // The keyless digest (synced usage, no API key) is flattened through the
    // very same loop as the per-key digests.
    expect(cardSource).toContain("if (keylessDigest) digests.push(keylessDigest)");
    expect(cardSource).toContain("for (const digest of digests)");
    expect(cardSource).toContain("for (const e of digest.endpoints || [])");
    expect(cardSource).toContain("for (const m of e.models || [])");
    expect(cardSource).toContain("`${raw}|${m.provider || \"\"}`");
    expect(cardSource).toContain("entry.requests += m.requests || 0");
    expect(cardSource).toContain("entry.tokens += m.tokens || 0");
    expect(cardSource).toContain("b.requests - a.requests || b.tokens - a.tokens");
    expect(cardSource).toContain("ACTIVE_MODEL_FAMILIES");
    expect(cardSource).toContain("activeModelFamily(m.raw, m.display)");
    expect(cardSource).toContain('src={`/providers/feige-${f.icon}.png`}');
    expect(cardSource).toContain("grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3");
    expect(cardSource).toContain('["glm", "zhipu", "GLM"]');
    expect(cardSource).toContain('["qwork", "qwen", "Qwen"]');
    expect(cardSource).not.toContain("translateKeyName");
  });
});

describe("API key endpoint digest i18n", () => {
  it.each(locales.map((f) => [f]))("%s registers the digest label", (file) => {
    const table = JSON.parse(read(`public/i18n/literals/${file}`));
    expect(table["Active models today"], file).toBeTruthy();
    expect(table["Active model families today"], file).toBeTruthy();
    expect(table["requests"], file).toBeTruthy();
    expect(table["tokens"], file).toBeTruthy();
  });

  it.each(locales.map((f) => [f]))("%s really translates the digest metrics", (file) => {
    const table = JSON.parse(read(`public/i18n/literals/${file}`));
    expect(table["requests"], file).not.toBe("requests");
    expect(table["tokens"], file).not.toBe("tokens");
  });

  it("zh-CN / zh-TW really translate the active-model label", () => {
    for (const file of ["zh-CN", "zh-TW"]) {
      const table = JSON.parse(read(`public/i18n/literals/${file}.json`));
      expect(table["Active models today"]).not.toBe("Active models today");
      expect(table["Active model families today"]).not.toBe("Active model families today");
    }
  });
});
