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

  it("endpoint page renders a prominent digest card above the API keys", () => {
    expect(page).toContain("KeyEndpointDigestCard");
    expect(page).toContain("<KeyEndpointDigestCard keys={keys} />");
    expect(page).toContain('translate("Models used today")');
    // The wire path (/v1/...) is plumbing — the card shows models, not paths.
    expect(page).not.toContain("<KeyEndpointDigest digest={key.endpointDigest} />");
  });
});

describe("API key endpoint digest i18n", () => {
  it.each(locales.map((f) => [f]))("%s registers the digest label", (file) => {
    const table = JSON.parse(read(`public/i18n/literals/${file}`));
    expect(table["Active endpoints today"], file).toBeTruthy();
    expect(table["API key endpoints today"], file).toBeTruthy();
    expect(table["Models used today"], file).toBeTruthy();
  });

  it("zh-CN / zh-TW really translate it", () => {
    for (const file of ["zh-CN", "zh-TW"]) {
      const table = JSON.parse(read(`public/i18n/literals/${file}.json`));
      expect(table["Active endpoints today"]).not.toBe("Active endpoints today");
      expect(table["API key endpoints today"]).not.toBe("API key endpoints today");
    }
  });
});
