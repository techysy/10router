"use client";

// 统一翻译函数（模型工具命名空间）。
import { translate, translateTemplate } from "./modelToolsI18n";
// 供应商展示名解析：注册表 + 自定义兼容节点名。
import { providerDisplayName } from "@/lib/optimizer/providerDisplayName.js";
// 模型身份拆分：去掉供应商前缀取展示名。
import { splitModelId } from "@/lib/optimizer/modelIdentity";

// 展示用模型名：去掉供应商前缀，保留模型原大小写。
export function modelLeafText(modelId) {
  // 取模型名部分，缺失时回退完整 ID。
  return splitModelId(modelId).name || String(modelId || "");
}

// 当前探针展示文案：供应商友好名 + 模型名，避免只显示截断后的完整 ID。
export function currentProbeLabel(task) {
  // 读取当前模型 ID。
  const model = String(task?.currentModel || "");
  // 没有模型时返回空串。
  if (!model) return "";
  // 读取供应商 ID，缺失时从模型 ID 前缀取。
  const provider = String(task?.currentProvider || splitModelId(model).provider || "");
  // 取模型短名。
  const leaf = modelLeafText(model);
  // 解析供应商友好名。
  const name = provider ? providerDisplayName(provider) : "";
  // 有友好名且不等于完整模型 ID 时拼接展示。
  return name && name !== model ? `${name} · ${leaf}` : leaf;
}

// 稳定的空数组引用。
export const EMPTY_ARRAY = [];

// 运行状态对应的颜色和文案。
export const RUN_STATUS = {
  running: { label: "Running", tone: "amber" },
  completed: { label: "Completed", tone: "green" },
  failed: { label: "Failed", tone: "red" },
  pending: { label: "Pending", tone: "neutral" },
  interrupted: { label: "Interrupted", tone: "red" },
};

// 判断运行是否由用户暂停：status=interrupted 且 statusReason=paused。
export function isPausedRun(run) {
  // 仅中断且原因为 paused 时视为暂停。
  return run?.status === "interrupted" && run?.stats?.statusReason === "paused";
}

// 判断运行是否可以继续未完成模型：仅中断或失败且仍有待测模型、且未被其它运行接管。
// 完成态即使因限流跳过留下 pending（stoppedReason 非空），也不提供常驻恢复入口，
// 这类跳过应由「测试不可达模型」或重新「探测全部」处理，避免按钮永远存在。
export function isResumableRun(run) {
  // 运行中/完成/等待中均不可恢复。
  if (!run || run.status === "running" || run.status === "completed" || run.status === "pending") return false;
  // 已被新运行通过 resumedBy 接管，防止反复重跑同一批模型。
  if (run.stats?.resumedBy) return false;
  // 存在待测模型时才可恢复。
  return Array.isArray(run.stats?.pending) && run.stats.pending.length > 0;
}

