"use client";

// 规则引擎共享 UI 组件、词典与纯函数：供主面板与各页签子组件复用。
import Badge from "@/shared/components/Badge";
import Button from "@/shared/components/Button";
import Tooltip from "@/shared/components/Tooltip";
import { createTranslator } from "@/i18n/createTranslator";
import { providerDisplayName } from "@/lib/optimizer/providerDisplayName.js";

// 词典翻译包装：使用优化器独立语言包。
const { translate, translateTemplate } = createTranslator("optimizer");

// 把一条未知签名记录拼成可复制的完整日志，便于直接粘贴到反馈或工单。
function buildUnknownSignatureLog(item = {}) {
  // 基础字段逐行输出。
  const lines = [
    `signature: ${item.signature || "-"}`,
    `provider: ${item.provider || "-"}`,
    `status: ${item.statusCode ?? "-"}`,
    `count: ${item.count ?? 0}`,
    `queueStatus: ${item.queueStatus || "-"}`,
    `aiAttemptCount: ${item.aiAttemptCount ?? 0}`,
    `lastAiAttemptAt: ${item.lastAiAttemptAt || "-"}`,
    `firstSeen: ${item.firstSeen || "-"}`,
    `lastSeen: ${item.lastSeen || "-"}`,
  ];
  // 附上采样的原始错误行。
  if (Array.isArray(item.sampleLines) && item.sampleLines.length) {
    lines.push("samples:", ...item.sampleLines);
  }
  // 用换行拼接。
  return lines.join("\n");
}

// 分析记录结果分组：与 summary chip 一一对应。
const RESULT_GROUPS = [
  { key: "created", label: "Rules created", results: ["rule_created", "rule_updated"] },
  { key: "existing", label: "Skipped: existing rule", results: ["skipped_existing_rule"] },
  { key: "notError", label: "Not an error", results: ["skipped_not_error"] },
  { key: "duplicate", label: "Duplicate", results: ["skipped_duplicate", "skipped_duplicate_live"] },
  { key: "outOfScope", label: "Out of scope", results: ["skipped_out_of_scope"] },
  { key: "failed", label: "Failed", results: ["error", "ai_failed", "invalid_ai_output", "skipped_quota", "skipped_no_model", "skipped_ai_backoff"] },
];

// 单页加载条数。
const RECORD_PAGE_SIZE = 200;

// 通用输入框样式（对齐全站 formStyles 令牌，修复原 bg-surface-1 / focus:border-brand 无效类名）。
const inputClassName = "h-9 rounded-lg border border-border bg-surface-2/60 px-3 text-sm text-text-main placeholder:text-text-subtle outline-none transition focus:border-brand-500/60 focus:bg-surface focus:ring-2 focus:ring-brand-500/15 disabled:cursor-not-allowed disabled:opacity-50";

// 子页签：规则、审计、请求追踪、分析记录。
const TABS = [
  { value: "rules", label: "Rules", icon: "rule" },
  { value: "audit", label: "Audit & Review", icon: "fact_check" },
  { value: "trace", label: "Request Trace", icon: "route" },
  { value: "records", label: "Analysis Records", icon: "list_alt" },
];

// 统一表头/单元格样式，规则、审计与记录表共用。
const TH_CLASS = "whitespace-nowrap px-3 py-2 text-left text-[11px] font-medium text-text-muted";
const TD_CLASS = "whitespace-nowrap px-3 py-2";
const ROW_CLASS = "border-t border-border-subtle/60 align-middle hover:bg-surface-2/40";

// 规则状态徽标：不再直接显示英文枚举。
const STATUS_META = {
  active: { variant: "success", label: "Active" },
  decaying: { variant: "warning", label: "Decaying" },
  pending_review: { variant: "info", label: "Pending review" },
  archived: { variant: "default", label: "Archived" },
};

// 供应商友好名称：空值显示占位符，其余交给共享解析器（注册表 + 自定义节点名）。
function getProviderDisplayName(pid) {
  // 空值返回占位符。
  if (!pid) return "-";
  // 未知值原样返回，已登记节点名会解析为友好名称。
  return providerDisplayName(pid) || "-";
}

// 类别翻译词典：后端 category 枚举 → 翻译 key（key 本身也是英文，translate 查词典得中文）。
const CATEGORY_LABELS = {
  short_rate_limit: "Short rate limit",
  quota_exhausted: "Quota exhausted",
  account_disabled: "Account disabled",
  queue: "Queue",
  burst_rate_limit: "Burst rate limit",
  model_missing: "Model missing",
  model_unavailable: "Model unavailable",
  unsupported_model: "Unsupported model",
  transient_not_found: "Transient not found",
  auth_or_forbidden: "Auth / forbidden",
  no_credentials: "No credentials",
  transport: "Transport",
  server_error: "Server error",
  unknown: "Unknown",
};

