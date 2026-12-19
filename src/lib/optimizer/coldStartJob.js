// 冷启动手动 job：用户选择范围后一次性解析历史错误并写入规则（模板优先 → AI 归纳 → 落库）。
// 限流类写入带 TTL 的 cooldown 规则并做慢性限流校准；所有规则都会在到期后自动恢复。
import fs from "node:fs/promises";
import path from "node:path";
import { parseLogSnapshot, stampLiveLogLines } from "./logParser.js";
import { normalizeErrorSignature } from "./errorSignature.js";
import { matchTemplate } from "./ruleTemplates.js";
import { resolveBestRule } from "./ruleMatcher.js";
import { buildInductionPrompt, parseInductionJson, validateInductionOutput } from "./ruleInduction.js";
import { callAnalysisModel, resolveAnalysisModelConfig } from "./analysisModelClient.js";
import { consumeAiDailyQuota, DEFAULT_AI_DAILY_LIMIT } from "./aiInductionQuota.js";
import { getDefaultCooldownConfig, setCooldownConfig } from "./cooldownPolicy.js";
import { createAnalysisJob, updateAnalysisJob } from "./analysisJobRepository.js";
import { listActiveErrorRules } from "./ruleRepository.js";
import { isRateLimitCategory } from "./ruleCategories.js";
import { persistAutoRule } from "./autoRuleWriter.js";
import { insertAnalysisRecords } from "./analysisRecordRepository.js";
import { formatRuleEngineLine } from "./ruleEngineLog.js";

// 读取单个日志文件：超过上限时只取末尾部分，避免大文件撑爆内存。
async function readLogFileTail(filePath, maxBytes) {
  // 读取文件统计信息。
  const stat = await fs.stat(filePath);
  // 小文件直接整体读取。
  if (stat.size <= maxBytes) return fs.readFile(filePath, "utf8");
  // 大文件打开句柄读取末尾区间。
  const handle = await fs.open(filePath, "r");
  try {
    // 计算尾部起点。
    const start = Math.max(0, stat.size - maxBytes);
    // 分配读取缓冲。
    const buffer = Buffer.alloc(stat.size - start);
    // 读取指定区间。
    await handle.read(buffer, 0, buffer.length, start);
    // 返回 UTF-8 文本。
    return buffer.toString("utf8");
  } finally {
    // 关闭文件句柄。
    await handle.close();
  }
}