// 组合生成排除原因：把后端的机器码翻成界面可读文案。
export const EXCLUSION_REASON_LABELS = {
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
export const STOPPED_REASON_LABELS = {
  run_budget_exceeded: "Overall time budget exceeded",
  rate_limit_circuit_open: "Too many rate limits; probe stopped",
  all_providers_cooling: "All providers are cooling down",
  aborted: "Cancelled",
  paused: "Paused",
};

// 把停止原因翻译成可读文案。
export function stoppedReasonLabel(reason) {
  // 没有原因返回空串。
  if (!reason) return "";
  // 已知原因查词典，未知原因原样返回。
  return translate(STOPPED_REASON_LABELS[reason] || reason);
}

// 可达性状态对应的图标、颜色和文案。
export function probeStatusMeta(status) {
  // 归一化状态值。
  const value = String(status || "unknown").toLowerCase();
  // 可达。
  if (value === "pass") return { emoji: "●", tone: "text-green-600", label: translate("Reachable"), severity: null };
  // 明确失败。
  if (value === "fail" || value === "failed") return { emoji: "✕", tone: "text-red-500", label: translate("Unavailable"), severity: "error" };
  // 限流。
  if (value === "rate_limited") return { emoji: "⚠", tone: "text-amber-600", label: translate("Rate limited"), severity: "warn" };
  // 超时。
  if (value === "timeout") return { emoji: "⏱", tone: "text-amber-600", label: translate("Timeout"), severity: "warn" };
  // 其它错误。
  if (value === "error" || value === "unsupported") return { emoji: "✕", tone: "text-red-500", label: translate("Error"), severity: "error" };
  // 尚未探测。
  if (value === "unknown") return { emoji: "○", tone: "text-text-muted", label: translate("Not probed yet"), severity: null };
  // 未知状态。
  return { emoji: "?", tone: "text-text-muted", label: translate("Unknown"), severity: null };
}

// 卡片选中态统一：蓝色边框（#3B82F6）+ 右上角三角角标，不再有整块背景色。
export const SELECTED_CARD_CLASS = "border-blue-500";

// 选中卡片底色 + 三角角标蓝色常量（Tailwind inline style 不支持渐变，用 CSS var + inline）。
export const CORNER_BLUE = "#3B82F6";

// 选中卡片底色：已移除渐变背景，只保留角标 + 蓝边（让 authorized 卡片不再有整块背景色）。
export const SELECTED_CARD_STYLE = undefined;

// 状态胶囊：20px 高、4px 圆角、12px 字、6px 内边距，不截断。
export const STATUS_PILL_CLASS = "inline-flex h-5 shrink-0 items-center gap-1 rounded-md border px-1.5 text-xs font-medium";

// 三处可选中卡片共用的键盘与 aria 语义。
export function selectionCardProps({ selected, disabled = false, onToggle, label }) {
  // 返回复选框语义属性与键盘处理。
  return {
    role: "checkbox",
    "aria-checked": selected,
    "aria-label": label,
    "aria-disabled": disabled || undefined,
    tabIndex: disabled ? -1 : 0,
    onClick: disabled ? undefined : onToggle,
    onKeyDown: disabled ? undefined : (event) => {
      // 仅响应空格与回车。
      if (event.key !== " " && event.key !== "Enter") return;
      // 阻止空格滚动页面。
      event.preventDefault();
      // 触发选中切换。
      onToggle();
    },
  };
}

// 繁忙度徽标：冷却中或高档繁忙用红色，中档用琥珀色，低档空闲用绿色。
export function busynessBadgeMeta(busyness) {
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
    // 拼接冷却剩余时间与统计。
    return translateTemplate("Cooling down, {remaining}", { remaining: remainingText }) + eventsHint;
  }
  // 非冷却状态展示限流统计。
  const ratio = Math.round((Number(busyness.cooldownRatio1h) || 0) * 100);
  // 返回限流统计说明。
  return translateTemplate("Busyness: {count1h} rate limits in 1h, {count24h} in 24h; cooldown ratio {ratio}%", {
    count1h: Number(busyness.count1h) || 0,
    count24h: Number(busyness.count24h) || 0,
    ratio,
  });
}

// 评分档位：高档 >=80、中档 70-79、低档 60-69、低于 60 警示。
// 恢复档位差异色——与可达性探针状态胶囊、繁忙度竖线构成三级视觉信号：
//   high   = emerald 绿（最值得信任）
//   mid    = sky 蓝（主力/性价比）
//   low    = slate 灰（上一代/基础）
//   below  = rose 红（谨慎使用）
const TIER_CLASS_HIGH = "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/40 dark:bg-emerald-500/10 dark:text-emerald-400";
const TIER_CLASS_MID = "border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-500/40 dark:bg-sky-500/10 dark:text-sky-400";
const TIER_CLASS_LOW = "border-slate-200 bg-slate-100 text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300";
const TIER_CLASS_BELOW = "border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-500/40 dark:bg-rose-500/10 dark:text-rose-400";
// 无分数/评估中保留中性灰，避免空态误读为某档位。
const TIER_CLASS_NEUTRAL = "border border-slate-200 bg-slate-100 text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300";

