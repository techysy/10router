// 验证错误签名归一化、参数提取、结构化匹配器和冲突优先级矩阵（Phase 0 0.3/0.4）。
import { describe, expect, it } from "vitest";
import {
  normalizeErrorSignature,
  normalizeErrorText,
  extractRetryAfterMs,
  extractResetAtMs,
  extractAccountLockMs,
  extractModelFromError,
} from "@/lib/optimizer/errorSignature.js";
import { matchRule, matchRules, resolveBestRule } from "@/lib/optimizer/ruleMatcher.js";
import { evaluateRoutingError } from "open-sse/services/errorRouter.js";
import { evaluateErrorEvent } from "@/lib/optimizer/ruleEngine.js";
import { RULE_ENGINE_PREFIXES, formatRuleEngineLine, parseRuleEngineLine, shouldSampleRuleHit, resetRuleHitSampling, filterRuleEngineLogs } from "@/lib/optimizer/ruleEngineLog.js";
import { parseConsoleLine } from "@/lib/optimizer/logParser.js";

describe("errorSignature", () => {
  it("同一文案不同 req_id 归一成同一签名，缺少 req_id 时签名不同", () => {
    // 两个仅 req_id 不同的样本。
    const first = normalizeErrorSignature({ provider: "loomy", status: 429, rawText: "模型服务当前繁忙 req_id=abc123" });
    const second = normalizeErrorSignature({ provider: "loomy", status: 429, rawText: "模型服务当前繁忙 req_id=xyz789" });
    // req_id 被剥离，签名一致。
    expect(first.signature).toBe(second.signature);
    expect(first.signature).toMatch(/^loomy\|429\|模型服务当前繁忙 req_id=<id>$/);
    // 没有 req_id 的样本签名不同。
    const bare = normalizeErrorSignature({ provider: "loomy", status: 429, rawText: "模型服务当前繁忙" });
    expect(bare.signature).not.toBe(first.signature);
  });

  it("剥离 UUID、时间戳、URL、数字和时长，并截断到 200 字符", () => {
    // 混合变量文本。
    const text = normalizeErrorText("Error at 2026-12-17T10:23:45Z https://api.example.com/v1?x=1 id=550e8400-e29b-41d4-a716-446655440000 wait 30s code 500");
    // 变量全部替换为占位符。
    expect(text).toContain("<ts>");
    expect(text).toContain("<url>");
    expect(text).toContain("<uuid>");
    expect(text).toContain("<dur>");
    expect(text).toContain("<n>");
    // 超长文本截断。
    expect(normalizeErrorText("a".repeat(500)).length).toBe(200);
  });

  it("中文与英文错误文案不跨语言归一", () => {
    // 中文样本。
    const zh = normalizeErrorSignature({ provider: "loomy", status: 429, rawText: "服务繁忙" });
    // 英文样本。
    const en = normalizeErrorSignature({ provider: "loomy", status: 429, rawText: "service busy" });
    // 两个签名不同，靠模板或 AI 归纳统一类别。
    expect(zh.signature).not.toBe(en.signature);
  });

  it("候选模型 ID 的版本数字不参与归一化，避免 gpt-4 / gpt-5 签名碰撞", () => {
    // 同一供应商下两个只差版本号的候选模型。
    const candidates = ["p/gpt-4", "p/gpt-5", "p/claude-3-opus"];
    const four = normalizeErrorSignature({ provider: "p", status: 404, rawText: "gpt-4 not found", candidates });
    const five = normalizeErrorSignature({ provider: "p", status: 404, rawText: "gpt-5 not found", candidates });
    // 模型段被保护后保留版本号，不再变成 gpt-<n>。
    expect(four.normalizedText).toBe("gpt-4 not found");
    expect(five.normalizedText).toBe("gpt-5 not found");
    // 不同模型版本得到不同签名。
    expect(four.signature).not.toBe(five.signature);
    // claude-3-opus 同样保留版本数字。
    const claude = normalizeErrorSignature({ provider: "p", status: 404, rawText: "claude-3-opus unavailable", candidates });
    expect(claude.normalizedText).toBe("claude-3-opus unavailable");
    // 未提供候选集时维持旧行为：数字仍是变量。
    expect(normalizeErrorText("gpt-4 not found")).toBe("gpt-<n> not found");
  });

  it("candidates 为空时用 input.model 兜底保护模型版本数字", () => {
    // 单模型请求不再依赖调用方显式传 candidates。
    const four = normalizeErrorSignature({ provider: "p", status: 404, model: "p/gpt-4", rawText: "gpt-4 not found" });
    const five = normalizeErrorSignature({ provider: "p", status: 404, model: "p/gpt-5", rawText: "gpt-5 not found" });
    expect(four.normalizedText).toBe("gpt-4 not found");
    expect(four.signature).not.toBe(five.signature);
  });

  it("模型边界包含 /：llama-3 不跨段命中 meta-llama/llama-3", () => {
    // 候选只有模型段时，不能把完整 ID 中的子串当成点名。
    expect(extractModelFromError("meta-llama/llama-3 not found", null, ["llama-3"])).toBeNull();
    // 完整候选 ID 仍可正常命中。
    expect(extractModelFromError("meta-llama/llama-3 not found", null, ["meta-llama/llama-3"])).toBe("meta-llama/llama-3");
  });

  it("Retry-After 不进入签名，但提取为毫秒", () => {
    // 带 Retry-After 头的 429 事件。
    const result = normalizeErrorSignature({ provider: "loomy", status: 429, headers: { "Retry-After": "1800" }, rawText: "too many requests" });
    // 签名不包含 1800。
    expect(result.signature).not.toContain("1800");
    // 提取为 1800 秒。
    expect(result.extracted.retryAfterMs).toBe(1800000);
    // 数字形式的 body.retry_after 同样生效。
    expect(extractRetryAfterMs({ body: { retry_after: 5 } })).toBe(5000);
    // 文案“3 分钟后重试”解析为 180 秒。
    expect(extractRetryAfterMs({ rawText: "请 3 分钟后重试" })).toBe(180000);
    // 日志文案 "reset after 2m 47s" 解析为 167 秒。
    expect(extractRetryAfterMs({ rawText: "(reset after 2m 47s)" })).toBe(167000);
  });

  it("真实日志发现的时长简写 2m47s 与 44s 归一后一致", () => {
    // 带分钟+秒的账号锁文案。
    const long = normalizeErrorText("[AUTH] qoder-cn | all 2 accounts locked for qmodel_latest (reset after 2m 47s)");
    // 仅秒级的账号锁文案。
    const short = normalizeErrorText("[AUTH] qoder-cn | all 2 accounts locked for qmodel_latest (reset after 44s)");
    // 不同时长写法归一为同一文本。
    expect(long).toBe(short);
  });

  it("提取 reset_at 与 accountLockMs 参数", () => {
    // ISO 时间与 epoch 都能解析为绝对毫秒。
    expect(extractResetAtMs({ body: { reset_at: "2026-12-18T00:00:00Z" } })).toBe(Date.parse("2026-12-18T00:00:00Z"));
    expect(extractResetAtMs({ body: { reset_at: 1797580000 } })).toBe(1797580000 * 1000);
    // 账号锁字段直接读取毫秒。
    expect(extractAccountLockMs({ body: { accountLockMs: 60000 } })).toBe(60000);
    // 缺失时返回 0。
    expect(extractAccountLockMs({})).toBe(0);
  });

  it("provider 经 canonicalProviderId 归一化", () => {
    // 别名泛化为正式供应商 id。
    const result = normalizeErrorSignature({ provider: "loomy", status: 500, rawText: "boom" });
    // 合法 provider 保留自身 id。
    expect(result.providerCanonical).toBe("loomy");
    // 空 provider 回退 unknown。
    expect(normalizeErrorSignature({ status: 500, rawText: "boom" }).providerCanonical).toBe("unknown");
  });
});

