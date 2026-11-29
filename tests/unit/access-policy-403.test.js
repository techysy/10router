// issue #180: 「仅编程客户端」型中转站的 403 被当成「额度/故障」处理，两头都错：
//   (a) 冷却——落进通用 `{ status: 403, cooldownMs: COOLDOWN.long }`，锁 2 分钟并给
//       客户端追加 "(reset after …)"。访问策略是**配置状态**，等多久都不会自己好；
//       上游认「任一编程客户端指纹」（请求头或请求体任一），出路是给兼容节点/连接
//       配 customHeaders 身份头。
//   (b) 文案——403 的 OpenAI 兼容 type 叫 insufficient_quota，把人往「去充值」带；
//       原文也不指出可行动作。补 customHeaders 的可执行指引（withAccessPolicyHint）。
// 同时钉住「不误伤」：普通 403 与普通消息原样不动（仍走通用长冷却，无提示尾巴）。
import { describe, it, expect } from "vitest";
import { checkFallbackError, withAccessPolicyHint } from "../../open-sse/services/accountFallback.js";
import { formatProviderError } from "../../open-sse/utils/error.js";

// Verbatim shape from the live upstream 403 (issue #180, api.xingchiapi.com).
const XINGCHI_403 =
  "[openai-compatible-responses-xinc/gpt-6.1-sol] [403]: 本站仅支持编程客户端使用：Codex、Claude Code、OpenCode、ZCode、DeepSeek Harness、Hermes Agent、Minis、WorkBuddy、Cursor、pi/omp、Qoder、Kilo、Cline、Roo、Trae、GitHub Copilot、Grok CLI。脚本、SDK 直连和第三方聊天客户端暂不支持";

describe("checkFallbackError treats the access-policy 403 as a configuration state (issue #180)", () => {
  it("uses zero cooldown, so the account is never locked and combo falls through at once", () => {
    const res = checkFallbackError(403, XINGCHI_403, 0, "xinc");
    expect(res.shouldFallback).toBe(true);
    // Without the rule this was COOLDOWN.long = 120000ms and the client got told
    // to wait — for something no amount of waiting resolves.
    expect(res.cooldownMs).toBe(0);
    expect(res.channelScope).toBe(false);
  });

  it("recognizes the English sibling wording too", () => {
    expect(checkFallbackError(403, "This site only supports programming clients", 0, "xinc").cooldownMs).toBe(0);
  });

  it("leaves an ordinary 403 on the long cooldown", () => {
    const res = checkFallbackError(403, "[403]: something else entirely", 0, "xinc");
    expect(res.shouldFallback).toBe(true);
    expect(res.cooldownMs).toBe(120000);
  });
});

describe("withAccessPolicyHint", () => {
  it("appends the customHeaders exit for the verified wording", () => {
    const out = withAccessPolicyHint(XINGCHI_403);
    expect(out.startsWith(XINGCHI_403)).toBe(true);
    expect(out).toContain("\n\n提示：");
    // The things users get wrong: not a quota problem, no lock, and here is the
    // exact field to fill.
    expect(out).toContain("customHeaders");
    expect(out).toContain("originator");
    expect(out).toContain("不会锁定账号");
  });

  it("passes ordinary messages through byte-for-byte", () => {
    expect(withAccessPolicyHint("[403]: quota")).toBe("[403]: quota");
    expect(withAccessPolicyHint("")).toBe("");
    expect(withAccessPolicyHint(undefined)).toBe(undefined);
  });
});

describe("formatProviderError wires the access-policy hint into the client-facing string", () => {
  it("appends the hint for the access-policy 403", () => {
    const out = formatProviderError(new Error(XINGCHI_403), "xinc", "gpt-6.1-sol", 403);
    expect(out).toContain("[403]: ");
    expect(out).toContain("customHeaders");
    expect(out).toContain("originator");
  });

  it("leaves ordinary 403s untouched (no trailing hint)", () => {
    expect(formatProviderError(new Error("forbidden by policy"), "xinc", "gpt-6", 403))
      .toBe("[403]: forbidden by policy");
  });
});
