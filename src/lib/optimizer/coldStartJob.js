// 冷启动手动 job：用户选择范围后一次性生成规则候选（模板优先 → AI 归纳 → 回放验证 → 分级待确认）。
// 限流类只产 cooldown 校准，不生成持久规则；候选需用户确认后才 upsertRule。
import fs from "node:fs/promises";
import path from "node:path";
import { parseLogSnapshot } from "./logParser.js";
import { stampLiveLogLines } from "./historyAdvisor.js";
import { normalizeErrorSignature } from "./errorSignature.js";
import { matchTemplate } from "./ruleTemplates.js";
import { verifyRuleReplay } from "./replayVerifier.js";
import { buildInductionPrompt, parseInductionJson, validateInductionOutput } from "./ruleInduction.js";
import { callAnalysisModel, resolveAnalysisModelConfig } from "./analysisModelClient.js";
import { consumeAiDailyQuota, DEFAULT_AI_DAILY_LIMIT } from "./aiInductionQuota.js";
import { getDefaultCooldownConfig, setCooldownConfig } from "./cooldownPolicy.js";
import { createAnalysisJob, updateAnalysisJob, saveRuleCandidate } from "./analysisJobRepository.js";
import { formatRuleEngineLine } from "./ruleEngineLog.js";

// 限流类类别集合：只驱动 cooldown，不生成持久规则。
const RATE_LIMIT_CATEGORIES = new Set(["short_rate_limit", "quota_exhausted", "queue"]);

// 判断类别是否为限流类。
export function isRateLimitCategory(category) {
  // 集合查找。
  return RATE_LIMIT_CATEGORIES.has(category);
}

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
  // 返回事件列表。
  return events;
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
async function induceCandidate({ group, options, deps, nowMs }) {
  // 消耗一次当日 AI 配额（可注入 store）。
  const quota = consumeAiDailyQuota({ nowMs, limit: options.dailyAiLimit || DEFAULT_AI_DAILY_LIMIT, ...(options.quotaStore ? { store: options.quotaStore } : {}) });
  // 配额耗尽返回 null，交由未知签名提示处理。
  if (!quota.allowed) return null;
  // 构造提示词（只带签名与样本）。
  const messages = buildInductionPrompt({ signature: group.signature, samples: group.samples });
  // 调用分析模型（可注入）。
  const callModel = deps.callAnalysisModel || callAnalysisModel;
  // 执行调用。
  const result = await callModel({ config: options.analysisModelConfig || {}, messages });
  // 调用失败返回 null。
  if (!result?.ok) return null;
  // 解析 JSON。
  const parsed = parseInductionJson(result.content);
  // 校验输出。
  const validated = validateInductionOutput(parsed, group.samples);
  // 校验失败返回 null。
  if (!validated.ok) return null;
  // 返回候选结构。
  return {
    provider: group.provider,
    category: validated.rule.category,
    action: validated.rule.action,
    signature: group.signature,
    source: "auto",
    confidence: validated.rule.confidence,
    match: validated.rule.match,
    extract: validated.rule.extract,
    reason: validated.rule.reason,
  };
}