describe("ruleMatcher", () => {
  it("status 支持单个数字与数字字符串", () => {
    const event = { providerCanonical: "loomy", status: 429, normalizedText: "busy", headers: {} };
    const base = { ruleId: "r-status", provider: "loomy" };
    // 单个数字不再被忽略。
    expect(matchRule({ ...base, matchJson: { status: 429 } }, event)).toBe(true);
    expect(matchRule({ ...base, matchJson: { status: 500 } }, event)).toBe(false);
    // 数字字符串按数值比较。
    expect(matchRule({ ...base, matchJson: { status: "429" } }, event)).toBe(true);
  });

  it("结构化条件全部满足才命中", () => {
    // 事件：429 + 服务繁忙 + 特定请求头。
    const event = {
      providerCanonical: "loomy",
      status: 429,
      normalizedText: "模型服务当前繁忙",
      headers: { "x-ratelimit-remaining": "0" },
    };
    // 完整匹配条件的规则。
    const rule = {
      ruleId: "r1",
      provider: "loomy",
      namespace: "auto",
      matchJson: { status: [429], bodyContains: ["服务当前繁忙"], bodyNotContains: ["余额不足"], headerContains: ["x-ratelimit-remaining: 0"] },
    };
    // 命中。
    expect(matchRule(rule, event)).toBe(true);
    // 供应商不同不命中。
    expect(matchRule({ ...rule, provider: "other" }, event)).toBe(false);
    // 状态不同不命中。
    expect(matchRule({ ...rule, matchJson: { status: [500] } }, event)).toBe(false);
    // bodyNotContains 命中排除词时不匹配。
    expect(matchRule({ ...rule, matchJson: { bodyNotContains: ["繁忙"] } }, event)).toBe(false);
    // headerContains 不满足时不匹配。
    expect(matchRule({ ...rule, matchJson: { headerContains: ["x-ratelimit-remaining: 10"] } }, event)).toBe(false);
  });

  it("冲突优先级：user > template > 自动 > confidence/hitCount/createdAt", () => {
    // 准备四条不同来源的规则，均命中同一事件。
    const event = { providerCanonical: "loomy", status: 429, normalizedText: "服务繁忙", headers: {} };
    const base = { provider: "loomy", matchJson: { status: [429], bodyContains: ["服务繁忙"] } };
    const rules = [
      { ...base, ruleId: "auto-high", namespace: "auto", source: "auto", confidence: 0.99, hitCount: 100 },
      { ...base, ruleId: "template", source: "template", confidence: 0.5 },
      { ...base, ruleId: "user-low", namespace: "user", source: "user", confidence: 0.1 },
      { ...base, ruleId: "auto-low", namespace: "auto", source: "auto", confidence: 0.6, hitCount: 1 },
    ];
    // 按优先级排序后的顺序。
    const ordered = matchRules(rules, event).map((rule) => rule.ruleId);
    expect(ordered).toEqual(["user-low", "template", "auto-high", "auto-low"]);
    // 多规则聚合取最强，其余作为冲突记录。
    const best = resolveBestRule(rules, event);
    expect(best.rule.ruleId).toBe("user-low");
    expect(best.conflicts).toEqual(["template", "auto-high", "auto-low"]);
  });

  it("同来源内按置信度、命中数、创建时间排序", () => {
    // 三条同来源自动规则。
    const event = { providerCanonical: "loomy", status: 429, normalizedText: "服务繁忙", headers: {} };
    const base = { provider: "loomy", namespace: "auto", source: "auto", matchJson: { bodyContains: ["服务繁忙"] } };
    const rules = [
      { ...base, ruleId: "old", confidence: 0.8, hitCount: 5, createdAt: "2026-01-01T00:00:00Z" },
      { ...base, ruleId: "new", confidence: 0.8, hitCount: 5, createdAt: "2026-02-01T00:00:00Z" },
      { ...base, ruleId: "high-hit", confidence: 0.8, hitCount: 9, createdAt: "2026-03-01T00:00:00Z" },
      { ...base, ruleId: "high-conf", confidence: 0.95, hitCount: 1, createdAt: "2026-03-01T00:00:00Z" },
    ];
    // 期望顺序：高置信度 > 高命中数 > 创建更晚的（新规则优先，P1-7）。
    const ordered = matchRules(rules, event).map((rule) => rule.ruleId);
    expect(ordered).toEqual(["high-conf", "high-hit", "new", "old"]);
  });

  it("bodyContains 同时匹配原始文本中的数字/时长/UUID 关键词", () => {
    // 归一化文本里数字已变成 <n>，原始正文仍保留关键词。
    const event = {
      providerCanonical: "p",
      status: 429,
      normalizedText: "quota exceeded <n>",
      rawText: "Quota exceeded 100 requests",
      headers: {},
    };
    const base = { ruleId: "r1", provider: "p", matchJson: { bodyContains: ["quota exceeded 100"] } };
    expect(matchRule(base, event)).toBe(true);
    // 时长关键词 "2m 47s" 在归一化文本中是 <dur>，原始正文仍可命中。
    expect(matchRule({ ...base, matchJson: { bodyContains: ["2m 47s"] } }, {
      ...event,
      normalizedText: "reset after <dur>",
      rawText: "reset after 2m 47s",
    })).toBe(true);
    // UUID 关键词同样回退原始正文。
    expect(matchRule({ ...base, matchJson: { bodyContains: ["550e8400-e29b-41d4-a716-446655440000"] } }, {
      ...event,
      normalizedText: "id <uuid>",
      rawText: "id 550e8400-e29b-41d4-a716-446655440000",
    })).toBe(true);
    // 两个文本都没有的关键词仍然不命中。
    expect(matchRule({ ...base, matchJson: { bodyContains: ["quota exceeded 999"] } }, event)).toBe(false);
  });

  it("200 条规则匹配 P95 < 1ms", () => {
    // 构造 200 条混合条件规则。
    const rules = Array.from({ length: 200 }, (_, index) => ({
      ruleId: `r${index}`,
      provider: index % 2 === 0 ? "loomy" : "qoder",
      namespace: "auto",
      source: "auto",
      confidence: 0.5 + (index % 10) * 0.05,
      hitCount: index,
      matchJson: { status: [429 + (index % 3)], bodyContains: [`err${index % 7}`], headerContains: [`x-key: v${index % 5}`] },
    }));
    // 事件命中最后几条规则。
    const event = { providerCanonical: "loomy", status: 429, normalizedText: "err0", headers: { "x-key": "v0" } };
    // 记录每次匹配耗时。
    const samples = [];
    for (let i = 0; i < 1000; i += 1) {
      // 使用高精度计时。
      const start = performance.now();
      matchRules(rules, event);
      samples.push(performance.now() - start);
    }
    // 排序后取 P95。
    samples.sort((a, b) => a - b);
    const p95 = samples[Math.floor(samples.length * 0.95)];
    // 阈值 P95 < 1ms。
    expect(p95).toBeLessThan(1);
  });
});

