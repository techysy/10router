"use client";

// 模型工具独立模块：供应商与可达性、适配器默认模型、按分数生成组合和日志。
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
// 运行时国际化：translate 找不到 key 时原样返回。
import { translate as translateRuntime, onLocaleChange } from "@/i18n/runtime";
// 供应商注册表：用 id 查友好显示名。
import REGISTRY from "open-sse/providers/registry/index.js";
// 统一按钮组件。
import Button from "@/shared/components/Button";
// 全局通知用于保存、分析和错误反馈。
import { useNotificationStore } from "@/store/notificationStore";
// 通用弹窗组件。
import Modal, { ConfirmModal } from "@/shared/components/Modal";
// 可达性结果展示 + 默认基座分 fallback。
import { aggregateModelCapabilityScores, buildCapabilityScores } from "@/lib/optimizer/capabilityScore";
// 候选排序：分数/供应商/模型列头切换。
import { DEFAULT_SORT_VALUE, nextSortState, orderedProviderKeys, resolveSortValue, sortCandidateReasons, sortModelIdsBySortValue, sortModelsByProviderAndSortValue, withCandidateSortValue } from "@/lib/optimizer/comboSort";
// @dnd-kit：组间 SortableContext + 组内 SortableContext 嵌套。
import { DndContext, KeyboardSensor, PointerSensor, closestCenter, closestCorners, useSensor, useSensors } from "@dnd-kit/core";
import { SortableContext, arrayMove, rectSortingStrategy, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
// 复用统一模型身份解析：展示用 leaf name，避免各处手工 split。
import { isModelDisabled, splitModelId } from "@/lib/optimizer/modelIdentity";
// 供应商别名归一化。
import { canonicalProviderId } from "@/lib/optimizer/providerAliases";
// 储值/余额行的识别口径与配额跟踪器一致。
// 配额归一化：canonicalProviderId + 所有行取 remaining。
// 不再依赖 isStoredValueRow 做分支——remainingAmountOf 的统一口径直接内联。

// 模型工具使用独立词典，未命中时回退公共词典，不回退 optimizer。
function translate(text) {
  return translateRuntime(text, "model-tools");
}

// 翻译带 {name} 占位符的模板。
function translateTemplate(key, values = {}) {
  let text = translate(key);
  Object.entries(values).forEach(([name, value]) => {
    text = text.split(`{${name}}`).join(String(value ?? ""));
  });
  return text;
}

// 在注册表里按 id/alias 查供应商条目。
function findProviderEntry(pid) {
  if (!pid || pid === "__global__") return null;
  return REGISTRY.find((entry) => entry.id === pid || entry.alias === pid || (entry.aliases && entry.aliases.includes(pid))) || null;
}

// 自定义兼容节点的展示名缓存：由 /api/model-tools 的 providerNames 填充。
const KNOWN_PROVIDER_NAMES = new Map();

// 供应商显示名：注册表 display.name 优先，其次自定义节点名，最后回退到 id。
function providerDisplayName(pid) {
  if (!pid || pid === "__global__") return pid;
  const entry = findProviderEntry(pid);
  if (entry?.display?.name || entry?.name) return entry.display?.name || entry.name;
  // 自定义节点模型 owned_by 是前缀，按小写匹配节点名。
  const known = KNOWN_PROVIDER_NAMES.get(String(pid).trim().toLowerCase());
  return known || pid;
}

// 展示用模型名：去掉供应商前缀，保留模型原大小写。
function modelLeafText(modelId) {
  return splitModelId(modelId).name || String(modelId || "");
}

// 当前探针展示文案：供应商友好名 + 模型名，避免只显示截断后的完整 ID。
function currentProbeLabel(task) {
  const model = String(task?.currentModel || "");
  if (!model) return "";
  const provider = String(task?.currentProvider || splitModelId(model).provider || "");
  const leaf = modelLeafText(model);
  const name = provider ? providerDisplayName(provider) : "";
  return name && name !== model ? `${name} · ${leaf}` : leaf;
}

// 文本/通用组合的显式 kind。
const TEXT_COMBO_KINDS = new Set(["llm", "text", "chat", "combo"]);

// 供应商主能力：注册表 serviceKinds 完全不含 llm 时视为媒体供应商。
function providerIsMediaOnly(pid) {
  const entry = findProviderEntry(pid);
  const kinds = Array.isArray(entry?.serviceKinds) ? entry.serviceKinds : [];
  if (!kinds.length) return false;
  return !kinds.includes("llm");
}

// 判断组合能否作为更新目标。
function isTextCombo(combo) {
  const kind = typeof combo?.kind === "string" ? combo.kind.trim().toLowerCase() : "";
  if (kind) return TEXT_COMBO_KINDS.has(kind);
  const providers = [...new Set((combo?.models || []).map((model) => String(model).split("/")[0]).filter(Boolean))];
  if (!providers.length) return true;
  return providers.some((provider) => !providerIsMediaOnly(provider));
}

// 统一输入框样式。
const inputClassName =
  "h-9 w-full rounded-lg border border-border bg-surface-2/60 px-3 text-sm text-text-main outline-none transition focus:border-brand-500/60 focus:ring-2 focus:ring-brand-500/10 disabled:cursor-not-allowed disabled:opacity-50";

// 稳定的空数组引用。
const EMPTY_ARRAY = [];

// 运行状态对应的颜色和文案。
const RUN_STATUS = {
  running: { label: "Running", tone: "amber" },
  completed: { label: "Completed", tone: "green" },
  failed: { label: "Failed", tone: "red" },
  pending: { label: "Pending", tone: "neutral" },
  interrupted: { label: "Interrupted", tone: "red" },
};

// 判断运行是否由用户暂停：status=interrupted 且 statusReason=paused。
function isPausedRun(run) {
  return run?.status === "interrupted" && run?.stats?.statusReason === "paused";
}

// 判断运行是否可以继续未完成模型：仅中断或失败且仍有待测模型、且未被其它运行接管。
// 完成态即使因限流跳过留下 pending（stoppedReason 非空），也不提供常驻恢复入口，
// 这类跳过应由「测试不可达模型」或重新「探测全部」处理，避免按钮永远存在。
function isResumableRun(run) {
  if (!run || run.status === "running" || run.status === "completed" || run.status === "pending") return false;
  // 已被新运行通过 resumedBy 接管，防止反复重跑同一批模型。
  if (run.stats?.resumedBy) return false;
  return Array.isArray(run.stats?.pending) && run.stats.pending.length > 0;
}

// 组合生成排除原因：把后端的机器码翻成界面可读文案。
const EXCLUSION_REASON_LABELS = {
  below_tier_min: "Below tier minimum",
  above_tier_max: "Above tier maximum",
  no_score_for_tier: "No score for tier",
  unavailable_failed_probe: "Unavailable (failed probe)",
  not_routable: "Not routable",
  manually_disabled: "Manually disabled",
  combo_disabled: "Disabled in target combo",
  provider_shielded: "Provider shielded",
  outside_allowed_models: "Outside candidate scope",
  duplicate_model: "Duplicate model",
  empty_model: "Empty model",
};

// 探测提前停止的机器码 → 界面文案；未知原因原样展示，避免吞掉诊断信息。
const STOPPED_REASON_LABELS = {
  run_budget_exceeded: "Overall time budget exceeded",
  rate_limit_circuit_open: "Too many rate limits; probe stopped",
  all_providers_cooling: "All providers are cooling down",
  aborted: "Cancelled",
  paused: "Paused",
};

// 把停止原因翻译成可读文案。
function stoppedReasonLabel(reason) {
  if (!reason) return "";
  return translate(STOPPED_REASON_LABELS[reason] || reason);
}

// 可达性状态对应的图标、颜色和文案。
function probeStatusMeta(status) {
  const value = String(status || "unknown").toLowerCase();
  if (value === "pass") return { emoji: "●", tone: "text-green-600", label: translate("Reachable"), severity: null };
  if (value === "fail" || value === "failed") return { emoji: "✕", tone: "text-red-500", label: translate("Unavailable"), severity: "error" };
  if (value === "rate_limited") return { emoji: "⚠", tone: "text-amber-600", label: translate("Rate limited"), severity: "warn" };
  if (value === "timeout") return { emoji: "⏱", tone: "text-amber-600", label: translate("Timeout"), severity: "warn" };
  if (value === "error" || value === "unsupported") return { emoji: "✕", tone: "text-red-500", label: translate("Error"), severity: "error" };
  if (value === "unknown") return { emoji: "○", tone: "text-text-muted", label: translate("Not probed yet"), severity: null };
  return { emoji: "?", tone: "text-text-muted", label: translate("Unknown"), severity: null };
}

// 卡片选中态统一：蓝色边框（#3B82F6）+ 极浅蓝渐变底（由 SELECTED_CARD_STYLE inline style 注入）。
const SELECTED_CARD_CLASS = "border-blue-500";

// 选中卡片底色 + 三角角标蓝色常量（Tailwind inline style 不支持渐变，用 CSS var + inline）。
const CORNER_BLUE = "#3B82F6";

// 选中卡片底色：极浅蓝渐变（135deg，左上深→右下白）。
// 用 style 属性注入，避免硬塞到 Tailwind class 里。
const SELECTED_CARD_STYLE = { backgroundImage: "linear-gradient(135deg, #EFF6FF 0%, #FFFFFF 78%)", boxShadow: "0 0 0 1px rgba(59, 130, 246, 0.12)" };

// 状态胶囊：20px 高、4px 圆角、12px 字、6px 内边距，不截断。
const STATUS_PILL_CLASS = "inline-flex h-5 shrink-0 items-center gap-1 rounded-md border px-1.5 text-xs font-medium";

// 三处可选中卡片共用的键盘与 aria 语义。
function selectionCardProps({ selected, disabled = false, onToggle, label }) {
  return {
    role: "checkbox",
    "aria-checked": selected,
    "aria-label": label,
    "aria-disabled": disabled || undefined,
    tabIndex: disabled ? -1 : 0,
    onClick: disabled ? undefined : onToggle,
    onKeyDown: disabled ? undefined : (event) => {
      if (event.key !== " " && event.key !== "Enter") return;
      event.preventDefault();
      onToggle();
    },
  };
}

// 可达性卡片：右上角背景水印大勾，低透明度、位于文字下层。
function SelectionWatermark({ selected }) {
  if (!selected) return null;
  return (
    <span
      data-selection-watermark
      aria-hidden="true"
      className="pointer-events-none absolute -right-2 -top-3 z-0 select-none text-[80px] text-emerald-500/[0.18] dark:text-emerald-400/[0.2]"
    >
      <span className="material-symbols-outlined text-[80px] leading-none">check_circle</span>
    </span>
  );
}

// 选中三角角标：24px 纯蓝 clip-path 三角形 + 内嵌 10px SVG 白色小勾，都在底层 z-0。
function SelectionBadge({ selected }) {
  if (!selected) return null;
  return (
    <>
      {/* 24×24 纯蓝色三角形，右上角 clip-path */}
      <span
        data-selection-badge
        aria-hidden="true"
        className="pointer-events-none absolute right-0 top-0 z-0 h-6 w-6 select-none"
        style={{ clipPath: "polygon(0 0, 100% 0, 100% 100%)", background: CORNER_BLUE }}
      />
      {/* 三角内白色小对勾，位置贴合右上实角 */}
      <svg
        aria-hidden="true"
        className="pointer-events-none absolute right-[3px] top-[3px] z-0 h-2.5 w-2.5 select-none text-white"
        fill="none"
        viewBox="0 0 24 24"
        stroke="currentColor"
        strokeWidth="3.5"
      >
        <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
      </svg>
    </>
  );
}

// 繁忙度左侧竖线：3~4px，位于水印之上，选中时仍可见。
const BUSY_LINE_COLOR = {
  red: "bg-rose-400",
  amber: "bg-amber-400",
  green: "bg-emerald-400",
};

function BusyLine({ tone, title }) {
  if (!tone) return null;
  // z-index 降为 1，让繁忙度竖线处于内容文字之下，避免视觉过于突出。
  return <span data-busy-line aria-hidden="true" title={title} className={`pointer-events-auto absolute inset-y-2 left-0 z-1 w-1 rounded-full ${BUSY_LINE_COLOR[tone] || BUSY_LINE_COLOR.green}`} />;
}

// 探针状态：单一胶囊，只显示状态与延迟；原因收进 title，避免 r... 截断。
function ProbeStatus({ healthy, latency, statusTitle, assessment, meta, severity }) {
  if (healthy) {
    return (
      <span data-probe-status title={statusTitle} className={`${STATUS_PILL_CLASS} border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-400`}>
        <span aria-hidden="true">●</span>
        <span>{translate("Reachable")}</span>
        {latency != null ? <span className="tabular-nums">· {latency}ms</span> : null}
      </span>
    );
  }
  if (!assessment) {
    return (
      <span data-probe-status title={statusTitle} className={`${STATUS_PILL_CLASS} border-border bg-surface-2 text-text-muted`}>
        <span aria-hidden="true">{meta.emoji}</span>
        <span>{meta.label}</span>
      </span>
    );
  }
  const tone = severity === "error"
    ? "border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-400"
    : "border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-400";
  return (
    <span data-probe-status title={statusTitle} className={`${STATUS_PILL_CLASS} ${tone}`}>
      <span aria-hidden="true">{meta.emoji}</span>
      <span>{meta.label}</span>
      {latency != null ? <span className="tabular-nums">· {latency}ms</span> : null}
    </span>
  );
}

// 繁忙度徽标：冷却中或高档繁忙用红色，中档用琥珀色，低档空闲用绿色。
function busynessBadgeMeta(busyness) {
  // 无数据返回 null。
  if (!busyness) return null;
  // 读取繁忙级别。
  const level = String(busyness.level || "low").toLowerCase();
  // 冷却中或高档繁忙。
  if (busyness.cooling || level === "high") return { tone: "red", label: translate("Frequently busy") };
  // 中档繁忙。
  if (level === "medium") return { tone: "amber", label: translate("Moderately busy") };
  // 低档：空闲或仅有极少限流记录，展示绿色作为健康标识。
  return { tone: "green", label: translate("Idle") };
}

// 繁忙度悬浮说明：冷却中优先显示剩余时长，否则展示限流统计。
export function busynessTooltip(busyness) {
  // 无数据返回空串。
  if (!busyness) return "";
  // 冷却中优先展示剩余时长（events 可能为空，冷却来自 transport/账号停用等非限流类信号）。
  if (busyness.cooling) {
    // 计算剩余冷却秒数。
    const remainingSec = Math.max(0, Math.floor(((Number(busyness.coolingUntil) || 0) - Date.now()) / 1000));
    // 格式化为可读时长。
    const remainingText = remainingSec >= 3600
      ? translateTemplate("{h}h {m}m left", { h: Math.floor(remainingSec / 3600), m: Math.floor((remainingSec % 3600) / 60) })
      : translateTemplate("{m}m {s}s left", { m: Math.floor(remainingSec / 60), s: remainingSec % 60 });
    // 同时附带 events 统计（如果有）。
    const eventsHint = (busyness.count1h > 0 || busyness.count24h > 0)
      ? translateTemplate("; {count1h} in 1h, {count24h} in 24h", { count1h: busyness.count1h, count24h: busyness.count24h })
      : "";
    return translateTemplate("Cooling down, {remaining}", { remaining: remainingText }) + eventsHint;
  }
  // 非冷却状态展示限流统计。
  const ratio = Math.round((Number(busyness.cooldownRatio1h) || 0) * 100);
  return translateTemplate("Busyness: {count1h} rate limits in 1h, {count24h} in 24h; cooldown ratio {ratio}%", {
    count1h: Number(busyness.count1h) || 0,
    count24h: Number(busyness.count24h) || 0,
    ratio,
  });
}

// 评分档位：高档 >=80、中档 70-79、低档 60-69、低于 60 警示。
function scoreTierMeta(score, evaluating = false) {
  // 评分只做中性灰蓝信息，不按分值染成绿/橙/红/紫。
  const neutral = "border border-slate-200 bg-slate-100 text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300";
  if (evaluating) return { key: "evaluating", marker: "", label: "Evaluating", className: neutral };
  if (score == null || !Number.isFinite(Number(score))) return { key: "none", marker: "—", label: "No score", className: neutral };
  const value = Number(score);
  if (value >= 80) return { key: "high", marker: translate("High"), label: "High tier", className: neutral };
  if (value >= 70) return { key: "mid", marker: translate("Mid"), label: "Mid tier", className: neutral };
  if (value >= 60) return { key: "low", marker: translate("Low"), label: "Low tier", className: neutral };
  return { key: "below", marker: "!", label: "Below 60", className: neutral };
}

// 把服务端评估运行转换为前端任务进度。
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
    // 旧记录没有 currentProvider，按模型前缀兜底。
    currentProvider: stats.currentProvider || (stats.currentModel ? String(stats.currentModel).split("/")[0] : null),
    pending: Array.isArray(stats.pending) ? stats.pending : [],
    stoppedReason: stats.stoppedReason || null,
    startedAt: run.startedAt || null,
    finishedAt: run.finishedAt || null,
  };
}

// 取出每个模型最近一次 text 可达性结论。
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

// 同步评估服务端单批上限；超过时拆成多批提交。
const SYNC_EVALUATION_BATCH_LIMIT = 200;

// 按上限切分同步评估模型列表。
function splitEvaluationBatches(models, limit = SYNC_EVALUATION_BATCH_LIMIT) {
  const size = Math.max(1, Number(limit) || SYNC_EVALUATION_BATCH_LIMIT);
  const batches = [];
  for (let start = 0; start < models.length; start += size) {
    batches.push(models.slice(start, start + size));
  }
  return batches;
}

// 可达性结论有效期与“已评估”判定口径。
const PROBE_FRESH_TTL_MS = 24 * 60 * 60 * 1000;
const PROBE_DECISIVE_STATUSES = new Set(["pass", "fail", "timeout", "rate_limited"]);