// 从日志归档与实时缓冲收集事件（范围：hours 优先，否则最近 days 天）。
export async function collectColdStartEvents(options = {}) {
  // 日志目录。
  const logDir = options.logDir;
  // 小时窗口（1-12）优先。
  const hours = options.hours != null && Number(options.hours) > 0 ? Math.max(1, Math.min(12, Number(options.hours))) : null;
  // 天数窗口（1-14）。
  const days = Math.max(1, Math.min(14, Number(options.days) || 3));
  // 单文件读取上限。
  const maxBytes = Math.max(1024, Number(options.maxBytesPerFile) || 5 * 1024 * 1024);
  // 生成时间。
  const nowIso = options.nowIso || new Date().toISOString();
  // 当前时间毫秒，用于计算窗口起点。
  const nowMs = Date.parse(nowIso) || Date.now();
  // 计算窗口时长（毫秒）：hours 优先，否则 days 天。
  const windowMs = hours
    ? Number(hours) * 60 * 60 * 1000
    : Number(days) * 24 * 60 * 60 * 1000;
  // 窗口起点毫秒。
  const cutoffMs = nowMs - windowMs;
  // 收集日志文件名。
  let fileNames = [];
  try {
    // 只匹配按天归档文件。
    fileNames = (await fs.readdir(logDir)).filter((name) => /^app-\d{4}-\d{2}-\d{2}\.log$/.test(name)).sort();
  } catch (error) {
    // 目录不存在按空处理。
    if (error?.code === "ENOENT") fileNames = [];
    else throw error;
  }
  // 小时窗口最多读最近 2 个归档，天窗口读最近 days 个。
  const selected = hours ? fileNames.slice(-2) : fileNames.slice(-days);
  // 汇总事件列表。
  const events = [];
  // 逐文件解析。
  for (const name of selected) {
    // 读取文件尾部文本。
    const text = await readLogFileTail(path.join(logDir, name), maxBytes);
    // 解析快照。
    const parsed = parseLogSnapshot(text, { nowIso, explicitTimestampsOnly: true });
    // 收集解析出的事件。
    if (Array.isArray(parsed?.events)) events.push(...parsed.events);
  }
  // 追加实时缓冲行（若调用方提供）。
  const liveLines = Array.isArray(options.liveLines) ? options.liveLines : [];
  if (liveLines.length) {
    // 合成 ISO 时间后解析。
    const liveParsed = parseLogSnapshot(stampLiveLogLines(liveLines, nowIso).join("\n"), { nowIso, explicitTimestampsOnly: true });
    // 收集实时事件。
    if (Array.isArray(liveParsed?.events)) events.push(...liveParsed.events);
  }
  // 事件级时间窗口过滤：按 cutoffMs 丢弃过期事件和无时间戳事件。
  // 之前只按文件数粗选，归档文件尾部可能混合几天前的旧行；无时间戳事件
  // 因 explicitTimestampsOnly 已被置 null，没有参照基准，一并丢弃。
  const filtered = events.filter((event) => {
    // 无时间戳事件（含显式置 null 的）直接丢弃。
    if (!event.timestamp) return false;
    // 尝试解析时间戳。
    const eventMs = Date.parse(event.timestamp);
    // 解析失败或早于 cutoffMs 的事件丢弃。
    if (!Number.isFinite(eventMs) || eventMs < cutoffMs) return false;
    return true;
  });
  // 输出过滤日志，便于排查窗口是否生效。
  if (filtered.length !== events.length) {
    console.log(formatRuleEngineLine("COLLECT_EVENTS", {
      total: events.length,
      inWindow: filtered.length,
      dropped: events.length - filtered.length,
      window: hours ? `${hours}h` : `${days}d`,
      cutoff: new Date(cutoffMs).toISOString(),
    }));
  }
  // 返回时间窗口过滤后的事件列表。
  return filtered;
}

