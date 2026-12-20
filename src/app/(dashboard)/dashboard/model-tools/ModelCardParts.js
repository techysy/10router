"use client";

// 模型卡片上的水印/角标/状态胶囊/评分徽标等纯展示组件。
import { translate, translateTemplate } from "./modelToolsI18n";
// 选中卡片、状态胶囊、评分档位等共享常量与计算。
import { CORNER_BLUE, SELECTED_CARD_STYLE, SELECTED_CARD_CLASS, STATUS_PILL_CLASS, scoreTierMeta } from "./modelToolsUtils";

// 可达性卡片：右上角背景水印大勾，低透明度、位于文字下层。
export function SelectionWatermark({ selected }) {
  // 未选中不渲染。
  if (!selected) return null;
  // 渲染水印图标。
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
export function SelectionBadge({ selected }) {
  // 未选中不渲染。
  if (!selected) return null;
  // 渲染蓝色三角与白色对勾。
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

// 渲染卡片左侧繁忙度竖线。
export function BusyLine({ tone, title }) {
  // 无繁忙度色调不渲染。
  if (!tone) return null;
  // z-index 降为 1，让繁忙度竖线处于内容文字之下，避免视觉过于突出。
  return <span data-busy-line aria-hidden="true" title={title} className={`pointer-events-auto absolute inset-y-2 left-0 z-1 w-1 rounded-full ${BUSY_LINE_COLOR[tone] || BUSY_LINE_COLOR.green}`} />;
}

// 探针状态：单一胶囊，只显示状态与延迟；原因收进 title，避免 r... 截断。
export function ProbeStatus({ healthy, latency, statusTitle, assessment, meta, severity }) {
  // 可达状态。
  if (healthy) {
    // 渲染可达胶囊。
    return (
      <span data-probe-status title={statusTitle} className={`${STATUS_PILL_CLASS} border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-400`}>
        <span aria-hidden="true">●</span>
        <span>{translate("Reachable")}</span>
        {latency != null ? <span className="tabular-nums">· {latency}ms</span> : null}
      </span>
    );
  }
  // 尚未探测。
  if (!assessment) {
    // 渲染未探测胶囊。
    return (
      <span data-probe-status title={statusTitle} className={`${STATUS_PILL_CLASS} border-border bg-surface-2 text-text-muted`}>
        <span aria-hidden="true">{meta.emoji}</span>
        <span>{meta.label}</span>
      </span>
    );
  }
  // 失败与告警使用不同色调。
  const tone = severity === "error"
    ? "border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-400"
    : "border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-400";
  // 渲染带原因的探针状态胶囊。
  return (
    <span data-probe-status title={statusTitle} className={`${STATUS_PILL_CLASS} ${tone}`}>
      <span aria-hidden="true">{meta.emoji}</span>
      <span>{meta.label}</span>
      {latency != null ? <span className="tabular-nums">· {latency}ms</span> : null}
    </span>
  );
}

// 统一的评分徽标；传入 onEdit 时变成可点击的评分编辑入口。
export function ScoreBadge({ score, onEdit, title, evaluating = false }) {
  // 计算评分档位样式。
  const tier = scoreTierMeta(score, evaluating);
  // 判断是否缺失分数。
  const missing = score == null || !Number.isFinite(Number(score));
  // 展示文本。
  const content = missing ? "—" : Math.round(score);
  // 可访问性描述。
  const accessibleLabel = evaluating
    ? translateTemplate("Evaluating; current score {score}", { score: missing ? translate("No score") : Math.round(score) })
    : `${translate(tier.label)}: ${missing ? translate("No score") : Math.round(score)}`;
  // 评估中显示脉冲圆点，否则显示档位标记。
  const marker = evaluating
    ? <span className="size-1.5 animate-pulse rounded-full bg-brand-500" />
    : <span aria-hidden="true" className="font-semibold">{tier.marker}</span>;
  // 可编辑时渲染按钮。
  if (onEdit) {
    return (
      <button
        type="button"
        title={title || translate("Edit scores")}
        aria-label={`${accessibleLabel}; ${title || translate("Edit scores")}`}
        className={`inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium tabular-nums hover:ring-1 hover:ring-brand-500/50 ${tier.className}`}
        onClick={(event) => {
          // 阻止触发父卡片选中。
          event.preventDefault();
          // 阻止事件冒泡。
          event.stopPropagation();
          // 打开评分编辑。
          onEdit();
        }}
      >
        {marker}{content}
      </button>
    );
  }
  // 只读时渲染徽标。
  return (
    <span aria-label={accessibleLabel} className={`inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium tabular-nums ${tier.className}`}>
      {marker}{content}
    </span>
  );
}

// 评分图例。
export function ScoreLegend() {
  // 图例条目。
  const entries = [
    { score: 85, label: "High tier 80–89 (Pro / Max / flagship; 90+ uses the same style)" },
    { score: 75, label: "Mid tier 70–79 (Flash / mainstream / value)" },
    { score: 65, label: "Low tier 60–69 (Lite / previous gen / basic)" },
    { score: 50, label: "Below 60 (needs caution)" },
    { score: null, label: "No score yet; click any badge to add one" },
    { score: 75, evaluating: true, label: "Evaluating" },
  ];
  // 渲染横向图例。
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
export function BusyLegend() {
  // 图例条目。
  const entries = [
    { tone: "red", label: translate("Frequently busy or cooling down") },
    { tone: "amber", label: translate("Moderately busy") },
  ];
  // 渲染繁忙度图例。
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

// 供其他子组件按需引用选中态样式。
export { SELECTED_CARD_STYLE, SELECTED_CARD_CLASS };
