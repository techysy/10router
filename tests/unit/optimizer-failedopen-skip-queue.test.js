// P1-11：failedOpen 不进入未知队列，因此也不会触发实时 AI 解析。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const NOW = 1_800_000_000_000;
let tempDir;
let originalDataDir;

beforeEach(() => {
  originalDataDir = process.env.DATA_DIR;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-failedopen-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  try { await global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("failedOpen 不进入未知队列", () => {
  it("fail-open 事件不写未知签名，普通未命中仍写", async () => {
    const { handleRuleEngineOutcome } = await import("@/lib/optimizer/ruleEngine.js");
    const { getUnknownSignature } = await import("@/lib/db/repos/unknownSignaturesRepo.js");
    const { normalizeErrorSignature } = await import("open-sse/services/errorSignature.js");
    // fail-open：跳过未知队列分支，实时解析也不会被触发。
    const failedInput = { traceId: "trace-fail-open", provider: "p", model: "p/a", status: 500, rawText: "boom", nowMs: NOW };
    await handleRuleEngineOutcome({
      input: failedInput,
      result: { matched: false, rule: null, decision: null, failedOpen: true, source: "failed_open", error: "boom" },
    });
    expect(await getUnknownSignature(normalizeErrorSignature(failedInput).signature)).toBeNull();
    // 普通未命中：仍写入未知签名。
    const missInput = { traceId: "trace-miss", provider: "p", model: "p/a", status: 418, rawText: "teapot", nowMs: NOW };
    await handleRuleEngineOutcome({
      input: missInput,
      result: { matched: false, rule: null, decision: null, source: "none" },
    });
    expect(await getUnknownSignature(normalizeErrorSignature(missInput).signature)).toBeTruthy();
  }, 20000);
});