// 操作翻译词典。
const ACTION_LABELS = {
  cooldown: "Cooldown only",
  avoid: "Avoid",
  observe: "Observe",
  exclude: "Exclude from primary",
  excludeAll: "Exclude entirely",
  precooldown: "Pre-cooldown",
  pause: "Pause",
};

// 来源翻译词典。
const SOURCE_LABELS = {
  auto: "Auto",
  template: "Template",
  manual: "Manual",
  realtime: "Realtime",
  history: "History",
  cold_start: "Cold start",
  user: "User",
  builtin: "Built-in",
  generated: "Generated",
  ai: "AI",
};

// 分析阶段翻译词典：后端 stage 是机器码，界面只展示本地化文案。
const STAGE_LABELS = {
  ai: "AI",
  template: "Template",
  rules: "Rules",
  rule: "Rules",
  filter: "Filter",
  history: "History",
  realtime: "Realtime",
  manual: "Manual",
  cold_start: "Cold start",
};

// 常见分析原因枚举；其余自由文本原样保留，机器码回退“未知”。
const REASON_LABELS = {
  status_not_error: "Status is not an error",
};

// 分析结果翻译词典：覆盖记录接口返回的全部 result 枚举。
const RESULT_LABELS = {
  rule_created: "Rule created",
  rule_updated: "Rule updated",
  skipped_existing_rule: "Skipped: existing rule",
  skipped_not_error: "Not an error",
  skipped_duplicate: "Duplicate",
  skipped_duplicate_live: "Duplicate (live)",
  skipped_out_of_scope: "Out of scope",
  error: "Failed",
  ai_failed: "AI failed",
  invalid_ai_output: "Invalid AI output",
  skipped_quota: "Quota skipped",
  skipped_no_model: "No model available",
  skipped_ai_backoff: "AI backoff",
};

// 取类别显示名：未知类别统一显示“未知”，不暴露后端枚举。
function categoryLabel(category) {
  if (!category) return "-";
  return translate(CATEGORY_LABELS[category] || "Unknown");
}

// 取操作显示名；未知动作不直接显示原始枚举。
function actionLabel(action) {
  if (!action) return "-";
  return translate(ACTION_LABELS[action] || "Unknown");
}

// 取来源显示名；未知来源同样回退“未知”。
function sourceLabel(source) {
  if (!source) return "-";
  return translate(SOURCE_LABELS[source] || "Unknown");
}

// 取阶段显示名；未知阶段不暴露原始机器码。
function stageLabel(stage) {
  if (!stage) return "-";
  return translate(STAGE_LABELS[stage] || "Unknown");
}

// 取分析结果显示名；未知结果统一显示“未知”。
function resultLabel(result) {
  if (!result) return "-";
  return translate(RESULT_LABELS[result] || "Unknown");
}

// 取分析原因显示名：已知枚举走词条，自由文本保留，未知机器码显示“未知”。
function reasonLabel(reason) {
  if (!reason) return "-";
  if (REASON_LABELS[reason]) return translate(REASON_LABELS[reason]);
  return /^[a-z0-9_]+$/.test(reason) ? translate("Unknown") : reason;
}

// 状态徽标组件；未知状态不直接显示原始枚举。
function StatusBadge({ status }) {
  const meta = STATUS_META[status] || { variant: "default", label: "Unknown" };
  return <Badge variant={meta.variant} size="sm">{translate(meta.label)}</Badge>;
}

// 空供应商/模型：不猜测，明确标注为未识别并解释原因。
function UnrecognizedValue() {
  return (
    <Tooltip text={translate("This log line contains no provider or model field; the record is kept as-is instead of guessing.")}>
      <span className="text-text-muted underline decoration-dotted underline-offset-2">{translate("Unrecognized")}</span>
    </Tooltip>
  );
}

// 统一的页签内容容器（对齐全站 Card 令牌）。
function Panel({ children }) {
  return <section className="theme-card rounded-[var(--radius-card)] border border-border-subtle bg-surface p-4 shadow-[var(--shadow-card)] sm:p-5">{children}</section>;
}

