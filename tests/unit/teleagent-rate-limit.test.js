import { afterEach, describe, expect, it } from "vitest";
import {
  __test__,
  acquireTeleagentSlot,
  recordTeleagentAuthFailure,
  recordTeleagentAuthSuccess,
} from "@/sse/services/teleagentRateLimit.js";
import { TELEAGENT_LIMITS } from "open-sse/config/teleagentConfig.js";

afterEach(() => __test__.reset());

describe("TeleAgent local rate limit", () => {
  it("allows one request and blocks the second immediate one by min interval", () => {
    const first = acquireTeleagentSlot("c1");
    expect(first.ok).toBe(true);
    const second = acquireTeleagentSlot("c1");
    expect(second).toMatchObject({ ok: false, status: 429, reason: "min_interval" });
    expect(second.retryAfterMs).toBeLessThanOrEqual(TELEAGENT_LIMITS.MIN_INTERVAL_MS);
    first.release();
  });

  it("caps concurrency per connection", () => {
    const first = acquireTeleagentSlot("c2");
    __test__.bucket("c2").lastStart = 0; // isolate concurrency from min-interval
    __test__.bucket("c2").starts = [];
    const second = acquireTeleagentSlot("c2");
    expect(second.ok).toBe(true);
    __test__.bucket("c2").lastStart = 0;
    const third = acquireTeleagentSlot("c2");
    expect(third).toMatchObject({ ok: false, status: 429, reason: "concurrency" });
    first.release();
    second.release();
    expect(acquireTeleagentSlot("c2").ok).toBe(true);
  });

  it("caps requests per minute", () => {
    const entry = __test__.bucket("c3");
    const now = Date.now();
    entry.starts = Array.from({ length: TELEAGENT_LIMITS.MAX_PER_MINUTE_PER_CONNECTION }, (_, i) => now - 1000 - i);
    entry.lastStart = 0;
    const gate = acquireTeleagentSlot("c3");
    expect(gate).toMatchObject({ ok: false, status: 429, reason: "per_minute" });
    expect(gate.message).toContain("本地限流");
    expect(gate.message).toContain("不是上游");
  });

  it("opens a 401 breaker after three consecutive failures", () => {
    expect(recordTeleagentAuthFailure("c4").tripped).toBe(false);
    expect(recordTeleagentAuthFailure("c4").tripped).toBe(false);
    expect(recordTeleagentAuthFailure("c4").tripped).toBe(true);
    const gate = acquireTeleagentSlot("c4");
    expect(gate).toMatchObject({ ok: false, status: 401, reason: "auth_breaker" });
    expect(gate.message).toContain("本地熔断");
  });

  it("respects a persisted breaker timestamp from providerSpecificData", () => {
    const psd = { teleagentAuthFailedAt: new Date().toISOString() };
    expect(acquireTeleagentSlot("c5", psd)).toMatchObject({ status: 401, reason: "auth_breaker" });
  });

  it("clears the in-memory breaker after a success", () => {
    recordTeleagentAuthFailure("c6");
    recordTeleagentAuthFailure("c6");
    recordTeleagentAuthFailure("c6");
    recordTeleagentAuthSuccess("c6");
    expect(acquireTeleagentSlot("c6").ok).toBe(true);
  });
});
