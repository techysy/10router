// 合并历史日志建议和实时限流状态，返回供"生成策略"弹窗使用的问题列表。
import path from "node:path";
import { NextResponse } from "next/server";
import { getCombos } from "@/lib/db/repos/combosRepo.js";
import { getSettings } from "@/lib/db/repos/settingsRepo.js";
import { getDataDir } from "@/lib/dataDir.js";
import { scanHistoryStrategy } from "@/lib/optimizer/historyAdvisor";
import { collectHistoryLogInputs } from "@/lib/optimizer/historyLogSource.js";
import { canonicalProviderId } from "@/lib/optimizer/providerAliases.js";
import { isModelDisabled } from "@/lib/optimizer/modelIdentity.js";
import { getConsoleLogEntries } from "@/lib/consoleLogBuffer.js";
import { getDisabledModels } from "@/lib/disabledModelsDb.js";
import { listProviderRateLimits } from "open-sse/services/modelRateLimitCooldown.js";

export const dynamic = "force-dynamic";
export const revalidate = 0;

// 按历史信号给出默认的建议动作；限流/排队优先建议限流策略。
function inferActionFromHistory(recommendation) {
  const action = recommendation?.rule?.action;
  if (!action) return null;
  // 近期限流或排队较多 → 建议限流策略。
  if (action === "avoid" && (recommendation?.metrics?.rateLimits + recommendation?.metrics?.queues >= 3)) return "rateLimit";
  // 额度耗尽或服务端错误 → 降权。
  if (action === "avoid") return "avoid";
  // 观察 → 保持观察。
  if (action === "observe") return "observe";
  // 其他沿用历史输出。
  return action;
}

// 按实时信号口径预估限流时长：优先 Retry-After，否则 baseSeconds × multiplier^(n-1)，并夹在 maxSeconds 内。
// 与 modelRateLimitCooldown.recordModelRateLimit 的公式一致，只用于界面展示和默认值。
function estimateCooldownSeconds(policy = {}, { consecutive = 1, retryAfterSeconds = 0 } = {}) {
  // 退避底数。
  const baseSeconds = Number(policy.baseSeconds) > 0 ? Number(policy.baseSeconds) : 60;
  // 最大冷却上限。
  const maxSeconds = Math.max(baseSeconds, Number(policy.maxSeconds) > 0 ? Number(policy.maxSeconds) : 86400);
  // 退避倍数限制在 1～4。
  const multiplier = Math.min(4, Math.max(1, Number(policy.backoffMultiplier) || 2));
  // 明确 Retry-After 优先，且受用户“遵守 Retry-After”开关控制。
  const explicitSeconds = policy.respectRetryAfter !== false && Number(retryAfterSeconds) > 0 ? Number(retryAfterSeconds) : 0;
  // 指数退避按连续次数递增，指数最多 10。
  const backoffSeconds = baseSeconds * Math.pow(multiplier, Math.min(10, Math.max(0, Number(consecutive || 1) - 1)));
  // 最终取明确值与退避中较大者，并夹在上限内。
  return Math.max(1, Math.ceil(Math.min(maxSeconds, explicitSeconds > 0 ? explicitSeconds : backoffSeconds)));
}

// 把冷却来源标签翻译成面板可本地化的中文短语（面板侧有对应的正则与词条）。
function describeCooldownSource(source) {
  // 上游明确等待（Retry-After / rate-limit-reset 头）。
  if (source === "retry_after") return "上游 Retry-After";
  // 账号锁绝对时长（auth 层解析出的 resetsAtMs，不是上游头）。
  if (source === "account_lock_until") return "账号锁绝对重置时间";
  // 账号锁相对时长（auth 层 fallbackMs，没有绝对 reset）。
  if (source === "account_lock") return "账号锁时长";
  // 组合层按连续次数算出的指数退避（完全无线索时的防御）。
  return "指数退避";
}

// 拼接“供应商在某时刻收到某状态码，当前冷却多久，来源是什么”的说明。
function describeRateLimit(provider, record) {
  // 状态码可能是 429，也可能是带并发上限信号的 409/502，不能写死。
  const status = record.lastStatus || 429;
  const seconds = Math.ceil(record.cooldownMs / 1000);
  const source = describeCooldownSource(record.source);
  return `供应商 ${provider} 在 ${new Date(record.lastRateLimitAt).toLocaleString()} 收到 ${status}，当前冷却 ${seconds}s，来源：${source}`;
}

