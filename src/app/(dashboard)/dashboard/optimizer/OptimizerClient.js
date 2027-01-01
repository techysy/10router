"use client";

// 智能路由面板：基础设置（含历史分析）、规则引擎、冷却池和控制台日志。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
// 组合页链接用于空状态引导。
// 运行时国际化：translate 找不到 key 时原样返回。
import { onLocaleChange } from "@/i18n/runtime";
// 模块命名空间翻译工厂，避免重复实现占位符插值。
import { createTranslator } from "@/i18n/createTranslator";
// 共享的折叠卡片、字段容器、分段页签与输入框样式。
import CollapsibleCard from "@/shared/components/CollapsibleCard";
import Field from "@/shared/components/Field";
import SegmentedTabs from "@/shared/components/SegmentedTabs";
import Badge from "@/shared/components/Badge";
import { inputClassName } from "@/shared/components/formStyles";
// 组合类型判断与展示格式化工具来自公共优化器库。
import { providerDisplayName, registerProviderNames } from "@/lib/optimizer/providerDisplayName.js";
import { formatDurationMs } from "@/lib/optimizer/displayFormat.js";
import Link from "next/link";
// 统一按钮组件。
import Button from "@/shared/components/Button";
// 统一开关组件。
import Toggle from "@/shared/components/Toggle";
// 统一悬浮提示组件。
import Tooltip from "@/shared/components/Tooltip";
// 全局通知用于保存、分析和错误反馈。
import { useNotificationStore } from "@/store/notificationStore";
// 智能路由专用日志视图：只展示路由决策，不复用官方控制台日志组件。
import OptimizerLogView from "@/app/(dashboard)/dashboard/optimizer/OptimizerLogView";
// 冷却池实时视图：独立组件展示当前 channelBlocks。
import CooldownPoolView from "@/app/(dashboard)/dashboard/optimizer/CooldownPoolView";
// 规则引擎面板：作为智能路由下的一个页签，不再单独占一页。
import RuleEngineClient from "@/app/(dashboard)/dashboard/optimizer/rules/RuleEngineClient";
// 分析模型选择器：可选具体模型或文本组合，组合保存时展开为候选链。
import AnalysisModelPicker from "@/app/(dashboard)/dashboard/optimizer/AnalysisModelPicker";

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
  "组合不存在，请同步最新成员或转为模型链": "The combo no longer exists; sync the latest members or convert to a model chain",
  "只能选择文本/通用组合": "Only text or general combos can be used for analysis",
  "组合没有可用成员": "The combo has no usable members",
  "分析模型配置无效": "Invalid analysis model configuration",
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

// 优化器统一使用独立词典，避免把本模块文案写入其他页面共用的语言包。
const { translate, translateTemplate } = createTranslator("optimizer");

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
  // 规则引擎合并为同级页签：规则列表和分析记录各占一个页签。
  { value: "engine", label: "Rule Engine", icon: "account_tree" },
  // 冷却池实时视图：哪些供应商/模型处于临时不可用状态。
  { value: "cooldown", label: "Cooldown Pool", icon: "severe_cold" },
  // 轮换日志已合并进 Console Logs（viewMode = rotation 过滤）。
  { value: "logs", label: "Console Logs", icon: "terminal" },
];

// 历史分析可选的日志时间范围；与规则引擎 job API 的 hours/days 参数一一对应。
const HISTORY_RANGES = [
  { value: "1h", hours: 1, label: "Last 1 hour" },
  { value: "2h", hours: 2, label: "Last 2 hours" },
  { value: "4h", hours: 4, label: "Last 4 hours" },
  { value: "12h", hours: 12, label: "Last 12 hours" },
  { value: "1d", days: 1, label: "Last 1 day" },
  { value: "3d", days: 3, label: "Last 3 days" },
  { value: "7d", days: 7, label: "Last 7 days" },
  { value: "14d", days: 14, label: "Last 14 days" },
];

// 把范围值转换为 job API 请求体。
function historyRangeToBody(value) {
  const item = HISTORY_RANGES.find((range) => range.value === value) || HISTORY_RANGES[5];
  return item.hours ? { hours: item.hours } : { days: item.days };
}

// 组合判断与分批工具从公共库重导出，保持面板既有导出接口不破坏外部引用。
export { isTextCombo } from "@/lib/optimizer/analysisTarget.js";
export { splitEvaluationBatches, SYNC_EVALUATION_BATCH_LIMIT } from "@/lib/optimizer/displayFormat.js";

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


// 带悬浮解释的帮助图标。
function HelpTip({ text }) {
  return (
    <Tooltip text={text} position="top">
      <span className="material-symbols-outlined cursor-help text-[14px] text-text-muted/70">help</span>
    </Tooltip>
  );
}

