#!/usr/bin/env node
// 读取运行中网关的路由决策账本，输出“智能路由到底有没有效果”的审计摘要。
// 用法：node scripts/audit-routing-decisions.mjs [--url http://127.0.0.1:20128] [--minutes 60] [--combo autoModel] [--json]
// 依赖 GET /api/optimizer/routing-decisions（账本由请求收尾时异步写入 SQLite）。

function parseArgs(argv) {
  const args = { url: "http://127.0.0.1:20128", minutes: 60, limit: 5000, combo: "", json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--url") args.url = argv[++i] || args.url;
    else if (a === "--minutes") args.minutes = Number(argv[++i]) || args.minutes;
    else if (a === "--limit") args.limit = Number(argv[++i]) || args.limit;
    else if (a === "--combo") args.combo = argv[++i] || "";
    else if (a === "--json") args.json = true;
  }
  return args;
}

const isOk = (s) => Number.isFinite(Number(s)) && Number(s) >= 200 && Number(s) < 400;

function summarize(rows) {
  const total = rows.length;
  const ok = rows.filter((r) => isOk(r.status)).length;
  const firstAttemptOk = rows.filter((r) => Array.isArray(r.attempts) && r.attempts.length && isOk(r.attempts[0].status)).length;
  const attempts = rows.reduce((s, r) => s + (Array.isArray(r.attempts) ? r.attempts.length : 0), 0);
  const withDuration = rows.filter((r) => Number.isFinite(Number(r.durationMs)));
  const avgDuration = withDuration.length ? withDuration.reduce((s, r) => s + Number(r.durationMs), 0) / withDuration.length : 0;
  const l2Applied = rows.filter((r) => r.l2Applied).length;
  const allCooling = rows.filter((r) => r.allCoolingFallback).length;
  const beforeFirst = rows.filter((r) => r.l2?.before?.[0]?.model === r.attempts?.[0]?.model).length;
  const afterFirst = rows.filter((r) => r.l2?.after?.[0]?.model === r.attempts?.[0]?.model).length;
  const l2Changed = rows.filter((r) => r.l2?.before?.[0]?.model && r.l2?.after?.[0]?.model && r.l2.before[0].model !== r.l2.after[0].model).length;
  // 影子对比（只记录、不改排序）：短窗劣化 / 额度节奏各有多少条会改首选。
  const shadowDegradationChanged = rows.filter((r) => r.shadow?.degradation?.changed === true).length;
  const shadowQuotaPaceChanged = rows.filter((r) => r.shadow?.quotaPace?.changed === true).length;
  const shadowAnyChanged = rows.filter((r) => r.shadow?.degradation?.changed === true || r.shadow?.quotaPace?.changed === true).length;
  const byOutcome = {};
  const byRouterSource = {};
  const tried = new Map();
  const failed = new Map();
  for (const r of rows) {
    byOutcome[r.outcome || "unknown"] = (byOutcome[r.outcome || "unknown"] || 0) + 1;
    byRouterSource[r.routerSource || "(none)"] = (byRouterSource[r.routerSource || "(none)"] || 0) + 1;
    for (const a of r.attempts || []) {
      tried.set(a.model, (tried.get(a.model) || 0) + 1);
      if (!isOk(a.status)) failed.set(a.model, (failed.get(a.model) || 0) + 1);
    }
  }
  return {
    total, success: ok, successRate: total ? ok / total : 0,
    firstAttemptOk, firstAttemptSuccessRate: total ? firstAttemptOk / total : 0,
    avgAttempts: total ? attempts / total : 0, avgDurationMs: avgDuration,
    l2Applied, l2AppliedRate: total ? l2Applied / total : 0,
    allCoolingFallback: allCooling, allCoolingFallbackRate: total ? allCooling / total : 0,
    l2ChangedTop: l2Changed,
    shadowChanged: { degradation: shadowDegradationChanged, quotaPace: shadowQuotaPaceChanged, any: shadowAnyChanged },
    firstAttemptMatchesBeforeTop: beforeFirst,
    firstAttemptMatchesAfterTop: afterFirst,
    byOutcome, byRouterSource,
    topTried: [...tried.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15),
    topFailed: [...failed.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const params = new URLSearchParams({ sinceMinutes: String(args.minutes), limit: String(args.limit) });
  if (args.combo) params.set("comboName", args.combo);
  const url = `${args.url.replace(/\/$/, "")}/api/optimizer/routing-decisions?${params.toString()}`;
  let payload;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    payload = await res.json();
  } catch (error) {
    console.error(`[audit] 无法读取账本：${error?.message || error}`);
    console.error(`[audit] 请确认网关在运行且 URL 正确：${url}`);
    process.exitCode = 1;
    return;
  }
  const rows = Array.isArray(payload.decisions) ? payload.decisions : [];
  const s = summarize(rows);
  if (args.json) {
    console.log(JSON.stringify({ url, rows: rows.length, summary: s }, null, 2));
    return;
  }
  console.log(`\n路由决策账本审计（最近 ${args.minutes} 分钟，${rows.length} 条记录）`);
  console.log(`总请求: ${s.total} | 最终成功: ${s.success} (${(s.successRate * 100).toFixed(1)}%) | 首次尝试成功: ${s.firstAttemptOk} (${(s.firstAttemptSuccessRate * 100).toFixed(1)}%)`);
  console.log(`平均尝试次数: ${s.avgAttempts.toFixed(2)} | 平均耗时: ${s.avgDurationMs.toFixed(0)}ms`);
  console.log(`L2 实际执行: ${s.l2Applied}/${s.total} (${(s.l2AppliedRate * 100).toFixed(1)}%) | 全冷却兜底: ${s.allCoolingFallback} (${(s.allCoolingFallbackRate * 100).toFixed(1)}%)`);
  console.log(`L2 头名被改写: ${s.l2ChangedTop} | 首次尝试命中 L2 前头名: ${s.firstAttemptMatchesBeforeTop} | 命中 L2 后头名: ${s.firstAttemptMatchesAfterTop}`);
  console.log(`影子对比（只记录，不改实际排序）: 短窗劣化 ${s.shadowChanged.degradation} | 额度节奏 ${s.shadowChanged.quotaPace} | 任一 ${s.shadowChanged.any}`);
  console.log(`outcomes: ${JSON.stringify(s.byOutcome)}`);
  console.log(`routerSource: ${JSON.stringify(s.byRouterSource)}`);
  console.log(`\n最常被尝试的模型:`);
  for (const [model, n] of s.topTried) console.log(`  ${String(n).padStart(4)}  ${model}`);
  console.log(`\n失败次数最多的模型:`);
  for (const [model, n] of s.topFailed) console.log(`  ${String(n).padStart(4)}  ${model}`);
  console.log("\n提示: 若 routerSource 几乎全是 cache_miss、首次尝试命中率没有提升，说明 router 没有真正接管路由。");
  console.log("字段说明: l2Applied=false 表示该请求没有执行 L2（例如全冷却兜底/未授权）；allCoolingFallback=true 表示全冷却兜底放行了全部候选。");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