export function scoreTierMeta(score, evaluating = false) {
  // 评估中。
  if (evaluating) return { key: "evaluating", marker: "", label: "Evaluating", className: TIER_CLASS_NEUTRAL };
  // 无分数。
  if (score == null || !Number.isFinite(Number(score))) return { key: "none", marker: "—", label: "No score", className: TIER_CLASS_NEUTRAL };
  // 转为数值。
  const value = Number(score);
  // 高档：emerald 绿；marker 留空，颜色即档位语义。
  if (value >= 80) return { key: "high", marker: "", label: "High tier", className: TIER_CLASS_HIGH };
  // 中档：sky 蓝。
  if (value >= 70) return { key: "mid", marker: "", label: "Mid tier", className: TIER_CLASS_MID };
  // 低档：slate 灰。
  if (value >= 60) return { key: "low", marker: "", label: "Low tier", className: TIER_CLASS_LOW };
  // 低于 60：rose 红警示，保留 "!" 以示警告。
  return { key: "below", marker: "!", label: "Below 60", className: TIER_CLASS_BELOW };
}

// 推荐标签配色：越高优先级越突出。
const ROLE_CLASS = {
  // 日常主力：绿色。
  daily_main: "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/40 dark:bg-emerald-500/10 dark:text-emerald-400",
  // 推荐备选：蓝色。
  backup: "border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-500/40 dark:bg-sky-500/10 dark:text-sky-400",
  // 复杂任务：紫色。
  complex: "border-violet-200 bg-violet-50 text-violet-700 dark:border-violet-500/40 dark:bg-violet-500/10 dark:text-violet-400",
  // 严控：琥珀色。
  restricted: "border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-400",
};

// 价格标签配色：负向标签越靠后越警示。
const PRICE_CLASS = {
  // 免费：青色。
  free: "border-teal-200 bg-teal-50 text-teal-700 dark:border-teal-500/40 dark:bg-teal-500/10 dark:text-teal-400",
  // 性价比高：绿色。
  value: "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/40 dark:bg-emerald-500/10 dark:text-emerald-400",
  // 偏贵：琥珀色。
  premium: "border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-400",
  // 高耗费：橙色。
  expensive: "border-orange-200 bg-orange-50 text-orange-700 dark:border-orange-500/40 dark:bg-orange-500/10 dark:text-orange-400",
  // 不推荐：红色。
  not_recommended: "border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-500/40 dark:bg-rose-500/10 dark:text-rose-400",
};

// 推荐标签枚举（顺序即弹窗中的展示顺序）。
export const MODEL_ROLE_META = [
  // 日常主力。
  { key: "daily_main", label: "Daily main", className: ROLE_CLASS.daily_main },
  // 推荐备选。
  { key: "backup", label: "Recommended backup", className: ROLE_CLASS.backup },
  // 复杂任务。
  { key: "complex", label: "Complex tasks", className: ROLE_CLASS.complex },
  // 严控。
  { key: "restricted", label: "Restricted", className: ROLE_CLASS.restricted },
];

// 价格标签枚举（顺序即弹窗中的展示顺序）。
export const MODEL_PRICE_META = [
  // 免费。
  { key: "free", label: "Free", className: PRICE_CLASS.free },
  // 性价比高。
  { key: "value", label: "High value", className: PRICE_CLASS.value },
  // 偏贵。
  { key: "premium", label: "Pricey", className: PRICE_CLASS.premium },
  // 高耗费。
  { key: "expensive", label: "Expensive", className: PRICE_CLASS.expensive },
  // 不推荐。
  { key: "not_recommended", label: "Not recommended", className: PRICE_CLASS.not_recommended },
];

