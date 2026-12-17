"use client";

// 自动优化面板：基础设置、请求策略、运行记录和模型工具。
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
// 组合页链接用于空状态引导。
// 运行时国际化：translate 找不到 key 时原样返回。
import { translate as translateRuntime, onLocaleChange } from "@/i18n/runtime";
// 供应商注册表：用 id 查友好显示名。
import REGISTRY from "open-sse/providers/registry/index.js";
import Link from "next/link";
// 统一按钮组件。
import Button from "@/shared/components/Button";
// 统一开关组件。
import Toggle from "@/shared/components/Toggle";
// 统一悬浮提示组件。
import Tooltip from "@/shared/components/Tooltip";
// 全局通知用于保存、分析和错误反馈。
import { useNotificationStore } from "@/store/notificationStore";
// 通用弹窗组件：生成策略问题列表用（default export）。
import Modal, { ConfirmModal } from "@/shared/components/Modal";
// 可达性结果展示 + 默认基座分 fallback（用于适配器候选筛选与模型评分）。
import { aggregateModelCapabilityScores, buildCapabilityScores } from "@/lib/optimizer/capabilityScore";
// 候选排序：分数/供应商/模型列头切换，生成顺序与排序值保持一致。
import { DEFAULT_SORT_VALUE, nextSortState, resolveSortValue, sortCandidateReasons, sortModelIdsBySortValue, withCandidateSortValue } from "@/lib/optimizer/comboSort";
// 复用统一的禁用判断，历史评估里残留的模型也能识别出已被手动禁用。
import { isModelDisabled } from "@/lib/optimizer/modelIdentity";
// 供应商别名归一化：屏蔽列表统一按 registry id 比较，避免别名与 id 不匹配。
import { canonicalProviderId } from "@/lib/optimizer/providerAliases";
// 储值/余额行的识别口径与配额跟踪器一致，避免积分列漏算余额型配额。
import { isStoredValueRow } from "@/shared/utils/quotaRows";
// 智能路由专用日志视图：只展示路由决策，不复用官方控制台日志组件。
import OptimizerLogView from "@/app/(dashboard)/dashboard/optimizer/OptimizerLogView";

// 后端固定错误消息：中文原文对应英文语义 key，再由语言包翻译成当前语言。
const SERVER_MESSAGE_KEYS = {
  "已有分析任务正在运行": "An analysis task is already running",
  "分析过于频繁，请稍后重试": "Analysis is running too frequently; try again later",
  "分析失败": "Analysis failed",
  "动作不存在": "Policy action not found",
  "已有评估任务正在运行": "An evaluation task is already running",
  "请至少选择一个模型": "Select at least one model",
  "所选模型均已手动禁用或当前不可路由": "All selected models are manually disabled or currently unroutable",
  "评估结果保存失败": "Failed to save evaluation results",
  "评估失败": "Evaluation failed",
  "请先勾选模型或选择至少一个组合": "Select models or at least one combo first",
  "更新已有组合必须提供 comboId、expectedUpdatedAt 并确认差异": "Updating an existing combo requires comboId, expectedUpdatedAt and confirmed differences",
  "目标组合不存在": "Target combo does not exist",
  "勾选的模型为空、已禁用或不在本次授权范围内，请重新生成预览": "The selected models are empty, disabled or outside this authorization scope; generate the preview again",
  "没有符合授权范围的候选模型": "No candidate models match the authorization scope",
  "组合已被修改，请刷新差异后重试": "The combo was modified; refresh the differences and try again",
  "日志范围必须是 1～14 之间的整数": "Log range must be an integer between 1 and 14",
  "缺少 autoOptimizer 配置": "Missing autoOptimizer configuration",
  "仅开发环境允许清空优化器数据": "Clearing optimizer data is allowed only in development",
  "请传 all=1 确认清空": "Pass all=1 to confirm clearing",
  "运行记录不存在": "Run record not found",
  "组合名称必须是字符串": "Combo name must be a string",
  "组合名称不能为空": "Combo name cannot be empty",
  "组合名称长度必须为 1-80 个字符": "Combo name must be 1-80 characters long",
  "组合名称不能包含控制字符": "Combo name cannot contain control characters",
  "组合名称已存在": "Combo name already exists",
  "用户撤销优化动作": "User undid the optimizer action",
  "用户提前恢复模型": "User restored the model early",
  "检测到免费额度或周期额度耗尽": "Detected exhausted free or periodic quota",
  "检测到供应商排队或模型锁": "Detected provider queue or model lock",
  "检测到限流或连续失败": "Detected rate limiting or consecutive failures",
  "额度或周期配额耗尽": "Free or periodic quota exhausted",
  "授权或账号验证失败较多": "Many authorization or account verification failures",
  "网络连接或超时错误较多": "Many network connection or timeout errors",
  "近期限流、排队或账号锁定较多": "Many recent rate limits, queues or account locks",
  "供应商服务端错误较多": "Many provider server errors",
  "早些时候有异常，最近未复现": "Earlier anomalies have not recurred recently",
  "AI 调用器不可用，已使用规则分析": "AI caller unavailable; rule-based analysis used",
  "用量元数据读取失败": "Failed to read usage metadata",
  "AI 分析失败": "AI analysis failed",
  "日志清理失败": "Log cleanup failed",
  "上游 Retry-After": "upstream Retry-After",
  "账号锁时长": "account-lock duration",
  "指数退避": "exponential backoff",
  "建议先观察或检查网络、账号状态，不直接改变排序。": "Observe first or check network and account status; ranking is not changed directly.",
  "建议在有其他可用模型时降低它的优先级；全部候选不可用时仍会保留兜底。": "Lower its priority when other models are available; it remains a fallback when all candidates fail.",
};

// 带变量的后端消息规则：正则提取数字、模型和时间，再套用可翻译模板。
const SERVER_MESSAGE_RULES = [
  {
    pattern: /^分析\s+(\d+)\s+行日志，覆盖\s+(\d+)\s+个模型，限流\s+(\d+)\s+次，排队\/锁\s+(\d+)\s+次，额度耗尽\s+(\d+)\s+次(?:，AI 降级\s+(\d+)\s+项)?。$/,
    key: "Analyzed {lines} log lines across {models} models: {rateLimits} rate limits, {queues} queue/lock events, {quotas} quota exhaustion events{degraded}.",
    values: (match) => ({
      lines: match[1],
      models: match[2],
      rateLimits: match[3],
      queues: match[4],
      quotas: match[5],
      degraded: match[6] ? translateTemplate(", AI degraded {count} items", { count: match[6] }) : "",
    }),
  },
  {
    pattern: /^所选日志中有\s+(\d+)\s+次限流、\s+(\d+)\s+次排队\/锁定、\s+(\d+)\s+次额度异常、\s+(\d+)\s+次服务端错误；最近 24 小时（以最后一条可识别日志为基准）有\s+(\d+)\s+次明确异常信号。(.+)$/,
    key: "The selected logs contain {rateLimits} rate limits, {queues} queues/locks, {quotas} quota errors and {serverErrors} server errors; the last 24 hours (based on the last recognizable log) contain {recentSignals} clear anomaly signals. {advice}",
    values: (match) => ({
      rateLimits: match[1],
      queues: match[2],
      quotas: match[3],
      serverErrors: match[4],
      recentSignals: match[5],
      advice: localizeServerMessage(match[6]),
    }),
  },
  {
    pattern: /^供应商\s+(.+?)\s+的所选日志中有\s+(\d+)\s+次限流、\s+(\d+)\s+次排队\/锁定、\s+(\d+)\s+次额度异常、\s+(\d+)\s+次服务端错误；最近 24 小时（以最后一条可识别日志为基准）有\s+(\d+)\s+次明确异常信号。共覆盖该供应商\s+(\d+)\s+个模型，策略对该供应商全部模型生效。(.*)$/,
    key: "Provider {provider} logs contain {rateLimits} rate limits, {queues} queues/locks, {quotas} quota errors and {serverErrors} server errors; the last 24 hours contain {recentSignals} clear anomaly signals. {models} models of this provider are covered, and the policy applies to all of them. {advice}",
    values: (match) => ({
      provider: providerDisplayName(match[1]),
      rateLimits: match[2],
      queues: match[3],
      quotas: match[4],
      serverErrors: match[5],
      recentSignals: match[6],
      models: match[7],
      advice: localizeServerMessage(match[8]),
    }),
  },
  {
    pattern: /^仅分析当前组合成员的明确错误类别；普通 unknown 日志不参与降权。阈值：近期限流\/排队至少 3 次，或服务端错误至少 3 次；历史异常未复现只观察。窗口：(.+) 至 (.+)。$/,
    key: "Only explicit error categories for current combo members are analyzed; ordinary unknown logs do not affect ranking. Thresholds: at least 3 recent rate-limit/queue events or at least 3 server errors; unreproduced historical anomalies are observe-only. Window: {from} to {to}.",
    values: (match) => ({ from: match[1], to: match[2] }),
  },
  {
    pattern: /^已扫描\s+(\d+)\s+个日志日、\s+(\d+)\s+行日志，覆盖\s+(\d+)\s+个当前组合模型、(\d+)\s+个供应商，生成\s+(\d+)\s+条供应商级可调整建议。带模型身份的 unknown 事件\s+(\d+)\s+次未作为降权依据；现有用量记录只有 ok\/success 状态，因此本报告不计算成功率。$/,
    key: "Scanned {days} log days and {lines} lines covering {models} current combo models in {providers} providers; generated {recommendations} provider-level adjustable policies. {unknown} unknown events with model identity were not used for demotion; existing usage records only have ok/success status, so this report does not calculate a success rate.",
    values: (match) => ({ days: match[1], lines: match[2], models: match[3], providers: match[4], recommendations: match[5], unknown: match[6] }),
  },
  {
    pattern: /^已扫描\s+(\d+)\s+个日志日、\s+(\d+)\s+行日志，覆盖\s+(\d+)\s+个当前组合模型，生成\s+(\d+)\s+条可调整建议。带模型身份的 unknown 事件\s+(\d+)\s+次未作为降权依据；现有用量记录只有 ok\/success 状态，因此本报告不计算成功率。$/,
    key: "Scanned {days} log days and {lines} lines covering {models} current combo models; generated {recommendations} adjustable suggestions. {unknown} unknown events with model identity were not used for demotion; existing usage records only have ok/success status, so this report does not calculate a success rate.",
    values: (match) => ({ days: match[1], lines: match[2], models: match[3], recommendations: match[4], unknown: match[5] }),
  },
  {
    pattern: /^当前处于限流冷却中，剩余\s+(\d+)s$/,
    key: "Currently in rate-limit cooldown, {seconds}s remaining",
    values: (match) => ({ seconds: match[1] }),
  },
  {
    pattern: /^供应商\s+(.+?)\s+在\s+(.+?)\s+收到\s+(\d+)，当前冷却\s+(\d+)s，来源：(上游 Retry-After|账号锁时长|指数退避)$/,
    key: "Provider {provider} received a {status} at {time}; current cooldown {seconds}s; source: {source}",
    values: (match) => ({ provider: providerDisplayName(match[1]), time: match[2], status: match[3], seconds: match[4], source: localizeServerMessage(match[5]) }),
  },
  {
    pattern: /^已读取\s+(\d+)\s+个供应商的问题（含实时限流状态）$/,
    key: "Read issues for {providers} providers (including live rate-limit state)",
    values: (match) => ({ providers: match[1] }),
  },
  {
    pattern: /^实测\s+(\d+)\s+个模型$/,
    key: "Probing {models} models",
    values: (match) => ({ models: match[1] }),
  },
  {
    pattern: /^完成\s+(\d+)\s+项探针；跳过\s+(\d+)\s+个模型(?:；(.+))?$/,
    key: "Completed {results} probes; skipped {skipped} models{stopped}",
    values: (match) => ({
      results: match[1],
      skipped: match[2],
      stopped: match[3] ? `; ${match[3]}` : "",
    }),
  },
  {
    pattern: /^供应商\s+(.+?)\s+的优先代表，用于保留该供应商覆盖和故障转移。$/,
    key: "Preferred representative of provider {provider}, preserving provider coverage and failover.",
    values: (match) => ({ provider: providerDisplayName(match[1]) }),
  },
  {
    pattern: /^与已入选模型\s+(.+?)\s+同名，额外名额优先留给不同模型。$/,
    key: "Shares the name of selected model {model}; extra slots prefer distinct models.",
    values: (match) => ({ model: match[1] }),
  },
  // 规则名称是“动作 · 供应商”的固定模板，切换语言时必须一起更新。
  {
    pattern: /^(降权|Demote)\s+·\s+(.+)$/,
    key: "Demote · {provider}",
    values: (match) => ({ provider: providerDisplayName(match[2]) }),
  },
  {
    pattern: /^(观察|Observe)\s+·\s+(.+)$/,
    key: "Observe · {provider}",
    values: (match) => ({ provider: providerDisplayName(match[2]) }),
  },
  {
    pattern: /^(优先|Prefer)\s+·\s+(.+)$/,
    key: "Prefer · {provider}",
    values: (match) => ({ provider: providerDisplayName(match[2]) }),
  },
  {
    pattern: /^(排除|Exclude)\s+·\s+(.+)$/,
    key: "Exclude · {provider}",
    values: (match) => ({ provider: providerDisplayName(match[2]) }),
  },
  {
    pattern: /^(限流|Rate limit)\s+·\s+(.+)$/,
    key: "Rate limit · {provider}",
    values: (match) => ({ provider: providerDisplayName(match[2]) }),
  },
  // 新动作的规则名模板：按时长限流和完全排除分开翻译。
  {
    pattern: /^(按时长限流|Rate limit \(temporary exclusion\))\s+·\s+(.+)$/,
    key: "Rate limit (temporary exclusion) · {provider}",
    values: (match) => ({ provider: providerDisplayName(match[2]) }),
  },
  {
    pattern: /^(完全排除|Exclude completely \(no fallback\))\s+·\s+(.+)$/,
    key: "Exclude completely (no fallback) · {provider}",
    values: (match) => ({ provider: providerDisplayName(match[2]) }),
  },
];

// 翻译带 {name} 占位符的模板，并在查表后填充变量，避免动态值导致无法命中语言包。
function translateTemplate(key, values = {}) {
  let text = translate(key);
  Object.entries(values).forEach(([name, value]) => {
    text = text.split(`{${name}}`).join(String(value ?? ""));
  });
  return text;
}

// 将后端固定中文消息转换为当前语言；无法识别的自由文本保持原样。
function localizeServerMessage(message) {
  if (typeof message !== "string" || !message.trim()) return message;
  const text = message.trim();
  if (SERVER_MESSAGE_KEYS[text]) return translate(SERVER_MESSAGE_KEYS[text]);
  for (const rule of SERVER_MESSAGE_RULES) {
    const match = text.match(rule.pattern);
    if (match) return translateTemplate(rule.key, rule.values(match));
  }
  return message;
}

// 优化器统一使用独立词典，避免把本模块文案写入其他页面共用的语言包。
function translate(text) {
  return translateRuntime(text, "optimizer");
}

// 把下拉框的日志范围值（如 "1h"、"3d"）解析成后端参数：小时窗口优先，天级退回。
function historyRangeToBody(range) {
  // "Nh" 形式解析成小时窗口（1～12）。
  if (typeof range === "string" && /^\d+h$/.test(range)) {
    return { hours: Number(range.slice(0, -1)) };
  }
  // 数字或 "Nd" 形式解析成天级窗口；非法值退回 3 天。
  const days = Number(typeof range === "string" ? range.replace(/d$/, "") : range) || 3;
  return { days };
}

// 根据组合预览结果生成中文日志，说明档位过滤、屏蔽供应商等前置策略是否生效，以及最终入选模型。
function buildComboLogs(preview, tier) {
  // 档位的中文显示名，未知档位原样保留。
  const tierLabel = { fast: "快速档(70–79)", advanced: "高级档(80+)", auto: "自动档(70+)" }[tier] || tier || "未指定档位";
  // 排除原因的中文说明。
  const reasonText = {
    provider_shielded: "供应商被屏蔽",
    manually_disabled: "手动禁用",
    combo_disabled: "组合内禁用",
    not_routable: "不可路由",
    outside_allowed_models: "不在授权范围",
    unavailable_failed_probe: "探测失败不可用",
    no_score_for_tier: "无分数记录",
    below_tier_min: "分数低于档位下限",
    above_tier_max: "分数高于档位上限",
    empty_model: "空模型标识",
    duplicate_model: "重复模型",
  };
  const lines = [`开始生成组合预览：档位 = ${tierLabel}。`];
  // 按排除原因分组，便于逐项说明是否生效。
  const groups = {};
  for (const entry of preview?.excluded || []) {
    const key = entry.reason || "unknown";
    (groups[key] ||= []).push(entry.model);
  }
  // 逐类输出排除明细。
  if (Object.keys(groups).length) {
    for (const [reason, models] of Object.entries(groups)) {
      lines.push(`${reasonText[reason] || reason}：排除 ${models.length} 个（${models.join("、")}）。`);
    }
  } else {
    lines.push("前置过滤未命中：没有模型被排除。");
  }
  // 单独强调屏蔽供应商策略是否生效。
  if (groups.provider_shielded) {
    lines.push(`屏蔽供应商策略已生效，共排除 ${groups.provider_shielded.length} 个模型。`);
  } else {
    lines.push("屏蔽供应商策略未生效（本次没有命中被屏蔽供应商的模型）。");
  }
  // 档位过滤后的候选数与最终入选。
  const eligible = preview?.evidenceSummary?.eligibleModels ?? preview?.reasons?.length ?? 0;
  const selected = preview?.models?.length ?? 0;
  lines.push(`档位过滤后保留 ${eligible} 个候选。`);
  lines.push(`最终入选 ${selected} 个模型：${(preview?.models || []).join("、") || "无"}。`);
  return lines.map((text) => ({ at: Date.now(), text }));
}

// 把目标模型按供应商轮询交错排列，避免同一供应商的模型连续出现在同一批里触发限流。
function interleaveModelsByProvider(modelIds, providerById) {
  // 按供应商分桶，桶内保持原相对顺序。
  const buckets = new Map();
  for (const modelId of modelIds) {
    const provider = providerById.get(modelId) || "";
    if (!buckets.has(provider)) buckets.set(provider, []);
    buckets.get(provider).push(modelId);
  }
  // 每轮从每个桶取出一个，供应商之间天然错开。
  const result = [];
  let added = true;
  while (added) {
    added = false;
    for (const bucket of buckets.values()) {
      if (bucket.length) {
        result.push(bucket.shift());
        added = true;
      }
    }
  }
  return result;
}

// 可达性状态对应的图标、颜色和文案；结果直接显示在模型卡片上。
function probeStatusMeta(status) {
  const value = String(status || "unknown").toLowerCase();
  if (value === "pass") return { emoji: "✅", tone: "text-green-600", label: translate("Reachable") };
  if (value === "fail" || value === "failed") return { emoji: "❌", tone: "text-red-500", label: translate("Unavailable") };
  if (value === "rate_limited") return { emoji: "⚠️", tone: "text-amber-600", label: translate("Rate limited") };
  if (value === "timeout") return { emoji: "⏱️", tone: "text-amber-600", label: translate("Timeout") };
  if (value === "error" || value === "unsupported") return { emoji: "❌", tone: "text-red-500", label: translate("Error") };
  if (value === "unknown") return { emoji: "⚪", tone: "text-text-muted", label: translate("Not probed yet") };
  return { emoji: "❓", tone: "text-text-muted", label: translate("Unknown") };
}

// 稳定的空数组引用，避免没有数据时反复触发下游记忆化计算。
const EMPTY_ARRAY = [];

// 规则草稿序号在模块内递增，避免在组件渲染期读取系统时间生成 ID。
const usedRuleIds = new Set();

// 生成当前页面会话内稳定且不重复的规则 ID；历史建议重复采纳时也不能撞 key。
function createRuleId(prefix = "manual") {
  let sequence = 0;
  let candidate = "";
  do {
    sequence += 1;
    candidate = `rule_${prefix}_${Date.now().toString(36)}_${sequence}`;
  } while (usedRuleIds.has(candidate));
  usedRuleIds.add(candidate);
  return candidate;
}

// 为服务端已有规则补齐页面内唯一 key，避免脏数据中重复 id 导致 React 复用错行。
function ensureUniqueRuleIds(rules) {
  // 记录本次规范化已经使用的 ID。
  const seen = new Set();
  return (Array.isArray(rules) ? rules : []).map((rule, index) => {
    // 优先保留原 ID；重复或缺失时生成新 ID。
    const base = typeof rule.id === "string" && rule.id ? rule.id : `rule_server_${index + 1}`;
    if (!seen.has(base)) {
      seen.add(base);
      usedRuleIds.add(base);
      return rule.id === base ? rule : { ...rule, id: base };
    }
    const unique = createRuleId("dup");
    seen.add(unique);
    return { ...rule, id: unique };
  });
}

// 面板标签定义，图标与项目 Material Symbols 保持一致。
const TABS = [
  { value: "general", label: "General Settings", icon: "tune" },
  { value: "rules", label: "Request Policies", icon: "route" },
  { value: "runs", label: "Run Logs", icon: "history" },
  { value: "labs", label: "Model Tools", icon: "science" },
  { value: "logs", label: "Console Logs", icon: "terminal" },
];

// 同步评估服务端单批上限；超过时拆成多批，避免静默丢弃。
export const SYNC_EVALUATION_BATCH_LIMIT = 200;

// 按上限切分同步评估模型列表。
export function splitEvaluationBatches(models, limit = SYNC_EVALUATION_BATCH_LIMIT) {
  const size = Math.max(1, Number(limit) || SYNC_EVALUATION_BATCH_LIMIT);
  const batches = [];
  for (let start = 0; start < models.length; start += size) {
    batches.push(models.slice(start, start + size));
  }
  return batches;
}

// 手动规则支持的能力范围，保持原有选项不变。
const RULE_CAPABILITY_OPTIONS = [
  { value: "", label: "All capabilities" },
  { value: "text", label: "Text" },
  { value: "tool", label: "Tool calls" },
  { value: "structured", label: "Structured output" },
  { value: "vision", label: "Vision" },
  { value: "pdf", label: "PDF" },
  { value: "audioInput", label: "Audio input" },
  { value: "videoInput", label: "Video input" },
];

// 按分数生成组合只保留综合维度：目标能力固定 text，图片/音频由适配器默认模型配置。
const SCORE_DIMENSION = "composite";

// 规则动作的名称和实际路由语义。
const RULE_ACTIONS = {
  prefer: { label: "Prefer", description: "Subtracts the sorting weight: a higher weight moves matching models earlier." },
  avoid: { label: "Demote", description: "Adds the sorting weight: a higher weight moves matching models later." },
  exclude: { label: "Exclude from primary", description: "Fallback-only when alternatives exist; still used if every candidate fails." },
  observe: { label: "Observe only", description: "Records a rule match without changing candidate order." },
  // 按时长的临时排除：窗口内首选与兜底都不进，到期自动恢复；0 秒跟随实时限流信号。
  rateLimit: { label: "Rate limit (temporary exclusion)", description: "Excludes matching models from primary and fallback for a limited window, then restores them automatically. 0 seconds follows the provider's live rate-limit signal: Retry-After, or base × multiplier^(n-1) capped by the max cooldown." },
  // 与限流完全独立：只要规则启用就持续排除，不会自动到期。
  excludeAll: { label: "Exclude completely (no fallback)", description: "Removes matching models from both primary and fallback until this rule is disabled; it does not expire and has no cooldown." },
};

// 只有 prefer/avoid 的 weight 会参与排序；其他动作保存的 weight 不生效，也不在界面展示。
function actionUsesWeight(action) {
  return action === "prefer" || action === "avoid";
}

// 只有限流动作使用窗口时长。
function actionUsesCooldown(action) {
  return action === "rateLimit";
}

// 在注册表里按 id/alias 查供应商条目，用于显示名和下拉选项。
function findProviderEntry(pid) {
  if (!pid || pid === "__global__") return null;
  return REGISTRY.find((entry) => entry.id === pid || entry.alias === pid || (entry.aliases && entry.aliases.includes(pid))) || null;
}

// 供应商显示名：注册表的 display.name 是唯一来源，查不到时回退到 id。
function providerDisplayName(pid) {
  if (!pid || pid === "__global__") return pid;
  const entry = findProviderEntry(pid);
  return entry?.display?.name || entry?.name || pid;
}

// 文本/通用组合的显式 kind；其余非空 kind（image/tts/stt/video/music/embedding/webSearch/rerank…）都是媒体或专用组合。
const TEXT_COMBO_KINDS = new Set(["llm", "text", "chat", "combo"]);

// 供应商主能力：注册表 serviceKinds 完全不含 llm 时视为媒体供应商；未知供应商按通用处理，避免误藏用户组合。
function providerIsMediaOnly(pid) {
  const entry = findProviderEntry(pid);
  const kinds = Array.isArray(entry?.serviceKinds) ? entry.serviceKinds : [];
  if (!kinds.length) return false;
  return !kinds.includes("llm");
}

// 判断组合能否作为优化器的更新目标：有显式 kind 时以 kind 为准，没有标记时按成员供应商主能力判断。
export function isTextCombo(combo) {
  const kind = typeof combo?.kind === "string" ? combo.kind.trim().toLowerCase() : "";
  // 明确标记优先：llm/text/chat 属于文本/通用组合，其他 kind 一律不参与优化器更新。
  if (kind) return TEXT_COMBO_KINDS.has(kind);
  // 没有能力标记时看成员供应商：只要有一个供应商具备 llm 能力就按通用组合处理。
  const providers = [...new Set((combo?.models || []).map((model) => String(model).split("/")[0]).filter(Boolean))];
  if (!providers.length) return true;
  return providers.some((provider) => !providerIsMediaOnly(provider));
}

// 规则/新增弹窗共用的供应商下拉：只列已配置账号/凭据的供应商，显示名 + 账号数。
// 历史规则的目标已不在当前账号列表中时保留原值，避免静默清空。
function ProviderSelect({ value, onChange, ariaLabel, options }) {
  const current = typeof value === "string" ? value : "";
  // 只信任调用方传入的已配置供应商列表。
  const list = Array.isArray(options) ? options : [];
  const known = list.some((option) => option.provider === current);
  return (
    <select aria-label={ariaLabel} className={inputClassName} value={current} onChange={(event) => onChange(event.target.value)}>
      <option value="">{translate("Select a provider…")}</option>
      {current && !known ? <option value={current}>{providerDisplayName(current)}</option> : null}
      {list.map((option) => (
        <option key={option.provider} value={option.provider}>
          {translateTemplate("{name} · {count} accounts", { name: option.name || providerDisplayName(option.provider), count: option.accounts })}
        </option>
      ))}
    </select>
  );
}

// 规则来源的中文标签。
const RULE_SOURCE_LABELS = {
  manual: "Manual",
  ai: "AI suggestion",
  rule: "Realtime rule",
  history: "Log-generated",
};

// 历史建议可信度的中文展示。
const HISTORY_CONFIDENCE_LABELS = {
  high: "Strong evidence",
  medium: "Reference",
  low: "Observe first",
};

// 运行状态对应的颜色和文案。
const RUN_STATUS = {
  running: { label: "Running", tone: "amber" },
  completed: { label: "Completed", tone: "green" },
  failed: { label: "Failed", tone: "red" },
  pending: { label: "Pending", tone: "neutral" },
  interrupted: { label: "Interrupted", tone: "red" },
};

// 把服务端评估运行转换为前端任务进度；stats 缺失时给出安全默认值。
function evaluationTaskFromRun(run) {
  if (!run) return null;
  const stats = run.stats && typeof run.stats === "object" ? run.stats : {};
  return {
    runId: run.id,
    status: run.status,
    total: Number(stats.total) || 0,
    done: Number(stats.done) || 0,
    succeeded: Number(stats.succeeded) || 0,
    failed: Number(stats.failed) || 0,
    skipped: Number(stats.skipped) || 0,
    currentModel: stats.currentModel || null,
    pending: Array.isArray(stats.pending) ? stats.pending : [],
    stoppedReason: stats.stoppedReason || null,
    startedAt: run.startedAt || null,
    finishedAt: run.finishedAt || null,
  };
}

// 运行类型对应的中文标签。
const RUN_TYPE_LABELS = {
  analysis: "Rate-limit analysis",
  evaluation: "Capability probe",
  generation: "Combo generation",
};