// 顶部运行状态小卡片。
function StatCard({ label, value, hint, tone = "neutral" }) {
  // 状态值只改变颜色，不改变布局。
  const valueTones = {
    neutral: "text-text-main",
    green: "ui-text-success",
    amber: "ui-text-warning",
    red: "ui-text-danger",
  };
  return (
    <div className="rounded-xl border border-border-subtle bg-surface-2/40 px-3 py-2.5">
      <div className="text-[11px] text-text-muted">{label}</div>
      <div className={`mt-0.5 truncate text-sm font-semibold tabular-nums ${valueTones[tone]}`} title={value}>{value}</div>
      {hint ? <div className="mt-0.5 truncate text-[11px] text-text-muted" title={hint}>{hint}</div> : null}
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

// 面板主组件。
export default function OptimizerClient() {
  // 聚合数据包含组合、模型、动作、摘要和评估。
  const [data, setData] = useState(null);
  // 当前设置草稿，用户编辑后不会立即写库。
  const [settings, setSettings] = useState(null);
  // 最近一次保存的设置，用于未保存变更检测和还原。
  const [savedSettings, setSavedSettings] = useState(null);
  // 组合轮换策略草稿（顶层设置，基础设置页统一读写）。
  const [rotation, setRotation] = useState(null);
  // 最近一次保存的组合轮换策略。
  const [savedRotation, setSavedRotation] = useState(null);
  // 供应商级临时冷却池，由 GET /api/optimizer 返回（{ providerId: { until, lastAt, strikes, durationMs, escalated } }）。
  const [channelBlocks, setChannelBlocks] = useState({});
  // 首次加载状态。
  const [loading, setLoading] = useState(true);
  // 当前忙碌操作标识，避免同一操作重复提交。
  const [busy, setBusy] = useState("");
  // 最近一次状态刷新错误，仅在页面内提示。
  const [loadError, setLoadError] = useState("");
  // 当前标签页。
  const [activeTab, setActiveTab] = useState("general");
  // 从控制台日志或分析记录跳转请求追踪时携带的 traceId。
  const [engineTraceId, setEngineTraceId] = useState("");
  // 授权组合搜索词。
  const [comboQuery, setComboQuery] = useState("");
  // 历史分析：范围、供应商范围（空数组表示全部）、AI 归纳与任务状态。
  // 任务状态放在父组件，切换页签时轮询不会中断。
  const [historyRange, setHistoryRange] = useState("3d");
  const [historyProviders, setHistoryProviders] = useState([]);
  const [historyEnableAi, setHistoryEnableAi] = useState(false);
  const [historyStarting, setHistoryStarting] = useState(false);
  const [historyJobId, setHistoryJobId] = useState(null);
  const [historyJob, setHistoryJob] = useState(null);
  // 运行中耗时：只在任务运行期间按秒刷新。
  const [historyNow, setHistoryNow] = useState(0);
  // 相对时间在挂载后取得浏览器时钟，并每分钟刷新一次。
  const [clock, setClock] = useState(null);
  // 实时冷却列表：从 /api/optimizer/rate-limits 拉取，每 10 秒刷新一次。
  const [rateLimits, setRateLimits] = useState([]);
  // 分组视图中已展开的供应商卡片 key。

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
        // 登记自定义节点展示名，供 providerDisplayName 解析友好名称。
        registerProviderNames(payload.providerNames);
        setLoadError("");
        // 设置只在首次加载时填入；后续动作刷新不能覆盖用户正在编辑的草稿。
        // 服务端历史脏数据可能有重复规则 id，进入草稿前统一修正，避免 React key 冲突。
        const normalizedPayloadSettings = payload.settings
          ? { ...payload.settings, rules: ensureUniqueRuleIds(payload.settings.rules) }
          : payload.settings;
        setSettings((current) => current ?? normalizedPayloadSettings);
        setSavedSettings((current) => current ?? normalizedPayloadSettings);
        // 首次加载时填入组合轮换策略；后续刷新不覆盖用户正在编辑的草稿。
        const normalizedRotation = {
          comboStrategy: payload.comboRotation?.comboStrategy || "fallback",
          // 空闲窗口最小 1 分钟；旧数据 0 按默认 5 回显。
          comboStickyWindowMinutes: Number(payload.comboRotation?.comboStickyWindowMinutes) > 0 ? Number(payload.comboRotation.comboStickyWindowMinutes) : 5,
          comboStickyRoundRobinLimit: payload.comboRotation?.comboStickyRoundRobinLimit ?? 0,
        };
        // 写入草稿与保存基线。
        setRotation((current) => current ?? normalizedRotation);
        setSavedRotation((current) => current ?? normalizedRotation);
        // 更新冷却池视图数据。
        setChannelBlocks(payload.channelBlocks || {});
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

  // 每 10 秒拉取一次实时冷却状态；仅页面内展示，不写数据库。
  useEffect(() => {
    let cancelled = false;
    const fetchLimits = () => {
      fetch("/api/optimizer/rate-limits")
        .then((res) => res.ok ? res.json() : null)
        .then((json) => {
          if (cancelled || !json) return;
          setRateLimits(json.rateLimits || []);
        })
        .catch(() => {});
    };
    fetchLimits();
    const timer = setInterval(fetchLimits, 10_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, []);

  // 手动解除一个或全部供应商的冷却，解除后自动刷新列表并给出明确反馈。
  const clearCooldown = useCallback((providerId) => {
    // 参数为 "all" 或具体供应商 ID。
    const target = providerId || "all";
    if (busy === `cooldown:${target}`) return Promise.resolve(null);
    setBusy(`cooldown:${target}`);
    return request(`/api/optimizer/rate-limits?provider=${encodeURIComponent(target)}`, { method: "DELETE" })
      .then((json) => {
        if (json?.rateLimits) setRateLimits(json.rateLimits);
        notify("success", translate("Saved"));
        return json;
      })
      .catch((error) => {
        notify("error", error.message, translate("Save failed"));
        return null;
      })
      .finally(() => setBusy(""));
  }, [busy, notify, request]);

  // 是否存在未保存的设置变更（组合轮换策略也计入）。
  const dirty = useMemo(
    () => (!!settings && !!savedSettings && JSON.stringify(settings) !== JSON.stringify(savedSettings))
      || (!!rotation && !!savedRotation && JSON.stringify(rotation) !== JSON.stringify(savedRotation)),
    [settings, savedSettings, rotation, savedRotation],
  );

  // 保存全部优化器设置；patch 用于总开关这类需要立即持久化的单字段切换。
  const saveSettings = (patch = null) => {
    // 防止重复提交。
    if (busy === "save") return;
    // 记录本次提交的快照，用于识别请求期间是否又产生了新编辑。
    const submittedSettings = patch ? { ...settings, ...patch } : settings;
    // 记录本次提交的轮换策略快照。
    const submittedRotation = rotation;
    // 带补丁时先乐观更新草稿，开关状态立即可见。
    if (patch) setSettings(submittedSettings);
    setBusy("save");
    request("/api/optimizer", { method: "PATCH", body: JSON.stringify({ autoOptimizer: submittedSettings, comboRotation: submittedRotation }) })
      .then((payload) => {
        // 基线始终更新为服务端已保存配置。
        setSavedSettings(payload.settings);
        // 请求期间若继续编辑，保留较新的草稿；否则用规范化后的服务端设置替换。
        setSettings((current) => JSON.stringify(current) === JSON.stringify(submittedSettings) ? payload.settings : current);
        // 同步轮换策略的已保存基线。
        setSavedRotation(payload.comboRotation || submittedRotation);
        // 请求期间若未继续编辑轮换策略，用规范化结果替换。
        setRotation((current) => JSON.stringify(current) === JSON.stringify(submittedRotation) ? (payload.comboRotation || current) : current);
        notify("success", translate("Optimizer settings saved and applied"), translate("Saved"));
        return load({ silent: true });
      })
      .catch((error) => notify("error", error.message, translate("Save failed")))
      .finally(() => setBusy(""));
  };

  // 智能路由总开关：仅提交 enabled 字段并立即保存，避免误提交其他未保存草稿。
  const toggleMasterEnabled = (value) => {
    if (busy === "save" || !settings) return;
    const previousEnabled = settings.enabled;
    setSettings((current) => ({ ...current, enabled: value }));
    setBusy("save");
    request("/api/optimizer", { method: "PATCH", body: JSON.stringify({ autoOptimizer: { enabled: value } }) })
      .then((payload) => {
        const persistedEnabled = payload?.settings?.enabled ?? value;
        setSavedSettings((current) => (current ? { ...current, enabled: persistedEnabled } : payload.settings));
        setSettings((current) => (current ? { ...current, enabled: persistedEnabled } : payload.settings));
        notify("success", translate("Optimizer settings saved and applied"), translate("Saved"));
        return load({ silent: true });
      })
      .catch((error) => {
        setSettings((current) => (current ? { ...current, enabled: previousEnabled } : current));
        notify("error", error.message, translate("Save failed"));
      })
      .finally(() => setBusy(""));
  };

  // 放弃当前草稿并还原到最近一次保存的设置。
  const discardChanges = () => {
    if (!savedSettings) return;
    setSettings(savedSettings);
    // 同步还原轮换策略草稿。
    if (savedRotation) setRotation(savedRotation);
    notify("info", translate("Unsaved changes reverted"));
  };

  // 修改组合轮换策略字段。
  const updateRotation = (key, value) => {
    setRotation((current) => ({ ...(current || {}), [key]: value }));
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

  // 启动手动历史分析；任务在服务端后台执行，这里只保存 jobId 并开始轮询。
  const startHistoryAnalysis = () => {
    if (historyStarting) return;
    setHistoryStarting(true);
    const body = {
      ...historyRangeToBody(historyRange),
      enableAi: historyEnableAi,
      ...(historyProviders.length ? { providers: historyProviders } : {}),
    };
    request("/api/optimizer/rules/jobs", { method: "POST", body: JSON.stringify(body) })
      .then((payload) => {
        setHistoryJobId(payload.jobId);
        setHistoryJob({ jobId: payload.jobId, status: "running", startedAt: new Date().toISOString(), stats: null });
        notify("info", translate("Analysis task started"));
      })
      .catch((error) => notify("error", error.message, translate("Failed to start analysis")))
      .finally(() => setHistoryStarting(false));
  };

  // 切换一个供应商范围；空数组代表全部供应商。
  const toggleHistoryProvider = (provider) => {
    setHistoryProviders((current) => current.includes(provider)
      ? current.filter((item) => item !== provider)
      : [...current, provider]);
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

  // 运行记录和统计数据；保持数组引用稳定，避免恢复 effect 每次渲染重复触发。
  const assessments = data?.assessments || [];
  const rules = settings?.rules || [];
  // 运行时调度信息在加载占位之后也可安全使用空对象兜底。
  const runtime = data?.runtime || {};

  // 语言切换订阅：切换后 setLocaleTick 触发 re-render，所有 translate() 重新求值。
  useEffect(() => {
    const unsubscribe = onLocaleChange(() => setLocaleTick((t) => t + 1));
    return unsubscribe;
  }, []);

  // 轮询历史分析 job；任务状态由父组件持有，切换页签不会丢失。
  useEffect(() => {
    if (!historyJobId) return undefined;
    let stopped = false;
    let timer = null;
    const poll = () => {
      fetch(`/api/optimizer/rules/jobs?jobId=${encodeURIComponent(historyJobId)}`)
        .then((response) => response.json())
        .then((data) => {
          if (stopped) return;
          if (data.job) setHistoryJob(data.job);
          if (data.job && data.job.status === "running") {
            timer = setTimeout(poll, 1500);
          } else if (data.job) {
            // 任务结束后停止轮询，并给出完成/失败反馈。
            setHistoryJobId(null);
            notify(
              data.job.status === "completed" ? "success" : "error",
              translate(data.job.status === "completed" ? "Analysis task completed" : "Analysis task failed"),
            );
          } else {
            setHistoryJobId(null);
          }
        })
        .catch(() => {
          if (!stopped) timer = setTimeout(poll, 2500);
        });
    };
    poll();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [historyJobId, notify]);

  // 任务运行期间每秒刷新一次耗时；结束后停止计时。
  useEffect(() => {
    if (historyJob?.status !== "running") return undefined;
    const kickoff = window.setTimeout(() => setHistoryNow(Date.now()), 0);
    const timer = window.setInterval(() => setHistoryNow(Date.now()), 1000);
    return () => {
      window.clearTimeout(kickoff);
      window.clearInterval(timer);
    };
  }, [historyJob?.status]);

  // 切换页签并同步 URL，刷新页面仍保留当前页签。
  const changeTab = useCallback((nextTab) => {
    setActiveTab(nextTab);
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    params.set("tab", nextTab);
    if (nextTab !== "engine") params.delete("trace");
    const query = params.toString();
    window.history.replaceState(null, "", `${window.location.pathname}${query ? `?${query}` : ""}`);
  }, []);

  // 旧入口兼容与 URL 页签恢复：?tab=labs 重定向到模型工具；其他合法页签直接切换。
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
    if (TABS.some((item) => item.value === tab)) {
      // 请求追踪跳转可同时携带 traceId。
      const traceId = tab === "engine" ? params.get("trace") : "";
      // 放到下一帧切换，避免在 effect 内同步 setState 触发级联渲染。
      const timer = window.setTimeout(() => {
        if (traceId) setEngineTraceId(traceId);
        setActiveTab(tab);
      }, 0);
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
      <div className="ui-alert-danger theme-card mx-auto max-w-lg rounded-[var(--radius-card)] border p-6 text-center shadow-[var(--shadow-card)]">
        <span className="ui-text-danger material-symbols-outlined text-[32px]">error</span>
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
    <div className={`flex min-w-0 flex-col gap-5 px-1 sm:px-0 ${dirty ? "pb-36 sm:pb-24" : ""}`}>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-text-main">{translate("Smart Routing")}</h1>
          <p className="mt-1 max-w-2xl text-xs leading-5 text-text-muted">
            {translate("Adjusts later requests using health status, capability evidence and manual rules; no temporary action rewrites the original combo configuration.")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {/* 智能路由总开关：一键开启/关闭，点击即保存 */}
          <div className="flex items-center gap-2.5">
            <Toggle checked={settings.enabled === true} disabled={busy === "save"} onChange={toggleMasterEnabled} />
            <div className="leading-tight">
              <div className="text-xs font-medium text-text-main">{translate("Smart Routing master switch")}</div>
              <div className={`text-[11px] font-medium ${settings.enabled ? "ui-text-success" : "text-text-muted"}`}>
                {settings.enabled ? translate("On") : translate("Off")}
              </div>
            </div>
          </div>
          <span className={`inline-flex items-center gap-1.5 text-[11px] font-medium ${dirty ? "ui-text-warning" : "text-text-muted"}`}>
            <span className={`size-1.5 rounded-full ${dirty ? "bg-warning" : "bg-success"}`} />
            {dirty ? translate("Unsaved changes") : translate("Settings saved")}
          </span>
        </div>
      </div>

      <SegmentedTabs tabs={TABS.map((tab) => ({ ...tab, label: translate(tab.label) }))} value={activeTab} onChange={changeTab} ariaLabel={translate("Optimizer settings sections")} />

      {loadError ? (
        <div className="ui-alert-warning flex flex-col gap-2 rounded-xl border px-3 py-2 text-xs sm:flex-row sm:items-center sm:justify-between">
          <span>{translate("Status refresh failed:")}{" "}{loadError}{translate(". The page still shows the last successfully loaded data.")}</span>
          <button type="button" className="shrink-0 font-medium hover:underline" onClick={retryLoad}>{translate("Retry now")}</button>
        </div>
      ) : null}

      {activeTab === "logs" ? (
        <OptimizerLogView />
      ) : activeTab === "general" ? (
        <div className="space-y-5">
          {/* ===== Card 0: 组合轮换策略（基础设置） ===== */}
          <CollapsibleCard
            translate={translate}
            title={translate("Combo Rotation")}
            icon="sync_alt"
            description={translate("How combo members are chosen across requests. Session sticky combines stickiness and rotation: it keeps a conversation on one member (better prompt-cache hits and lower latency) and rotates to the next member after 30 minutes idle or the request limit, so no single account is exhausted.")}
            summary={`${translate("Rotation")}: ${translate(rotation?.comboStrategy === "round-robin" ? "Round-robin (idle window / sticky limit)" : rotation?.comboStrategy === "session-round-robin" ? "Session sticky (per conversation, 30 min idle)" : "Fallback only (first member)")}`}
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={translate("Combo rotation strategy")} hint={translate("Defaults to fallback so existing combos keep their original behavior.")}>
                <select
                  aria-label={translate("Combo rotation strategy")}
                  className={inputClassName}
                  value={rotation?.comboStrategy || "fallback"}
                  onChange={(event) => updateRotation("comboStrategy", event.target.value)}
                >
                  <option value="fallback">{translate("Fallback only (first member)")}</option>
                  <option value="round-robin">{translate("Round-robin (idle window / sticky limit)")}</option>
                  <option value="session-round-robin">{translate("Session sticky (per conversation, 30 min idle)")}</option>
                </select>
              </Field>
              {rotation?.comboStrategy === "round-robin" || rotation?.comboStrategy === "session-round-robin" ? (
                <>
                  <Field label={translate("Sticky idle window (minutes)")} hint={translate("While requests stay within this many minutes the same member is kept (better prompt-cache hits); after a longer idle gap the next request moves to the next member. Minimum 1 minute, default 5.")}>
                    <input
                      type="number"
                      min="1"
                      max="1440"
                      step="1"
                      className={inputClassName}
                      value={rotation?.comboStickyWindowMinutes ?? 5}
                      onChange={(event) => updateRotation("comboStickyWindowMinutes", Number(event.target.value))}
                    />
                  </Field>
                  <Field label={translate("Sticky request limit")} hint={translate("Maximum consecutive requests served by one member before forcing a switch. 0 = unlimited; 1 = rotate on every request (most even load, lower prompt-cache hits).")}>
                    <input
                      type="number"
                      min="0"
                      max="1000"
                      step="1"
                      className={inputClassName}
                      value={rotation?.comboStickyRoundRobinLimit ?? 0}
                      onChange={(event) => updateRotation("comboStickyRoundRobinLimit", Number(event.target.value))}
                    />
                  </Field>
                </>
              ) : null}
            </div>
            {rotation?.comboStrategy === "round-robin" || rotation?.comboStrategy === "session-round-robin" ? (
              <p className="ui-note-warning mt-2 rounded-md px-2.5 py-1.5 text-[11px] leading-5">{translate("Experimental feature — may be unstable. Use with caution.")}</p>
            ) : null}
            <div className="mt-3 rounded-xl border border-border-subtle p-2">
              <Toggle
                checked={settings.sessionStickyTieBreakEnabled !== false}
                onChange={(value) => updateSetting("sessionStickyTieBreakEnabled", value)}
                label={translate("Session soft stickiness at tie-break")}
                description={translate("Independent of the rotation strategy above: when a conversation's candidates are in the same capability tier and within a near-tie, prefer the member that already succeeded in this session. Safe to enable together with any rotation option.")}
              />
            </div>
            {rotation?.comboStrategy === "fallback" ? (
              <p className="ui-note-warning mt-2 rounded-md px-2.5 py-1.5 text-[11px] leading-5">{translate("Fallback only does not use idle window or sticky request limit; it keeps calling the first available member until it fails.")}</p>
            ) : null}
            {rotation?.comboStrategy === "session-round-robin" ? (
              <p className="ui-note-warning mt-2 rounded-md px-2.5 py-1.5 text-[11px] leading-5">{translate("Session sticky already combines stickiness and rotation: a conversation stays on one member (prompt-cache hits) and rotates after 30 minutes of idle. It is a single option, not a choice between two exclusive switches.")}</p>
            ) : null}
            {rotation?.comboStrategy === "round-robin" ? (
              <p className="ui-note-warning mt-2 rounded-md px-2.5 py-1.5 text-[11px] leading-5">{translate("Round-robin keeps one member during the idle window and switches to the next member afterwards; the sticky request limit can force a switch earlier for more even load.")}</p>
            ) : null}
          </CollapsibleCard>

          {/* ===== Card 1: 历史分析（手动触发，产出规则引擎的 error_signature 规则） ===== */}
          <CollapsibleCard
            translate={translate}
            title={translate("History Analysis")}
            icon="auto_awesome"
            description={translate("Run a manual history-log analysis: filter errors, deduplicate, match existing rules, and only send unmatched signatures to templates and AI. The output is written directly to the rule engine.")}
            action={(
              <Badge size="compact" tone={historyJob?.status === "running" ? "amber" : historyJob?.status === "completed" ? "green" : historyJob?.status === "failed" ? "red" : "neutral"} dot={historyJob?.status === "running"} pulse={historyJob?.status === "running"}>
                {historyJob ? translate(historyJob.status === "running" ? "Running" : historyJob.status === "completed" ? "Completed" : historyJob.status === "failed" ? "Failed" : "Pending") : translate("Manual only")}
              </Badge>
            )}
            summary={`${translate("Manual only")} · ${historyJob ? translate(historyJob.status === "running" ? "Running" : historyJob.status === "completed" ? "Completed" : historyJob.status === "failed" ? "Failed" : "Pending") : historyRange}`}
          >
            <div className="space-y-4">
              <Field label={translate("Analyze Range")}>
                <select className={`${inputClassName} w-full sm:w-auto sm:min-w-[12rem] sm:max-w-[18rem]`} value={historyRange} onChange={(event) => setHistoryRange(event.target.value)}>
                  {HISTORY_RANGES.map((item) => (
                    <option key={item.value} value={item.value}>{translate(item.label)}</option>
                  ))}
                </select>
              </Field>
              <Field
                label={translate("Providers")}
                hint={translate("Only providers with configured accounts or credentials are listed; leave all unselected to analyze every provider.")}
              >
                <div className="flex flex-wrap gap-1.5 rounded-lg border border-border-subtle bg-surface-2/30 p-2 custom-scrollbar max-h-[260px] overflow-y-auto">
                  <button
                    type="button"
                    aria-pressed={!historyProviders.length}
                    className={`h-7 rounded-full border px-2.5 text-[11px] transition ${!historyProviders.length ? "border-brand-500 bg-brand-500/15 font-medium text-brand-700 dark:text-brand-300" : "border-border text-text-muted hover:bg-surface-2 hover:text-text-main"}`}
                    onClick={() => setHistoryProviders([])}
                  >
                    {translate("All providers")}
                  </button>
                  {configuredProviders.map((item) => {
                    const active = historyProviders.includes(item.provider);
                    return (
                      <button
                        key={item.provider}
                        type="button"
                        aria-pressed={active}
                        className={`h-7 rounded-full border px-2.5 text-[11px] transition ${active ? "border-brand-500 bg-brand-500/15 font-medium text-brand-700 dark:text-brand-300" : "border-border text-text-muted hover:bg-surface-2 hover:text-text-main"}`}
                        onClick={() => toggleHistoryProvider(item.provider)}
                      >
                        {item.name} · {item.accounts}
                      </button>
                    );
                  })}
                  {!configuredProviders.length ? <span className="px-1 text-[11px] text-text-muted">{translate("No provider has configured accounts yet; the analysis runs on all providers.")}</span> : null}
                </div>
              </Field>

              <div className="flex flex-wrap items-center gap-3">
                <div className="flex items-center gap-2 rounded-xl border border-border-subtle px-3 py-2">
                  <Toggle checked={historyEnableAi} onChange={setHistoryEnableAi} />
                  <span className="text-xs text-text-muted">{translate("Enable AI induction for unknown signatures")}</span>
                </div>
                <Button size="sm" variant="primary" icon="play_arrow" loading={historyStarting} disabled={Boolean(historyJobId)} onClick={startHistoryAnalysis}>
                  {historyStarting ? translate("Starting analysis…") : translate("Start Rule Analysis")}
                </Button>
              </div>

              {/* 任务状态：运行中显示已处理/总数与耗时，结束后显示统计。 */}
              {historyJob ? (
                <div className="rounded-xl border border-border-subtle bg-surface-2/40 p-3">
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
                    <span className="flex items-center gap-1.5 font-medium text-text-main">
                      {translate("Job status")}
                      <Badge size="compact" tone={historyJob.status === "running" ? "amber" : historyJob.status === "completed" ? "green" : historyJob.status === "failed" ? "red" : "neutral"} dot={historyJob.status === "running"} pulse={historyJob.status === "running"}>
                        {translate(historyJob.status === "running" ? "Running" : historyJob.status === "completed" ? "Completed" : historyJob.status === "failed" ? "Failed" : "Pending")}
                      </Badge>
                    </span>
                    <span className="text-text-muted">
                      {translate("Processed")}: {`${Number(historyJob.stats?.processed) || 0}/${Number(historyJob.stats?.total) || Number(historyJob.stats?.distinctSignatures) || Number(historyJob.stats?.totalEvents) || 0}`}
                    </span>
                    <span className="text-text-muted">
                      {translate("Elapsed")}: {historyJob.status === "running"
                        ? formatDurationMs((historyNow || Date.parse(historyJob.startedAt) || 0) - (Date.parse(historyJob.startedAt) || 0))
                        : formatDurationMs((Date.parse(historyJob.finishedAt) || Date.parse(historyJob.startedAt) || 0) - (Date.parse(historyJob.startedAt) || 0))}
                    </span>
                  </div>
                  {historyJob.stats ? (
                    <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
                      <StatCard label={translate("Total events")} value={`${historyJob.stats.totalEvents ?? 0}`} />
                      <StatCard label={translate("Distinct signatures")} value={`${historyJob.stats.distinctSignatures ?? 0}`} />
                      <StatCard label={translate("Template rules")} value={`${historyJob.stats.templateRules ?? 0}`} tone={historyJob.stats.templateRules ? "green" : "neutral"} />
                      <StatCard label={translate("AI rules")} value={`${historyJob.stats.aiRules ?? 0}`} tone={historyJob.stats.aiRules ? "green" : "neutral"} />
                      <StatCard label={translate("Skipped")} value={`${["filteredOut", "scopeFiltered", "matchedExisting", "duplicates", "skippedRateLimit"].reduce((sum, key) => sum + (Number(historyJob.stats[key]) || 0), 0)}`} />
                      <StatCard label={translate("Unknown signatures")} value={`${historyJob.stats.unknownSignatures?.length ?? 0}`} tone={historyJob.stats.unknownSignatures?.length ? "amber" : "neutral"} />
                      <StatCard label={translate("Cooldown calibrations")} value={`${historyJob.stats.cooldownCalibrations?.length ?? 0}`} />
                    </div>
                  ) : null}
                </div>
              ) : null}

              {historyJob?.stats?.unknownSignatures?.length ? (
                <div className="rounded-xl border border-border-subtle p-3">
                  <div className="text-xs font-medium text-text-muted">{translate("Unknown signatures not covered by templates or AI")}</div>
                  <ul className="mt-1 max-h-40 space-y-1 overflow-auto text-[11px] text-text-main custom-scrollbar">
                    {historyJob.stats.unknownSignatures.slice(0, 50).map((item) => (
                      <li key={item.signature}>{item.provider || translate("Unrecognized")} · {item.count} · {item.signature}</li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {historyJob?.stats?.cooldownCalibrations?.length ? (
                <div className="rounded-xl border border-border-subtle p-3">
                  <div className="text-xs font-medium text-text-muted">{translate("Chronic rate-limit cooldown calibration")}</div>
                  <ul className="mt-1 space-y-1 text-[11px] text-text-main">
                    {historyJob.stats.cooldownCalibrations.map((item) => (
                      <li key={`${item.provider}-${item.category}`}>{item.provider} · {item.category} · baseSeconds={item.baseSeconds}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          </CollapsibleCard>

          <CollapsibleCard
            translate={translate}
            title={translate("AI Analysis and Automation")}
            icon="auto_graph"
            description={translate("Synced with the Smart Routing master switch in the header. Controls real-time error rule parsing and temporary AI actions; history logs are analyzed only when you start a job manually above.")}
            action={<Badge size="compact" tone={settings.enabled ? "brand" : "neutral"}>{settings.enabled ? translate("AI rules on") : translate("AI rules off")}</Badge>}
            summary={`${settings.enabled ? translate("AI rules on") : translate("AI rules off")} · ${translate("Manual history analysis only")}`}
          >
            <div className="space-y-5">
              <div className={`rounded-xl border p-3 transition-colors ${settings.enabled ? "border-brand-500/30 bg-brand-500/5" : "border-border bg-surface-2/30"}`}>
                <Toggle
                  checked={settings.enabled}
                  disabled={busy === "save"}
                  onChange={toggleMasterEnabled}
                  label={translate("Enable AI analysis and automatic actions")}
                  description={translate("When on, a real-time error that matches no template or rule may be sent to AI and its result written back immediately. When off, only local templates and rules run.")}
                />
              </div>

              <div className="space-y-5">
                <div className="space-y-3">
                  <div className="text-xs font-semibold text-text-main">{translate("Analysis mode")}</div>
                  <Field label={translate("AI analysis model")} hint={translate("Used only when a real-time error does not match any template or rule, and by manual history analysis. With no AI model configured, only local rules run and no tokens are consumed.")}>
                    <AnalysisModelPicker
                      value={settings.analysisModel || {}}
                      models={data?.models || EMPTY_ARRAY}
                      combos={combos}
                      onChange={updateAnalysisModel}
                      translate={translate}
                      translateTemplate={translateTemplate}
                    />
                  </Field>
                </div>

                <div className="space-y-3">
                  <div className="flex items-center gap-2 text-xs font-semibold text-text-main">
                    {translate("Automatic actions")}
                    <HelpTip text={translate("Actions only apply to the in-memory candidates before a request and are restored on expiry or undo; combo members are never modified.")} />
                  </div>
                  {/* 两个动作开关并排，和“授权与生效范围”的双列开关保持一致。 */}
                  <div className="grid gap-2 md:grid-cols-2">
                    <div className="rounded-xl border border-border-subtle p-2">
                      <Toggle
                        checked={settings.autoDisable}
                        disabled={!settings.enabled}
                        onChange={(value) => updateSetting("autoDisable", value)}
                        label={translate("Auto-pause rate-limited models")}
                        description={translate("Temporarily demote rate-limited models and restore them on expiry; fallback stays available when all are cooling down")}
                      />
                    </div>
                    <div className="rounded-xl border border-border-subtle p-2">
                      <Toggle
                        checked={settings.autoReorder}
                        disabled={!settings.enabled}
                        onChange={(value) => updateSetting("autoReorder", value)}
                        label={translate("Stable reorder by health and evidence")}
                        description={translate("Reorders candidates using rate-limit, health and capability evidence; manual rule ordering is unaffected")}
                      />
                    </div>
                  </div>
                  {!settings.enabled ? (
                    <button type="button" className="text-[11px] text-brand-500 hover:underline" onClick={() => changeTab("engine")}>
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
                <div>{translate("Policy cache:")}{runtime.lastError ? <span className="ui-text-danger">{runtime.lastError}</span> : translate("Healthy")}</div>
                <div className="ui-text-warning">{translate("Multi-instance deployments do not guarantee cross-process exclusion; run automatic writes only on a single-instance gateway.")}</div>
              </div>
            </div>
          </CollapsibleCard>

          <CollapsibleCard
            translate={translate}
            title={translate("Authorization and Scope")}
            icon="shield"
            description={translate("The combo allowlist constrains AI actions and manual rules only. Clearing it means no combo is optimized by rules; real-time rate-limit cooldown still applies to every combo, so an empty allowlist is not \"cooldown off\".")}
            action={<Badge size="compact" tone={authorizedComboNames.length ? "brand" : "amber"}>{translate("Authorized")} {authorizedComboNames.length}</Badge>}
            summary={`${translate("Authorized")} ${authorizedComboNames.length}`}
          >
            <div className="mb-2 grid gap-2 md:grid-cols-2">
              <div className="rounded-lg border border-border-subtle p-2">
                <Toggle
                  checked={settings.applyToCombos}
                  onChange={(value) => updateSetting("applyToCombos", value)}
                  label={translate("Optimize combo candidates")}
                  description={translate("When off, neither AI actions nor manual rules apply to combo requests")}
                />
              </div>
              <div className="rounded-lg border border-border-subtle p-2">
                <Toggle
                  checked={settings.applyToAdapters}
                  onChange={(value) => updateSetting("applyToAdapters", value)}
                  label={translate("Optimize vision / audio adapter candidates")}
                  description={translate("Allows rules to apply to pure adapter requests and to adapter candidates added inside a combo")}
                />
              </div>
            </div>

            <div className="mb-1.5 flex flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between">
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
                className={`${inputClassName} mb-1.5 h-8 text-xs`}
              />
            ) : null}

            <div className={`flex max-h-60 flex-wrap gap-1.5 overflow-y-auto rounded-lg border border-border-subtle p-2 custom-scrollbar ${settings.applyToCombos === false ? "pointer-events-none opacity-50" : ""}`}>
              {filteredCombos.map((combo) => {
                const checked = settings.comboNames.includes(combo.name);
                return (
                  <label
                    key={combo.id}
                    className={`inline-flex h-7 max-w-full cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-[11px] transition ${checked ? "border-brand-500 bg-brand-500/10 font-medium text-brand-700 dark:text-brand-300" : "border-border bg-surface text-text-main hover:border-brand-500/40 hover:bg-surface-2"}`}
                    title={(combo.models || []).join(", ")}
                  >
                    <input
                      type="checkbox"
                      className="size-3 shrink-0 accent-brand-500"
                      checked={checked}
                      disabled={!settings.applyToCombos}
                      onChange={(event) => updateSetting("comboNames", event.target.checked ? [...settings.comboNames, combo.name] : settings.comboNames.filter((name) => name !== combo.name))}
                    />
                    <span className="max-w-[14rem] truncate">{combo.name}</span>
                    <span className={`shrink-0 rounded px-1 py-0.5 text-[9px] tabular-nums ${checked ? "bg-brand-500/15 text-brand-700 dark:text-brand-300" : "bg-surface-2 text-text-muted"}`}>{combo.models?.length || 0}</span>
                  </label>
                );
              })}
              {!filteredCombos.length && combos.length ? <div className="w-full py-6 text-center text-xs text-text-muted">{translate("No matching combos.")}</div> : null}
              {!combos.length ? (
                <div className="flex w-full flex-col items-center gap-2 py-7 text-center text-xs text-text-muted">
                  <span>{translate("No combos yet; create one on the combos page first.")}</span>
                  <Link href="/dashboard/combos" className="font-medium text-brand-500 hover:underline">{translate("Go to combo management →")}</Link>
                </div>
              ) : null}
            </div>
            {/* 空白名单只关闭规则/AI 动作，冷却过滤仍然全开：避免“清空授权”被误解为连冷却一起停用。 */}
            {settings.applyToCombos !== false && !settings.comboNames.length ? <p className="ui-alert-warning mt-2 rounded-lg border px-2.5 py-1.5 text-[11px] leading-5">{translate("Nothing is authorized: rules and AI actions are off for every combo, but the live rate-limit cooldown filter still applies to all combos. To stop it, turn off the combo candidate master switch or the real-time cooldown switch.")}</p> : null}
            {settings.applyToCombos === false ? <p className="ui-alert-warning mt-2 rounded-lg border px-2.5 py-1.5 text-[11px] leading-5">{translate("The combo candidate master switch is off, so the allowlist cannot be edited; turn it back on to keep using the current allowlist.")}</p> : null}
          </CollapsibleCard>

          <CollapsibleCard
            translate={translate}
            title={translate("Real-time rate-limit cooldown")}
            icon="bolt"
            description={translate("Applies to every combo and adapter candidate before a request. A 429 only cools the whole provider when the upstream names a provider-level limit (solo_agent_parallel_limit / 991210 / 991502) or two different accounts hit it in the same window; a single account lock stays on that account.")}
            action={<Badge size="compact" tone={settings.rateLimitCooldownEnabled === false ? "neutral" : "brand"}>{settings.rateLimitCooldownEnabled === false ? translate("Disabled") : translate("Enabled")}</Badge>}
            summary={`${settings.rateLimitCooldownEnabled === false ? translate("Disabled") : translate("Enabled")} · ${settings.rateLimitAllowAllCoolingFallback !== false ? translate("Keep requesting when every candidate is cooling") : translate("Fail fast when every candidate is cooling")}`}
          >
            <div className="space-y-3">
              {/* 冷却开关双列排布，和授权范围的双列开关保持同一节奏。 */}
              <div className="grid gap-2 md:grid-cols-2">
                <div className="rounded-xl border border-border-subtle p-2">
                  <Toggle
                    checked={settings.rateLimitCooldownEnabled !== false}
                    onChange={(value) => updateSetting("rateLimitCooldownEnabled", value)}
                    label={translate("Record real-time 429 cooldowns")}
                    description={translate("When off, no 429 is recorded and no candidate is skipped; rules and AI actions keep working.")}
                  />
                </div>
                <div className="rounded-xl border border-border-subtle p-2">
                  <Toggle
                    checked={settings.rateLimitRespectRetryAfter !== false}
                    disabled={settings.rateLimitCooldownEnabled === false}
                    onChange={(value) => updateSetting("rateLimitRespectRetryAfter", value)}
                    label={translate("Respect upstream Retry-After")}
                    description={translate("When off, the exponential backoff below decides the window instead of the upstream wait time.")}
                  />
                </div>
                <div className="rounded-xl border border-border-subtle p-2 md:col-span-2">
                  <Toggle
                    checked={settings.rateLimitAllowAllCoolingFallback !== false}
                    disabled={settings.rateLimitCooldownEnabled === false}
                    onChange={(value) => updateSetting("rateLimitAllowAllCoolingFallback", value)}
                    label={translate("Keep requesting when every candidate is cooling")}
                    description={translate("Fail-open: an all-cooling request still goes upstream. Turn off to return 429 immediately with zero upstream calls.")}
                  />
                </div>
              </div>
              {/* 首字节预算：单次尝试等待上游响应头的上限，超时中止并继续 fallback。 */}
              <div className="rounded-xl border border-border-subtle p-3">
                <div className="mb-2 text-xs font-medium text-text-muted">{translate("First-byte timeout")}</div>
                <div className="grid gap-2 sm:grid-cols-2">
                  <label className="flex items-center justify-between gap-2 text-xs text-text-main">
                    <span>{translate("Timeout (ms)")}</span>
                    <input
                      type="number"
                      min={5000}
                      max={120000}
                      step={1000}
                      value={settings.firstByteTimeoutMs ?? 30000}
                      onChange={(event) => updateSetting("firstByteTimeoutMs", Number(event.target.value))}
                      className={`${inputClassName} h-8 w-24 text-xs`}
                      aria-label={translate("First-byte timeout in milliseconds")}
                    />
                  </label>
                  <label className="flex items-center justify-between gap-2 text-xs text-text-main">
                    <span>{translate("Cooldown (s)")}</span>
                    <input
                      type="number"
                      min={5}
                      max={300}
                      step={1}
                      value={settings.firstByteTimeoutCooldownSeconds ?? 15}
                      onChange={(event) => updateSetting("firstByteTimeoutCooldownSeconds", Number(event.target.value))}
                      className={`${inputClassName} h-8 w-24 text-xs`}
                      aria-label={translate("First-byte timeout cooldown in seconds")}
                    />
                  </label>
                </div>
                <p className="mt-1.5 text-[11px] text-text-muted">
                  {translate("A single attempt that receives no upstream response header within the timeout is aborted, cooled down at model scope, and the combo moves to the next candidate. Range: 5000–120000 ms / 5–300 s.")}
                </p>
              </div>
              {/* 实时冷却状态列表：活跃冷却显示在上，历史记录折叠在空态提示里。 */}
              <div className="rounded-xl border border-border-subtle p-3">
                <div className="mb-2 flex items-center justify-between">
                  <div className="text-xs font-medium text-text-muted">{translate("Active cooldowns")}</div>
                  {rateLimits.some((entry) => entry?.active) ? (
                    <Button size="sm" variant="ghost" loading={busy === "cooldown:all"} onClick={() => clearCooldown("all")}>{translate("Clear all")}</Button>
                  ) : null}
                </div>
                {rateLimits.some((entry) => entry?.active) ? (
                  <ul className="space-y-1.5">
                    {rateLimits.filter((entry) => entry?.active).map((entry) => (
                      <li key={entry.provider} className="flex items-center justify-between gap-2 rounded-lg bg-surface-2/40 px-2.5 py-1.5">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="size-1.5 shrink-0 rounded-full bg-warning" />
                          <span className="truncate text-xs text-text-main">{providerDisplayName(entry.provider)}</span>
                          {entry.consecutive > 1 ? (
                            <span className="ui-tone-warning shrink-0 rounded border px-1 py-0.5 text-[9px] font-medium tabular-nums">×{entry.consecutive}</span>
                          ) : null}
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <span className="ui-text-warning font-mono text-[11px] tabular-nums">{entry.remainingSeconds}s</span>
                          <button
                            type="button"
                            className="rounded px-1.5 py-0.5 text-[10px] text-text-muted hover:bg-surface-3 hover:text-text-main disabled:opacity-50"
                            disabled={busy === `cooldown:${entry.provider}` || busy === "cooldown:all"}
                            onClick={() => clearCooldown(entry.provider)}
                            title={translate("Clear this cooldown")}
                          >
                            {translate("Clear")}
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <div className="rounded-lg bg-surface-2/40 px-3 py-2 text-center text-[11px] text-text-muted">{translate("No active cooldowns")}</div>
                )}
                {rateLimits.some((entry) => !entry?.active) ? (
                  <details className="mt-2 text-[11px] text-text-muted">
                    <summary className="cursor-pointer select-none">{translateTemplate("{count} recent cooldown(s) already expired", { count: rateLimits.filter((entry) => !entry?.active).length })}</summary>
                    <ul className="mt-1 space-y-0.5 pl-3">
                      {rateLimits.filter((entry) => !entry?.active).map((entry) => (
                        <li key={entry.provider} className="flex items-center gap-1.5">
                          <span className="truncate">{providerDisplayName(entry.provider)}</span>
                          <span className="text-text-muted/60">—</span>
                          <span className="font-mono text-[10px]">{entry.remainingSeconds}s</span>
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : null}
              </div>
            </div>
          </CollapsibleCard>
        </div>
      ) : null}

      {activeTab === "engine" ? (
        <RuleEngineClient initialTraceId={engineTraceId} />
      ) : null}

      {/* 冷却池实时视图：每 5 秒自动刷新一次，展示当前所有供应商级临时冷却 */}
      {activeTab === "cooldown" ? (
        <CooldownPoolView channelBlocks={channelBlocks} rateLimits={rateLimits} onRefresh={load} translate={translate} translateTemplate={translateTemplate} />
      ) : null}

      {dirty ? (
        <div className="theme-card theme-modal fixed inset-x-4 bottom-4 z-[35] mx-auto flex max-w-xl flex-col gap-2 rounded-[var(--radius-card)] border border-border bg-surface/95 px-3.5 py-2.5 shadow-[var(--shadow-elev)] backdrop-blur-md sm:flex-row sm:items-center sm:justify-between sm:gap-3 lg:left-auto lg:right-8 lg:mx-0 lg:w-[520px]">
          <div className="flex min-w-0 items-center gap-2.5 text-xs">
            <span className="ui-icon-warning flex size-7 shrink-0 items-center justify-center rounded-full">
              <span className="material-symbols-outlined text-[17px]">edit_note</span>
            </span>
            <div className="min-w-0">
              <div className="font-medium text-text-main">{translate("Unsaved setting changes")}</div>
              <div className="truncate text-[11px] text-text-muted">{translate("Changes take effect immediately after saving; unsaved content does not affect request routing.")}</div>
            </div>
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={discardChanges} disabled={busy === "save"}>{translate("Revert")}</Button>
            <Button size="sm" icon="save" loading={busy === "save"} onClick={() => saveSettings()}>{translate("Save Settings")}</Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}


