// 一次日志分析的编排：快照、解析、统计、建议、持久化和安全清理。
import { getSettings } from "@/lib/db/repos/settingsRepo.js";
import {
  createOptimizerRun,
  updateOptimizerRun,
  pruneOptimizerRuns,
  getOptimizerUsageMetadata,
} from "@/lib/db/index.js";
import { parseLogSnapshot } from "./logParser.js";
import { buildOptimizerAiPayload } from "./redaction.js";
import { buildAnalysisSummary, buildDeterministicSuggestions, sanitizeAiSuggestions } from "./analyzer.js";
import { captureConsoleSnapshot, cleanupAnalyzedSnapshot } from "./logSnapshot.js";
import { isModelDisabled } from "./modelIdentity.js";

// 将用量元数据合并为轻量成功/失败统计，不读取账号或正文。
function summarizeUsage(rows) {
  // 建立模型到流量统计的映射。
  const byModel = new Map();
  // 遍历最近用量记录。
  for (const row of rows || []) {
    // 规范化模型名，缺少模型时跳过。
    const model = row.model ? `${row.provider ? `${row.provider}/` : ""}${row.model}` : "";
    if (!model) continue;
    // 获取或创建模型统计。
    const current = byModel.get(model) || { model, requests: 0, successes: 0, failures: 0, rateLimited: 0, promptTokens: 0, completionTokens: 0 };
    // 请求数加一。
    current.requests += 1;
    // 将状态转成小写便于判断。
    const status = String(row.status || "").toLowerCase();
    // 429 和限流状态单独计数。
    if (status.includes("429") || status.includes("rate")) current.rateLimited += 1;
    // 2xx/success/ok 视为成功，其余非空失败状态计为失败。
    if (!status || status === "success" || status === "ok" || status === "200") current.successes += 1;
    else current.failures += 1;
    // 累计 token 仅用于后续成本/额度分析。
    current.promptTokens += Number(row.promptTokens) || 0;
    current.completionTokens += Number(row.completionTokens) || 0;
    // 写回映射。
    byModel.set(model, current);
  }
  // 返回模型流量列表。
  return [...byModel.values()];
}

