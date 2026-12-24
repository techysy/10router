// 归档冷却按原因区分：ttl / max_ttl / cooldown_expired 不进入 7 天重建冷却。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let tempDir;
let originalDataDir;

beforeEach(() => {
  originalDataDir = process.env.DATA_DIR;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-review-archive-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  vi.resetModules();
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

// 构造同槽位规则输入。
function ruleInput(overrides = {}) {
  return {
    provider: "openai",
    category: "server_error",
    action: "avoid",
    signature: "openai|500|review",
    matchJson: { status: [500], bodyContains: ["review"] },
    source: "auto",
    namespace: "auto",
    ...overrides,
  };
}

describe("归档冷却按原因区分", () => {
  it("ttl / max_ttl / cooldown_expired 归档后允许同 ruleKey 立即重建", async () => {
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    for (const reason of ["ttl", "max_ttl", "cooldown_expired"]) {
      const created = await repo.upsertRule(ruleInput({ now: new Date().toISOString() }));
      expect(created.ok, `${reason} 场景初始创建失败`).toBe(true);
      const archived = await repo.archiveRule(created.rule.ruleId, reason, new Date().toISOString());
      expect(archived.ok, `${reason} 场景归档失败`).toBe(true);
      const rebuilt = await repo.upsertRule(ruleInput({ now: new Date().toISOString() }));
      expect(rebuilt.ok, `${reason} 归档后仍被 7 天冷却挡住`).toBe(true);
      expect(rebuilt.action).toBe("created");
    }
    // 3 个原因各建一次临时库，并发满载下会超过默认 5s。
  }, 30000);

  it("manual 归档仍受 7 天冷却保护", async () => {
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    const created = await repo.upsertRule(ruleInput({ now: new Date().toISOString() }));
    await repo.archiveRule(created.rule.ruleId, "manual", new Date().toISOString());
    const blocked = await repo.upsertRule(ruleInput({ now: new Date().toISOString() }));
    expect(blocked.ok).toBe(false);
    expect(blocked.reason).toBe("archive_cooldown");
  });
});
