import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import alicodeIntl from "../../open-sse/providers/registry/alicode-intl.js";
import volcengineArk from "../../open-sse/providers/registry/volcengine-ark.js";

const rootDir = resolve(__dirname, "../..");
const read = (rel) => readFileSync(resolve(rootDir, rel), "utf8");

describe("v1.9.0 pre-release provider & OAuth fixes (#3158)", () => {
  it("fixes alicode-intl soft-404 and volcengine-ark API-host website URLs", () => {
    expect(alicodeIntl.display.website).toBe("https://modelstudio.console.alibabacloud.com/");
    expect(alicodeIntl.display.notice.apiKeyUrl).toBe("https://modelstudio.console.alibabacloud.com/");
    expect(volcengineArk.display.website).toBe("https://www.volcengine.com/product/ark");
  });

  it("keeps grok-cli in POST /poll noPkceProviders and forwards extraData in the PKCE fallback branch", () => {
    const route = read("src/app/api/oauth/[provider]/[action]/route.js");
    const noPkceMatch = route.match(/const noPkceProviders = \[([^\]]+)\]/);
    expect(noPkceMatch).toBeTruthy();
    expect(noPkceMatch[1]).toContain('"grok-cli"');
    expect(route).toContain("pollForToken(provider, deviceCode, codeVerifier, extraData)");
  });

  it("passes extraData for qoder-cn, qwenwork*, and minimax-code* in OAuthModal", () => {
    const modal = read("src/shared/components/OAuthModal.js");
    expect(modal).toContain('provider === "qoder" || provider === "qoder-cn"');
    expect(modal).toContain('provider === "qwenwork" || provider === "qwenwork-cn"');
    expect(modal).toContain("_qwenworkMachineId: data._qwenworkMachineId");
    expect(modal).toContain('provider === "minimax-code" || provider === "minimax-code-global"');
    expect(modal).toContain("_minimaxPollByUser: data._minimaxPollByUser");
  });

  it("handles trae-cn consistently across OAuth route and modal cleanup", () => {
    const route = read("src/app/api/oauth/[provider]/[action]/route.js");
    const modal = read("src/shared/components/OAuthModal.js");
    expect(route).toContain('if (provider === "trae" || provider === "trae-cn") clearTraeSession(state);');
    expect(route).toContain('if (provider === "trae" || provider === "trae-cn") stopTraeProxy();');
    expect(route).toContain('if (provider === "trae" || provider === "trae-cn" || provider === "windsurf")');
    expect(modal.match(/provider === "trae" \|\| provider === "trae-cn"/g)?.length || 0).toBeGreaterThanOrEqual(2);
  });
});
