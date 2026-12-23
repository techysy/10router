/**
 * 组合不回退 (user report 2026-12-07, 「错误码 U99 / HTTP 400」).
 *
 * qwenwork (and qoder) resolve the per-model `model_config` from the LIVE catalog
 * inside their executor. When a key is missing there — an expired credential whose
 * chat-modes pass 401s, a plan that publishes fewer rows, a catalog that only has
 * the tier keys — the executor throws before any upstream call and answers with a
 * synthetic HTTP 400 (`executors/qwenwork.js:178`).
 *
 * That 400 describes neither this credential nor this combo member's ability to
 * hold the request — a sibling account or the next member very often serves it —
 * so the combo loop MUST move on. Before this fix the bare 400 matched no
 * ERROR_RULES text rule and hit the request-scoped short-circuit
 * (`accountFallback.js` "a 4xx that matched no rule says nothing about the
 * request"), `shouldFallback:false` → `combo.js` returned it and the rest of the
 * combo never ran. NAS log, verbatim:
 *   `[COMBO] Model qw/glm-5.3-flash failed (no fallback) {"status":400}`
 *
 * Two pieces:
 *   1. classify the local resolution failure as fall-through-now / no lock
 *      (same family as the mimo-desktop-session and CodeBuddy 11133 rules);
 *   2. don't let a chat-modes-failed catalog pass poison the cache for the full
 *      hour — that is what made the whole window unresolvable upstream-and-back.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { proxyAwareFetchMock } = vi.hoisted(() => ({ proxyAwareFetchMock: vi.fn() }));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: proxyAwareFetchMock }));

import { checkFallbackError } from "../../open-sse/services/accountFallback.js";
import { handleComboChat } from "../../open-sse/services/combo.js";

const LOCAL_400 = 'qwenwork: model_config for "glm-5.3-flash" not yet known (run a model list fetch or check upstream connectivity)';
const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });
const fail = (status, message) => new Response(JSON.stringify({ error: { message } }), {
  status,
  headers: { "content-type": "application/json" },
});
const ok = (content) => new Response(JSON.stringify({
  choices: [{ message: { content }, finish_reason: "stop" }],
}), {
  status: 200,
  headers: { "content-type": "application/json" },
});

describe("checkFallbackError — local model_config resolution failure", () => {
  it("falls through without cooling the account down", () => {
    const r = checkFallbackError(400, LOCAL_400);
    expect(r.shouldFallback).toBe(true);
    expect(r.cooldownMs).toBe(0);
    expect(r.channelScope).toBeFalsy();
  });

  it("covers the qoder spelling too (same message template)", () => {
    expect(checkFallbackError(400, 'qoder: model_config for "fast" not yet known (run a model list fetch or check upstream connectivity)').shouldFallback).toBe(true);
  });

  it("leaves an ordinary request-scoped 400 alone", () => {
    const r = checkFallbackError(400, "invalid request body: missing model");
    expect(r.shouldFallback).toBe(false);
    expect(r.cooldownMs).toBe(0);
  });
});

describe("combo fallback on a local model_config failure", () => {
  it("tries the next member instead of returning the 400", async () => {
    const log = logger();
    const handleSingleModel = vi.fn()
      .mockResolvedValueOnce(fail(400, LOCAL_400))
      .mockResolvedValueOnce(ok("Taken by the next member"));

    const result = await handleComboChat({
      body: { messages: [] },
      models: ["qw/glm-5.3-flash", "dumate/glm-53-flash"],
      handleSingleModel,
      log,
      autoSwitch: false,
    });

    expect(handleSingleModel).toHaveBeenCalledTimes(2);
    expect(result.status).toBe(200);
    expect((await result.json()).choices[0].message.content).toBe("Taken by the next member");
  });

  it("walks past every member and reports the last attempt when none resolve", async () => {
    const log = logger();
    const handleSingleModel = vi.fn()
      .mockResolvedValueOnce(fail(400, LOCAL_400))
      .mockResolvedValueOnce(fail(400, 'qoder: model_config for "qmodel_latest" not yet known (x)'));

    const result = await handleComboChat({
      body: { messages: [] },
      models: ["qw/glm-5.3-flash", "qoder/qmodel_latest"],
      handleSingleModel,
      log,
      autoSwitch: false,
    });

    expect(handleSingleModel).toHaveBeenCalledTimes(2);
    // P1-7: all members failed, so the combo returns one retryable envelope
    // instead of letting the last member's 400 define the public status.
    expect(result.status).toBe(503);
    expect(Number(result.headers.get("retry-after"))).toBeGreaterThan(0);
    const body = await result.json();
    expect(body.error.code).toBe("combo_unavailable");
    expect(body.error.message).toContain("All combo models failed (2 attempts)");
    expect(body.error.message).toContain("qmodel_latest");
  });
});

describe("qwenwork catalog cache — degraded passes", () => {
  const CREDENTIAL = {
    provider: "qwenwork",
    accessToken: "dt-live",
    providerSpecificData: { userId: "u-degraded", machineId: "m-1" },
  };
  let resolveQwenWorkModels, clearQwenWorkCatalog, getQwenWorkModelConfig;

  beforeEach(async () => {
    const mod = await import("../../open-sse/services/qwenworkModels.js");
    resolveQwenWorkModels = mod.resolveQwenWorkModels;
    clearQwenWorkCatalog = mod.clearQwenWorkCatalog;
    getQwenWorkModelConfig = mod.getQwenWorkModelConfig;
    clearQwenWorkCatalog();
    proxyAwareFetchMock.mockReset();
  });

  const serve = ({ chatModesOk, directKeys = ["qwen4-max", "glm-5.3-flash"] }) => {
    proxyAwareFetchMock.mockImplementation((url) => {
      if (String(url).includes("/api/desktop/chat-modes")) {
        return chatModesOk
          ? Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              schema_version: 2,
              catalog: directKeys.map((key) => ({ key, frontier: true, enable: true, i18n: { display_name: { en: key } }, max_input_tokens: 1_000_000 })),
            }),
            text: async () => "",
          })
          : Promise.resolve({ ok: false, status: 401, json: async () => ({ errorCode: "INVALID_TOKEN" }), text: async () => "" });
      }
      const payload = { qwork: [
        { key: "qwork-auto", display_name: "Standard", max_input_tokens: 200_000 },
        { key: "qwork-advanced", display_name: "Advanced", max_input_tokens: 200_000 },
        { key: "qwork-ultimate", display_name: "Flagship", max_input_tokens: 200_000 },
      ], chat: [], app: [] };
      return Promise.resolve({ ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) });
    });
  };

  it("marks a chat-modes-failed pass degraded with a short TTL", async () => {
    serve({ chatModesOk: false });
    const r = await resolveQwenWorkModels(CREDENTIAL, { forceRefresh: true });
    expect(r.degraded).toBe(true);
    expect(r.models.map((m) => m.id)).toEqual(["qwork-auto", "qwork-advanced", "qwork-ultimate"]);
    // 在 resolve 之后立即取 Date.now()，与内部算 expiresAt 的时间戳几乎在同一 tick，
    // 避免异步流程让差值跨过 5min 边界；同时上限 5min 本身允许内部耗时吃掉几毫秒。
    const now = Date.now();
    const life = r.expiresAt - now;
    // 5 minutes, not the full hour — long enough to keep a hot retry cheap, short
    // enough that a credential revived upstream (or a re-auth) is picked up soon.
    expect(life).toBeGreaterThan(0);
    expect(life).toBeLessThanOrEqual(5 * 60 * 1000);
  });

  it("does not let a degraded force-refresh clobber a still-valid full catalog", async () => {
    serve({ chatModesOk: true });
    const good = await resolveQwenWorkModels(CREDENTIAL, { forceRefresh: true });
    expect(good.degraded).toBe(false);

    // The executor force-refreshes exactly when a key is missing; a single failed
    // chat-modes call must not downgrade the entry that had it.
    serve({ chatModesOk: false });
    const after = await resolveQwenWorkModels(CREDENTIAL, { forceRefresh: true });
    expect(after).toBe(good);
    await expect(getQwenWorkModelConfig(CREDENTIAL, "glm-5.3-flash")).resolves.toMatchObject({ key: "glm-5.3-flash" });
  });

  it("does not treat an empty (but successful) chat-modes answer as degraded", async () => {
    proxyAwareFetchMock.mockImplementation((url) => {
      if (String(url).includes("/api/desktop/chat-modes")) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ schema_version: 2, catalog: [] }), text: async () => "" });
      }
      const payload = { qwork: [{ key: "qwork-auto", display_name: "Standard" }], chat: [], app: [] };
      return Promise.resolve({ ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) });
    });
    const r = await resolveQwenWorkModels(CREDENTIAL, { forceRefresh: true });
    expect(r.degraded).toBe(false);
    // 在 resolve 之后立即取 Date.now()，内部 expiresAt 是 1h 缓存，差值应远大于 5min 阈值。
    expect(r.expiresAt - Date.now()).toBeGreaterThan(5 * 60 * 1000);
  });

  it("does not double-fetch or bypass the 5-min degraded TTL in buildQwenWorkRequestBody", async () => {
    const { __test__ } = await import("../../open-sse/executors/qwenwork.js");
    serve({ chatModesOk: false });

    // First call: cold cache -> one model/list + one chat-modes (2 fetches total),
    // must NOT immediately forceRefresh a second time inside the same request.
    await expect(
      __test__.buildQwenWorkRequestBody({
        model: "qwenwork/glm-5.3-flash",
        body: { messages: [{ role: "user", content: "hi" }] },
        credentials: CREDENTIAL,
      }),
    ).rejects.toThrow('model_config for "glm-5.3-flash" not yet known');
    expect(proxyAwareFetchMock).toHaveBeenCalledTimes(2);

    // Hot retry inside the 5-min degraded window: must reuse the degraded snapshot
    // with zero extra upstream calls until the 5-min TTL expires.
    await expect(
      __test__.buildQwenWorkRequestBody({
        model: "qwenwork/glm-5.3-flash",
        body: { messages: [{ role: "user", content: "hi" }] },
        credentials: CREDENTIAL,
      }),
    ).rejects.toThrow('model_config for "glm-5.3-flash" not yet known');
    expect(proxyAwareFetchMock).toHaveBeenCalledTimes(2);
  });

  it("still force-refreshes a stale non-degraded 1h cache hit when a new model is missing", async () => {
    const { __test__ } = await import("../../open-sse/executors/qwenwork.js");
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-07T12:00:00Z"));
      serve({ chatModesOk: true, directKeys: ["qwen4-max"] });
      await resolveQwenWorkModels(CREDENTIAL);
      expect(proxyAwareFetchMock).toHaveBeenCalledTimes(2);

      // Advance >5s inside the 1h cache window and suppose upstream starts serving glm-5.3-flash.
      vi.advanceTimersByTime(10_000);
      serve({ chatModesOk: true, directKeys: ["qwen4-max", "glm-5.3-flash"] });

      const built = await __test__.buildQwenWorkRequestBody({
        model: "qwenwork/glm-5.3-flash",
        body: { messages: [{ role: "user", content: "hi" }] },
        credentials: CREDENTIAL,
      });
      expect(built.qworkKey).toBe("glm-5.3-flash");
      expect(proxyAwareFetchMock).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls through from QwenWorkExecutor.execute() 400 to the next combo member and reuses degraded cache", async () => {
    const { QwenWorkExecutor } = await import("../../open-sse/executors/qwenwork.js");
    const executor = new QwenWorkExecutor("qwenwork");
    serve({ chatModesOk: false });

    const log = logger();
    const handleSingleModel = vi.fn(async (body, modelStr) => {
      if (modelStr === "qw/glm-5.3-flash") {
        const execRes = await executor.execute({
          model: "qwenwork/glm-5.3-flash",
          body,
          stream: true,
          credentials: CREDENTIAL,
          log,
        });
        return execRes.response;
      }
      return ok(`Served by ${modelStr}`);
    });

    const first = await handleComboChat({
      body: { messages: [{ role: "user", content: "hi" }] },
      models: ["qw/glm-5.3-flash", "cbcn/hy4-flash"],
      handleSingleModel,
      log,
      autoSwitch: false,
    });
    expect(first.status).toBe(200);
    expect((await first.json()).choices[0].message.content).toBe("Served by cbcn/hy4-flash");
    expect(handleSingleModel).toHaveBeenCalledTimes(2);
    expect(proxyAwareFetchMock).toHaveBeenCalledTimes(2);

    const second = await handleComboChat({
      body: { messages: [{ role: "user", content: "hi again" }] },
      models: ["qw/glm-5.3-flash", "cbcn/hy4-flash"],
      handleSingleModel,
      log,
      autoSwitch: false,
    });
    expect(second.status).toBe(200);
    expect((await second.json()).choices[0].message.content).toBe("Served by cbcn/hy4-flash");
    expect(handleSingleModel).toHaveBeenCalledTimes(4);
    expect(proxyAwareFetchMock).toHaveBeenCalledTimes(2);
  });
});
