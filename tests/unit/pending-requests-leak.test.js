import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../..");

const trackPendingRequestMock = vi.fn();
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: (...args) => trackPendingRequestMock(...args),
  appendRequestLog: vi.fn().mockResolvedValue(undefined),
}));

const { createPassthroughStreamWithLogger, createSSETransformStreamWithLogger } = await import(
  "../../open-sse/utils/stream.js"
);
const { FORMATS } = await import("../../open-sse/translator/formats.js");

async function feedAndCancel(transformStream, chunks, stopMarker = "data: [DONE]") {
  const writer = transformStream.writable.getWriter();
  const reader = transformStream.readable.getReader();
  const encoder = new TextEncoder();

  // Read concurrently so TransformStream backpressure never stalls write.
  const readTask = (async () => {
    const out = [];
    for (let i = 0; i < 20; i += 1) {
      const { done, value } = await reader.read();
      if (done) break;
      out.push(new TextDecoder().decode(value));
      if (out.join("").includes(stopMarker)) break;
    }
    return out.join("");
  })();

  for (const chunk of chunks) {
    await writer.write(encoder.encode(chunk));
  }
  const output = await readTask;
  // Simulate client closing immediately after receiving [DONE] — flush() never runs.
  await reader.cancel("ResponseAborted");
  return output;
}

describe("pendingRequests leak guards（fnOS 排水计数防泄漏）", () => {
  it("PASSTHROUGH 收到 [DONE] 后客户端立刻 cancel（不走 flush）仍释放恰好一次", async () => {
    trackPendingRequestMock.mockClear();
    const onReleasePending = vi.fn();
    const stream = createPassthroughStreamWithLogger(
      "codebuddy-cn",
      null,
      "hy4-flash",
      "conn-1",
      { messages: [{ role: "user", content: "hi" }] },
      null,
      null,
      null,
      onReleasePending,
    );

    const out = await feedAndCancel(stream, [
      'data: {"id":"1","choices":[{"delta":{"content":"ok"}}]}\n\n',
      "data: [DONE]\n\n",
    ]);

    expect(out).toContain("data: [DONE]");
    expect(onReleasePending).toHaveBeenCalledTimes(1);
    expect(trackPendingRequestMock).not.toHaveBeenCalled();
  });

  it("TRANSLATE 收到 [DONE] 后客户端立刻 cancel（不走 flush）仍释放恰好一次", async () => {
    trackPendingRequestMock.mockClear();
    const onReleasePending = vi.fn();
    const stream = createSSETransformStreamWithLogger(
      FORMATS.OPENAI,
      FORMATS.CLAUDE,
      "autoclaw-cn",
      null,
      null,
      "zai_glm-5.3-flash",
      "conn-2",
      { messages: [{ role: "user", content: "hi" }] },
      null,
      null,
      null,
      null,
      onReleasePending,
    );

    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    const enc = new TextEncoder();
    const readUntilRelease = (async () => {
      const out = [];
      for (let i = 0; i < 20; i += 1) {
        const res = await Promise.race([
          reader.read(),
          new Promise((resolve) => setTimeout(() => resolve({ done: true, timeout: true }), 150)),
        ]);
        if (res.done) break;
        out.push(new TextDecoder().decode(res.value));
      }
      return out.join("");
    })();

    await writer.write(enc.encode('data: {"id":"1","choices":[{"delta":{"content":"hello"}}]}\n\n'));
    await writer.write(enc.encode('data: {"id":"1","choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'));
    await writer.write(enc.encode("data: [DONE]\n\n"));
    const out = await readUntilRelease;
    // Simulate client closing right after [DONE] without closing writer (flush never runs).
    await reader.cancel("ResponseAborted");

    expect(out).toContain("hello");
    expect(onReleasePending).toHaveBeenCalledTimes(1);
  });

  it("PASSTHROUGH 收到 [DONE] 且正常走完 flush() 只释放一次（无双扣）", async () => {
    trackPendingRequestMock.mockClear();
    const stream = createPassthroughStreamWithLogger(
      "codebuddy-intl",
      null,
      "glm-5.3-flash",
      "conn-3",
      { messages: [{ role: "user", content: "hi" }] },
    );

    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    const readAll = (async () => {
      while (true) {
        const { done } = await reader.read();
        if (done) break;
      }
    })();

    const enc = new TextEncoder();
    await writer.write(enc.encode('data: {"id":"1","choices":[{"delta":{"content":"ok"}}]}\n\n'));
    await writer.write(enc.encode("data: [DONE]\n\n"));
    await writer.close();
    await readAll;

    expect(trackPendingRequestMock).toHaveBeenCalledTimes(1);
    expect(trackPendingRequestMock).toHaveBeenCalledWith("glm-5.3-flash", "codebuddy-intl", "conn-3", false);
  });

  it("源码契约：chatCore / streamingHandler / usageRepo / dashboard 全部封堵泄漏路径", () => {
    const chatCore = fs.readFileSync(path.join(ROOT, "open-sse/handlers/chatCore.js"), "utf8");
    const streaming = fs.readFileSync(path.join(ROOT, "open-sse/handlers/chatCore/streamingHandler.js"), "utf8");
    const usageRepo = fs.readFileSync(path.join(ROOT, "src/lib/db/repos/usageRepo.js"), "utf8");
    const dashboard = fs.readFileSync(path.join(ROOT, "fnos-packaging/cmd/dashboard.js"), "utf8");

    // chatCore: once-guarded releasePending covers persistFailed, AbortError, locked body, and streaming callback
    expect(chatCore).toMatch(/if \(e\?\.persistFailed\)\s*\{\s*releasePending\(true\);\s*throw e;/);
    expect(chatCore).toMatch(/if \(gateError\?\.name === "AbortError"\)\s*\{\s*releasePending\(true\);/);
    expect(chatCore).toMatch(/if \(providerResponse\?\.body\?\.locked\)\s*\{\s*releasePending\(true\);/);
    expect(chatCore).toContain("onReleasePending: trackDone");

    // streamingHandler: handleComplete and AbortError also invoke onReleasePending
    expect(streaming).toMatch(/handleComplete:\s*\(\)\s*=>\s*\{\s*onReleasePending\?\.\(\);/);
    expect(streaming).toMatch(/if \(e\?\.name === "AbortError"\) onReleasePending\?\.\(\);/);

    // usageRepo: only clear watchdog timer when remaining count hits 0, and delete empty entries on timeout
    expect(usageRepo).toMatch(/if \(remaining === 0\)\s*\{\s*clearTimeout\(pendingTimers\[timerKey\]\);/);
    expect(usageRepo).toContain("delete pendingRequests.byAccount[connectionId][modelKey]");

    // dashboard: extractDir is hoisted and cleaned up on failure/defer
    expect(dashboard).toMatch(/let extractDir = null;/);
    expect(dashboard).toMatch(/if \(extractDir\)\s*\{\s*try\s*\{\s*fs\.rmSync\(extractDir/);
  });
});