// 按 key 读取推荐标签元数据，非法值返回 null。
export function roleTagMeta(key) {
  // 空值直接返回 null，卡片不渲染该胶囊。
  if (!key) return null;
  // 命中枚举则返回元数据。
  return MODEL_ROLE_META.find((item) => item.key === key) || null;
}

// 按 key 读取价格标签元数据，非法值返回 null。
export function priceTagMeta(key) {
  // 空值直接返回 null，卡片不渲染该胶囊。
  if (!key) return null;
  // 命中枚举则返回元数据。
  return MODEL_PRICE_META.find((item) => item.key === key) || null;
}

// 把服务端评估运行转换为前端任务进度。
export function evaluationTaskFromRun(run) {
  // 无记录返回 null。
  if (!run) return null;
  // 读取统计对象。
  const stats = run.stats && typeof run.stats === "object" ? run.stats : {};
  // 输出前端任务结构。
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
export function latestTextAssessments(assessments) {
  // 模型 ID → 最新评估。
  const map = new Map();
  // 遍历评估记录。
  for (const assessment of assessments || []) {
    // 只关心 text 能力且带模型 ID 的记录。
    if (assessment.capability !== "text" || !assessment.model) continue;
    // 读取已有记录。
    const known = map.get(assessment.model);
    // 同一模型保留更新的一条。
    if (!known || Date.parse(assessment.assessedAt || 0) > Date.parse(known.assessedAt || 0)) {
      map.set(assessment.model, assessment);
    }
  }
  // 返回索引表。
  return map;
}

// 可达性结论有效期与“已评估”判定口径。
export const PROBE_FRESH_TTL_MS = 24 * 60 * 60 * 1000;
export const PROBE_DECISIVE_STATUSES = new Set(["pass", "fail", "timeout", "rate_limited"]);

// 页面标签定义。
export const TABS = [
  { value: "providers", label: "Providers & Reachability", icon: "dns" },
  { value: "tags", label: "Model Tags", icon: "sell" },
  { value: "adapters", label: "Adapter Default Models", icon: "tune" },
  { value: "combos", label: "Generate Combos by Score", icon: "auto_awesome" },
  { value: "logs", label: "Logs", icon: "receipt_long" },
];

// 子页签定义；「供应商与可达性」已合并为单页，不再有子页签。
export const SUB_TABS = {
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
export const DEFAULT_VIEW = { tab: "providers", sub: "" };

// 解析 URL 中的页签状态。
export function readViewFromUrl() {
  // 非浏览器环境返回默认值。
  if (typeof window === "undefined") return { ...DEFAULT_VIEW };
  // 读取查询参数。
  const params = new URLSearchParams(window.location.search);
  // 校验 tab 合法性。
  const tab = TABS.some((item) => item.value === params.get("tab")) ? params.get("tab") : DEFAULT_VIEW.tab;
  // 取当前 tab 的合法子页签列表。
  const subList = SUB_TABS[tab] || [];
  // 校验 sub 合法性，缺失时取第一个子页签。
  const sub = subList.some((item) => item.value === params.get("sub")) ? params.get("sub") : (subList[0]?.value || "");
  // 返回页签状态。
  return { tab, sub };
}

// 把页签状态写回 URL，保持刷新/分享可复现。
export function writeViewToUrl(tab, sub) {
  // 非浏览器环境不处理。
  if (typeof window === "undefined") return;
  // 读取当前查询参数。
  const params = new URLSearchParams(window.location.search);
  // 写入 tab。
  params.set("tab", tab);
  // 写入或清理 sub。
  if (sub) params.set("sub", sub);
  else params.delete("sub");
  // 生成查询串。
  const query = params.toString();
  // 替换当前历史记录。
  window.history.replaceState(null, "", `${window.location.pathname}${query ? `?${query}` : ""}`);
}
