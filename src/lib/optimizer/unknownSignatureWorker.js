// 未知签名定时轮询 worker：出队 → 模板匹配 → AI 归纳（失败/未配置时延后）→ 保存待确认候选并标记已处理。
// 限流类只跳过不生成持久规则（规则红线）；候选需用户确认后才 upsertRule。
import { listDequeueReadySignatures, markUnknownSignatureStatus, recordUnknownSignatureAttempt } from "@/lib/db/repos/unknownSignaturesRepo.js";
import { matchTemplate } from "./ruleTemplates.js";
import { buildInductionPrompt, parseInductionJson, validateInductionOutput } from "./ruleInduction.js";
import { callAnalysisModel, resolveAnalysisModelConfig } from "./analysisModelClient.js";
import { consumeAiDailyQuota, DEFAULT_AI_DAILY_LIMIT, canAttemptAiInduction } from "./aiInductionQuota.js";
import { saveRuleCandidate } from "./analysisJobRepository.js";
import { isRateLimitCategory } from "./coldStartJob.js";
import { formatRuleEngineLine } from "./ruleEngineLog.js";

// 执行一次未知签名单次轮询，可注入依赖便于单测。
export async function runUnknownSignaturePoll(options = {}) {
  // 当前时间毫秒。
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  // 当前时间 ISO。
  const nowIso = new Date(nowMs).toISOString();
  // 合并可注入依赖。
  const deps = {
    listReady: listDequeueReadySignatures,
    markStatus: markUnknownSignatureStatus,
    recordAttempt: recordUnknownSignatureAttempt,
    saveCandidate: saveRuleCandidate,
    callModel: callAnalysisModel,
    ...(options.deps || {}),
  };
  // 统计信息。
  const stats = { checked: 0, templateCandidates: 0, aiCandidates: 0, deferredAi: 0, skippedRateLimit: 0, errors: 0 };
  // 查询满足 3 条出队条件的记录。
  const ready = await deps.listReady({ nowMs, ...(options.rules ? { rules: options.rules } : {}) });
  // 逐条处理。
  for (const record of Array.isArray(ready) ? ready : []) {
    // 计数加一。
    stats.checked += 1;
    try {
      // 样本行（最多 5 条）。
      const samples = Array.isArray(record.sampleLines) ? record.sampleLines.slice(0, 5) : [];
      // 先尝试模板匹配。
      const template = matchTemplate({ provider: record.provider, status: record.statusCode, rawText: samples.join("\n"), signature: record.signature });
      // 模板命中处理。
      if (template) {
        // 限流类不生成持久规则，直接标记已处理。
        if (isRateLimitCategory(template.category)) {
          stats.skippedRateLimit += 1;
          await deps.markStatus(record.signature, "resolved", nowIso);
          continue;
        }
        // 保存待确认候选。
        await deps.saveCandidate({
          jobId: null,
          provider: record.provider,
          category: template.category,
          action: template.action,
          match: template.match,
          extract: template.extract,
          source: "template",
          confidence: template.confidence,
          replay: { verdict: "not_replayed", reason: "unknown_signature_template", templateId: template.reason || null },
          status: "pending",
          createdAt: nowIso,
        });
        // 统计并标记已处理。
        stats.templateCandidates += 1;
        await deps.markStatus(record.signature, "resolved", nowIso);
        // 输出候选日志。
        console.log(formatRuleEngineLine("ANALYZE_CANDIDATE", { jobId: "unknown_poll", provider: record.provider, category: template.category, action: template.action, source: "template", verdict: "pending" }));
        continue;
      }
      // 模板未命中：检查是否允许 AI 归纳（尝试次数 < 3、距上次 > 1h）。
      const aiGate = canAttemptAiInduction({ record, nowMs, dailyLimit: options.dailyAiLimit || DEFAULT_AI_DAILY_LIMIT });
      // 不允许时延后到下一轮。
      if (options.enableAi === false || !aiGate.allowed) {
        stats.deferredAi += 1;
        continue;
      }
      // 消耗当日 AI 配额。
      const quota = consumeAiDailyQuota({ nowMs, limit: options.dailyAiLimit || DEFAULT_AI_DAILY_LIMIT, ...(options.quotaStore ? { store: options.quotaStore } : {}) });
      // 配额耗尽则延后。
      if (!quota.allowed) {
        stats.deferredAi += 1;
        continue;
      }
      // 解析分析模型配置。
      const config = options.analysisModelConfig || resolveAnalysisModelConfig(options.settings || {});
      // 构造提示词（只带签名与样本）。
      const messages = buildInductionPrompt({ signature: record.signature, samples });
      // 调用分析模型。
      const result = await deps.callModel({ config, messages });
      // 记录本次 AI 尝试并标记 ready_for_ai。
      await deps.recordAttempt(record.signature, { now: nowIso, queueStatus: "ready_for_ai" });
      // 调用失败则等待下一轮。
      if (!result?.ok) {
        stats.deferredAi += 1;
        continue;
      }
      // 解析 JSON 并校验。
      const validated = validateInductionOutput(parseInductionJson(result.content), samples);
      // 校验失败等待下一轮。
      if (!validated.ok) {
        stats.deferredAi += 1;
        continue;
      }
      // 限流类不生成持久规则。
      if (isRateLimitCategory(validated.rule.category)) {
        stats.skippedRateLimit += 1;
        await deps.markStatus(record.signature, "resolved", nowIso);
        continue;
      }
      // 保存 AI 归纳候选等待用户确认。
      await deps.saveCandidate({
        jobId: null,
        provider: record.provider,
        category: validated.rule.category,
        action: validated.rule.action,
        match: validated.rule.match,
        extract: validated.rule.extract,
        source: "auto",
        confidence: validated.rule.confidence,
        replay: { verdict: "not_replayed", reason: "unknown_signature_ai", model: result.model || null },
        status: "pending",
        createdAt: nowIso,
      });
      // 统计并标记已处理。
      stats.aiCandidates += 1;
      await deps.markStatus(record.signature, "resolved", nowIso);
      // 输出候选日志。
      console.log(formatRuleEngineLine("ANALYZE_CANDIDATE", { jobId: "unknown_poll", provider: record.provider, category: validated.rule.category, action: validated.rule.action, source: "auto", verdict: "pending" }));
    } catch {
      // 单条失败不影响其余记录。
      stats.errors += 1;
    }
  }
  // 输出汇总日志。
  console.log(formatRuleEngineLine("ANALYZE_JOB", { jobId: "unknown_poll", action: "completed", candidates: stats.templateCandidates + stats.aiCandidates, checked: stats.checked }));
  // 返回统计结果。
  return { ok: true, ...stats };
}