// 分析没有产生建议时的明确原因，避免运行记录只显示一句“无建议”。
const NO_SUGGESTION_REASONS = {
  no_logs: "The console buffer is empty; import external logs or wait for real request logs before analyzing",
  no_parseable_events: "No rate-limit, queue, quota or failure events were recognized in the buffer",
  filtered_by_scope: "All detected providers are outside the authorized combo scope; authorize a combo or select that provider",
  below_threshold: "Signals were found but below the pause thresholds (for example a single transient failure)",
};

// 技能维度的中文标签，覆盖目录和探针可能返回的主要能力。
const SKILL_LABELS = {
  text: "Text",
  code: "Code",
  tool: "Tool calls",
  structured: "Structured",
  vision: "Vision",
  audio: "Audio",
  pdf: "PDF",
  video: "Video",
};

// 技能证据等级对应的中文标签和颜色，避免把目录声明误写成实测擅长。
const SKILL_LEVELS = {
  verified: { label: "Verified probe", tone: "green" },
  reused: { label: "Shared from same leaf", tone: "brand" },
  catalog: { label: "Catalog support", tone: "neutral" },
  assessment: { label: "Assessment reference", tone: "amber" },
};

// 组合成员数量策略，数值表示供应商代表之外的额外备用数。
const MEMBER_POLICY_OPTIONS = [
  { value: "0", label: "Minimal: per-provider rep only", hint: "Minimal decision input; ensures one available entry per provider." },
  { value: "2", label: "Balanced: rep + 2 distinct backups", hint: "Default option balancing provider coverage, failover, and decision cost." },
  { value: "5", label: "Full: rep + 5 distinct backups", hint: "More candidates; decision complexity grows with larger input." },
  { value: "all", label: "All qualified candidates", hint: "Use only when explicitly needed; no de-duplication or count trimming." },
];

// 相对决策开销的中文展示；它不是实际 token 或费用估算。
const DECISION_COST_LABELS = {
  low: "Low cost",
  medium: "Medium cost",
  high: "High cost",
};

// 评估状态对应的颜色和文案。
const ASSESSMENT_STATUS = {
  pass: { label: "Pass", tone: "green" },
  failed: { label: "Fail", tone: "red" },
  fail: { label: "Fail", tone: "red" },
  rate_limited: { label: "Rate limited", tone: "amber" },
  error: { label: "Error", tone: "red" },
  unknown: { label: "Unknown", tone: "neutral" },
};

// AI 建议类型的中文标签。
const SUGGESTION_TYPE_LABELS = {
  pause_model: "Temporary pause",
  reorder_model: "Reorder",
  observe: "Continue observing",
};

// 可达性结论的有效期：同一模型在 24 小时内已有明确结论时，全部探测默认跳过。
const PROBE_FRESH_TTL_MS = 24 * 60 * 60 * 1000;
// 只有这些结论算“已评估”；unknown/unsupported 等不算有效可达性结果。
const PROBE_DECISIVE_STATUSES = new Set(["pass", "fail", "timeout", "rate_limited"]);

// 取出每个模型最近一次 text 可达性结论，探针卡片和“已评估”判定共用同一口径。
function latestTextAssessments(assessments) {
  const map = new Map();
  for (const assessment of assessments || []) {
    if (assessment.capability !== "text" || !assessment.model) continue;
    const known = map.get(assessment.model);
    if (!known || Date.parse(assessment.assessedAt || 0) > Date.parse(known.assessedAt || 0)) {
      map.set(assessment.model, assessment);
    }
  }
  return map;
}

// 统一输入框样式，禁用状态与开关联动时保持一致。
const inputClassName =
  "h-9 w-full rounded-lg border border-border bg-surface-2/60 px-3 text-sm text-text-main outline-none transition focus:border-brand-500/60 focus:ring-2 focus:ring-brand-500/10 disabled:cursor-not-allowed disabled:opacity-50";

// 统一的可折叠卡片：默认展开，点击标题栏收起，只保留标题和一行摘要。
function CollapsibleCard({ title, description, icon, action, summary, children }) {
  // 是否展开；默认全部展开，避免用户进来就看到空白。
  const [open, setOpen] = useState(true);
  // 内容区和标题区的稳定 id，用于 aria-controls / aria-labelledby。
  const contentId = useId();
  const headingId = useId();
  // 标题栏和右侧箭头共用同一个开合动作。
  const toggle = () => setOpen((current) => !current);
  return (
    <section className="rounded-2xl border border-border bg-surface p-4 shadow-sm sm:p-5">
      <div className={`flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between ${open ? "mb-4" : ""}`}>
        <div
          role="button"
          tabIndex={0}
          className="flex min-w-0 cursor-pointer items-start gap-3 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40"
          aria-expanded={open}
          aria-controls={contentId}
          onClick={toggle}
          onKeyDown={(event) => {
            // 键盘 Enter/Space 与点击行为一致。
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              toggle();
            }
          }}
        >
          {icon ? (
            <div className="flex size-9 shrink-0 items-center justify-center rounded-[10px] bg-surface-2 text-text-muted">
              <span className="material-symbols-outlined text-[20px]">{icon}</span>
            </div>
          ) : null}
          <div className="min-w-0">
            <h2 id={headingId} className="text-base font-semibold text-text-main">{title}</h2>
            {description ? (
              <p className={`mt-1 max-w-2xl text-xs leading-5 text-text-muted ${open ? "" : "line-clamp-1"}`}>
                {open ? description : (summary || description)}
              </p>
            ) : null}
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {action}
          {/* 箭头仅做视觉提示，标题栏本身即可键盘操作（Enter/Space）。 */}
          <button
            type="button"
            className="flex size-8 items-center justify-center rounded-lg text-text-muted outline-none transition hover:bg-surface-2 hover:text-text-main focus-visible:ring-2 focus-visible:ring-brand-500/40"
            aria-expanded={open}
            aria-controls={contentId}
            aria-label={open ? translate("Collapse section") : translate("Expand section")}
            title={open ? translate("Collapse section") : translate("Expand section")}
            onClick={toggle}
          >
            <span className={`material-symbols-outlined text-[20px] transition-transform ${open ? "" : "-rotate-90"}`}>expand_more</span>
          </button>
        </div>
      </div>
      {/* 收起时保留 DOM，避免丢失表单输入；hidden 同时让内容对辅助技术不可见。 */}
      <div id={contentId} role="region" aria-labelledby={headingId} hidden={!open}>
        {children}
      </div>
    </section>
  );
}

