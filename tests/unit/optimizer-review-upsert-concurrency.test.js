// 并发生成同槽位规则：唯一索引冲突应回落更新，不把异常抛给请求链路。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let tempDir;
let originalDataDir;

beforeEach(() => {
  originalDataDir = process.env.DATA_DIR;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-review-upsert-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  vi.resetModules();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  try { await global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  try { fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("upsertRule 并发", () => {
  it("10 个不同签名并发写同一槽位：不抛唯一索引异常，active 仍为 1 条", async () => {
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, index) => repo.upsertRule({
        provider: "openai",
        category: "server_error",
        action: "avoid",
        signature: `openai|500|concurrent-${index}`,
        matchJson: { status: [500], bodyContains: [`concurrent-${index}`] },
        source: "auto",
        namespace: "auto",
        now: new Date(Date.now() + index).toISOString(),
      })),
    );
    expect(results.every((item) => item.ok), JSON.stringify(results.filter((item) => !item.ok))).toBe(true);
    const active = (await repo.listActiveErrorRules()).filter(
      (rule) => rule.provider === "openai" && rule.category === "server_error",
    );
    expect(active).toHaveLength(1);
  });
});
