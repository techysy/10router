// 端点统计：10Router 是 Claude Code / Codex / Kimi Code 等智能体调用的端点。
// 当日摘要必须按 endpoint（而不是 provider 或 API key）去重，并在每个端点内
// 选出使用 token 最多的模型；限流拒绝那种 0-token 行不算「活跃使用」。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-endpoint-digest-"));
  process.env.DATA_DIR = tempDir;
  const { vi } = await import("vitest");
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
});

afterAll(() => {
  try {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch { /* OS temp reaper will collect it */ }
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

function nowIso() {
  return new Date().toISOString();
}

describe("getDailyEndpointDigest", () => {
  it("counts today's distinct endpoints and each endpoint's most-used model", async () => {
    const stamp = nowIso();
    let n = 0;
    const add = async (endpoint, model, prompt, completion) => {
      await db.saveRequestUsage({
        provider: "demo", model, endpoint, status: "ok", timestamp: stamp,
        tokens: { prompt_tokens: prompt, completion_tokens: completion },
        usageKey: `digest-${++n}`,
      });
    };
    // /v1/messages: two calls on model A, one on B → A wins by tokens.
    await add("/v1/messages", "claude-fable", 100, 20);
    await add("/v1/messages", "claude-fable", 50, 10);
    await add("/v1/messages", "gpt-astra", 10, 0);
    // /v1/chat/completions: a different endpoint, same model.
    await add("/v1/chat/completions", "gpt-astra", 5, 5);
    // Rejected request with zero tokens must not show up as usage.
    await add("/v1/responses", "kimi-k3", 0, 0);

    const digest = await db.getDailyEndpointDigest();
    expect(digest.activeEndpoints).toBe(2);
    expect(digest.requests).toBe(4);
    expect(digest.tokens).toBe(200);
    expect(digest.endpoints.map((e) => e.endpoint)).toEqual(["/v1/messages", "/v1/chat/completions"]);
    expect(digest.endpoints[0]).toMatchObject({
      endpoint: "/v1/messages", requests: 3, tokens: 190,
      topModel: { rawModel: "claude-fable", requests: 2, tokens: 180 },
    });
    expect(digest.endpoints[1].topModel.rawModel).toBe("gpt-astra");
  });

  it("handles an empty day without throwing", async () => {
    const adapter = await (await import("@/lib/db/driver.js")).getAdapter();
    adapter.run(`DELETE FROM usageHistory`);
    const digest = await db.getDailyEndpointDigest();
    expect(digest).toMatchObject({ activeEndpoints: 0, requests: 0, tokens: 0, endpoints: [] });
  });
});