describe("模型版本保护的两条入口", () => {
  const runtime = {
    enabled: true,
    rules: [{ ruleId: "r", provider: "p", category: "transient_not_found", action: "cooldown", matchJson: { status: [404], bodyContains: ["not found"] } }],
    cooldownConfigs: {},
  };

  it("combo 入口：candidates 为空时用 model 兜底，gpt-4/gpt-5 签名不同", () => {
    const four = evaluateRoutingError({ provider: "p", model: "p/gpt-4", status: 404, rawText: "gpt-4 not found", nowMs: 1000 }, runtime);
    const five = evaluateRoutingError({ provider: "p", model: "p/gpt-5", status: 404, rawText: "gpt-5 not found", nowMs: 1000 }, runtime);
    expect(four.normalized.normalizedText).toBe("gpt-4 not found");
    expect(four.signature).not.toBe(five.signature);
  });

  it("combo 入口：候选 llama-3 不跨 / 命中 meta-llama/llama-3", () => {
    const result = evaluateRoutingError({
      provider: "p", model: "p/llama-3", status: 404,
      rawText: "meta-llama/llama-3 not found", candidates: ["llama-3"], nowMs: 1000,
    }, runtime);
    expect(result.decision.scope).toBe("provider");
    expect(result.decision.model).toBeNull();
  });

  it("evaluateErrorEvent 入口同样用 model 兜底保护版本数字", async () => {
    const rule = { ruleId: "r", provider: "p", action: "observe", matchJson: { status: [404], bodyContains: ["gpt-4"] } };
    const result = await evaluateErrorEvent({ provider: "p", model: "p/gpt-4", status: 404, rawText: "gpt-4 not found", rules: [rule], nowMs: 1000 });
    expect(result.matched).toBe(true);
    expect(result.normalized.normalizedText).toBe("gpt-4 not found");
  });
});

