"use client";

// 规则引擎面板：规则列表/详情/归档 + 审计、请求追踪与分析记录。
import { useCallback, useEffect, useMemo, useState } from "react";
import Button from "@/shared/components/Button";
import Badge from "@/shared/components/Badge";
import Modal, { ConfirmModal } from "@/shared/components/Modal";
import Tooltip from "@/shared/components/Tooltip";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { translate as translateRuntime, onLocaleChange } from "@/i18n/runtime";
import { buildRuleLifecycleView } from "@/lib/optimizer/ruleLifecycle.js";
// 供应商注册表：用 id / alias 查友好显示名。
import REGISTRY from "open-sse/providers/registry/index.js";

// 词典翻译包装：使用优化器独立语言包。
function translate(text) {
  // 运行时代翻译，缺失时回退英文原文。
  return translateRuntime(text, "optimizer");
}

// 带占位符的文案先查词典再填充动态值。
function translateTemplate(key, values = {}) {
  let text = translate(key);
  Object.entries(values).forEach(([name, value]) => {
    text = text.split(`{${name}}`).join(String(value ?? ""));
  });
  return text;
}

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

// 通用输入框样式。
const inputClassName = "h-9 rounded-lg border border-border-subtle bg-surface-1 px-3 text-sm text-text-main outline-none focus:border-brand";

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

// 查注册表条目：支持 id / alias / aliases 三种匹配。
function findProviderEntry(pid) {
  if (!pid || pid === "__global__" || pid === "unknown") return null;
  return REGISTRY.find((entry) => entry.id === pid || entry.alias === pid || (entry.aliases && entry.aliases.includes(pid))) || null;
}

// 供应商友好名称：优先用注册表 display.name，查不到回退传入值。
function getProviderDisplayName(pid) {
  if (!pid) return "-";
  const entry = findProviderEntry(pid);
  return entry?.display?.name || entry?.name || pid;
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

// 统一的页签内容容器。
function Panel({ children }) {
  return <section className="rounded-2xl border border-border bg-surface p-4 shadow-sm sm:p-5">{children}</section>;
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
            ) : item.log.prefix ? <span className="text-brand">[{item.log.prefix}]</span> : null}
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

