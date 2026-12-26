import { describe, it, expect, vi } from "vitest";
import { createStreamController, runWithAbortSignal } from "../../open-sse/utils/streamHandler.js";

describe("createStreamController immediate abort on disconnect (PR #5374)", () => {
  it("aborts the abortController signal synchronously upon handleDisconnect", () => {
    let abortedAtDisconnect = false;
    const ctrl = createStreamController({
      provider: "test",
      model: "test-model",
      onDisconnect: () => {
        // Disconnect hook runs and signal is already aborted
        abortedAtDisconnect = ctrl.signal.aborted;
      },
    });

    expect(ctrl.signal.aborted).toBe(false);
    expect(ctrl.isConnected()).toBe(true);

    ctrl.handleDisconnect("client_closed");

    expect(ctrl.signal.aborted).toBe(true);
    expect(abortedAtDisconnect).toBe(true);
    expect(ctrl.isConnected()).toBe(false);
  });

  it("propagates an external first-byte timeout abort to the upstream signal", () => {
    // 模拟 chat.js 的 runWithAbortSignal：超时回调 abort 后，上游 fetch 的 signal 必须同步 abort。
    const external = new AbortController();
    const ctrl = runWithAbortSignal(external.signal, () => createStreamController({ provider: "test", model: "test-model" }));
    expect(ctrl.signal.aborted).toBe(false);
    external.abort();
    expect(ctrl.signal.aborted).toBe(true);
  });

  it("honours a signal that was already aborted before the controller was created", () => {
    const external = new AbortController();
    external.abort();
    const ctrl = runWithAbortSignal(external.signal, () => createStreamController({ provider: "test", model: "test-model" }));
    expect(ctrl.signal.aborted).toBe(true);
  });
});