// 追踪时间线：错误事件与日志按时间合并后的竖排列表。
function TraceTimeline({ items, loading }) {
  if (loading) return <div className="mt-2 text-[11px] text-text-muted">{translate("Loading…")}</div>;
  if (!items.length) return <div className="mt-2 text-[11px] text-text-muted">{translate("No error events or log lines for this traceId")}</div>;
  return (
    <ol className="mt-3 max-h-[360px] space-y-3 overflow-y-auto border-l border-border pl-4 custom-scrollbar">
      {items.map((item, index) => (
        <li key={`${item.kind}-${index}`} className="relative">
          <span className={`absolute -left-[21px] top-2 size-2 rounded-full ${item.kind === "event" ? "bg-red-500" : "bg-brand-500"}`} />
          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            <Badge variant={item.kind === "event" ? "error" : "default"} size="xs">{item.kind === "event" ? translate("Error event") : translate("Log")}</Badge>
            <span className="text-text-muted">{item.time || "-"}</span>
            {item.kind === "event" ? (
              <>
                <span className="text-text-main">{item.event.provider || "-"} / {item.event.model || "-"}</span>
                <span className="text-text-muted">{item.event.statusCode ?? "-"}</span>
                <span className="font-mono text-text-muted">{item.event.signature || "-"}</span>
              </>
            ) : item.log.prefix ? <span className="font-medium text-brand-700 dark:text-brand-300">[{item.log.prefix}]</span> : null}
          </div>
          <div className="mt-1 break-all font-mono text-[11px] text-text-main">
            {item.kind === "event" ? (item.event.category || item.event.matchedRuleId || translate("Error event")) : item.log.raw}
          </div>
        </li>
      ))}
    </ol>
  );
}

// 规则详情摘要格。
function Summary({ label, value, mono = false }) {
  return (
    <div className="min-w-0 rounded-lg border border-border-subtle bg-surface-2/40 px-2.5 py-2">
      <div className="text-[10px] font-medium uppercase tracking-wide text-text-muted">{label}</div>
      <div className={`mt-1 break-words text-[11px] leading-5 text-text-main ${mono ? "font-mono" : ""}`}>{value}</div>
    </div>
  );
}

// 规则详情中的 JSON 区块：带复制按钮。
function JsonBlock({ title, value, id, copied, copy }) {
  const text = JSON.stringify(value ?? null, null, 2);
  return (
    <div className="min-w-0 rounded-xl border border-border-subtle p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="text-xs font-medium text-text-muted">{title}</div>
        <Button size="xs" variant="ghost" icon={copied === id ? "check" : "content_copy"} onClick={() => copy(text, id)}>
          {copied === id ? translate("Copied!") : translate("Copy")}
        </Button>
      </div>
      <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] text-text-main custom-scrollbar">{text}</pre>
    </div>
  );
}

// 请求追踪结果的中文标签。
const TRACE_OUTCOME_LABELS = {
  served: "Served",
  failed_through: "Failed through",
  unavailable: "Unavailable",
  fast_fail: "Fast fail",
  decided: "Decided",
  open: "Unfinished",
};

// 规则状态筛选项。
const STATUS_FILTERS = [
  { value: "active,decaying,pending_review", label: "Active" },
  { value: "archived", label: "Archived" },
  { value: "", label: "All" },
];

// 可编辑动作：只开放用户能安全理解的冷却/避让。
const EDIT_ACTIONS = [
  { value: "cooldown", label: "Cooldown only" },
  { value: "avoid", label: "Avoid" },
];

// 冷却时长展示：直接显示毫秒值，空值表示跟随类别默认。
function formatCooldownMs(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? `${Math.round(numeric)}` : "-";
}

// 编辑表单默认值。
function buildEditForm(rule) {
  return {
    action: rule?.action === "avoid" ? "avoid" : "cooldown",
    cooldownMs: rule?.cooldownMs == null ? "" : String(rule.cooldownMs),
    category: rule?.category || "unknown",
    scope: String(rule?.scope || "").toLowerCase() === "model" ? "model" : "provider",
    model: rule?.model || "",
    provider: rule?.provider || "",
  };
}

// 导出供主文件与页签子组件使用。
export { buildUnknownSignatureLog, RESULT_GROUPS, RECORD_PAGE_SIZE, inputClassName, TABS, TH_CLASS, TD_CLASS, ROW_CLASS, STATUS_META, getProviderDisplayName, CATEGORY_LABELS, ACTION_LABELS, SOURCE_LABELS, STAGE_LABELS, REASON_LABELS, RESULT_LABELS, categoryLabel, actionLabel, sourceLabel, stageLabel, resultLabel, reasonLabel, StatusBadge, UnrecognizedValue, Panel, TraceTimeline, Summary, JsonBlock, TRACE_OUTCOME_LABELS, STATUS_FILTERS, EDIT_ACTIONS, formatCooldownMs, buildEditForm, translate, translateTemplate };
