// 验证错误规则管理：列表字段、启停、删除、清空学习规则、编辑夹取、审计与删除后不再命中。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 保存原始数据目录。
const originalDataDir = process.env.DATA_DIR;
// 临时数据目录。
let tempDir;

beforeEach(() => {
  // 每条用例独立数据库。
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-rule-manage-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  vi.resetModules();
  // 静默规则生命周期日志。
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

// 创建一条自动学习规则。
async function createRule(repo, overrides = {}) {
  const result = await repo.upsertRule({
    provider: "loomy",
    category: "short_rate_limit",
    action: "cooldown",
    namespace: "auto",
    source: "auto",
    matchJson: { status: [429], bodyContains: ["busy"] },
    now: "2026-12-20T00:00:00.000Z",
    ...overrides,
  });
  expect(result.ok).toBe(true);
  return result.rule;
}

describe("rule management", () => {
  it("列表返回来源、provider/model、category、action、cooldown、创建/命中时间与启用状态", async () => {
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    const builtin = await import("@/lib/optimizer/builtinRules.js");
    const rule = await createRule(repo, { cooldownMs: 5000, ttlMs: 60000 });
    // 模拟一次命中写回统计。
    repo.recordRuleHit(rule.ruleId, "2026-12-20T00:05:00.000Z");
    await repo.flushHitCounters();
    const listed = (await repo.listErrorRules({ limit: 10 })).find((item) => item.ruleId === rule.ruleId);
    expect(listed).toMatchObject({
      provider: "loomy",
      category: "short_rate_limit",
      action: "cooldown",
      source: "auto",
      enabled: true,
      builtin: false,
      editable: true,
      deletable: true,
    });
    expect(listed.createdAt).toBe("2026-12-20T00:00:00.000Z");
    expect(listed.cooldownMs).toBe(5000);
    expect(listed.hitCount).toBe(1);
    expect(listed.lastHitAt).toBe("2026-12-20T00:05:00.000Z");
    // 内置 auto:* 模板以只读条目返回，不可删除。
    const templates = builtin.listBuiltinRules();
    expect(templates.length).toBeGreaterThan(0);
    expect(templates.every((item) => item.builtin && !item.deletable && !item.editable)).toBe(true);
    expect(templates.some((item) => item.ruleId === "auto:burst_rate_limit")).toBe(true);
  }, 20000);

  it("单条停用后不进入活跃快照，启用后恢复", async () => {
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    const rule = await createRule(repo);
    // 停用。
    const disabled = await repo.setRuleEnabled(rule.ruleId, false, { actor: "tester", now: "2026-12-20T01:00:00.000Z" });
    expect(disabled.ok).toBe(true);
    expect(disabled.rule.enabled).toBe(false);
    expect((await repo.listActiveErrorRules()).some((item) => item.ruleId === rule.ruleId)).toBe(false);
    // 启用后重新进入活跃快照。
    const enabled = await repo.setRuleEnabled(rule.ruleId, true, { actor: "tester", now: "2026-12-20T02:00:00.000Z" });
    expect(enabled.rule.enabled).toBe(true);
    expect((await repo.listActiveErrorRules()).some((item) => item.ruleId === rule.ruleId)).toBe(true);
    // 审计记录操作者与前后状态。
    const events = await repo.listRuleEvents(rule.ruleId);
    expect(events.find((event) => event.eventType === "disabled")?.payload).toMatchObject({ actor: "tester", enabled: false });
    expect(events.find((event) => event.eventType === "enabled")?.payload).toMatchObject({ actor: "tester", enabled: true });
  }, 20000);

  it("删除单条规则写审计，且删除后规则不再命中", async () => {
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    const engine = await import("@/lib/optimizer/ruleEngine.js");
    const rule = await createRule(repo);
    // 删除前宿主快照能命中。
    engine.resetRuleSnapshot();
    await engine.refreshRuleSnapshot(1000000);
    const before = await engine.evaluateErrorEvent({ provider: "loomy", model: "loomy/a", status: 429, rawText: "busy", nowMs: 1000000 });
    expect(before.matched).toBe(true);
    // 删除。
    const deleted = await repo.deleteErrorRule(rule.ruleId, { actor: "tester", now: "2026-12-20T03:00:00.000Z" });
    expect(deleted.ok).toBe(true);
    expect(await repo.getErrorRuleById(rule.ruleId)).toBeNull();
    // 删除审计保留被删快照。
    const events = await repo.listRuleEvents(rule.ruleId);
    expect(events.find((event) => event.eventType === "deleted")?.payload).toMatchObject({ actor: "tester", status: "active" });
    // 重建快照后不再命中。
    engine.resetRuleSnapshot();
    await engine.refreshRuleSnapshot(2000000);
    const after = await engine.evaluateErrorEvent({ provider: "loomy", model: "loomy/a", status: 429, rawText: "busy", nowMs: 2000000 });
    expect(after.matched).toBe(false);
    repo.resetHitCounters();
  }, 20000);

  it("一键清空只删除学习规则，保留用户规则与内置模板", async () => {
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    const auto = await createRule(repo, { source: "auto" });
    const template = await createRule(repo, { provider: "loomy", category: "server_error", source: "template", matchJson: { status: [500] } });
    const user = await repo.upsertRule({ provider: "loomy", category: "transport", action: "cooldown", namespace: "user", source: "user", now: "2026-12-20T00:00:00.000Z" });
    const result = await repo.clearLearnedErrorRules({ actor: "tester", now: "2026-12-20T04:00:00.000Z" });
    expect(result.ok).toBe(true);
    expect(result.deleted).toBe(2);
    expect(result.ruleIds.sort()).toEqual([auto.ruleId, template.ruleId].sort());
    expect(await repo.getErrorRuleById(auto.ruleId)).toBeNull();
    expect(await repo.getErrorRuleById(template.ruleId)).toBeNull();
    expect(await repo.getErrorRuleById(user.rule.ruleId)).not.toBeNull();
    // 内置模板仍然受保护。
    const protectedDelete = await repo.deleteErrorRule("auto:burst_rate_limit", { actor: "tester" });
    expect(protectedDelete.ok).toBe(false);
    expect(protectedDelete.reason).toBe("builtin_protected");
    // 清空审计可见。
    const events = await repo.listManagementEvents(20);
    expect(events.filter((event) => event.eventType === "cleared")).toHaveLength(2);
  }, 20000);

  it("编辑夹取冷却范围、校验动作/类别/作用域，并支持恢复默认", async () => {
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    const rule = await createRule(repo, { cooldownMs: 5000 });
    // 低于下限夹到 1000ms。
    const low = await repo.updateErrorRule(rule.ruleId, { cooldownMs: 50 }, { actor: "tester" });
    expect(low.ok).toBe(true);
    expect(low.rule.cooldownMs).toBe(1000);
    // 高于上限夹到 24h。
    const high = await repo.updateErrorRule(rule.ruleId, { cooldownMs: 999999999 }, { actor: "tester" });
    expect(high.rule.cooldownMs).toBe(24 * 60 * 60 * 1000);
    // avoid 动作同步 TTL，使阻断时长真正生效。
    const avoid = await repo.updateErrorRule(rule.ruleId, { action: "avoid", cooldownMs: 120000 }, { actor: "tester" });
    expect(avoid.rule.action).toBe("avoid");
    expect(avoid.rule.ttlMs).toBe(120000);
    expect(avoid.rule.maxTtlMs).toBe(120000);
    // 非法动作/类别/模型作用域被拒绝。
    expect((await repo.updateErrorRule(rule.ruleId, { action: "observe" })).reason).toBe("invalid_action");
    expect((await repo.updateErrorRule(rule.ruleId, { category: "not-a-category" })).reason).toBe("invalid_category");
    expect((await repo.updateErrorRule(rule.ruleId, { scope: "model", model: "" })).reason).toBe("invalid_model");
    // 模型级作用域写入模型。
    const scoped = await repo.updateErrorRule(rule.ruleId, { scope: "model", model: "loomy/a", category: "transport" }, { actor: "tester" });
    expect(scoped.rule.scope).toBe("model");
    expect(scoped.rule.model).toBe("loomy/a");
    // 编辑审计包含 changes。
    const edited = (await repo.listRuleEvents(rule.ruleId)).find((event) => event.eventType === "edited");
    expect(edited.payload.actor).toBe("tester");
    expect(edited.payload.changes.category).toEqual({ before: "short_rate_limit", after: "transport" });
    // 恢复默认回到首次编辑前的字段。
    const restored = await repo.restoreRuleDefaults(rule.ruleId, { actor: "tester" });
    expect(restored.ok).toBe(true);
    expect(restored.rule.category).toBe("short_rate_limit");
    expect(restored.rule.scope).toBe("provider");
    expect(restored.rule.cooldownMs).toBe(5000);
    expect(restored.rule.defaults).toBeNull();
  }, 20000);

  it("单条冷却覆盖在规则决策中生效", async () => {
    const { buildRuleDecision } = await import("@/lib/optimizer/ruleEngine.js");
    const decision = await buildRuleDecision(
      { action: "cooldown", category: "short_rate_limit", provider: "loomy", cooldownMs: 7000, ruleId: "rule-1" },
      { extracted: {} },
      { nowMs: 0 },
    );
    expect(decision.action).toBe("cooldown");
    expect(decision.cooldownMs).toBe(7000);
  });

  it("模型级规则只匹配指定模型", async () => {
    const { matchRule } = await import("@/lib/optimizer/ruleMatcher.js");
    const rule = { provider: "loomy", scope: "model", model: "loomy/a", matchJson: { status: [429] }, action: "cooldown" };
    expect(matchRule(rule, { providerCanonical: "loomy", model: "loomy/a", status: 429 })).toBe(true);
    expect(matchRule(rule, { providerCanonical: "loomy", model: "loomy/b", status: 429 })).toBe(false);
    expect(matchRule(rule, { providerCanonical: "loomy", status: 429 })).toBe(false);
  });

  it("API 路由支持启停、编辑、删除与清空，并保护内置模板", async () => {
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    const ruleModule = await import("@/app/api/optimizer/rules/[ruleId]/route.js");
    const clearModule = await import("@/app/api/optimizer/rules/clear/route.js");
    const rule = await createRule(repo);
    const context = { params: Promise.resolve({ ruleId: rule.ruleId }) };
    // 停用。
    const patch = await ruleModule.PATCH(new Request("http://localhost", { method: "PATCH", body: JSON.stringify({ enabled: false }) }), context);
    expect(patch.status).toBe(200);
    expect((await patch.json()).rule.enabled).toBe(false);
    // 删除。
    const removed = await ruleModule.DELETE(new Request("http://localhost", { method: "DELETE" }), context);
    expect(removed.status).toBe(200);
    expect(await repo.getErrorRuleById(rule.ruleId)).toBeNull();
    // 清空需要 confirm=true。
    const missingConfirm = await clearModule.POST(new Request("http://localhost", { method: "POST", body: JSON.stringify({}) }));
    expect(missingConfirm.status).toBe(400);
    // 内置模板删除返回 409。
    const builtinContext = { params: Promise.resolve({ ruleId: "auto:burst_rate_limit" }) };
    const builtinDelete = await ruleModule.DELETE(new Request("http://localhost", { method: "DELETE" }), builtinContext);
    expect(builtinDelete.status).toBe(409);
  }, 30000);

  it("规则页类别、动作与来源文案在全部 34 个 locale 中都有翻译", () => {
    const dictionaryDir = new URL("../../public/i18n/optimizer/", import.meta.url);
    const locales = fs.readdirSync(dictionaryDir).filter((name) => name.endsWith(".json"));
    const keys = [
      "Short rate limit", "Quota exhausted", "Account disabled", "Queue", "Burst rate limit",
      "Model missing", "Model unavailable", "Unsupported model", "Transient not found",
      "Auth / forbidden", "No credentials", "Transport", "Server error",
      "Cooldown only", "Avoid", "Exclude entirely", "Pre-cooldown", "Pause",
      "Auto", "Template", "Realtime", "History", "User", "Built-in", "Cold start", "AI",
      "Clear learned rules", "Cooldown (ms)", "Built-in rules", "Read-only", "No model",
      "Built-in auto rules are read-only and cannot be deleted.",
    ];
    expect(locales).toHaveLength(34);
    for (const locale of locales) {
      const dictionary = JSON.parse(fs.readFileSync(new URL(locale, dictionaryDir), "utf8"));
      for (const key of keys) {
        expect(dictionary[key], `${locale} missing ${key}`).toBeTruthy();
      }
    }
  });
});