// 状态标签，可选圆点用于运行状态。
function Badge({ children, tone = "neutral", dot = false }) {
  // 不同语义使用低对比度背景，避免大面积高饱和色块。
  const tones = {
    neutral: "bg-surface-2 text-text-muted",
    green: "bg-green-500/10 text-green-600 dark:text-green-400",
    amber: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
    red: "bg-red-500/10 text-red-600 dark:text-red-400",
    brand: "bg-brand-500/10 text-brand-600",
  };
  return (
    <span className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${tones[tone]}`}>
      {dot ? <span className={`size-1.5 rounded-full bg-current ${children === translate("Running") ? "animate-pulse" : ""}`} /> : null}
      {children}
    </span>
  );
}

// 带悬浮解释的帮助图标。
function HelpTip({ text }) {
  return (
    <Tooltip text={text} position="top">
      <span className="material-symbols-outlined cursor-help text-[14px] text-text-muted/70">help</span>
    </Tooltip>
  );
}

// 表单字段容器，统一标签、提示和控件间距。
function Field({ label, hint, children, className = "" }) {
  return (
    <label className={`block ${className}`}>
      <span className="mb-1.5 flex items-center gap-1 text-xs font-medium text-text-muted">{label}</span>
      {children}
      {hint ? <span className="mt-1 block text-[11px] leading-4 text-text-muted/80">{hint}</span> : null}
    </label>
  );
}

// 顶部运行状态小卡片。
function StatCard({ label, value, hint, tone = "neutral" }) {
  // 状态值只改变颜色，不改变布局。
  const valueTones = {
    neutral: "text-text-main",
    green: "text-green-600 dark:text-green-400",
    amber: "text-amber-600 dark:text-amber-400",
    red: "text-red-600 dark:text-red-400",
  };
  return (
    <div className="rounded-xl border border-border-subtle bg-surface-2/40 px-3 py-2.5">
      <div className="text-[11px] text-text-muted">{label}</div>
      <div className={`mt-0.5 truncate text-sm font-semibold ${valueTones[tone]}`} title={value}>{value}</div>
      {hint ? <div className="mt-0.5 truncate text-[11px] text-text-muted/80" title={hint}>{hint}</div> : null}
    </div>
  );
}

// 将失败动作压缩为可展示的脱敏原因列表。
function describeFailedActions(results) {
  // 只保留明确失败的动作。
  const failures = (results || []).filter((item) => !item.ok);
  return {
    // 返回失败总数。
    count: failures.length,
    // 返回前三项的模型、类型和错误代码。
    details: failures
      .slice(0, 3)
      .map((item) => `${item.model || item.actionId || translate("Unknown action")}: ${item.error || "failed"}`)
      .join("; "),
  };
}

// 格式化完整时间，非法值显示占位符。
function formatTime(value) {
  // 空时间不做日期转换。
  if (!value) return "—";
  const date = new Date(value);
  // 非法日期统一显示占位符。
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("zh-CN", { hour12: false });
}

// 将时间转换为相对描述，完整时间通过 title 展示。
function formatRelative(value, now) {
  // 没有时间时显示未安排。
  if (!value) return translate("Not scheduled");
  const date = new Date(value);
  // 非法时间回退到占位符。
  if (Number.isNaN(date.getTime())) return "—";
  // 首次渲染尚未取得浏览器时钟时显示完整日期，避免渲染期读取当前时间。
  if (!now) return date.toLocaleDateString("zh-CN");
  const diff = date.getTime() - now;
  // 未来时间单独处理，用于下次分析。
  const future = diff > 0;
  const seconds = Math.abs(diff) / 1000;
  // 一分钟内统一显示刚刚或即将。
  if (seconds < 60) return future ? translate("Any moment") : translate("Just now");
  const minutes = Math.floor(seconds / 60);
  // 一小时内按分钟显示。
  if (minutes < 60) return future ? `${minutes} ${translate("min later")}` : `${minutes} ${translate("min ago")}`;
  const hours = Math.floor(minutes / 60);
  // 一天内按小时显示。
  if (hours < 24) return future ? `${hours} ${translate("hr later")}` : `${hours} ${translate("hr ago")}`;
  const days = Math.floor(hours / 24);
  // 七天内按天显示。
  if (days < 7) return future ? `${days} ${translate("days later")}` : `${days} ${translate("days ago")}`;
  // 更早的记录直接显示日期。
  return date.toLocaleDateString("zh-CN");
}

// 限流窗口的界面解释：0 秒表示跟随实时信号；手动时长显示剩余时间和到期恢复。
function rateLimitWindowLabel(rule, now) {
  const seconds = Number(rule.cooldownSeconds) || 0;
  // 自动模式不保存具体时长，由运行时按 Retry-After/退避注入。
  if (seconds <= 0) return translate("Auto: follows the provider's live rate-limit signal");
  const start = Date.parse(rule.cooldownStartedAt || rule.createdAt || "");
  // 起点不可解析时只回显配置时长。
  if (!Number.isFinite(start)) return translateTemplate("{seconds}s window", { seconds });
  const expiresAt = start + seconds * 1000;
  // 首次渲染还没有浏览器时钟时显示具体到期时间。
  if (!now) return translateTemplate("Window ends {time}", { time: new Date(expiresAt).toLocaleString("zh-CN") });
  const remaining = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  // 到期后自动恢复，不再进入首选和兜底。
  return remaining > 0
    ? translateTemplate("Temporarily excluded · {seconds}s remaining", { seconds: remaining })
    : translate("Window ended; the provider is restored");
}

// 评分档位：高档 >=80、中档 70-79、低档 60-69、低于 60 警示。
// 除颜色外还带中文档位标记，避免只靠颜色区分；无评分和评估中有独立状态。
function scoreTierMeta(score, evaluating = false) {
  // 评估中优先显示进行态，数字仍保留在徽标里。
  if (evaluating) return { key: "evaluating", marker: "", label: "Evaluating", className: "border-brand-500/40 bg-brand-500/15 text-brand-600" };
  // 缺失分数使用虚线中性样式。
  if (score == null || !Number.isFinite(Number(score))) return { key: "none", marker: "—", label: "No score", className: "border border-dashed border-border bg-surface-3 text-text-muted" };
  const value = Number(score);
  // 高档：80 及以上，深绿底白字保证对比度。
  if (value >= 80) return { key: "high", marker: "高", label: "High tier", className: "border-emerald-700 bg-emerald-700 text-white" };
  // 中档：70-79，天蓝底深蓝字（不用琥珀/黄色，避免误读为警告）。
  if (value >= 70) return { key: "mid", marker: "中", label: "Mid tier", className: "border-sky-300 bg-sky-100 text-sky-800" };
  // 低档：60-69，靛蓝底深靛字，与中档的蓝色拉开层次。
  if (value >= 60) return { key: "low", marker: "低", label: "Low tier", className: "border-indigo-300 bg-indigo-100 text-indigo-800" };
  // 低于 60：玫红警示，标记为感叹号。
  return { key: "below", marker: "!", label: "Below 60", className: "border-rose-300 bg-rose-100 text-rose-800" };
}

// 统一的评分徽标；传入 onEdit 时变成可点击的评分编辑入口。
function ScoreBadge({ score, onEdit, title, evaluating = false }) {
  const tier = scoreTierMeta(score, evaluating);
  const missing = score == null || !Number.isFinite(Number(score));
  const content = missing ? "—" : Math.round(score);
  // 可访问名称包含档位，读屏用户不依赖颜色。
  const accessibleLabel = evaluating
    ? translateTemplate("Evaluating; current score {score}", { score: missing ? translate("No score") : Math.round(score) })
    : `${translate(tier.label)}: ${missing ? translate("No score") : Math.round(score)}`;
  // 评估中显示脉冲点，其余显示档位标记（高/中/低/!/—）。
  const marker = evaluating
    ? <span className="size-1.5 animate-pulse rounded-full bg-brand-500" />
    : <span aria-hidden="true" className="font-semibold">{tier.marker}</span>;
  // 可编辑时用按钮，阻止列表 label 的勾选行为。
  if (onEdit) {
    return (
      <button
        type="button"
        title={title || translate("Edit scores")}
        aria-label={`${accessibleLabel}; ${title || translate("Edit scores")}`}
        className={`inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium tabular-nums hover:ring-1 hover:ring-brand-500/50 ${tier.className}`}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onEdit();
        }}
      >
        {marker}{content}
      </button>
    );
  }
  return (
    <span aria-label={accessibleLabel} className={`inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium tabular-nums ${tier.className}`}>
      {marker}{content}
    </span>
  );
}

// 评分图例：说明三档含义、低分/无评分/评估中样式，页面只展示一次。
function ScoreLegend() {
  const entries = [
    { score: 85, label: "High tier 80–89 (Pro / Max / flagship; 90+ uses the same style)" },
    { score: 75, label: "Mid tier 70–79 (Flash / mainstream / value)" },
    { score: 65, label: "Low tier 60–69 (Lite / previous gen / basic)" },
    { score: 50, label: "Below 60 (needs caution)" },
    { score: null, label: "No score yet; click any badge to add one" },
    { score: 75, evaluating: true, label: "Evaluating" },
  ];
  return (
    <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-lg border border-border-subtle bg-surface-2/40 px-3 py-2 text-[11px] text-text-muted" aria-label={translate("Score tiers")}>
      <span className="font-medium text-text-main">{translate("Score tiers")}</span>
      {entries.map((entry) => (
        <span key={entry.label} className="inline-flex items-center gap-1.5">
          <ScoreBadge score={entry.score} evaluating={Boolean(entry.evaluating)} />
          <span>{translate(entry.label)}</span>
        </span>
      ))}
    </div>
  );
}

// 供应商分组头的三态全选：只处理当前分组内可见且可选的模型，limit 为每供应商上限（0 表示不限制）。
// showCount 在不受上限约束的分组（如可达性探针）中显示 已选 n/m。
function ProviderTriState({ provider, ids, selected, onChange, limit = 0, showCount = false }) {
  // 受控复选框需要手动同步 indeterminate，checked 只能表达全选/未选。
  const inputRef = useRef(null);
  // 已选用集合判断，避免分组较大时反复 includes。
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  // 当前分组内已选数量只统计可见模型，搜索过滤后不会把分组外选择算进来。
  const selectedCount = ids.reduce((count, id) => count + (selectedSet.has(id) ? 1 : 0), 0);
  // 全部可见模型都选中才算全选；空分组不显示选中态。
  const allChecked = ids.length > 0 && selectedCount === ids.length;
  // 有选择但不是全部时显示半选。
  const indeterminate = selectedCount > 0 && !allChecked;
  // 每供应商上限：大于 0 时参与限制并在分组头显示 已选 N/上限。
  const capped = limit > 0;
  // 已超过上限（例如逐个手动勾选）时用警示色，全选不会再追加。
  const overLimit = capped && selectedCount > limit;
  // 同步半选状态；jsdom 与浏览器都通过 DOM 属性表达 indeterminate。
  useEffect(() => {
    if (inputRef.current) inputRef.current.indeterminate = indeterminate;
  }, [indeterminate]);
  // 全选/取消全选：只增删当前分组内可见的模型，保留其它分组和搜索范围外的选择。
  const toggle = () => {
    if (allChecked) {
      const visible = new Set(ids);
      onChange(selected.filter((id) => !visible.has(id)));
      return;
    }
    // 已选保持不变，按可见顺序补足到上限；达到上限后不再追加，避免假装全选。
    const next = [...selected];
    let count = selectedCount;
    for (const id of ids) {
      if (selectedSet.has(id)) continue;
      if (capped && count >= limit) break;
      next.push(id);
      count += 1;
    }
    onChange(next);
  };
  // 全选控件的可读名称包含供应商显示名，便于逐组操作和测试定位。
  const label = translateTemplate("Select all models of {provider}", { provider: providerDisplayName(provider) });
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      <input
        ref={inputRef}
        type="checkbox"
        className="size-3.5 shrink-0 accent-brand-500"
        checked={allChecked}
        onChange={toggle}
        aria-label={label}
        title={capped && selectedCount >= limit ? translateTemplate("Provider limit reached: at most {limit} models per provider", { limit }) : label}
        data-provider-select={provider}
      />
      {capped ? (
        <span className={`rounded px-1 py-0.5 tabular-nums text-[10px] ${overLimit ? "bg-amber-500/10 text-amber-600" : "text-text-muted"}`} title={translateTemplate("Selected {selected}/{limit}", { selected: selectedCount, limit })}>
          {translateTemplate("Selected {selected}/{limit}", { selected: selectedCount, limit })}
        </span>
      ) : showCount ? (
        <span className="rounded px-1 py-0.5 tabular-nums text-[10px] text-text-muted">
          {translateTemplate("Selected {selected}/{total}", { selected: selectedCount, total: ids.length })}
        </span>
      ) : null}
    </span>
  );
}

// 按供应商分组的紧凑模型网格：探针、手动勾选和适配器候选共用，去掉列表内部滚动条。
// selectRight 把分组级全选放到行最右侧，默认仍放在行首。
function GroupedModelGrid({ items, emptyText, renderItem, columns = "sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4", renderGroupHeader, renderGroupSelect, sortGroups, selectRight = false }) {
  // 按供应商分组并保持稳定排序。
  const groups = useMemo(() => {
    const map = new Map();
    for (const item of items) {
      const provider = item.provider || String(item.id || "").split("/")[0] || "—";
      if (!map.has(provider)) map.set(provider, []);
      map.get(provider).push(item);
    }
    // 默认按供应商显示名排序；传入 sortGroups 时改由调用方决定分组顺序（如按配额总数）。
    return [...map.entries()].sort(sortGroups || (([left], [right]) => String(left).localeCompare(String(right))));
  }, [items, sortGroups]);
  // 空列表给出统一空态。
  if (!items.length) {
    return <div className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-xs text-text-muted">{emptyText}</div>;
  }
  // 每个供应商一段标题 + 多列紧凑行。
  return (
    <div className="space-y-3">
      {groups.map(([provider, list]) => (
        <div key={provider} data-provider-group={provider}>
          <div className="mb-1 flex items-center gap-2 text-[11px] text-text-muted">
            {/* 分组标题统一用注册表友好显示名，与当前供应商策略、规则下拉保持一致。 */}
            <span className="font-medium text-text-main">{providerDisplayName(provider)}</span>
            {/* 分组计数只统计启用模型；展示已禁用项时用 启用/总数 标明。 */}
            <span className="rounded bg-surface-3 px-1.5 py-0.5 tabular-nums">
              {list.filter((item) => !item.disabled).length}{list.some((item) => item.disabled) ? `/${list.length}` : ""}
            </span>
            {renderGroupHeader ? renderGroupHeader(provider, list) : null}
            {/* 供应商级三态全选由调用方决定可选范围与上限。 */}
            {selectRight ? (
              <span className="ml-auto inline-flex shrink-0">{renderGroupSelect ? renderGroupSelect(provider, list) : null}</span>
            ) : renderGroupSelect ? renderGroupSelect(provider, list) : null}
          </div>
          <div className={`grid grid-cols-1 gap-1.5 ${columns}`}>
            {list.map((item) => renderItem(item))}
          </div>
        </div>
      ))}
    </div>
  );
}

// 可搜索的模型多选列表，评估和组合工作台各自维护独立勾选。
function ModelPicker({ models, selected, onChange, onEditScore, maxPerProvider = 0 }) {
  // 搜索词只影响当前可见项，不影响已选模型。
  const [query, setQuery] = useState("");
  // 规范化搜索关键词。
  const keyword = query.trim().toLowerCase();
  // 禁用模型不能参与新评估或新组合；缺少 disabled 字段的旧数据仍视为可选。
  const selectableModels = useMemo(() => models.filter((model) => !model.disabled), [models]);
  // 按模型 ID、供应商 ID 和友好显示名过滤。
  const filtered = useMemo(
    () => selectableModels.filter((model) => !keyword || model.id.toLowerCase().includes(keyword) || String(model.provider || "").toLowerCase().includes(keyword) || providerDisplayName(model.provider || "").toLowerCase().includes(keyword)),
    [selectableModels, keyword],
  );
  // 判断当前筛选结果是否已全部勾选。
  const allVisibleSelected = filtered.length > 0 && filtered.every((model) => selected.includes(model.id));
  // 全选或取消当前筛选结果，同时保留筛选范围外的选择。
  const toggleVisible = () => {
    const visibleIds = filtered.map((model) => model.id);
    if (allVisibleSelected) {
      onChange(selected.filter((id) => !visibleIds.includes(id)));
      return;
    }
    onChange([...new Set([...selected, ...visibleIds])]);
  };
  return (
    <div data-model-picker>
      <div className="relative mb-2">
        <span className="material-symbols-outlined pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[16px] text-text-muted">search</span>
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={translate("Search model ID or provider")}
          aria-label={translate("Search models")}
          className={`${inputClassName} pl-8`}
        />
      </div>
      <div className="mb-2 flex items-center justify-between gap-2 text-[11px] text-text-muted">
        <span>{translate("Selected")} {selected.length} / {selectableModels.length} {translate("available models")}{models.length > selectableModels.length ? `; ${translate("hidden")} ${models.length - selectableModels.length} ${translate("disabled items")}` : ""}</span>
        <div className="flex shrink-0 items-center gap-2">
          <button type="button" className="text-brand-500 hover:underline" onClick={toggleVisible} disabled={!filtered.length}>
            {allVisibleSelected ? translate("Deselect current results") : translate("Select all current results")}
          </button>
          <span className="text-border">|</span>
          <button type="button" className="hover:text-text-main" onClick={() => onChange([])} disabled={!selected.length}>{translate("Clear")}</button>
        </div>
      </div>
      {/* 上限口径与生成请求一致：预览按每供应商上限裁剪，分组全选不会假装选中超出部分。 */}
      {maxPerProvider > 0 ? (
        <p className="mb-2 text-[10px] leading-4 text-text-muted">{translateTemplate("Each provider allows at most {limit} models; manually disabled or probe-confirmed unavailable models never enter the preview.", { limit: maxPerProvider })}</p>
      ) : null}
      <GroupedModelGrid
        items={filtered}
        emptyText={translate("No matching models. Try a different search term.")}
        renderGroupSelect={(provider, list) => (
          <ProviderTriState provider={provider} ids={list.map((model) => model.id)} selected={selected} onChange={onChange} limit={maxPerProvider} />
        )}
        renderItem={(model) => {
          // 供应商内模型名用于紧凑展示，完整 ID 保留在 title 中。
          const leaf = model.id.split("/").slice(1).join("/") || model.id;
          // 能力分：Badge 展示用，决定档位颜色；缺失时回退默认分 60。
          const capabilityScore = model.compositeScore ?? model.score ?? DEFAULT_SORT_VALUE;
          // 排序值：路由优先级候选，供后续排序使用；UI 不直接显示。
          const sortValue = Math.round(resolveSortValue(model));
          return (
            <label key={model.id} className={`flex cursor-pointer items-center gap-2 rounded-lg border px-2 py-1.5 text-[11px] ${selected.includes(model.id) ? "border-brand-500/40 bg-brand-500/5" : "border-border-subtle bg-surface"}`}>
              <input
                type="checkbox"
                className="size-3.5 shrink-0 accent-brand-500"
                checked={selected.includes(model.id)}
                onChange={(event) => onChange(event.target.checked ? [...selected, model.id] : selected.filter((id) => id !== model.id))}
              />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <span className="truncate font-medium text-text-main" title={model.id}>{leaf}</span>
                  {model.authorized ? <span className="shrink-0 rounded bg-brand-500/10 px-1 py-0.5 text-[10px] text-brand-600">{translate("Authorized combo")}</span> : null}
                  <span className="shrink-0 text-[10px] text-text-muted">{translate("Score")}</span>
                  {/* Badge 展示能力分（档位筛选用），点击可编辑；排序值在另一处独立编辑。 */}
                  <ScoreBadge score={Math.round(capabilityScore)} onEdit={onEditScore ? () => onEditScore(model.id, model.provider) : undefined} />
                </span>
                <span className="block truncate text-[10px] text-text-muted" title={model.id}>{model.id}</span>
              </span>
            </label>
          );
        }}
      />
    </div>
  );
}

// 面板主组件。
export default function OptimizerClient() {
  // 聚合数据包含组合、模型、动作、摘要和评估。
  const [data, setData] = useState(null);
  // 当前设置草稿，用户编辑后不会立即写库。
  const [settings, setSettings] = useState(null);
  // 最近一次保存的设置，用于未保存变更检测和还原。
  const [savedSettings, setSavedSettings] = useState(null);
  // 首次加载状态。
  const [loading, setLoading] = useState(true);
  // 当前忙碌操作标识，避免同一操作重复提交。
  const [busy, setBusy] = useState("");
  // 最近一次状态刷新错误，仅在页面内提示。
  const [loadError, setLoadError] = useState("");
  // 当前标签页。
  const [activeTab, setActiveTab] = useState("general");
  // 模型工具子选项卡：tools 展示组合工具，logs 展示生成日志。
  const [labsView, setLabsView] = useState("tools");
  // 按分数生成组合的中文日志，用于排查前置策略与最终入选。
  const [comboLogs, setComboLogs] = useState([]);
  // 评估列表独立勾选的模型。
  const [selectedModels, setSelectedModels] = useState([]);
  // 可达性探针卡片搜索词，便于在大目录中定位模型。
  const [probeQuery, setProbeQuery] = useState("");
  // 全部探测的进度；null 表示未运行。同步分批时使用，后台任务以 evaluationTask 为准。
  const [probeProgress, setProbeProgress] = useState(null);
  // 服务端后台评估任务：{ runId, status, total, done, succeeded, failed, currentModel, pending }。
  const [evaluationTask, setEvaluationTask] = useState(null);
  // 当前正在评估的模型，用于列表行实时高亮。
  const [evaluatingIds, setEvaluatingIds] = useState([]);
  // 全部探测是否跳过已有有效结论的模型，默认跳过以避免重复计费。
  const [skipFreshProbe, setSkipFreshProbe] = useState(true);
  // 探针区域常驻错误：不自动消失，保留错误码、影响模型和重试入口。
  const [probeErrors, setProbeErrors] = useState([]);
  // 分数编辑弹窗状态；null 表示关闭。
  const [scoreEditor, setScoreEditor] = useState(null);
  // 是否显示已禁用模型，便于一键重新启用。
  const [showDisabledProbe, setShowDisabledProbe] = useState(false);
  // 本次会话内刚禁用的模型：立即从列表和批量操作中排除，不等下一次加载。
  const [locallyDisabled, setLocallyDisabled] = useState(() => new Set());
  // 工作台成员数量策略，默认每个供应商代表之外增加两个不同名备用。
  const [memberPolicy, setMemberPolicy] = useState("2");
  // 分数档位：fast 只收 70–79，advanced 只收 80+，auto 收 70+；默认不选中，点选后才生成预览。
  const [scoreTier, setScoreTier] = useState("");
  // 生成目标：新建组合或覆盖更新现有组合。
  const [comboTarget, setComboTarget] = useState("create");
  // 更新目标组合 id。
  const [targetComboId, setTargetComboId] = useState("");
  // 生成标准：每个供应商最多入选的模型数（含代表）。
  const [comboMaxPerProvider, setComboMaxPerProvider] = useState("2");
  // 生成标准：组合总模型数硬上限，避免候选过多导致路由器决策提示膨胀。
  const [comboMaxTotal, setComboMaxTotal] = useState("16");
  // 工作台候选来源：授权组合或手动勾选。
  const [workbenchSource, setWorkbenchSource] = useState("authorized");
  // 工作台独立勾选的模型，不与评估共用。
  const [workbenchModels, setWorkbenchModels] = useState([]);
  // 新组合名称，留空时由后端生成。
  const [comboName, setComboName] = useState("");
  // 用户是否手动编辑过名称；未手动编辑时切换能力会清理旧的自动名称。
  const [nameManuallyEdited, setNameManuallyEdited] = useState(false);
  // 当前组合预览。
  const [preview, setPreview] = useState(null);
  // 生成预览时实际使用的候选范围，创建时复用，避免预览和写入范围不一致。
  const [previewRequest, setPreviewRequest] = useState(null);
  // 预览中每个模型的手动排序值：{ [model]: number }，默认展示评估分或 60，编辑后驱动预览和保存顺序。
  const [previewSortValues, setPreviewSortValues] = useState({});
  // 候选表列头排序：默认按分数升序（好的排前，直觉正序），点击同一列切换升降序。
  const [candidateSort, setCandidateSort] = useState({ key: "score", direction: "asc" });
  // 授权组合搜索词。
  const [comboQuery, setComboQuery] = useState("");
  // 历史日志扫描范围，默认最近 3 个有归档的日志日。
  // 日志时间范围下拉框的当前值：支持小时（1h/2h/4h/8h/12h）和天级（1d/3d/7d/14d）两种口径。
  const [historyRange, setHistoryRange] = useState("3d");
  // 历史扫描结果，仅保存在当前页面会话。
  const [historyReport, setHistoryReport] = useState(null);
  // 已勾选准备加入规则草稿的历史建议 ID。
  const [selectedHistory, setSelectedHistory] = useState([]);
  // 已加入规则草稿的历史建议 ID，避免重复添加。
  const [adoptedHistory, setAdoptedHistory] = useState([]);
  // 已展开高级参数的规则 ID。
  const [expandedRules, setExpandedRules] = useState([]);
  // 新增手动规则弹窗的草稿；null 表示关闭，确认后才写入规则列表。
  const [ruleDraft, setRuleDraft] = useState(null);
  // 相对时间在挂载后取得浏览器时钟，并每分钟刷新一次。
  const [clock, setClock] = useState(null);
  // 分组视图中已展开的供应商卡片 key。
  // 供应商策略卡片默认全部展开；这里只记录用户手动收起的供应商，刷新/保存都不会重置。
  const [collapsedProviders, setCollapsedProviders] = useState([]);
  // 生成策略弹窗：是否打开。
  const [issuesOpen, setIssuesOpen] = useState(false);
  // 生成策略弹窗：加载状态。
  const [issuesLoading, setIssuesLoading] = useState(false);
  // 生成策略弹窗：原始数据（按 provider 分组的 issues 列表）。
  const [issuesPayload, setIssuesPayload] = useState(null);
  // 生成策略弹窗：每个 issue 的勾选和手动调整（Map key 用 provider + issue.index 合成）。
  const [issueSelections, setIssueSelections] = useState({});
  // 适配器默认配置草稿（Labs tab 的 Card B 用，顶层 useState，不能嵌套在 IIFE 里）。
  const [capAdapterDraft, setCapAdapterDraft] = useState({});
  // 供应商配额总数映射：{ [provider]: number }，进入模型工具页时按需加载。
  const [quotaTotals, setQuotaTotals] = useState(null);
  // 需要确认的是，前面是否已经 return 过？——React hooks 顺序必须稳定，不能在任何条件 return 之后加新 hooks。
  // 语言切换触发器：setLocaleTick 在 onLocaleChange 回调里被调用，强制组件 re-render。
  // 使用解构空值占位（[, setter]）是官网模块的一致模式，避免 ESLint 报"声明未使用"。
  const [, setLocaleTick] = useState(0);
  // 请求序号用于忽略过期的并发刷新响应。
  // 外部日志导入表单状态。
  const [logImportOpen, setLogImportOpen] = useState(false);
  const [logImportPath, setLogImportPath] = useState("");
  const [logImportContent, setLogImportContent] = useState("");
  const [logImportBusy, setLogImportBusy] = useState(false);
  const loadSequence = useRef(0);
  // 只读 load() 的卸载取消控制器；评估请求本身不使用 AbortController。
  const loadAbortRef = useRef(null);
  // 防止异步轮询在组件卸载后继续 setState。
  const mountedRef = useRef(true);
  // 已从 runtime 恢复过的评估 runId，避免每次 load 都重置用户当前页签。
  const restoredEvaluationRunRef = useRef(null);
  // 统一确认弹窗状态：{ title, message, confirmText, variant, resolve }。
  const [confirmDialog, setConfirmDialog] = useState(null);
  // 获取全局通知方法，store action 本身保持稳定。
  const addNotification = useNotificationStore((state) => state.addNotification);

  // 统一发出全局通知。
  const notify = useCallback((type, message, title) => {
    addNotification({ type, message, title });
  }, [addNotification]);

  // 统一请求 JSON，并保留后端错误信息。
  const request = useCallback(async (url, options = {}) => {
    const response = await fetch(url, {
      cache: "no-store",
      ...options,
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw Object.assign(new Error(localizeServerMessage(payload.error) || `${translate("Request failed")} (${response.status})`), {
        payload,
        status: response.status,
      });
    }
    return payload;
  }, []);

  // 统一确认弹窗：返回 Promise<boolean>，替代浏览器原生 confirm。
  const askConfirm = useCallback((options) => new Promise((resolve) => {
    setConfirmDialog({ variant: "primary", confirmText: translate("Confirm"), ...options, resolve });
  }), []);

  // 关闭确认弹窗并回传用户选择。
  const settleConfirm = useCallback((value) => {
    setConfirmDialog((current) => {
      current?.resolve?.(value);
      return null;
    });
  }, []);

  // 调用导入端点把文件或粘贴文本追加到 consoleLogBuffer。
  const importLogs = useCallback(() => {
    if (!logImportPath && !logImportContent.trim()) {
      notify("error", translate("Enter a file path or paste log text"));
      return;
    }
    setLogImportBusy(true);
    const body = {};
    if (logImportPath.trim()) body.path = logImportPath.trim();
    if (logImportContent.trim()) body.content = logImportContent;
    request("/api/optimizer/logs/import", { method: "POST", body: JSON.stringify(body) })
      .then((payload) => {
        notify("success", `${translate("Imported")} ${payload.imported} ${translate("log entries")} (${translate("Source")}: ${payload.source})`);
        setLogImportPath("");
        setLogImportContent("");
        setLogImportOpen(false);
      })
      .catch((error) => notify("error", error.message, translate("Log import failed")))
      .finally(() => setLogImportBusy(false));
  }, [logImportPath, logImportContent, notify, request]);

  // 加载聚合状态；默认不弹错误，避免后台轮询打扰用户。
  const load = useCallback((options = {}) => {
    // 生成当前请求序号。
    const sequence = loadSequence.current + 1;
    loadSequence.current = sequence;
    // 只读请求可取消：新的 load 会终止上一次未完成的请求，卸载时也会终止。
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    return request("/api/optimizer", { signal: controller.signal })
      .then((payload) => {
        // 旧请求返回时直接丢弃，避免覆盖较新的状态。
        if (sequence !== loadSequence.current) return payload;
        setData(payload);
        setLoadError("");
        // 设置只在首次加载时填入；后续动作刷新不能覆盖用户正在编辑的草稿。
        // 服务端历史脏数据可能有重复规则 id，进入草稿前统一修正，避免 React key 冲突。
        const normalizedPayloadSettings = payload.settings
          ? { ...payload.settings, rules: ensureUniqueRuleIds(payload.settings.rules) }
          : payload.settings;
        setSettings((current) => current ?? normalizedPayloadSettings);
        setSavedSettings((current) => current ?? normalizedPayloadSettings);
        return payload;
      })
      .catch((error) => {
        // 卸载或更新请求导致的取消不是错误。
        if (error?.name === "AbortError") return null;
        // 只展示最后一次刷新的错误。
        if (sequence === loadSequence.current) setLoadError(error.message);
        if (!options.silent) notify("error", error.message, translate("Refresh failed"));
        return null;
      })
      .finally(() => {
        // 只有仍指向自己的控制器才清空，避免误清后续请求。
        if (loadAbortRef.current === controller) loadAbortRef.current = null;
      });
  }, [notify, request]);

  // 卸载时取消只读请求；评估任务在服务端，绝不能被这里取消。
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadAbortRef.current?.abort();
    };
  }, []);

  // 首次加载面板数据；开发模式 StrictEffect 重放时只让最后一次加载结束占位。
  useEffect(() => {
    let active = true;
    load({ silent: true }).finally(() => {
      if (active) setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [load]);

  // 挂载后异步初始化时钟，并每分钟更新相对时间。
  useEffect(() => {
    // 延迟到 effect 之外的回调更新，避免同步级联渲染。
    const initialTimer = window.setTimeout(() => setClock(Date.now()), 0);
    const timer = window.setInterval(() => setClock(Date.now()), 60000);
    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(timer);
    };
  }, []);

  // 是否存在未保存的设置变更。
  const dirty = useMemo(
    () => !!settings && !!savedSettings && JSON.stringify(settings) !== JSON.stringify(savedSettings),
    [settings, savedSettings],
  );

  // 保存全部优化器设置。
  const saveSettings = () => {
    // 防止重复提交。
    if (busy === "save") return;
    // 记录本次提交的快照，用于识别请求期间是否又产生了新编辑。
    const submittedSettings = settings;
    setBusy("save");
    request("/api/optimizer", { method: "PATCH", body: JSON.stringify({ autoOptimizer: submittedSettings }) })
      .then((payload) => {
        // 基线始终更新为服务端已保存配置。
        setSavedSettings(payload.settings);
        // 请求期间若继续编辑，保留较新的草稿；否则用规范化后的服务端设置替换。
        setSettings((current) => JSON.stringify(current) === JSON.stringify(submittedSettings) ? payload.settings : current);
        // 授权范围可能已变化，只作废旧预览，不清空用户可能正在编辑的名称。
        setPreview(null);
        setPreviewRequest(null);
        notify("success", translate("Optimizer settings saved and applied"), translate("Saved"));
        return load({ silent: true });
      })
      .catch((error) => notify("error", error.message, translate("Save failed")))
      .finally(() => setBusy(""));
  };

  // 放弃当前草稿并还原到最近一次保存的设置。
  const discardChanges = () => {
    if (!savedSettings) return;
    setSettings(savedSettings);
    notify("info", translate("Unsaved changes reverted"));
  };

  // 修改单个设置字段。
  const updateSetting = (key, value) => {
    setSettings((current) => ({ ...current, [key]: value }));
  };

  // 修改分析模型配置（主模型 / fallback 顺序 / 超时）。
  const updateAnalysisModel = (patch) => {
    setSettings((current) => {
      // 读取当前分析模型配置，缺失时按默认结构初始化。
      const currentModel = current.analysisModel && typeof current.analysisModel === "object" ? current.analysisModel : { model: "", fallbackOrder: [], timeoutMs: 0 };
      // 合并补丁并返回新设置对象。
      return { ...current, analysisModel: { ...currentModel, ...patch } };
    });
  };

  // 修改单条规则的部分字段。
  const updateRule = (id, patch) => {
    const rules = (settings.rules || []).map((rule) => {
      if (rule.id !== id) return rule;
      const next = { ...rule, ...patch };
      // 限流窗口在“启用规则”或“修改时长”时重新计时，避免旧窗口已过期导致规则看似无效。
      if (next.action === "rateLimit" && (patch.enabled === true || Object.prototype.hasOwnProperty.call(patch, "cooldownSeconds"))) {
        next.cooldownStartedAt = new Date().toISOString();
      }
      // 从其他动作切换到限流时补齐窗口字段，0 表示跟随实时信号。
      if (patch.action === "rateLimit") {
        next.cooldownSeconds = Object.prototype.hasOwnProperty.call(patch, "cooldownSeconds") ? next.cooldownSeconds : (Number(rule.cooldownSeconds) || 0);
        next.cooldownStartedAt = new Date().toISOString();
      }
      return next;
    });
    updateSetting("rules", rules);
  };

  // 打开新增规则弹窗；确认前不写入草稿，避免误点后留下空规则。
  const addRule = () => {
    const rules = settings.rules || [];
    setRuleDraft({
      name: `${translate("Custom rule")} ${rules.length + 1}`,
      provider: "",
      action: "prefer",
      weight: 20,
      // 0 表示跟随供应商实时限流信号自动计算窗口。
      cooldownSeconds: 0,
    });
  };

  // 确认新增：供应商必选，空 provider 的规则不会匹配任何模型。
  const confirmAddRule = () => {
    if (!ruleDraft?.provider) return;
    const rules = settings.rules || [];
    const action = ruleDraft.action;
    updateSetting("rules", [
      ...rules,
      {
        id: createRuleId("manual"),
        name: ruleDraft.name.trim() || `${translate("Custom rule")} ${rules.length + 1}`,
        enabled: true,
        action,
        provider: ruleDraft.provider,
        capabilities: [],
        // 非 prefer/avoid 不使用权重，落库为 0，避免再出现无意义的“强度 50”。
        weight: actionUsesWeight(action) ? Math.max(0, Math.min(100, Number(ruleDraft.weight) || 0)) : 0,
        // 限流时长：0 表示跟随实时信号；手动值从当前时间开始计时，到期自动恢复。
        cooldownSeconds: actionUsesCooldown(action) ? Math.max(0, Math.min(2592000, Number(ruleDraft.cooldownSeconds) || 0)) : 0,
        cooldownStartedAt: actionUsesCooldown(action) ? new Date().toISOString() : null,
        priority: 100,
        source: "manual",
        reason: "",
      },
    ]);
    setRuleDraft(null);
  };

  // 打开"生成策略"弹窗：调用 /api/optimizer/issues 合并历史和实时限流。
  const openIssuesModal = () => {
    setIssuesOpen(true);
    setIssuesLoading(true);
    setIssuesPayload(null);
    setIssueSelections({});
    request("/api/optimizer/issues", { method: "POST", body: JSON.stringify(historyRangeToBody(historyRange)) })
      .then((payload) => {
        setIssuesPayload(payload);
        // 初始化选择：默认勾选所有有 defaultAction 的 issue，动作用建议值。
        const init = {};
        (payload.providers || []).forEach((providerGroup) => {
          (providerGroup.issues || []).forEach((issue, index) => {
            const key = `${providerGroup.provider}|${index}`;
            if (issue.defaultAction && issue.defaultAction !== "observe") {
              init[key] = {
                selected: true,
                action: issue.defaultAction,
                weight: issue.defaultWeight,
                priority: issue.defaultPriority,
                // 限流建议直接带上按实时信号估算出的时长，并允许用户修改。
                cooldownSeconds: Number(issue.defaultCooldownSeconds) || 0,
              };
            }
          });
        });
        setIssueSelections(init);
      })
      .catch((error) => notify("error", error.message, translate("Policy generation failed")))
      .finally(() => setIssuesLoading(false));
  };

  // 切换单个 issue 的勾选状态。
  const toggleIssue = (provider, index, patch) => {
    const key = `${provider}|${index}`;
    setIssueSelections((current) => ({
      ...current,
      [key]: {
        ...(current[key] || { selected: false, action: "avoid", weight: 30, priority: 100 }),
        ...patch,
      },
    }));
  };

  // 把弹窗里勾选的问题转换成 provider 级规则，合并进当前设置草稿。
  const confirmIssues = () => {
    if (!issuesPayload?.providers?.length) {
      setIssuesOpen(false);
      return;
    }
    const newRules = [];
    issuesPayload.providers.forEach((providerGroup) => {
      providerGroup.issues.forEach((issue, index) => {
        const key = `${providerGroup.provider}|${index}`;
        const selection = issueSelections[key];
        if (!selection?.selected) return;
        newRules.push({
          id: createRuleId("issue"),
          // 名称使用稳定的英文模板，供应商部分用友好显示名，展示时再按当前语言转换。
          name: `${RULE_ACTIONS[selection.action]?.label || selection.action} · ${providerDisplayName(providerGroup.provider)}`,
          enabled: true,
          action: selection.action,
          provider: providerGroup.provider,
          capabilities: [],
          // 只有 prefer/avoid 的权重参与排序；限流等非权重动作不再保存无效权重。
          weight: actionUsesWeight(selection.action) ? (selection.weight ?? 30) : 0,
          // 限流动作按估算时长开启窗口，到期自动恢复；其他动作不保存时长。
          cooldownSeconds: actionUsesCooldown(selection.action) ? Math.max(0, Math.min(2592000, Number(selection.cooldownSeconds) || 0)) : 0,
          cooldownStartedAt: actionUsesCooldown(selection.action) ? new Date().toISOString() : null,
          priority: selection.priority ?? 100,
          source: "history",
          reason: issue.title,
          evidence: {
            summary: issue.summary,
            metrics: issue.metrics,
            lastSeen: issue.lastSeen,
          },
        });
      });
    });
    if (!newRules.length) {
      notify("info", translate("No issues were selected; closed"));
      setIssuesOpen(false);
      return;
    }
    // 同一供应商只保留一条策略：生成结果替换该供应商的旧草稿，其他供应商不受影响。
    const generatedProviders = new Set(newRules.map((rule) => rule.provider));
    const keptRules = (settings.rules || []).filter((rule) => !generatedProviders.has(rule.provider));
    updateSetting("rules", [...keptRules, ...newRules]);
    notify("success", `${translate("Generated")} ${newRules.length} ${translate("provider policies; they take effect after saving")}`, translate("Policies generated"));
    setIssuesOpen(false);
  };

  // 将 AI 建议加入可编辑规则草稿，不直接写组合或持久化；从 suggestion.model 提取纯 provider。
  const suggestionToRule = (suggestion) => {
    // 暂停映射为首选排除，重排映射为有限优先，观察建议保持仅记录不参与排序。
    const action = suggestion.type === "pause_model" ? "exclude" : suggestion.type === "reorder_model" ? "prefer" : "observe";
    const rules = settings.rules || [];
    // 从 "openai/gpt-4o" 提取 "openai"；没有 "/" 时整体作为 provider。
    const modelKey = suggestion.model || "";
    const slashIndex = modelKey.indexOf("/");
    const provider = slashIndex >= 0 ? modelKey.slice(0, slashIndex).toLowerCase() : modelKey.toLowerCase();
    // 追加一条带来源和原因的声明式规则。
    updateSetting("rules", [
      ...rules,
      {
        id: createRuleId("ai"),
        name: `AI · ${suggestion.type} · ${suggestion.model}`,
        enabled: false,
        action,
        provider,
        capabilities: suggestion.capability ? [suggestion.capability] : [],
        weight: 30,
        priority: 100,
        source: suggestion.source || "ai",
        reason: suggestion.reason || "",
      },
    ]);
    notify("info", translate("Suggestion added to the rule draft and disabled by default; adjust it and click Save Settings to apply"), translate("Draft added"));
  };

  // 扫描历史归档日志，只生成建议，不清理日志也不写运行记录。
  const scanHistory = () => {
    setBusy("history-scan");
    request("/api/optimizer/history", { method: "POST", body: JSON.stringify(historyRangeToBody(historyRange)) })
      .then((payload) => {
        setHistoryReport(payload);
        // 默认勾选近期有明确异常的降权建议，观察项由用户自行选择。
        setSelectedHistory(payload.recommendations?.filter((item) => item.defaultSelected).map((item) => item.id) || []);
        setAdoptedHistory([]);
        notify("success", `${translate("Generated")} ${payload.recommendations?.length || 0} ${translate("adjustable suggestions; scanning does not clear logs or change routing")}`, translate("History analysis complete"));
      })
      .catch((error) => notify("error", error.message, translate("History analysis failed")))
      .finally(() => setBusy(""));
  };

  // 将选中的历史建议一次性加入规则草稿。
  const adoptHistory = () => {
    if (!historyReport || !selectedHistory.length) return;
    // 找出本次勾选且尚未加入的建议。
    const items = historyReport.recommendations.filter((item) => selectedHistory.includes(item.id) && !adoptedHistory.includes(item.id));
    if (!items.length) {
      notify("info", translate("The selected suggestions are already in the rule draft; adjust them in the list below"));
      return;
    }
    // 为每条建议生成独立规则 ID，其余字段完整保留。
    const additions = items.map((item) => ({ ...item.rule, id: createRuleId("history") }));
    updateSetting("rules", [...(settings.rules || []), ...additions]);
    // 记录已采纳项并取消勾选，防止重复加入。
    setAdoptedHistory((current) => [...current, ...items.map((item) => item.id)]);
    setSelectedHistory([]);
    notify("info", `${translate("Added")} ${items.length} ${translate("disabled drafts; adjust the action, strength and scope, then click Save Settings at the bottom")}`, translate("Confirm and save"));
  };

  // 将扫描建议涉及的组合加入授权草稿，仍需用户点击保存后生效。
  const authorizeHistoryCombos = () => {
    if (!historyReport) return;
    // 汇总全部建议涉及的组合，避免只授权当前勾选项造成误解。
    const names = historyReport.recommendations.flatMap((item) => item.comboNames || []);
    updateSetting("comboNames", [...new Set([...(settings.comboNames || []), ...names])]);
    notify("info", translate("Related combos were added to the authorization draft; check the general settings and click Save Settings"));
  };

  // 立即分析日志；显式申请应用运行时策略，使总开关关闭时手动分析仍可生成活动动作。
  const analyze = async () => {
    const confirmed = await askConfirm({
      title: translate("Analyze now"),
      message: translate("Analyze the current console buffer? After the summary is saved, the analyzed live logs are cleared (date archives are kept). Executable suggestions also create temporary runtime policies. Continue?"),
      confirmText: translate("Analyze now"),
    });
    if (!confirmed) return;
    setBusy("analyze");
    request("/api/optimizer/analyze", { method: "POST", body: JSON.stringify({ force: true, apply: true }) })
      .then((payload) => {
        // 统计逐项执行失败，确保部分成功不会只显示一个模糊的警告色。
        const failed = describeFailedActions(payload.actionResults?.results);
        // 没有建议时必须把具体原因告诉用户，而不是只显示“摘要已生成”。
        const noSuggestion = payload.run?.stats?.diagnostics?.noSuggestionReason;
        const reasonText = noSuggestion ? `; ${translate("No suggestions:")} ${translate(NO_SUGGESTION_REASONS[noSuggestion] || noSuggestion)}` : "";
        const runIdText = payload.run?.id ? ` (${translate("Run ID:")} ${payload.run.id})` : "";
        const text = `${translate("Analysis complete")}: ${localizeServerMessage(payload.run?.summary) || translate("Summary generated")}; ${translate("Runtime policies")} ${payload.actionResults?.applied ?? 0} ${translate("applied")}${failed.count ? `; ${translate("Not applied")} ${failed.count} ${translate("items:")} ${failed.details}` : ""}${reasonText}${runIdText}`;
        notify(failed.count ? "warning" : "success", text, failed.count ? translate("Analysis complete, some policies were not applied") : translate("Analysis complete"));
        return load({ silent: true });
      })
      .catch((error) => notify("error", error.message, translate("Analysis failed")))
      .finally(() => setBusy(""));
  };

  // 执行动作的提前恢复或撤销。
  const actionRequest = async (id, mode) => {
    // 撤销需要确认；提前恢复不弹确认，避免误触阻断正常恢复。
    if (mode === "undo") {
      const confirmed = await askConfirm({
        title: translate("Undo"),
        message: translate("Undo this runtime policy? Combo members and manual disables are not modified."),
        confirmText: translate("Undo"),
        variant: "danger",
      });
      if (!confirmed) return;
    }
    setBusy(`action-${id}-${mode}`);
    request(`/api/optimizer/actions/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ mode }) })
      .then(() => {
        notify("success", mode === "release" ? translate("Restored early; only later requests are affected and combo configuration is unchanged") : translate("Runtime policy undone; combo configuration was not modified"));
        return load({ silent: true });
      })
      .catch((error) => notify("error", error.message, translate("Operation failed")))
      .finally(() => setBusy(""));
  };

  // 删除单条摘要。
  const deleteRun = async (id) => {
    const confirmed = await askConfirm({
      title: translate("Delete summary"),
      message: translate("Delete this summary? Executed actions and audit records are kept."),
      confirmText: translate("Delete summary"),
      variant: "danger",
    });
    if (!confirmed) return;
    request(`/api/optimizer/runs/${encodeURIComponent(id)}`, { method: "DELETE" })
      .then(() => load({ silent: true }))
      .catch((error) => notify("error", error.message, translate("Delete failed")));
  };

  // 清空全部摘要。
  const clearRuns = async () => {
    const confirmed = await askConfirm({
      title: translate("Clear run summaries"),
      message: translate("Clear all run summaries? Active actions and assessment records are not deleted."),
      confirmText: translate("Clear run summaries"),
      variant: "danger",
    });
    if (!confirmed) return;
    request("/api/optimizer/runs", { method: "DELETE" })
      .then(() => {
        notify("success", translate("Run summaries cleared"));
        return load({ silent: true });
      })
      .catch((error) => notify("error", error.message, translate("Clear failed")));
  };

  // 一键清空全部供应商策略：只清草稿，点保存后才生效，与删除单条规则的口径一致。
  const clearAllRules = async () => {
    const count = (settings.rules || []).length;
    if (!count) return;
    const confirmed = await askConfirm({
      title: `${translate("Clear all provider policies")} (${count})`,
      message: translate("Clear all provider policies? This clears the draft only; changes take effect after saving."),
      confirmText: translate("Clear all"),
      variant: "danger",
    });
    if (!confirmed) return;
    updateSetting("rules", []);
    notify("success", translate("Provider policies cleared"));
  };

  // 同步分批评估：服务端单次最多 200 个模型，超过时按批提交并展示总进度，避免静默截断。
  const runSyncEvaluation = async (models, { busyKey, errorCode }) => {
    const batches = splitEvaluationBatches(models);
    let done = 0;
    let skipped = 0;
    let failedBatches = 0;
    const failedModels = new Set();
    setBusy(busyKey);
    setProbeProgress(batches.length > 1 ? { done: 0, total: models.length } : null);
    try {
      for (const batch of batches) {
        // 按批高亮正在评估的模型，批大小最多 200。
        setEvaluatingIds(batch);
        try {
          // 显式传 maxModels，避免服务端默认 12 个上限把剩余模型静默跳过。
          const payload = await request("/api/optimizer/evaluate", {
            method: "POST",
            body: JSON.stringify({ models: batch, maxModels: batch.length }),
          });
          skipped += Array.isArray(payload.skipped) ? payload.skipped.length : 0;
          for (const result of payload.results || []) {
            if (result?.capability === "text" && result.status && result.status !== "pass") failedModels.add(result.model);
          }
        } catch (error) {
          // 单批失败不阻断后续批次，错误进入常驻错误条。
          failedBatches += 1;
          addProbeError({ code: errorCode, message: error.message, models: batch });
        }
        done += batch.length;
        setProbeProgress({ done, total: models.length });
      }
      await load({ silent: true });
      const summary = `${translate("Evaluation complete")}: ${translateTemplate("Probed {probed}, skipped {skipped}, failed {failed}", { probed: done, skipped, failed: failedModels.size })}${failedBatches ? `, ${translate("failed batches")}: ${failedBatches}` : ""}`;
      notify(failedModels.size || failedBatches ? "warning" : "success", summary);
    } finally {
      setBusy("");
      setProbeProgress(null);
      setEvaluatingIds([]);
    }
  };

  // 启动模型评估。
  const evaluate = async () => {
    // 禁用或不在当前可路由目录中的模型不能发起计费探针；服务端还会再次校验。
    const enabledIds = new Set((data?.models || []).filter((model) => !model.disabled && !locallyDisabled.has(model.id)).map((model) => model.id));
    const runnableModels = selectedModels.filter((id) => enabledIds.has(id));
    if (!runnableModels.length) {
      notify("error", translate("Select at least one enabled model first"), translate("Cannot start the evaluation"));
      return;
    }
    // 探针区域不再提供全量评估开关；每个勾选的供应商模型都直接评估自身可达性。
    const confirmed = await askConfirm({
      title: translate("Evaluate selected models"),
      message: `${translate("Will test")} ${runnableModels.length} ${translate("models; each runs one lightweight text request and consumes real model usage. Continue?")}`,
      confirmText: translate("Evaluate selected models"),
    });
    if (!confirmed) return;
    await runSyncEvaluation(runnableModels, { busyKey: "evaluate", errorCode: "evaluate_failed" });
  };

  // 全部探测：启动服务端后台任务并立即返回 runId；页面切换/刷新不中断，进度从运行记录恢复。
  const evaluateAll = async () => {
    // 只探测当前可路由且未手动禁用的模型。
    const enabledModels = (data?.models || []).filter((model) => !model.disabled && !locallyDisabled.has(model.id));
    // 保留每个模型的供应商，用于后续按供应商交错探测顺序。
    const enabledIds = enabledModels.map((model) => model.id);
    if (!enabledIds.length) {
      notify("error", translate("Select at least one enabled model first"), translate("Cannot start the evaluation"));
      return;
    }
    // 已评估判定：同一模型最近一次 text 探针有明确结论，且评估时间在 24 小时内。
    const latestByModel = latestTextAssessments(data?.assessments);
    const isFresh = (modelId) => {
      const assessment = latestByModel.get(modelId);
      if (!assessment) return false;
      const status = String(assessment.status || "").toLowerCase();
      if (!PROBE_DECISIVE_STATUSES.has(status)) return false;
      const assessedAt = Date.parse(assessment.assessedAt || 0);
      return Number.isFinite(assessedAt) && Date.now() - assessedAt <= PROBE_FRESH_TTL_MS;
    };
    // 默认跳过已有有效结论的模型；取消勾选后全部重测。
    const pendingIds = skipFreshProbe ? enabledIds.filter((modelId) => !isFresh(modelId)) : enabledIds;
    // 按供应商轮询交错，避免同一供应商的模型集中在同一批里触发限流。
    const providerById = new Map(enabledModels.map((model) => [model.id, model.provider]));
    const targets = interleaveModelsByProvider(pendingIds, providerById);
    // 跳过的数量在确认前就展示，避免用户误解为漏测。
    const skippedByFresh = enabledIds.length - targets.length;
    if (!targets.length) {
      notify("info", translateTemplate("All {count} models already have a reachability result within 24 hours; uncheck \"Skip already-evaluated\" to re-test", { count: enabledIds.length }));
      return;
    }
    const confirmed = await askConfirm({
      title: translate("Probe all models"),
      message: `${translate("Will test")} ${targets.length} ${translate("models; each runs one lightweight text request and consumes real model usage. Continue?")}${skippedByFresh ? ` (${translateTemplate("Skipped {count} already-evaluated", { count: skippedByFresh })})` : ""}`,
      confirmText: translate("Probe all models"),
    });
    if (!confirmed) return;
    setBusy("evaluate-all");
    setProbeProgress({ done: 0, total: targets.length });
    setEvaluationTask({ runId: null, status: "starting", total: targets.length, done: 0, succeeded: 0, failed: 0, currentModel: null, pending: targets });
    try {
      const concurrency = Math.max(1, Math.min(4, Number(settings?.probeConcurrency) || 2));
      // background 模式立即返回 runId，服务端继续跑；这里绝不给请求加 AbortController。
      const payload = await request("/api/optimizer/evaluate", {
        method: "POST",
        body: JSON.stringify({ models: targets, background: true, maxModels: targets.length, concurrency, retries: 1 }),
      });
      const task = evaluationTaskFromRun(payload.run) || {};
      setEvaluationTask({
        ...task,
        runId: payload.runId,
        status: "running",
        total: payload.total ?? targets.length,
        done: task.done || 0,
        succeeded: task.succeeded || 0,
        failed: task.failed || 0,
        currentModel: null,
        pending: targets,
      });
      setProbeProgress({ done: task.done || 0, total: payload.total ?? targets.length });
      notify("info", translate("Evaluation task started"), translate("Probe all models"));
    } catch (error) {
      setBusy("");
      setProbeProgress(null);
      setEvaluationTask(null);
      addProbeError({ code: "evaluate_all_failed", message: error.message, models: targets });
    }
  };

  // 取消后台评估：服务端在当前模型结束后停止，已完成结果保留，剩余模型可继续。
  const cancelEvaluationTask = async () => {
    const runId = evaluationTask?.runId;
    if (!runId) return;
    try {
      await request(`/api/optimizer/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" });
      notify("info", translate("Cancelling after the current batch…"));
    } catch (error) {
      addProbeError({ code: "cancel_failed", message: error.message, models: [] });
    }
  };

  // 继续一条中断/未完成的评估运行，只重跑服务端记录的 pending 模型。
  const resumeEvaluationRun = async (run) => {
    if (!run?.id || busy) return;
    setBusy("evaluate-all");
    try {
      const payload = await request(`/api/optimizer/runs/${encodeURIComponent(run.id)}/resume`, { method: "POST" });
      const task = evaluationTaskFromRun(payload.run) || {};
      const total = payload.total ?? task.total ?? 0;
      setEvaluationTask({
        ...task,
        runId: payload.runId,
        status: "running",
        total,
        done: task.done || 0,
        succeeded: task.succeeded || 0,
        failed: task.failed || 0,
        currentModel: null,
      });
      setProbeProgress({ done: task.done || 0, total });
      // 继续后自动回到模型工具页，避免用户以为任务丢了。
      setActiveTab("labs");
      notify("info", translate("Evaluation task started"), translate("Continue unfinished models"));
    } catch (error) {
      setBusy("");
      addProbeError({ code: "resume_failed", message: error.message, models: Array.isArray(run.stats?.pending) ? run.stats.pending : [] });
    }
  };

  // 记录一条常驻探针错误；同码同模型集合的错误合并时间而不是无限堆积。
  const addProbeError = useCallback((entry) => {
    setProbeErrors((current) => {
      const signature = `${entry.code}|${(entry.models || []).join(",")}`;
      const next = current.filter((item) => `${item.code}|${(item.models || []).join(",")}` !== signature);
      return [{ id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, at: new Date().toISOString(), ...entry }, ...next].slice(0, 20);
    });
  }, []);

  // 用户手动关闭错误条；错误不会自动消失。
  const removeProbeError = (id) => setProbeErrors((current) => current.filter((entry) => entry.id !== id));

  // 对错误条里受影响的模型重试一次；成功后移除该错误，失败则更新原因。
  const retryProbeTargets = async (entry) => {
    if (busy || !entry?.models?.length) return;
    const concurrency = Math.max(1, Math.min(4, Number(settings?.probeConcurrency) || 2));
    setBusy("probe-retry");
    try {
      const payload = await request("/api/optimizer/evaluate", {
        method: "POST",
        body: JSON.stringify({ models: entry.models, maxModels: entry.models.length, concurrency, retries: 1 }),
      });
      // 再次触发熔断时保留错误条并更新说明，不静默吞掉。
      if (payload.stoppedReason) {
        setProbeErrors((current) => current.map((item) => item.id === entry.id ? { ...item, code: payload.stoppedReason, message: translate("The provider is still rate limiting; later requests are cooled down"), at: new Date().toISOString() } : item));
      } else {
        removeProbeError(entry.id);
      }
      await load({ silent: true });
    } catch (error) {
      setProbeErrors((current) => current.map((item) => item.id === entry.id ? { ...item, message: error.message, at: new Date().toISOString() } : item));
    } finally {
      setBusy("");
    }
  };

  // 打开分数编辑弹窗，初始值取当前生效分数（手动 > 评估 > 默认）。
  const openScoreEditor = (modelId, provider = "") => {
    const scores = capabilityScoresFor(modelId, provider);
    setScoreEditor({
      modelId,
      provider,
      composite: scores.composite ?? "",
      vision: scores.vision ?? "",
      audio: scores.audio ?? "",
      error: "",
    });
  };

  // 持久化手动评分；空对象表示删除覆盖并回到默认评分表。
  const persistModelScores = async (nextScores, successMessage) => {
    setBusy("score");
    try {
      const payload = await request("/api/optimizer", { method: "PATCH", body: JSON.stringify({ autoOptimizer: { ...settings, modelScores: nextScores } }) });
      setSettings(payload.settings);
      setSavedSettings(payload.settings);
      setScoreEditor(null);
      notify("success", successMessage);
      await load({ silent: true });
    } catch (error) {
      // 保存失败留在弹窗内展示，不关闭用户正在编辑的分数。
      setScoreEditor((current) => current ? { ...current, error: error.message } : current);
    } finally {
      setBusy("");
    }
  };

  // 保存三类分数；留空表示不覆盖该维度。
  const saveScoreEditor = () => {
    if (!scoreEditor) return;
    const values = {};
    for (const key of ["composite", "vision", "audio"]) {
      const raw = scoreEditor[key];
      if (raw === "" || raw === null || raw === undefined) continue;
      const numeric = Number(raw);
      if (!Number.isFinite(numeric)) continue;
      values[key] = Math.max(0, Math.min(100, Math.round(numeric)));
    }
    const nextScores = { ...(settings?.modelScores || {}) };
    if (Object.keys(values).length) nextScores[scoreEditor.modelId] = values;
    else delete nextScores[scoreEditor.modelId];
    persistModelScores(nextScores, translate("Model scores saved"));
  };

  // 重置该模型的手动评分，回到评估记录/默认评分表的口径。
  const resetModelScore = () => {
    if (!scoreEditor) return;
    const nextScores = { ...(settings?.modelScores || {}) };
    delete nextScores[scoreEditor.modelId];
    persistModelScores(nextScores, translate("Model scores reset to defaults"));
  };

  // 一键禁用/启用单个模型并持久化；禁用的模型不参与探针、组合生成和建议。
  const toggleModelDisabled = async (model) => {
    // 读取供应商别名和供应商内模型名，兼容完整 ID 和目录字段。
    const providerAlias = model.provider || model.id.split("/")[0];
    const leafName = model.leafName || model.id.split("/").slice(1).join("/") || model.id;
    // 已禁用的模型启用，其余禁用。
    const shouldEnable = Boolean(model.disabled) && !model.notRoutable;
    try {
      if (shouldEnable) {
        await request(`/api/models/disabled?providerAlias=${encodeURIComponent(providerAlias)}&id=${encodeURIComponent(leafName)}`, { method: "DELETE" });
      } else {
        await request("/api/models/disabled", { method: "POST", body: JSON.stringify({ providerAlias, ids: [leafName] }) });
      }
      // 禁用后立即在本地标记，列表和批量操作马上排除；启用后解除本地标记。
      setLocallyDisabled((current) => {
        const next = new Set(current);
        if (shouldEnable) next.delete(model.id);
        else next.add(model.id);
        return next;
      });
      // 禁用后从探针勾选中移除，避免下次误提交。
      if (!shouldEnable) setSelectedModels((current) => current.filter((id) => id !== model.id));
      notify("success", shouldEnable ? translate("Model enabled") : translate("Model disabled"));
      await load({ silent: true });
    } catch (error) {
      notify("error", error.message, translate("Operation failed"));
    }
  };

  // 构造工作台候选范围；返回 null 表示尚未选择有效范围。
  const buildWorkbenchRequest = () => {
    if (workbenchSource === "selected") {
      if (!workbenchModels.length) {
        notify("error", translate("Select at least one candidate model first"), translate("Cannot generate the preview"));
        return null;
      }
      return { models: workbenchModels };
    }
    const names = savedSettings?.comboNames || [];
    if (!names.length) {
      // 更新已有组合时允许直接用该组合现有成员重新生成，避免“未授权任何组合”把更新误判为不可用。
      if (comboTarget === "update" && targetCombo?.models?.length) return { models: targetCombo.models };
      notify("error", translate("Authorize at least one combo in the general settings, or switch to manual model selection"), translate("No candidate scope available"));
      return null;
    }
    // 将授权组合展开为成员列表，确保预览和创建使用同一份明确白名单。
    const nameSet = new Set(names);
    const models = [...new Set(combos.filter((combo) => nameSet.has(combo.name)).flatMap((combo) => combo.models || []))];
    if (!models.length) {
      // 更新目标自身有成员时仍可基于它重新评分和覆盖。
      if (comboTarget === "update" && targetCombo?.models?.length) return { models: targetCombo.models };
      notify("error", translate("Authorized combos have no model members yet; adjust a combo or switch to manual selection"), translate("No candidate models available"));
      return null;
    }
    // 更新已有组合时把目标成员并入候选范围，保证覆盖操作不会因为目标未授权而缺少模型。
    if (comboTarget === "update" && targetCombo?.models?.length) {
      return { models: [...new Set([...models, ...targetCombo.models])] };
    }
    return { models };
  };

  // 清空过期预览，防止用户在修改条件后误创建旧结果。
  const clearPreview = () => {
    setPreview(null);
    setPreviewRequest(null);
    // 手动排序值随预览一起清空，重新生成后回到各模型的默认排序值。
    setPreviewSortValues({});
    // 未手动编辑的名称由后端按能力生成，条件变化后一并清理。
    if (!nameManuallyEdited) setComboName("");
  };

  // 整体替换预览名单；单个勾选和供应商级三态全选共用同一套摘要重算。
  const updatePreviewModels = (resolveNext) => {
    setPreview((current) => {
      // 没有预览时不做任何修改。
      if (!current) return current;
      // 去重后作为新的创建名单。
      const models = [...new Set(resolveNext(current.models || []))];
      // 按新名单同步每条原因的选中状态，控制复选框和样式。
      const selectedSet = new Set(models);
      const reasons = (current.reasons || []).map((reason) => ({ ...reason, selected: selectedSet.has(reason.model) }));
      // 按手动调整后的名单重新计算供应商数和相对开销，避免沿用旧摘要。
      const selectedReasons = reasons.filter((reason) => reason.selected);
      const providerCount = new Set(selectedReasons.map((reason) => reason.provider || reason.model)).size;
      const decisionCostLevel = models.length <= 4 ? "low" : models.length <= 8 ? "medium" : "high";
      const selectionPolicy = current.selectionPolicy ? {
        ...current.selectionPolicy,
        providerCount,
        selectedCount: models.length,
        omittedCount: reasons.filter((reason) => reason.selected === false).length,
        decisionCostLevel,
        manuallyAdjusted: true,
        note: "The creation list was adjusted manually; the provider count and decision cost below are recalculated from the current selection, and the final creation follows the selected list.",
      } : current.selectionPolicy;
      // 返回新预览对象，保留原有证据。
      return { ...current, models, reasons, selectionPolicy };
    });
  };

  // 在创建前手动增减预览成员；只改当前预览，不写任何配置。
  const togglePreviewModel = (model) => {
    updatePreviewModels((models) => models.includes(model) ? models.filter((id) => id !== model) : [...models, model]);
  };

  // 生成组合预览；档位决定候选分数区间，未指定时沿用当前选择。
  const generatePreview = (tier = scoreTier) => {
    // 记录本次档位，供创建/更新请求复用。
    setScoreTier(tier);
    const scope = buildWorkbenchRequest();
    if (!scope) return;
    setBusy("preview");
    request("/api/optimizer/generate", {
      method: "POST",
      body: JSON.stringify({
        // 目标能力固定为综合代表能力 text，证据口径不再使用下拉分组。
        targetCapability: "text",
        // 分数维度固定综合；图片/音频由 Labs 的适配器默认模型配置处理。
        scoreDimension: SCORE_DIMENSION,
        // 档位：fast 70–79 / advanced 80+ / auto 70+，低于 70 不进入组合。
        scoreTier: tier,
        // all 是显式全量，其余值是供应商代表之外的额外备用数量。
        extraMembers: memberPolicy,
        // 生成标准：只按档位过滤分数，另有每供应商上限和组合总模型上限。
        maxPerProvider: Number(comboMaxPerProvider) || undefined,
        maxTotalModels: Number(comboMaxTotal) || undefined,
        ...scope,
        // 更新已有组合时把目标 id 一起提交，预览会沿用该组合的软禁用成员名单。
        comboId: comboTarget === "update" ? targetComboId || undefined : undefined,
        // 只有用户手动编辑过名称才提交，避免沿用其他能力或范围的旧自动名称。
        name: nameManuallyEdited ? comboName.trim() || undefined : undefined,
      }),
    })
      .then((payload) => {
        setPreview(payload.preview);
        // 记录本次生成的中文日志，供「日志」选项卡查看前置策略与最终入选。
        setComboLogs((current) => [...buildComboLogs(payload.preview, tier), ...current]);
        // 新预览重置手动排序值，避免沿用上一档的旧值。
        setPreviewSortValues({});
        // 创建时沿用预览的目标能力、分数维度和候选范围。
        setPreviewRequest({
          targetCapability: "text",
          scoreDimension: SCORE_DIMENSION,
          scoreTier: tier,
          extraMembers: memberPolicy,
          maxPerProvider: Number(comboMaxPerProvider) || undefined,
          maxTotalModels: Number(comboMaxTotal) || undefined,
          ...scope,
        });
        // 用户未手动指定名称时，将后端生成的默认名称回填到输入框。
        if (!nameManuallyEdited && payload.preview?.name) setComboName(payload.preview.name);
        if (payload.preview?.nameError) notify("warning", localizeServerMessage(payload.preview.nameError), translate("Name needs adjustment"));
      })
      .catch((error) => notify("error", error.message, translate("Preview failed")))
      .finally(() => setBusy(""));
  };

  // 创建新组合，请求范围固定为生成预览时的范围。
  const createCombo = () => {
    if (!preview?.models?.length || !previewRequest) return;
    setBusy("create-combo");
    request("/api/optimizer/generate", {
      method: "POST",
      body: JSON.stringify({
        mode: "create",
        ...previewRequest,
        // 提交用户在预览中最终勾选的名单，按排序值从小到大（小=优先）排列；后端仍会校验授权、禁用和可路由状态。
        selectedModels: previewModelsForSave,
        // 排序值随名单一起提交，后端按同一口径落库，避免保存后顺序回退。
        sortValues: previewSortValueMap,
        // 名称留空时由后端生成默认名称，避免用户清空输入后无法创建。
        name: preview.name?.trim() || undefined,
      }),
    })
      .then((payload) => {
        notify("success", `${translate("Combo created")} ${payload.combo.name}${translate(", you can keep adjusting it on the combos page")}`, translate("Combo created"));
        setPreview(null);
        setPreviewRequest(null);
        setComboName("");
        setNameManuallyEdited(false);
        return load({ silent: true });
      })
      .catch((error) => notify("error", error.message, translate("Create failed")))
      .finally(() => setBusy(""));
  };

  // 覆盖更新现有组合：用预览成员完整替换目标成员，名称保持原样。
  const updateExistingCombo = () => {
    // 读取目标组合，必须带版本号避免覆盖他人并发修改。
    const target = (data?.combos || []).find((combo) => combo.id === targetComboId);
    if (!target || !preview?.models?.length || !previewRequest) return;
    // 媒体组合（图片/音频/视频等）只能保留显示，不允许被优化器覆盖成员。
    if (!isTextCombo(target)) {
      notify("error", translate("Media combos cannot be updated by the optimizer; choose a text/general combo"), translate("Update not allowed"));
      return;
    }
    setBusy("update-combo");
    request("/api/optimizer/generate", {
      method: "POST",
      body: JSON.stringify({
        mode: "update",
        comboId: target.id,
        // 服务端用 updatedAt 做乐观并发校验。
        expectedUpdatedAt: target.updatedAt,
        confirmUpdate: true,
        // 覆盖：未入选的旧成员会被移除，而不是追加到末尾。
        overwrite: true,
        ...previewRequest,
        // 覆盖顺序与预览一致：按排序值从小到大（小=优先），同分保持原始顺序。
        selectedModels: previewModelsForSave,
        sortValues: previewSortValueMap,
        name: target.name,
      }),
    })
      .then((payload) => {
        notify("success", `${translate("Combo updated")} ${payload.combo.name}`, translate("Combo updated"));
        setPreview(null);
        setPreviewRequest(null);
        return load({ silent: true });
      })
      .catch((error) => notify("error", error.message, translate("Update failed")))
      .finally(() => setBusy(""));
  };

  // 重新进行首次加载，用于加载失败后的重试。
  const retryLoad = () => {
    setLoading(true);
    load({ silent: true }).finally(() => setLoading(false));
  };

  // 组合列表在缺省时复用稳定空数组。
  const combos = data?.combos || EMPTY_ARRAY;
  // 手动规则可选供应商：只包含已配置账号/凭据的供应商，显示名优先用自定义节点名。
  const configuredProviders = useMemo(() => (data?.providers || [])
    .filter((item) => item && typeof item.provider === "string" && item.provider)
    .map((item) => ({ ...item, name: item.name || providerDisplayName(item.provider) })), [data?.providers]);
  // 当前选择的更新目标；未选择或新建模式下为 null。
  const targetCombo = comboTarget === "update" ? combos.find((combo) => combo.id === targetComboId) || null : null;
  // 更新目标下拉只列文本/通用组合：媒体组合（图片/音频/视频等）不参与优化器覆盖。
  const targetComboOptions = useMemo(() => combos.filter(isTextCombo), [combos]);
  // 历史选择可能指向媒体组合：保留显示，但明确提示并禁止提交。
  const targetComboIsMedia = Boolean(targetCombo && !isTextCombo(targetCombo));
  // 已保存的授权名单才是后端实际使用的范围，未保存草稿不参与工作台请求。
  const authorizedComboNames = savedSettings?.comboNames || EMPTY_ARRAY;
  // 已授权组合的成员模型，用于展示工作台范围和模型目录。
  const authorizedModels = useMemo(() => {
    const names = new Set(authorizedComboNames);
    return [...new Set(combos.filter((combo) => names.has(combo.name)).flatMap((combo) => combo.models || []))];
  }, [authorizedComboNames, combos]);

  // 活动动作只显示未结束或已应用状态。
  const activeActions = useMemo(
    () => (data?.actions || []).filter((action) => action.status === "active" || action.status === "completed"),
    [data],
  );

  // 最近结束的策略（到期、提前恢复、撤销）用于证明这条链路确实工作过，
  // 避免所有动作到期后卡片变成空白，让用户误以为功能没有实现。
  const recentRecovery = useMemo(() => {
    const time = (action) => Date.parse(action.undoneAt || action.expiresAt || action.startsAt || 0) || 0;
    return (data?.actions || [])
      .filter((action) => ["expired", "released", "undone", "overridden"].includes(action.status))
      .sort((left, right) => time(right) - time(left))
      .slice(0, 8);
  }, [data]);

  // 评估分数映射用于给三处模型列表显示综合分。
  const assessmentScoreMap = useMemo(() => aggregateModelCapabilityScores(data?.assessments || []), [data?.assessments]);
  // 手动评分优先于评估记录和默认评分表；缺失字段回退到原口径。
  const capabilityScoresFor = useCallback((modelId, provider = "") => {
    const base = buildCapabilityScores(assessmentScoreMap, modelId, provider);
    const manual = (settings?.modelScores || {})[modelId];
    if (!manual) return base;
    return {
      composite: typeof manual.composite === "number" ? manual.composite : base.composite,
      vision: typeof manual.vision === "number" ? manual.vision : base.vision,
      audio: typeof manual.audio === "number" ? manual.audio : base.audio,
    };
  }, [assessmentScoreMap, settings?.modelScores]);

  // 模型列表优先标记授权组合成员，同时保留完整可路由目录。
  const modelOptions = useMemo(() => {
    const map = new Map();
    for (const model of data?.models || []) map.set(model.id, { ...model, authorized: false });
    for (const model of authorizedModels) {
      const existing = map.get(model);
      map.set(model, existing ? { ...existing, authorized: true } : { id: model, provider: "combo", authorized: true });
    }
    // 为每个模型附加综合分和排序值：优先最近评估，缺失时用内置基座分或默认分 60 兜底。
    return [...map.values()]
      .map((model) => withCandidateSortValue({
        ...model,
        compositeScore: capabilityScoresFor(model.id, model.provider || "").composite,
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }, [data?.models, authorizedModels, capabilityScoresFor]);

  // 授权组合搜索过滤。
  const filteredCombos = useMemo(() => {
    const keyword = comboQuery.trim().toLowerCase();
    return combos.filter((combo) => !keyword || combo.name.toLowerCase().includes(keyword));
  }, [combos, comboQuery]);

  // 每个模型最近的 text 可达性结论，用于直接显示在探针卡片上。
  const latestReachability = useMemo(() => latestTextAssessments(data?.assessments), [data?.assessments]);

  // 探针卡片：多行多列，每张卡片包含勾选、模型身份、状态和延迟。
  // 已禁用或不可路由模型不进入可勾选列表，但保留数量提示；
  // 历史评估里存在、当前目录已下线的模型仍显示卡片，避免结果凭空消失。
  // 被屏蔽的供应商同样不显示，保证屏蔽策略对可达性探针也生效。
  const probeView = useMemo(() => {
    // 屏蔽供应商集合：统一归一化到 registry id，alias 与 id 可以互相命中。
    const shieldedSet = new Set((settings?.shieldedProviders || []).map((provider) => canonicalProviderId(String(provider))));
    const merged = new Map();
    for (const model of modelOptions) {
      merged.set(model.id, { ...model, disabled: model.disabled || locallyDisabled.has(model.id), assessment: latestReachability.get(model.id) || null });
    }
    for (const [modelId, assessment] of latestReachability) {
      if (merged.has(modelId)) continue;
      // 历史评估残留、但已不在可路由目录中的模型，可能正是被手动禁用的模型；按禁用表还原状态。
      const disabled = locallyDisabled.has(modelId) || isModelDisabled(data?.disabledModels, modelId);
      merged.set(modelId, {
        id: modelId,
        provider: modelId.split("/")[0],
        authorized: false,
        disabled,
        assessment,
      });
    }
    const all = [...merged.values()].map((model) => ({
      ...model,
      // 历史残留模型没有目录评分时按供应商内模型名补算。
      compositeScore: model.compositeScore ?? capabilityScoresFor(model.id, model.provider || "").composite,
    }));
    const hiddenDisabledCount = all.filter((model) => model.disabled).length;
    const keyword = probeQuery.trim().toLowerCase();
    const cards = all
      // 屏蔽供应商的模型直接排除，不进入探针视图；模型 provider 可能是别名，先归一化再比较。
      .filter((model) => !shieldedSet.has(canonicalProviderId(String(model.provider))))
      .filter((model) => showDisabledProbe || !model.disabled)
      .filter((model) => !keyword || model.id.toLowerCase().includes(keyword));
    return { cards, hiddenDisabledCount };
  }, [modelOptions, probeQuery, latestReachability, showDisabledProbe, capabilityScoresFor, locallyDisabled, data?.disabledModels, settings?.shieldedProviders]);
  const probeCards = probeView.cards;

  // 一键测试不可达模型：只探测当前可路由、未禁用且最新 text 探针明确失败的模型。
  const evaluateUnreachable = async () => {
    const unreachableIds = probeCards
      .filter((model) => !model.disabled && !model.notRoutable)
      .filter((model) => {
        const status = String(model.assessment?.status || "").toLowerCase();
        return status === "fail" || status === "failed" || status === "error" || status === "unsupported";
      })
      .map((model) => model.id);
    if (!unreachableIds.length) {
      notify("info", translate("No unreachable models to test"), translate("Nothing to test"));
      return;
    }
    const confirmed = await askConfirm({
      title: translate("Test unreachable models"),
      message: `${translate("Will test")} ${unreachableIds.length} ${translate("models; each runs one lightweight text request and consumes real model usage. Continue?")}`,
      confirmText: translate("Test unreachable models"),
    });
    if (!confirmed) return;
    await runSyncEvaluation(unreachableIds, { busyKey: "evaluate-unreachable", errorCode: "evaluate_unreachable" });
  };

  // 屏蔽供应商的可选项：已配置账号的供应商 + 完整模型目录里出现的供应商，去重后按显示名排序。
  // 使用 modelOptions 而非 probeCards，因为 probeCards 自身已被屏蔽过滤，会导致已屏蔽的供应商无法再取消勾选。
  const shieldProviderOptions = useMemo(() => {
    // 以归一化后的 registry id 作为去重键，避免 alias 与 id 显示成两条同名选项。
    const map = new Map();
    for (const item of configuredProviders) {
      const key = canonicalProviderId(String(item.provider));
      if (key) map.set(key, { provider: key, name: item.name || providerDisplayName(key) });
    }
    for (const model of modelOptions) {
      // 模型 provider 可能是 alias，归一化后再判断是否已有同名供应商。
      const key = canonicalProviderId(String(model.provider || ""));
      if (key && !map.has(key)) map.set(key, { provider: key, name: providerDisplayName(key) });
    }
    return [...map.values()].sort((left, right) => left.name.localeCompare(right.name));
  }, [configuredProviders, modelOptions]);

  // 屏蔽供应商集合：统一归一化为 registry id，供适配器候选和分数组合的本地即时过滤。
  const shieldedProviderSet = useMemo(
    () => new Set((settings?.shieldedProviders || []).map((provider) => canonicalProviderId(String(provider)))),
    [settings?.shieldedProviders],
  );

  // 切换某个供应商的屏蔽状态；变更进入设置草稿，由页面底部的保存按钮统一持久化。
  const toggleShieldedProvider = (provider) => {
    // 入参与已有值都按规范 id 比较，避免 qwc / qwenwork-cn 这类别名写法重复添加。
    const key = canonicalProviderId(String(provider));
    const current = settings?.shieldedProviders || [];
    const next = current.some((item) => canonicalProviderId(String(item)) === key)
      ? current.filter((item) => canonicalProviderId(String(item)) !== key)
      : [...current, key];
    updateSetting("shieldedProviders", next);
  };

  // 进入模型工具页时按需读取配额总数，命中缓存后几乎零成本；失败不阻塞面板。
  useEffect(() => {
    if (activeTab !== "labs" || quotaTotals) return;
    let active = true;
    request("/api/usage/quotas")
      .then((payload) => {
        if (!active) return;
        const totals = new Map();
        for (const connection of payload?.connections || []) {
          const provider = String(connection.provider || "").toLowerCase();
          if (!provider) continue;
          // 明细行只用于展开展示，不参与总数，避免重复计入。
          const total = (connection.quotas || [])
            .filter((quota) => quota?.detailOnly !== true)
            .reduce((sum, quota) => {
              // 储值/余额行没有 X/Y 分母，配额跟踪器按剩余余额展示，这里保持一致口径。
              if (isStoredValueRow(quota)) return sum + (Number(quota?.remainingNum ?? quota?.remaining) || 0);
              // 普通周期行优先取 totalNum，缺失时回退 total。
              return sum + (Number(quota?.totalNum ?? quota?.total) || 0);
            }, 0);
          totals.set(provider, (totals.get(provider) || 0) + total);
        }
        setQuotaTotals(Object.fromEntries(totals));
      })
      .catch(() => {
        // 配额接口不可用时保持 null，界面回退为不展示积分列。
      });
    return () => { active = false; };
  }, [activeTab, quotaTotals, request]);

  // 读取某供应商的配额总数，缺失时返回 null 供界面隐藏积分列。
  const providerQuotaTotal = (provider) => {
    const key = String(provider || "").toLowerCase();
    if (!key || !quotaTotals) return null;
    const value = quotaTotals[key];
    return Number.isFinite(value) ? value : null;
  };

  // 每供应商上限与生成请求保持一致：输入为空时回退设置默认值，并夹取到 1-8。
  const comboProviderLimit = useMemo(() => {
    const raw = Number(comboMaxPerProvider);
    const fallback = Number(settings?.comboMaxModelsPerProvider);
    const value = Number.isFinite(raw) && raw > 0 ? raw : fallback;
    return Number.isFinite(value) && value > 0 ? Math.min(8, Math.max(1, Math.floor(value))) : 2;
  }, [comboMaxPerProvider, settings?.comboMaxModelsPerProvider]);

  // 预览候选排序：按当前列头排序值排列；手动编辑的排序值优先，同分保持原顺序。
  const previewReasonsSorted = useMemo(
    () => sortCandidateReasons(preview?.reasons || [], candidateSort.key, candidateSort.direction, {}, previewSortValues),
    [preview?.reasons, candidateSort, previewSortValues],
  );

  // 预览每个模型的最终排序值：默认评估分/60，用户编辑后覆盖；预览和保存共用同一份口径。
  const previewSortValueMap = useMemo(() => {
    const map = {};
    for (const reason of preview?.reasons || []) {
      map[reason.model] = resolveSortValue(reason, previewSortValues);
    }
    return map;
  }, [preview?.reasons, previewSortValues]);

  // 最终保存顺序：只对当前勾选的模型按排序值从小到大（小=优先）排列，同分保持预览中的原始顺序。
  const previewModelsForSave = useMemo(
    () => sortModelIdsBySortValue(preview?.models || [], previewSortValueMap),
    [preview?.models, previewSortValueMap],
  );

  // 运行记录和统计数据；保持数组引用稳定，避免恢复 effect 每次渲染重复触发。
  const runs = useMemo(() => data?.runs || [], [data?.runs]);
  const assessments = data?.assessments || [];
  const rules = settings?.rules || [];
  // 运行时调度信息在加载占位之后也可安全使用空对象兜底。
  const runtime = data?.runtime || {};
  // 规则命中统计（进程内累计）：用于证明 observe 规则确实命中了哪些模型。
  const ruleHitMap = useMemo(() => new Map((runtime.ruleHits || []).map((item) => [item.id, item])), [runtime.ruleHits]);
  // 最新一条运行中的分析才可能对应当前进程的唯一分析锁。
  const latestRunningAnalysisId = runs.find((run) => run.status === "running" && run.type === "analysis")?.id;
  // 服务端仍在执行的评估任务 runId；用于区分后台运行和遗留中断。
  const activeEvaluationRunId = runtime.evaluationRunId || null;
  // 最近一次「评估全部」任务，用于完成后/中断后的状态展示。
  const latestBackgroundEvaluationRun = runs.find((run) => run.type === "evaluation" && run.stats?.mode === "all");
  // 标签只统计当前进程确实可能在执行的任务；中断遗留记录单独标识。
  const runningRuns = runs.filter((run) => {
    if (run.status !== "running") return false;
    if (run.type === "analysis") return runtime.analysisRunning && run.id === latestRunningAnalysisId;
    if (run.type === "evaluation") return run.id === activeEvaluationRunId;
    return true;
  });

  // 用供应商 id 在注册表查友好名；模块级 helper 统一处理 id/alias/display.name。
  const getProviderDisplayName = providerDisplayName;

  // 语言切换订阅：切换后 setLocaleTick 触发 re-render，所有 translate() 重新求值。
  useEffect(() => {
    const unsubscribe = onLocaleChange(() => setLocaleTick((t) => t + 1));
    return unsubscribe;
  }, []);
  // 仅在运行记录标签页且当前进程确实有分析任务时轮询，避免遗留 running 记录造成无限请求。
  useEffect(() => {
    if (activeTab !== "runs" || !runtime.analysisRunning) return undefined;
    const timer = window.setInterval(() => {
      if (!document.hidden) load({ silent: true });
    }, 5000);
    return () => window.clearInterval(timer);
  }, [activeTab, runtime.analysisRunning, load]);

  // 进入页面/SPA 返回/刷新后，从 runtime 恢复后台评估任务并自动回到模型工具页。
  useEffect(() => {
    const runId = runtime.evaluationRunId;
    if (!runId || restoredEvaluationRunRef.current === runId) return;
    restoredEvaluationRunRef.current = runId;
    const run = runs.find((item) => item.id === runId);
    const task = evaluationTaskFromRun(run) || {
      runId,
      status: "running",
      total: 0,
      done: 0,
      succeeded: 0,
      failed: 0,
      currentModel: null,
      pending: [],
    };
    setEvaluationTask(task);
    setProbeProgress({ done: task.done, total: task.total });
    setEvaluatingIds(task.currentModel ? [task.currentModel] : []);
    setBusy((current) => current || "evaluate-all");
    // 返回页面时直接展示进度，避免用户以为任务丢失。
    setActiveTab("labs");
  }, [runtime.evaluationRunId, runs]);

  // 轮询后台评估运行：页面内切 tab 不取消，路由离开则由清理终止轮询（服务端任务继续）。
  useEffect(() => {
    const runId = evaluationTask?.runId;
    const status = evaluationTask?.status;
    if (!runId || status !== "running") return undefined;
    let cancelled = false;
    const controller = new AbortController();
    let timer = null;
    const tick = async () => {
      try {
        const payload = await request(`/api/optimizer/runs/${encodeURIComponent(runId)}`, { signal: controller.signal });
        if (cancelled) return;
        const run = payload?.run;
        // 运行记录暂不可读时继续重试，避免轮询静默停掉。
        if (!run) {
          timer = window.setTimeout(tick, 3000);
          return;
        }
        const next = evaluationTaskFromRun(run);
        setEvaluationTask(next);
        setEvaluatingIds(next.currentModel ? [next.currentModel] : []);
        setProbeProgress({ done: next.done, total: next.total });
        if (run.status === "running") {
          timer = window.setTimeout(tick, 2000);
          return;
        }
        // 终态：清理忙碌状态并刷新卡片结果。
        setBusy("");
        setProbeProgress(null);
        setEvaluatingIds([]);
        if (run.status === "completed") {
          notify("success", `${translate("Evaluation complete")}: ${next.done}/${next.total}${next.skipped ? ` · ${translate("skipped")} ${next.skipped}` : ""}`);
        } else if (run.status === "interrupted") {
          notify("warning", translateTemplate("Evaluation interrupted: {done}/{total}; {count} remaining", { done: next.done, total: next.total, count: next.pending.length }));
        } else {
          notify("error", translate("Evaluation failed"), localizeServerMessage(run.error) || run.summary || "");
        }
        await load({ silent: true });
      } catch (error) {
        if (cancelled || error?.name === "AbortError") return;
        // 网络抖动继续重试，不把任务误判为失败。
        timer = window.setTimeout(tick, 3000);
      }
    };
    tick();
    return () => {
      cancelled = true;
      controller.abort();
      if (timer) window.clearTimeout(timer);
    };
  }, [evaluationTask?.runId, evaluationTask?.status, load, notify, request]);

  // 首次加载中的占位。
  if (loading) {
    return (
      <div className="flex min-h-48 items-center justify-center gap-2 text-sm text-text-muted">
        <span className="material-symbols-outlined animate-spin text-[18px]">progress_activity</span>
        {translate("Loading optimizer status…")}
      </div>
    );
  }

  // 设置加载失败时提供明确原因和重试入口。
  if (!settings) {
    return (
      <div className="mx-auto max-w-lg rounded-2xl border border-red-500/30 bg-red-500/5 p-6 text-center">
        <span className="material-symbols-outlined text-[32px] text-red-500">error</span>
        <h1 className="mt-2 text-base font-semibold text-text-main">{translate("Cannot load optimizer settings")}</h1>
        <p className="mt-1 text-xs leading-5 text-text-muted">{loadError || translate("Check the service log or the database connection and retry.")}</p>
        <Button size="sm" className="mt-4" onClick={retryLoad}>{translate("Reload")}</Button>
      </div>
    );
  }

  // 调度器状态缺少字段时使用空对象，保证首次渲染安全。
  const scheduler = runtime.scheduler || {};
  // 手动规则数量用于标签和空状态。
  const enabledRuleCount = rules.filter((rule) => rule.enabled !== false).length;
  // 历史建议中尚未进入授权草稿的组合，用于准确提示规则是否会生效。
  const missingHistoryCombos = historyReport
    ? [...new Set(historyReport.recommendations.flatMap((item) => item.comboNames || []).filter((name) => !settings.comboNames?.includes(name)))]
    : [];
  // 问题弹窗的日志窗口标签：小时窗口优先，否则按天；避免把服务端中文摘要直接放进多语言页面。
  const issuesWindowLabel = issuesPayload ? (issuesPayload.hours ? `${issuesPayload.hours}h` : `${issuesPayload.days}d`) : "";

  return (
    <div className={`flex min-w-0 flex-col gap-5 px-1 sm:px-0 ${dirty ? "pb-20" : ""}`}>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-text-main">{translate("Smart Routing")}</h1>
          <p className="mt-1 max-w-2xl text-xs leading-5 text-text-muted">
            {translate("Adjusts later requests using health status, capability evidence and manual rules; no temporary action rewrites the original combo configuration.")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={settings.enabled ? "green" : "neutral"} dot>{settings.enabled ? translate("Auto analysis on") : translate("Auto analysis off")}</Badge>
          <span className={`inline-flex items-center gap-1 text-[11px] ${dirty ? "text-amber-600" : "text-text-muted"}`}>
            <span className={`size-1.5 rounded-full ${dirty ? "bg-amber-500" : "bg-green-500"}`} />
            {dirty ? translate("Unsaved changes") : translate("Settings saved")}
          </span>
        </div>
      </div>

      <SegmentedTabs sticky tabs={TABS.map((tab) => ({ ...tab, label: translate(tab.label) }))} value={activeTab} onChange={setActiveTab} runningCount={runningRuns.length} ruleCount={rules.length} />

      {loadError ? (
        <div className="flex flex-col gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 sm:flex-row sm:items-center sm:justify-between dark:text-amber-400">
          <span>{translate("Status refresh failed:")}{" "}{loadError}{translate(". The page still shows the last successfully loaded data.")}</span>
          <button type="button" className="shrink-0 font-medium hover:underline" onClick={retryLoad}>{translate("Retry now")}</button>
        </div>
      ) : null}

      {activeTab === "logs" ? (
        <OptimizerLogView />
      ) : activeTab === "general" ? (
        <div className="space-y-5">
          <CollapsibleCard
            title={translate("AI Analysis and Automation")}
            icon="auto_graph"
            description={translate("Scheduled analysis of redacted logs generates suggestions. The AI master switch controls background scheduled analysis and temporary AI actions; it does not disable manual request policies and does not affect manual immediate analysis.")}
            action={<Badge tone={settings.enabled ? "brand" : "neutral"}>{settings.enabled ? translate("Scheduled analysis on") : translate("Scheduled analysis off")}</Badge>}
            summary={`${settings.enabled ? translate("Scheduled analysis on") : translate("Scheduled analysis off")} · ${settings.analysisIntervalMinutes} ${translate("min")}`}
          >
            <div className="space-y-5">
              <div className={`rounded-xl border p-3 transition-colors ${settings.enabled ? "border-brand-500/30 bg-brand-500/5" : "border-border bg-surface-2/30"}`}>
                <Toggle
                  checked={settings.enabled}
                  onChange={(value) => updateSetting("enabled", value)}
                  label={translate("Enable AI analysis and automatic actions")}
                  description={translate("Runs background analysis on the interval and creates temporary policies; when off, scheduled analysis and AI actions stop while manual immediate analysis and manual rules stay available")}
                />
              </div>

              <div className="grid gap-5 lg:grid-cols-2">
                <div className="space-y-3">
                  <div className="text-xs font-semibold text-text-main">{translate("Analysis mode")}</div>
                  <Field label={translate("AI analysis model")} hint={translate("Each scheduled run calls the analysis model at most once (up to 1200 output tokens). With no AI model configured, only local rules run and no tokens are consumed.")}>
                    <input
                      list="optimizer-router-model-options"
                      className={inputClassName}
                      value={settings.analysisModel?.model || settings.routerModel || ""}
                      onChange={(event) => updateAnalysisModel({ model: event.target.value })}
                      placeholder={translate("e.g. provider/model, or leave empty")}
                    />
                  </Field>
                  <Field label={translate("Analysis fallback models")} hint={translate("Comma-separated models tried in order when the primary analysis model fails. Up to 5 models.")}>
                    <input
                      key={(settings.analysisModel?.fallbackOrder || []).join(",")}
                      className={inputClassName}
                      defaultValue={(settings.analysisModel?.fallbackOrder || []).join(", ")}
                      placeholder={translate("e.g. provider/model-a, provider/model-b")}
                      onBlur={(event) => {
                        // 拆分逗号/换行并去空白。
                        const list = String(event.target.value || "").split(/[,\n，]/).map((item) => item.trim()).filter(Boolean);
                        // 去重并限制最多 5 个。
                        updateAnalysisModel({ fallbackOrder: [...new Set(list)].slice(0, 5) });
                      }}
                    />
                  </Field>
                  <Field label={translate("Analysis request timeout (ms)")} hint={translate("Per-attempt timeout for the analysis model. 0 uses the default 20000 ms; range 1000-120000 ms.")}>
                    <input
                      type="number"
                      min="0"
                      max="120000"
                      className={inputClassName}
                      value={settings.analysisModel?.timeoutMs || 0}
                      onChange={(event) => updateAnalysisModel({ timeoutMs: Number(event.target.value) || 0 })}
                      onBlur={() => updateAnalysisModel({ timeoutMs: Math.min(120000, Math.max(0, Number(settings.analysisModel?.timeoutMs) || 0)) })}
                    />
                  </Field>
                  <Field label={translate("Scheduled analysis interval")} hint={translate("Default 360 minutes (6 hours); minimum 15 minutes, maximum 10080 minutes (7 days). Longer intervals consume fewer tokens.")}>
                    <div className="relative">
                      <input
                        type="number"
                        min="15"
                        max="10080"
                        className={`${inputClassName} pr-12`}
                        value={settings.analysisIntervalMinutes}
                        disabled={!settings.enabled || settings.analysisScheduleEnabled === false}
                        onChange={(event) => updateSetting("analysisIntervalMinutes", Number(event.target.value))}
                        onBlur={() => updateSetting("analysisIntervalMinutes", Math.min(10080, Math.max(15, Number(settings.analysisIntervalMinutes) || 360)))}
                      />
                      <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[11px] text-text-muted">{translate("min")}</span>
                    </div>
                    <span className="mt-1 block text-[11px] text-text-muted">{translateTemplate("≈ {hours} h", { hours: Math.round((Number(settings.analysisIntervalMinutes) || 360) / 60 * 10) / 10 })}</span>
                  </Field>
                  <Toggle
                    checked={settings.analysisScheduleEnabled !== false}
                    disabled={!settings.enabled}
                    onChange={(value) => updateSetting("analysisScheduleEnabled", value)}
                    label={translate("Scheduled analysis (background)")}
                    description={translate("Turn off to analyze only when you click Analyze now; action expiry and runtime refresh still run.")}
                  />
                </div>

                <div className="space-y-3">
                  <div className="flex items-center gap-2 text-xs font-semibold text-text-main">
                    {translate("Automatic actions")}
                    <HelpTip text={translate("Actions only apply to the in-memory candidates before a request and are restored on expiry or undo; combo members are never modified.")} />
                  </div>
                  <div className="space-y-3 rounded-xl border border-border-subtle p-3">
                    <Toggle
                      checked={settings.autoDisable}
                      disabled={!settings.enabled}
                      onChange={(value) => updateSetting("autoDisable", value)}
                      label={translate("Auto-pause rate-limited models")}
                      description={translate("Temporarily demote rate-limited models and restore them on expiry; fallback stays available when all are cooling down")}
                    />
                    <Toggle
                      checked={settings.autoReorder}
                      disabled={!settings.enabled}
                      onChange={(value) => updateSetting("autoReorder", value)}
                      label={translate("Stable reorder by health and evidence")}
                      description={translate("Reorders candidates using rate-limit, health and capability evidence; manual rule ordering is unaffected")}
                    />
                  </div>
                  {!settings.enabled ? (
                    <button type="button" className="text-[11px] text-brand-500 hover:underline" onClick={() => setActiveTab("rules")}>
                      {translate("AI is off — you can still configure manual request policies →")}
                    </button>
                  ) : null}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2 border-t border-border pt-4 lg:grid-cols-4">
                <StatCard label={translate("Active actions")} value={`${runtime.activeActions || 0}`} hint={`${assessments.length} ${translate("latest capability assessments")}`} tone={runtime.activeActions ? "amber" : "neutral"} />
                <StatCard label={translate("Analysis task")} value={runtime.analysisRunning ? translate("Analyzing") : translate("Idle")} hint={runtime.analysisRunning ? translate("The summary refreshes automatically when it finishes") : translate("Only one analysis task runs at a time")} tone={runtime.analysisRunning ? "amber" : "green"} />
                <StatCard label={translate("Last scheduler check")} value={formatRelative(scheduler.lastTick, clock)} hint={formatTime(scheduler.lastTick)} />
                <StatCard
                  label={translate("Next scheduled analysis")}
                  value={!settings.enabled ? translate("Not scheduled") : settings.analysisScheduleEnabled === false ? translate("Manual only") : formatRelative(scheduler.nextRunAt, clock)}
                  hint={!settings.enabled ? translate("The AI master switch is off") : settings.analysisScheduleEnabled === false ? translate("Scheduled analysis off") : formatTime(scheduler.nextRunAt)}
                />
              </div>

              <div className="space-y-1 text-[11px] leading-5 text-text-muted">
                <div>{translate("Policy cache:")}{runtime.lastError ? <span className="text-red-600">{runtime.lastError}</span> : translate("Healthy")}</div>
                <div className="text-amber-600 dark:text-amber-400">{translate("Multi-instance deployments do not guarantee cross-process exclusion; run automatic writes only on a single-instance gateway.")}</div>
              </div>
            </div>
          </CollapsibleCard>

          <CollapsibleCard
            title={translate("Authorization and Scope")}
            icon="shield"
            description={translate("The combo allowlist constrains AI actions and manual rules only. Clearing it means no combo is optimized by rules; real-time rate-limit cooldown still applies to every combo, so an empty allowlist is not \"cooldown off\".")}
            action={<Badge tone={authorizedComboNames.length ? "brand" : "amber"}>{translate("Authorized")} {authorizedComboNames.length}</Badge>}
            summary={`${translate("Authorized")} ${authorizedComboNames.length}`}
          >
            <div className="mb-4 grid gap-3 md:grid-cols-2">
              <div className="rounded-xl border border-border-subtle p-3">
                <Toggle
                  checked={settings.applyToCombos}
                  onChange={(value) => updateSetting("applyToCombos", value)}
                  label={translate("Optimize combo candidates")}
                  description={translate("When off, neither AI actions nor manual rules apply to combo requests")}
                />
              </div>
              <div className="rounded-xl border border-border-subtle p-3">
                <Toggle
                  checked={settings.applyToAdapters}
                  onChange={(value) => updateSetting("applyToAdapters", value)}
                  label={translate("Optimize vision / audio adapter candidates")}
                  description={translate("Allows rules to apply to pure adapter requests and to adapter candidates added inside a combo")}
                />
              </div>
            </div>

            <div className="mb-2 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-2 text-xs font-medium text-text-main">
                {translate("Combos allowed to be optimized before a request")}
                <HelpTip text={translate("A rule only applies to a combo that is in this allowlist. Changes here take effect after saving.")} />
              </div>
              <div className="flex items-center gap-2 text-[11px]">
                <button
                  type="button"
                  className="text-brand-500 hover:underline"
                  onClick={() => updateSetting("comboNames", [...new Set([...settings.comboNames, ...filteredCombos.map((combo) => combo.name)])])}
                  disabled={!settings.applyToCombos || !filteredCombos.length}
                >
                  {translate("Select all")}
                </button>
                <span className="text-border">|</span>
                <button type="button" className="text-text-muted hover:text-text-main" onClick={() => updateSetting("comboNames", [])} disabled={!settings.applyToCombos || !settings.comboNames.length}>
                  {translate("Clear authorization")}
                </button>
              </div>
            </div>

            {combos.length > 8 ? (
              <input
                type="search"
                value={comboQuery}
                onChange={(event) => setComboQuery(event.target.value)}
                placeholder={translate("Search combo names")}
                aria-label={translate("Search combos")}
                className={`${inputClassName} mb-2 h-8 text-xs`}
              />
            ) : null}

            <div className={`grid max-h-60 gap-2 overflow-y-auto rounded-xl border border-border-subtle p-2 sm:grid-cols-2 lg:grid-cols-3 custom-scrollbar ${settings.applyToCombos === false ? "pointer-events-none opacity-50" : ""}`}>
              {filteredCombos.map((combo) => {
                const checked = settings.comboNames.includes(combo.name);
                return (
                  <label key={combo.id} className="flex cursor-pointer items-center gap-2 rounded-lg border border-border px-2.5 py-2 text-xs text-text-main hover:bg-surface-2" title={(combo.models || []).join(", ")}>
                    <input
                      type="checkbox"
                      className="size-3.5 shrink-0 accent-brand-500"
                      checked={checked}
                      disabled={!settings.applyToCombos}
                      onChange={(event) => updateSetting("comboNames", event.target.checked ? [...settings.comboNames, combo.name] : settings.comboNames.filter((name) => name !== combo.name))}
                    />
                    <span className="min-w-0 flex-1 truncate">{combo.name}</span>
                    <span className="shrink-0 text-[10px] text-text-muted">{combo.models?.length || 0} {translate("models")}</span>
                  </label>
                );
              })}
              {!filteredCombos.length && combos.length ? <div className="col-span-full py-6 text-center text-xs text-text-muted">{translate("No matching combos.")}</div> : null}
              {!combos.length ? (
                <div className="col-span-full flex flex-col items-center gap-2 py-7 text-center text-xs text-text-muted">
                  <span>{translate("No combos yet; create one on the combos page first.")}</span>
                  <Link href="/dashboard/combos" className="font-medium text-brand-500 hover:underline">{translate("Go to combo management →")}</Link>
                </div>
              ) : null}
            </div>
            {/* 空白名单只关闭规则/AI 动作，冷却过滤仍然全开：避免“清空授权”被误解为连冷却一起停用。 */}
            {settings.applyToCombos !== false && !settings.comboNames.length ? <p className="mt-2 text-[11px] text-amber-600">{translate("Nothing is authorized: rules and AI actions are off for every combo, but the live rate-limit cooldown filter still applies to all combos. To stop it, turn off the combo candidate master switch or the real-time cooldown switch.")}</p> : null}
            {settings.applyToCombos === false ? <p className="mt-2 text-[11px] text-amber-600">{translate("The combo candidate master switch is off, so the allowlist cannot be edited; turn it back on to keep using the current allowlist.")}</p> : null}
          </CollapsibleCard>

          <CollapsibleCard
            title={translate("Real-time rate-limit cooldown")}
            icon="bolt"
            description={translate("Applies to every combo and adapter candidate before a request. A 429 only cools the whole provider when the upstream names a provider-level limit (solo_agent_parallel_limit / 991210 / 991502) or two different accounts hit it in the same window; a single account lock stays on that account.")}
            action={<Badge tone={settings.rateLimitCooldownEnabled === false ? "neutral" : "brand"}>{settings.rateLimitCooldownEnabled === false ? translate("Disabled") : translate("Enabled")}</Badge>}
            summary={`${settings.rateLimitCooldownEnabled === false ? translate("Disabled") : translate("Enabled")} · ${settings.rateLimitAllowAllCoolingFallback !== false ? translate("Keep requesting when every candidate is cooling") : translate("Fail fast when every candidate is cooling")}`}
          >
            <div className="space-y-3">
              <div className="rounded-xl border border-border-subtle p-3">
                <Toggle
                  checked={settings.rateLimitCooldownEnabled !== false}
                  onChange={(value) => updateSetting("rateLimitCooldownEnabled", value)}
                  label={translate("Record real-time 429 cooldowns")}
                  description={translate("When off, no 429 is recorded and no candidate is skipped; rules and AI actions keep working.")}
                />
              </div>
              <div className="rounded-xl border border-border-subtle p-3">
                <Toggle
                  checked={settings.rateLimitRespectRetryAfter !== false}
                  disabled={settings.rateLimitCooldownEnabled === false}
                  onChange={(value) => updateSetting("rateLimitRespectRetryAfter", value)}
                  label={translate("Respect upstream Retry-After")}
                  description={translate("When off, the exponential backoff below decides the window instead of the upstream wait time.")}
                />
              </div>
              <div className="rounded-xl border border-border-subtle p-3">
                <Toggle
                  checked={settings.rateLimitAllowAllCoolingFallback !== false}
                  disabled={settings.rateLimitCooldownEnabled === false}
                  onChange={(value) => updateSetting("rateLimitAllowAllCoolingFallback", value)}
                  label={translate("Keep requesting when every candidate is cooling")}
                  description={translate("Fail-open: an all-cooling request still goes upstream. Turn off to return 429 immediately with zero upstream calls.")}
                />
              </div>
            </div>
          </CollapsibleCard>

          <datalist id="optimizer-router-model-options">
            {modelOptions.map((model) => <option key={model.id} value={model.id} />)}
          </datalist>
        </div>
      ) : null}

{activeTab === "rules" ? (
        <div className="space-y-5">
          {/* ===== Card A: 生成策略建议（弹窗式） ===== */}
          <CollapsibleCard
            title={translate("Generate Policy Suggestions")}
            icon="auto_awesome"
            description={translate("Merge historical log signals and live rate-limit state into a checkable issue list per provider. Confirming converts them into policy rules.")}
            action={<Badge tone="green">{translate("Takes effect after saving")}</Badge>}
          >
            <div className="rounded-xl border border-border-subtle bg-surface-2/40 p-3">
              {/* 日志范围与生成按钮同一行：统一 h-9 高度、垂直居中；窄屏按列堆叠且都占满宽度。 */}
              <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
                <span className="text-xs font-medium text-text-muted sm:w-52">{translate("Which log time range to analyze")}</span>
                <select
                  className={`${inputClassName} shrink-0 sm:w-44`}
                  value={historyRange}
                  onChange={(event) => setHistoryRange(event.target.value)}
                  disabled={issuesLoading}
                >
                  <option value="1h">{translate("Last 1 hour")}</option>
                  <option value="2h">{translate("Last 2 hours")}</option>
                  <option value="4h">{translate("Last 4 hours")}</option>
                  <option value="8h">{translate("Last 8 hours")}</option>
                  <option value="12h">{translate("Last 12 hours")}</option>
                  <option value="1d">{translate("Last 1 day")}</option>
                  <option value="3d">{translate("Last 3 days")}</option>
                  <option value="7d">{translate("Last 7 days")}</option>
                  <option value="14d">{translate("Last 14 days")}</option>
                </select>
                <Button icon="auto_awesome" loading={issuesLoading} onClick={openIssuesModal} className="shrink-0">
                  {issuesLoading ? translate("Merging logs and rate-limit state…") : translate("Generate Policy Suggestions")}
                </Button>
                <p className="text-[11px] leading-5 text-text-muted sm:ml-auto sm:max-w-sm sm:text-right">
                  {translate("Each issue is pre-checked by default; you can change the action. Confirming generates provider policy cards below.")}
                </p>
              </div>
              <p className="mt-1 text-[11px] leading-4 text-text-muted/80">
                {translate("Unarchived dates are skipped automatically; up to 14 days.")}
                {" "}
                <Link href="/dashboard/optimizer/rules" className="font-medium text-brand-500 hover:underline">{translate("Rule Engine")} →</Link>
              </p>
            </div>
          </CollapsibleCard>

          {/* ===== Card B: 当前供应商策略（只显示有 rules 的 provider） ===== */}
          <CollapsibleCard
            title={translate("Current Provider Policies")}
            icon="groups"
            description={translate("Policies are configured per provider and apply to every model of that provider before a request; one provider keeps one aggregated policy. Changes take effect after saving.")}
            action={
              <div className="flex items-center gap-2">
                <Button size="sm" variant="outline" icon="add" onClick={addRule}>{translate("Add Manual Rule")}</Button>
                <Button size="sm" variant="danger" icon="delete" onClick={clearAllRules} disabled={!(settings?.rules?.length)}>{translate("Clear All")}</Button>
              </div>
            }
          >
            {(() => {
              // 按 provider 分组当前 rules；空 provider 的归到「手动规则」分组。
              const rules = settings?.rules || [];
              const byProvider = new Map();
              rules.forEach((rule) => {
                const providerKey = rule.provider ? rule.provider : "__manual__";
                const list = byProvider.get(providerKey) || [];
                list.push(rule);
                byProvider.set(providerKey, list);
              });
              // 转成数组，非 provider 的手动规则排在最后。
              const providerGroups = [...byProvider.entries()].map(([providerKey, providerRules]) => ({
                provider: providerKey,
                displayName: providerKey === "__manual__" ? translate("Manual rule (no provider)") : getProviderDisplayName(providerKey),
                rules: providerRules,
              })).sort((a, b) => {
                // __manual__ 永远排在最后。
                if (a.provider === "__manual__") return 1;
                if (b.provider === "__manual__") return -1;
                return a.provider.localeCompare(b.provider);
              });

              if (!providerGroups.length) {
                return (
                  <div className="rounded-xl border border-dashed border-border px-6 py-12 text-center text-xs leading-5 text-text-muted">
                    <p>{translate("No provider policies yet.")}</p>
                    <p className="mt-1">{translate('Click "Generate Policy Suggestions" above or add a rule manually.')}</p>
                  </div>
                );
              }
              return (
                // 1 行两列卡片网格，每个供应商一张卡片。
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  {providerGroups.map((group) => {
                    // 默认展开：只有用户手动收起的供应商才折叠，状态不随数据刷新丢失。
                    const cardExpanded = !collapsedProviders.includes(group.provider);
                    const toggleCardExpanded = () => {
                      setCollapsedProviders((current) => cardExpanded
                        ? [...current, group.provider]
                        : current.filter((key) => key !== group.provider));
                    };
                    return (
                      <div key={group.provider} className="rounded-xl border border-border bg-surface">
                        <button type="button" className="flex w-full flex-wrap items-center gap-2 px-4 py-3 text-left" onClick={toggleCardExpanded}>
                          <span className="text-sm font-semibold text-text-main">{group.displayName}</span>
                          {group.rules.length ? (
                            <Badge tone="neutral">{group.rules.length} {translate("policies")}</Badge>
                          ) : null}
                          <span className="ml-auto flex items-center gap-0.5 text-[11px] text-brand-500 hover:underline">
                            {cardExpanded ? translate("Collapse details") : translate("Expand details")}
                            <span className={`material-symbols-outlined text-[14px] transition-transform ${cardExpanded ? "rotate-180" : ""}`}>expand_more</span>
                          </span>
                        </button>
                        {!cardExpanded ? (
                          <div className="border-t border-border-subtle px-4 py-2 text-[11px] leading-5 text-text-muted">
                            {/* 折叠态直接显示前两条规则的名称、动作和权重，超出部分用 +N 提示。 */}
                            {group.rules.slice(0, 2).map((rule) => (
                              <span key={rule.id} className="mr-2 inline-block">
                                {localizeServerMessage(rule.name) || translate("Unnamed rule")} · {translate(RULE_ACTIONS[rule.action]?.label) || rule.action}
                                {actionUsesWeight(rule.action) ? ` · ${translate("Sorting weight")} ${Math.abs(Number(rule.weight) || 0)}` : ""}
                                {actionUsesCooldown(rule.action) ? ` · ${Number(rule.cooldownSeconds) > 0 ? translateTemplate("{seconds}s window", { seconds: rule.cooldownSeconds }) : translate("Auto rate-limit window")}` : ""}
                              </span>
                            ))}
                            {group.rules.length > 2 ? <span>+{group.rules.length - 2}</span> : null}
                          </div>
                        ) : null}
                        {cardExpanded ? (
                          <div className="space-y-2 border-t border-border-subtle px-4 py-3">
                            {group.rules.map((rule, ruleIndex) => {
                              const weightedAction = actionUsesWeight(rule.action);
                              const cooldownAction = actionUsesCooldown(rule.action);
                              // 规则卡片默认只显示简要摘要，点击「详细」才展开完整配置。
                              const ruleExpanded = expandedRules.includes(rule.id);
                              return (
                                <div key={rule.id} className={`rounded-lg border p-2.5 text-[11px] ${rule.enabled === false ? "border-border-subtle bg-surface-2/20 opacity-70" : "border-border bg-surface"}`}>
                                  {/* 简要区：启用状态、名称、来源、动作、强度与详细按钮，始终可见。 */}
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <label className="flex cursor-pointer items-center gap-1">
                                      <input type="checkbox" className="size-3.5 accent-brand-500" checked={rule.enabled !== false} onChange={(event) => updateRule(rule.id, { enabled: event.target.checked })} />
                                      <span>{rule.enabled === false ? translate("Disabled") : translate("Enabled")}</span>
                                    </label>
                                    <input aria-label={`${translate("Rule name")} ${ruleIndex + 1}`} className="h-6 min-w-20 flex-1 rounded border border-transparent bg-transparent px-1 text-xs font-medium text-text-main outline-none hover:border-border focus:border-brand-500/60" value={rule.name} onChange={(event) => updateRule(rule.id, { name: event.target.value })} />
                                    <Badge tone={rule.source === "ai" || rule.source === "history" ? "brand" : "neutral"}>{translate(RULE_SOURCE_LABELS[rule.source]) || rule.source || translate("Manual")}</Badge>
                                    <Badge tone={rule.action === "prefer" ? "green" : rule.action === "avoid" ? "amber" : rule.action === "excludeAll" ? "red" : rule.action === "rateLimit" ? "amber" : "neutral"}>{translate(RULE_ACTIONS[rule.action]?.label) || rule.action}</Badge>
                                    <button type="button" aria-label={`${translate("Delete rule")} ${ruleIndex + 1}`} className="text-text-muted hover:text-red-500" onClick={() => updateSetting("rules", rules.filter((it) => it.id !== rule.id))}>
                                      <span className="material-symbols-outlined text-[14px]">delete</span>
                                    </button>
                                    <button type="button" aria-label={`${translate("Rule details")} ${ruleIndex + 1}`} className="ml-auto text-[11px] font-medium text-brand-500 hover:underline" onClick={() => {
                                      setExpandedRules((current) => ruleExpanded
                                        ? current.filter((key) => key !== rule.id)
                                        : [...current, rule.id]);
                                    }}>
                                      {ruleExpanded ? translate("Collapse details") : translate("Details")}
                                    </button>
                                  </div>
                                  {/* 详细区：点击「详细」后才显示具体配置字段。 */}
                                  {ruleExpanded ? (
                                    <>
                                      <div className="mt-2 grid gap-2 sm:grid-cols-5">
                                      {/* provider 下拉：只列已配置账号/凭据的供应商。 */}
                                      <Field className="sm:col-span-2" label={translate("Target provider")}>
                                        <ProviderSelect
                                          ariaLabel={translate("Target provider")}
                                          options={configuredProviders}
                                          value={rule.provider || ""}
                                          onChange={(provider) => updateRule(rule.id, { provider })}
                                        />
                                      </Field>
                                      <Field className="sm:col-span-3" label={translate("Action")}>
                                        <select className={inputClassName} value={rule.action} onChange={(event) => updateRule(rule.id, { action: event.target.value })}>
                                          {Object.entries(RULE_ACTIONS).map(([value, meta]) => <option key={value} value={value}>{translate(meta.label)}</option>)}
                                        </select>
                                      </Field>
                                      {/* 只有 prefer/avoid 使用排序权重；其余动作不显示无意义的强度字段。 */}
                                      {weightedAction ? (
                                        <Field className="sm:col-span-5" label={translate("Sorting weight (0–100)")} hint={translate("50 means a 50-point score shift; Prefer moves matching models earlier, Demote moves them later.")}>
                                          <input type="number" min="0" max="100" className={inputClassName} value={Math.abs(Number(rule.weight) || 0)} onChange={(event) => updateRule(rule.id, { weight: Math.max(0, Math.min(100, Number(event.target.value))) })} />
                                        </Field>
                                      ) : null}
                                      {/* 限流是按时长的临时排除：0 秒跟随实时信号，正数从保存/启用时刻开始计时。 */}
                                      {cooldownAction ? (
                                        <Field className="sm:col-span-5" label={translate("Rate-limit window (seconds)")} hint={translate("0 follows the provider's live signal: Retry-After, or base × multiplier^(n-1) capped by max. A positive value excludes the provider for exactly that many seconds from the moment you save or re-enable the rule, then restores it automatically.")}>
                                          <input
                                            type="number"
                                            min="0"
                                            max="2592000"
                                            className={inputClassName}
                                            value={Math.max(0, Number(rule.cooldownSeconds) || 0)}
                                            onChange={(event) => updateRule(rule.id, { cooldownSeconds: Math.max(0, Math.min(2592000, Number(event.target.value) || 0)) })}
                                          />
                                          <p className="mt-1 text-[11px] leading-5 text-text-muted">{rateLimitWindowLabel(rule, clock)}</p>
                                        </Field>
                                      ) : null}
                                    </div>
                                    {!weightedAction ? (
                                      <p className="mt-2 text-[11px] leading-5 text-text-muted">{translate(RULE_ACTIONS[rule.action]?.description)}</p>
                                    ) : null}
                                    </>
                                  ) : null}
                                  {rule.action === "observe" ? (
                                    <p className="mt-2 text-[11px] leading-5 text-text-muted">{translate("Observe only records how often the rule matches; it never changes candidate order. If the count stays 0, the rule is not detecting anything and can be deleted.")}</p>
                                  ) : null}
                                  {/* 命中证据：observe 只记录命中、不改排序，因此必须能看到命中次数和最近命中。 */}
                                  <div className="mt-1.5 flex flex-wrap items-center gap-2 text-text-muted">
                                    {rule.action === "observe" ? <span>{translate("Observe only records matches and never changes candidate order")}</span> : null}
                                    <span>
                                      {(() => {
                                        const hit = ruleHitMap.get(rule.id);
                                        if (!hit) return translate("No routing hits recorded in this process yet");
                                        return `${translate("Routing hits:")} ${hit.count} · ${translate("Last hit:")} ${formatRelative(hit.lastHitAt, clock)}${hit.models?.length ? ` · ${hit.models.slice(0, 3).join(", ")}` : ""}`;
                                      })()}
                                    </span>
                                  </div>
                                  {(rule.evidence?.summary || rule.reason) ? (
                                    <p className="mt-1.5 text-text-muted">{localizeServerMessage(rule.evidence?.summary || rule.reason)}</p>
                                  ) : null}
                                </div>
                              );
                            })}
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              );
            })()}
          </CollapsibleCard>
        </div>
      ) : null}

      {activeTab === "runs" ? (
        <div className="space-y-5">
          <CollapsibleCard
            title={translate("Rate-limit Analysis and Summaries")}
            icon="analytics"
            description={translate("Only redacted aggregate statistics are given to the AI; the live console buffer is cleared only after the summary is persisted, while date archives, request details and usage records are kept.")}
            action={(
              <>
                <Button size="sm" variant="outline" icon="delete_sweep" onClick={clearRuns} disabled={!runs.length}>{translate("Clear summaries")}</Button>
                <Button size="sm" variant="outline" icon="upload_file" onClick={() => setLogImportOpen((v) => !v)}>{translate("Import external logs")}</Button>
                <Button size="sm" icon="play_arrow" loading={busy === "analyze"} disabled={runtime.analysisRunning} onClick={analyze}>{runtime.analysisRunning ? translate("Analyzing") : translate("Analyze now")}</Button>
              </>
            )}
          >
            {dirty ? (
              <div className="mb-3 rounded-lg border border-amber-500/20 bg-amber-500/5 px-3 py-2 text-[11px] text-amber-700 dark:text-amber-400">
                {translate("There are unsaved setting drafts; immediate and scheduled analysis still use the last saved configuration.")}
              </div>
            ) : null}
            {/* 外部日志导入表单：开发环境没有 console 拦截的真实进程日志时，
                可手动导入安装版日志文件或粘贴内容。导入后调用"立即分析"即可。 */}
            {logImportOpen ? (
              <div className="mb-4 rounded-xl border border-border-subtle bg-surface-2/40 p-3">
                <div className="mb-2 flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold text-text-main">{translate("Import external logs")}</span>
                  <span className="text-[11px] text-text-muted">{translate("Pick one: an absolute path (Windows drive:\\ or UNC), or paste the text directly.")}</span>
                </div>
                <div className="space-y-2">
                  <div>
                    <label className="mb-1 block text-[11px] text-text-muted">{translate("Absolute log file path (readable by the server process)")}</label>
                    <input
                      className={inputClassName}
                      placeholder="F:\10Router\logs\router.log"
                      value={logImportPath}
                      onChange={(event) => setLogImportPath(event.target.value)}
                      disabled={logImportBusy}
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-text-muted">{translate("Or paste the log text directly")}</label>
                    <textarea
                      className={inputClassName + " min-h-[80px] font-mono text-[11px]"}
                      placeholder={translate("(paste multi-line logs; empty lines are dropped and long lines are truncated to 4000 characters)")}
                      value={logImportContent}
                      onChange={(event) => setLogImportContent(event.target.value)}
                      disabled={logImportBusy}
                    />
                  </div>
                  <div className="flex items-center gap-2">
                    <Button size="sm" icon="upload_file" loading={logImportBusy} onClick={importLogs}>{translate("Import and append to the buffer")}</Button>
                    <Button size="sm" variant="outline" onClick={() => { setLogImportOpen(false); setLogImportPath(""); setLogImportContent(""); }} disabled={logImportBusy}>{translate("Cancel")}</Button>
                    <span className="ml-auto text-[11px] text-text-muted">{translate("Click Analyze now after importing to process them.")}</span>
                  </div>
                </div>
              </div>
            ) : null}
            <div className="space-y-2.5">
              {runs.map((run) => {
                // 后台评估任务：用 runtime.evaluationRunId 判断是否仍在执行。
                const isBackgroundEvaluation = run.type === "evaluation" && run.stats?.mode === "all";
                // 分析看进程内锁；评估看服务端活动 run；其余类型不判中断。
                const possiblyInterrupted = run.status === "running" && (
                  run.type === "analysis"
                    ? (!runtime.analysisRunning || run.id !== latestRunningAnalysisId)
                    : isBackgroundEvaluation
                      ? run.id !== activeEvaluationRunId
                      : false
                );
                // 区分“当前没有任务”和“已有更新任务在执行”两种遗留原因。
                const supersededRunning = possiblyInterrupted && run.type === "analysis" && runtime.analysisRunning && run.id !== latestRunningAnalysisId;
                const status = possiblyInterrupted
                  ? { label: "Possibly interrupted", tone: "red" }
                  : RUN_STATUS[run.status] || { label: run.status || "Unknown", tone: "neutral" };
                const suggestionItems = run.suggestions?.items || [];
                const pendingEvaluationModels = isBackgroundEvaluation && Array.isArray(run.stats?.pending) ? run.stats.pending : [];
                return (
                  <details key={run.id} className="group rounded-xl border border-border bg-surface-2/40 px-3 py-2.5">
                    <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                        <div className="flex min-w-0 items-start gap-2">
                          <span className="material-symbols-outlined mt-0.5 shrink-0 text-[17px] text-text-muted transition-transform group-open:rotate-180">expand_more</span>
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <Badge tone={status.tone} dot>{translate(status.label)}</Badge>
                              <Badge>{translate(RUN_TYPE_LABELS[run.type]) || run.type || translate("Run record")}</Badge>
                            </div>
                            <div className="mt-1 break-words text-sm font-medium text-text-main">{localizeServerMessage(run.summary) || (run.type === "evaluation" ? translate("Model capability probe") : run.type === "analysis" ? translate("Log rate-limit analysis") : translate("Waiting for summary"))}</div>
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center justify-between gap-2 pl-7 sm:justify-end sm:pl-0">
                          <span className="text-[11px] text-text-muted" title={formatTime(run.startedAt)}>{formatRelative(run.startedAt, clock)}</span>
                          <button
                            type="button"
                            aria-label={translate("Delete run summary")}
                            className="flex size-7 items-center justify-center rounded-lg text-text-muted hover:bg-red-500/10 hover:text-red-500"
                            onClick={(event) => {
                              event.preventDefault();
                              deleteRun(run.id);
                            }}
                          >
                            <span className="material-symbols-outlined text-[16px]">delete</span>
                          </button>
                        </div>
                      </div>
                    </summary>

                    <div className="mt-3 space-y-2 border-t border-border-subtle pt-3 text-xs text-text-muted">
                      <div className="text-[11px]">{translate("Started:")}{" "}{formatTime(run.startedAt)}{run.finishedAt ? `${translate("; ended:")} ${formatTime(run.finishedAt)}` : null}</div>
                      <div className="break-all text-[11px]">{translate("Run ID:")} {run.id}</div>
                      {run.status === "running" && run.type === "analysis" ? (
                        <div className={`rounded-lg px-2.5 py-2 leading-5 ${possiblyInterrupted ? "bg-red-500/10 text-red-600" : "bg-amber-500/10 text-amber-700 dark:text-amber-400"}`}>
                          {possiblyInterrupted
                            ? supersededRunning
                              ? translate("A newer analysis run is executing; only one analysis task is allowed per process, so this older record may be an interrupted leftover and can be deleted.")
                              : translate("No analysis task is running in this process; this record may be an interrupted state left after a service restart. Delete the summary or run analysis again.")
                            : translate("While the task is running, wait and refresh; if it stays unfinished for a long time, it may be an interrupted record left after a restart and the summary can be deleted.")}
                        </div>
                      ) : null}
                      {isBackgroundEvaluation ? (
                        <div className="space-y-1.5">
                          <div>{translateTemplate("Progress {done}/{total}", { done: run.stats?.done ?? 0, total: run.stats?.total ?? 0 })} · {translate("Failed")} {run.stats?.failed ?? 0}{run.stats?.currentModel ? ` · ${translateTemplate("Current model: {model}", { model: run.stats.currentModel })}` : ""}</div>
                          {run.stats?.resumedFrom ? <div className="text-[11px]">{translate("Continued from:")} {run.stats.resumedFrom}</div> : null}
                          {pendingEvaluationModels.length && run.status !== "running" ? (
                            <Button size="xs" variant="outline" onClick={() => resumeEvaluationRun(run)}>
                              {translate("Continue unfinished models")} ({pendingEvaluationModels.length})
                            </Button>
                          ) : null}
                        </div>
                      ) : null}
                      {run.type === "analysis" ? (
                        <div className="space-y-1">
                          <div>{translate("Cleanup:")} {run.cleanup?.status || "pending"}{translate(", removed")} {run.cleanup?.removed ?? 0} {translate("lines")}{translate("; unparsed")} {run.stats?.unparsedLines ?? 0} {translate("lines")}</div>
                          <div>
                            {translate("Diagnostics:")} {run.stats?.analyzedLines ?? 0} {translate("log lines")} · {run.stats?.diagnostics?.modelBuckets ?? run.stats?.models?.length ?? 0} {translate("model buckets")} · {run.stats?.diagnostics?.providerBuckets ?? 0} {translate("providers")} · {suggestionItems.length} {translate("suggestions")}
                            {run.stats?.diagnostics?.ignoredByScope ? ` · ${run.stats.diagnostics.ignoredByScope} ${translate("ignored by candidate scope")}` : ""}
                            {run.stats?.diagnostics?.rejectedAiSuggestions ? ` · ${run.stats.diagnostics.rejectedAiSuggestions} ${translate("AI suggestions rejected")}` : ""}
                          </div>
                          {run.stats?.diagnostics?.noSuggestionReason ? (
                            <div className="text-amber-600">
                              {translate("Why no suggestions:")} {translate(NO_SUGGESTION_REASONS[run.stats.diagnostics.noSuggestionReason] || run.stats.diagnostics.noSuggestionReason)}
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                      {run.degradation?.length ? <div className="text-amber-600">{translate("Degraded:")} {run.degradation.map((item) => localizeServerMessage(item.message || item.code)).join("; ")}</div> : null}
                      {run.error ? <div className="break-words text-red-600">{translate("Error:")} {localizeServerMessage(run.error)}</div> : null}

                      <div className="space-y-1.5">
                        {suggestionItems.map((suggestion, index) => (
                          <div key={`${suggestion.model}-${index}`} className="rounded-lg bg-surface p-2.5 text-text-main">
                            <div className="flex flex-wrap items-center gap-2">
                              <Badge tone="brand">{suggestion.source || "AI"}</Badge>
                              <span className="text-xs font-medium">{translate(SUGGESTION_TYPE_LABELS[suggestion.type]) || suggestion.type}</span>
                              <span className="min-w-0 break-all text-xs">{suggestion.model}</span>
                              {suggestion.durationSeconds ? <span className="text-[11px] text-text-muted">{suggestion.durationSeconds}s</span> : null}
                              <button type="button" className="ml-auto shrink-0 text-[11px] text-brand-500 hover:underline" onClick={() => suggestionToRule(suggestion)}>{translate("Convert to rule draft")}</button>
                            </div>
                            <div className="mt-1 break-words text-[11px] leading-5 text-text-muted">{localizeServerMessage(suggestion.reason)}</div>
                            {suggestion.evidence?.models?.length ? (
                              <div className="mt-0.5 break-words text-[10px] text-text-muted">{translate("Affected models")}: {suggestion.evidence.models.join(", ")}</div>
                            ) : null}
                          </div>
                        ))}
                        {run.suggestions?.rejected?.length ? <div className="text-amber-600">{translate("Rejected")} {run.suggestions.rejected.length} {translate("out-of-scope or invalid suggestions")}</div> : null}
                      </div>

                      {run.type === "analysis" && suggestionItems.length ? (
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => request(`/api/optimizer/runs/${run.id}/undo`, { method: "POST" })
                            .then((payload) => {
                              const failed = describeFailedActions(payload.results);
                              notify(
                                failed.count ? "warning" : "success",
                                failed.count
                                  ? `${translate("Undo complete:")} ${payload.results?.length - failed.count || 0} ${translate("done; failed:")} ${failed.count} ${translate("items:")} ${failed.details}`
                                  : translate("The request policies of this run were undone; combo configuration is unchanged"),
                              );
                              return load({ silent: true });
                            })
                            .catch((error) => notify("error", error.message, translate("Undo failed")))}
                        >
                          {translate("Undo this run's request policies")}
                        </Button>
                      ) : null}
                    </div>
                  </details>
                );
              })}
              {!runs.length ? (
                <div className="flex flex-col items-center px-6 py-12 text-center">
                  <div className="flex size-11 items-center justify-center rounded-full bg-surface-2 text-text-muted">
                    <span className="material-symbols-outlined text-[22px]">query_stats</span>
                  </div>
                  <h3 className="mt-3 text-sm font-medium text-text-main">{translate("No run summaries yet")}</h3>
                  <p className="mt-1 max-w-md text-xs leading-5 text-text-muted">{translate("Click Analyze now to produce the first rate-limit pattern; with scheduled AI analysis enabled, summaries appear automatically on the interval.")}</p>
                </div>
              ) : null}
            </div>
          </CollapsibleCard>

          <CollapsibleCard
            title={translate("Automatic Temporary Actions")}
            icon="restore"
            description={translate("Analysis turns suggestions into temporary runtime actions. They affect pre-request ordering until they expire and never modify combo configuration.")}
            summary={`${runtime.activeActions || 0} ${translate("Active actions")}`}
          >
            {/* 与请求策略规则的差异说明：避免用户误以为两处重复展示。 */}
            <div className="mb-3 space-y-1.5 rounded-xl border border-border-subtle bg-surface-2/40 px-3 py-2.5 text-[11px] leading-5 text-text-muted">
              <p><span className="font-medium text-text-main">{translate("Long-term rules")}:</span> {translate("provider-level declarations in Request Policies; confirmed by the user and kept until edited.")}</p>
              <p><span className="font-medium text-text-main">{translate("Temporary actions")}:</span> {translate("generated by analysis for a specific model (pause/reorder), carrying runId, expiry, evidence and an idempotency key.")}</p>
              <p><span className="font-medium text-text-main">{translate("Recovery and undo")}:</span> {translate("ends an action immediately and records user_override so the same event is not re-applied; combo members and manual disables are never changed.")}</p>
              <p><span className="font-medium text-text-main">{translate("Audit")}:</span> {translate("finished actions keep their reason and end time below.")}</p>
            </div>
            <div className="space-y-2">
              {activeActions.map((action) => (
                <div key={action.id} className="flex flex-col gap-2 rounded-xl border border-border p-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium text-text-main">{action.model || action.comboName}</span>
                      <Badge tone={action.status === "active" ? "amber" : "green"}>{action.type === "pause_model" ? translate("Temporary pause") : action.type === "reorder_model" ? translate("Reorder") : action.type}</Badge>
                    </div>
                    <div className="mt-1 break-words text-text-muted">
                      {localizeServerMessage(action.reason) || translate("No reason")} · {translate("Expires")} {formatTime(action.expiresAt)} · {translate("Combo")} {action.comboName || translate("Optimizer scope")}
                    </div>
                  </div>
                  <div className="flex shrink-0 gap-2">
                    {action.status === "active" ? (
                      <Button size="xs" variant="outline" loading={busy === `action-${action.id}-release`} onClick={() => actionRequest(action.id, "release")}>{translate("Early Restore")}</Button>
                    ) : null}
                    <Button size="xs" variant="ghost" loading={busy === `action-${action.id}-undo`} onClick={() => actionRequest(action.id, "undo")}>{translate("Undo")}</Button>
                  </div>
                </div>
              ))}
              {!activeActions.length ? (
                <div className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-xs leading-5 text-text-muted">
                  <p>{translate("No active or applied policies.")}</p>
                  <p className="mt-1">{translate("Manual analysis creates temporary policies only for suggestions with an authorized target; declarative rules configured in Request Policies apply directly after saving.")}</p>
                </div>
              ) : null}
              {recentRecovery.length ? (
                <div className="mt-3 border-t border-border-subtle pt-3">
                  <div className="mb-2 text-[11px] font-medium text-text-muted">{translate("Recently finished policies")}</div>
                  <div className="space-y-1.5">
                    {recentRecovery.map((action) => (
                      <div key={action.id} className="flex flex-wrap items-center gap-2 rounded-lg bg-surface-2/40 px-3 py-2 text-[11px]">
                        <span className="min-w-0 break-all font-medium text-text-main">{action.model || action.comboName}</span>
                        <Badge tone={action.status === "expired" ? "neutral" : action.status === "undone" ? "red" : "green"}>
                          {translate(action.status === "expired" ? "Expired" : action.status === "released" ? "Restored early" : action.status === "undone" ? "Undone" : "Overridden")}
                        </Badge>
                        <span className="text-text-muted">{localizeServerMessage(action.reason) || translate("No reason")}</span>
                        <span className="ml-auto text-text-muted">{formatTime(action.undoneAt || action.expiresAt)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          </CollapsibleCard>
        </div>
      ) : null}

      {activeTab === "labs" ? (
        <div className="space-y-5">
          {/* 模型工具子选项卡：组合工具 / 日志。 */}
          <SegmentedTabs
            tabs={[
              { value: "tools", label: translate("Combo Tools"), icon: "auto_awesome" },
              { value: "logs", label: translate("Logs"), icon: "receipt_long" },
            ]}
            value={labsView}
            onChange={setLabsView}
          />
          {labsView === "logs" ? (
            <CollapsibleCard
              title={translate("Generation Logs")}
              icon="receipt_long"
              description={translate("Chinese logs for the latest combo previews: tier filter, shielded providers, pre-filter exclusions, and the final selected models.")}
              action={<Button size="sm" variant="outline" icon="delete_sweep" disabled={!comboLogs.length} onClick={() => setComboLogs([])}>{translate("Clear")}</Button>}
            >
              {comboLogs.length ? (
                <ol className="space-y-1.5 font-mono text-[11px] leading-5">
                  {comboLogs.map((entry, index) => (
                    <li key={`${entry.at}-${index}`} className="flex gap-2">
                      <span className="shrink-0 tabular-nums text-text-muted">{new Date(entry.at).toLocaleTimeString("zh-CN", { hour12: false })}</span>
                      <span className="min-w-0 break-words text-text-main">{entry.text}</span>
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="text-[11px] leading-5 text-text-muted">{translate("No logs yet. Generate a combo preview in Combo Tools to see the decision log.")}</p>
              )}
            </CollapsibleCard>
          ) : (
            <div className="space-y-5">
          {/* ===== Card 0: 全局屏蔽供应商（对所有模块生效） ===== */}
          {shieldProviderOptions.length ? (
            <CollapsibleCard
              title={translate("Shield Provider")}
              icon="block"
              description={translate("Select providers to shield globally; shielded providers are hidden from reachability probe, adapter defaults, and score-based combo generation. Takes effect after saving.")}
              action={shieldedProviderSet.size ? <Badge tone="amber">{translateTemplate("{count} shielded", { count: shieldedProviderSet.size })}</Badge> : null}
            >
              <div className="flex items-center justify-between mb-3">
                <span className="text-[11px] font-medium text-text-muted">{translate("Shield providers from adapter defaults and score combos")}</span>
                <div className="flex items-center gap-2 text-[11px]">
                  <button type="button" className="text-brand-500 hover:underline" onClick={() => updateSetting("shieldedProviders", shieldProviderOptions.map((item) => canonicalProviderId(String(item.provider))))}>
                    {translate("Select all")}
                  </button>
                  <span className="text-border">|</span>
                  <button type="button" className="text-text-muted hover:text-text-main" onClick={() => updateSetting("shieldedProviders", [])}>
                    {translate("Clear")}
                  </button>
                </div>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {shieldProviderOptions.map((item) => {
                  const checked = shieldedProviderSet.has(canonicalProviderId(String(item.provider)));
                  return (
                    <label
                      key={item.provider}
                      className={`flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] ${checked ? "border-amber-500/40 bg-amber-500/10 text-amber-700" : "border-border bg-surface text-text-main hover:border-brand-500/40"}`}
                    >
                      <input
                        type="checkbox"
                        className="size-3.5 shrink-0 accent-amber-500"
                        checked={checked}
                        onChange={() => toggleShieldedProvider(item.provider)}
                      />
                      <span className="truncate">{item.name}</span>
                    </label>
                  );
                })}
              </div>
            </CollapsibleCard>
          ) : null}

          {/* ===== Card A: 可达性探针 ===== */}
          <CollapsibleCard
            title={translate("Reachability Probe")}
            icon="fact_check"
            description={translate("Sends one lightweight text request to each selected model to verify routing, auth and reachability. Records status (pass/fail/rate_limited/timeout) and latency only; no scores derived, no code/tool/vision/audio probes.")}
            action={<Badge tone="amber">{translate("Probe incurs real usage")}</Badge>}
            summary={`${probeCards.filter((model) => !model.disabled).length} ${translate("available models")}`}
          >
            <ScoreLegend />
            {/* 常驻错误条：错误码、原因、影响模型、重试和手动关闭，不自动消失。 */}
            {probeErrors.length ? (
              <div className="mb-3 space-y-1.5" role="alert" aria-label={translate("Probe errors")}>
                {probeErrors.map((entry) => (
                  <div key={entry.id} className="rounded-lg border border-red-500/30 bg-red-500/5 px-3 py-2 text-[11px]">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone="red">{translate("Error")}</Badge>
                      <span className="font-mono font-medium text-red-500">{entry.code}</span>
                      <span className="min-w-0 flex-1 break-words text-text-muted">{entry.message}</span>
                      <span className="shrink-0 tabular-nums text-text-muted">{formatTime(entry.at)}</span>
                      <button type="button" className="shrink-0 text-brand-500 hover:underline disabled:opacity-40" disabled={Boolean(busy)} onClick={() => retryProbeTargets(entry)}>{translate("Retry")}</button>
                      <button type="button" className="shrink-0 text-text-muted hover:text-text-main" onClick={() => removeProbeError(entry.id)}>{translate("Dismiss")}</button>
                    </div>
                    {entry.models?.length ? (
                      <div className="mt-1 break-all text-text-muted">{translate("Affected models")}: {entry.models.join(", ")}</div>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}
            {/* 搜索与批量操作：结果和勾选都在同一张卡片上完成。 */}
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <input
                type="search"
                value={probeQuery}
                onChange={(event) => setProbeQuery(event.target.value)}
                placeholder={translate("Search models")}
                aria-label={translate("Search models")}
                className={`${inputClassName} h-8 text-xs sm:max-w-xs`}
              />
              <div className="flex items-center gap-2 text-[11px]">
                <button
                  type="button"
                  className="text-brand-500 hover:underline disabled:opacity-40"
                  disabled={!probeCards.some((model) => !model.disabled)}
                  onClick={() => setSelectedModels((current) => [...new Set([...current, ...probeCards.filter((model) => !model.disabled).map((model) => model.id)])])}
                >
                  {translate("Select all")}
                </button>
                <span className="text-border">|</span>
                <button
                  type="button"
                  className="text-text-muted hover:text-text-main disabled:opacity-40"
                  disabled={!selectedModels.length}
                  onClick={() => setSelectedModels((current) => current.filter((id) => !probeCards.some((model) => model.id === id)))}
                >
                  {translate("Deselect all")}
                </button>
              </div>
              <span className="text-[11px] text-text-muted sm:ml-auto">{selectedModels.length} {translate("selected models")}</span>
            </div>
            {probeView.hiddenDisabledCount ? (
              <div className="mt-1 flex items-center gap-2 text-[11px] text-text-muted">
                <span>{translateTemplate("Hidden {count} disabled models", { count: probeView.hiddenDisabledCount })}</span>
                <button
                  type="button"
                  className="text-brand-500 hover:underline"
                  onClick={() => setShowDisabledProbe((current) => !current)}
                >
                  {showDisabledProbe ? translate("Hide disabled models") : translate("Show disabled models")}
                </button>
              </div>
            ) : null}
            {/* 按供应商分组的紧凑列表：不再使用内部滚动条，交给页面滚动。 */}
            <div className="mt-3">
              <GroupedModelGrid
                items={probeCards}
                emptyText={translate("No matching models. Try a different search term.")}
                selectRight
                renderGroupSelect={(provider, list) => (
                  <ProviderTriState
                    provider={provider}
                    // 禁用模型不能发起计费探针，全选和计数都只统计可选模型。
                    ids={list.filter((model) => !model.disabled).map((model) => model.id)}
                    selected={selectedModels}
                    onChange={setSelectedModels}
                    showCount
                  />
                )}
                renderItem={(model) => {
                  const checked = selectedModels.includes(model.id);
                  // 正在评估的模型行高亮，并在行内显示“正在评估”，而不是只在顶部显示进度。
                  const evaluating = evaluatingIds.includes(model.id);
                  const meta = probeStatusMeta(model.assessment?.status);
                  // 不可路由或手动禁用的模型不能发起计费探针。
                  const locked = model.disabled;
                  // 供应商内模型名用于紧凑展示。
                  const leaf = model.id.split("/").slice(1).join("/") || model.id;
                  return (
                    <label
                      key={model.id}
                      className={`flex items-center gap-2 rounded-lg border px-2 py-1.5 text-[11px] transition ${locked ? "cursor-not-allowed border-border-subtle bg-surface-2/40 opacity-50" : "cursor-pointer " + (evaluating ? "border-brand-500 bg-brand-500/10 ring-1 ring-brand-500/40" : checked ? "border-brand-500/40 bg-brand-500/5" : "border-border-subtle bg-surface")}`}
                      title={locked ? translate("Manually disabled or not routable; the probe cannot run") : model.id}
                    >
                      <input
                        type="checkbox"
                        className="size-3.5 shrink-0 accent-brand-500"
                        checked={checked}
                        disabled={locked}
                        onChange={(event) => setSelectedModels((current) => event.target.checked
                          ? [...new Set([...current, model.id])]
                          : current.filter((id) => id !== model.id))}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <span className="truncate font-medium text-text-main" title={model.id}>{leaf}</span>
                          {evaluating ? <span className="inline-flex shrink-0 items-center gap-1 rounded bg-brand-500/15 px-1.5 py-0.5 text-[10px] font-medium text-brand-500"><span className="size-1.5 animate-pulse rounded-full bg-brand-500" />{translate("Evaluating")}</span> : null}
                          {model.authorized ? <Badge>{translate("Authorized")}</Badge> : null}
                          {locked ? <Badge tone="neutral">{translate("Disabled")}</Badge> : null}
                          {/* 探针列表只展示综合评分一个徽标；图片/音频分在弹窗内编辑，不在行内展示。 */}
                          <ScoreBadge score={model.compositeScore} evaluating={evaluating} title={translate("Composite score; click to edit composite, vision and audio")} onEdit={() => openScoreEditor(model.id, model.provider)} />
                        </span>
                        <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] text-text-muted">
                          <span className={`font-medium ${meta.tone}`}>{meta.emoji} {meta.label}</span>
                          <span className="tabular-nums">{model.assessment?.latencyMs ?? "—"} ms</span>
                          {model.assessment?.errorCategory ? <span className="break-all text-red-500">{model.assessment.errorCategory}</span> : null}
                        </span>
                      </span>
                      {/* 一键禁用/启用并持久化；不可路由的模型不提供启用按钮。 */}
                      {model.notRoutable ? null : (
                        <button
                          type="button"
                          className="shrink-0 rounded border border-border px-1.5 py-0.5 text-[10px] text-text-muted hover:border-brand-500/50 hover:text-text-main"
                          onClick={(event) => {
                            // 阻止 label 的勾选行为，只执行禁用/启用。
                            event.preventDefault();
                            event.stopPropagation();
                            toggleModelDisabled(model);
                          }}
                        >
                          {model.disabled ? translate("Enable") : translate("Disable")}
                        </button>
                      )}
                    </label>
                  );
                }}
              />
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {/* 已评估判定与跳过口径：24 小时内、text 能力、pass/fail/timeout/rate_limited。 */}
              <label
                className="flex items-center gap-2 text-[11px] text-text-muted"
                title={translate("Counts as evaluated when the latest text probe within 24 hours returned pass, fail, timeout or rate_limited; uncheck to re-test every enabled model.")}
              >
                <input
                  type="checkbox"
                  className="size-3.5 accent-brand-500"
                  aria-label={translate("Skip already-evaluated reachability")}
                  checked={skipFreshProbe}
                  onChange={(event) => setSkipFreshProbe(event.target.checked)}
                />
                {translate("Skip already-evaluated reachability")}
              </label>
              <Button loading={busy === "evaluate"} onClick={evaluate}>
                {busy === "evaluate" ? translate("Evaluating…") : translate("Evaluate selected models")}
              </Button>
              {/* 全部探测：一次测完所有启用模型，仍保留上面的单个/勾选探测。 */}
              <Button variant="outline" loading={busy === "evaluate-all"} onClick={evaluateAll} disabled={busy === "evaluate-all"}>
                {busy === "evaluate-all" ? translate("Probing all…") : translate("Probe all models")}
              </Button>
              {/* 一键测试不可达模型：仅重测最近探针明确失败的模型，避免全量重试触发限流。 */}
              <Button variant="outline" loading={busy === "evaluate-unreachable"} onClick={evaluateUnreachable} disabled={busy === "evaluate-unreachable"}>
                {busy === "evaluate-unreachable" ? translate("Testing…") : translate("Test unreachable models")}
              </Button>
              {(evaluationTask?.status === "running" || evaluationTask?.status === "starting") && probeProgress ? (
                <span className="text-[11px] tabular-nums text-text-muted">
                  {translateTemplate("Progress {done}/{total}", { done: probeProgress.done, total: probeProgress.total })}
                  {evaluationTask?.currentModel ? ` · ${translateTemplate("Current model: {model}", { model: evaluationTask.currentModel })}` : ""}
                  {evaluationTask?.failed ? ` · ${translate("Failed")} ${evaluationTask.failed}` : ""}
                  {evaluatingIds.length ? ` · ${translateTemplate("Evaluating {count}", { count: evaluatingIds.length })}` : ""}
                </span>
              ) : null}
              {busy !== "evaluate-all" && probeProgress ? (
                <span className="text-[11px] tabular-nums text-text-muted">
                  {translateTemplate("Progress {done}/{total}", { done: probeProgress.done, total: probeProgress.total })}
                </span>
              ) : null}
              {evaluationTask?.status === "running" || evaluationTask?.status === "starting" ? (
                <Button size="sm" variant="ghost" onClick={cancelEvaluationTask}>{translate("Cancel")}</Button>
              ) : null}
              {(!evaluationTask || (evaluationTask.status !== "running" && evaluationTask.status !== "starting")) && latestBackgroundEvaluationRun && latestBackgroundEvaluationRun.status !== "running" ? (
                <span className="flex flex-wrap items-center gap-2 text-[11px] text-text-muted">
                  <span>{translate(RUN_STATUS[latestBackgroundEvaluationRun.status]?.label || latestBackgroundEvaluationRun.status)}: {latestBackgroundEvaluationRun.stats?.done ?? 0}/{latestBackgroundEvaluationRun.stats?.total ?? 0}</span>
                  {Array.isArray(latestBackgroundEvaluationRun.stats?.pending) && latestBackgroundEvaluationRun.stats.pending.length ? (
                    <Button size="xs" variant="outline" onClick={() => resumeEvaluationRun(latestBackgroundEvaluationRun)}>
                      {translate("Continue unfinished models")} ({latestBackgroundEvaluationRun.stats.pending.length})
                    </Button>
                  ) : null}
                </span>
              ) : null}
              <span className="text-[11px] leading-5 text-text-muted">{translate("One lightweight text request per selected model; results update on the same cards.")}</span>
            </div>
          </CollapsibleCard>

          {/* ===== Card B: 适配器默认配置（vision + audio） ===== */}
          <CollapsibleCard
            title={translate("Adapter Default Models")}
            icon="tune"
            description={translate("Configure default model pools for vision and audio adapters. Candidates come from the built-in base score table; any model can be added with the + button.")}
            action={<Button size="sm" variant="outline" icon="save" onClick={() => {
              if (Object.keys(capAdapterDraft).length === 0) return;
              request("/api/settings", { method: "PATCH", body: JSON.stringify({ capacityAdapter: capAdapterDraft }) })
                .then((payload) => {
                  setCapAdapterDraft({});
                  notify("success", translate("Adapter defaults saved"));
                  load({ silent: true });
                })
                .catch((error) => notify("error", error.message));
            }} disabled={Object.keys(capAdapterDraft).length === 0}>{translate("Save adapters")}</Button>}
          >
            {(() => {
              const currentCapacity = data?.capacityAdapter || {};
              // 可达性结论：取每个模型最近的 text 探针结果，无探针记录视为未知（不置灰）。
              const reachabilityByModel = new Map();
              for (const assessment of assessments) {
                if (assessment.capability !== "text") continue;
                const known = reachabilityByModel.get(assessment.model);
                if (!known || Date.parse(assessment.assessedAt || 0) > Date.parse(known.assessedAt || 0)) {
                  reachabilityByModel.set(assessment.model, assessment);
                }
              }
              // 探针明确失败才算不可达；限流、超时和未知都不阻断选择。
              const isUnreachable = (modelId) => {
                const assessment = reachabilityByModel.get(modelId);
                if (!assessment) return false;
                const status = String(assessment.status || "").toLowerCase();
                return status === "fail" || status === "failed" || status === "error" || status === "unsupported";
              };
              // 候选：遍历 modelOptions 用 buildCapabilityScores fallback 拿到 vision/audio 分，≥ 50 的才进候选。
              const visionCandidates = modelOptions
                .map((m) => ({ id: m.id, provider: m.provider || "", score: capabilityScoresFor(m.id, m.provider || "").vision, unreachable: isUnreachable(m.id) }))
                .filter((c) => !shieldedProviderSet.has(canonicalProviderId(String(c.provider))))
                .filter((c) => c.score != null && c.score >= 50)
                .sort((a, b) => b.score - a.score);
              const audioCandidates = modelOptions
                .map((m) => ({ id: m.id, provider: m.provider || "", score: capabilityScoresFor(m.id, m.provider || "").audio, unreachable: isUnreachable(m.id) }))
                .filter((c) => !shieldedProviderSet.has(canonicalProviderId(String(c.provider))))
                .filter((c) => c.score != null && c.score >= 50)
                .sort((a, b) => b.score - a.score);

              const toggleCapModel = (capability, modelId) => {
                const current = capAdapterDraft[capability]?.models || currentCapacity?.[capability]?.models || [];
                const exists = current.includes(modelId);
                const nextModels = exists ? current.filter((m) => m !== modelId) : [...current, modelId];
                setCapAdapterDraft((prev) => ({
                  ...prev,
                  [capability]: {
                    ...(prev[capability] || currentCapacity?.[capability] || {}),
                    models: nextModels,
                  },
                }));
              };

              const renderCapSection = (capability, label, candidates) => {
                const draftModels = capAdapterDraft[capability]?.models || currentCapacity?.[capability]?.models || [];
                // 只允许全选可达候选，不可达模型不参与批量操作。
                const selectableIds = candidates.filter((c) => !c.unreachable).map((c) => c.id);
                return (
                  <div key={capability} className="rounded-xl border border-border-subtle bg-surface-2/40 p-3">
                    <div className="mb-2 flex items-center justify-between">
                      <span className="text-sm font-semibold text-text-main">{label} ({draftModels.length} {translate("defaults")})</span>
                      {candidates.length ? (
                        <div className="flex items-center gap-2">
                          <button type="button" className="text-[11px] text-brand-500 hover:underline disabled:opacity-40" disabled={!selectableIds.length} onClick={() => {
                            // 全选：保留已选，只补充尚未选中的可达候选。
                            const all = [...new Set([...draftModels, ...selectableIds])];
                            setCapAdapterDraft((prev) => ({
                              ...prev,
                              [capability]: { ...(prev[capability] || currentCapacity?.[capability] || {}), models: all },
                            }));
                          }}>{translate("Select all")}</button>
                          <button type="button" className="text-[11px] text-text-muted hover:underline disabled:opacity-40" disabled={!draftModels.length} onClick={() => {
                            // 取消全选：清空该能力下的全部默认模型。
                            setCapAdapterDraft((prev) => ({
                              ...prev,
                              [capability]: { ...(prev[capability] || currentCapacity?.[capability] || {}), models: [] },
                            }));
                          }}>{translate("Deselect all")}</button>
                        </div>
                      ) : null}
                    </div>
                    {draftModels.length ? (
                      <div className="mb-2 flex flex-wrap gap-1">
                        {draftModels.map((m) => (
                          <span key={m} className="inline-flex items-center gap-1 rounded-full border border-border bg-surface px-2 py-0.5 text-[11px] text-text-main">
                            {m}
                            <button type="button" className="text-text-muted hover:text-red-500" onClick={() => toggleCapModel(capability, m)}>×</button>
                          </span>
                        ))}
                      </div>
                    ) : (
                      <div className="mb-2 text-[11px] text-text-muted">{translate("No defaults yet; pick from the list below.")}</div>
                    )}
                    {/* 候选列表：按供应商分组的紧凑网格，与探针/手动勾选保持一致。 */}
                    {candidates.length ? (
                      <GroupedModelGrid
                        items={candidates}
                        emptyText={translate("No built-in high-score candidates. Add any model manually from the rules tab.")}
                        renderItem={(c) => {
                          const checked = draftModels.includes(c.id);
                          const leaf = c.id.split("/").slice(1).join("/") || c.id;
                          return (
                            <label key={c.id} className={`flex items-center gap-2 rounded-lg border px-2 py-1.5 text-[11px] ${c.unreachable ? "cursor-not-allowed border-border-subtle bg-surface-2/40 opacity-50" : "cursor-pointer " + (checked ? "border-brand-500/40 bg-brand-500/5" : "border-border-subtle bg-surface")}`}>
                              <input type="checkbox" className="size-3.5 shrink-0 accent-brand-500" checked={checked} disabled={c.unreachable} onChange={() => toggleCapModel(capability, c.id)} />
                              <span className="min-w-0 flex-1">
                                <span className="flex items-center gap-1.5">
                                  <span className="truncate font-medium text-text-main" title={c.unreachable ? translate("Probe confirmed unreachable; greyed out and not selectable") : c.id}>{leaf}</span>
                                  <ScoreBadge score={c.score} onEdit={() => openScoreEditor(c.id, c.provider)} />
                                </span>
                                <span className="block truncate text-[10px] text-text-muted" title={c.id}>{c.unreachable ? translate("Unreachable") : c.id}</span>
                              </span>
                            </label>
                          );
                        }}
                      />
                    ) : (
                      <div className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-[11px] text-text-muted">{translate("No built-in high-score candidates. Add any model manually from the rules tab.")}</div>
                    )}
                  </div>
                );
              };

              return (
                <div className="space-y-3">
                  {renderCapSection("vision", translate("Vision adapter"), visionCandidates)}
                  {renderCapSection("audioInput", translate("Audio adapter"), audioCandidates)}
                </div>
              );
            })()}
          </CollapsibleCard>

          {/* ===== Card C: 按分数生成组合（快速/高级/自动） ===== */}
          <CollapsibleCard
            title={translate("Generate Combos by Score")}
            icon="auto_awesome"
            description={translate("Two tiers by composite score: Quick 70–79 and Advanced 80+; Auto accepts both. Models below 70 never enter a combo. Preview never writes until you create or update.")}
            action={<Badge>{translate("Placed below, full width")}</Badge>}
          >
            <div className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label={translate("Score dimension")} hint={translate("Only the composite score is used. Image and audio defaults are configured in Adapter Default Models below.")}>
                  {/* 分数维度固定综合，不再提供图片/音频选项。 */}
                  <div aria-label={translate("Score dimension")} className="flex h-9 items-center rounded-lg border border-border bg-surface-2/40 px-3 text-xs font-medium text-text-main">
                    {translate("Composite (overall)")}
                  </div>
                </Field>
                <Field label={translate("New combo name")} hint={translate("Auto-generated when empty")}>
                  <input
                    className={inputClassName}
                    value={comboName}
                    disabled={comboTarget === "update"}
                    placeholder={translate("Auto-generate when empty")}
                    onChange={(event) => {
                      const value = event.target.value;
                      setNameManuallyEdited(true);
                      setComboName(value);
                      setPreview((current) => current ? { ...current, name: value, nameError: null } : current);
                    }}
                  />
                </Field>
              </div>
              {/* 生成目标：新建或覆盖更新现有组合。 */}
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label={translate("Generate target")}>
                  <select
                    className={inputClassName}
                    value={comboTarget}
                    onChange={(event) => {
                      setComboTarget(event.target.value);
                      setTargetComboId("");
                      clearPreview();
                    }}
                  >
                    <option value="create">{translate("Create as new combo")}</option>
                    <option value="update">{translate("Update existing combo")}</option>
                  </select>
                </Field>
                {comboTarget === "update" ? (
                  <Field label={translate("Target combo to update")} hint={translate("Members of the selected combo will be overwritten by this preview; name and other settings stay unchanged. Only text/general combos are listed.")}>
                    <select
                      className={inputClassName}
                      value={targetComboId}
                      onChange={(event) => {
                        setTargetComboId(event.target.value);
                        clearPreview();
                      }}
                    >
                      <option value="">{translate("Select a combo")}</option>
                      {targetComboOptions.map((combo) => (
                        <option key={combo.id} value={combo.id}>{combo.name} ({combo.models?.length || 0})</option>
                      ))}
                      {/* 历史选择指向媒体组合时保留显示，方便用户看清当前值，但提交会被拒绝。 */}
                      {targetCombo && targetComboIsMedia ? (
                        <option value={targetCombo.id}>{targetCombo.name} ({targetCombo.models?.length || 0}) · {translate("Media combo, not updatable")}</option>
                      ) : null}
                    </select>
                  </Field>
                ) : null}
              </div>
              {comboTarget === "update" && targetCombo ? (
                targetComboIsMedia ? (
                  <div className="rounded-xl border border-red-500/20 bg-red-500/5 px-3 py-2 text-[11px] leading-5 text-red-600 dark:text-red-400">
                    {translate("This combo is marked as a media combo (image/audio/video or another non-text kind), so the optimizer cannot overwrite it. Choose a text/general combo.")}
                  </div>
                ) : (
                  <div className="rounded-xl border border-brand-500/20 bg-brand-500/5 px-3 py-2 text-[11px] leading-5 text-brand-700 dark:text-brand-300">
                    {translate("Will update")}: <span className="font-medium">{targetCombo.name}</span> · {targetCombo.models?.length || 0} {translate("models")}
                  </div>
                )
              ) : null}
              {/* 生成标准：档位过滤之外，只保留每供应商上限和总数上限。 */}
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label={translate("Max models per provider")} hint={translate("Includes the provider representative; auto-expands max total models when raised high")}>
                  <input
                    type="number"
                    min="1"
                    max="100"
                    className={inputClassName}
                    value={comboMaxPerProvider}
                    onChange={(event) => {
                      const nextProvider = event.target.value;
                      // 调大每供应商上限时，自动同步放大总数上限，避免 silent clamp。
                      const providerNum = Number(nextProvider);
                      const totalNum = Number(comboMaxTotal);
                      if (Number.isFinite(providerNum) && providerNum > 0 && (!Number.isFinite(totalNum) || totalNum < providerNum)) {
                        setComboMaxTotal(String(providerNum));
                      }
                      setComboMaxPerProvider(nextProvider);
                      clearPreview();
                    }}
                  />
                </Field>
                <Field label={translate("Max total models")} hint={translate("Hard cap on combo members")}>
                  <input
                    type="number"
                    min="1"
                    max="100"
                    className={inputClassName}
                    value={comboMaxTotal}
                    onChange={(event) => {
                      setComboMaxTotal(event.target.value);
                      clearPreview();
                    }}
                  />
                </Field>
              </div>
              <Field label={translate("Candidate model scope")}>
                <select
                  className={inputClassName}
                  value={workbenchSource}
                  onChange={(event) => {
                    setWorkbenchSource(event.target.value);
                    clearPreview();
                  }}
                >
                  <option value="authorized">{translate("Members of authorized combos")}</option>
                  <option value="selected">{translate("Manually selected models")}</option>
                </select>
              </Field>
              {workbenchSource === "selected" ? (
                <ModelPicker
                  onEditScore={openScoreEditor}
                  models={modelOptions}
                  selected={workbenchModels}
                  maxPerProvider={comboProviderLimit}
                  onChange={(next) => {
                    setWorkbenchModels(next);
                    clearPreview();
                  }}
                />
              ) : (
                authorizedComboNames.length ? (
                  <div className="rounded-xl border border-border-subtle bg-surface-2/40 px-3 py-2.5 text-[11px] leading-5 text-text-muted">
                    {translate("Uses the most recently saved")} {authorizedComboNames.length} {translate("authorized combos")}: {authorizedComboNames.join(", ")}
                  </div>
                ) : (
                  <div className="rounded-xl border border-amber-500/20 bg-amber-500/5 px-3 py-2.5 text-[11px] leading-5 text-amber-700 dark:text-amber-400">
                    {translate("No combo is authorized yet. Grant access in Basic settings.")}
                  </div>
                )
              )}

              {/* 两个分数档位 + 自动档：快速 70–79、高级 80+、自动 70+，低于 70 不参与。 */}
              <div className="rounded-xl border border-border-subtle bg-surface-2/40 p-3">
                <p className="mb-2 text-[11px] font-medium text-text-muted">{translate("Choose a tier:")}</p>
                <div className="grid gap-2 sm:grid-cols-3">
                  {[
                    { value: "fast", label: translate("Quick tier (70–79)") },
                    { value: "advanced", label: translate("Advanced tier (80+)") },
                    { value: "auto", label: translate("Auto tier (70+)") },
                  ].map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      disabled={busy === "preview"}
                      aria-pressed={scoreTier === option.value}
                      className={`rounded-lg border bg-surface px-3 py-2 text-left text-xs transition hover:border-brand-500/50 hover:bg-brand-500/5 disabled:opacity-50 ${scoreTier === option.value ? "border-brand-500/60 ring-1 ring-brand-500/30" : "border-border"}`}
                      onClick={() => {
                        // 两个档位都沿用现有每供应商/总数上限，额外备用固定为默认值。
                        setMemberPolicy("2");
                        generatePreview(option.value);
                      }}
                    >
                      <div className="font-medium text-text-main">{option.label}</div>
                    </button>
                  ))}
                </div>
              </div>

              {preview ? (
                <div className="space-y-3 rounded-xl border border-border-subtle p-3 text-xs" data-preview-list>
                  {preview.nameError ? <div className="rounded-lg bg-red-500/10 px-2.5 py-2 text-red-600">{localizeServerMessage(preview.nameError)}</div> : null}
                  <div className="flex flex-wrap items-center gap-2 text-text-muted">
                    <Badge tone={preview.models?.length ? "green" : "red"}>{preview.models?.length || 0} {translate("selected models")}</Badge>
                    {preview.selectionPolicy ? <Badge tone="brand">{preview.selectionPolicy.providerCount} {translate("providers")}</Badge> : null}
                    {preview.selectionPolicy ? <Badge tone="amber">{translate("Decision cost")} {translate(DECISION_COST_LABELS[preview.selectionPolicy.decisionCostLevel]) || translate("Unknown")}</Badge> : null}
                  </div>
                  {preview.selectionPolicy?.note ? (
                    <div className="rounded-lg bg-brand-500/10 px-2.5 py-2 text-[11px] leading-5 text-brand-700 dark:text-brand-300">
                      {translate(preview.selectionPolicy.note)}
                    </div>
                  ) : null}
                  {/* 生成结果与可达性探针一致：按供应商分组、多行多列，不设内部滚动条，随页面滚动。 */}
                  <p className="text-[10px] leading-4 text-text-muted">{translate("Click a column header to sort candidates; score ties keep their original order. Generated combos always follow sort value from high to low.")}</p>
                  {/* 列头排序：分数/供应商/模型，点击同一列切换升降序并显示方向指示器。 */}
                  <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={translate("Sort candidates")}>
                    <span className="mr-1 text-[10px] text-text-muted">{translate("Sort candidates")}</span>
                    {[
                      { key: "score", label: "Score" },
                      { key: "provider", label: "Provider" },
                      { key: "model", label: "Model" },
                    ].map((column) => {
                      const active = candidateSort.key === column.key;
                      return (
                        <button
                          key={column.key}
                          type="button"
                          aria-pressed={active}
                          title={active ? (candidateSort.direction === "asc" ? translate("Ascending") : translate("Descending")) : translate(column.label)}
                          className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[10px] transition ${active ? "border-brand-500/40 bg-brand-500/10 text-brand-600 dark:text-brand-300" : "border-border bg-surface text-text-muted hover:text-text-main"}`}
                          onClick={() => setCandidateSort((current) => nextSortState(current, column.key))}
                        >
                          {translate(column.label)}
                          <span aria-hidden="true">{active ? (candidateSort.direction === "asc" ? "▲" : "▼") : "↕"}</span>
                        </button>
                      );
                    })}
                  </div>
                  {/* 分组全选沿用每供应商上限，避免把超出上限的候选伪装成会写入的成员。 */}
                  <p className="text-[10px] leading-4 text-text-muted">{translateTemplate("Each provider allows at most {limit} models in this list; select all keeps extra models unselected.", { limit: comboProviderLimit })}</p>
                  <GroupedModelGrid
                    items={previewReasonsSorted.map((reason) => ({
                      ...reason,
                      provider: reason.provider || String(reason.model || "").split("/")[0] || "—",
                    }))}
                    emptyText={translate("No models match the current tier; adjust the tier or candidate scope.")}
                    sortGroups={() => 0}
                    renderGroupSelect={(provider, list) => (
                      <ProviderTriState
                        provider={provider}
                        ids={list.map((reason) => reason.model)}
                        selected={preview.models || []}
                        onChange={(next) => updatePreviewModels(() => next)}
                        limit={comboProviderLimit}
                      />
                    )}
                    renderGroupHeader={(provider) => {
                      const total = providerQuotaTotal(provider);
                      return total != null ? (
                        <span className="rounded-full border border-brand-500/20 bg-brand-500/5 px-1.5 py-0.5 tabular-nums text-[10px] text-brand-700 dark:text-brand-300" title={translate("Provider quota total from the quota tracker")}>
                          {translate("Quota")} {total.toLocaleString()}
                        </span>
                      ) : null;
                    }}
                    renderItem={(reason) => {
                      const selected = reason.selected !== false && preview.models?.includes(reason.model);
                      const leaf = reason.leafName || String(reason.model).split("/").slice(1).join("/") || reason.model;
                      // 能力分：展示用，决定档位徽标颜色和档位筛选；缺失时显示默认分。
                      const capabilityScore = reason.score ?? DEFAULT_SORT_VALUE;
                      // 排序值：路由优先级，可独立编辑，默认等于能力分。
                      const sortValue = Math.round(resolveSortValue(reason));
                      return (
                        <div key={reason.model} className={`rounded-lg border p-2 text-[11px] text-text-main ${selected ? "border-brand-500/20 bg-brand-500/5" : "border-border-subtle bg-surface-2/30 opacity-75"}`}>
                          <div className="flex items-center gap-2">
                            <input
                              type="number"
                              min="0"
                              step="1"
                              aria-label={translate("Sort value")}
                              title={translate("Sort value (ascending; smaller numbers rank first; ties keep the original order)")}
                              // 默认显示评估分或 60；手动编辑值优先，清空后回到默认值。
                              value={previewSortValues[reason.model] ?? sortValue}
                              onChange={(event) => {
                                const raw = event.target.value;
                                setPreviewSortValues((current) => {
                                  const next = { ...current };
                                  if (raw === "") delete next[reason.model];
                                  else next[reason.model] = raw;
                                  return next;
                                });
                              }}
                              className="h-6 w-10 shrink-0 rounded border border-border bg-surface px-1 text-center text-[10px] tabular-nums text-text-main"
                            />
                            <input type="checkbox" className="size-3.5 shrink-0 accent-brand-500" checked={selected} onChange={() => togglePreviewModel(reason.model)} />
                            <span className="min-w-0 flex-1">
                              <span className="flex items-center gap-1.5">
                                <span className="truncate font-medium" title={reason.model}>{leaf}</span>
                                <Badge tone={capabilityScore >= 80 ? "green" : capabilityScore >= 60 ? "brand" : "amber"}>{translate("Score")} {Math.round(capabilityScore)}</Badge>
                                <Badge tone={selected ? "green" : "neutral"}>{selected ? translate("Included") : translate("Not included")}</Badge>
                              </span>
                              <span className="block truncate text-[10px] text-text-muted" title={reason.model}>{reason.model}</span>
                            </span>
                          </div>
                          {reason.skills?.length ? (
                            <div className="mt-1 flex flex-wrap gap-1">
                              {reason.skills.map((skill) => (
                                <span key={`${skill.capability}-${skill.level}`} className="rounded bg-surface-3 px-1.5 py-0.5 text-[10px] text-text-muted">
                                  {translate(SKILL_LABELS[skill.capability]) || skill.capability} · {translate(SKILL_LEVELS[skill.level]?.label) || skill.level}
                                </span>
                              ))}
                            </div>
                          ) : null}
                          {reason.selectionReason ? <div className="mt-1 text-[10px] leading-4 text-text-muted">{localizeServerMessage(reason.selectionReason)}</div> : null}
                        </div>
                      );
                    }}
                  />
                  {comboTarget === "update" ? (
                    <Button
                      fullWidth
                      loading={busy === "update-combo"}
                      disabled={!preview.models?.length || !targetCombo || targetComboIsMedia}
                      onClick={updateExistingCombo}
                    >
                      {targetCombo ? translateTemplate("Update combo {name}", { name: targetCombo.name }) : translate("Select a combo")}
                    </Button>
                  ) : (
                    <Button fullWidth loading={busy === "create-combo"} disabled={!preview.models?.length || !!preview.nameError} onClick={createCombo}>
                      {preview.name?.trim() ? translate("Create as new combo") : translate("Create with auto name")}
                    </Button>
                  )}
                </div>
              ) : (
                <div className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-xs leading-5 text-text-muted">
                  {translate('Preview is generated after choosing a tier. It never writes to the database until you click "Create".')}
                </div>
              )}
            </div>
          </CollapsibleCard>
            </div>
          )}
        </div>
      ) : null}

      {/* ===== 模型分数编辑弹窗 ===== */}
      <Modal
        isOpen={Boolean(scoreEditor)}
        onClose={() => setScoreEditor(null)}
        title={translate("Edit model scores")}
        size="sm"
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            <Button size="sm" variant="ghost" onClick={resetModelScore} disabled={busy === "score"}>{translate("Reset to defaults")}</Button>
            <div className="flex gap-2">
              <Button size="sm" variant="ghost" onClick={() => setScoreEditor(null)}>{translate("Cancel")}</Button>
              <Button size="sm" icon="save" onClick={saveScoreEditor} loading={busy === "score"}>{translate("Save scores")}</Button>
            </div>
          </div>
        }
      >
        {scoreEditor ? (
          <div className="space-y-3 text-xs">
            <p className="break-all font-medium text-text-main">{scoreEditor.modelId}</p>
            <p className="text-text-muted">{translate("Scores are stored in optimizer settings and override assessment records and built-in defaults. Leave a field empty to keep the existing value.")}</p>
            {[["composite", translate("Composite score")], ["vision", translate("Vision score")], ["audio", translate("Audio score")]].map(([key, label]) => (
              <label key={key} className="block">
                <span className="mb-1 block text-[11px] text-text-muted">{label}</span>
                <input
                  type="number"
                  min="0"
                  max="100"
                  step="1"
                  aria-label={label}
                  value={scoreEditor[key]}
                  onChange={(event) => setScoreEditor((current) => ({ ...current, [key]: event.target.value }))}
                  className={`${inputClassName} h-9 text-sm`}
                />
              </label>
            ))}
            {scoreEditor.error ? <p className="break-words text-red-500">{scoreEditor.error}</p> : null}
          </div>
        ) : null}
      </Modal>

      {/* ===== 新增手动规则弹窗 ===== */}
      <Modal
        isOpen={Boolean(ruleDraft)}
        onClose={() => setRuleDraft(null)}
        title={translate("Add Manual Rule")}
        size="lg"
        closeOnOverlay
        footer={
          <div className="flex w-full flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <span className="text-[11px] text-text-muted">{translate("A rule only matches models of the selected provider; changes take effect after saving.")}</span>
            <div className="flex shrink-0 gap-2 sm:justify-end">
              <Button size="sm" variant="ghost" onClick={() => setRuleDraft(null)}>{translate("Cancel")}</Button>
              <Button size="sm" icon="add" disabled={!ruleDraft?.provider} onClick={confirmAddRule}>{translate("Add rule")}</Button>
            </div>
          </div>
        }
      >
        {ruleDraft ? (
          <div className="space-y-3">
            <Field label={translate("Rule name")}>
              <input
                aria-label={translate("Rule name")}
                className={inputClassName}
                value={ruleDraft.name}
                onChange={(event) => setRuleDraft((current) => ({ ...current, name: event.target.value }))}
              />
            </Field>
            <Field label={translate("Target provider")} hint={translate("Only providers with configured accounts or credentials are listed; a rule matches models by provider.")}>
              <ProviderSelect
                ariaLabel={translate("Target provider")}
                options={configuredProviders}
                value={ruleDraft.provider}
                onChange={(provider) => setRuleDraft((current) => ({ ...current, provider }))}
              />
            </Field>
            {!configuredProviders.length ? (
              <p className="text-[11px] leading-5 text-amber-600">{translate("No provider has configured accounts or credentials yet. Add an account on the providers page before creating a rule.")}</p>
            ) : null}
            <Field label={translate("Action")} hint={translate(RULE_ACTIONS[ruleDraft.action]?.description)}>
              <select
                aria-label={translate("Action")}
                className={inputClassName}
                value={ruleDraft.action}
                onChange={(event) => setRuleDraft((current) => ({ ...current, action: event.target.value }))}
              >
                {Object.entries(RULE_ACTIONS).map(([value, meta]) => <option key={value} value={value}>{translate(meta.label)}</option>)}
              </select>
            </Field>
            {actionUsesWeight(ruleDraft.action) ? (
              <Field label={translate("Sorting weight (0–100)")} hint={translate("50 means a 50-point score shift; Prefer moves matching models earlier, Demote moves them later.")}>
                <input
                  aria-label={translate("Sorting weight (0–100)")}
                  type="number"
                  min="0"
                  max="100"
                  className={inputClassName}
                  value={ruleDraft.weight}
                  onChange={(event) => setRuleDraft((current) => ({ ...current, weight: Math.max(0, Math.min(100, Number(event.target.value) || 0)) }))}
                />
              </Field>
            ) : null}
            {actionUsesCooldown(ruleDraft.action) ? (
              <Field label={translate("Rate-limit window (seconds)")} hint={translate("0 follows the provider's live signal: Retry-After, or base × multiplier^(n-1) capped by max. A positive value excludes the provider for exactly that many seconds from the moment you save or re-enable the rule, then restores it automatically.")}>
                <input
                  aria-label={translate("Rate-limit window (seconds)")}
                  type="number"
                  min="0"
                  max="2592000"
                  className={inputClassName}
                  value={ruleDraft.cooldownSeconds}
                  onChange={(event) => setRuleDraft((current) => ({ ...current, cooldownSeconds: Math.max(0, Math.min(2592000, Number(event.target.value) || 0)) }))}
                />
              </Field>
            ) : null}
            {!actionUsesWeight(ruleDraft.action) && !actionUsesCooldown(ruleDraft.action) ? (
              <p className="text-[11px] leading-5 text-text-muted">{translate("This action does not use a sorting weight.")}</p>
            ) : null}
            {!ruleDraft.provider ? (
              <p className="text-[11px] leading-5 text-amber-600">{translate("Select a provider to enable Add rule; a rule without a provider never matches a model.")}</p>
            ) : null}
          </div>
        ) : null}
      </Modal>

      {/* ===== 生成策略弹窗 ===== */}
      <Modal
        isOpen={issuesOpen}
        onClose={() => setIssuesOpen(false)}
        title={translate("Generate policies for these providers")}
        size="2xl"
        closeOnOverlay
        footer={
          <div className="flex w-full items-center justify-between gap-3">
            <span className="text-[11px] text-text-muted">
              {translate("Checked items convert to provider-level policy rules and take effect after saving.")}
            </span>
            <div className="flex gap-2">
              <Button size="sm" variant="ghost" onClick={() => setIssuesOpen(false)}>{translate("Cancel")}</Button>
              <Button size="sm" icon="check" onClick={confirmIssues}>{translate("Confirm and generate policies")}</Button>
            </div>
          </div>
        }
      >
        {issuesLoading ? (
          <div className="flex items-center justify-center py-12 text-sm text-text-muted">
            <span className="material-symbols-outlined mr-2 animate-spin text-[18px]">progress_activity</span>
            {translate("Merging historical logs and live rate-limit state…")}
          </div>
        ) : issuesPayload?.providers?.length ? (
          <div className="max-h-[65vh] overflow-y-auto pr-2 custom-scrollbar">
            <div className="mb-3 rounded-lg border border-brand-500/20 bg-brand-500/5 px-3 py-2 text-[11px] text-brand-700 dark:text-brand-300">
              {localizeServerMessage(issuesPayload.summary)}
              {/* 日志窗口与归档来源：解释“最近 N 小时为什么没有历史信号”，不只给一个空列表。 */}
              <p className="mt-1 text-text-muted">
                {issuesPayload.newestLogAt
                  ? translateTemplate("Log window: {window} · newest log line: {newest}", { window: issuesWindowLabel, newest: formatTime(issuesPayload.newestLogAt) })
                  : translate("No archived log lines yet; only the live console buffer is used.")}
              </p>
              {/* 归档最新时间早于窗口起点时给出明确原因，避免被误判为分析失败。 */}
              {issuesPayload.newestLogAt && issuesPayload.recentWindowStart && Date.parse(issuesPayload.newestLogAt) < Date.parse(issuesPayload.recentWindowStart) ? (
                <p className="mt-1 text-amber-600 dark:text-amber-400">
                  {translateTemplate("The newest log line ({newest}) is earlier than the window start ({start}); this window has no historical signals. Live rate-limit state is still merged.", {
                    newest: formatTime(issuesPayload.newestLogAt),
                    start: formatTime(issuesPayload.recentWindowStart),
                  })}
                </p>
              ) : null}
            </div>
            {/* 供应商维度两列网格，避免每个供应商占一整行。 */}
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {issuesPayload.providers.map((providerGroup) => (
              <div key={providerGroup.provider} className="rounded-xl border border-border bg-surface">
                <div className="flex items-center gap-2 border-b border-border-subtle px-3 py-2">
                  <span className="text-sm font-semibold text-text-main">{getProviderDisplayName(providerGroup.provider)}</span>
                  <Badge tone="neutral">{providerGroup.issues.length} {translate("issues")}</Badge>
                </div>
                <div className="grid grid-cols-1 gap-2 p-3">
                  {providerGroup.issues
                    .map((issue, index) => ({ issue, index }))
                    // 待观察(observe)建议排到最后，其余保持原有顺序稳定不变。
                    .sort((a, b) => ((a.issue.defaultAction === "observe") ? 1 : 0) - ((b.issue.defaultAction === "observe") ? 1 : 0))
                    .map(({ issue, index }) => {
                    const key = `${providerGroup.provider}|${index}`;
                    const sel = issueSelections[key] || { selected: false, action: issue.defaultAction || "avoid", weight: issue.defaultWeight || 30, priority: issue.defaultPriority || 100, cooldownSeconds: Number(issue.defaultCooldownSeconds) || 0 };
                    const tone = issue.source === "rate_limit" ? "amber" : issue.confidence === "high" ? "green" : "neutral";
                    return (
                      <div key={index} className={`rounded-lg border px-3 py-2.5 ${sel.selected ? "border-brand-500/40 bg-brand-500/5" : "border-border-subtle"}`}>
                        <div className="flex items-start gap-2">
                          <input type="checkbox" className="mt-1 size-4 shrink-0 accent-brand-500" checked={sel.selected} onChange={(event) => toggleIssue(providerGroup.provider, index, { selected: event.target.checked })} />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge tone={tone}>{translate(issue.source === "rate_limit" ? "Live rate limit" : issue.confidence === "high" ? "High confidence" : "Reference")}</Badge>
                              <Badge>{translate(RULE_ACTIONS[issue.defaultAction]?.label) || issue.defaultAction || translate("Observe")}</Badge>
                              {issue.source === "rate_limit" ? <Badge tone="amber">{translate("Cooling down")}</Badge> : null}
                            </div>
                            <p className="mt-1 text-[12px] leading-5 text-text-main">{localizeServerMessage(issue.title)}</p>
                            {issue.summary ? <p className="mt-1 text-[11px] text-text-muted">{localizeServerMessage(issue.summary)}</p> : null}
                            {/* 选中后可调整动作和强度 */}
                            {sel.selected ? (
                              <div className="mt-2 flex flex-wrap items-center gap-2">
                                <span className="text-[11px] text-text-muted">{translate("Action:")}</span>
                                <select className={inputClassName.replace("h-9", "h-8") + " w-auto min-w-[100px]"} value={sel.action} onChange={(event) => toggleIssue(providerGroup.provider, index, { action: event.target.value })}>
                                  {Object.entries(RULE_ACTIONS).map(([value, meta]) => (
                                    <option key={value} value={value}>{translate(meta.label)}</option>
                                  ))}
                                </select>
                                {/* 只有 prefer/avoid 使用排序权重；限流展示按时长排除的窗口。 */}
                                {actionUsesWeight(sel.action) ? (
                                  <>
                                    <span className="ml-2 text-[11px] text-text-muted">{translate("Sorting weight:")}</span>
                                    <input type="number" min="0" max="100" aria-label={translate("Sorting weight")} className={inputClassName.replace("h-9", "h-8") + " w-20"} value={sel.weight} onChange={(event) => toggleIssue(providerGroup.provider, index, { weight: Math.max(0, Math.min(100, Number(event.target.value) || 0)) })} />
                                  </>
                                ) : actionUsesCooldown(sel.action) ? (
                                  <>
                                    <span className="ml-2 text-[11px] text-text-muted">{translate("Rate-limit window (seconds)")}</span>
                                    <input type="number" min="0" max="2592000" aria-label={translate("Rate-limit window (seconds)")} className={inputClassName.replace("h-9", "h-8") + " w-24"} value={Math.max(0, Number(sel.cooldownSeconds) || 0)} onChange={(event) => toggleIssue(providerGroup.provider, index, { cooldownSeconds: Math.max(0, Math.min(2592000, Number(event.target.value) || 0)) })} />
                                    <span className="text-[11px] leading-5 text-text-muted">{translate("Estimated from the live signal; 0 follows it automatically.")}</span>
                                  </>
                                ) : (
                                  <span className="ml-2 text-[11px] leading-5 text-text-muted">{translate(RULE_ACTIONS[sel.action]?.description)}</span>
                                )}
                              </div>
                            ) : null}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
            </div>
          </div>
        ) : (
          <div className="rounded-xl border border-dashed border-border px-6 py-12 text-center text-xs leading-5 text-text-muted">
            <p>{translate("No problem signals found for any provider.")}</p>
            <p className="mt-1">{translate("Recent logs may show no clear anomaly and no live rate-limit state.")}</p>
          </div>
        )}
      </Modal>

      {dirty ? (
        <div className="fixed inset-x-4 bottom-4 z-40 mx-auto flex max-w-xl items-center justify-between gap-3 rounded-2xl border border-border bg-surface/95 px-3 py-2.5 shadow-[0_12px_40px_rgba(0,0,0,0.18)] backdrop-blur-md lg:left-auto lg:right-8 lg:mx-0 lg:w-[520px]">
          <div className="flex min-w-0 items-center gap-2 text-xs">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-amber-500/10 text-amber-600">
              <span className="material-symbols-outlined text-[17px]">edit_note</span>
            </span>
            <div className="min-w-0">
              <div className="font-medium text-text-main">{translate("Unsaved setting changes")}</div>
              <div className="truncate text-[11px] text-text-muted">{translate("Changes take effect immediately after saving; unsaved content does not affect request routing.")}</div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button size="sm" variant="ghost" onClick={discardChanges} disabled={busy === "save"}>{translate("Revert")}</Button>
            <Button size="sm" icon="save" loading={busy === "save"} onClick={saveSettings}>{translate("Save Settings")}</Button>
          </div>
        </div>
      ) : null}

      {/* 统一确认弹窗：替代浏览器原生 confirm，样式与页面一致。 */}
      <ConfirmModal
        isOpen={Boolean(confirmDialog)}
        onClose={() => settleConfirm(false)}
        onConfirm={() => settleConfirm(true)}
        title={confirmDialog?.title || translate("Confirm")}
        message={confirmDialog?.message || ""}
        confirmText={confirmDialog?.confirmText || translate("Confirm")}
        cancelText={translate("Cancel")}
        variant={confirmDialog?.variant || "primary"}
      />
    </div>
  );
}

// 标签导航单独封装，保持主组件 JSX 更清晰。
// sticky 只用于页面顶部主选项卡；模型工具内的子选项卡保持原布局。
function SegmentedTabs({ tabs, value, onChange, runningCount, ruleCount, sticky = false }) {
  const tablist = (
    <div role="tablist" aria-label={translate("Optimizer settings sections")} className="flex w-full items-center gap-1 overflow-x-auto rounded-[12px] bg-surface-2 p-1 custom-scrollbar sm:w-fit">
      {tabs.map((tab) => {
        const active = value === tab.value;
        // 运行记录显示进行中数量，策略页显示规则总数。
        const count = tab.value === "runs" ? runningCount : tab.value === "rules" ? ruleCount : 0;
        return (
          <button
            key={tab.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(tab.value)}
            className={`flex h-9 shrink-0 items-center gap-1.5 rounded-[9px] px-3 text-xs font-medium transition-all sm:px-4 sm:text-sm ${active ? "bg-surface text-text-main shadow-sm" : "text-text-muted hover:text-text-main"}`}
          >
            <span className="material-symbols-outlined text-[16px]">{tab.icon}</span>
            {translate(tab.label)}
            {count ? <span className={`rounded-full px-1.5 py-0.5 text-[10px] ${active ? "bg-brand-500/10 text-brand-600" : "bg-surface-3 text-text-muted"}`}>{count}</span> : null}
          </button>
        );
      })}
    </div>
  );
  if (!sticky) return tablist;
  // 吸顶容器：DashboardLayout 的滚动容器不会裁剪 sticky，背景/模糊/底部分隔线避免内容透出。
  return (
    <div className="sticky top-0 z-30 border-b border-border-subtle bg-bg/90 py-2 backdrop-blur">
      {tablist}
    </div>
  );
}
