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
    // 2026-12-11 (user口径): the digest counts a rolling 24h window, not the
    // calendar day — the label says so too.
    expect(page).toContain('translate("Active model families (24h)")');
    expect(page).not.toContain('translate("Active model families today")');
    expect(page).toContain('translate("requests")');
    expect(page).toContain('translate("tokens")');
    // No key/endpoint grouping remains in the digest: models are flattened
    // across every key and wire path and counted once per (rawModel, provider).
    expect(page).not.toContain("translate(\"API key endpoints today\")");
    expect(page).not.toContain("translate(\"Models used today\")");
    expect(page).not.toContain("<KeyEndpointDigest digest={key.endpointDigest} />");
  });

  it("groups normalized model ids into vendor-family cards with feige logos", () => {
    const familyModule = read("src/shared/utils/modelFamily.js");
    const start = page.indexOf("function ActiveModelsDigestCard");
    const end = page.indexOf("function translateKeyName", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const cardSource = page.slice(start, end);
    expect(page).toContain('import { activeModelFamily, getFamilyKindMeta } from "@/shared/utils/modelFamily";');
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
    expect(cardSource).toContain("activeModelFamily(m.raw, m.display)");
    expect(cardSource).toContain("iconSrc: f.iconSrc || null");
    expect(cardSource).toContain('iconClassName: f.iconClassName || ""');
    expect(cardSource).toContain("kind: f.kind || null");
    expect(cardSource).toContain("const kindMeta = getFamilyKindMeta(f.kind);");
    expect(cardSource).toContain("const iconSrc = f.iconSrc || (f.icon ? `/providers/feige-${f.icon}.png` : null);");
    expect(cardSource).toContain("src={iconSrc}");
    expect(cardSource).toContain("translate(kindMeta.label)");
    expect(cardSource).toContain("grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3");
    expect(familyModule).toContain("export const ACTIVE_MODEL_FAMILIES");
    expect(familyModule).toContain('["glm", "zhipu", "GLM"]');
    expect(familyModule).toContain('["grok", "xai", "Grok"]');
    expect(familyModule).toContain('["agnes", "agnes-ai", "Agnes"]');
    expect(familyModule).toContain('["qwork", "qwen", "Qwen"]');
    expect(familyModule).toContain('["drex", "drex", "Drex"]');
    expect(familyModule).toContain('["jev", null, "Jev"]');
    expect(familyModule).toContain('["codiv", "codiv", "Codiv"]');
    expect(familyModule).toContain('["v1m", "v1m", "v1m"]');
    expect(familyModule).toContain('["thx", "thx", "THX"]');
    expect(familyModule).toContain('["rerank", null, "Rerank"]');
    expect(cardSource).not.toContain("translateKeyName");
  });
});

describe("API key endpoint digest i18n", () => {
  it.each(locales.map((f) => [f]))("%s registers the digest label", (file) => {
    const table = JSON.parse(read(`public/i18n/literals/${file}`));
    expect(table["Active models today"], file).toBeTruthy();
    expect(table["Active model families (24h)"], file).toBeTruthy();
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
      expect(table["Active model families (24h)"]).not.toBe("Active model families (24h)");
      expect(table["Decision"], file).toBeTruthy();
      expect(table["Rerank"], file).toBeTruthy();
      expect(table["Decision"], file).not.toBe("Decision");
      expect(table["Rerank"], file).not.toBe("Rerank");
    }
  });
});