// 按签名聚合事件：过滤范围、归一化签名、统计次数/时间跨度/样本/按天计数。
export function aggregateColdStartSignatures(events = [], filters = {}) {
  // 可选供应商过滤集合。
  const providerFilter = Array.isArray(filters.providers) && filters.providers.length ? new Set(filters.providers) : null;
  // 可选模型过滤集合。
  const modelFilter = Array.isArray(filters.models) && filters.models.length ? new Set(filters.models) : null;
  // 归一化后的事件列表。
  const normalizedEvents = [];
  // 签名聚合表。
  const groupMap = new Map();
  // 遍历事件。
  for (const event of Array.isArray(events) ? events : []) {
    // 原始事件文本：优先 messageSignature，其次原始行。
    const rawText = String(event.messageSignature || event.rawLine || event.raw || event.message || "");
    // 归一化签名。
    const normalized = normalizeErrorSignature({ provider: event.provider, status: event.status, rawText, headers: event.headers });
    // 供应商过滤。
    if (providerFilter && !providerFilter.has(normalized.providerCanonical) && !providerFilter.has(event.provider)) continue;
    // 模型过滤（支持裸模型名或 provider/model）。
    if (modelFilter && !modelFilter.has(event.model) && !modelFilter.has(`${normalized.providerCanonical}/${event.model}`)) continue;
    // 事件实例标识：用于回放时只排除生成候选所用的少量样本，而非整类签名。
    const eventId = event.entryFingerprint || event.entryId || event.id || null;
    // 归一化事件对象，供回放验证使用。
    const replayEvent = { ...normalized, eventId, headers: event.headers, category: event.category || "unknown", timestamp: event.timestamp || null };
    // 写入归一化事件列表。
    normalizedEvents.push(replayEvent);
    // 读取或初始化聚合组。
    const group = groupMap.get(normalized.signature) || {
      signature: normalized.signature,
      provider: normalized.providerCanonical,
      status: normalized.status,
      count: 0,
      firstSeen: null,
      lastSeen: null,
      samples: [],
      sampleEventIds: [],
      dayCounts: {},
    };
    // 计数加一。
    group.count += 1;
    // 更新时间跨度。
    const timestamp = event.timestamp || null;
    if (timestamp) {
      if (!group.firstSeen || timestamp < group.firstSeen) group.firstSeen = timestamp;
      if (!group.lastSeen || timestamp > group.lastSeen) group.lastSeen = timestamp;
      // 按天计次（YYYY-MM-DD）。
      const day = String(timestamp).slice(0, 10);
      group.dayCounts[day] = (Number(group.dayCounts[day]) || 0) + 1;
    }
    // 收集最多 5 条样本行，并记录对应事件实例标识用于回放排除。
    if (group.samples.length < 5 && rawText && !group.samples.includes(rawText.slice(0, 300))) {
      group.samples.push(rawText.slice(0, 300));
      if (eventId) group.sampleEventIds.push(eventId);
    }
    // 写回聚合表。
    groupMap.set(normalized.signature, group);
  }
  // 按出现次数倒序返回聚合组。
  const groups = [...groupMap.values()].sort((a, b) => b.count - a.count);
  // 返回结果。
  return { normalizedEvents, groups };
}

// 评估限流签名是否达到慢性升级条件（连续 ≥3 天每天 ≥20 次），返回 cooldown 校准配置或 null。
export function evaluateChronicCooldown(group, category, nowIso) {
  // 统计达到每日 20 次的自然日数量。
  const activeDays = Object.values(group.dayCounts || {}).filter((count) => Number(count) >= 20).length;
  // 未达到慢性阈值不校准。
  if (activeDays < 3) return null;
  // 读取类别默认配置。
  const defaults = getDefaultCooldownConfig(category);
  // 基础冷却翻倍但不超过封顶。
  const baseSeconds = Math.min(Number(defaults.maxSeconds) || defaults.baseSeconds, Number(defaults.baseSeconds) * 2);
  // 返回待写入的覆盖配置。
  return {
    provider: group.provider,
    category,
    baseSeconds,
    retryAfterMaxSeconds: defaults.retryAfterMaxSeconds,
    maxSeconds: defaults.maxSeconds,
    backoffMultiplier: defaults.backoffMultiplier,
    source: "cold_start",
    now: nowIso,
  };
}