// 主处理函数：POST 时执行新的扫描 + 合并，GET 时尝试读取最近缓存。
async function buildIssuesPayload(body = {}) {
  // 小时窗口优先：1～12 的整数；未传时为 null，退回天级窗口。
  const hours = body.hours == null || Number(body.hours) <= 0 ? null : Math.max(1, Math.min(12, Number(body.hours)));
  // 默认读取最近 3 个日志日，最大 14 天。
  const days = Math.max(1, Math.min(14, Number(body.days) || 3));
  // 组合必须从真实仓储读取，否则历史扫描拿不到任何组合成员，永远返回空建议。
  const combos = await getCombos().catch(() => []);
  // 限流时长口径来自自动优化器设置，和请求侧实时冷却共用同一组参数。
  const settingsRow = await getSettings().catch(() => null);
  // 只读取需要的字段，避免把完整设置带进接口响应。
  const rateLimitPolicy = {
    respectRetryAfter: settingsRow?.autoOptimizer?.rateLimitRespectRetryAfter !== false,
    baseSeconds: settingsRow?.autoOptimizer?.rateLimitBaseSeconds,
    maxSeconds: settingsRow?.autoOptimizer?.rateLimitMaxSeconds,
    backoffMultiplier: settingsRow?.autoOptimizer?.rateLimitBackoffMultiplier,
  };
  // 手动禁用模型不参与建议：先从组合成员中剔除，再交给历史扫描。
  const disabled = await getDisabledModels().catch(() => ({}));
  const scopedCombos = combos.map((combo) => ({
    ...combo,
    models: (combo.models || []).filter((model) => !isModelDisabled(disabled, model)),
  }));
  // 日志目录与 history 接口一致，默认使用数据目录下的 logs。
  const logDir = body.logDir || path.join(getDataDir(), "logs");
  // 与 history 接口共用同一份日志来源：归档尾部 + 实时缓冲去重。
  // 此前 issues 完全不读实时缓冲，dev 模式或归档停写时“生成策略”永远没有历史信号。
  const logInputs = await collectHistoryLogInputs({
    logDir,
    bufferLines: getConsoleLogEntries(2000).map((entry) => entry.line),
  });
  // 合并历史扫描结果和实时限流状态。
  const [historyResult, rateLimits] = await Promise.all([
    scanHistoryStrategy({ days, hours, combos: scopedCombos, logDir, liveLines: logInputs.liveLines }).catch(() => ({ recommendations: [], summary: "" })),
    Promise.resolve(listProviderRateLimits({})),
  ]);
  // 按 provider 聚合问题；一个供应商只输出一条可生成策略的问题。
  const providerIssues = new Map();
  const readProvider = (value) => canonicalProviderId(value) || String(value || "").trim().toLowerCase();
  for (const recommendation of historyResult.recommendations || []) {
    // 手动禁用模型不参与建议：过滤证据模型，全部被禁用时跳过该条建议。
    const sourceModels = Array.isArray(recommendation?.models) ? recommendation.models : [];
    const visibleModels = sourceModels.filter((model) => !isModelDisabled(disabled, model));
    if (sourceModels.length && !visibleModels.length) continue;
    recommendation.models = visibleModels;
    recommendation.modelCount = visibleModels.length;
    const provider = readProvider(recommendation?.rule?.provider || recommendation?.provider || "");
    if (!provider) continue;
    // 先读已有条目：首次插入是 undefined，后续条目才是真正需要合并的情况。
    const existing = providerIssues.get(provider);
    const current = existing || {
      provider,
      source: "history",
      type: "history_signal",
      title: recommendation.title,
      summary: recommendation.summary,
      confidence: recommendation.confidence,
      metrics: recommendation.metrics,
      recent: recommendation.recent,
      lastSeen: recommendation.lastSeen,
      modelCount: recommendation.modelCount ?? recommendation.models?.length ?? 0,
      models: recommendation.models || [],
      defaultAction: inferActionFromHistory(recommendation),
      defaultWeight: recommendation?.rule?.weight || 30,
      defaultPriority: recommendation?.rule?.priority || 100,
      // 历史建议的限流时长按最大 Retry-After 和基础退避预估，供界面展示。
      defaultCooldownSeconds: estimateCooldownSeconds(rateLimitPolicy, {
        consecutive: 1,
        retryAfterSeconds: Number(recommendation?.rule?.evidence?.maxRetryAfterSeconds) || 0,
      }),
      category: recommendation.category,
    };
    // 同一供应商出现多条历史建议时合并计数，而不是拆成多个 issue。
    if (existing) {
      const mergeCount = (key) => Number(current.metrics?.[key] || 0) + Number(recommendation.metrics?.[key] || 0);
      current.metrics = {
        ...current.metrics,
        rateLimits: mergeCount("rateLimits"),
        queues: mergeCount("queues"),
        quotas: mergeCount("quotas"),
        serverErrors: mergeCount("serverErrors"),
        transportErrors: mergeCount("transportErrors"),
        authErrors: mergeCount("authErrors"),
        recentSignals: Number(current.metrics?.recentSignals || 0) + Number(recommendation.metrics?.recentSignals || 0),
      };
      current.models = [...new Set([...current.models, ...(recommendation.models || [])])];
      current.modelCount = current.models.length;
      current.confidence = recommendation.confidence === "high" ? "high" : current.confidence;
      // 合并后重算默认动作与时长的证据：只基于第一条会低估后续条目的限流信号。
      const mergedAction = inferActionFromHistory(recommendation);
      if (mergedAction === "rateLimit" || current.defaultAction !== "rateLimit") {
        current.defaultAction = mergedAction || current.defaultAction;
      }
      current.defaultCooldownSeconds = Math.max(
        Number(current.defaultCooldownSeconds) || 0,
        estimateCooldownSeconds(rateLimitPolicy, {
          consecutive: 1,
          retryAfterSeconds: Number(recommendation?.rule?.evidence?.maxRetryAfterSeconds) || 0,
        }),
      );
    }
    providerIssues.set(provider, current);
  }
  // 实时限流状态合并到同一供应商问题；没有历史问题时单独成条。
  for (const rl of rateLimits) {
    if (!rl.active) continue;
    const provider = readProvider(rl.provider);
    if (!provider) continue;
    const current = providerIssues.get(provider);
    // 实时冷却优先建议限流策略，保留历史证据供用户判断。
    if (current) {
      current.source = "rate_limit";
      current.defaultAction = "rateLimit";
      current.defaultWeight = 100;
      current.defaultPriority = 200;
      current.confidence = "high";
      current.title = `当前处于限流冷却中，剩余 ${rl.remainingSeconds}s`;
      current.summary = `${describeRateLimit(provider, rl)}${current.summary ? `；${current.summary}` : ""}`;
      current.rateLimit = {
        consecutive: rl.consecutive,
        total: rl.total,
        remainingSeconds: rl.remainingSeconds,
        // 评审 P2-10：透出监控字段供面板显示"为什么冷却这么长"和调参依据。
        source: rl.source,
        lastCategory: rl.lastCategory || null,
        rawRetryAfterMs: rl.rawRetryAfterMs || null,
        retryAfterTruncated: !!rl.retryAfterTruncated,
      };
      // 当前实时冷却本身就是本次建议的限流时长口径。
      current.defaultCooldownSeconds = estimateCooldownSeconds(rateLimitPolicy, {
        consecutive: rl.consecutive,
        retryAfterSeconds: (rl.lastRetryAfterMs || 0) / 1000,
      });
      providerIssues.set(provider, current);
      continue;
    }
    providerIssues.set(provider, {
      source: "rate_limit",
      type: "active_cooldown",
      title: `当前处于限流冷却中，剩余 ${rl.remainingSeconds}s`,
      summary: describeRateLimit(provider, rl),
      confidence: "high",
      metrics: { consecutive: rl.consecutive, total: rl.total, lastRetryAfterSeconds: Math.round((rl.lastRetryAfterMs || 0) / 1000) },
      recent: {},
      lastSeen: rl.lastRateLimitAt,
      modelCount: 0,
      models: [],
      defaultAction: "rateLimit",
      defaultWeight: 100,
      defaultPriority: 200,
      defaultCooldownSeconds: estimateCooldownSeconds(rateLimitPolicy, {
        consecutive: rl.consecutive,
        retryAfterSeconds: (rl.lastRetryAfterMs || 0) / 1000,
      }),
      category: "short_rate_limit",
      rateLimit: {
        consecutive: rl.consecutive,
        total: rl.total,
        remainingSeconds: rl.remainingSeconds,
        source: rl.source,
        lastCategory: rl.lastCategory || null,
        rawRetryAfterMs: rl.rawRetryAfterMs || null,
        retryAfterTruncated: !!rl.retryAfterTruncated,
      },
    });
  }
  // 转换成数组输出，按 provider 名排序；每个供应商只有一个 issue。
  const providers = [...providerIssues.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([provider, issue]) => ({ provider, issues: [{ ...issue, provider }] }));
  return {
    summary: historyResult.summary || `已读取 ${providers.length} 个供应商的问题（含实时限流状态）`,
    generatedAt: new Date().toISOString(),
    days,
    hours,
    logDir,
    // 日志窗口与归档来源：面板据此解释“最近 N 小时为什么没有历史信号”。
    newestLogAt: historyResult.newestLogAt || null,
    recentWindowStart: historyResult.recentWindowStart || null,
    recentWindowLabel: historyResult.recentWindowLabel || null,
    archiveFile: logInputs.archiveFile,
    archiveLastWriteAt: Number.isFinite(logInputs.archiveLastWriteAt) ? new Date(logInputs.archiveLastWriteAt).toISOString() : null,
    liveLineCount: logInputs.liveLines.length,
    providers,
  };
}

export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const payload = await buildIssuesPayload(body);
    return NextResponse.json(payload);
  } catch (error) {
    console.error("[optimizer/issues] error:", error.message);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function GET() {
  try {
    const payload = await buildIssuesPayload({});
    return NextResponse.json(payload);
  } catch (error) {
    console.error("[optimizer/issues] error:", error.message);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
