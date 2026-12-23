/**
 * All 11 daily check-in / credit-claim schedulers must treat manually disabled
 * connections (`isActive === false`) as eligible: pausing a connection stops
 * inference routing, not daily credit claims.
 *
 * Non-user-disabled guards (external push-only rows, missing credentials,
 * wrong site/realm, needs-reauth cooldown, quworkTokenOnly) must remain intact.
 */

import { describe, it, expect } from "vitest";
import { isEligibleMinimaxConnection } from "../../src/sse/services/minimaxCheckin.js";
import { isEligibleTraeConnection } from "../../src/sse/services/traeCheckin.js";
import { isEligibleAutoclawConnection } from "../../src/sse/services/autoclawCheckin.js";
import { isEligibleLingxiConnection } from "../../src/sse/services/lingxiCheckin.js";
import { isEligibleQuworkConnection } from "../../src/sse/services/quworkCheckin.js";
import { isEligibleLobsterAIConnection } from "../../src/sse/services/lobsteraiCheckin.js";
import {
  isEligibleCbcnConnection,
  isEligibleCbIntlConnection,
} from "../../src/sse/services/codebuddyCheckin.js";
import { isEligibleMeooConnection } from "../../src/sse/services/meooCheckin.js";
import { isEligibleQoderConnection } from "../../src/sse/services/qoderCheckin.js";
import { isEligibleXiaohuanxiongConnection } from "../../src/sse/services/xiaohuanxiongCheckin.js";

function makeToken(claims) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  return `${b64({ alg: "none", typ: "JWT" })}.${b64(claims)}.sig`;
}

describe("manually disabled connections (isActive: false) remain eligible for check-in", () => {
  it("MiniMax Code (CN & global)", () => {
    expect(isEligibleMinimaxConnection({ provider: "minimax-code", accessToken: "at", isActive: false })).toBe(true);
    expect(isEligibleMinimaxConnection({ provider: "minimax-code-global", accessToken: "at", isActive: false })).toBe(true);
    expect(isEligibleMinimaxConnection({ provider: "minimax-free", accessToken: "at", isActive: false })).toBe(false);
    expect(isEligibleMinimaxConnection({ provider: "minimax-code", accessToken: "", isActive: false })).toBe(false);
  });

  it("Trae CN (legacy trae with site=cn included, intl excluded)", () => {
    expect(isEligibleTraeConnection({ provider: "trae-cn", accessToken: "at", isActive: false })).toBe(true);
    expect(isEligibleTraeConnection({ provider: "trae", accessToken: "at", isActive: false, providerSpecificData: { site: "cn" } })).toBe(true);
    expect(isEligibleTraeConnection({ provider: "trae", accessToken: "at", isActive: false, providerSpecificData: { site: "intl" } })).toBe(false);
    expect(isEligibleTraeConnection({ provider: "trae-cn", accessToken: "", isActive: false })).toBe(false);
  });

  it("AutoClaw (intl & CN)", () => {
    expect(isEligibleAutoclawConnection({ provider: "autoclaw", accessToken: "at", isActive: false })).toBe(true);
    expect(isEligibleAutoclawConnection({ provider: "autoclaw-cn", refreshToken: "rt", isActive: false })).toBe(true);
    expect(isEligibleAutoclawConnection({ provider: "autoclaw", accessToken: "at", isActive: false, external: true })).toBe(false);
    expect(isEligibleAutoclawConnection({ provider: "autoclaw", accessToken: "", refreshToken: "", isActive: false })).toBe(false);
  });

  it("Lingxi", () => {
    expect(isEligibleLingxiConnection({ provider: "lingxi", apiKey: "cookie", isActive: false })).toBe(true);
    expect(isEligibleLingxiConnection({ provider: "lingxi", accessToken: "legacy-cookie", isActive: false })).toBe(true);
    expect(isEligibleLingxiConnection({ provider: "lingxi", apiKey: "", accessToken: "", isActive: false })).toBe(false);
  });

  it("QuWork", () => {
    expect(isEligibleQuworkConnection({ provider: "quwork", refreshToken: "rt", isActive: false })).toBe(true);
    expect(isEligibleQuworkConnection({ provider: "quwork", refreshToken: "rt", isActive: false, providerSpecificData: { quworkTokenOnly: true } })).toBe(false);
    expect(isEligibleQuworkConnection({ provider: "quwork", refreshToken: "rt", isActive: false, external: true })).toBe(false);
  });

  it("LobsterAI", () => {
    expect(isEligibleLobsterAIConnection({ provider: "lobsterai", accessToken: "at", isActive: false })).toBe(true);
    expect(isEligibleLobsterAIConnection({ provider: "lobsterai", refreshToken: "rt", isActive: false })).toBe(true);
    expect(isEligibleLobsterAIConnection({ provider: "lobsterai", accessToken: "at", isActive: false, external: true })).toBe(false);
  });

  it("CodeBuddy CN & Intl keep needs-reauth cooling protection even when disabled", () => {
    const cnToken = makeToken({ iss: "https://www.codebuddy.cn/realms/codebuddy", sub: "u1" });
    const intlToken = makeToken({ iss: "https://www.codebuddy.ai/auth/realms/copilot", sub: "u2" });
    const liveCooldown = new Date(Date.now() + 60 * 60 * 1000).toISOString();

    expect(isEligibleCbcnConnection({ provider: "codebuddy-cn", accessToken: cnToken, isActive: false })).toBe(true);
    expect(isEligibleCbcnConnection({ provider: "codebuddy-cn", accessToken: cnToken, isActive: false, testStatus: "needs-reauth", needsReauthUntil: liveCooldown })).toBe(false);

    expect(isEligibleCbIntlConnection({ provider: "codebuddy-intl", accessToken: intlToken, isActive: false })).toBe(true);
    expect(isEligibleCbIntlConnection({ provider: "codebuddy-intl", accessToken: intlToken, isActive: false, testStatus: "needs-reauth", needsReauthUntil: liveCooldown })).toBe(false);
  });

  it("Meoo", () => {
    expect(isEligibleMeooConnection({ provider: "meoo", accessToken: "at", isActive: false })).toBe(true);
    expect(isEligibleMeooConnection({ provider: "meoo", isActive: false, providerSpecificData: { meooControlKey: "meoo_ak_1" } })).toBe(true);
    expect(isEligibleMeooConnection({ provider: "meoo", accessToken: "at", isActive: false, external: true })).toBe(false);
  });

  it("Qoder (intl & CN)", () => {
    expect(isEligibleQoderConnection({ provider: "qoder", accessToken: "dt-1", isActive: false })).toBe(true);
    expect(isEligibleQoderConnection({ provider: "qoder-cn", apiKey: "pt-1", isActive: false })).toBe(true);
    expect(isEligibleQoderConnection({ provider: "qoder", accessToken: "", isActive: false })).toBe(false);
  });

  it("Xiaohuanxiong", () => {
    expect(isEligibleXiaohuanxiongConnection({ provider: "xiaohuanxiong", accessToken: "at", isActive: false })).toBe(true);
    expect(isEligibleXiaohuanxiongConnection({ provider: "xiaohuanxiong", accessToken: "at", isActive: false, external: true })).toBe(false);
    expect(isEligibleXiaohuanxiongConnection({ provider: "xiaohuanxiong", accessToken: "", isActive: false })).toBe(false);
  });
});