// AI 归纳单个未知签名：配额检查 → 提示词 → 模型调用 → JSON 解析与校验。
// 返回 { ok, candidate } 或 { ok:false, reason }，让流水线能记录“为什么没分析”。
async function induceCandidate({ group, options, deps, nowMs }) {
  // 配额上限：0 表示当天禁用 AI。
  const quotaLimit = Number.isFinite(Number(options.dailyAiLimit)) ? Number(options.dailyAiLimit) : DEFAULT_AI_DAILY_LIMIT;
  // 消耗一次当日 AI 配额（可注入 store）。
  const quota = consumeAiDailyQuota({ nowMs, limit: quotaLimit, ...(options.quotaStore ? { store: options.quotaStore } : {}) });
  // 配额耗尽返回原因。
  if (!quota.allowed) return { ok: false, reason: "daily_ai_quota_exhausted" };
  // 构造提示词（只带签名与样本）。
  const messages = buildInductionPrompt({ signature: group.signature, samples: group.samples });
  // 调用分析模型（可注入）。
  const callModel = deps.callAnalysisModel || callAnalysisModel;
  // 执行调用。
  const result = await callModel({ config: options.analysisModelConfig || {}, messages });
  // 调用失败返回原因；预算/全不可达原因与尝试明细一并带回，供记录展示。
  if (!result?.ok) return {
    ok: false,
    reason: result?.skipped || result?.error || "ai_failed",
    aiTarget: result?.aiTarget || null,
    attempts: result?.attempts || null,
    promptTokens: result?.totalPromptTokens ?? null,
    completionTokens: result?.totalCompletionTokens ?? null,
  };
  // 解析 JSON。
  const parsed = parseInductionJson(result.content);
  // 校验输出。
  const validated = validateInductionOutput(parsed, group.samples);
  // 校验失败返回原因。
  if (!validated.ok) return { ok: false, reason: `invalid_ai_output:${validated.errors.join(",")}` };
  // 返回候选结构与 token 用量。
  return {
    ok: true,
    aiModel: result.model || null,
    aiTarget: result.aiTarget || null,
    attempts: result.attempts || null,
    promptTokens: result.totalPromptTokens ?? result.usage?.prompt_tokens ?? null,
    completionTokens: result.totalCompletionTokens ?? result.usage?.completion_tokens ?? null,
    candidate: {
      provider: group.provider,
      category: validated.rule.category,
      action: validated.rule.action,
      signature: group.signature,
      source: "auto",
      confidence: validated.rule.confidence,
      match: validated.rule.match,
      extract: validated.rule.extract,
      reason: validated.rule.reason,
    },
  };
}

// 判断一条日志事件是否属于错误数据（网络层 status 0 或 4xx/5xx）。
export function isErrorEvent(event = {}) {
  const status = Number(event.status ?? event.statusCode);
  return status === 0 || (Number.isFinite(status) && status >= 400);
}

// 执行一次手动历史分析 job：筛错误 → 去重 → 查已有规则 → 模板 → 剩余才 AI → 直接写规则。
// background=true 时创建 job 后立即返回，处理流程在进程内后台继续，由调用方轮询 job 状态。
export async function runColdStartJob(options = {}) {
  // 可注入依赖集合。
  const deps = {
    createAnalysisJob,
    updateAnalysisJob,
    setCooldownConfig,
    listActiveRules: listActiveErrorRules,
    persistRule: persistAutoRule,
    recordAnalysis: insertAnalysisRecords,
    ...(options.deps || {}),
  };
  // 归一化参数（写入 job 记录）。
  const params = {
    hours: options.hours ?? null,
    days: options.days ?? 3,
    providers: Array.isArray(options.providers) ? options.providers : null,
    models: Array.isArray(options.models) ? options.models : null,
    enableAi: options.enableAi === true,
    sampleRate: options.sampleRate ?? 0.05,
    maxEvents: options.maxEvents ?? 10000,
    createdBy: options.createdBy || "manual",
  };
  // 当前时间。
  const nowIso = options.now || new Date().toISOString();
  // 创建 job；已有运行中任务时直接返回 409。
  const created = await deps.createAnalysisJob({ params, createdBy: params.createdBy, now: nowIso });
  if (!created.ok) return { ok: false, status: 409, reason: created.reason, job: created.job };
  // job 主键。
  const jobId = created.job.jobId;
  // 后台模式：不阻塞 HTTP 请求，立即返回 jobId 供轮询。
  if (options.background === true) {
    processColdStartJob({ jobId, params, options, deps, nowIso }).catch(() => null);
    return { ok: true, jobId, running: true, status: 202 };
  }
  // 同步模式：等待处理完成并返回统计（测试/脚本使用）。
  return processColdStartJob({ jobId, params, options, deps, nowIso });
}

