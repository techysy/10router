// 合并历史日志建议和实时限流状态，返回供"生成策略"弹窗使用的问题列表。
import { NextResponse } from "next/server";
import { getSettings } from "@/lib/localDb";
import { scanHistoryStrategy } from "@/lib/optimizer/historyAdvisor";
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
  // 读取当前设置，拿到已有规则和组合列表。
  const settings = await getSettings();
  // 组合列表用于限定候选范围，和 history API 保持一致。
  const combos = Array.isArray(settings.combos) ? settings.combos : [];
  // 历史日志扫描器需要日志目录，从运行时路径或默认位置推断。
  let logDir = body.logDir;
  if (!logDir && settings.runtimePaths?.logDir) logDir = settings.runtimePaths.logDir;
  // 合并历史扫描结果和实时限流状态。
  const [historyResult, rateLimits] = await Promise.all([
    scanHistoryStrategy({ days, combos, logDir }).catch(() => ({ recommendations: [], summary: "" })),
    Promise.resolve(listProviderRateLimits({})),
  ]);
  // 按 provider 聚合问题。
  const providerIssues = new Map();
  // 历史建议先加入。
  for (const recommendation of historyResult.recommendations || []) {
    const provider = recommendation?.rule?.provider || "";
    if (!provider) continue;
    const list = providerIssues.get(provider) || [];
    list.push({
      source: "history",
      type: "history_signal",
      title: recommendation.title,
      summary: recommendation.summary,
      confidence: recommendation.confidence,
      metrics: recommendation.metrics,
      recent: recommendation.recent,
      lastSeen: recommendation.lastSeen,
      defaultAction: inferActionFromHistory(recommendation),
      defaultWeight: recommendation?.rule?.weight || 30,
      defaultPriority: recommendation?.rule?.priority || 100,
      category: recommendation.category,
    });
    providerIssues.set(provider, list);
  }
  // 实时限流状态补充；只加冷却中的供应商。
  for (const rl of rateLimits) {
    if (!rl.active) continue;
    const provider = rl.provider;
    const list = providerIssues.get(provider) || [];
    list.push({
      source: "rate_limit",
      type: "active_cooldown",
      title: `当前处于限流冷却中，剩余 ${rl.remainingSeconds}s`,
      summary: `供应商 ${provider} 在 ${new Date(rl.lastRateLimitAt).toLocaleString()} 收到 429，当前冷却 ${Math.ceil(rl.cooldownMs / 1000)}s，来源：${rl.source === "retry_after" ? "上游 Retry-After" : "指数退避"}`,
      confidence: "high",
      metrics: { consecutive: rl.consecutive, total: rl.total, lastRetryAfterSeconds: Math.round((rl.lastRetryAfterMs || 0) / 1000) },
      recent: {},
      lastSeen: rl.lastRateLimitAt,
      defaultAction: "rateLimit",
      defaultWeight: 100,
      defaultPriority: 200,
      category: "short_rate_limit",
    });
    providerIssues.set(provider, list);
  }
  // 转换成数组输出，按 provider 名排序。
  const providers = [...providerIssues.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([provider, issues]) => ({ provider, issues }));
  return {
    summary: historyResult.summary || `已读取 ${providers.length} 个供应商的问题（含实时限流状态）`,
    generatedAt: new Date().toISOString(),
    days,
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
