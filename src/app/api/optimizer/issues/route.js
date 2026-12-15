// 合并历史日志建议和实时限流状态，返回供"生成策略"弹窗使用的问题列表。
import path from "node:path";
import { NextResponse } from "next/server";
import { getCombos } from "@/lib/db/repos/combosRepo.js";
import { getDataDir } from "@/lib/dataDir.js";
import { scanHistoryStrategy } from "@/lib/optimizer/historyAdvisor";
import { canonicalProviderId } from "@/lib/optimizer/providerAliases.js";
import { isModelDisabled } from "@/lib/optimizer/modelIdentity.js";
import { getDisabledModels } from "@/lib/disabledModelsDb.js";
import { listProviderRateLimits } from "open-sse/services/modelRateLimitCooldown.js";

export const dynamic = "force-dynamic";
export const revalidate = 0;

// 根据历史信号给出默认的建议动作；限流/排队优先建议限流策略。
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

// 主处理函数：POST 时执行新的扫描 + 合并，GET 时尝试读取最近缓存。
async function buildIssuesPayload(body = {}) {
  const days = Math.max(1, Math.min(14, Number(body.days) || 3));
  // 组合必须从真实仓储读取，否则历史扫描拿不到任何组合成员，永远返回空建议。
  const combos = await getCombos().catch(() => []);
  // 手动禁用模型不参与建议：先从组合成员中剔除，再交给历史扫描。
  const disabled = await getDisabledModels().catch(() => ({}));
  const scopedCombos = combos.map((combo) => ({
    ...combo,
    models: (combo.models || []).filter((model) => !isModelDisabled(disabled, model)),
  }));
  // 日志目录与 history 接口一致，默认使用数据目录下的 logs。
  const logDir = body.logDir || path.join(getDataDir(), "logs");
  // 合并历史扫描结果和实时限流状态。
  const [historyResult, rateLimits] = await Promise.all([
    scanHistoryStrategy({ days, combos: scopedCombos, logDir }).catch(() => ({ recommendations: [], summary: "" })),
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
    const current = providerIssues.get(provider) || {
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
      category: recommendation.category,
    };
    // 同一供应商出现多条历史建议时合并计数，而不是拆成多个 issue。
    if (current !== providerIssues.get(provider)) {
      const mergeCount = (key) => Number(current[key] || 0) + Number(recommendation.metrics?.[key] || 0);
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
      current.summary = `供应商 ${provider} 在 ${new Date(rl.lastRateLimitAt).toLocaleString()} 收到 429，当前冷却 ${Math.ceil(rl.cooldownMs / 1000)}s，来源：${rl.source === "retry_after" ? "上游 Retry-After" : "指数退避"}${current.summary ? `；${current.summary}` : ""}`;
      current.rateLimit = { consecutive: rl.consecutive, total: rl.total, remainingSeconds: rl.remainingSeconds };
      providerIssues.set(provider, current);
      continue;
    }
    providerIssues.set(provider, {
      source: "rate_limit",
      type: "active_cooldown",
      title: `当前处于限流冷却中，剩余 ${rl.remainingSeconds}s`,
      summary: `供应商 ${provider} 在 ${new Date(rl.lastRateLimitAt).toLocaleString()} 收到 429，当前冷却 ${Math.ceil(rl.cooldownMs / 1000)}s，来源：${rl.source === "retry_after" ? "上游 Retry-After" : "指数退避"}`,
      confidence: "high",
      metrics: { consecutive: rl.consecutive, total: rl.total, lastRetryAfterSeconds: Math.round((rl.lastRetryAfterMs || 0) / 1000) },
      recent: {},
      lastSeen: rl.lastRateLimitAt,
      modelCount: 0,
      models: [],
      defaultAction: "rateLimit",
      defaultWeight: 100,
      defaultPriority: 200,
      category: "short_rate_limit",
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
    logDir,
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