// 构造历史分析的逐条日志记录：每条日志都能看到是否分析、结果和原因。
function buildHistoryAnalysisRecords({ jobId = null, events = [], matchedRules, outcomeBySignature, nowIso }) {
  // 记录列表。
  const records = [];
  // 已出现过的签名，用于标记重复日志。
  const seenSignatures = new Set();
  // 逐条事件生成记录。
  for (const event of events) {
    // 原始文本优先 messageSignature，其次原始行。
    const rawText = String(event.messageSignature || event.rawLine || event.raw || event.message || "");
    // 公共字段。
    const base = {
      source: "history",
      // 任务 id 必须落库，页面按 jobId 过滤才能查到本次分析记录。
      jobId,
      traceId: event.traceId || null,
      requestId: event.requestId || null,
      entryId: event.entryId || null,
      entryFingerprint: event.entryFingerprint || event.entryId || null,
      provider: event.provider || null,
      model: event.model || null,
      statusCode: event.status ?? null,
      signature: null,
      rawLine: rawText || null,
      ruleId: null,
      category: event.category || null,
      action: null,
      aiModel: null,
      promptTokens: null,
      completionTokens: null,
      durationMs: null,
      createdAt: event.timestamp || nowIso,
    };
    // 非错误日志：记录被筛掉及原因。
    if (!isErrorEvent(event)) {
      records.push({ ...base, stage: "filter", result: "skipped_not_error", reason: "status_not_error" });
      continue;
    }
    // 归一化签名。
    const normalized = normalizeErrorSignature({ provider: event.provider, status: event.status, rawText, headers: event.headers });
    base.signature = normalized.signature;
    base.provider = normalized.providerCanonical;
    base.statusCode = normalized.status;
    // 命中已有规则：所有同签名日志都记录规则 ID。
    if (matchedRules?.has(normalized.signature)) {
      records.push({ ...base, stage: "match", result: "skipped_existing_rule", reason: "matched_existing_rule", ruleId: matchedRules.get(normalized.signature) });
      continue;
    }
    // 读取该签名的分析终态。
    const outcome = outcomeBySignature?.get(normalized.signature);
    if (!outcome) {
      // 被供应商/模型范围过滤掉。
      records.push({ ...base, stage: "filter", result: "skipped_out_of_scope", reason: "provider_or_model_filtered" });
      continue;
    }
    // 同签名只有第一条进入分析，其余标记重复。
    if (seenSignatures.has(normalized.signature)) {
      records.push({ ...base, stage: "dedupe", result: "skipped_duplicate", reason: "same_signature_already_analyzed" });
      continue;
    }
    // 代表事件写分析终态。
    seenSignatures.add(normalized.signature);
    records.push({ ...base, ...outcome });
  }
  // 返回逐条记录。
  return records;
}