// 格式化完整时间。
function formatTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("zh-CN", { hour12: false });
}

// 格式化耗时。
function formatDuration(startedAt, finishedAt) {
  const start = Date.parse(startedAt || "");
  const end = Date.parse(finishedAt || "") || Date.now();
  if (!Number.isFinite(start)) return "—";
  const seconds = Math.max(0, Math.round((end - start) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

// 页面标签定义。
const TABS = [
  { value: "providers", label: "Providers & Reachability", icon: "dns" },
  { value: "adapters", label: "Adapter Default Models", icon: "tune" },
  { value: "combos", label: "Generate Combos by Score", icon: "auto_awesome" },
  { value: "logs", label: "Logs", icon: "receipt_long" },
];

// 子页签定义；「供应商与可达性」已合并为单页，不再有子页签。
const SUB_TABS = {
  adapters: [
    { value: "vision", label: "Vision adapter", icon: "image" },
    { value: "audio", label: "Audio adapter", icon: "graphic_eq" },
  ],
  logs: [
    { value: "reachability", label: "Reachability Logs", icon: "fact_check" },
    { value: "generation", label: "Combo Generation Logs", icon: "auto_awesome" },
  ],
};

// 默认页签与子页签。
const DEFAULT_VIEW = { tab: "providers", sub: "" };

// 解析 URL 中的页签状态。
function readViewFromUrl() {
  if (typeof window === "undefined") return { ...DEFAULT_VIEW };
  const params = new URLSearchParams(window.location.search);
  const tab = TABS.some((item) => item.value === params.get("tab")) ? params.get("tab") : DEFAULT_VIEW.tab;
  const subList = SUB_TABS[tab] || [];
  const sub = subList.some((item) => item.value === params.get("sub")) ? params.get("sub") : (subList[0]?.value || "");
  return { tab, sub };
}

// 把页签状态写回 URL，保持刷新/分享可复现。
function writeViewToUrl(tab, sub) {
  if (typeof window === "undefined") return;
  const params = new URLSearchParams(window.location.search);
  params.set("tab", tab);
  if (sub) params.set("sub", sub);
  else params.delete("sub");
  const query = params.toString();
  window.history.replaceState(null, "", `${window.location.pathname}${query ? `?${query}` : ""}`);
}

// 可折叠卡片。
function CollapsibleCard({ title, description, icon, action, summary, children }) {
  const [open, setOpen] = useState(true);
  const contentId = useId();
  const headingId = useId();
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
      <div id={contentId} role="region" aria-labelledby={headingId} hidden={!open}>
        {children}
      </div>
    </section>
  );
}

// 状态标签。
function Badge({ children, tone = "neutral", dot = false }) {
  const tones = {
    neutral: "bg-surface-2 text-text-muted",
    green: "bg-green-500/10 text-green-600 dark:text-green-400",
    amber: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
    red: "bg-red-500/10 text-red-600 dark:text-red-400",
    brand: "bg-brand-500/10 text-brand-600",
  };
  return (
    <span className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${tones[tone]}`}>
      {dot ? <span className="size-1.5 rounded-full bg-current" /> : null}
      {children}
    </span>
  );
}

// 表单字段容器。
function Field({ label, hint, children, className = "" }) {
  return (
    <label className={`block ${className}`}>
      <span className="mb-1.5 flex items-center gap-1 text-xs font-medium text-text-muted">{label}</span>
      {children}
      {hint ? <span className="mt-1 block text-[11px] leading-4 text-text-muted/80">{hint}</span> : null}
    </label>
  );
}

// 统一的评分徽标；传入 onEdit 时变成可点击的评分编辑入口。
function ScoreBadge({ score, onEdit, title, evaluating = false }) {
  const tier = scoreTierMeta(score, evaluating);
  const missing = score == null || !Number.isFinite(Number(score));
  const content = missing ? "—" : Math.round(score);
  const accessibleLabel = evaluating
    ? translateTemplate("Evaluating; current score {score}", { score: missing ? translate("No score") : Math.round(score) })
    : `${translate(tier.label)}: ${missing ? translate("No score") : Math.round(score)}`;
  const marker = evaluating
    ? <span className="size-1.5 animate-pulse rounded-full bg-brand-500" />
    : <span aria-hidden="true" className="font-semibold">{tier.marker}</span>;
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

// 评分图例。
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

// 繁忙度图例：和评分档位并列展示。
function BusyLegend() {
  const entries = [
    { tone: "red", label: translate("Frequently busy or cooling down") },
    { tone: "amber", label: translate("Moderately busy") },
  ];
  return (
    <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-lg border border-border-subtle bg-surface-2/40 px-3 py-2 text-[11px] text-text-muted" aria-label={translate("Busy dot legend")}>
      <span className="font-medium text-text-main">{translate("Busyness")}</span>
      {entries.map((entry) => (
        <span key={entry.label} className="inline-flex items-center gap-1.5">
          <span className={`inline-block h-3 w-1 rounded-full ${entry.tone === "red" ? "bg-rose-400" : "bg-amber-400"}`} />
          <span>{entry.label}</span>
        </span>
      ))}
      <span className="text-text-subtle">{translate("Shown as a left edge line on each card")}</span>
    </div>
  );
}

// 供应商分组头的三态全选。
function ProviderTriState({ provider, ids, selected, onChange, limit = 0, showCount = false }) {
  const inputRef = useRef(null);
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const selectedCount = ids.reduce((count, id) => count + (selectedSet.has(id) ? 1 : 0), 0);
  const allChecked = ids.length > 0 && selectedCount === ids.length;
  const indeterminate = selectedCount > 0 && !allChecked;
  const capped = limit > 0;
  const overLimit = capped && selectedCount > limit;
  useEffect(() => {
    if (inputRef.current) inputRef.current.indeterminate = indeterminate;
  }, [indeterminate]);
  const toggle = () => {
    if (allChecked) {
      const visible = new Set(ids);
      onChange(selected.filter((id) => !visible.has(id)));
      return;
    }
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
        <span className={`rounded-md px-1.5 py-0.5 tabular-nums text-[11px] ${overLimit ? "bg-amber-50 text-amber-700 dark:bg-amber-500/10 dark:text-amber-400" : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300"}`} title={translateTemplate("Selected {selected}/{limit}", { selected: selectedCount, limit })}>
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

// 按供应商分组的紧凑模型网格。
// 当 dndEnabled=true 时，自动委托给 GroupedModelGridDnd（内嵌 @dnd-kit 嵌套 SortableContext），
// 否则走纯展示逻辑零 overhead。props 完全相同。
function GroupedModelGrid(props) {
  // 按 provider 分组 + 排序（与 dndEnabled 无关的公共逻辑）。
  const groups = useMemo(() => {
    const { items, sortGroups } = props;
    const map = new Map();
    for (const item of items) {
      const provider = item.provider || String(item.id || "").split("/")[0] || "—";
      if (!map.has(provider)) map.set(provider, []);
      map.get(provider).push(item);
    }
    return [...map.entries()].sort(sortGroups || (([left], [right]) => String(left).localeCompare(String(right))));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.items, props.sortGroups]);
  if (!props.items.length) {
    return <div className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-xs text-text-muted">{props.emptyText}</div>;
  }
  // dndEnabled 委托给独立组件以隔离 @dnd-kit hooks（避免跨调用路径条件调用 eslint 报错）。
  if (props.dndEnabled) return <GroupedModelGridDnd {...props} groups={groups} />;
  // 非拖拽：直接原地渲染。
  return <GroupedModelGridPlain {...props} groups={groups} />;
}

// 公共组头渲染（折叠按钮 + providerDisplayName + 数量）。
function GroupHeaderInner({ provider, list, collapsed, toggleGroup, renderGroupHeader, renderGroupActions, renderGroupSelect, selectRight }) {
  return (<>
    <button type="button" className="flex size-5 shrink-0 items-center justify-center rounded text-text-muted outline-none transition hover:bg-surface-2 hover:text-text-main focus-visible:ring-2 focus-visible:ring-brand-500/40" aria-expanded={!collapsed} aria-label={collapsed ? translate("Expand section") : translate("Collapse section")} title={collapsed ? translate("Expand section") : translate("Collapse section")} onClick={() => toggleGroup(provider)}>
      <span className={`material-symbols-outlined text-[16px] transition-transform ${collapsed ? "-rotate-90" : ""}`}>expand_more</span>
    </button>
    <span className="font-semibold text-text-main">{providerDisplayName(provider)}</span>
    <span className="rounded bg-surface-3 px-1.5 py-0.5 tabular-nums">{list.filter((item) => !item.disabled).length}{list.some((item) => item.disabled) ? `/${list.length}` : ""}</span>
    {renderGroupHeader ? renderGroupHeader(provider, list) : null}
    {renderGroupActions ? renderGroupActions(provider, list) : null}
    {selectRight ? (<span className="ml-auto inline-flex shrink-0">{renderGroupSelect ? renderGroupSelect(provider, list) : null}</span>) : renderGroupSelect ? renderGroupSelect(provider, list) : null}
  </>);
}

// 非拖拽版：零 overhead 的纯渲染。
function GroupedModelGridPlain({ items, emptyText, renderItem, columns = "sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4", gutter = "gap-1.5", groups }) {
  const [collapsedProviders, setCollapsedProviders] = useState(() => new Set());
  const toggleGroup = (provider) => setCollapsedProviders((current) => {
    const next = new Set(current);
    if (next.has(provider)) next.delete(provider); else next.add(provider);
    return next;
  });
  const setAllCollapsed = (collapse) => setCollapsedProviders(collapse ? new Set(groups.map(([p]) => p)) : new Set());
  return (
    <div className="space-y-5">
      {groups.length > 1 ? (
        <div className="flex items-center gap-2 text-[11px] text-text-muted">
          <button type="button" className="text-brand-500 hover:underline" onClick={() => setAllCollapsed(true)}>{translate("Collapse all")}</button>
          <span className="text-border">|</span>
          <button type="button" className="text-brand-500 hover:underline" onClick={() => setAllCollapsed(false)}>{translate("Expand all")}</button>
        </div>
      ) : null}
      {groups.map(([provider, list]) => {
        const collapsed = collapsedProviders.has(provider);
        return (
          <div key={provider} data-provider-group={provider}>
            <div className="mb-2 flex items-center gap-2 border-b-2 border-border pb-1.5 text-xs text-text-muted">
              <GroupHeaderInner provider={provider} list={list} collapsed={collapsed} toggleGroup={toggleGroup} />
            </div>
            {collapsed ? null : (
              <div className={`grid grid-cols-1 ${gutter} ${columns}`}>
                {list.map((item) => renderItem(item))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// 开启拖拽版：外层 DndContext + 组间 SortableContext + 每组内层 SortableContext。
// 所有 @dnd-kit hooks 都在此组件里，eslint 能正确识别顺序稳定。
function GroupedModelGridDnd({ items, emptyText, renderItem, columns = "sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4", gutter = "gap-1.5", renderGroupHeader, renderGroupSelect, renderGroupActions, selectRight = false, groups, getDndItemKey, onReorderGroup, onReorderItems }) {
  const [collapsedProviders, setCollapsedProviders] = useState(() => new Set());
  const toggleGroup = (provider) => setCollapsedProviders((current) => {
    const next = new Set(current);
    if (next.has(provider)) next.delete(provider); else next.add(provider);
    return next;
  });
  const setAllCollapsed = (collapse) => setCollapsedProviders(collapse ? new Set(groups.map(([p]) => p)) : new Set());

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const getItemDndKey = getDndItemKey || ((item) => item.id != null ? String(item.id) : (item.model != null ? String(item.model) : String(item)));

  // 组间可拖拽的供应商组头行：把手在最左侧，不吞折叠按钮/组头点击。
  function SortableGroupRow({ provider, list, index, collapsed, toggleGroupLocal }) {
    const { attributes, listeners, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: `provider:${provider}`, data: { type: "provider", provider, index } });
    const style = { transform: CSS.Transform.toString(transform), transition, opacity: isDragging ? 0.6 : undefined };
    return (
      <div style={style} className="mb-2 flex items-center gap-2 border-b-2 border-border pb-1.5 text-xs text-text-muted">
        <span
          ref={setActivatorNodeRef}
          {...attributes}
          {...listeners}
          role="button"
          tabIndex={0}
          aria-label={`${translate("Drag provider")} ${providerDisplayName(provider)}`}
          className="flex size-5 shrink-0 cursor-grab items-center justify-center rounded text-text-muted hover:text-text-main active:cursor-grabbing"
        >
          <span className="material-symbols-outlined text-[16px]">drag_indicator</span>
        </span>
        <GroupHeaderInner provider={provider} list={list} collapsed={collapsed} toggleGroup={toggleGroupLocal} />
      </div>
    );
  }

  // 组内可拖拽卡片：把手绝对定位左上角，hover 显示。
  function SortableCard({ item, index }) {
    const key = getItemDndKey(item);
    const { attributes, listeners, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: `model:${key}`, data: { type: "model", item, index, provider: item.provider || String(item.id).split("/")[0] } });
    const style = { transform: CSS.Transform.toString(transform), transition, opacity: isDragging ? 0.75 : undefined };
    return (
      <div style={style} className="relative group">
        <span
          ref={setActivatorNodeRef}
          {...attributes}
          {...listeners}
          role="button"
          tabIndex={0}
          aria-label={`${translate("Drag model")} ${key}`}
          className="pointer-events-none absolute left-1 top-1 z-10 flex size-4 cursor-grab items-center justify-center rounded bg-surface/80 text-text-muted opacity-0 transition hover:opacity-100 active:cursor-grabbing group-hover:pointer-events-auto group-hover:opacity-100"
        >
          <span className="material-symbols-outlined text-[12px]">drag_indicator</span>
        </span>
        {renderItem(item)}
      </div>
    );
  }

  const providerDndIds = groups.map(([provider]) => `provider:${provider}`);
  const handleDragEnd = (event) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const activeIsProvider = String(active.id).startsWith("provider:");
    const overIsProvider = String(over.id).startsWith("provider:");
    if (activeIsProvider && overIsProvider && onReorderGroup) {
      // provider:xxx → xxx；data.current.index 由 active 携带（useSortable data）。
      onReorderGroup({ provider: String(active.id).slice(9), fromIndex: active.data.current?.index ?? -1, toIndex: over.data.current?.index ?? -1 });
      return;
    }
    if (!activeIsProvider && !overIsProvider && onReorderItems) {
      onReorderItems({ provider: active.data.current?.provider || active.data.current?.item?.provider || "", fromIndex: active.data.current?.index ?? -1, toIndex: over.data.current?.index ?? -1 });
    }
  };

  return (
    <DndContext sensors={sensors} collisionDetection={closestCorners} onDragEnd={handleDragEnd}>
      <div className="space-y-5">
        <div className="mb-1 flex items-center gap-2 text-[11px] text-text-muted">
          <span>↕ {translate("Drag group handle to reorder providers; drag card handle to reorder within group")}</span>
          {groups.length > 1 ? (<><span className="text-border">|</span><button type="button" className="text-brand-500 hover:underline" onClick={() => setAllCollapsed(true)}>{translate("Collapse all")}</button><span className="text-border">|</span><button type="button" className="text-brand-500 hover:underline" onClick={() => setAllCollapsed(false)}>{translate("Expand all")}</button></>) : null}
        </div>
        <SortableContext items={providerDndIds} strategy={verticalListSortingStrategy}>
          {groups.map(([provider, list], groupIdx) => {
            const collapsed = collapsedProviders.has(provider);
            const modelDndIds = list.map((item) => `model:${getItemDndKey(item)}`);
            return (
              <div key={provider} data-provider-group={provider}>
                {/* @dnd-kit data.current.index 不自动携带，用 index={groupIdx} 手动注入到 data 里；SortableGroupRow 通过 useSortable 的 data prop 覆盖。 */}
                <SortableGroupRow provider={provider} list={list} collapsed={collapsed} toggleGroupLocal={toggleGroup} index={groupIdx} />
                {collapsed ? null : (
                  <SortableContext items={modelDndIds} strategy={rectSortingStrategy}>
                    <div className={`grid grid-cols-1 ${gutter} ${columns}`}>
                      {list.map((item, idx) => (<SortableCard key={getItemDndKey(item)} item={item} index={idx} />))}
                    </div>
                  </SortableContext>
                )}
              </div>
            );
          })}
        </SortableContext>
      </div>
    </DndContext>
  );
}

// 可搜索的模型多选列表。
function ModelPicker({ models, selected, onChange, onEditScore, maxPerProvider = 0, latestReachability = null }) {
  const [query, setQuery] = useState("");
  const keyword = query.trim().toLowerCase();
  const selectableModels = useMemo(() => models.filter((model) => !model.disabled), [models]);
  const filtered = useMemo(
    () => selectableModels.filter((model) => !keyword || model.id.toLowerCase().includes(keyword) || String(model.provider || "").toLowerCase().includes(keyword) || providerDisplayName(model.provider || "").toLowerCase().includes(keyword)),
    [selectableModels, keyword],
  );
  // 把候选模型的 provider 映射做成一次查找：key = model.id，value = provider 前缀，避免每条规则重复 split。
  const idToProvider = useMemo(() => {
    const map = new Map();
    for (const model of selectableModels) map.set(model.id, model.provider || String(model.id).split("/")[0]);
    return map;
  }, [selectableModels]);
  // 每个供应商的候选模型有序列表（按当前列表顺序），用于 enforce 时按可见顺序裁剪。
  const providerOrder = useMemo(() => {
    const order = new Map();
    for (const model of selectableModels) {
      const provider = model.provider || String(model.id).split("/")[0];
      if (!order.has(provider)) order.set(provider, []);
      order.get(provider).push(model.id);
    }
    return order;
  }, [selectableModels]);
  // 内部限流：按 provider 分组，每组只保留 maxPerProvider 个，超出者取消勾选；不改动未超限的顺序。
  const enforce = (next) => {
    if (!maxPerProvider || maxPerProvider <= 0) return next;
    const providerCounts = new Map();
    const result = [];
    for (const id of next) {
      const provider = idToProvider.get(id) || String(id).split("/")[0];
      const count = (providerCounts.get(provider) || 0) + 1;
      if (count > maxPerProvider) continue;
      providerCounts.set(provider, count);
      result.push(id);
    }
    return result;
  };
  const allVisibleSelected = filtered.length > 0 && filtered.every((model) => selected.includes(model.id));
  const toggleVisible = () => {
    const visibleIds = filtered.map((model) => model.id);
    if (allVisibleSelected) {
      onChange(selected.filter((id) => !visibleIds.includes(id)));
      return;
    }
    onChange(enforce([...new Set([...selected, ...visibleIds])]));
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
          const leaf = model.id.split("/").slice(1).join("/") || model.id;
          const capabilityScore = model.compositeScore ?? model.score ?? DEFAULT_SORT_VALUE;
          // 繁忙度徽标：展示该模型近期限流与冷却状态。
          const busyMeta = busynessBadgeMeta(model.busyness);
          // 最近一次探针结论：仅展示需要警惕的非通过状态。
          const assessment = latestReachability?.get(model.id) || null;
          const probeMeta = assessment && !["pass"].includes(String(assessment.status || "").toLowerCase()) ? probeStatusMeta(assessment.status) : null;
          return (
            <label key={model.id} className={`relative flex cursor-pointer items-center gap-2 rounded-lg border px-2 py-1.5 text-[11px] ${selected.includes(model.id) ? "border-brand-500/40 bg-brand-500/5" : "border-border-subtle bg-surface"}`}>
              <BusyLine tone={busyMeta?.tone} title={busyMeta ? busynessTooltip(model.busyness) : ""} />
              <input
                type="checkbox"
                className="size-3.5 shrink-0 accent-brand-500"
                checked={selected.includes(model.id)}
                onChange={(event) => {
                const next = event.target.checked ? [...selected, model.id] : selected.filter((id) => id !== model.id);
                // 单个模型勾选也要走 per-provider 限流，避免绕过供应商级全选框直接勾出超限。
                onChange(enforce(next));
              }}
              />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <span className="truncate font-medium text-text-main" title={model.id}>{leaf}</span>
                  {model.authorized ? <span className="shrink-0 rounded bg-brand-500/10 px-1 py-0.5 text-[10px] text-brand-600">{translate("Authorized combo")}</span> : null}
                  {probeMeta ? <span className={`shrink-0 text-[10px] font-medium ${probeMeta.tone}`} title={assessment?.errorCategory || ""}>{probeMeta.emoji} {probeMeta.label}</span> : null}
                  <span className="shrink-0 text-[10px] text-text-muted">{translate("Score")}</span>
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

// 页签导航：与 OptimizerClient 的主页签保持同一套样式与吸顶行为。
function SegmentedTabs({ tabs, value, onChange, sticky = false }) {
  const tablist = (
    <div role="tablist" aria-label={translate("Model Tools")} className="flex w-full items-center gap-1 overflow-x-auto rounded-[12px] bg-surface-2 p-1 custom-scrollbar sm:w-fit">
      {tabs.map((tab) => {
        const active = value === tab.value;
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
          </button>
        );
      })}
    </div>
  );
  if (!sticky) return tablist;
  // 吸顶容器：与 OptimizerClient 相同，滚动时页签固定在顶部。
  return (
    <div className="sticky top-0 z-30 border-b border-border-subtle bg-bg/90 py-2 backdrop-blur">
      {tablist}
    </div>
  );
}

// 主组件。
export default function ModelToolsClient() {
  // 聚合数据。
  const [data, setData] = useState(null);
  // 设置草稿：屏蔽供应商、适配器默认模型、组合上限和手动评分。
  const [settings, setSettings] = useState(null);
  // 最近一次保存的设置。
  const [savedSettings, setSavedSettings] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [loadError, setLoadError] = useState("");
  // 当前页签与子页签。
  const [view, setView] = useState({ ...DEFAULT_VIEW });
  // 可达性探针状态。
  const [selectedModels, setSelectedModels] = useState([]);
  const [probeQuery, setProbeQuery] = useState("");
  // 每供应商组的批量排序草稿值；key=provider，value=字符串（允许空），提交后清空。
  const [groupSortDraft, setGroupSortDraft] = useState(() => ({}));
  const [probeProgress, setProbeProgress] = useState(null);
  const [evaluationTask, setEvaluationTask] = useState(null);
  const [evaluatingIds, setEvaluatingIds] = useState([]);
  const [skipFreshProbe, setSkipFreshProbe] = useState(true);
  // 跳过当前处于限流冷却中的供应商模型（探针发出前由后端查询进程内冷却状态并过滤）。
  const [skipCooldownProviders, setSkipCooldownProviders] = useState(false);
  const [probeErrors, setProbeErrors] = useState([]);
  const [showDisabledProbe, setShowDisabledProbe] = useState(false);
  const [locallyDisabled, setLocallyDisabled] = useState(() => new Set());
  // 评分编辑弹窗。
  const [scoreEditor, setScoreEditor] = useState(null);
  // 组合生成状态。
  const [memberPolicy, setMemberPolicy] = useState("2");
  const [scoreTier, setScoreTier] = useState("");
  const [comboTarget, setComboTarget] = useState("create");
  const [targetComboId, setTargetComboId] = useState("");
  const [comboMaxPerProvider, setComboMaxPerProvider] = useState("3");
  const [comboMaxTotal, setComboMaxTotal] = useState("20");
  const [workbenchSource, setWorkbenchSource] = useState("catalog");
  const [workbenchModels, setWorkbenchModels] = useState([]);
  const [comboName, setComboName] = useState("");
  const [nameManuallyEdited, setNameManuallyEdited] = useState(false);
  const [preview, setPreview] = useState(null);
  const [previewRequest, setPreviewRequest] = useState(null);
  // 组合预览的临时草稿态排序值（组内），不 PATCH 持久化到 settings。
  const [previewSortValues, setPreviewSortValues] = useState({});
  // 组合预览的临时草稿态供应商排序（组间），不 PATCH 持久化到 settings。
  const [previewProviderOrder, setPreviewProviderOrder] = useState({});
  const [candidateSort, setCandidateSort] = useState({ key: "score", direction: "asc" });
  const [comboQuery, setComboQuery] = useState("");
  // 日志状态。
  const [logStatusFilter, setLogStatusFilter] = useState("");
  const [logTierFilter, setLogTierFilter] = useState("");
  const [logRunId, setLogRunId] = useState("");
  const [logDetail, setLogDetail] = useState(null);
  const [logDetailLoading, setLogDetailLoading] = useState(false);
  // 配额总数映射。
  const [quotaTotals, setQuotaTotals] = useState(null);
  // 统一确认弹窗。
  const [confirmDialog, setConfirmDialog] = useState(null);
  // 语言切换触发器。
  const [, setLocaleTick] = useState(0);
  // 请求序号，忽略过期响应。
  const loadSequence = useRef(0);
  const loadAbortRef = useRef(null);
  const mountedRef = useRef(true);
  const restoredEvaluationRunRef = useRef(null);
  const addNotification = useNotificationStore((state) => state.addNotification);

  const notify = useCallback((type, message, title) => {
    addNotification({ type, message, title });
  }, [addNotification]);

  // 统一请求 JSON。
  const request = useCallback(async (url, options = {}) => {
    const response = await fetch(url, {
      cache: "no-store",
      ...options,
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw Object.assign(new Error(payload.error || `${translate("Request failed")} (${response.status})`), {
        payload,
        status: response.status,
      });
    }
    return payload;
  }, []);

  // 统一确认弹窗。
  const askConfirm = useCallback((options) => new Promise((resolve) => {
    setConfirmDialog({ variant: "primary", confirmText: translate("Confirm"), ...options, resolve });
  }), []);

  const settleConfirm = useCallback((value) => {
    setConfirmDialog((current) => {
      current?.resolve?.(value);
      return null;
    });
  }, []);

  // 加载模型工具聚合数据。
  const load = useCallback((options = {}) => {
    const sequence = loadSequence.current + 1;
    loadSequence.current = sequence;
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    return request("/api/model-tools", { signal: controller.signal })
      .then((payload) => {
        if (sequence !== loadSequence.current) return payload;
        setData(payload);
        setLoadError("");
        setSettings((current) => current ?? payload.settings);
        setSavedSettings((current) => current ?? payload.settings);
        return payload;
      })
      .catch((error) => {
        if (error?.name === "AbortError") return null;
        if (sequence === loadSequence.current) setLoadError(error.message);
        if (!options.silent) notify("error", error.message, translate("Refresh failed"));
        return null;
      })
      .finally(() => {
        if (loadAbortRef.current === controller) loadAbortRef.current = null;
      });
  }, [notify, request]);

  // 卸载清理。
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadAbortRef.current?.abort();
    };
  }, []);

  // 首次加载。
  useEffect(() => {
    let active = true;
    load({ silent: true }).finally(() => {
      if (active) setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [load]);

  // 从供应商管理/其它标签页切回时重新拉取：禁用模型只有一套存储，界面必须及时反映。
  useEffect(() => {
    const refresh = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      load({ silent: true });
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [load]);

  // 从 URL 恢复页签状态，并监听浏览器前进/后退。
  useEffect(() => {
    setView(readViewFromUrl());
    const onPop = () => setView(readViewFromUrl());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // 缓存自定义兼容节点展示名，供 providerDisplayName 按 owned_by 前缀解析友好名称。
  useEffect(() => {
    const names = data?.providerNames;
    if (!names || typeof names !== "object") return;
    for (const [key, name] of Object.entries(names)) {
      if (name) KNOWN_PROVIDER_NAMES.set(String(key).trim().toLowerCase(), name);
    }
  }, [data]);

  // 语言切换订阅。
  useEffect(() => {
    const unsubscribe = onLocaleChange(() => setLocaleTick((t) => t + 1));
    return unsubscribe;
  }, []);

  // 切换页签时同步 URL 并清理日志详情。
  const setActiveView = (tab, sub) => {
    const nextSub = sub ?? (SUB_TABS[tab]?.[0]?.value || "");
    setView({ tab, sub: nextSub });
    writeViewToUrl(tab, nextSub);
    if (tab !== "logs") {
      setLogDetail(null);
      setLogRunId("");
    }
  };

  // 是否存在未保存变更。
  const dirty = useMemo(
    () => !!settings && !!savedSettings && JSON.stringify(settings) !== JSON.stringify(savedSettings),
    [settings, savedSettings],
  );

  // 保存设置子集，只提交发生变化的字段。
  const saveSettings = () => {
    if (busy === "save" || !settings) return;
    const submitted = settings;
    const patch = {};
    for (const key of ["shieldedProviders", "modelScores", "comboMaxModelsPerProvider", "comboMaxTotalModels"]) {
      if (JSON.stringify(submitted?.[key]) !== JSON.stringify(savedSettings?.[key])) patch[key] = submitted?.[key];
    }
    if (JSON.stringify(submitted?.capacityAdapter) !== JSON.stringify(savedSettings?.capacityAdapter)) {
      patch.capacityAdapter = submitted?.capacityAdapter;
    }
    setBusy("save");
    request("/api/model-tools", { method: "PATCH", body: JSON.stringify({
      autoOptimizer: {
        shieldedProviders: submitted.shieldedProviders,
        modelScores: submitted.modelScores,
        comboMaxModelsPerProvider: submitted.comboMaxModelsPerProvider,
        comboMaxTotalModels: submitted.comboMaxTotalModels,
      },
      capacityAdapter: patch.capacityAdapter,
    }) })
      .then((payload) => {
        setSavedSettings(payload.settings);
        setSettings((current) => JSON.stringify(current) === JSON.stringify(submitted) ? payload.settings : current);
        setPreview(null);
        setPreviewRequest(null);
        notify("success", translate("Adapter defaults saved"), translate("Saved"));
        return load({ silent: true });
      })
      .catch((error) => notify("error", error.message, translate("Save failed")))
      .finally(() => setBusy(""));
  };

  // 还原未保存修改。
  const discardChanges = () => {
    if (!savedSettings) return;
    setSettings(savedSettings);
    notify("info", translate("Unsaved changes"));
  };

  // 修改设置草稿。
  const updateSetting = (key, value) => {
    setSettings((current) => ({ ...current, [key]: value }));
  };

  // 组合、模型等派生数据。
  const combos = data?.combos || EMPTY_ARRAY;
  const assessments = data?.assessments || EMPTY_ARRAY;
  const runs = useMemo(() => data?.evaluationRuns || EMPTY_ARRAY, [data?.evaluationRuns]);
  const generationRuns = useMemo(() => data?.generationRuns || EMPTY_ARRAY, [data?.generationRuns]);
  const configuredProviders = useMemo(() => (data?.providers || [])
    .filter((item) => item && typeof item.provider === "string" && item.provider)
    .map((item) => ({ ...item, name: item.name || providerDisplayName(item.provider) })), [data?.providers]);

  // 授权组合与目标组合。
  const authorizedComboNames = savedSettings?.comboNames || EMPTY_ARRAY;
  const authorizedModels = useMemo(() => {
    const names = new Set(authorizedComboNames);
    return [...new Set(combos.filter((combo) => names.has(combo.name)).flatMap((combo) => combo.models || []))];
  }, [authorizedComboNames, combos]);
  const targetCombo = comboTarget === "update" ? combos.find((combo) => combo.id === targetComboId) || null : null;
  const targetComboOptions = useMemo(() => combos.filter(isTextCombo), [combos]);
  const targetComboIsMedia = Boolean(targetCombo && !isTextCombo(targetCombo));

  // 评估分数映射。
  const assessmentScoreMap = useMemo(() => aggregateModelCapabilityScores(assessments), [assessments]);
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

  // 模型繁忙度映射：来自接口返回的 models[].busyness，供各面板统一展示与查询。
  const busynessByModel = useMemo(
    () => new Map((data?.models || []).map((model) => [model.id, model.busyness || null])),
    [data?.models],
  );

  // 模型列表。
  const modelOptions = useMemo(() => {
    const map = new Map();
    for (const model of data?.models || []) map.set(model.id, { ...model, authorized: false });
    for (const model of authorizedModels) {
      const existing = map.get(model);
      map.set(model, existing ? { ...existing, authorized: true } : { id: model, provider: "combo", authorized: true, busyness: busynessByModel.get(model) || null });
    }
    return [...map.values()]
      .map((model) => withCandidateSortValue({
        ...model,
        compositeScore: capabilityScoresFor(model.id, model.provider || "").composite,
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }, [data?.models, authorizedModels, capabilityScoresFor, busynessByModel]);

  // 每个模型最近一次 text 结论。
  const latestReachability = useMemo(() => latestTextAssessments(assessments), [assessments]);

  // 屏蔽供应商集合。
  const shieldedProviderSet = useMemo(
    () => new Set((settings?.shieldedProviders || []).map((provider) => canonicalProviderId(String(provider)))),
    [settings?.shieldedProviders],
  );

  // 全部可路由候选数量：用于“全部可路由模型”范围提示。
  const catalogCandidateCount = useMemo(() => (data?.models || []).filter((model) => (
    model?.id
    && !model.disabled
    && !model.notRoutable
    && !locallyDisabled.has(model.id)
    && !shieldedProviderSet.has(canonicalProviderId(String(model.provider || model.owned_by || "")))
  )).length, [data?.models, locallyDisabled, shieldedProviderSet]);

  // 探针卡片视图。
  const probeView = useMemo(() => {
    const merged = new Map();
    for (const model of modelOptions) {
      merged.set(model.id, { ...model, disabled: model.disabled || locallyDisabled.has(model.id), assessment: latestReachability.get(model.id) || null });
    }
    for (const [modelId, assessment] of latestReachability) {
      if (merged.has(modelId)) continue;
      const disabled = locallyDisabled.has(modelId) || isModelDisabled(data?.disabledModels, modelId);
      // 评估记录里出现但目录未返回的模型补齐繁忙度信息。
      merged.set(modelId, {
        id: modelId,
        provider: splitModelId(modelId).provider,
        authorized: false,
        disabled,
        assessment,
        // 补齐繁忙度，保证所有显示模型的卡片都有该信息。
        busyness: busynessByModel.get(modelId) || null,
      });
    }
    const all = [...merged.values()].map((model) => ({
      ...model,
      compositeScore: model.compositeScore ?? capabilityScoresFor(model.id, model.provider || "").composite,
    }));
    const hiddenDisabledCount = all.filter((model) => model.disabled).length;
    const keyword = probeQuery.trim().toLowerCase();
    const cards = all
      .filter((model) => !shieldedProviderSet.has(canonicalProviderId(String(model.provider))))
      .filter((model) => showDisabledProbe || !model.disabled)
      .filter((model) => !keyword || model.id.toLowerCase().includes(keyword));
    return { cards, hiddenDisabledCount };
  }, [modelOptions, probeQuery, latestReachability, showDisabledProbe, capabilityScoresFor, locallyDisabled, data?.disabledModels, shieldedProviderSet, busynessByModel]);
  const probeCards = probeView.cards;
  // 可达性探针排序：组间按 settings.providerOrder（未配置字典序兜底）、组内按 settings.modelSortValues（未配置按 compositeScore）。
  const sortedProbeCards = useMemo(
    () => sortModelsByProviderAndSortValue(probeCards, settings?.providerOrder || {}, settings?.modelSortValues || {}),
    [probeCards, settings?.providerOrder, settings?.modelSortValues],
  );
  // GroupedModelGrid 组间排序函数：按 providerOrder 小→大，未配置字典序兜底。
  const sortGroupsByProviderOrder = useCallback(
    ([left], [right]) => {
      const order = settings?.providerOrder || {};
      const oa = order[left];
      const ob = order[right];
      const an = oa != null && Number.isFinite(Number(oa)) ? Number(oa) : null;
      const bn = ob != null && Number.isFinite(Number(ob)) ? Number(ob) : null;
      if (an != null && bn != null) return an - bn;
      if (an != null) return -1;
      if (bn != null) return 1;
      return String(left).localeCompare(String(right));
    },
    [settings?.providerOrder],
  );

  // 屏蔽供应商可选项。
  const shieldProviderOptions = useMemo(() => {
    const map = new Map();
    for (const item of configuredProviders) {
      const key = canonicalProviderId(String(item.provider));
      if (key) map.set(key, { provider: key, name: item.name || providerDisplayName(key) });
    }
    for (const model of modelOptions) {
      const key = canonicalProviderId(String(model.provider || ""));
      if (key && !map.has(key)) map.set(key, { provider: key, name: providerDisplayName(key) });
    }
    return [...map.values()].sort((left, right) => left.name.localeCompare(right.name));
  }, [configuredProviders, modelOptions]);

  // 切换屏蔽状态，进入草稿。
  const toggleShieldedProvider = (provider) => {
    const key = canonicalProviderId(String(provider));
    const current = settings?.shieldedProviders || [];
    const next = current.some((item) => canonicalProviderId(String(item)) === key)
      ? current.filter((item) => canonicalProviderId(String(item)) !== key)
      : [...current, key];
    updateSetting("shieldedProviders", next);
  };

  // 读取配额总数（首次加载即触发，三个面板共用同一份数据）。
  useEffect(() => {
    if (quotaTotals) return;
    let active = true;
    request("/api/usage/quotas")
      .then((payload) => {
        if (!active) return;
        const totals = new Map();
        for (const connection of payload?.connections || []) {
          // 与候选侧统一用 registry id 归一化，别名（如 trae）不会漏掉积分。
          const provider = canonicalProviderId(String(connection.provider || ""));
          if (!provider) continue;
          // 统一取剩余配额：所有行（储值、周期、一次性包）都取 remaining，
          // 口径与 remainingAmountOf 一致，容错 raw remaining/total/used 三字段。
          const total = (connection.quotas || [])
            .filter((quota) => quota?.detailOnly !== true)
            .reduce((sum, quota) => {
              if (Number.isFinite(quota?.remainingNum)) return sum + Number(quota.remainingNum);
              const rawRemaining = Number(quota?.remaining);
              if (Number.isFinite(rawRemaining)) return sum + rawRemaining;
              const totalNum = Number(quota?.totalNum ?? quota?.total);
              const usedNum = Number(quota?.used);
              if (Number.isFinite(totalNum) && Number.isFinite(usedNum)) return sum + Math.max(0, totalNum - usedNum);
              return sum;
            }, 0);
          totals.set(provider, (totals.get(provider) || 0) + total);
        }
        setQuotaTotals(Object.fromEntries(totals));
      })
      .catch(() => {});
    return () => { active = false; };
  }, [quotaTotals, request]);

  const providerQuotaTotal = (provider) => {
    const key = canonicalProviderId(String(provider || ""));
    if (!key || !quotaTotals) return null;
    const value = quotaTotals[key];
    return Number.isFinite(value) ? value : null;
  };

  // 每供应商上限：输入值决定请求与提示；0 表示不限（与生成器口径一致），不再偷偷夹到 8。
  const comboProviderLimit = useMemo(() => {
    const raw = Number(comboMaxPerProvider);
    const fallback = Number(settings?.comboMaxModelsPerProvider);
    const value = Number.isFinite(raw) && raw > 0 ? raw : fallback;
    return Number.isFinite(value) && value > 0 ? Math.min(100, Math.max(1, Math.floor(value))) : 3;
  }, [comboMaxPerProvider, settings?.comboMaxModelsPerProvider]);

  // 首次加载后把已保存的两个上限回填到输入框，避免界面永远显示硬编码默认值。
  // 首次加载后把已保存的两个上限回填到输入框，避免界面永远显示硬编码默认值。
  const savedPerProvider = useMemo(() => Number(settings?.comboMaxModelsPerProvider), [settings]);
  const savedTotal = useMemo(() => Number(settings?.comboMaxTotalModels), [settings]);
  useEffect(() => {
    if (!Number.isFinite(savedPerProvider)) return;
    setComboMaxPerProvider(String(savedPerProvider > 0 ? Math.floor(savedPerProvider) : 2));
    if (!Number.isFinite(savedTotal)) return;
    setComboMaxTotal(String(savedTotal > 0 ? Math.floor(savedTotal) : 16));
  }, [savedPerProvider, savedTotal]);

  // 预览供应商分组顺序：配额总数高的排前面，缺失配额的排后面；组内保持当前列排序。
  const sortPreviewGroups = useCallback(([left], [right]) => {
    const leftTotal = providerQuotaTotal(left);
    const rightTotal = providerQuotaTotal(right);
    if (leftTotal != null && rightTotal != null && leftTotal !== rightTotal) return rightTotal - leftTotal;
    if (leftTotal != null && rightTotal == null) return -1;
    if (leftTotal == null && rightTotal != null) return 1;
    return String(left).localeCompare(String(right));
    // providerQuotaTotal 只依赖 quotaTotals，这里按它重建比较器即可。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quotaTotals]);

  // 预览排序与最终保存名单。
  const previewReasonsSorted = useMemo(() => {
    // sortCandidateReasons 已用 previewSortValues 做组内排序（临时草稿态）。
    const sortedInner = sortCandidateReasons(preview?.reasons || [], candidateSort.key, candidateSort.direction, {}, previewSortValues);
    // 外层按 providerOrder 做组间排序——优先 previewProviderOrder（临时草稿态），未配置时 fallback settings.providerOrder。
    const providerOrder = { ...(settings?.providerOrder || {}), ...previewProviderOrder };
    const groups = new Map();
    for (const reason of sortedInner) {
      const p = reason.provider || String(reason.model || "").split("/")[0] || "—";
      if (!groups.has(p)) groups.set(p, []);
      groups.get(p).push(reason);
    }
    const providers = [...groups.keys()].sort((pa, pb) => {
      const oa = providerOrder[pa];
      const ob = providerOrder[pb];
      const an = oa != null && Number.isFinite(Number(oa)) ? Number(oa) : null;
      const bn = ob != null && Number.isFinite(Number(ob)) ? Number(ob) : null;
      if (an != null && bn != null) return an - bn;
      if (an != null) return -1;
      if (bn != null) return 1;
      return pa.localeCompare(pb);
    });
    const result = [];
    for (const p of providers) result.push(...groups.get(p));
    return result;
  }, [preview?.reasons, candidateSort, previewSortValues, previewProviderOrder, settings?.providerOrder]);
  const previewSortValueMap = useMemo(() => {
    const map = {};
    for (const reason of preview?.reasons || []) {
      map[reason.model] = resolveSortValue(reason, previewSortValues);
    }
    return map;
  }, [preview?.reasons, previewSortValues]);
  const previewModelsForSave = useMemo(
    () => sortModelIdsBySortValue(preview?.models || [], previewSortValueMap),
    [preview?.models, previewSortValueMap],
  );

  // 运行任务状态。
  const runtime = data?.runtime || {};
  const activeEvaluationRunId = runtime.evaluationRunId || null;
  const latestBackgroundEvaluationRun = runs.find((run) => run.stats?.mode === "all");
  const runningEvaluationRun = runs.find((run) => run.status === "running" && run.id === activeEvaluationRunId) || null;

  // 记录常驻探针错误。
  const addProbeError = useCallback((entry) => {
    setProbeErrors((current) => {
      const signature = `${entry.code}|${(entry.models || []).join(",")}`;
      const next = current.filter((item) => `${item.code}|${(item.models || []).join(",")}` !== signature);
      return [{ id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, at: new Date().toISOString(), ...entry }, ...next].slice(0, 20);
    });
  }, []);
  const removeProbeError = (id) => setProbeErrors((current) => current.filter((entry) => entry.id !== id));

  // 同步分批评估。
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
        setEvaluatingIds(batch);
        try {
          const payload = await request("/api/optimizer/evaluate", {
            method: "POST",
            body: JSON.stringify({
              models: batch,
              maxModels: batch.length,
              // 跳过当前处于限流冷却中的供应商模型。
              skipCooldownProviders,
            }),
          });
          skipped += Array.isArray(payload.skipped) ? payload.skipped.length : 0;
          for (const result of payload.results || []) {
            if (result?.capability === "text" && result.status && result.status !== "pass") failedModels.add(result.model);
          }
          // 预算/熔断提前停止时明确标注原因，避免界面只显示“完成”却漏测了模型。
          if (payload.stoppedReason) {
            addProbeError({ code: payload.stoppedReason, message: stoppedReasonLabel(payload.stoppedReason), models: [] });
          }
        } catch (error) {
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

  // 评估所选模型。
  const evaluate = async () => {
    const enabledIds = new Set((data?.models || []).filter((model) => !model.disabled && !locallyDisabled.has(model.id)).map((model) => model.id));
    const runnableModels = selectedModels.filter((id) => enabledIds.has(id));
    if (!runnableModels.length) {
      notify("error", translate("Select at least one enabled model first"), translate("Cannot start the evaluation"));
      return;
    }
    const confirmed = await askConfirm({
      title: translate("Evaluate selected models"),
      message: `${translate("Will test")} ${runnableModels.length} ${translate("models; each runs one lightweight text request and consumes real model usage. Continue?")}`,
      confirmText: translate("Evaluate selected models"),
    });
    if (!confirmed) return;
    await runSyncEvaluation(runnableModels, { busyKey: "evaluate", errorCode: "evaluate_failed" });
  };

  // 全部探测：启动服务端后台任务。
  const evaluateAll = async () => {
    const enabledModels = (data?.models || []).filter((model) => !model.disabled && !locallyDisabled.has(model.id));
    const enabledIds = enabledModels.map((model) => model.id);
    if (!enabledIds.length) {
      notify("error", translate("Select at least one enabled model first"), translate("Cannot start the evaluation"));
      return;
    }
    const latestByModel = latestTextAssessments(data?.assessments);
    const isFresh = (modelId) => {
      const assessment = latestByModel.get(modelId);
      if (!assessment) return false;
      if (!PROBE_DECISIVE_STATUSES.has(String(assessment.status || "").toLowerCase())) return false;
      const assessedAt = Date.parse(assessment.assessedAt || 0);
      return Number.isFinite(assessedAt) && Date.now() - assessedAt <= PROBE_FRESH_TTL_MS;
    };
    const pendingIds = skipFreshProbe ? enabledIds.filter((modelId) => !isFresh(modelId)) : enabledIds;
    // 调度顺序完全交给服务端 buildProbeSchedule（供应商轮转 + 固定种子），前端不再维护第二份桶轮转。
    const targets = [...pendingIds];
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
      const payload = await request("/api/optimizer/evaluate", {
        method: "POST",
        body: JSON.stringify({
          models: targets,
          background: true,
          maxModels: targets.length,
          concurrency,
          retries: 1,
          // 跳过当前处于限流冷却中的供应商模型。
          skipCooldownProviders,
        }),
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

  // 暂停后台评估：不再领取新模型，当前在途模型完成后落库为 paused。
  const pauseEvaluationTask = async (run) => {
    // 优先使用日志行传入的 runId，其次当前活动任务。
    const runId = run?.id || evaluationTask?.runId;
    if (!runId) return;
    try {
      await request(`/api/optimizer/runs/${encodeURIComponent(runId)}/pause`, { method: "POST" });
      notify("info", translate("Pausing after the current model…"));
    } catch (error) {
      addProbeError({ code: "pause_failed", message: error.message, models: [] });
    }
  };

  // 取消后台评估。
  const cancelEvaluationTask = async (run) => {
    // 优先使用日志行传入的 runId，其次当前活动任务。
    const runId = run?.id || evaluationTask?.runId;
    if (!runId) return;
    try {
      await request(`/api/optimizer/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" });
      notify("info", translate("Cancelling after the current batch…"));
    } catch (error) {
      addProbeError({ code: "cancel_failed", message: error.message, models: [] });
    }
  };

  // 继续未完成评估。
  const resumeEvaluationRun = async (run) => {
    if (!run?.id || busy) return;
    setBusy("evaluate-all");
    try {
      const payload = await request(`/api/optimizer/runs/${encodeURIComponent(run.id)}/resume`, { method: "POST" });
      const task = evaluationTaskFromRun(payload.run) || {};
      const total = payload.total ?? task.total ?? 0;
      setEvaluationTask({ ...task, runId: payload.runId, status: "running", total, done: task.done || 0, succeeded: task.succeeded || 0, failed: task.failed || 0, currentModel: null });
      setProbeProgress({ done: task.done || 0, total });
      setActiveView("providers");
      notify("info", translate("Evaluation task started"), translate("Continue unfinished models"));
    } catch (error) {
      setBusy("");
      addProbeError({ code: "resume_failed", message: error.message, models: Array.isArray(run.stats?.pending) ? run.stats.pending : [] });
    }
  };

  // 重试错误条中的模型。
  const retryProbeTargets = async (entry) => {
    if (busy || !entry?.models?.length) return;
    const concurrency = Math.max(1, Math.min(4, Number(settings?.probeConcurrency) || 2));
    setBusy("probe-retry");
    try {
      const payload = await request("/api/optimizer/evaluate", {
        method: "POST",
        body: JSON.stringify({ models: entry.models, maxModels: entry.models.length, concurrency, retries: 1 }),
      });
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

  // 一键重测不可达模型。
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

  // 评分编辑。
  const openScoreEditor = (modelId, provider = "") => {
    const scores = capabilityScoresFor(modelId, provider);
    setScoreEditor({ modelId, provider, composite: scores.composite ?? "", vision: scores.vision ?? "", audio: scores.audio ?? "", error: "" });
  };
  const persistModelScores = async (nextScores, successMessage) => {
    setBusy("score");
    try {
      const payload = await request("/api/model-tools", { method: "PATCH", body: JSON.stringify({ autoOptimizer: { modelScores: nextScores } }) });
      setSettings((current) => ({ ...current, modelScores: payload.settings.modelScores }));
      setSavedSettings((current) => ({ ...current, modelScores: payload.settings.modelScores }));
      setScoreEditor(null);
      notify("success", successMessage);
      await load({ silent: true });
    } catch (error) {
      setScoreEditor((current) => current ? { ...current, error: error.message } : current);
    } finally {
      setBusy("");
    }
  };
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
  const resetModelScore = () => {
    if (!scoreEditor) return;
    const nextScores = { ...(settings?.modelScores || {}) };
    delete nextScores[scoreEditor.modelId];
    persistModelScores(nextScores, translate("Model scores reset to defaults"));
  };

  // 禁用/启用模型。
  const toggleModelDisabled = async (model) => {
    const providerAlias = model.provider || model.id.split("/")[0];
    const leafName = model.leafName || modelLeafText(model.id);
    const shouldEnable = Boolean(model.disabled) && !model.notRoutable;
    try {
      if (shouldEnable) {
        await request(`/api/models/disabled?providerAlias=${encodeURIComponent(providerAlias)}&id=${encodeURIComponent(leafName)}`, { method: "DELETE" });
      } else {
        await request("/api/models/disabled", { method: "POST", body: JSON.stringify({ providerAlias, ids: [leafName] }) });
      }
      setLocallyDisabled((current) => {
        const next = new Set(current);
        if (shouldEnable) next.delete(model.id);
        else next.add(model.id);
        return next;
      });
      if (!shouldEnable) setSelectedModels((current) => current.filter((id) => id !== model.id));
      notify("success", shouldEnable ? translate("Model enabled") : translate("Model disabled"));
      await load({ silent: true });
    } catch (error) {
      notify("error", error.message, translate("Operation failed"));
    }
  };

  // 更新单个模型的排序值并即时保存到服务端；空值表示恢复默认（100 减综合评分）。
  const updateModelSortValue = (modelId, rawValue) => {
    // 读取当前排序值映射，缺省为空对象。
    const currentMap = settings?.modelSortValues && typeof settings.modelSortValues === "object" ? settings.modelSortValues : {};
    // 构造下一版映射：空串移除，数字取整并保证非负。
    const nextMap = { ...currentMap };
    if (rawValue === "" || rawValue === null || rawValue === undefined) delete nextMap[modelId];
    else {
      const num = Number(rawValue);
      if (Number.isFinite(num)) nextMap[modelId] = Math.max(0, Math.round(num));
    }
    // 标记忙碌状态。
    setBusy("sortValue");
    // 提交 PATCH 并链式处理结果。
    request("/api/model-tools", { method: "PATCH", body: JSON.stringify({ autoOptimizer: { modelSortValues: nextMap } }) })
      // 成功时同步本地设置并通知。
      .then((payload) => {
        // 合并服务端返回的排序值映射。
        setSettings((current) => ({ ...current, modelSortValues: payload.settings.modelSortValues }));
        // 同步已保存快照。
        setSavedSettings((current) => ({ ...current, modelSortValues: payload.settings.modelSortValues }));
        // 成功提示。
        notify("success", translate("Sort value saved"));
        // 静默刷新数据。
        return load({ silent: true });
      })
      // 失败时提示错误。
      .catch((error) => notify("error", error.message, translate("Save failed")))
      // 无论结果如何都清除忙碌状态。
      .finally(() => setBusy(""));
  };

  // 批量为某供应商下所有模型赋同一个排序值；value 为 null/undefined 时移除这批模型的自定义排序（恢复 100-score 默认）。
  const batchAssignSortToProvider = (provider, value) => {
    // 取当前生效的排序值映射作为底图，避免误清其它供应商的自定义。
    const currentMap = settings?.modelSortValues && typeof settings.modelSortValues === "object" ? settings.modelSortValues : {};
    // 锁定目标供应商：按 provider 前缀取完整列表。
    const providerModels = probeCards.filter((m) => (m.provider || String(m.id).split("/")[0]) === provider);
    if (!providerModels.length) {
      notify("info", translate("No models to sort for this provider"));
      return;
    }
    // 复制一份后先删掉这批模型的旧自定义值。
    const nextMap = { ...currentMap };
    for (const model of providerModels) delete nextMap[model.id];
    // 传了有效数值才统一写入；否则就是恢复默认。
    if (value !== null && value !== undefined && value !== "") {
      const num = Number(value);
      if (!Number.isFinite(num)) {
        notify("error", translate("Sort value must be a number"));
        return;
      }
      const normalized = Math.max(0, Math.round(num));
      for (const model of providerModels) nextMap[model.id] = normalized;
    }
    setBusy("sortValue");
    request("/api/model-tools", { method: "PATCH", body: JSON.stringify({ autoOptimizer: { modelSortValues: nextMap } }) })
      .then((payload) => {
        setSettings((current) => ({ ...current, modelSortValues: payload.settings.modelSortValues }));
        setSavedSettings((current) => ({ ...current, modelSortValues: payload.settings.modelSortValues }));
        // 恢复默认和赋同一个值分别提示。
        const msg = value === null || value === undefined || value === ""
          ? translateTemplate("Reset sort values for {count} models", { count: providerModels.length })
          : translateTemplate("Assigned sort value {value} to {count} models under {provider}", {
              value: Math.max(0, Math.round(Number(value))),
              count: providerModels.length,
              provider: providerDisplayName(provider),
            });
        notify("success", msg);
        return load({ silent: true });
      })
      .catch((error) => notify("error", error.message, translate("Save failed")))
      .finally(() => setBusy(""));
  };

  // 更新单个供应商的排序值并 PATCH 持久化。
  const updateProviderOrder = (provider, rawValue) => {
    // 读取当前 providerOrder 映射。
    const currentMap = settings?.providerOrder && typeof settings.providerOrder === "object" ? settings.providerOrder : {};
    const nextMap = { ...currentMap };
    if (rawValue === "" || rawValue === null || rawValue === undefined) delete nextMap[provider];
    else {
      const num = Number(rawValue);
      if (Number.isFinite(num)) nextMap[provider] = Math.max(0, Math.round(num));
    }
    setBusy("sortValue");
    request("/api/model-tools", { method: "PATCH", body: JSON.stringify({ autoOptimizer: { providerOrder: nextMap } }) })
      .then((payload) => {
        setSettings((current) => ({ ...current, providerOrder: payload.settings.providerOrder }));
        setSavedSettings((current) => ({ ...current, providerOrder: payload.settings.providerOrder }));
        notify("success", translate("Provider order saved"));
        return load({ silent: true });
      })
      .catch((error) => notify("error", error.message, translate("Save failed")))
      .finally(() => setBusy(""));
  };

  // 批量更新供应商排序值映射（组间拖拽后自动重建 providerOrder 用 0/10/20... 步长赋值）。
  const updateProviderOrderBatch = (nextMap) => {
    setBusy("sortValue");
    request("/api/model-tools", { method: "PATCH", body: JSON.stringify({ autoOptimizer: { providerOrder: nextMap } }) })
      .then((payload) => {
        setSettings((current) => ({ ...current, providerOrder: payload.settings.providerOrder }));
        setSavedSettings((current) => ({ ...current, providerOrder: payload.settings.providerOrder }));
        notify("success", translate("Provider order saved"));
        return load({ silent: true });
      })
      .catch((error) => notify("error", error.message, translate("Save failed")))
      .finally(() => setBusy(""));
  };

  // 一键重置所有模型排序值 + 供应商排序值；恢复默认排序（组间字典序 + 组内按综合评分）。
  const resetAllSortValues = () => {
    setBusy("sortValue");
    request("/api/model-tools", { method: "PATCH", body: JSON.stringify({ autoOptimizer: { modelSortValues: {}, providerOrder: {} } }) })
      .then((payload) => {
        setSettings((current) => ({ ...current, modelSortValues: payload.settings.modelSortValues, providerOrder: payload.settings.providerOrder }));
        setSavedSettings((current) => ({ ...current, modelSortValues: payload.settings.modelSortValues, providerOrder: payload.settings.providerOrder }));
        notify("success", translate("All sort values reset to defaults"));
        return load({ silent: true });
      })
      .catch((error) => notify("error", error.message, translate("Save failed")))
      .finally(() => setBusy(""));
  };

  // 组间拖拽后持久化：按 sortedProbeCards 当前 provider 顺序重建 providerOrder，把拖拽的 provider 从 fromIndex 移到 toIndex，步长 10。
  const handleProbeReorderGroup = useCallback(({ fromIndex, toIndex }) => {
    const currentMap = settings?.providerOrder && typeof settings.providerOrder === "object" ? settings.providerOrder : {};
    // 用 groups 构建当前 provider 有序列表——GroupedModelGrid 内部 groups 是 sortGroups 后的数组，
    // 这里我们直接用 sortedProbeCards + sortGroupsByProviderOrder 推导，保持单源。
    const allProviders = orderedProviderKeys(sortedProbeCards, currentMap);
    if (fromIndex < 0 || fromIndex >= allProviders.length || toIndex < 0 || toIndex >= allProviders.length) return;
    const moved = arrayMove(allProviders, fromIndex, toIndex);
    const nextMap = { ...currentMap };
    moved.forEach((provider, idx) => { nextMap[provider] = idx * 10; });
    // 未在列表里的 provider 保持原值不动（它们可能被过滤掉了或不在当前页）。
    updateProviderOrderBatch(nextMap);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings?.providerOrder, sortedProbeCards]);

  // 组内拖拽后持久化：拿到该 provider 的当前有序列表（从 sortedProbeCards filter），arrayMove 后重建 modelSortValues 步长 10。
  const handleProbeReorderItems = useCallback(({ provider, fromIndex, toIndex }) => {
    const currentMap = settings?.modelSortValues && typeof settings.modelSortValues === "object" ? settings.modelSortValues : {};
    const providerItems = sortedProbeCards.filter((m) => (m.provider || String(m.id).split("/")[0]) === provider);
    if (fromIndex < 0 || fromIndex >= providerItems.length || toIndex < 0 || toIndex >= providerItems.length) return;
    const moved = arrayMove(providerItems, fromIndex, toIndex);
    const nextMap = { ...currentMap };
    moved.forEach((item, idx) => { nextMap[item.id] = idx * 10; });
    setBusy("sortValue");
    request("/api/model-tools", { method: "PATCH", body: JSON.stringify({ autoOptimizer: { modelSortValues: nextMap } }) })
      .then((payload) => {
        setSettings((current) => ({ ...current, modelSortValues: payload.settings.modelSortValues }));
        setSavedSettings((current) => ({ ...current, modelSortValues: payload.settings.modelSortValues }));
        notify("success", translate("Sort value saved"));
        return load({ silent: true });
      })
      .catch((error) => notify("error", error.message, translate("Save failed")))
      .finally(() => setBusy(""));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings?.modelSortValues, sortedProbeCards]);

  // 适配器草稿读写。
  const capacityDraft = settings?.capacityAdapter || {};
  const adapterModels = (capability) => capacityDraft?.[capability]?.models || [];
  const setAdapterModels = (capability, models) => {
    setSettings((current) => ({
      ...current,
      capacityAdapter: {
        ...(current.capacityAdapter || {}),
        [capability]: { ...(current.capacityAdapter?.[capability] || {}), models },
      },
    }));
  };

  // 构造组合候选范围。
  const buildWorkbenchRequest = () => {
    if (workbenchSource === "selected") {
      if (!workbenchModels.length) {
        notify("error", translate("Select at least one candidate model first"), translate("Cannot generate the preview"));
        return null;
      }
      return { models: workbenchModels };
    }
    // 全部可路由模型：把范围交给服务端在生成时实时构建目录，
    // 后续新增供应商的模型会自动进入候选，不再依赖前端加载时的模型快照。
    if (workbenchSource === "catalog") {
      return { useCatalog: true };
    }
    const names = savedSettings?.comboNames || [];
    if (!names.length) {
      if (comboTarget === "update" && targetCombo?.models?.length) return { models: targetCombo.models };
      notify("error", translate("Authorize at least one combo in the general settings, or switch to manual model selection"), translate("No candidate scope available"));
      return null;
    }
    const nameSet = new Set(names);
    const models = [...new Set(combos.filter((combo) => nameSet.has(combo.name)).flatMap((combo) => combo.models || []))];
    if (!models.length) {
      if (comboTarget === "update" && targetCombo?.models?.length) return { models: targetCombo.models };
      notify("error", translate("Authorized combos have no model members yet; adjust a combo or switch to manual selection"), translate("No candidate models available"));
      return null;
    }
    if (comboTarget === "update" && targetCombo?.models?.length) {
      return { models: [...new Set([...models, ...targetCombo.models])] };
    }
    return { models };
  };

  // 清空过期预览。
  const clearPreview = () => {
    setPreview(null);
    setPreviewRequest(null);
    setPreviewSortValues({});
    if (!nameManuallyEdited) setComboName("");
  };

  // 调整预览成员。
  const updatePreviewModels = (resolveNext) => {
    setPreview((current) => {
      if (!current) return current;
      const models = [...new Set(resolveNext(current.models || []))];
      const selectedSet = new Set(models);
      const reasons = (current.reasons || []).map((reason) => ({ ...reason, selected: selectedSet.has(reason.model) }));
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
      return { ...current, models, reasons, selectionPolicy };
    });
  };
  const togglePreviewModel = (model) => {
    updatePreviewModels((models) => models.includes(model) ? models.filter((id) => id !== model) : [...models, model]);
  };

  // 生成预览；服务端会同时落一条组合生成日志。
  const generatePreview = (tier = scoreTier) => {
    setScoreTier(tier);
    const scope = buildWorkbenchRequest();
    if (!scope) return;
    setBusy("preview");
    request("/api/optimizer/generate", {
      method: "POST",
      body: JSON.stringify({
        targetCapability: "text",
        scoreDimension: "composite",
        scoreTier: tier,
        extraMembers: memberPolicy,
        maxPerProvider: comboMaxPerProvider === "" ? undefined : Number(comboMaxPerProvider),
        maxTotalModels: comboMaxTotal === "" ? undefined : Number(comboMaxTotal),
        ...scope,
        comboId: comboTarget === "update" ? targetComboId || undefined : undefined,
        name: nameManuallyEdited ? comboName.trim() || undefined : undefined,
      }),
    })
      .then((payload) => {
        setPreview(payload.preview);
        // 预填持久化的 per-model 排序值，避免每次生成组合后再手工重排。
        setPreviewSortValues({ ...(settings?.modelSortValues || {}) });
        setPreviewRequest({
          targetCapability: "text",
          scoreDimension: "composite",
          scoreTier: tier,
          extraMembers: memberPolicy,
          maxPerProvider: comboMaxPerProvider === "" ? undefined : Number(comboMaxPerProvider),
          maxTotalModels: comboMaxTotal === "" ? undefined : Number(comboMaxTotal),
          ...scope,
          logRunId: payload.logRunId || undefined,
        });
        if (!nameManuallyEdited && payload.preview?.name) setComboName(payload.preview.name);
        if (payload.preview?.nameError) notify("warning", payload.preview.nameError, translate("Name needs adjustment"));
        // 刷新组合生成日志，保证刷新页面后仍能看到本次预览。
        return load({ silent: true });
      })
      .catch((error) => notify("error", error.message, translate("Preview failed")))
      .finally(() => setBusy(""));
  };

  // 创建组合。
  const createCombo = () => {
    if (!preview?.models?.length || !previewRequest) return;
    setBusy("create-combo");
    request("/api/optimizer/generate", {
      method: "POST",
      body: JSON.stringify({
        mode: "create",
        ...previewRequest,
        selectedModels: previewModelsForSave,
        sortValues: previewSortValueMap,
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

  // 更新组合。
  const updateExistingCombo = () => {
    const target = (data?.combos || []).find((combo) => combo.id === targetComboId);
    if (!target || !preview?.models?.length || !previewRequest) return;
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
        expectedUpdatedAt: target.updatedAt,
        confirmUpdate: true,
        overwrite: true,
        ...previewRequest,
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

  // 重试首次加载。
  const retryLoad = () => {
    setLoading(true);
    load({ silent: true }).finally(() => setLoading(false));
  };

  // 从 runtime 恢复后台评估任务。
  useEffect(() => {
    const runId = runtime.evaluationRunId;
    if (!runId || restoredEvaluationRunRef.current === runId) return;
    restoredEvaluationRunRef.current = runId;
    const run = runs.find((item) => item.id === runId);
    const task = evaluationTaskFromRun(run) || { runId, status: "running", total: 0, done: 0, succeeded: 0, failed: 0, currentModel: null, pending: [] };
    setEvaluationTask(task);
    setProbeProgress({ done: task.done, total: task.total });
    setEvaluatingIds(task.currentModel ? [task.currentModel] : []);
    setBusy((current) => current || "evaluate-all");
    setActiveView("providers");
  }, [runtime.evaluationRunId, runs]);

  // 轮询后台评估运行。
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
        setBusy("");
        setProbeProgress(null);
        setEvaluatingIds([]);
        if (run.status === "completed") {
          notify("success", `${translate("Evaluation complete")}: ${next.done}/${next.total}${next.skipped ? ` · ${translate("skipped")} ${next.skipped}` : ""}`);
        } else if (run.status === "interrupted") {
          // 暂停与取消共用 interrupted 状态，通过 statusReason 区分提示。
          if (run.stats?.statusReason === "paused") {
            notify("warning", translateTemplate("Evaluation paused: {done}/{total}; {count} remaining", { done: next.done, total: next.total, count: next.pending.length }));
          } else if (run.stats?.statusReason === "budget_exhausted") {
            // 预算耗尽导致的中断必须写明原因，用户才知道可以继续剩余模型。
            notify("warning", `${translateTemplate("Evaluation interrupted: {done}/{total}; {count} remaining", { done: next.done, total: next.total, count: next.pending.length })} · ${stoppedReasonLabel("run_budget_exceeded")}`);
          } else {
            notify("warning", translateTemplate("Evaluation interrupted: {done}/{total}; {count} remaining", { done: next.done, total: next.total, count: next.pending.length }));
          }
        } else {
          notify("error", translate("Evaluation failed"), run.error || run.summary || "");
        }
        await load({ silent: true });
      } catch (error) {
        if (cancelled || error?.name === "AbortError") return;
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

  // 加载某条可达性日志的明细。
  const openLogDetail = async (runId) => {
    setLogRunId(runId);
    setLogDetail(null);
    setLogDetailLoading(true);
    try {
      const payload = await request(`/api/optimizer/assessments?runId=${encodeURIComponent(runId)}`);
      setLogDetail(Array.isArray(payload.assessments) ? payload.assessments : []);
    } catch (error) {
      notify("error", error.message);
    } finally {
      setLogDetailLoading(false);
    }
  };

  // 删除单条日志。
  const deleteRun = async (runId) => {
    const confirmed = await askConfirm({
      title: translate("Delete log"),
      message: translate("Delete this log? This cannot be undone."),
      confirmText: translate("Delete log"),
      variant: "danger",
    });
    if (!confirmed) return;
    try {
      await request(`/api/optimizer/runs/${encodeURIComponent(runId)}`, { method: "DELETE" });
      if (logRunId === runId) {
        setLogRunId("");
        setLogDetail(null);
      }
      await load({ silent: true });
      notify("success", translate("Delete log"));
    } catch (error) {
      notify("error", error.message);
    }
  };

  // 清空某类日志。
  const clearRuns = async (type) => {
    const confirmed = await askConfirm({
      title: translate("Clear logs"),
      message: translate("Clear all logs of this type? This cannot be undone."),
      confirmText: translate("Clear logs"),
      variant: "danger",
    });
    if (!confirmed) return;
    try {
      await request(`/api/optimizer/runs?type=${encodeURIComponent(type)}`, { method: "DELETE" });
      setLogRunId("");
      setLogDetail(null);
      await load({ silent: true });
      notify("success", translate("Clear logs"));
    } catch (error) {
      notify("error", error.message);
    }
  };

  // 首次加载占位。
  if (loading) {
    return (
      <div className="flex min-h-48 items-center justify-center gap-2 text-sm text-text-muted">
        <span className="material-symbols-outlined animate-spin text-[18px]">progress_activity</span>
        {translate("Loading optimizer status…")}
      </div>
    );
  }

  // 加载失败占位。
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

  return (
    <div className={`flex min-w-0 flex-col gap-5 px-1 sm:px-0 ${dirty ? "pb-20" : ""}`}>
      {/* 页头 */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-text-main">{translate("Model Tools")}</h1>
          <p className="mt-1 max-w-2xl text-xs leading-5 text-text-muted">
            {translate("Model Tools is now a standalone module. Reachability tests, adapter defaults and score-based combo generation have moved here.")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className={`inline-flex items-center gap-1 text-[11px] ${dirty ? "text-amber-600" : "text-text-muted"}`}>
            <span className={`size-1.5 rounded-full ${dirty ? "bg-amber-500" : "bg-green-500"}`} />
            {dirty ? translate("Unsaved changes") : translate("Settings saved")}
          </span>
          <a href="/dashboard/optimizer" className="inline-flex items-center gap-1 text-[11px] text-brand-500 hover:underline">
            <span className="material-symbols-outlined text-[16px]">arrow_back</span>
            {translate("Back to Smart Routing")}
          </a>
        </div>
      </div>

      <SegmentedTabs sticky tabs={TABS} value={view.tab} onChange={(tab) => setActiveView(tab)} />

      {loadError ? (
        <div className="flex flex-col gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 sm:flex-row sm:items-center sm:justify-between dark:text-amber-400">
          <span>{translate("Status refresh failed:")}{" "}{loadError}{translate(". The page still shows the last successfully loaded data.")}</span>
          <button type="button" className="shrink-0 font-medium hover:underline" onClick={retryLoad}>{translate("Retry now")}</button>
        </div>
      ) : null}

      {SUB_TABS[view.tab] ? (
        <SegmentedTabs tabs={SUB_TABS[view.tab]} value={view.sub} onChange={(sub) => setActiveView(view.tab, sub)} />
      ) : null}

      {/* 页签 ①：供应商与可达性（探针与屏蔽供应商合并为单页） */}
      {view.tab === "providers" ? (
        <CollapsibleCard
          title={translate("Shield Provider")}
          icon="block"
          description={translate("Select providers to shield globally; shielded providers are hidden from reachability probe, adapter defaults, and score-based combo generation. Takes effect after saving.")}
          action={shieldedProviderSet.size ? <Badge tone="amber">{translateTemplate("{count} shielded", { count: shieldedProviderSet.size })}</Badge> : null}
        >
          {!shieldProviderOptions.length ? (
            <div className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-xs text-text-muted">{translate("No providers available to shield")}</div>
          ) : (
            <>
              {shieldedProviderSet.size >= shieldProviderOptions.length ? (
                <div className="mb-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] leading-5 text-amber-700 dark:text-amber-400">
                  {translate("All providers are shielded; reachability tests, adapter defaults and score combos will have no candidates.")}
                </div>
              ) : null}
              <div className="mb-3 flex items-center gap-2 text-[11px]">
                <button type="button" className="text-brand-500 hover:underline" onClick={() => updateSetting("shieldedProviders", shieldProviderOptions.map((item) => canonicalProviderId(String(item.provider))))}>
                  {translate("Select all")}
                </button>
                <span className="text-border">|</span>
                <button type="button" className="text-text-muted hover:text-text-main" onClick={() => updateSetting("shieldedProviders", [])}>
                  {translate("Clear")}
                </button>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {shieldProviderOptions.map((item) => {
                  const checked = shieldedProviderSet.has(canonicalProviderId(String(item.provider)));
                  return (
                    <label
                      key={item.provider}
                      className={`flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] ${checked ? "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400" : "border-border bg-surface text-text-main hover:border-brand-500/40"}`}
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
            </>
          )}
        </CollapsibleCard>
      ) : null}

      {view.tab === "providers" ? (
        <CollapsibleCard
          title={translate("Reachability Probe")}
          icon="fact_check"
          description={translate("Sends one lightweight text request to each selected model to verify routing, auth and reachability. Records status (pass/fail/rate_limited/timeout) and latency only; no scores derived, no code/tool/vision/audio probes.")}
          action={<Badge tone="amber">{translate("Probe incurs real usage")}</Badge>}
          summary={`${probeCards.filter((model) => !model.disabled).length} ${translate("available models")}`}
        >
          {/* 操作栏置顶：进入页面即可开始/停止测试，不必滚到底部。 */}
          <div className="sticky top-[60px] z-20 mb-3 flex flex-wrap items-center gap-2 rounded-lg bg-bg/95 px-2 py-2 backdrop-blur">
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
            <label className="inline-flex items-center gap-1.5 text-[11px] text-text-muted">
              <input
                type="checkbox"
                className="size-3.5 accent-brand-500"
                aria-label={translate("Skip rate-limited providers")}
                checked={skipCooldownProviders}
                onChange={(event) => setSkipCooldownProviders(event.target.checked)}
              />
              {translate("Skip rate-limited providers")}
            </label>
            <Button className="!border-slate-700 !bg-slate-700 text-white hover:!bg-slate-800" loading={busy === "evaluate"} onClick={evaluate}>
              {busy === "evaluate" ? translate("Evaluating…") : translate("Evaluate selected models")}
            </Button>
            <Button variant="outline" className="bg-surface" loading={busy === "evaluate-all"} onClick={evaluateAll} disabled={busy === "evaluate-all"}>
              {busy === "evaluate-all" ? translate("Probing all…") : translate("Probe all models")}
            </Button>
            <Button variant="outline" className="bg-surface" loading={busy === "evaluate-unreachable"} onClick={evaluateUnreachable} disabled={busy === "evaluate-unreachable"}>
              {busy === "evaluate-unreachable" ? translate("Testing…") : translate("Test unreachable models")}
            </Button>
            {(evaluationTask?.status === "running" || evaluationTask?.status === "starting") && probeProgress ? (
              <span className="text-[11px] tabular-nums text-text-muted">
                {translateTemplate("Progress {done}/{total}", { done: probeProgress.done, total: probeProgress.total })}
                {evaluationTask?.currentModel ? ` · ${translateTemplate("Current model: {model}", { model: currentProbeLabel(evaluationTask) })}` : ""}
                {evaluationTask?.failed ? ` · ${translate("Failed")} ${evaluationTask.failed}` : ""}
                {evaluationTask?.stoppedReason ? ` · ${stoppedReasonLabel(evaluationTask.stoppedReason)}` : ""}
                {evaluatingIds.length ? ` · ${translateTemplate("Evaluating {count}", { count: evaluatingIds.length })}` : ""}
              </span>
            ) : null}
            {busy !== "evaluate-all" && probeProgress ? (
              <span className="text-[11px] tabular-nums text-text-muted">
                {translateTemplate("Progress {done}/{total}", { done: probeProgress.done, total: probeProgress.total })}
              </span>
            ) : null}
            {evaluationTask?.status === "running" || evaluationTask?.status === "starting" ? (
              <>
                <Button size="sm" variant="outline" onClick={() => pauseEvaluationTask()}>{translate("Pause")}</Button>
                <Button size="sm" variant="ghost" onClick={() => cancelEvaluationTask()}>{translate("Cancel")}</Button>
              </>
            ) : null}
            {(!evaluationTask || (evaluationTask.status !== "running" && evaluationTask.status !== "starting")) && latestBackgroundEvaluationRun && latestBackgroundEvaluationRun.status !== "running" ? (
              <span className="flex flex-wrap items-center gap-2 text-[11px] text-text-muted">
                <span>{translate(RUN_STATUS[latestBackgroundEvaluationRun.status]?.label || latestBackgroundEvaluationRun.status)}: {latestBackgroundEvaluationRun.stats?.done ?? 0}/{latestBackgroundEvaluationRun.stats?.total ?? 0}</span>
                {latestBackgroundEvaluationRun.stats?.stoppedReason ? (
                  <span className="text-amber-600">· {stoppedReasonLabel(latestBackgroundEvaluationRun.stats.stoppedReason)}</span>
                ) : null}
                {isResumableRun(latestBackgroundEvaluationRun) ? (
                  <Button size="xs" variant="outline" onClick={() => resumeEvaluationRun(latestBackgroundEvaluationRun)}>
                    {translate("Continue unfinished models")} ({latestBackgroundEvaluationRun.stats.pending.length})
                  </Button>
                ) : null}
              </span>
            ) : null}
            <span className="text-[11px] leading-5 text-text-muted sm:ml-auto">{translate("One lightweight text request per selected model; results update on the same cards.")}</span>
          </div>
          <ScoreLegend />
          <BusyLegend />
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
              <button type="button" className="text-brand-500 hover:underline disabled:opacity-40" disabled={Boolean(busy)} onClick={resetAllSortValues}>
                {translate("Reset all sort values")}
              </button>
              <button type="button" className="text-brand-500 hover:underline" onClick={() => setShowDisabledProbe((current) => !current)}>
                {showDisabledProbe ? translate("Hide disabled models") : translate("Show disabled models")}
              </button>
            </div>
          ) : null}
          <div className="mt-3">
            <GroupedModelGrid
              items={sortedProbeCards}
              emptyText={translate("No matching models. Try a different search term.")}
              selectRight
              columns="sm:grid-cols-2 lg:grid-cols-4"
              gutter="gap-3"
              sortGroups={sortGroupsByProviderOrder}
              dndEnabled={Boolean(sortedProbeCards.length)}
              onReorderGroup={handleProbeReorderGroup}
              onReorderItems={handleProbeReorderItems}
              renderGroupHeader={(provider) => {
                const total = providerQuotaTotal(provider);
                return total != null ? (
                  <span className="rounded-md border border-slate-200 bg-slate-100 px-1.5 py-0.5 tabular-nums text-[11px] text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300" title={translate("Provider quota total from the quota tracker")}>
                    {translate("Quota")} {total.toLocaleString()}
                  </span>
                ) : null;
              }}
              renderGroupSelect={(provider, list) => (
                <ProviderTriState
                  provider={provider}
                  ids={list.filter((model) => !model.disabled).map((model) => model.id)}
                  selected={selectedModels}
                  onChange={setSelectedModels}
                  showCount
                />
              )}
              renderGroupActions={(provider) => {
                const draft = groupSortDraft[provider] ?? "";
                return (
                  <span className="inline-flex items-center gap-1 text-[11px]">
                    <input
                      type="number"
                      min="0"
                      step="1"
                      aria-label={translateTemplate("Batch assign sort value for {provider}", { provider: providerDisplayName(provider) })}
                      placeholder={translate("Sort #")}
                      value={draft}
                      disabled={Boolean(busy)}
                      onChange={(event) => setGroupSortDraft((current) => ({ ...current, [provider]: event.target.value }))}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") batchAssignSortToProvider(provider, event.target.value);
                      }}
                      className="h-6 w-14 rounded border border-border bg-surface px-1.5 text-[11px] tabular-nums text-text-muted placeholder:text-text-muted/60 focus:outline-none focus:ring-1 focus:ring-brand-500/40 disabled:opacity-40"
                    />
                    <button
                      type="button"
                      title={translate("Apply this sort value to all models under the provider")}
                      className="h-6 rounded border border-brand-500/40 bg-brand-500/10 px-2 text-[11px] text-brand-600 hover:bg-brand-500/20 disabled:opacity-40 dark:text-brand-300"
                      disabled={Boolean(busy) || draft === ""}
                      onClick={() => {
                        batchAssignSortToProvider(provider, draft);
                        setGroupSortDraft((current) => {
                          const next = { ...current };
                          delete next[provider];
                          return next;
                        });
                      }}
                    >
                      {translate("Apply")}
                    </button>
                    <button
                      type="button"
                      title={translate("Clear custom sort for all models under the provider (restore to 100 − composite score)")}
                      className="h-6 rounded border border-border bg-surface px-2 text-[11px] text-text-muted hover:text-text-main disabled:opacity-40"
                      disabled={Boolean(busy)}
                      onClick={() => batchAssignSortToProvider(provider, null)}
                    >
                      {translate("Reset")}
                    </button>
                  </span>
                );
              }}
              renderItem={(model) => {
                const checked = selectedModels.includes(model.id);
                const evaluating = evaluatingIds.includes(model.id);
                const assessment = model.assessment || null;
                const meta = probeStatusMeta(assessment?.status);
                const severity = meta.severity;
                const locked = model.disabled;
                const tier = scoreTierMeta(model.compositeScore, evaluating);
                const scoreMissing = model.compositeScore == null || !Number.isFinite(Number(model.compositeScore));
                const scoreText = scoreMissing ? "—" : Math.round(model.compositeScore);
                // 繁忙度恢复为卡片左侧竖线。
                const busyMeta = busynessBadgeMeta(model.busyness);
                const lineTone = busyMeta?.tone || (severity === "error" ? "red" : severity ? "amber" : null);
                // 排序值默认取 100 减综合评分，可手动覆盖。
                const sortDefault = model.compositeScore == null ? "" : String(Math.max(0, Math.round(100 - model.compositeScore)));
                const sortValueInput = settings?.modelSortValues?.[model.id] ?? "";
                const leaf = modelLeafText(model.id);
                const latency = assessment?.latencyMs;
                const reason = assessment?.errorCategory;
                const healthy = String(assessment?.status || "").toLowerCase() === "pass";
                // 完整原因收进 tooltip，胶囊只保留短状态，避免撑破卡片。
                const statusTitle = reason
                  ? translateTemplate("Probe status: {status}; reason: {reason}", { status: meta.label, reason })
                  : `${meta.label}${latency != null ? ` · ${latency} ms` : ""}`;
                // authorized（在组合中）用蓝色三角 + 蓝边 + 渐变底；checked 非 authorized 用绿边 + Watermark。
                const isAuthorizedCard = Boolean(model.authorized);
                const isCheckedOnly = checked && !isAuthorizedCard;
                return (
                  <div
                    key={model.id}
                    data-probe-model={model.id}
                    data-probe-severity={severity || undefined}
                    data-probe-selected={checked || undefined}
                    {...selectionCardProps({
                      selected: checked,
                      disabled: locked,
                      label: `${translate("Select")} ${leaf}`,
                      onToggle: () => setSelectedModels((current) => (checked
                        ? current.filter((id) => id !== model.id)
                        : [...new Set([...current, model.id])])),
                    })}
                    style={isAuthorizedCard ? SELECTED_CARD_STYLE : undefined}
                    className={`relative isolate flex h-full min-h-[76px] min-w-0 cursor-pointer flex-col rounded-lg border bg-surface p-3 shadow-sm transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40 ${locked ? "cursor-not-allowed border-border opacity-70" : isAuthorizedCard ? `overflow-hidden ${SELECTED_CARD_CLASS}` : evaluating ? "border-brand-500/50" : isCheckedOnly ? "border-emerald-500 bg-emerald-50/40 dark:bg-emerald-500/5" : "border-border hover:border-slate-300 dark:hover:border-slate-600"}`}
                    title={locked ? translate("Manually disabled or not routable; the probe cannot run") : model.id}
                  >
                    {/* 大字水印：仅 checked 且非 authorized 时显示，与蓝色三角互斥 */}
                    {isCheckedOnly ? <SelectionWatermark selected /> : null}
                    {/* 蓝色三角角标：仅 authorized（在组合中）时显示 */}
                    <SelectionBadge selected={isAuthorizedCard} />
                    <BusyLine tone={lineTone} title={busyMeta ? busynessTooltip(model.busyness) : statusTitle} />
                    <span className="relative z-10 flex min-w-0 items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-sm font-semibold text-text-main" title={model.id}>{leaf}</span>
                      {evaluating ? <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-brand-500"><span className="size-1.5 animate-pulse rounded-full bg-brand-500" />{translate("Evaluating")}</span> : null}
                      <span className="shrink-0 text-right">
                        <ProbeStatus
                          healthy={healthy}
                          latency={latency}
                          statusTitle={statusTitle}
                          assessment={assessment}
                          meta={meta}
                          severity={severity}
                        />
                      </span>
                    </span>
                    <span className="relative z-10 mt-2 flex items-center gap-2">
                      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          data-probe-score
                          title={translate("Composite score; click to edit composite, vision and audio")}
                          aria-label={`${translate(tier.label)}: ${scoreMissing ? translate("No score") : scoreText}`}
                          className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium tabular-nums hover:ring-1 hover:ring-brand-500/40 ${tier.className}`}
                          onClick={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            openScoreEditor(model.id, model.provider);
                          }}
                        >
                          <span aria-hidden="true">{tier.marker}</span>{scoreText}
                        </button>
                        <span
                          className="flex min-w-0 items-center gap-0.5 text-[11px] text-text-muted"
                          title={translate("Sort value (ascending; smaller numbers rank first); defaults to 100 minus the composite score")}
                          onClick={(event) => event.stopPropagation()}
                        >
                          <span className="shrink-0">{translate("Sort")}</span>
                          <span aria-hidden="true">#</span>
                          <input
                            type="number"
                            min="0"
                            step="1"
                            aria-label={translate("Sort value")}
                            placeholder={sortDefault}
                            value={sortValueInput}
                            disabled={model.notRoutable}
                            onClick={(event) => event.stopPropagation()}
                            onChange={(event) => {
                              event.stopPropagation();
                              updateModelSortValue(model.id, event.target.value);
                            }}
                            className="h-4 w-7 min-w-0 border-0 bg-transparent p-0 font-mono text-[11px] tabular-nums text-text-muted placeholder:text-text-muted/60 focus:outline-none focus:ring-0 disabled:opacity-50"
                          />
                        </span>
                      </span>
                      {model.notRoutable ? null : (
                        <button
                          type="button"
                          data-probe-disable
                          className="shrink-0 px-1.5 py-0.5 text-[11px] text-text-muted transition hover:text-text-main"
                          onClick={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            toggleModelDisabled(model);
                          }}
                        >
                          {model.disabled ? translate("Enable") : translate("Disable")}
                        </button>
                      )}
                    </span>
                  </div>
                );
              }}
            />
          </div>
        </CollapsibleCard>
      ) : null}

      {/* 页签 ②：适配器默认模型 */}
      {view.tab === "adapters" ? (
        <AdapterDefaultsPanel
          capability={view.sub === "audio" ? "audioInput" : "vision"}
          models={modelOptions}
          selected={adapterModels(view.sub === "audio" ? "audioInput" : "vision")}
          onChange={(models) => setAdapterModels(view.sub === "audio" ? "audioInput" : "vision", models)}
          onEditScore={openScoreEditor}
          scoreFor={capabilityScoresFor}
          shieldedProviderSet={shieldedProviderSet}
          latestReachability={latestReachability}
          providerQuotaTotal={providerQuotaTotal}
        />
      ) : null}

      {/* 页签 ③：按分数生成组合 */}
      {view.tab === "combos" ? (
        <CollapsibleCard
          title={translate("Generate Combos by Score")}
          icon="auto_awesome"
          description={translate("Two tiers by composite score: Quick 70–79 and Advanced 80+; Auto accepts both. Models below 70 never enter a combo. Preview never writes until you create or update.")}
        >
          <div className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={translate("Score dimension")} hint={translate("Only the composite score is used. Image and audio defaults are configured in Adapter Default Models below.")}>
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
                  {translate("This combo is marked as a media combo (image/audio/video or another non-text kind), so Model Tools cannot overwrite it. Choose a text/general combo.")}
                </div>
              ) : (
                <div className="rounded-xl border border-brand-500/20 bg-brand-500/5 px-3 py-2 text-[11px] leading-5 text-brand-700 dark:text-brand-300">
                  {translate("Will update")}: <span className="font-medium">{targetCombo.name}</span> · {targetCombo.models?.length || 0} {translate("models")}
                </div>
              )
            ) : null}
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
                    const providerNum = Number(nextProvider);
                    const totalNum = Number(comboMaxTotal);
                    if (Number.isFinite(providerNum) && providerNum > 0 && (!Number.isFinite(totalNum) || totalNum < providerNum)) {
                      setComboMaxTotal(String(providerNum));
                      updateSetting("comboMaxTotalModels", providerNum);
                    }
                    setComboMaxPerProvider(nextProvider);
                    // 同步写入设置草稿，保存后刷新仍保留，避免每次预览只在本次请求生效。
                    if (Number.isFinite(providerNum) && providerNum >= 0) updateSetting("comboMaxModelsPerProvider", providerNum);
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
                    const nextTotal = event.target.value;
                    setComboMaxTotal(nextTotal);
                    // 同步写入设置草稿，保存后刷新仍保留。
                    const totalNum = Number(nextTotal);
                    if (Number.isFinite(totalNum) && totalNum >= 0) updateSetting("comboMaxTotalModels", totalNum);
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
                <option value="catalog">{translate("All routable models")}</option>
                <option value="authorized">{translate("Members of authorized combos")}</option>
                <option value="selected">{translate("Manually selected models")}</option>
              </select>
            </Field>
            {workbenchSource === "selected" ? (
              <ModelPicker
                onEditScore={openScoreEditor}
                models={modelOptions}
                latestReachability={latestReachability}
                selected={workbenchModels}
                maxPerProvider={comboProviderLimit}
                onChange={(next) => {
                  setWorkbenchModels(next);
                  clearPreview();
                }}
              />
            ) : workbenchSource === "catalog" ? (
              <div className="rounded-xl border border-border-subtle bg-surface-2/40 px-3 py-2.5 text-[11px] leading-5 text-text-muted">
                {translateTemplate("Uses all {count} routable models from connected providers; shielded providers are excluded.", { count: catalogCandidateCount })}
              </div>
            ) : authorizedComboNames.length ? (
              <div className="rounded-xl border border-border-subtle bg-surface-2/40 px-3 py-2.5 text-[11px] leading-5 text-text-muted">
                {translate("Uses the most recently saved")} {authorizedComboNames.length} {translate("authorized combos")}: {authorizedComboNames.join(", ")}
              </div>
            ) : (
              <div className="rounded-xl border border-amber-500/20 bg-amber-500/5 px-3 py-2.5 text-[11px] leading-5 text-amber-700 dark:text-amber-400">
                {translate("No combo is authorized yet. Grant access in Basic settings.")}
              </div>
            )}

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
                {preview.nameError ? <div className="rounded-lg bg-red-500/10 px-2.5 py-2 text-red-600">{preview.nameError}</div> : null}
                <div className="flex flex-wrap items-center gap-2 text-text-muted">
                  <Badge tone={preview.models?.length ? "green" : "red"}>{preview.models?.length || 0} {translate("selected models")}</Badge>
                  {preview.selectionPolicy ? <Badge tone="brand">{preview.selectionPolicy.providerCount} {translate("providers")}</Badge> : null}
                  {preview.selectionPolicy ? <Badge tone="amber">{translate("Decision cost")} {translate({ low: "Low cost", medium: "Medium cost", high: "High cost" }[preview.selectionPolicy.decisionCostLevel]) || translate("Unknown")}</Badge> : null}
                  <button type="button" className="ml-auto text-[11px] text-brand-500 hover:underline" onClick={() => setActiveView("logs", "generation")}>
                    {translate("View logs")}
                  </button>
                </div>
                {preview.selectionPolicy?.note ? (
                  <div className="rounded-lg bg-brand-500/10 px-2.5 py-2 text-[11px] leading-5 text-brand-700 dark:text-brand-300">
                    {translate(preview.selectionPolicy.note)}
                  </div>
                ) : null}
                <p className="text-[10px] leading-4 text-text-muted">{translate("Click a column header to sort candidates; score ties keep their original order. Generated combos always follow sort value from high to low.")}</p>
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
                <p className="text-[10px] leading-4 text-text-muted">{translateTemplate("Each provider allows at most {limit} models in this list; select all keeps extra models unselected.", { limit: comboProviderLimit })}</p>
                <p className="text-[10px] leading-4 text-text-muted">{translate("Provider groups are ordered by quota total from the quota tracker; models inside keep the selected sort.")}</p>
                <GroupedModelGrid
                  items={previewReasonsSorted.map((reason) => ({
                    ...reason,
                    provider: reason.provider || String(reason.model || "").split("/")[0] || "—",
                  }))}
                  emptyText={translate("No models match the current tier; adjust the tier or candidate scope.")}
                  sortGroups={sortPreviewGroups}
                  dndEnabled={Boolean(previewReasonsSorted.length)}
                  onReorderGroup={({ fromIndex, toIndex }) => {
                    // 组间拖拽：只改本地 previewProviderOrder state，不 PATCH settings（临时草稿态）。
                    const allProviders = orderedProviderKeys(previewReasonsSorted.map((r) => ({ id: r.model, provider: r.provider || String(r.model).split("/")[0] })), { ...(settings?.providerOrder || {}), ...previewProviderOrder });
                    if (fromIndex < 0 || fromIndex >= allProviders.length || toIndex < 0 || toIndex >= allProviders.length) return;
                    const moved = arrayMove(allProviders, fromIndex, toIndex);
                    const nextMap = { ...previewProviderOrder };
                    moved.forEach((provider, idx) => { nextMap[provider] = idx * 10; });
                    setPreviewProviderOrder(nextMap);
                  }}
                  onReorderItems={({ provider, fromIndex, toIndex }) => {
                    // 组内拖拽：只改本地 previewSortValues state，不 PATCH settings（临时草稿态）。
                    const providerItems = previewReasonsSorted.filter((r) => (r.provider || String(r.model).split("/")[0]) === provider);
                    if (fromIndex < 0 || fromIndex >= providerItems.length || toIndex < 0 || toIndex >= providerItems.length) return;
                    const moved = arrayMove(providerItems, fromIndex, toIndex);
                    const nextMap = { ...previewSortValues };
                    moved.forEach((reason, idx) => { nextMap[reason.model] = idx * 10; });
                    setPreviewSortValues(nextMap);
                  }}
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
                      <span className="rounded-md border border-slate-200 bg-slate-100 px-1.5 py-0.5 tabular-nums text-[11px] text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300" title={translate("Provider quota total from the quota tracker")}>
                        {translate("Quota")} {total.toLocaleString()}
                      </span>
                    ) : null;
                  }}
                  renderItem={(reason) => {
                    const selected = reason.selected !== false && preview.models?.includes(reason.model);
                    const leaf = reason.leafName || String(reason.model).split("/").slice(1).join("/") || reason.model;
                    const capabilityScore = reason.score ?? DEFAULT_SORT_VALUE;
                    const sortValue = Math.round(resolveSortValue(reason));
                    const busyMeta = busynessBadgeMeta(reason.busyness);
                    return (
                      <div
                        key={reason.model}
                        data-preview-model={reason.model}
                        data-preview-selected={selected || undefined}
                        {...selectionCardProps({
                          selected,
                          label: `${translate("Select")} ${leaf}`,
                          onToggle: () => togglePreviewModel(reason.model),
                        })}
                        style={selected ? SELECTED_CARD_STYLE : undefined}
                        className={`relative isolate flex h-full min-h-[108px] flex-col rounded-lg border bg-surface p-3 text-text-main transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40 ${selected ? `overflow-hidden ${SELECTED_CARD_CLASS}` : "border-border hover:border-slate-300 dark:hover:border-slate-600"}`}
                      >
                        <SelectionBadge selected={selected} />
                        <BusyLine tone={busyMeta?.tone} title={busyMeta ? busynessTooltip(reason.busyness) : ""} />
                        <div className="relative z-10 flex min-w-0 items-center gap-2 pr-6">
                          <span className="flex shrink-0 items-center gap-0.5 font-mono text-xs text-text-muted">
                            <span aria-hidden="true">#</span>
                            <input
                              type="number"
                              min="0"
                              step="1"
                              aria-label={translate("Sort value")}
                              title={translate("Sort value (ascending; smaller numbers rank first; ties keep the original order)")}
                              value={previewSortValues[reason.model] ?? sortValue}
                              onClick={(event) => event.stopPropagation()}
                              onChange={(event) => {
                                event.stopPropagation();
                                const raw = event.target.value;
                                setPreviewSortValues((current) => {
                                  const next = { ...current };
                                  if (raw === "") delete next[reason.model];
                                  else next[reason.model] = raw;
                                  return next;
                                });
                              }}
                              className="h-5 w-8 rounded border-0 bg-transparent p-0 font-mono text-xs tabular-nums text-text-muted focus:outline-none focus:ring-0"
                            />
                          </span>
                          <span className="min-w-0 flex-1 truncate text-sm font-semibold" title={reason.model}>{leaf}</span>
                          <span className="shrink-0 rounded-md border border-slate-200 bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                            {translate("Score")} {Math.round(capabilityScore)}
                          </span>
                          {reason.rateLimited ? <span className={`${STATUS_PILL_CLASS} border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-400`}>{translate("Rate limited")}</span> : null}
                          {reason.unscored ? <span className={`${STATUS_PILL_CLASS} border-border bg-surface-2 text-text-muted`}>{translate("No score")}</span> : null}
                        </div>
                        {reason.skills?.length ? (
                          <div className="relative z-10 mt-2 flex min-h-5 flex-wrap items-center gap-1">
                            {reason.skills.map((skill) => {
                              const verified = skill.level === "verified" || skill.level === "assessment";
                              return (
                                <span key={`${skill.capability}-${skill.level}`} className={`inline-flex h-5 items-center gap-0.5 rounded px-1.5 text-[11px] ${verified ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400" : "border border-slate-200 bg-transparent text-slate-500 dark:border-slate-700 dark:text-slate-400"}`}>
                                  <span aria-hidden="true">{verified ? "●" : "○"}</span>
                                  {translate({ text: "Text", code: "Code", tool: "Tool calls", structured: "Structured", vision: "Vision", audio: "Audio", pdf: "PDF", video: "Video" }[skill.capability]) || skill.capability}
                                </span>
                              );
                            })}
                          </div>
                        ) : <div className="min-h-5" />}
                        {reason.selectionReason ? (
                          <div className="relative z-10 mt-1 flex min-w-0 items-center gap-1 text-[11px] text-text-muted" title={reason.selectionReason}>
                            <span aria-hidden="true" className="shrink-0 text-text-subtle">ⓘ</span>
                            <span className="truncate">{reason.selectionReason}</span>
                          </div>
                        ) : null}
                      </div>
                    );
                  }}
                />
                {preview.excluded?.length ? (
                  <details className="rounded-xl border border-border-subtle bg-surface-2/40 px-3 py-2 text-[10px] leading-4 text-text-muted">
                    <summary className="cursor-pointer font-medium text-text-main">
                      {translateTemplate("Excluded {count} candidates", { count: preview.excluded.length })}
                    </summary>
                    <ul className="mt-1 space-y-0.5">
                      {preview.excluded.map((entry) => (
                        <li key={`${entry.model}-${entry.reason}`} className="break-all">
                          <span className="font-mono">{entry.model}</span>
                          {" · "}
                          {translate(EXCLUSION_REASON_LABELS[entry.reason] || "Unknown")}
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : null}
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
                {translate("Preview is generated after choosing a tier. It never writes to the database until you click \"Create\".")}
              </div>
            )}
          </div>
        </CollapsibleCard>
      ) : null}

      {/* 页签 ④：日志 */}
      {view.tab === "logs" && view.sub === "reachability" ? (
        <ReachabilityLogsPanel
          runs={runs}
          busynessByModel={busynessByModel}
          statusFilter={logStatusFilter}
          onStatusFilter={setLogStatusFilter}
          openRunId={logRunId}
          detail={logDetail}
          detailLoading={logDetailLoading}
          onOpen={openLogDetail}
          onResume={resumeEvaluationRun}
          onPause={pauseEvaluationTask}
          onCancel={cancelEvaluationTask}
          onDelete={deleteRun}
          onClear={() => clearRuns("evaluation")}
          busy={busy}
        />
      ) : null}

      {view.tab === "logs" && view.sub === "generation" ? (
        <ComboGenerationLogsPanel
          runs={generationRuns}
          busynessByModel={busynessByModel}
          tierFilter={logTierFilter}
          onTierFilter={setLogTierFilter}
          openRunId={logRunId}
          onOpen={(runId) => { setLogRunId(runId); setLogDetail(null); }}
          onDelete={deleteRun}
          onClear={() => clearRuns("generation")}
        />
      ) : null}

      {/* 评分编辑弹窗 */}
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

      {/* 未保存提示栏 */}
      {dirty ? (
        <div className="fixed inset-x-4 bottom-4 z-40 mx-auto flex max-w-xl items-center justify-between gap-3 rounded-2xl border border-border bg-surface/95 px-3 py-2.5 shadow-[0_12px_40px_rgba(0,0,0,0.18)] backdrop-blur-md lg:left-auto lg:right-8 lg:mx-0 lg:w-[520px]">
          <div className="flex min-w-0 items-center gap-2 text-xs">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-amber-500/10 text-amber-600">
              <span className="material-symbols-outlined text-[17px]">edit_note</span>
            </span>
            <div className="min-w-0">
              <div className="font-medium text-text-main">{translate("Unsaved changes")}</div>
              <div className="truncate text-[11px] text-text-muted">{translate("Changes take effect immediately after saving; unsaved content does not affect request routing.")}</div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button size="sm" variant="ghost" onClick={discardChanges} disabled={busy === "save"}>{translate("Revert")}</Button>
            <Button size="sm" icon="save" loading={busy === "save"} onClick={saveSettings}>{translate("Save changes")}</Button>
          </div>
        </div>
      ) : null}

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

// 适配器默认模型面板：候选来自内置基础评分表。
function AdapterDefaultsPanel({ capability, models, selected, onChange, onEditScore, scoreFor, shieldedProviderSet, latestReachability, providerQuotaTotal }) {
  const [query, setQuery] = useState("");
  const keyword = query.trim().toLowerCase();
  // 探针明确失败才算不可达。
  const isUnreachable = (modelId) => {
    const assessment = latestReachability.get(modelId);
    if (!assessment) return false;
    const status = String(assessment.status || "").toLowerCase();
    return status === "fail" || status === "failed" || status === "error" || status === "unsupported";
  };
  const candidates = useMemo(() => models
    .map((model) => ({
      id: model.id,
      provider: model.provider || "",
      score: scoreFor(model.id, model.provider || "")[capability === "audioInput" ? "audio" : "vision"],
      unreachable: isUnreachable(model.id),
      // 繁忙度信息：来自模型接口，用于在候选列表中提示经常限流的模型。
      busyness: model.busyness || null,
      // 最近探针状态：用于展示限流/超时等需要关注的信息。
      probeStatus: latestReachability.get(model.id)?.status || null,
      probeError: latestReachability.get(model.id)?.errorCategory || null,
    }))
    .filter((candidate) => !shieldedProviderSet.has(canonicalProviderId(String(candidate.provider))))
    .filter((candidate) => candidate.score != null && candidate.score >= 50)
    .sort((a, b) => b.score - a.score)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  , [models, capability, scoreFor, shieldedProviderSet, latestReachability]);
  const filtered = useMemo(() => candidates.filter((candidate) => !keyword
    || candidate.id.toLowerCase().includes(keyword)
    || providerDisplayName(candidate.provider).toLowerCase().includes(keyword)), [candidates, keyword]);
  // 供应商分组按配额总数排序：配额高的排前面，缺失配额的排后面。
  const sortGroups = ([left], [right]) => {
    const leftTotal = providerQuotaTotal?.(left);
    const rightTotal = providerQuotaTotal?.(right);
    if (leftTotal != null && rightTotal != null && leftTotal !== rightTotal) return rightTotal - leftTotal;
    if (leftTotal != null && rightTotal == null) return -1;
    if (leftTotal == null && rightTotal != null) return 1;
    return String(left).localeCompare(String(right));
  };
  // 已选模型到繁忙度的映射，供选中标签展示繁忙提示。
  const busynessById = useMemo(() => new Map(candidates.map((candidate) => [candidate.id, candidate.busyness])), [candidates]);
  const selectableIds = filtered.filter((candidate) => !candidate.unreachable).map((candidate) => candidate.id);
  const toggle = (modelId) => {
    onChange(selected.includes(modelId) ? selected.filter((id) => id !== modelId) : [...selected, modelId]);
  };
  const emptyText = translate("No built-in high-score candidates. Adjust scores or choose a model with a higher base score.");
  return (
    <CollapsibleCard
      title={translate(capability === "audioInput" ? "Audio adapter" : "Vision adapter")}
      icon="tune"
      description={translate("Configure default model pools for vision and audio adapters. Candidates come from the built-in base score table.")}
      action={<Badge tone="brand">{selected.length} {translate("defaults")}</Badge>}
    >
      <div className="mb-2 flex flex-col gap-2 sm:flex-row sm:items-center">
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={translate("Search candidate models")}
          aria-label={translate("Search candidate models")}
          className={`${inputClassName} h-8 text-xs sm:max-w-xs`}
        />
        <div className="flex items-center gap-2 text-[11px] sm:ml-auto">
          <button type="button" className="text-brand-500 hover:underline disabled:opacity-40" disabled={!selectableIds.length} onClick={() => onChange([...new Set([...selected, ...selectableIds])])}>
            {translate("Select all")}
          </button>
          <span className="text-border">|</span>
          <button type="button" className="text-text-muted hover:text-text-main disabled:opacity-40" disabled={!selected.length} onClick={() => onChange([])}>
            {translate("Deselect all")}
          </button>
        </div>
      </div>
      {selected.length ? (
        <div className="mb-2 flex flex-wrap gap-1">
          {selected.map((modelId) => {
            // 读取该模型的繁忙度，中高繁忙时在选中标签上提示。
            const busyness = busynessById.get(modelId) || null;
            const busyMeta = busynessBadgeMeta(busyness);
            return (
              <span key={modelId} title={busyMeta ? busynessTooltip(busyness) : modelId} className="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                {modelId}
                {busyMeta ? <span className="rounded bg-emerald-500/15 px-1 text-[9px]">{busyMeta.label}</span> : null}
                <button type="button" className="text-emerald-700/70 hover:text-emerald-700 dark:text-emerald-300/70 dark:hover:text-emerald-300" onClick={() => toggle(modelId)}>×</button>
              </span>
            );
          })}
        </div>
      ) : (
        <div className="mb-2 text-[11px] text-text-muted">{translate("No defaults yet; pick from the list below.")}</div>
      )}
      <GroupedModelGrid
        items={sortModelsByProviderAndSortValue(filtered, settings?.providerOrder || {}, settings?.modelSortValues || {})}
        emptyText={candidates.length ? translate("No candidates match this capability.") : emptyText}
        sortGroups={sortGroupsByProviderOrder}
        dndEnabled={Boolean(filtered.length)}
        onReorderGroup={({ fromIndex, toIndex }) => {
          const currentMap = settings?.providerOrder && typeof settings.providerOrder === "object" ? settings.providerOrder : {};
          const allProviders = orderedProviderKeys(filtered, currentMap);
          if (fromIndex < 0 || fromIndex >= allProviders.length || toIndex < 0 || toIndex >= allProviders.length) return;
          const moved = arrayMove(allProviders, fromIndex, toIndex);
          const nextMap = { ...currentMap };
          moved.forEach((provider, idx) => { nextMap[provider] = idx * 10; });
          updateProviderOrderBatch(nextMap);
        }}
        onReorderItems={({ provider, fromIndex, toIndex }) => {
          const currentMap = settings?.modelSortValues && typeof settings.modelSortValues === "object" ? settings.modelSortValues : {};
          const providerItems = filtered.filter((m) => (m.provider || String(m.id).split("/")[0]) === provider);
          if (fromIndex < 0 || fromIndex >= providerItems.length || toIndex < 0 || toIndex >= providerItems.length) return;
          const moved = arrayMove(providerItems, fromIndex, toIndex);
          const nextMap = { ...currentMap };
          moved.forEach((item, idx) => { nextMap[item.id] = idx * 10; });
          setBusy("sortValue");
          request("/api/model-tools", { method: "PATCH", body: JSON.stringify({ autoOptimizer: { modelSortValues: nextMap } }) })
            .then((payload) => {
              setSettings((current) => ({ ...current, modelSortValues: payload.settings.modelSortValues }));
              setSavedSettings((current) => ({ ...current, modelSortValues: payload.settings.modelSortValues }));
              notify("success", translate("Sort value saved"));
              return load({ silent: true });
            })
            .catch((error) => notify("error", error.message, translate("Save failed")))
            .finally(() => setBusy(""));
        }}
        renderGroupHeader={(provider) => {
          const total = providerQuotaTotal?.(provider);
          return total != null ? (
            <span className="rounded-md border border-slate-200 bg-slate-100 px-1.5 py-0.5 tabular-nums text-[11px] text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300" title={translate("Provider quota total from the quota tracker")}>
              {translate("Quota")} {total.toLocaleString()}
            </span>
          ) : null;
        }}
        renderItem={(candidate) => {
          const checked = selected.includes(candidate.id);
          const leaf = candidate.id.split("/").slice(1).join("/") || candidate.id;
          // 繁忙度左侧竖线。
          const busyMeta = busynessBadgeMeta(candidate.busyness);
          const rateLimited = Boolean(candidate.busyness?.cooling) || String(candidate.probeStatus || "").toLowerCase() === "rate_limited";
          return (
            <div
              key={candidate.id}
              data-adapter-model={candidate.id}
              data-adapter-disabled={candidate.unreachable || undefined}
              data-adapter-selected={checked || undefined}
              {...selectionCardProps({
                selected: checked,
                disabled: candidate.unreachable,
                label: `${translate("Select")} ${leaf}`,
                onToggle: () => toggle(candidate.id),
              })}
              style={checked && !candidate.unreachable ? SELECTED_CARD_STYLE : undefined}
              className={`relative isolate flex h-full min-h-[72px] flex-col justify-center rounded-lg border px-3 py-2 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40 ${candidate.unreachable ? "cursor-not-allowed border-dashed border-border bg-surface-2/40 opacity-70" : "cursor-pointer " + (checked ? `overflow-hidden ${SELECTED_CARD_CLASS}` : "border-border bg-surface hover:border-slate-300 dark:hover:border-slate-600")}`}
            >
              <SelectionBadge selected={checked && !candidate.unreachable} />
              <BusyLine tone={busyMeta?.tone || (candidate.unreachable ? "red" : null)} title={busyMeta ? busynessTooltip(candidate.busyness) : candidate.probeError || ""} />
              <span className="relative z-10 flex min-w-0 items-center gap-1.5 pr-6">
                <span className={`min-w-0 truncate text-sm font-semibold ${candidate.unreachable ? "text-text-muted line-through" : "text-text-main"}`} title={candidate.unreachable ? translate("Probe confirmed unreachable; greyed out and not selectable") : candidate.id}>{leaf}</span>
                {candidate.unreachable ? (
                  <span className={`${STATUS_PILL_CLASS} border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-400`}>{translate("Unreachable")}</span>
                ) : rateLimited ? (
                  <span className={`${STATUS_PILL_CLASS} border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-400`}>{translate("Rate limited")}</span>
                ) : null}
              </span>
              <span className="relative z-10 mt-1.5 flex min-w-0 items-center gap-1.5">
                <ScoreBadge score={candidate.score} onEdit={() => onEditScore(candidate.id, candidate.provider)} />
                <span className={`min-w-0 truncate font-mono text-[11px] ${candidate.unreachable ? "text-text-muted/80" : "text-text-muted"}`} title={candidate.id}>{candidate.id}</span>
              </span>
            </div>
          );
        }}
      />
    </CollapsibleCard>
  );
}

// 可达性测试日志。
function ReachabilityLogsPanel({ runs, busynessByModel = null, statusFilter, onStatusFilter, openRunId, detail, detailLoading, onOpen, onResume, onPause, onCancel, onDelete, onClear, busy }) {
  // 状态过滤同时区分继续的 paused 与取消的 interrupted。
  const filtered = useMemo(() => runs.filter((run) => {
    if (!statusFilter) return true;
    if (statusFilter === "paused") return isPausedRun(run);
    if (statusFilter === "interrupted") return run.status === "interrupted" && !isPausedRun(run);
    return run.status === statusFilter;
  }), [runs, statusFilter]);
  const statuses = [
    { value: "", label: "All statuses" },
    { value: "running", label: "Running" },
    { value: "completed", label: "Completed" },
    { value: "failed", label: "Failed" },
    { value: "interrupted", label: "Interrupted" },
    { value: "paused", label: "Paused" },
  ];
  return (
    <CollapsibleCard
      title={translate("Reachability Logs")}
      icon="fact_check"
      description={translate("Capability probe runs with per-model results, status and latency.")}
      action={runs.length ? <Button size="sm" variant="outline" icon="delete_sweep" onClick={onClear}>{translate("Clear logs")}</Button> : null}
    >
      <div className="mb-3 flex flex-wrap items-center gap-2 text-[11px]">
        <label className="flex items-center gap-1.5 text-text-muted">
          {translate("Filter by status")}
          <select className="h-8 rounded-lg border border-border bg-surface px-2 text-xs text-text-main" value={statusFilter} onChange={(event) => onStatusFilter(event.target.value)}>
            {statuses.map((item) => <option key={item.value} value={item.value}>{translate(item.label)}</option>)}
          </select>
        </label>
        <span className="text-text-muted">{translate("Retention")}: 50</span>
      </div>
      {!filtered.length ? (
        <div className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-xs text-text-muted">{translate("No reachability logs yet")}</div>
      ) : (
        <ul className="space-y-2">
          {filtered.map((run) => {
            const task = evaluationTaskFromRun(run);
            const pausedRun = isPausedRun(run);
            const status = pausedRun ? { label: "Paused", tone: "amber" } : (RUN_STATUS[run.status] || { label: run.status, tone: "neutral" });
            const trigger = run.stats?.mode === "all" ? "Probe all models" : "Evaluate selected models";
            const open = openRunId === run.id;
            return (
              <li key={run.id} className="rounded-xl border border-border-subtle bg-surface-2/30 p-3 text-[11px]">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={status.tone} dot>{translate(status.label)}</Badge>
                  <span className="font-medium text-text-main">{translate(trigger)}</span>
                  <span className="tabular-nums text-text-muted">{task.done}/{task.total}</span>
                  {task.failed ? <span className="text-red-500">{translate("Failed")} {task.failed}</span> : null}
                  <span className="tabular-nums text-text-muted">{formatTime(run.startedAt)}</span>
                  <span className="text-text-muted">{translate("Duration")} {formatDuration(run.startedAt, run.finishedAt)}</span>
                  <div className="ml-auto flex items-center gap-2">
                    <button type="button" className="text-brand-500 hover:underline" onClick={() => (open ? onOpen("") : onOpen(run.id))}>
                      {open ? translate("Hide details") : translate("Run details")}
                    </button>
                    {run.status === "running" ? <button type="button" className="text-text-main hover:underline" onClick={() => onPause(run)}>{translate("Pause")}</button> : null}
                    {run.status === "running" ? <button type="button" className="text-text-muted hover:text-text-main" onClick={() => onCancel(run)}>{translate("Cancel")}</button> : null}
                    {isResumableRun(run) ? (
                      <button type="button" className="text-brand-500 hover:underline disabled:opacity-40" disabled={Boolean(busy)} onClick={() => onResume(run)}>{translate("Continue unfinished models")}</button>
                    ) : null}
                    <button type="button" className="text-text-muted hover:text-red-500" onClick={() => onDelete(run.id)}>{translate("Delete log")}</button>
                  </div>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-3 text-[10px] text-text-muted">
                  <span>{translate("Run ID:")} {run.id}</span>
                  <button
                    type="button"
                    className="text-brand-500 hover:underline"
                    onClick={() => {
                      if (navigator?.clipboard?.writeText) navigator.clipboard.writeText(run.id).catch(() => {});
                    }}
                  >
                    {translate("Copy run ID")}
                  </button>
                  {run.stats?.stoppedReason ? <span className="text-amber-600">{run.stats.stoppedReason}</span> : null}
                </div>
                {open ? (
                  <div className="mt-2 space-y-1">
                    {detailLoading ? <div className="text-text-muted">{translate("Loading optimizer status…")}</div> : null}
                    {!detailLoading && Array.isArray(detail) && detail.length ? detail.map((assessment) => {
                      const meta = probeStatusMeta(assessment.status);
                      // 繁忙度徽标：展示该模型当前/近期繁忙状态。
                      const busyness = busynessByModel?.get(assessment.model) || null;
                      const busyMeta = busynessBadgeMeta(busyness);
                      return (
                        <div key={`${assessment.model}-${assessment.capability}-${assessment.assessedAt}`} className="flex flex-wrap items-center gap-2 rounded-lg border border-border-subtle bg-surface px-2 py-1">
                          <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-text-main" title={assessment.model}>{assessment.model}</span>
                          {busyMeta ? <span className="shrink-0" title={busynessTooltip(busyness)}><Badge tone={busyMeta.tone}>{busyMeta.label}</Badge></span> : null}
                          <span className="text-[10px] text-text-muted">{assessment.capability}</span>
                          <span className={`text-[10px] font-medium ${meta.tone}`}>{meta.emoji} {meta.label}</span>
                          <span className="tabular-nums text-[10px] text-text-muted">{assessment.latencyMs ?? "—"} ms</span>
                          {assessment.errorCategory ? <span className="text-[10px] text-red-500">{assessment.errorCategory}</span> : null}
                        </div>
                      );
                    }) : null}
                    {!detailLoading && (!Array.isArray(detail) || !detail.length) ? <div className="text-text-muted">{translate("No reachability logs yet")}</div> : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </CollapsibleCard>
  );
}

// 组合生成日志。
function ComboGenerationLogsPanel({ runs, busynessByModel = null, tierFilter, onTierFilter, openRunId, onOpen, onDelete, onClear }) {
  const filtered = useMemo(() => runs.filter((run) => !tierFilter || run.stats?.tier === tierFilter), [runs, tierFilter]);
  const outcomeLabel = (outcome) => ({
    preview: "Preview",
    created: "Combo created",
    updated: "Combo updated",
    failed: "Failed",
  }[outcome] || outcome);
  return (
    <CollapsibleCard
      title={translate("Combo Generation Logs")}
      icon="auto_awesome"
      description={translate("Generate combo decision logs for tier filtering, shielded providers, exclusions and final members.")}
      action={runs.length ? <Button size="sm" variant="outline" icon="delete_sweep" onClick={onClear}>{translate("Clear logs")}</Button> : null}
    >
      <div className="mb-3 flex flex-wrap items-center gap-2 text-[11px]">
        <label className="flex items-center gap-1.5 text-text-muted">
          {translate("Filter by tier")}
          <select className="h-8 rounded-lg border border-border bg-surface px-2 text-xs text-text-main" value={tierFilter} onChange={(event) => onTierFilter(event.target.value)}>
            <option value="">{translate("All tiers")}</option>
            <option value="fast">{translate("Quick tier (70–79)")}</option>
            <option value="advanced">{translate("Advanced tier (80+)")}</option>
            <option value="auto">{translate("Auto tier (70+)")}</option>
          </select>
        </label>
        <span className="text-text-muted">{translate("Retention")}: 50</span>
      </div>
      {!filtered.length ? (
        <div className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-xs text-text-muted">{translate("No generation logs yet. Generate a preview in Generate Combos by Score.")}</div>
      ) : (
        <ul className="space-y-2">
          {filtered.map((run) => {
            const stats = run.stats && typeof run.stats === "object" ? run.stats : {};
            const status = RUN_STATUS[run.status] || { label: run.status, tone: "neutral" };
            const open = openRunId === run.id;
            const tierLabel = { fast: "Quick tier (70–79)", advanced: "Advanced tier (80+)", auto: "Auto tier (70+)" }[stats.tier] || stats.tier || "—";
            return (
              <li key={run.id} className="rounded-xl border border-border-subtle bg-surface-2/30 p-3 text-[11px]">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={status.tone} dot>{translate(status.label)}</Badge>
                  <span className="font-medium text-text-main">{translate("Tier")}: {translate(tierLabel)}</span>
                  <span className="text-text-muted">{translate("Generated at")} {formatTime(run.startedAt)}</span>
                  <div className="ml-auto flex items-center gap-2">
                    <button type="button" className="text-brand-500 hover:underline" onClick={() => onOpen(open ? "" : run.id)}>
                      {open ? translate("Hide details") : translate("Run details")}
                    </button>
                    <button type="button" className="text-text-muted hover:text-red-500" onClick={() => onDelete(run.id)}>{translate("Delete log")}</button>
                  </div>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-3 text-[10px] text-text-muted">
                  <span>{stats.candidateCount ?? 0} {translate("models")}</span>
                  <span>{translate("Excluded models")}: {Array.isArray(stats.excluded) ? stats.excluded.length : 0}</span>
                  <span>{translate("Final models")}: {Array.isArray(stats.selectedModels) ? stats.selectedModels.length : 0}</span>
                  <span>{translate("Run ID:")} {run.id}</span>
                  <button
                    type="button"
                    className="text-brand-500 hover:underline"
                    onClick={() => {
                      if (navigator?.clipboard?.writeText) navigator.clipboard.writeText(run.id).catch(() => {});
                    }}
                  >
                    {translate("Copy run ID")}
                  </button>
                </div>
                {open ? (
                  <div className="mt-2 space-y-1 text-[10px]">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone={stats.outcome?.status === "failed" ? "red" : "green"}>{translate(outcomeLabel(stats.outcome?.status || (run.status === "failed" ? "failed" : "preview")))}</Badge>
                      {stats.name ? <span className="text-text-muted">{stats.name}</span> : null}
                    </div>
                    {Array.isArray(stats.selectedModels) && stats.selectedModels.length ? (
                      <div className="flex flex-wrap items-center gap-1.5 break-all text-text-main">
                        <span>{translate("Final models")}:</span>
                        {stats.selectedModels.map((modelId) => {
                          // 读取该模型当前繁忙度，仅对中高繁忙展示徽标。
                          const busyness = busynessByModel?.get(modelId) || null;
                          const busyMeta = busynessBadgeMeta(busyness);
                          return (
                            <span key={modelId} className="inline-flex items-center gap-1">
                              <span title={busyMeta ? busynessTooltip(busyness) : modelId}>{modelId}</span>
                              {busyMeta ? <Badge tone={busyMeta.tone}>{busyMeta.label}</Badge> : null}
                            </span>
                          );
                        })}
                      </div>
                    ) : null}
                    {Array.isArray(stats.excluded) && stats.excluded.length ? (
                      <div className="break-all text-text-muted">
                        {translate("Excluded models")}: {stats.excluded.map((item) => `${item.model} (${item.reason})`).join(", ")}
                      </div>
                    ) : null}
                    {run.error ? <div className="text-red-500">{run.error}</div> : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </CollapsibleCard>
  );
}