// 执行一次分析；所有外部依赖均可注入以便测试。
export async function runOptimizerAnalysis(options = {}) {
  // 读取优化器设置；数据库失败时由调用方决定是否降级。
  const settings = options.settings || (await getSettings()).autoOptimizer;
  // 允许测试注入仓储和日志操作，生产默认使用真实实现。
  const db = options.db || { createOptimizerRun, updateOptimizerRun, pruneOptimizerRuns, getOptimizerUsageMetadata };
  const logOps = options.logOps || { captureConsoleSnapshot, cleanupAnalyzedSnapshot };
  // 创建运行记录，后续即使失败也有审计载体。
  const run = await db.createOptimizerRun({ type: "analysis", status: "running", startedAt: options.now || new Date().toISOString() });
  // 保存降级信息。
  const degradation = [];
  // 保存拒绝的 AI 建议。
  let rejectedSuggestions = [];
  // 保存日志快照，供持久化后的精确清理使用。
  let snapshot = null;
  try {
    // 捕获当前控制台日志。
    snapshot = options.snapshot || logOps.captureConsoleSnapshot(settings.logWindowLines, options.logDeps);
    // 解析日志行并聚合。
    const parsed = parseLogSnapshot(snapshot.lines, { now: options.now, entryIds: snapshot.ids || [] });
    // 读取用量元数据；失败只降级，不阻断日志分析。
    let usageRows = [];
    try {
      usageRows = options.usageRows || await db.getOptimizerUsageMetadata(settings.historyLimit);
    } catch (error) {
      degradation.push({ code: "usage_unavailable", message: error?.message || "用量元数据读取失败" });
    }
    // 汇总流量。
    const usage = summarizeUsage(usageRows);
    // 统一模型聚合为数组，供规则分析、摘要和面板共同使用。
    parsed.stats.models = parsed.modelList;
    // 将流量失败数合并到模型统计中，保持解析器字段兼容。
    for (const traffic of usage) {
      // 找到同一模型的日志统计，兼容带 provider 前缀的用量名称。
      const modelStats = parsed.stats.models.find((item) => item.key === traffic.model || `${item.provider}/${item.model}` === traffic.model || item.model === traffic.model);
      // 存在时补充流量字段。
      if (modelStats) Object.assign(modelStats, { requests: traffic.requests, successes: traffic.successes, trafficFailures: traffic.failures, rateLimited: traffic.rateLimited });
    }
    // 构造允许建议的模型集合；未提供候选时允许日志中的模型，实际执行仍需授权。
    const allowedModels = options.allowedModels || new Set(parsed.stats.models.map((item) => item.key).filter(Boolean));
    // 生成确定性建议。
    const deterministic = buildDeterministicSuggestions(parsed.stats, { settings, allowedModels });
    // 默认采用规则建议。
    let suggestions = deterministic.suggestions;
    // 配置 AI 模型且调用器可用时尝试 AI 分析。
    if (settings.routerModel && typeof options.callAi === "function") {
      try {
        // 构造脱敏 AI 输入，绝不传递原始日志行。
        const payload = buildOptimizerAiPayload({ stats: parsed.stats, models: parsed.models, usage });
        // 调用注入的 AI 函数，返回结构化建议。
        const aiResult = await options.callAi({ model: settings.routerModel, payload, settings, signal: options.signal });
        // 校验并过滤 AI 建议。
        const sanitized = sanitizeAiSuggestions(aiResult?.suggestions || aiResult, { settings, allowedModels, allowedCombos: options.allowedCombos });
        // 保存被拒绝项。
        rejectedSuggestions = sanitized.rejected;
        // AI 有合法建议时与规则建议按幂等键合并。
        const merged = new Map();
        for (const item of [...deterministic.suggestions, ...sanitized.accepted]) {
          const key = `${item.type}|${item.model}|${item.comboName || ""}`;
          if (!merged.has(key)) merged.set(key, item);
        }
        suggestions = [...merged.values()];
      } catch (error) {
        // AI 失败时保留规则结果并记录原因。
        degradation.push({ code: "ai_unavailable", message: error?.message || "AI 分析失败", fallback: "rules" });
      }
    } else if (settings.routerModel) {
      // 配置了模型但没有调用器时明确标记未执行 AI。
      degradation.push({ code: "ai_caller_unavailable", message: "AI 调用器不可用，已使用规则分析" });
    }
    // 手动禁用的模型不参与建议：过滤后再计算空结果原因，避免把禁用项算作有效建议。
    if (options.disabledModels) {
      const removedByDisabled = suggestions.filter((item) => isModelDisabled(options.disabledModels, item.model));
      if (removedByDisabled.length) {
        suggestions = suggestions.filter((item) => !isModelDisabled(options.disabledModels, item.model));
        degradation.push({ code: "disabled_models_filtered", message: `已跳过 ${removedByDisabled.length} 条针对手动禁用模型的建议` });
      }
    }
    // 分析结果为空时必须给出可核对的原因，不能只显示空列表。
    // 可能原因：缓冲区没有日志、日志无法解析成事件、事件都在候选范围外、事件未达到降权阈值。
    let emptyReason = null;
    // 没有建议时按数据来源逐级判断。
    if (!suggestions.length) {
      if (!snapshot.lines.length) emptyReason = "no_buffer_lines";
      else if (!parsed.stats.eventCount) emptyReason = "no_parsable_events";
      else if ((deterministic.diagnostics?.ignoredByScope || 0) > 0) emptyReason = "filtered_by_scope";
      else emptyReason = "no_anomaly_signals";
    }
    // 组合最终统计，包含用量、未解析行数和建议过滤诊断。
    const stats = {
      ...parsed.stats,
      usage,
      analyzedLines: snapshot.lines.length,
      unparsedLines: parsed.unparsedLines,
      emptyReason,
      diagnostics: {
        modelBuckets: parsed.stats.models.length,
        // 供应商桶按解析结果现算，不依赖分析器额外字段，保证与建议口径一致。
        providerBuckets: new Set(parsed.stats.models.map((item) => item.provider).filter(Boolean)).size,
        parsedEvents: parsed.stats.eventCount || 0,
        ruleSuggestions: deterministic.suggestions.length,
        finalSuggestions: suggestions.length,
        ignoredByScope: deterministic.diagnostics?.ignoredByScope || 0,
        rejectedAiSuggestions: rejectedSuggestions.length,
        // 无建议时必须给出可读原因，不能让运行记录只有空白结论。
        noSuggestionReason: suggestions.length
          ? null
          : snapshot.lines.length === 0
            ? "no_logs"
            : parsed.stats.models.length === 0
              ? "no_parseable_events"
              : deterministic.diagnostics?.ignoredByScope
                ? "filtered_by_scope"
                : "below_threshold",
      },
    };
    // 生成可读摘要。
    const summary = buildAnalysisSummary(stats, degradation);
    // 先把完整运行结果写入数据库。
    const saved = await db.updateOptimizerRun(run.id, {
      status: "completed",
      finishedAt: new Date().toISOString(),
      summary,
      stats,
      suggestions: { items: suggestions, rejected: rejectedSuggestions, source: degradation.length ? "rules_with_degradation" : "rules_or_ai" },
      degradation,
      cleanup: { status: "pending", analyzedLineIds: snapshot.ids.length },
    });
    // 清理异常只影响清理状态，不回滚已经持久化的分析摘要。
    let cleanup;
    try {
      // 只有更新成功返回后才清理日志。
      cleanup = logOps.cleanupAnalyzedSnapshot(snapshot, { persisted: true, ...options.logDeps });
    } catch (cleanupError) {
      // 保留实时日志以便下次重试，并在摘要中记录非敏感失败原因。
      cleanup = { status: "failed", removed: 0, error: cleanupError?.message || "日志清理失败" };
    }
    // 将实际清理结果补写到运行记录；若失败则保留摘要并标记清理失败。
    const finalRun = await db.updateOptimizerRun(run.id, { cleanup });
    // 按保留数量清理最旧摘要，失败不影响本次结果。
    await db.pruneOptimizerRuns(settings.summaryRetention, "analysis").catch(() => {});
    // 返回最终运行和建议，供 API 执行授权动作。
    return { run: finalRun || saved, suggestions, stats, cleanup };
  } catch (error) {
    // 记录失败状态，且不执行日志清理。
    const failed = await db.updateOptimizerRun(run.id, {
      status: "failed",
      finishedAt: new Date().toISOString(),
      error: error?.message || "分析失败",
      degradation: [...degradation, { code: "analysis_failed", message: error?.message || "分析失败" }],
      cleanup: { status: "skipped_analysis_failed", removed: 0 },
    });
    // 抛出由 API 层转换为错误响应；聊天热路径不会调用此服务。
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { optimizerRun: failed });
  }
}