describe("ruleEngineLog", () => {
  it("7 类前缀格式化后可完整解析回结构化字段", () => {
    // 七类前缀都能往返序列化。
    for (const prefix of RULE_ENGINE_PREFIXES) {
      // 构造包含字符串、数字、对象字段的日志行。
      const line = formatRuleEngineLine(prefix, { traceId: "t1", status: 429, decision: { action: "cooldown", cooldownMs: 60000 }, note: "含 空格" });
      // 解析回结构化结果。
      const parsed = parseRuleEngineLine(line);
      // 前缀一致。
      expect(parsed.prefix).toBe(prefix);
      // 字段值正确还原。
      expect(parsed.fields.traceId).toBe("t1");
      expect(parsed.fields.status).toBe(429);
      expect(parsed.fields.decision).toEqual({ action: "cooldown", cooldownMs: 60000 });
      expect(parsed.fields.note).toBe("含 空格");
    }
  });

  it("旧 logParser 跳过规则引擎前缀行，避免重复计数", () => {
    // 构造一条带 status=429 的 ERROR_EVENT 行。
    const line = formatRuleEngineLine("ERROR_EVENT", { traceId: "t1", provider: "loomy", status: 429, signature: "loomy|429|unknown" });
    // 旧解析器不应识别为错误事件。
    expect(parseConsoleLine(line)).toBeNull();
    // 普通错误行仍正常解析。
    expect(parseConsoleLine("❌ loomy [429]: 模型服务当前繁忙").status).toBe(429);
  });

  it("[RULE_HIT] 日志每规则每分钟最多一条采样", () => {
    // 清空采样状态。
    resetRuleHitSampling();
    // 固定时间。
    const nowMs = Date.parse("2026-12-17T10:00:10.000Z");
    // 同一规则同一分钟第一条放行。
    expect(shouldSampleRuleHit("r1", nowMs)).toBe(true);
    // 第二条被采样过滤。
    expect(shouldSampleRuleHit("r1", nowMs + 1000)).toBe(false);
    // 其他规则不受影响。
    expect(shouldSampleRuleHit("r2", nowMs)).toBe(true);
    // 进入下一分钟重新放行。
    expect(shouldSampleRuleHit("r1", nowMs + 60000)).toBe(true);
  });

  it("日志查看器按规则引擎前缀过滤并保持原始顺序", () => {
    // 混合路由日志与多种规则引擎前缀行。
    const hitLine = formatRuleEngineLine("RULE_HIT", { traceId: "t1", ruleId: "r1" });
    const missLine = formatRuleEngineLine("RULE_MISS", { traceId: "t2", sig: "loomy|500|x" });
    const lines = ["[COMBO] router: main → p/a", hitLine, missLine, hitLine];
    // 全部规则引擎行按原顺序返回。
    expect(filterRuleEngineLogs(lines)).toEqual([hitLine, missLine, hitLine]);
    // 指定前缀只返回对应行。
    expect(filterRuleEngineLogs(lines, "RULE_HIT")).toEqual([hitLine, hitLine]);
    // 非数组输入安全返回空数组。
    expect(filterRuleEngineLogs(null)).toEqual([]);
  });
});
