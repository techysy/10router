"use client";

// 智能路由面板：基础设置、请求策略、规则引擎和控制台日志。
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
// 智能路由专用日志视图：只展示路由决策，不复用官方控制台日志组件。
import OptimizerLogView from "@/app/(dashboard)/dashboard/optimizer/OptimizerLogView";
// 规则引擎面板：作为智能路由下的一个页签，不再单独占一页。
import RuleEngineClient from "@/app/(dashboard)/dashboard/optimizer/rules/RuleEngineClient";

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
  // 规则引擎合并为同级页签：规则列表和分析记录各占一个页签。
  { value: "engine", label: "Rule Engine", icon: "account_tree" },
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


// 分析没有产生建议时的明确原因，避免运行记录只显示一句“无建议”。
const NO_SUGGESTION_REASONS = {
  no_logs: "The console buffer is empty; import external logs or wait for real request logs before analyzing",
  no_parseable_events: "No rate-limit, queue, quota or failure events were recognized in the buffer",
  filtered_by_scope: "All detected providers are outside the authorized combo scope; authorize a combo or select that provider",
  below_threshold: "Signals were found but below the pause thresholds (for example a single transient failure)",
};



// AI 建议类型的中文标签。
const SUGGESTION_TYPE_LABELS = {
  pause_model: "Temporary pause",
  reorder_model: "Reorder",
  observe: "Continue observing",
};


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
  // 授权组合搜索词。
  const [comboQuery, setComboQuery] = useState("");
  // 已展开高级参数的规则 ID。
  const [expandedRules, setExpandedRules] = useState([]);
  // 新增手动规则弹窗的草稿；null 表示关闭，确认后才写入规则列表。
  const [ruleDraft, setRuleDraft] = useState(null);
  // 相对时间在挂载后取得浏览器时钟，并每分钟刷新一次。
  const [clock, setClock] = useState(null);
  // 分组视图中已展开的供应商卡片 key。
  // 供应商策略卡片默认全部展开；这里只记录用户手动收起的供应商，刷新/保存都不会重置。
  const [collapsedProviders, setCollapsedProviders] = useState([]);
  // 需要确认的是，前面是否已经 return 过？——React hooks 顺序必须稳定，不能在任何条件 return 之后加新 hooks。
  // 语言切换触发器：setLocaleTick 在 onLocaleChange 回调里被调用，强制组件 re-render。
  // 使用解构空值占位（[, setter]）是官网模块的一致模式，避免 ESLint 报"声明未使用"。
  const [, setLocaleTick] = useState(0);
  // 请求序号用于忽略过期的并发刷新响应。
  const loadSequence = useRef(0);
  // 只读 load() 的卸载取消控制器；评估请求本身不使用 AbortController。
  const loadAbortRef = useRef(null);
  // 防止异步轮询在组件卸载后继续 setState。
  const mountedRef = useRef(true);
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
  // 已保存的授权名单才是后端实际使用的范围，未保存草稿不参与工作台请求。
  const authorizedComboNames = savedSettings?.comboNames || EMPTY_ARRAY;


  // 授权组合搜索过滤。
  const filteredCombos = useMemo(() => {
    const keyword = comboQuery.trim().toLowerCase();
    return combos.filter((combo) => !keyword || combo.name.toLowerCase().includes(keyword));
  }, [combos, comboQuery]);

  // 分析模型选择的可选模型：只用于基础设置里的 datalist 提示。
  const modelOptions = useMemo(() => (data?.models || []).map((model) => ({ ...model })), [data?.models]);




  // 运行记录和统计数据；保持数组引用稳定，避免恢复 effect 每次渲染重复触发。
  const assessments = data?.assessments || [];
  const rules = settings?.rules || [];
  // 运行时调度信息在加载占位之后也可安全使用空对象兜底。
  const runtime = data?.runtime || {};
  // 规则命中统计（进程内累计）：用于证明 observe 规则确实命中了哪些模型。
  const ruleHitMap = useMemo(() => new Map((runtime.ruleHits || []).map((item) => [item.id, item])), [runtime.ruleHits]);
  // 服务端仍在执行的评估任务 runId；用于区分后台运行和遗留中断。

  // 用供应商 id 在注册表查友好名；模块级 helper 统一处理 id/alias/display.name。
  const getProviderDisplayName = providerDisplayName;

  // 语言切换订阅：切换后 setLocaleTick 触发 re-render，所有 translate() 重新求值。
  useEffect(() => {
    const unsubscribe = onLocaleChange(() => setLocaleTick((t) => t + 1));
    return unsubscribe;
  }, []);

  // 旧入口兼容：?tab=labs 重定向到模型工具；?tab=engine 由独立的规则页跳转而来。
  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const tab = params.get("tab");
    if (tab === "labs") {
      const next = params.get("labsView") === "logs"
        ? "/dashboard/model-tools?tab=logs&sub=generation&from=optimizer"
        : "/dashboard/model-tools?tab=providers&sub=probe&from=optimizer";
      window.location.replace(next);
      return;
    }
    if (tab === "engine") {
      // 放到下一帧切换，避免在 effect 内同步 setState 触发级联渲染。
      const timer = window.setTimeout(() => setActiveTab("engine"), 0);
      return () => window.clearTimeout(timer);
    }
  }, []);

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
  // 规则列表用于设置页展示当前生效数量。
  // 手动规则数量用于标签和空状态。
  const enabledRuleCount = rules.filter((rule) => rule.enabled !== false).length;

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

      <SegmentedTabs sticky tabs={TABS.map((tab) => ({ ...tab, label: translate(tab.label) }))} value={activeTab} onChange={setActiveTab} ruleCount={rules.length} />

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
            description={translate("The AI master switch controls real-time error rule parsing and temporary AI actions. Automatic log analysis has been removed; history logs are analyzed only when you start a job manually on the rule engine page.")}
            action={<Badge tone={settings.enabled ? "brand" : "neutral"}>{settings.enabled ? translate("AI rules on") : translate("AI rules off")}</Badge>}
            summary={`${settings.enabled ? translate("AI rules on") : translate("AI rules off")} · ${translate("Manual history analysis only")}`}
          >
            <div className="space-y-5">
              <div className={`rounded-xl border p-3 transition-colors ${settings.enabled ? "border-brand-500/30 bg-brand-500/5" : "border-border bg-surface-2/30"}`}>
                <Toggle
                  checked={settings.enabled}
                  onChange={(value) => updateSetting("enabled", value)}
                  label={translate("Enable AI analysis and automatic actions")}
                  description={translate("When on, a real-time error that matches no template or rule may be sent to AI and its result written back immediately. When off, only local templates and rules run.")}
                />
              </div>

              <div className="grid gap-5 lg:grid-cols-2">
                <div className="space-y-3">
                  <div className="text-xs font-semibold text-text-main">{translate("Analysis mode")}</div>
                  <Field label={translate("AI analysis model")} hint={translate("Used only when a real-time error does not match any template or rule, and by manual history analysis. With no AI model configured, only local rules run and no tokens are consumed.")}>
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
                <StatCard label={translate("Active rules")} value={`${rules.length}`} hint={translate("Matched before each request; expired rules restore automatically")} tone={rules.length ? "green" : "neutral"} />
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
          {/* ===== Card A: 历史分析入口（只引导到规则页，不在此页生成策略） ===== */}
          <CollapsibleCard
            title={translate("History Analysis")}
            icon="auto_awesome"
            description={translate("History logs are no longer analyzed on a schedule or from this page. Open the rule engine and start a manual analysis job; errors are filtered, deduplicated, matched against existing rules, and only unmatched signatures are sent to AI.")}
            action={<Badge tone="neutral">{translate("Manual only")}</Badge>}
          >
            <div className="rounded-xl border border-border-subtle bg-surface-2/40 p-3 text-[11px] leading-5 text-text-muted">
              <button type="button" className="font-medium text-brand-500 hover:underline" onClick={() => setActiveTab("engine")}>{translate("Rule Engine")} →</button>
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

      {activeTab === "engine" ? (
        <RuleEngineClient />
      ) : null}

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