// 统一的完整时间展示；非法值回退原始文本。
function formatTime(value) {
  if (!value) return "-";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString("zh-CN", { hour12: false });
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

export default function RuleEngineClient({ initialTraceId = "" } = {}) {
  // 语言切换重渲染触发器。
  const [, setLocaleTick] = useState(0);
  // 当前 tab：rules / audit / trace / records。
  const [tab, setTab] = useState("rules");
  // 规则列表数据。
  const [rules, setRules] = useState([]);
  // 规则列表加载状态。
  const [loadingRules, setLoadingRules] = useState(false);
  // 规则状态过滤值。
  const [statusFilter, setStatusFilter] = useState(STATUS_FILTERS[0].value);
  // 当前打开的规则详情弹窗 id。
  const [detailRuleId, setDetailRuleId] = useState(null);
  // 规则详情数据（含生命周期事件）。
  const [ruleDetail, setRuleDetail] = useState(null);
  // 规则详情加载状态。
  const [detailLoading, setDetailLoading] = useState(false);
  // 待确认归档的规则 id。
  const [archiveTarget, setArchiveTarget] = useState(null);
  // 归档请求进行中。
  const [archiveBusy, setArchiveBusy] = useState(false);
  // 操作提示信息。
  const [message, setMessage] = useState("");
  // 审计数据（规则命中/误伤汇总、待审队列、未知签名）。
  const [auditData, setAuditData] = useState(null);
  // 审计数据加载状态。
  const [loadingAudit, setLoadingAudit] = useState(false);
  // 正在处理的待审规则 id。
  const [reviewBusyId, setReviewBusyId] = useState(null);
  // 手动按 ID 查询（默认折叠）。
  const [traceQueryOpen, setTraceQueryOpen] = useState(false);
  // traceId 查询输入。
  const [traceIdInput, setTraceIdInput] = useState("");
  // traceId 时间线结果。
  const [traceData, setTraceData] = useState(null);
  // traceId 时间线加载状态。
  const [loadingTrace, setLoadingTrace] = useState(false);
  // 最近请求列表（进程内 prefilterTrace）。
  const [recentTraces, setRecentTraces] = useState([]);
  // 最近请求加载状态。
  const [loadingTraces, setLoadingTraces] = useState(false);
  // 请求追踪详情弹窗：选中的请求摘要与开关。
  const [traceDetailTrace, setTraceDetailTrace] = useState(null);
  const [traceDetailOpen, setTraceDetailOpen] = useState(false);
  // 复制反馈。
  const { copied, copy } = useCopyToClipboard();

  // 分析记录页签：列表、总数、汇总、过滤条件与加载状态。
  const [analysisRecords, setAnalysisRecords] = useState([]);
  const [recordsTotal, setRecordsTotal] = useState(0);
  const [recordsSummary, setRecordsSummary] = useState({});
  const [recordFilters, setRecordFilters] = useState({ source: "", result: "", signature: "", jobId: "" });
  // 结果汇总 chip 的当前分组。
  const [resultGroup, setResultGroup] = useState("");
  // 默认隐藏非错误日志，避免正常请求淹没分析结果。
  const [hideNonError, setHideNonError] = useState(true);
  // 分析记录详情弹窗：选中记录，弹窗内同时展示详情与时间线。
  const [recordDetail, setRecordDetail] = useState(null);
  const [loadingRecords, setLoadingRecords] = useState(false);
  // 加载更多进行中。
  const [loadingMore, setLoadingMore] = useState(false);
  // 清空记录二次确认与进行中状态。
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [clearingRecords, setClearingRecords] = useState(false);

  // 内置 auto:* 模板（只读）与类别选项。
  const [builtinRules, setBuiltinRules] = useState([]);
  const [ruleCategories, setRuleCategories] = useState([]);
  // 单条启停进行中的规则 id。
  const [toggleBusyId, setToggleBusyId] = useState(null);
  // 待确认删除的规则。
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deleting, setDeleting] = useState(false);
  // 编辑弹窗与二次确认。
  const [editTarget, setEditTarget] = useState(null);
  const [editForm, setEditForm] = useState(buildEditForm(null));
  const [editConfirmOpen, setEditConfirmOpen] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);
  // 恢复默认二次确认。
  const [restoreTarget, setRestoreTarget] = useState(null);
  const [restoring, setRestoring] = useState(false);
  // 清空学习规则二次确认。
  const [clearRulesOpen, setClearRulesOpen] = useState(false);
  const [clearingRules, setClearingRules] = useState(false);

  // 监听语言切换事件，实时刷新翻译。
  useEffect(() => {
    // 订阅语言变更。
    const unsubscribe = onLocaleChange(() => setLocaleTick((tick) => tick + 1));
    // 卸载时取消订阅。
    return () => unsubscribe();
  }, []);

  // 加载规则列表。
  const loadRules = useCallback(() => {
    // 开始加载。
    setLoadingRules(true);
    // 构造查询参数。
    const params = new URLSearchParams();
    // 状态过滤存在时传入。
    if (statusFilter) params.set("status", statusFilter);
    // 请求规则列表。
    fetch(`/api/optimizer/rules?${params.toString()}`)
      .then((response) => response.json())
      .then((data) => {
        // 写入规则列表。
        setRules(Array.isArray(data.rules) ? data.rules : []);
        // 写入只读内置模板与可编辑类别。
        setBuiltinRules(Array.isArray(data.builtinRules) ? data.builtinRules : []);
        setRuleCategories(Array.isArray(data.categories) ? data.categories : []);
        // 记录错误信息。
        if (data.error) setMessage(data.error);
      })
      .catch(() => setMessage(translate("Failed to load rules")))
      .finally(() => setLoadingRules(false));
  }, [statusFilter]);

  // 当前时间戳用于估算剩余 TTL。
  const [nowMs, setNowMs] = useState(0);

  // 首次与过滤条件变化时加载规则。
  useEffect(() => {
    // 异步触发加载，避免在 effect 内同步 setState。
    const timer = setTimeout(() => loadRules(), 0);
    // 清理定时器。
    return () => clearTimeout(timer);
  }, [loadRules]);

  // 加载命中审计与待审队列数据。
  const loadAudit = useCallback(() => {
    // 开始加载。
    setLoadingAudit(true);
    // 请求审计接口。
    fetch("/api/optimizer/rules/audit")
      .then((response) => response.json())
      .then((data) => {
        // 写入审计数据。
        if (data.ok) setAuditData(data);
        else setMessage(data.error || translate("Failed to load audit data"));
      })
      .catch(() => setMessage(translate("Failed to load audit data")))
      .finally(() => setLoadingAudit(false));
  }, []);

  // 切换到审计页签时加载数据。
  useEffect(() => {
    // 非审计页签不加载。
    if (tab !== "audit") return undefined;
    // 异步触发加载，避免 effect 内同步 setState。
    const timer = setTimeout(() => loadAudit(), 0);
    // 清理定时器。
    return () => clearTimeout(timer);
  }, [tab, loadAudit]);

  // 首次加载审计汇总，供页签徽标显示待审数。
  useEffect(() => {
    const timer = setTimeout(() => loadAudit(), 0);
    return () => clearTimeout(timer);
  }, [loadAudit]);

  // 构造分析记录查询参数；offset > 0 表示加载更多。
  const buildRecordParams = useCallback((offset, limit) => {
    const params = new URLSearchParams();
    // 逐项写入非空过滤条件。
    for (const key of ["source", "result", "signature", "jobId"]) {
      if (recordFilters[key]) params.set(key, recordFilters[key]);
    }
    // 结果汇总 chip 对应多个 result 值。
    const group = RESULT_GROUPS.find((item) => item.key === resultGroup);
    if (group) params.set("results", group.results.join(","));
    // 分页参数由服务端夹取范围。
    params.set("limit", String(limit));
    params.set("offset", String(offset));
    return params;
  }, [recordFilters, resultGroup]);

  // 加载分析记录：offset=0 覆盖列表，offset>0 追加下一页。
  const loadAnalysisRecords = useCallback((offset = 0) => {
    const append = offset > 0;
    if (append) setLoadingMore(true);
    else setLoadingRecords(true);
    fetch(`/api/optimizer/analysis-records?${buildRecordParams(offset, RECORD_PAGE_SIZE).toString()}`)
      .then((response) => response.json())
      .then((data) => {
        const list = Array.isArray(data.records) ? data.records : [];
        setAnalysisRecords((current) => (append ? [...current, ...list] : list));
        // 总数与汇总以 API 为准，不能用当前页长度。
        setRecordsTotal(Number(data.total) || 0);
        setRecordsSummary(data.summaryAll || {});
        if (data.error) setMessage(data.error);
      })
      .catch(() => setMessage(translate("Failed to load analysis records")))
      .finally(() => {
        if (append) setLoadingMore(false);
        else setLoadingRecords(false);
      });
  }, [buildRecordParams]);

  // 切换到分析记录页签或筛选变化时重新加载第一页。
  useEffect(() => {
    // 非当前页签不加载。
    if (tab !== "records") return undefined;
    // 异步触发，避免 effect 内同步 setState。
    const timer = setTimeout(() => loadAnalysisRecords(0), 0);
    // 清理定时器。
    return () => clearTimeout(timer);
  }, [tab, loadAnalysisRecords]);

  // 清空当前筛选条件下的分析记录。
  const clearRecords = () => {
    if (clearingRecords) return;
    setClearingRecords(true);
    fetch(`/api/optimizer/analysis-records?${buildRecordParams(0, 1).toString()}`, { method: "DELETE" })
      .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
      .then(({ ok, data }) => {
        if (ok && data.ok) {
          setMessage(translateTemplate("Deleted {count} analysis records", { count: data.deleted ?? 0 }));
          setClearConfirmOpen(false);
          setExpandedRecordId(null);
          loadAnalysisRecords(0);
        } else {
          setMessage(data.error || translate("Failed to clear analysis records"));
        }
      })
      .catch(() => setMessage(translate("Failed to clear analysis records")))
      .finally(() => setClearingRecords(false));
  };

  // 是否存在实际筛选条件（隐藏非错误只是展示开关，不算筛选）。
  const hasRecordFilters = Boolean(resultGroup) || Object.values(recordFilters).some(Boolean);
  // 默认隐藏非错误日志；选择“非错误”chip 时自然只显示该组。
  const visibleRecords = useMemo(() => (hideNonError && !resultGroup
    ? analysisRecords.filter((record) => record.result !== "skipped_not_error")
    : analysisRecords), [analysisRecords, hideNonError, resultGroup]);
  const hiddenNonErrorCount = analysisRecords.length - visibleRecords.length;
  // 汇总 chip 计数来自不受 result 分组影响的 summaryAll。
  const summaryCount = (group) => group.results.reduce((sum, key) => sum + (Number(recordsSummary[key]) || 0), 0);
  const summaryTotal = Object.values(recordsSummary).reduce((sum, count) => sum + (Number(count) || 0), 0);

  // 审核待审规则：active 通过，archived 驳回。
  const reviewRule = (ruleId, status) => {
    // 防止重复提交。
    if (reviewBusyId) return;
    setReviewBusyId(ruleId);
    // 发送状态变更请求。
    fetch(`/api/optimizer/rules/${encodeURIComponent(ruleId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status, reason: status === "active" ? "manual_approve" : "manual_reject" }),
    })
      .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
      .then(({ ok, data }) => {
        // 成功提示并刷新审计与规则列表。
        if (ok && data.ok) {
          setMessage(translate(status === "active" ? "Rule approved" : "Rule rejected"));
          loadAudit();
          loadRules();
        } else {
          setMessage(data.error || translate("Review action failed"));
        }
      })
      .catch(() => setMessage(translate("Review action failed")))
      .finally(() => setReviewBusyId(null));
  };

  // 定时刷新当前时间，驱动剩余 TTL 展示。
  useEffect(() => {
    // 异步初始化时间戳。
    const kickoff = setTimeout(() => setNowMs(Date.now()), 0);
    // 每 30 秒更新一次。
    const interval = setInterval(() => setNowMs(Date.now()), 30000);
    // 清理定时器。
    return () => {
      clearTimeout(kickoff);
      clearInterval(interval);
    };
  }, []);

  // 打开规则详情弹窗并加载生命周期事件。
  const openRuleDetail = (ruleId) => {
    setDetailRuleId(ruleId);
    setRuleDetail(null);
    setDetailLoading(true);
    fetch(`/api/optimizer/rules/${encodeURIComponent(ruleId)}`)
      .then((response) => response.json())
      .then((data) => {
        // 写入详情。
        if (data.rule) setRuleDetail(data);
        else setMessage(data.error || translate("Failed to load rule details"));
      })
      .catch(() => setMessage(translate("Failed to load rule details")))
      .finally(() => setDetailLoading(false));
  };

  // 关闭详情弹窗。
  const closeRuleDetail = () => {
    setDetailRuleId(null);
    setRuleDetail(null);
    setDetailLoading(false);
  };

  // 归档规则：二次确认后提交。
  const confirmArchiveRule = () => {
    const ruleId = archiveTarget;
    if (!ruleId || archiveBusy) return;
    setArchiveBusy(true);
    fetch(`/api/optimizer/rules/${encodeURIComponent(ruleId)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: "archived", reason: "manual" }) })
      .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
      .then(({ ok, data }) => {
        if (ok && data.ok) {
          setMessage(translate("Rule archived"));
          setArchiveTarget(null);
          closeRuleDetail();
          loadRules();
          loadAudit();
        } else {
          setMessage(data.error || translate("Failed to archive rule"));
        }
      })
      .catch(() => setMessage(translate("Failed to archive rule")))
      .finally(() => setArchiveBusy(false));
  };

  // 单条启停：不写 7 天重建冷却，保存后立即刷新快照。
  const toggleRule = (rule) => {
    // 防止重复点击。
    if (!rule?.ruleId || toggleBusyId) return;
    setToggleBusyId(rule.ruleId);
    fetch(`/api/optimizer/rules/${encodeURIComponent(rule.ruleId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: rule.enabled === false }),
    })
      .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
      .then(({ ok, data }) => {
        if (ok && data.ok) {
          setMessage(translate(rule.enabled === false ? "Enabled" : "Disabled"));
          loadRules();
          loadAudit();
        } else {
          setMessage(data.message || data.error || translate("Failed to save rule"));
        }
      })
      .catch(() => setMessage(translate("Failed to save rule")))
      .finally(() => setToggleBusyId(null));
  };

  // 打开编辑弹窗。
  const openEditRule = (rule) => {
    setEditTarget(rule);
    setEditForm(buildEditForm(rule));
    setEditConfirmOpen(false);
  };

  // 关闭编辑弹窗。
  const closeEditRule = () => {
    if (savingEdit) return;
    setEditTarget(null);
    setEditConfirmOpen(false);
  };

  // 提交编辑：先二次确认，再发送 PATCH。
  const submitEditRule = () => {
    if (!editTarget || savingEdit) return;
    setSavingEdit(true);
    const payload = {
      action: editForm.action,
      cooldownMs: editForm.cooldownMs === "" ? null : Number(editForm.cooldownMs),
      category: editForm.category,
      scope: editForm.scope,
      model: editForm.scope === "model" ? editForm.model : "",
      provider: editForm.provider,
    };
    fetch(`/api/optimizer/rules/${encodeURIComponent(editTarget.ruleId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
      .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
      .then(({ ok, data }) => {
        if (ok && data.ok) {
          setMessage(translate("Saved"));
          setEditTarget(null);
          setEditConfirmOpen(false);
          loadRules();
          loadAudit();
        } else {
          setMessage(data.message || data.error || translate("Failed to save rule"));
        }
      })
      .catch(() => setMessage(translate("Failed to save rule")))
      .finally(() => setSavingEdit(false));
  };

  // 单条删除：二次确认后硬删除学习/自动规则。
  const confirmDeleteRule = () => {
    const rule = deleteTarget;
    if (!rule || deleting) return;
    setDeleting(true);
    fetch(`/api/optimizer/rules/${encodeURIComponent(rule.ruleId)}`, { method: "DELETE" })
      .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
      .then(({ ok, data }) => {
        if (ok && data.ok) {
          setMessage(translate("Rule deleted"));
          setDeleteTarget(null);
          loadRules();
          loadAudit();
        } else {
          setMessage(data.message || data.error || translate("Failed to delete rule"));
        }
      })
      .catch(() => setMessage(translate("Failed to delete rule")))
      .finally(() => setDeleting(false));
  };

  // 恢复默认：二次确认后写回首次编辑前的字段快照。
  const confirmRestoreRule = () => {
    const rule = restoreTarget;
    if (!rule || restoring) return;
    setRestoring(true);
    fetch(`/api/optimizer/rules/${encodeURIComponent(rule.ruleId)}/restore`, { method: "POST" })
      .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
      .then(({ ok, data }) => {
        if (ok && data.ok) {
          setMessage(translate("Saved"));
          setRestoreTarget(null);
          setEditTarget(null);
          loadRules();
          loadAudit();
        } else {
          setMessage(data.error || translate("Failed to restore defaults"));
        }
      })
      .catch(() => setMessage(translate("Failed to restore defaults")))
      .finally(() => setRestoring(false));
  };

  // 清空学习规则：二次确认后删除模板/自动生成的规则，内置模板与用户规则保留。
  const confirmClearRules = () => {
    if (clearingRules) return;
    setClearingRules(true);
    fetch("/api/optimizer/rules/clear", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: true }),
    })
      .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
      .then(({ ok, data }) => {
        if (ok && data.ok) {
          setMessage(translateTemplate("Deleted {count} rules", { count: data.deleted ?? 0 }));
          setClearRulesOpen(false);
          loadRules();
          loadAudit();
        } else {
          setMessage(data.message || data.error || translate("Failed to clear learned rules"));
        }
      })
      .catch(() => setMessage(translate("Failed to clear learned rules")))
      .finally(() => setClearingRules(false));
  };

  // 按 traceId 查询时间线（错误事件 + 相关日志行）；openDetail 为真时直接打开追踪详情弹窗。
  const loadTraceById = (traceId, { openDetail = false } = {}) => {
    const id = String(traceId || "").trim();
    if (!id) {
      setMessage(translate("traceId is required"));
      return;
    }
    setLoadingTrace(true);
    setTraceData(null);
    fetch(`/api/optimizer/rules/trace?traceId=${encodeURIComponent(id)}`)
      .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
      .then(({ ok, data }) => {
        if (ok && data.ok) {
          setTraceData(data);
          if (openDetail) setTraceDetailOpen(true);
        } else setMessage(data.error || translate("Failed to load trace timeline"));
      })
      .catch(() => setMessage(translate("Failed to load trace timeline")))
      .finally(() => setLoadingTrace(false));
  };

  // 手动输入查询。
  const loadTrace = () => {
    setTraceDetailTrace(null);
    loadTraceById(traceIdInput, { openDetail: true });
  };

  // 最近请求列表：只读 prefilterTrace 进程内环形缓冲。
  const loadRecentTraces = useCallback(() => {
    setLoadingTraces(true);
    fetch("/api/optimizer/rules/traces?limit=50")
      .then((response) => response.json())
      .then((data) => {
        setRecentTraces(Array.isArray(data.traces) ? data.traces : []);
        if (data.error) setMessage(data.error);
      })
      .catch(() => setMessage(translate("Failed to load recent requests")))
      .finally(() => setLoadingTraces(false));
  }, []);

  // 切到请求追踪页签时加载最近请求。
  useEffect(() => {
    if (tab !== "trace") return undefined;
    const timer = setTimeout(() => loadRecentTraces(), 0);
    return () => clearTimeout(timer);
  }, [tab, loadRecentTraces]);

  // 外部传入 traceId（控制台日志或分析记录）时直接定位追踪详情。
  useEffect(() => {
    if (!initialTraceId) return undefined;
    // 下一次事件循环再切换，避免在 effect 内同步 setState 触发级联渲染。
    const timer = setTimeout(() => {
      setTab("trace");
      setTraceIdInput(initialTraceId);
      setTraceDetailTrace(null);
      loadTraceById(initialTraceId, { openDetail: true });
    }, 0);
    return () => clearTimeout(timer);
  }, [initialTraceId]);

  // 从分析记录跳转追踪。
  const openTrace = (traceId) => {
    setTab("trace");
    setTraceIdInput(traceId);
    setTraceDetailTrace(null);
    loadTraceById(traceId, { openDetail: true });
  };

  // 打开某条最近请求的详情弹窗：详情与时间线一起展示，不再滚动页面。
  const openTraceDetail = (trace) => {
    setTraceDetailTrace(trace || null);
    setTraceDetailOpen(true);
    setTraceData(null);
    loadTraceById(trace?.id, { openDetail: true });
  };

  // 关闭追踪详情弹窗并清空本次时间线，避免下次打开闪现旧数据。
  const closeTraceDetail = () => {
    setTraceDetailOpen(false);
    setTraceDetailTrace(null);
    setTraceData(null);
  };

  // 打开分析记录详情弹窗；有 traceId 时同时加载时间线。
  const openRecordDetail = (record) => {
    setRecordDetail(record);
    setTraceData(null);
    if (record?.traceId) loadTraceById(record.traceId);
  };

  // 关闭分析记录详情弹窗。
  const closeRecordDetail = () => {
    setRecordDetail(null);
    setTraceData(null);
  };

  // 把错误事件与日志按时间合并成竖向时间线。
  const traceTimeline = useMemo(() => {
    if (!traceData) return [];
    // 把 HH:MM:SS 转成当天秒数，用于与事件时间比较。
    const secondsOf = (value) => {
      const match = String(value || "").match(/(\d{2}):(\d{2}):(\d{2})/);
      return match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : null;
    };
    const items = [];
    (traceData.events || []).forEach((event) => {
      const date = new Date(event.createdAt);
      items.push({
        kind: "event",
        order: Number.isNaN(date.getTime()) ? 0 : date.getHours() * 3600 + date.getMinutes() * 60 + date.getSeconds(),
        time: Number.isNaN(date.getTime()) ? "" : event.createdAt,
        event,
      });
    });
    (traceData.logs || []).forEach((log, index) => {
      items.push({ kind: "log", order: secondsOf(log.raw) ?? Number.MAX_SAFE_INTEGER - index, time: String(log.raw || "").match(/\d{2}:\d{2}:\d{2}/)?.[0] || "", log });
    });
    return items.sort((left, right) => left.order - right.order);
  }, [traceData]);

  // 计算 TTL 剩余文本。
  const formatRemaining = (rule) => {
    // 时间戳尚未初始化时返回占位符。
    if (!nowMs) return "-";
    // 候选到期时间列表。
    const deadlines = [];
    // ttlMs 到期时间。
    if (Number(rule.ttlMs) > 0 && rule.activatedAt) deadlines.push(Date.parse(rule.activatedAt) + Number(rule.ttlMs));
    // maxTtlMs 到期时间。
    if (Number(rule.maxTtlMs) > 0 && rule.createdAt) deadlines.push(Date.parse(rule.createdAt) + Number(rule.maxTtlMs));
    // 无 TTL 显示永不或 "-"。
    if (!deadlines.length) return "-";
    // 取最近的到期时间。
    const next = Math.min(...deadlines);
    // 计算剩余毫秒。
    const remaining = Math.max(0, next - nowMs);
    // 超过 1 小时按分钟显示，否则按秒。
    if (remaining >= 3600000) return `${Math.floor(remaining / 3600000)}h`;
    if (remaining >= 60000) return `${Math.floor(remaining / 60000)}m`;
    return `${Math.floor(remaining / 1000)}s`;
  };

  // 格式化 JSON 展示。
  const pretty = (value) => JSON.stringify(value ?? null, null, 2);

  // 渲染页面主体。
  return (
    <div className="space-y-4">
      {/* 操作提示条 */}
      {message ? <div className="rounded-lg border border-border-subtle bg-surface-2/60 px-3 py-2 text-xs text-text-muted">{message}</div> : null}

      {/* 子页签：与智能路由顶部 tab 使用同一分段控件样式 */}
      <div role="tablist" aria-label={translate("Rule engine sections")} className="flex w-full items-center gap-1 overflow-x-auto rounded-[12px] bg-surface-2 p-1 custom-scrollbar sm:w-fit">
        {TABS.map((item) => {
          const active = tab === item.value;
          // 规则页签显示规则数，审计页签显示待审数。
          const count = item.value === "rules" ? rules.length : item.value === "audit" ? (Number(auditData?.totals?.pendingReview) || 0) : 0;
          return (
            <button
              key={item.value}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setTab(item.value)}
              className={`flex h-9 shrink-0 items-center gap-1.5 rounded-[9px] px-3 text-xs font-medium transition-all ${active ? "bg-surface text-text-main shadow-sm" : "text-text-muted hover:text-text-main"}`}
            >
              <span className="material-symbols-outlined text-[16px]">{item.icon}</span>
              {translate(item.label)}
              {count ? <Badge variant={active ? "primary" : "default"} size="xs">{count}</Badge> : null}
            </button>
          );
        })}
      </div>

      {/* 规则列表 tab */}
      {tab === "rules" ? (
        <Panel>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-text-muted">{translate("Status filter")}</span>
            <select className={inputClassName} value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
              {STATUS_FILTERS.map((item) => (
                <option key={item.value || "all"} value={item.value}>{translate(item.label)}</option>
              ))}
            </select>
            <Button size="sm" variant="outline" onClick={loadRules} loading={loadingRules}>{translate("Refresh")}</Button>
            {/* 一键清空学习规则：只删模板/实时解析/AI 生成的规则，内置模板与用户规则保留 */}
            <Button
              size="sm"
              variant="outline"
              className="ml-auto border-red-500/30 text-red-600 hover:bg-red-500/10"
              icon="delete_sweep"
              disabled={loadingRules || clearingRules}
              onClick={() => setClearRulesOpen(true)}
            >
              {translate("Clear learned rules")}
            </Button>
          </div>
          {/* 归档说明常驻，避免用户误以为归档只是换个筛选条件。 */}
          <p className="mt-2 text-[11px] leading-5 text-text-muted">
            {translate("Archive = disable this rule and remove its effect on ordering; the record is kept for auditing, and after a manual archive the same error type will not be rebuilt automatically for 7 days.")}
          </p>

          {/* 规则表格 */}
          <div className="mt-3 overflow-x-auto custom-scrollbar">
            <table className="w-full min-w-[1600px] text-left text-xs text-text-main">
              <thead className="sticky top-0 bg-surface text-text-muted">
                <tr>
                  <th className={TH_CLASS}>{translate("Provider")}</th>
                  <th className={TH_CLASS}>{translate("Model")}</th>
                  <th className={TH_CLASS}>{translate("Category")}</th>
                  <th className={TH_CLASS}>{translate("Action")}</th>
                  <th className={TH_CLASS}>{translate("Cooldown (ms)")}</th>
                  <th className={TH_CLASS}>{translate("Source")}</th>
                  <th className={TH_CLASS}>{translate("Status")}</th>
                  <th className={TH_CLASS}>{translate("Enabled")}</th>
                  <th className={TH_CLASS}>{translate("Hits")}</th>
                  <th className={TH_CLASS}>{translate("False positive rate")}</th>
                  <th className={TH_CLASS}>{translate("TTL remaining")}</th>
                  <th className={TH_CLASS}>{translate("Last hit")}</th>
                  <th className={TH_CLASS}>{translate("Created")}</th>
                  <th className={TH_CLASS}>{translate("Actions")}</th>
                </tr>
              </thead>
              <tbody>
                {rules.length === 0 ? (
                  <tr><td colSpan={14} className="px-3 py-6 text-center text-text-muted">{loadingRules ? translate("Loading…") : translate("No rules found")}</td></tr>
                ) : rules.map((rule) => (
                  <tr key={rule.ruleId} className={ROW_CLASS}>
                    <td className={TD_CLASS}>{getProviderDisplayName(rule.provider)}</td>
                    <td className={TD_CLASS}>{rule.model || <span className="text-text-muted">{translate("No model")}</span>}</td>
                    <td className={TD_CLASS}>{categoryLabel(rule.category)}</td>
                    <td className={TD_CLASS}>{actionLabel(rule.action)}</td>
                    <td className={TD_CLASS}>{formatCooldownMs(rule.cooldownMs)}</td>
                    <td className={TD_CLASS}>{sourceLabel(rule.source)}</td>
                    <td className={TD_CLASS}><StatusBadge status={rule.status} /></td>
                    <td className={TD_CLASS}>
                      <Badge variant={rule.enabled === false ? "default" : "success"} size="sm">
                        {translate(rule.enabled === false ? "Disabled" : "Enabled")}
                      </Badge>
                    </td>
                    <td className={TD_CLASS}>{rule.hitCount ?? 0}</td>
                    <td className={TD_CLASS}>{rule.hitCount > 0 ? `${Math.round(((rule.falsePositiveCount || 0) / rule.hitCount) * 100)}%` : "0%"}</td>
                    <td className={TD_CLASS}>{formatRemaining(rule)}</td>
                    <td className={TD_CLASS}>{formatTime(rule.lastHitAt)}</td>
                    <td className={TD_CLASS}>{formatTime(rule.createdAt)}</td>
                    <td className={TD_CLASS}>
                      <div className="flex flex-wrap items-center gap-1">
                        <Button size="xs" variant="ghost" onClick={() => openRuleDetail(rule.ruleId)}>{translate("Rule details")}</Button>
                        <Button size="xs" variant="outline" loading={toggleBusyId === rule.ruleId} onClick={() => toggleRule(rule)}>
                          {translate(rule.enabled === false ? "Enable" : "Disable")}
                        </Button>
                        <Button size="xs" variant="outline" onClick={() => openEditRule(rule)}>{translate("Edit")}</Button>
                        <Button size="xs" variant="outline" className="border-red-500/30 text-red-600 hover:bg-red-500/10" onClick={() => setDeleteTarget(rule)}>{translate("Delete")}</Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* 内置 auto:* 模板：只读展示，禁止删除/编辑 */}
          <div className="mt-4 rounded-xl border border-border-subtle p-3">
            <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-text-main">
              <span className="material-symbols-outlined text-[16px]">lock</span>
              {translate("Built-in rules")}
              <Badge variant="default" size="xs">{builtinRules.length}</Badge>
              <span className="text-[11px] font-normal text-text-muted">{translate("Read-only")}</span>
            </div>
            <p className="mt-1 text-[11px] leading-5 text-text-muted">
              {translate("Built-in auto rules are read-only and cannot be deleted.")}
            </p>
            <div className="mt-2 overflow-x-auto custom-scrollbar">
              <table className="w-full min-w-[720px] text-left text-[11px] text-text-main">
                <thead className="text-text-muted">
                  <tr>
                    <th className={TH_CLASS}>auto:*</th>
                    <th className={TH_CLASS}>{translate("Category")}</th>
                    <th className={TH_CLASS}>{translate("Action")}</th>
                    <th className={TH_CLASS}>{translate("Cooldown (ms)")}</th>
                    <th className={TH_CLASS}>{translate("Hits")}</th>
                    <th className={TH_CLASS}>{translate("Last hit")}</th>
                  </tr>
                </thead>
                <tbody>
                  {builtinRules.map((rule) => (
                    <tr key={rule.ruleId} className={ROW_CLASS}>
                      <td className={`${TD_CLASS} font-mono`}>{rule.ruleId}</td>
                      <td className={TD_CLASS}>{categoryLabel(rule.category)}</td>
                      <td className={TD_CLASS}>{actionLabel(rule.action)}</td>
                      <td className={TD_CLASS}>{formatCooldownMs(rule.cooldownMs)}</td>
                      <td className={TD_CLASS}>{rule.hitCount ?? 0}</td>
                      <td className={TD_CLASS}>{formatTime(rule.lastHitAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </Panel>
      ) : tab === "audit" ? (
        /* 审计与待审队列 tab */
        <section className="space-y-3 rounded-2xl border border-border bg-surface p-4 shadow-sm sm:p-5">
          <div className="flex items-center gap-2">
            <Button size="sm" variant="outline" loading={loadingAudit} onClick={loadAudit}>{translate("Refresh")}</Button>
            {auditData?.generatedAt ? <span className="text-xs text-text-muted">{auditData.generatedAt}</span> : null}
          </div>

          {/* 汇总指标 */}
          {auditData?.totals ? (
            <div className="grid gap-2 text-xs sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-lg border border-border-subtle bg-surface-1 p-2">{translate("Rules")}: {auditData.totals.rules}</div>
              <div className="rounded-lg border border-border-subtle bg-surface-1 p-2">{translate("Active")}: {auditData.totals.active} · {translate("Decaying")}: {auditData.totals.decaying}</div>
              <div className="rounded-lg border border-border-subtle bg-surface-1 p-2">{translate("Pending review")}: {auditData.totals.pendingReview} · {translate("Archived")}: {auditData.totals.archived}</div>
              <div className="rounded-lg border border-border-subtle bg-surface-1 p-2">{translate("Hits")}: {auditData.totals.totalHits} · {translate("False positive rate")}: {Math.round((auditData.totals.overallFalsePositiveRate || 0) * 100)}%</div>
            </div>
          ) : null}

          {/* 待审队列：exclude/excludeAll 等需人工确认的规则 */}
          <div>
            <div className="text-xs font-medium text-text-muted">{translate("Pending review queue")}</div>
            <div className="mt-1 overflow-x-auto">
              <table className="w-full text-left text-xs text-text-main">
                <thead className="text-text-muted">
                  <tr>
                    <th className={TH_CLASS}>{translate("Provider")}</th>
                    <th className={TH_CLASS}>{translate("Category")}</th>
                    <th className={TH_CLASS}>{translate("Action")}</th>
                    <th className={TH_CLASS}>{translate("Match conditions")}</th>
                    <th className={TH_CLASS}>{translate("Source")}</th>
                    <th className={TH_CLASS}>{translate("Actions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {(auditData?.reviewQueue || []).length === 0 ? (
                    <tr><td colSpan={6} className="px-3 py-6 text-center text-text-muted">{loadingAudit ? translate("Loading…") : translate("No pending review rules")}</td></tr>
                  ) : auditData.reviewQueue.map((rule) => (
                    <tr key={rule.ruleId} className={ROW_CLASS}>
                      <td className={TD_CLASS}>{getProviderDisplayName(rule.provider)}</td>
                      <td className={TD_CLASS}>{categoryLabel(rule.category)}</td>
                      <td className={TD_CLASS}>{actionLabel(rule.action)}</td>
                      <td className={TD_CLASS}>
                        <div className="flex items-center gap-1">
                          <code className="max-w-[18rem] truncate text-[11px]" title={JSON.stringify(rule.match)}>{JSON.stringify(rule.match)}</code>
                          <Button
                            size="xs"
                            variant="ghost"
                            className="shrink-0 !h-6 !px-1"
                            icon={copied === `match-${rule.ruleId}` ? "check" : "content_copy"}
                            onClick={() => copy(JSON.stringify(rule.match), `match-${rule.ruleId}`)}
                          />
                        </div>
                      </td>
                      <td className={TD_CLASS}>{sourceLabel(rule.source)}</td>
                      <td className={TD_CLASS}>
                        <div className="flex gap-1">
                          <Button size="xs" variant="primary" loading={reviewBusyId === rule.ruleId} onClick={() => reviewRule(rule.ruleId, "active")}>{translate("Approve")}</Button>
                          <Button size="xs" variant="danger" loading={reviewBusyId === rule.ruleId} onClick={() => reviewRule(rule.ruleId, "archived")}>{translate("Reject")}</Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* 高命中规则审计 */}
          <div>
            <div className="text-xs font-medium text-text-muted">{translate("Top hit rules")}</div>
            <div className="mt-1 overflow-x-auto">
              <table className="w-full text-left text-xs text-text-main">
                <thead className="text-text-muted">
                  <tr>
                    <th className={TH_CLASS}>{translate("Provider")}</th>
                    <th className={TH_CLASS}>{translate("Category")}</th>
                    <th className={TH_CLASS}>{translate("Action")}</th>
                    <th className={TH_CLASS}>{translate("Status")}</th>
                    <th className={TH_CLASS}>{translate("Hits")}</th>
                    <th className={TH_CLASS}>{translate("False positives")}</th>
                    <th className={TH_CLASS}>{translate("False positive rate")}</th>
                    <th className={TH_CLASS}>{translate("Last hit")}</th>
                  </tr>
                </thead>
                <tbody>
                  {(auditData?.topHits || []).length === 0 ? (
                    <tr><td colSpan={8} className="px-3 py-6 text-center text-text-muted">{loadingAudit ? translate("Loading…") : translate("No rules found")}</td></tr>
                  ) : auditData.topHits.map((rule) => (
                    <tr key={rule.ruleId} className={ROW_CLASS}>
                      <td className={TD_CLASS}>{getProviderDisplayName(rule.provider)}</td>
                      <td className={TD_CLASS}>{categoryLabel(rule.category)}</td>
                      <td className={TD_CLASS}>{actionLabel(rule.action)}</td>
                      <td className={TD_CLASS}>{translate(rule.status || "-")}</td>
                      <td className={TD_CLASS}>{rule.hitCount ?? 0}</td>
                      <td className={TD_CLASS}>{rule.falsePositiveCount ?? 0}</td>
                      <td className={TD_CLASS}>{Math.round((rule.falsePositiveRate || 0) * 100)}%</td>
                      <td className={TD_CLASS}>{rule.lastHitAt || "-"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* 未知签名队列 */}
          <div>
            <div className="text-xs font-medium text-text-muted">{translate("Unknown signature queue")}</div>
            {(auditData?.unknownSignatures || []).length === 0 ? (
              <div className="mt-1 text-xs text-text-muted">{loadingAudit ? translate("Loading…") : translate("No unknown signatures")}</div>
            ) : (
              <div className="mt-1 max-h-60 overflow-auto">
                <table className="w-full text-left text-[11px] text-text-main">
                  <thead className="sticky top-0 bg-surface-2 text-text-muted">
                    <tr>
                      <th className={TH_CLASS}>{translate("Signature")}</th>
                      <th className={TH_CLASS}>{translate("Provider")}</th>
                      <th className={TH_CLASS}>{translate("Count")}</th>
                      <th className={TH_CLASS}>{translate("Queue status")}</th>
                      <th className={TH_CLASS}>{translate("Last seen")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {auditData.unknownSignatures.map((item) => (
                      <tr key={item.signature} className={ROW_CLASS}>
                        <td className={`${TD_CLASS} font-mono`}>
                          <div className="flex items-center gap-1.5">
                            <span className="break-all">{item.signature}</span>
                            <Button
                              size="xs"
                              variant="ghost"
                              className="shrink-0 !h-6 !px-1"
                              icon={copied === `sig-${item.signature}` ? "check" : "content_copy"}
                              onClick={() => copy(item.signature, `sig-${item.signature}`)}
                            />
                            {/* 复制整条日志（含样本行），方便反馈问题时直接粘贴 */}
                            <Button
                              size="xs"
                              variant="ghost"
                              className="shrink-0 !h-6 !px-1"
                              icon={copied === `log-${item.signature}` ? "check" : "article"}
                              onClick={() => copy(buildUnknownSignatureLog(item), `log-${item.signature}`)}
                            />
                          </div>
                        </td>
                        <td className={TD_CLASS}>{getProviderDisplayName(item.provider)}</td>
                        <td className={TD_CLASS}>{item.count ?? 0}</td>
                        <td className={TD_CLASS}>{item.queueStatus || "-"}</td>
                        <td className={TD_CLASS}>{item.lastSeen || "-"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      ) : tab === "records" ? (
        /* 分析记录 tab：逐条日志是否分析、结果与原因 */
        <section className="space-y-3 rounded-2xl border border-border bg-surface p-4 shadow-sm sm:p-5">
          {/* 过滤条件 */}
          <div className="flex flex-wrap items-center gap-2">
            <select className={inputClassName} value={recordFilters.source} onChange={(event) => setRecordFilters((prev) => ({ ...prev, source: event.target.value }))}>
              <option value="">{translate("All sources")}</option>
              <option value="realtime">{translate("Realtime")}</option>
              <option value="history">{translate("History")}</option>
            </select>
            <input className={inputClassName} placeholder={translate("Filter by result")} value={recordFilters.result} onChange={(event) => setRecordFilters((prev) => ({ ...prev, result: event.target.value }))} />
            <input className={`${inputClassName} w-64`} placeholder={translate("Filter by signature")} value={recordFilters.signature} onChange={(event) => setRecordFilters((prev) => ({ ...prev, signature: event.target.value }))} />
            <input className={inputClassName} placeholder={translate("Filter by jobId")} value={recordFilters.jobId} onChange={(event) => setRecordFilters((prev) => ({ ...prev, jobId: event.target.value }))} />
            <Button size="sm" variant="outline" loading={loadingRecords} onClick={() => loadAnalysisRecords(0)}>{translate("Refresh")}</Button>
            {/* 复制当前筛选后可见的分析记录，便于整段粘贴排查 */}
            <Button
              size="sm"
              variant="outline"
              icon={copied === "records-copy" ? "check" : "content_copy"}
              disabled={!visibleRecords.length}
              onClick={() => copy(JSON.stringify(visibleRecords, null, 2), "records-copy")}
            >
              {translate("Copy visible")}
            </Button>
            <label className="flex items-center gap-1.5 text-[11px] text-text-muted">
              <input type="checkbox" className="size-3.5 accent-brand-500" checked={hideNonError} onChange={(event) => setHideNonError(event.target.checked)} />
              {translate("Hide non-error logs")}
            </label>
            <Button
              size="sm"
              variant="outline"
              className="border-red-500/30 text-red-600 hover:bg-red-500/10"
              icon="delete"
              disabled={loadingRecords || recordsTotal === 0}
              onClick={() => setClearConfirmOpen(true)}
            >
              {hasRecordFilters
                ? `${translate("Clear filtered results")} (${recordsTotal})`
                : `${translate("Clear all records")} (${recordsTotal})`}
            </Button>
          </div>

          {/* 结果汇总 chip：点击即筛选 */}
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setResultGroup("")}
              className={`flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-[11px] transition ${!resultGroup ? "border-brand-500 bg-brand-500/15 font-medium text-brand-600" : "border-border text-text-muted hover:text-text-main"}`}
            >
              {translate("All")}
              <span className="font-mono">{summaryTotal}</span>
            </button>
            {RESULT_GROUPS.map((group) => (
              <button
                key={group.key}
                type="button"
                onClick={() => setResultGroup((current) => (current === group.key ? "" : group.key))}
                className={`flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-[11px] transition ${resultGroup === group.key ? "border-brand-500 bg-brand-500/15 font-medium text-brand-600" : "border-border text-text-muted hover:text-text-main"}`}
              >
                {translate(group.label)}
                <span className="font-mono">{summaryCount(group)}</span>
              </button>
            ))}
            <span className="ml-auto text-xs text-text-muted">{translate("Total")}: {recordsTotal}</span>
          </div>

          {/* 记录表格 */}
          <div className="max-h-[480px] overflow-auto overscroll-contain custom-scrollbar">
            <table className="w-full min-w-[1680px] text-left text-xs text-text-main">
              <thead className="sticky top-0 z-10 bg-surface text-text-muted">
                <tr>
                  <th className={TH_CLASS}>{translate("Time")}</th>
                  <th className={TH_CLASS}>{translate("Source")}</th>
                  <th className={TH_CLASS}>{translate("Stage")}</th>
                  <th className={TH_CLASS}>{translate("Result")}</th>
                  <th className={TH_CLASS}>{translate("Provider")}</th>
                  <th className={TH_CLASS}>{translate("Model")}</th>
                  <th className={TH_CLASS}>{translate("Status")}</th>
                  <th className={TH_CLASS}>{translate("Signature")}</th>
                  <th className={TH_CLASS}>{translate("Rule ID")}</th>
                  <th className={TH_CLASS}>{translate("Reason")}</th>
                  <th className={TH_CLASS}>{translate("Target")}</th>
                  <th className={TH_CLASS}>{translate("Hit model")}</th>
                  <th className={TH_CLASS}>{translate("Total tokens")}</th>
                  <th className={TH_CLASS}>{translate("Attempt details")}</th>
                </tr>
              </thead>
              <tbody>
                {visibleRecords.length === 0 ? (
                  <tr><td colSpan={14} className="px-3 py-6 text-center text-text-muted">{loadingRecords ? translate("Loading…") : translate("No analysis records")}</td></tr>
                ) : visibleRecords.map((record) => (
                  <tr key={record.id} className={ROW_CLASS}>
                      <td className={TD_CLASS}>{record.createdAt || "-"}</td>
                      <td className={TD_CLASS}>{sourceLabel(record.source)}</td>
                      <td className={TD_CLASS}>{stageLabel(record.stage)}</td>
                      <td className={TD_CLASS}>{resultLabel(record.result)}</td>
                      <td className={TD_CLASS}>{record.provider ? getProviderDisplayName(record.provider) : <UnrecognizedValue />}</td>
                      <td className={TD_CLASS}>{record.model || <UnrecognizedValue />}</td>
                      <td className={TD_CLASS}>{record.statusCode ?? "-"}</td>
                      <td className={TD_CLASS}>
                        {record.signature ? (
                          <div className="flex items-center gap-1">
                            <code className="max-w-[18rem] truncate font-mono text-[11px]" title={record.signature}>{record.signature}</code>
                            <Button
                              size="xs"
                              variant="ghost"
                              className="shrink-0 !h-6 !px-1"
                              icon={copied === `rec-${record.id}` ? "check" : "content_copy"}
                              onClick={(event) => { event.stopPropagation(); copy(record.signature, `rec-${record.id}`); }}
                            />
                          </div>
                        ) : <UnrecognizedValue />}
                      </td>
                      <td className={`${TD_CLASS} font-mono text-[11px]`}>{record.ruleId || "-"}</td>
                      <td className={`${TD_CLASS} text-text-muted`}>{reasonLabel(record.reason)}</td>
                      <td className={`${TD_CLASS} font-mono text-[11px]`}>{record.aiTarget || "-"}</td>
                      <td className={`${TD_CLASS} font-mono text-[11px]`}>{record.aiModel || "-"}</td>
                      <td className={TD_CLASS}>{(Number(record.promptTokens) || 0) + (Number(record.completionTokens) || 0) || "-"}</td>
                      <td className={TD_CLASS}>
                        <div className="flex items-center gap-1.5">
                          <span>{record.attempts?.length ?? 0}</span>
                          <Button size="xs" variant="outline" onClick={() => openRecordDetail(record)}>{translate("View details")}</Button>
                          {record.traceId ? (
                            <Button size="xs" variant="ghost" onClick={() => openTrace(record.traceId)}>{translate("Trace")}</Button>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* 分页与隐藏提示 */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] text-text-muted">
              {translateTemplate("Showing {shown} of {total}", { shown: visibleRecords.length, total: recordsTotal })}
              {hiddenNonErrorCount ? ` · ${translateTemplate("Hidden {count} non-error logs", { count: hiddenNonErrorCount })}` : ""}
            </span>
            {analysisRecords.length < recordsTotal ? (
              <Button size="sm" variant="outline" loading={loadingMore} onClick={() => loadAnalysisRecords(analysisRecords.length)}>{translate("Load more")}</Button>
            ) : null}
          </div>
        </section>
      ) : (
        /* 请求追踪 tab：默认最近请求列表，手动按 ID 查询默认折叠 */
        <section className="space-y-4 rounded-2xl border border-border bg-surface p-4 shadow-sm sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-text-main">
              {translate("Recent requests")}
              <Badge variant="default" size="xs">{recentTraces.length}</Badge>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" variant="outline" loading={loadingTraces} onClick={loadRecentTraces}>{translate("Refresh")}</Button>
              <Button size="sm" variant="ghost" icon={traceQueryOpen ? "expand_less" : "search"} onClick={() => setTraceQueryOpen((current) => !current)}>
                {translate("Search by ID")}
              </Button>
            </div>
          </div>

          {traceQueryOpen ? (
            <div className="rounded-xl border border-border-subtle p-3">
              <div className="flex flex-wrap items-center gap-2">
                <input className={`${inputClassName} w-72`} placeholder="traceId" value={traceIdInput} onChange={(event) => setTraceIdInput(event.target.value)} />
                <Button size="sm" variant="primary" loading={loadingTrace} onClick={loadTrace}>{translate("Search")}</Button>
              </div>
              <p className="mt-2 text-[11px] leading-5 text-text-muted">
                {translate("traceId is kept for the last 50 requests in this process only; copy it from the console log after a restart.")}
              </p>
            </div>
          ) : null}

          {/* 最近请求列表：详情与时间线通过弹窗查看，行本身不再展开 */}
          <div className="overflow-x-auto custom-scrollbar">
            <table className="w-full min-w-[960px] text-left text-xs text-text-main">
              <thead className="sticky top-0 bg-surface text-text-muted">
                <tr>
                  <th className={TH_CLASS}>{translate("Time")}</th>
                  <th className={TH_CLASS}>{translate("Combo")}</th>
                  <th className={TH_CLASS}>{translate("Candidates")}</th>
                  <th className={TH_CLASS}>{translate("Result")}</th>
                  <th className={TH_CLASS}>{translate("Final model")}</th>
                  <th className={TH_CLASS}>{translate("Trace ID")}</th>
                  <th className={TH_CLASS}>{translate("Actions")}</th>
                </tr>
              </thead>
              <tbody>
                {recentTraces.length === 0 ? (
                  <tr><td colSpan={7} className="px-3 py-6 text-center text-text-muted">{loadingTraces ? translate("Loading…") : translate("No recent requests in this process yet.")}</td></tr>
                ) : recentTraces.map((trace) => (
                  <tr key={trace.id} className={ROW_CLASS}>
                      <td className={TD_CLASS}>{formatTime(trace.startedAt)}</td>
                      <td className={TD_CLASS}>{trace.comboName || "-"}</td>
                      <td className={TD_CLASS}>{`${trace.candidateCount ?? 0} → ${trace.availableCount ?? 0}`}</td>
                      <td className={TD_CLASS}>
                        <Badge variant={trace.outcome === "served" ? "success" : trace.outcome === "unavailable" || trace.outcome === "failed_through" ? "error" : trace.outcome === "fast_fail" ? "warning" : "default"} size="sm">
                          {translate(TRACE_OUTCOME_LABELS[trace.outcome] || "Unknown")}
                        </Badge>
                      </td>
                      <td className={TD_CLASS}>{trace.finalModel || "-"}</td>
                      <td className={`${TD_CLASS} font-mono`}>{trace.id}</td>
                      <td className={TD_CLASS}>
                        <div className="flex items-center gap-1">
                          <Button
                            size="xs"
                            variant="ghost"
                            icon={copied === `trace-${trace.id}` ? "check" : "content_copy"}
                            onClick={(event) => { event.stopPropagation(); copy(trace.id, `trace-${trace.id}`); }}
                          >
                            {copied === `trace-${trace.id}` ? translate("Copied!") : translate("Copy")}
                          </Button>
                          <Button size="xs" variant="outline" onClick={() => openTraceDetail(trace)}>{translate("View details")}</Button>
                        </div>
                      </td>
                    </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* 规则详情弹窗：避免把详情塞进表格行导致列错位 */}
      <Modal
        isOpen={Boolean(detailRuleId)}
        onClose={closeRuleDetail}
        title={translate("Rule details")}
        size="full"
        footer={(
          <div className="flex w-full items-center justify-between gap-2">
            {ruleDetail?.rule && ruleDetail.rule.status !== "archived" ? (
              <Button size="sm" variant="outline" className="border-red-500/30 text-red-600 hover:bg-red-500/10" onClick={() => setArchiveTarget(ruleDetail.rule.ruleId)}>{translate("Archive")}</Button>
            ) : <span />}
            <Button size="sm" variant="ghost" onClick={closeRuleDetail}>{translate("Close")}</Button>
          </div>
        )}
      >
        <div className="max-h-[85vh] space-y-4 overflow-y-auto custom-scrollbar">
          {detailLoading ? <div className="text-xs text-text-muted">{translate("Loading…")}</div> : ruleDetail?.rule ? (() => {
            const rule = ruleDetail.rule;
            // 生命周期只读展示。
            const lifecycle = buildRuleLifecycleView(rule, ruleDetail.events || []);
            const fpRate = rule.hitCount > 0 ? `${Math.round(((rule.falsePositiveCount || 0) / rule.hitCount) * 100)}%` : "0%";
            return (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-base font-semibold text-text-main">{getProviderDisplayName(rule.provider)}</span>
                  <Badge variant="default" size="sm">{categoryLabel(rule.category)}</Badge>
                  <Badge variant="info" size="sm">{actionLabel(rule.action)}</Badge>
                  <StatusBadge status={rule.status} />
                  <span className="text-[11px] text-text-muted">v{rule.version ?? 1}</span>
                </div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
                  <Summary label={translate("Hits")} value={`${rule.hitCount ?? 0}`} />
                  <Summary label={translate("False positive rate")} value={fpRate} />
                  <Summary label={translate("TTL remaining")} value={formatRemaining(rule)} />
                  <Summary label={translate("Last hit")} value={formatTime(rule.lastHitAt)} />
                  <Summary label={translate("Source")} value={sourceLabel(rule.source)} />
                  <Summary label="ruleKey" value={rule.ruleKey || "-"} mono />
                </div>
                {/* 生命周期状态机只读展示 */}
                <div className="rounded-xl border border-border-subtle p-3">
                  <div className="text-xs font-medium text-text-muted">{translate("Lifecycle state machine")}</div>
                  <div className="mt-1 flex flex-wrap items-center gap-1 text-[11px]">
                    {lifecycle.states.map((item, index) => (
                      <span key={item.state} className="flex items-center gap-1">
                        {index > 0 ? <span className="text-text-muted">→</span> : null}
                        <span className={`rounded border px-1.5 py-0.5 ${item.current ? "border-brand-500 bg-brand-500/10 font-medium text-text-main" : item.reached ? "border-border-subtle bg-surface-2 text-text-main" : "border-border-subtle/60 text-text-muted"}`}>
                          {translate(STATUS_META[item.state]?.label || item.state)}
                          {item.timestamp ? <span className="ml-1 text-text-muted">{formatTime(item.timestamp)}</span> : null}
                        </span>
                      </span>
                    ))}
                  </div>
                  <div className="mt-1 text-[11px] text-text-muted">
                    {translate("Allowed transitions")}: {lifecycle.transitions.length ? lifecycle.transitions.map((item) => `${item.to}(${item.trigger})`).join(" / ") : translate("None")}
                  </div>
                </div>
                <div className="grid gap-3 md:grid-cols-2">
                  <JsonBlock title={translate("Match conditions")} value={rule.match} id="rule-match" copied={copied} copy={copy} />
                  <JsonBlock title={translate("Extract config")} value={rule.extract} id="rule-extract" copied={copied} copy={copy} />
                  <JsonBlock title={translate("Decay config")} value={rule.decay} id="rule-decay" copied={copied} copy={copy} />
                </div>
                <div>
                  <div className="text-xs font-medium text-text-muted">{translate("Lifecycle events")}</div>
                  <ol className="mt-2 space-y-2 border-l border-border pl-4">
                    {(ruleDetail.events || []).slice().sort((left, right) => String(left.createdAt || "").localeCompare(String(right.createdAt || ""))).map((event) => (
                      <li key={event.id} className="relative">
                        <span className="absolute -left-[21px] top-2 size-2 rounded-full bg-brand-500" />
                        <div className="flex flex-wrap items-center gap-2 text-[11px]">
                          <Badge variant="default" size="xs">{event.eventType}</Badge>
                          <span className="text-text-muted">{formatTime(event.createdAt)}</span>
                        </div>
                        <details className="mt-1 text-[11px] text-text-muted">
                          <summary className="cursor-pointer select-none">{translate("Payload")}</summary>
                          <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all custom-scrollbar">{pretty(event.payload)}</pre>
                        </details>
                      </li>
                    ))}
                    {!(ruleDetail.events || []).length ? <li className="text-[11px] text-text-muted">{translate("No lifecycle events")}</li> : null}
                  </ol>
                </div>
              </>
            );
          })() : <div className="text-xs text-text-muted">{translate("Failed to load rule details")}</div>}
        </div>
      </Modal>

      {/* 请求追踪详情弹窗：详情与时间线同屏，不再先展开再滚动页面 */}
      <Modal
        isOpen={traceDetailOpen}
        onClose={closeTraceDetail}
        title={translate("Trace details")}
        size="full"
        footer={<Button size="sm" variant="ghost" onClick={closeTraceDetail}>{translate("Close")}</Button>}
      >
        <div className="space-y-4 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-[11px] text-text-muted">{traceDetailTrace?.id || traceData?.traceId || traceIdInput || "-"}</span>
            <Button
              size="xs"
              variant="ghost"
              icon={copied === "trace-detail" ? "check" : "content_copy"}
              onClick={() => copy(traceDetailTrace?.id || traceData?.traceId || traceIdInput, "trace-detail")}
            >
              {copied === "trace-detail" ? translate("Copied!") : translate("Copy")}
            </Button>
          </div>
          {traceDetailTrace ? (
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              <Summary label={translate("Attempts")} value={traceDetailTrace.attempts?.length ? traceDetailTrace.attempts.map((attempt) => `${attempt.model} → ${attempt.status ?? "?"}`).join(" · ") : translate("None")} />
              <Summary label={translate("Skipped")} value={traceDetailTrace.skipped?.length ? traceDetailTrace.skipped.map((skip) => `${skip.model}（${skip.reason || translate("Cooling")}）`).join(" · ") : translate("None")} />
              <Summary label={translate("Cooling")} value={traceDetailTrace.cooling?.length ? traceDetailTrace.cooling.map((entry) => (entry.models?.length ? entry.models.join("、") : entry.provider)).join(" · ") : translate("None")} />
              <Summary label={translate("Final status")} value={traceDetailTrace.finalStatus ?? "-"} />
              <Summary label={translate("Result")} value={translate(TRACE_OUTCOME_LABELS[traceDetailTrace.outcome] || "Unknown")} />
              <Summary label={translate("Final model")} value={traceDetailTrace.finalModel || "-"} />
            </div>
          ) : null}
          <div className="rounded-xl border border-border-subtle p-3">
            <div className="text-xs font-semibold text-text-main">{translate("Trace timeline")}</div>
            <TraceTimeline items={traceTimeline} loading={loadingTrace} />
          </div>
        </div>
      </Modal>

      {/* 分析记录详情弹窗：字段、尝试明细、原始日志与时间线集中展示 */}
      <Modal
        isOpen={Boolean(recordDetail)}
        onClose={closeRecordDetail}
        title={translate("Analysis record details")}
        size="full"
        footer={<Button size="sm" variant="ghost" onClick={closeRecordDetail}>{translate("Close")}</Button>}
      >
        {recordDetail ? (
          <div className="space-y-4 text-xs">
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              <Summary label={translate("Time")} value={recordDetail.createdAt || "-"} />
              <Summary label={translate("Source")} value={sourceLabel(recordDetail.source)} />
              <Summary label={translate("Stage")} value={stageLabel(recordDetail.stage)} />
              <Summary label={translate("Result")} value={resultLabel(recordDetail.result)} />
              <Summary label={translate("Provider")} value={recordDetail.provider ? getProviderDisplayName(recordDetail.provider) : translate("Unrecognized")} />
              <Summary label={translate("Model")} value={recordDetail.model || translate("Unrecognized")} mono />
              <Summary label={translate("Status")} value={recordDetail.statusCode ?? "-"} />
              <Summary label={translate("Signature")} value={recordDetail.signature || "-"} mono />
              <Summary label={translate("Rule ID")} value={recordDetail.ruleId || "-"} mono />
              <Summary label={translate("Reason")} value={reasonLabel(recordDetail.reason)} />
              <Summary label={translate("Target")} value={recordDetail.aiTarget || "-"} mono />
              <Summary label={translate("Hit model")} value={recordDetail.aiModel || "-"} mono />
              <Summary label={translate("Total tokens")} value={`${(Number(recordDetail.promptTokens) || 0) + (Number(recordDetail.completionTokens) || 0) || "-"}`} />
            </div>
            <div className="rounded-xl border border-border-subtle p-3">
              <div className="text-xs font-semibold text-text-main">{translate("Attempt details")}</div>
              {recordDetail.attempts?.length ? (
                <div className="mt-2 space-y-1">
                  {recordDetail.attempts.map((attempt, index) => (
                    <div key={`${recordDetail.id}-detail-${index}`} className="font-mono text-[11px] text-text-main">
                      {`${index + 1}. ${attempt.model || "-"} · ${attempt.status ?? attempt.error ?? "-"} · ${attempt.durationMs ?? "-"}ms · ${attempt.promptTokens ?? "—"}/${attempt.completionTokens ?? "—"} tokens`}
                      {attempt.promptTokens == null ? <span className="text-text-muted">{` · ${translate("Usage not returned (may still be billed)")}`}</span> : null}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="mt-2 text-[11px] text-text-muted">{translate("No attempts recorded")}</div>
              )}
            </div>
            <div className="rounded-xl border border-border-subtle p-3 text-[11px] text-text-muted">
              <span className="font-medium">{translate("Raw log")}: </span>
              {recordDetail.rawLine
                ? <span className="break-all font-mono text-text-main">{recordDetail.rawLine}</span>
                : translate("Not recorded")}
            </div>
            <div className="rounded-xl border border-border-subtle p-3">
              <div className="text-xs font-semibold text-text-main">{translate("Trace timeline")}</div>
              {recordDetail.traceId ? (
                <TraceTimeline items={traceTimeline} loading={loadingTrace} />
              ) : (
                <div className="mt-2 text-[11px] text-text-muted">{translate("No trace linked to this record")}</div>
              )}
            </div>
          </div>
        ) : null}
      </Modal>

      {/* 规则安全编辑：动作/冷却/类别/作用域/provider/model，保存前二次确认 */}
      <Modal
        isOpen={Boolean(editTarget)}
        onClose={closeEditRule}
        title={translate("Edit rule")}
        size="lg"
        footer={(
          <div className="flex w-full items-center justify-between gap-2">
            {editTarget?.defaults ? (
              <Button size="sm" variant="outline" onClick={() => setRestoreTarget(editTarget)}>{translate("Restore defaults")}</Button>
            ) : <span />}
            <div className="flex items-center gap-2">
              <Button size="sm" variant="ghost" onClick={closeEditRule}>{translate("Cancel")}</Button>
              <Button
                size="sm"
                variant="primary"
                disabled={editForm.scope === "model" && !editForm.model.trim()}
                onClick={() => setEditConfirmOpen(true)}
              >
                {translate("Save")}
              </Button>
            </div>
          </div>
        )}
      >
        <div className="space-y-3 text-xs text-text-main">
          <p className="leading-5 text-text-muted">
            {translate("Cooldown is clamped to 1000–86400000 ms; changes are recorded in the audit log.")}
          </p>
          <label className="block">
            <span className="mb-1 block text-text-muted">{translate("Action")}</span>
            <select className={`${inputClassName} w-full`} value={editForm.action} onChange={(event) => setEditForm((current) => ({ ...current, action: event.target.value }))}>
              {EDIT_ACTIONS.map((item) => <option key={item.value} value={item.value}>{translate(item.label)}</option>)}
            </select>
          </label>
          <label className="block">
            <span className="mb-1 block text-text-muted">{translate("Cooldown (ms)")}</span>
            <input
              type="number"
              min={1000}
              max={86400000}
              step={1000}
              className={`${inputClassName} w-full`}
              value={editForm.cooldownMs}
              onChange={(event) => setEditForm((current) => ({ ...current, cooldownMs: event.target.value }))}
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-text-muted">{translate("Category")}</span>
            <select className={`${inputClassName} w-full`} value={editForm.category} onChange={(event) => setEditForm((current) => ({ ...current, category: event.target.value }))}>
              {(ruleCategories.length ? ruleCategories : Object.keys(CATEGORY_LABELS)).map((category) => (
                <option key={category} value={category}>{categoryLabel(category)}</option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="mb-1 block text-text-muted">{translate("Provider")}</span>
            <input
              className={`${inputClassName} w-full`}
              value={editForm.provider}
              onChange={(event) => setEditForm((current) => ({ ...current, provider: event.target.value }))}
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-text-muted">{translate("Scope")}</span>
            <select className={`${inputClassName} w-full`} value={editForm.scope} onChange={(event) => setEditForm((current) => ({ ...current, scope: event.target.value }))}>
              <option value="provider">{translate("Provider")}</option>
              <option value="model">{translate("Model")}</option>
            </select>
            <span className="mt-1 block text-[11px] text-text-muted">{translate("Provider scope matches every model of the provider.")}</span>
          </label>
          <label className="block">
            <span className="mb-1 block text-text-muted">{translate("Model")}</span>
            <input
              className={`${inputClassName} w-full`}
              value={editForm.model}
              disabled={editForm.scope !== "model"}
              placeholder={translate("No model")}
              onChange={(event) => setEditForm((current) => ({ ...current, model: event.target.value }))}
            />
          </label>
        </div>
      </Modal>

      {/* 编辑保存二次确认 */}
      <ConfirmModal
        isOpen={editConfirmOpen}
        onClose={() => { if (!savingEdit) setEditConfirmOpen(false); }}
        onConfirm={submitEditRule}
        title={translate("Save")}
        message={translate("Cooldown is clamped to 1000–86400000 ms; changes are recorded in the audit log.")}
        confirmText={translate("Save")}
        cancelText={translate("Cancel")}
        variant="primary"
        loading={savingEdit}
      />

      {/* 删除单条规则二次确认 */}
      <ConfirmModal
        isOpen={Boolean(deleteTarget)}
        onClose={() => { if (!deleting) setDeleteTarget(null); }}
        onConfirm={confirmDeleteRule}
        title={translate("Delete this rule?")}
        message={translate("This permanently deletes the rule.")}
        confirmText={translate("Delete")}
        cancelText={translate("Cancel")}
        variant="danger"
        loading={deleting}
      />

      {/* 恢复默认二次确认 */}
      <ConfirmModal
        isOpen={Boolean(restoreTarget)}
        onClose={() => { if (!restoring) setRestoreTarget(null); }}
        onConfirm={confirmRestoreRule}
        title={translate("Restore defaults for this rule?")}
        message={translate("This removes manual edits and re-enables the rule.")}
        confirmText={translate("Restore defaults")}
        cancelText={translate("Cancel")}
        variant="primary"
        loading={restoring}
      />

      {/* 清空学习规则二次确认 */}
      <ConfirmModal
        isOpen={clearRulesOpen}
        onClose={() => { if (!clearingRules) setClearRulesOpen(false); }}
        onConfirm={confirmClearRules}
        title={translate("Clear learned rules?")}
        message={translate("This removes learned rules only; built-in and user rules are kept.")}
        confirmText={translate("Clear")}
        cancelText={translate("Cancel")}
        variant="danger"
        loading={clearingRules}
      />

      {/* 归档二次确认：文案固定，避免误操作 */}
      <ConfirmModal
        isOpen={Boolean(archiveTarget)}
        onClose={() => { if (!archiveBusy) setArchiveTarget(null); }}
        onConfirm={confirmArchiveRule}
        title={translate("Archive this rule?")}
        message={translate("After archiving, matching stops immediately and the original weight is restored; the record is kept for auditing, and after a manual archive the same error type will not be rebuilt automatically for 7 days. This action cannot be undone.")}
        confirmText={translate("Archive")}
        cancelText={translate("Cancel")}
        variant="danger"
        loading={archiveBusy}
      />

      {/* 清空分析记录：只删分析记录，不影响规则/配置/日志/任务历史 */}
      <ConfirmModal
        isOpen={clearConfirmOpen}
        onClose={() => { if (!clearingRecords) setClearConfirmOpen(false); }}
        onConfirm={clearRecords}
        title={translate("Clear analysis records?")}
        message={translateTemplate("This permanently deletes {count} analysis records; rules, provider settings, console logs, and job history are not affected. This action cannot be undone.", { count: recordsTotal })}
        confirmText={translate("Clear")}
        cancelText={translate("Cancel")}
        variant="danger"
        loading={clearingRecords}
      />
    </div>
  );
}