// 执行一次手动冷启动 job：聚合 → 模板/AI 归纳 → 回放验证 → 候选落库（pending/rejected/cooldown_only）。
// background=true 时创建 job 后立即返回，处理流程在进程内后台继续，由调用方轮询 job 状态。
export async function runColdStartJob(options = {}) {
  // 可注入依赖集合。
  const deps = {
    createAnalysisJob,
    updateAnalysisJob,
    saveRuleCandidate,
    setCooldownConfig,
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

// 冷启动 job 实际处理流程（可后台运行）。
async function processColdStartJob({ jobId, params, options, deps, nowIso }) {
  // 解析分析模型配置（settings 或显式传入）。
  const analysisModelConfig = options.analysisModelConfig || resolveAnalysisModelConfig(options.settings || {});
  // 输出 job 启动日志。
  console.log(formatRuleEngineLine("ANALYZE_JOB", { jobId, action: "start", mode: params.enableAi ? "template+ai" : "template_only" }));
  try {
    // 获取事件：显式 events 优先（测试/调用方已有数据），否则读日志文件。
    const events = Array.isArray(options.events)
      ? options.events
      : await collectColdStartEvents({ logDir: options.logDir, hours: params.hours, days: params.days, liveLines: options.liveLines, nowIso, maxBytesPerFile: options.maxBytesPerFile });
    // 聚合签名。
    const { normalizedEvents, groups } = aggregateColdStartSignatures(events, { providers: params.providers, models: params.models });
    // 统计信息。
    const stats = {
      totalEvents: events.length,
      normalizedEvents: normalizedEvents.length,
      distinctSignatures: groups.length,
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
    // 逐个签名组处理。
    for (const group of groups) {
      // 模板优先匹配。
      const template = matchTemplate({ providerCanonical: group.provider, status: group.status, rawText: group.samples.join("\n"), signature: group.signature });
      // 候选来源：模板未命中时才走 AI 归纳。
      let candidateSpec = template ? { ...template, source: "template" } : null;
      // 需要 AI 归纳时调用模型。
      if (!candidateSpec && params.enableAi) {
        // 调用 AI 归纳并校验。
        candidateSpec = await induceCandidate({ group, options: { ...options, analysisModelConfig }, deps, nowMs });
      }
      // 模板与 AI 都未覆盖：记录为未知签名候选提示。
      if (!candidateSpec) {
        stats.unknownSignatures.push({ signature: group.signature, provider: group.provider, status: group.status, count: group.count, samples: group.samples.slice(0, 3) });
        continue;
      }
      // 限流类只产 cooldown 校准，不生成持久规则。
      if (isRateLimitCategory(candidateSpec.category)) {
        // 评估是否达到慢性限流条件。
        const calibration = evaluateChronicCooldown(group, candidateSpec.category, nowIso);
        if (calibration) {
          // 写入 cooldown 配置覆盖。
          await deps.setCooldownConfig(calibration);
          // 记录校准结果。
          stats.cooldownCalibrations.push({ provider: calibration.provider, category: calibration.category, baseSeconds: calibration.baseSeconds });
        }
        // 候选记录仅作审计（status=cooldown_only，不会进规则表）。
        await deps.saveRuleCandidate({
          jobId,
          provider: group.provider,
          category: candidateSpec.category,
          action: "cooldown",
          match: candidateSpec.match,
          extract: candidateSpec.extract,
          source: candidateSpec.source,
          confidence: candidateSpec.confidence,
          replay: { verdict: "cooldown_only", calibration: calibration ? { baseSeconds: calibration.baseSeconds } : null },
          status: "cooldown_only",
          createdAt: nowIso,
        });
        // 统计加一。
        stats.cooldownOnly += 1;
        stats.candidateCount += 1;
        // 输出候选日志。
        console.log(formatRuleEngineLine("ANALYZE_CANDIDATE", { jobId, provider: group.provider, category: candidateSpec.category, action: "cooldown", source: candidateSpec.source, verdict: "cooldown_only" }));
        continue;
      }
      // 非限流类：回放验证（排除生成该候选的签名样本）。
      const ruleForReplay = { ...candidateSpec, provider: group.provider, ruleId: group.signature };
      const replay = verifyRuleReplay({
        rule: ruleForReplay,
        events: normalizedEvents,
        excludeSignatures: [],
        excludeEventIds: group.sampleEventIds,
        sampleRate: params.sampleRate,
        maxEvents: params.maxEvents,
        minHits: options.minHits ?? 3,
        maxFalsePositiveRate: options.maxFalsePositiveRate ?? 0.05,
      });
      // 回放通过进 pending 等待用户确认，否则 rejected。
      const status = replay.verdict === "pass" ? "pending" : "rejected";
      // 候选落库。
      await deps.saveRuleCandidate({
        jobId,
        provider: group.provider,
        category: candidateSpec.category,
        action: candidateSpec.action,
        match: candidateSpec.match,
        extract: candidateSpec.extract,
        source: candidateSpec.source,
        confidence: candidateSpec.confidence,
        replay: { ...replay, gradingStatus: replay.status || null, gradingTtlMs: replay.ttlMs ?? null },
        status,
        createdAt: nowIso,
      });
      // 统计计数。
      stats.candidateCount += 1;
      if (status === "pending") stats.passed += 1;
      else stats.rejected += 1;
      // 输出候选日志。
      console.log(formatRuleEngineLine("ANALYZE_CANDIDATE", { jobId, provider: group.provider, category: candidateSpec.category, action: candidateSpec.action, source: candidateSpec.source, verdict: replay.verdict, hits: replay.matched, fpRate: replay.falsePositiveRate }));
    }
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