// 冷启动 job 实际处理流程（可后台运行）。
async function processColdStartJob({ jobId, params, options, deps, nowIso }) {
  // 解析分析模型配置（settings 或显式传入）。
  const analysisModelConfig = options.analysisModelConfig || resolveAnalysisModelConfig(options.settings || {});
  // 每日 AI 上限：显式参数优先，其次设置，最后默认值。
  const dailyAiLimit = Number.isFinite(Number(options.dailyAiLimit))
    ? Number(options.dailyAiLimit)
    : (Number.isFinite(Number(options.settings?.aiDailyLimit)) ? Number(options.settings.aiDailyLimit) : DEFAULT_AI_DAILY_LIMIT);
  // 输出 job 启动日志。
  console.log(formatRuleEngineLine("ANALYZE_JOB", { jobId, action: "start", mode: params.enableAi ? "template+ai" : "template_only" }));
  try {
    // 获取事件：显式 events 优先（测试/调用方已有数据），否则读日志文件。
    const events = Array.isArray(options.events)
      ? options.events
      : await collectColdStartEvents({ logDir: options.logDir, hours: params.hours, days: params.days, liveLines: options.liveLines, nowIso, maxBytesPerFile: options.maxBytesPerFile });
    // 第一步：只保留错误数据。
    const errorEvents = events.filter(isErrorEvent);
    // 第二步：按签名聚合去重（同时应用供应商/模型范围过滤）。
    const { normalizedEvents, groups } = aggregateColdStartSignatures(errorEvents, { providers: params.providers, models: params.models });
    // 第三步：读取当前活跃规则快照。
    const activeRules = await Promise.resolve((deps.listActiveRules || listActiveErrorRules)()).catch(() => []);
    // 命中已有规则的签名 → 规则 ID，供逐条记录回溯。
    const matchedRules = new Map();
    // 逐条归一化事件做结构化匹配；同一签名只需判定一次。
    for (const event of normalizedEvents) {
      try {
        const { rule } = resolveBestRule(activeRules, event);
        if (rule && !matchedRules.has(event.signature)) matchedRules.set(event.signature, rule.ruleId || null);
      } catch {
        // 单条匹配异常不影响整体流水线。
      }
    }
    // 每个签名的分析终态，供逐条日志记录复用。
    const outcomeBySignature = new Map();
    // 统计信息：每个阶段都保留计数与原因，供 job 详情与后续分析记录复用。
    const stats = {
      totalEvents: events.length,
      filteredOut: events.length - errorEvents.length,
      scopeFiltered: errorEvents.length - normalizedEvents.length,
      normalizedEvents: normalizedEvents.length,
      distinctSignatures: groups.length,
      duplicates: normalizedEvents.length - groups.length,
      matchedExisting: matchedRules.size,
      templateRules: 0,
      aiRules: 0,
      skippedRateLimit: 0,
      cooldownRules: 0,
      failed: 0,
      candidateCount: 0,
      passed: 0,
      rejected: 0,
      cooldownOnly: 0,
      cooldownCalibrations: [],
      unknownSignatures: [],
      errors: [],
    };
    // 事件毫秒时间戳。
    const nowMs = Date.parse(nowIso) || Date.now();
    // 第四步：只处理没命中已有规则的签名组。
    const pendingGroups = groups.filter((group) => !matchedRules.has(group.signature));
    // 运行中进度：已处理签名组 / 待处理签名组总数，供前端轮询展示。
    stats.total = pendingGroups.length;
    stats.processed = 0;
    // 先写入一次 0/总数，避免任务刚启动时界面显示 0/0。
    await Promise.resolve(deps.updateAnalysisJob(jobId, { stats: { ...stats } })).catch(() => null);
    // 逐个签名组处理。
    for (const [groupIndex, group] of pendingGroups.entries()) {
      stats.processed = groupIndex;
      // 每 5 组落一次进度，避免高频写库；完成时统一写最终统计。
      if (groupIndex > 0 && groupIndex % 5 === 0) {
        await Promise.resolve(deps.updateAnalysisJob(jobId, { stats: { ...stats } })).catch(() => null);
      }
      // 模板优先匹配。
      const template = matchTemplate({ providerCanonical: group.provider, status: group.status, rawText: group.samples.join("\n"), signature: group.signature });
      // 模板命中：限流类也写 cooldown 规则，同时保留慢性限流校准。
      if (template) {
        if (isRateLimitCategory(template.category)) {
          // 评估慢性限流并写入冷却校准。
          const calibration = evaluateChronicCooldown(group, template.category, nowIso);
          if (calibration) {
            await deps.setCooldownConfig(calibration);
            stats.cooldownCalibrations.push({ provider: calibration.provider, category: calibration.category, baseSeconds: calibration.baseSeconds });
          }
          // 写入带 TTL 的 cooldown 规则；慢性限流用校准后的基础时长。
          const saved = await deps.persistRule({
            ...template,
            provider: group.provider,
            signature: group.signature,
            source: "template",
            ttlMs: calibration ? Number(calibration.baseSeconds) * 1000 : 0,
          }, { source: "template", now: nowIso, upsertRule: deps.upsertRule, refreshRuntime: deps.refreshRuntime });
          if (saved?.ok) stats.cooldownRules += 1;
          else stats.failed += 1;
          stats.skippedRateLimit += 1;
          stats.cooldownOnly += 1;
          outcomeBySignature.set(group.signature, {
            stage: "template",
            result: saved?.ok ? (saved.action === "updated" ? "rule_updated" : "rule_created") : "error",
            reason: saved?.ok ? null : (saved?.reason || "rule_write_failed"),
            ruleId: saved?.rule?.ruleId || null,
            category: template.category,
            action: "cooldown",
          });
          console.log(formatRuleEngineLine("ANALYZE_CANDIDATE", { jobId, provider: group.provider, category: template.category, action: "cooldown", source: "template", verdict: saved?.ok ? (saved.action || "created") : "error" }));
          continue;
        }
        // 写入模板规则。
        const saved = await deps.persistRule({
          ...template,
          provider: group.provider,
          signature: group.signature,
          source: "template",
        }, { source: "template", now: nowIso, upsertRule: deps.upsertRule, refreshRuntime: deps.refreshRuntime });
        if (saved?.ok) {
          stats.templateRules += 1;
          stats.candidateCount += 1;
          stats.passed += 1;
          console.log(formatRuleEngineLine("ANALYZE_CANDIDATE", { jobId, provider: group.provider, category: template.category, action: template.action, source: "template", verdict: saved.action || "created" }));
        } else {
          stats.failed += 1;
          stats.rejected += 1;
          stats.errors.push({ signature: group.signature, reason: saved?.reason || "rule_write_failed" });
        }
        // 记录该签名的模板处理终态。
        outcomeBySignature.set(group.signature, {
          stage: "template",
          result: saved?.ok ? (saved.action === "updated" ? "rule_updated" : "rule_created") : "error",
          reason: saved?.ok ? null : (saved?.reason || "rule_write_failed"),
          ruleId: saved?.rule?.ruleId || null,
          category: template.category,
          action: template.action,
        });
        continue;
      }
      // 模板未命中：只有显式开启 AI 且还有配额时才分析剩余签名。
      const ai = params.enableAi
        ? await induceCandidate({ group, options: { ...options, analysisModelConfig, dailyAiLimit }, deps, nowMs })
        : { ok: false, reason: "ai_disabled" };
      if (!ai.ok) {
        // 记录“为什么没分析”，不写规则。
        stats.failed += 1;
        stats.rejected += 1;
        stats.errors.push({ signature: group.signature, reason: ai.reason });
        stats.unknownSignatures.push({ signature: group.signature, provider: group.provider, status: group.status, count: group.count, reason: ai.reason, samples: group.samples.slice(0, 3) });
        // 记录 AI 未分析的具体原因。
        outcomeBySignature.set(group.signature, {
          stage: "ai",
          result: ai.reason === "daily_ai_quota_exhausted" ? "skipped_quota" : ai.reason === "ai_disabled" ? "skipped_no_model" : ai.reason.startsWith("invalid_ai_output") ? "invalid_ai_output" : "ai_failed",
          reason: ai.reason,
          category: "unknown",
          aiTarget: ai.aiTarget || null,
          attempts: ai.attempts || null,
        });
        console.log(formatRuleEngineLine("ANALYZE_CANDIDATE", { jobId, provider: group.provider, category: "unknown", source: "auto", verdict: ai.reason }));
        continue;
      }
      // AI 判定为限流类时同样写 cooldown 规则，保留慢性校准。
      if (isRateLimitCategory(ai.candidate.category)) {
        const calibration = evaluateChronicCooldown(group, ai.candidate.category, nowIso);
        if (calibration) {
          await deps.setCooldownConfig(calibration);
          stats.cooldownCalibrations.push({ provider: calibration.provider, category: calibration.category, baseSeconds: calibration.baseSeconds });
        }
        const saved = await deps.persistRule({
          ...ai.candidate,
          ttlMs: calibration ? Number(calibration.baseSeconds) * 1000 : 0,
        }, { source: "auto", now: nowIso, upsertRule: deps.upsertRule, refreshRuntime: deps.refreshRuntime });
        if (saved?.ok) stats.cooldownRules += 1;
        else stats.failed += 1;
        stats.skippedRateLimit += 1;
        stats.cooldownOnly += 1;
        outcomeBySignature.set(group.signature, {
          stage: "ai",
          result: saved?.ok ? (saved.action === "updated" ? "rule_updated" : "rule_created") : "error",
          reason: saved?.ok ? null : (saved?.reason || "rule_write_failed"),
          ruleId: saved?.rule?.ruleId || null,
          category: ai.candidate.category,
          action: "cooldown",
          aiModel: ai.aiModel || null,
          aiTarget: ai.aiTarget || null,
          attempts: ai.attempts || null,
          promptTokens: ai.promptTokens ?? null,
          completionTokens: ai.completionTokens ?? null,
        });
        console.log(formatRuleEngineLine("ANALYZE_CANDIDATE", { jobId, provider: group.provider, category: ai.candidate.category, action: "cooldown", source: "auto", verdict: saved?.ok ? (saved.action || "created") : "error" }));
        continue;
      }
      // 写入 AI 规则。
      const saved = await deps.persistRule(ai.candidate, { source: "auto", now: nowIso, upsertRule: deps.upsertRule, refreshRuntime: deps.refreshRuntime });
      if (saved?.ok) {
        stats.aiRules += 1;
        stats.candidateCount += 1;
        stats.passed += 1;
        console.log(formatRuleEngineLine("ANALYZE_CANDIDATE", { jobId, provider: group.provider, category: ai.candidate.category, action: ai.candidate.action, source: "auto", verdict: saved.action || "created" }));
      } else {
        stats.failed += 1;
        stats.rejected += 1;
        stats.errors.push({ signature: group.signature, reason: saved?.reason || "rule_write_failed" });
      }
      // 记录该签名的 AI 处理终态与 token 用量。
      outcomeBySignature.set(group.signature, {
        stage: "ai",
        result: saved?.ok ? (saved.action === "updated" ? "rule_updated" : "rule_created") : "error",
        reason: saved?.ok ? null : (saved?.reason || "rule_write_failed"),
        ruleId: saved?.rule?.ruleId || null,
        category: ai.candidate.category,
        action: ai.candidate.action,
        aiModel: ai.aiModel || null,
        aiTarget: ai.aiTarget || null,
        attempts: ai.attempts || null,
        promptTokens: ai.promptTokens ?? null,
        completionTokens: ai.completionTokens ?? null,
      });
    }
    stats.processed = pendingGroups.length;
    // 逐条日志落分析记录：非错误、超出范围、命中已有规则、重复、代表事件结果都保留。
    const records = buildHistoryAnalysisRecords({ jobId, events, matchedRules, outcomeBySignature, nowIso });
    stats.records = records.length;
    // 记录写入失败不影响 job 完成状态。
    await Promise.resolve((deps.recordAnalysis || insertAnalysisRecords)(records)).catch(() => null);
    // 更新 job 为完成。
    const finishedAt = new Date().toISOString();
    await deps.updateAnalysisJob(jobId, { status: "completed", stats, finishedAt });
    // 输出 job 完成日志。
    console.log(formatRuleEngineLine("ANALYZE_JOB", { jobId, action: "completed", candidates: stats.candidateCount, passed: stats.passed, rejected: stats.rejected }));
    // 返回成功结果。
    return { ok: true, jobId, stats };
  } catch (error) {
    // 失败原因脱敏。
    const message = error?.message || String(error);
    // 标记 job 失败。
    await deps.updateAnalysisJob(jobId, { status: "failed", error: message, finishedAt: new Date().toISOString() }).catch(() => null);
    // 输出失败日志。
    console.log(formatRuleEngineLine("ANALYZE_JOB", { jobId, action: "failed", error: message }));
    // 返回失败结果。
    return { ok: false, jobId, error: message };
  }
}
