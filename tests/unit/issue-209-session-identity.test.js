/**
 * Issue #209: openai→claude must carry the client's conversation identity.
 *
 * The gateway already reads session fields BEFORE translation for account
 * affinity; this test pins the second half — the translated Claude body must
 * ALSO carry the identity so upstream multi-account routing and prompt caches
 * see one conversation instead of unrelated turns.
 */
import { describe, expect, it } from "vitest";
import { openaiToClaudeRequest } from "../../open-sse/translator/request/openai-to-claude.js";
import { applyClientSessionIdentity, resolveClientSessionKey } from "../../open-sse/translator/concerns/sessionIdentity.js";
import { applyCloaking, extractClaudeSessionIdFromUserId } from "../../open-sse/utils/claudeCloaking.js";
import { SESSION_ROUTING as CFG } from "../../open-sse/config/routingStrategies.js";

const minimal = { messages: [{ role: "user", content: "hi" }] };
const translate = (extra) => openaiToClaudeRequest("claude-sonnet-5", { ...minimal, ...extra }, false);
const sid = (body) => JSON.parse(body.metadata.user_id).session_id;

describe("issue #209 — client session identity survives openai→claude", () => {
  it("promotes metadata.session_id into Anthropic's metadata.user_id shape", () => {
    const out = translate({ metadata: { session_id: "sess-abc" } });
    expect(out.metadata.user_id).toBe(JSON.stringify({ session_id: "sess-abc" }));
    expect(sid(out)).toBe("sess-abc");
  });

  it("priority: metadata.session_id > conversation/chat > top-level fields > user > prompt_cache_key", () => {
    expect(resolveClientSessionKey({
      metadata: { session_id: "meta", conversation_id: "meta-conv" },
      session_id: "top", user: "usr", prompt_cache_key: "cache",
    })).toBe("meta");
    expect(resolveClientSessionKey({
      metadata: { chat_id: "meta-chat" }, conversation_id: "top-conv", user: "usr",
    })).toBe("meta-chat");
    expect(resolveClientSessionKey({ session_id: "top", user: "usr" })).toBe("top");
    expect(resolveClientSessionKey({ user: "usr", prompt_cache_key: "cache" })).toBe("usr");
    expect(resolveClientSessionKey({ prompt_cache_key: "cache" })).toBe("cache");
  });

  it("forwards top-level session fields and prompt_cache_key for compatible gateways", () => {
    const out = translate({
      session_id: "sess-x", conversation_id: "conv-x", prompt_cache_key: "cache-x",
    });
    expect(out.session_id).toBe("sess-x");
    expect(out.conversation_id).toBe("conv-x");
    expect(out.prompt_cache_key).toBe("cache-x");
    expect(sid(out)).toBe("sess-x");
  });

  it("drops dirty identities: non-strings, empty, oversized, arrays/objects", () => {
    const oversized = "x".repeat(CFG.maxIdLength + 1);
    const out = translate({
      metadata: { session_id: { nested: "no" } },
      conversation_id: 42,
      chat_id: ["no"],
      user: "   ",
      prompt_cache_key: oversized,
    });
    expect(out.metadata?.user_id).toBeUndefined();
    expect(out.conversation_id).toBeUndefined();
    expect(out.chat_id).toBeUndefined();
    expect(out.prompt_cache_key).toBeUndefined();
  });

  it("never overwrites a client-provided metadata.user_id", () => {
    const out = translate({
      metadata: { user_id: '{"device_id":"abc","session_id":"client-own"}', session_id: "should-lose" },
    });
    expect(out.metadata.user_id).toBe('{"device_id":"abc","session_id":"client-own"}');
  });

  it("escapes quotes/backslashes in ids via JSON.stringify (no broken upstream JSON)", () => {
    const out = translate({ metadata: { session_id: 'a"b\\c' } });
    expect(JSON.parse(out.metadata.user_id).session_id).toBe('a"b\\c');
  });

  it("leaves the body untouched when there is no identity", () => {
    const out = translate({});
    expect(out.metadata?.user_id).toBeUndefined();
    expect(out.session_id).toBeUndefined();
  });

  it("claude OAuth cloaking keeps the CC fingerprint while adopting the client's session", () => {
    const translated = translate({ metadata: { session_id: "client-sess" } });
    const cloaked = applyCloaking(translated, "sk-ant-oat-test-token", "server-sess");
    const parsed = JSON.parse(cloaked.metadata.user_id);
    expect(parsed.session_id).toBe("client-sess");
    // device_id / account_uuid must still be the CC-shaped derived values —
    // skipping cloaking because user_id already existed would drop them.
    expect(parsed.device_id).toMatch(/^[a-f0-9]{64}$/);
    expect(parsed.account_uuid).toMatch(/^[0-9a-f-]{36}$/);
    expect(extractClaudeSessionIdFromUserId(cloaked.metadata.user_id)).toBe("client-sess");
  });

  it("cloaking with no client identity still uses the caller's session id", () => {
    const cloaked = applyCloaking(translate({}), "sk-ant-oat-test-token", "server-sess");
    expect(extractClaudeSessionIdFromUserId(cloaked.metadata.user_id)).toBe("server-sess");
  });

  it("non-OAuth API keys are not cloaked (identity passes through as-is)", () => {
    const out = translate({ metadata: { session_id: "plain-key-sess" } });
    const cloaked = applyCloaking(out, "sk-ant-api03-plain", "server-sess");
    expect(cloaked.metadata.user_id).toBe(JSON.stringify({ session_id: "plain-key-sess" }));
  });

  it("applyClientSessionIdentity is fail-open for nullish inputs", () => {
    expect(applyClientSessionIdentity(null, { user: "x" })).toBeNull();
    expect(applyClientSessionIdentity({}, null)).toEqual({});
  });
});
