"use client";

// 模型卡片上的水印/角标/状态胶囊/评分徽标等纯展示组件。
import * as i18nRuntime from "@/i18n/runtime";
import { translate, translateTemplate } from "./modelToolsI18n";
// 选中卡片、状态胶囊、评分档位等共享常量与计算。
import { CORNER_BLUE, MODEL_PRICE_META, MODEL_ROLE_META, SELECTED_CARD_STYLE, SELECTED_CARD_CLASS, STATUS_PILL_CLASS, priceTagMeta, roleTagMeta, scoreTierMeta } from "./modelToolsUtils";
// 中英文短标签常量：卡片上显示紧凑短词，详细文案保留在 title。
import { ROLE_SHORT_ZH, ROLE_SHORT_EN, PRICE_SHORT_ZH, PRICE_SHORT_EN } from "@/lib/optimizer/modelTags.js";

// 安全读取当前语言：兼容未 mock getCurrentLocale 的测试桩（默认中文保持既有断言一致）。
function isEnglishLocale() {
  const locale = typeof i18nRuntime.getCurrentLocale === "function" ? i18nRuntime.getCurrentLocale() : "zh-CN";
  return String(locale || "").toLowerCase().startsWith("en");
}

// 按当前语言返回紧凑角色标签。
export function shortRoleLabel(key) {
  const map = isEnglishLocale() ? ROLE_SHORT_EN : ROLE_SHORT_ZH;
  return map[key] || ROLE_SHORT_ZH[key] || key;
}

// 按当前语言返回紧凑价格标签。
export function shortPriceLabel(key) {
  const map = isEnglishLocale() ? PRICE_SHORT_EN : PRICE_SHORT_ZH;
  return map[key] || PRICE_SHORT_ZH[key] || key;
}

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
        className="pointer-events-none absolute right-[3px] top-[3px] z-0 h-2.5 w-2.5 select-none text-white drop-shadow-[0_1px_1px_rgba(0,0,0,0.3)]"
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
      <span data-probe-status title={statusTitle} className={`${STATUS_PILL_CLASS} border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400`}>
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
  // 失败与告警使用语义状态色，自动适配暗色/玻璃/狂野派主题。
  const tone = severity === "error" ? "ui-tone-danger" : "ui-tone-warning";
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
  // 评估中显示脉冲圆点；marker 非空时才渲染（低于 60 的 "!" 警示）。
  const markerContent = evaluating
    ? <span className="size-1.5 animate-pulse rounded-full bg-brand-500" />
    : tier.marker ? <span aria-hidden="true" className="font-semibold">{tier.marker}</span> : null;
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
        {markerContent}{content}
      </button>
    );
  }
  // 只读时渲染徽标。
  return (
    <span aria-label={accessibleLabel} className={`inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium tabular-nums ${tier.className}`}>
      {markerContent}{content}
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
  // 图例条目（与卡片左侧三色竖线一一对应）。
  const entries = [
    { tone: "red", label: translate("Frequently busy or cooling down") },
    { tone: "amber", label: translate("Moderately busy") },
    { tone: "green", label: translate("Idle") },
  ];
  // 渲染繁忙度图例。
  return (
    <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-lg border border-border-subtle bg-surface-2/40 px-3 py-2 text-[11px] text-text-muted" aria-label={translate("Busy dot legend")}>
      <span className="font-medium text-text-main">{translate("Busyness")}</span>
      {entries.map((entry) => (
        <span key={entry.label} className="inline-flex items-center gap-1.5">
          <span className={`inline-block h-3 w-1 rounded-full ${BUSY_LINE_COLOR[entry.tone] || BUSY_LINE_COLOR.green}`} />
          <span>{entry.label}</span>
        </span>
      ))}
      <span className="text-text-muted">{translate("Shown as a left edge line on each card")}</span>
    </div>
  );
}

// 模型标签胶囊：推荐标签 + 价格标签。
// 传 onEdit 时可点击打开标签编辑弹窗；不传时纯展示（可达性/适配器面板统一只读入口）。
export function ModelTagPills({ role, price, onEdit, leaf, readonly = false }) {
  // 读取两个维度的元数据（含完整 label 供 title 使用）。
  const roleMeta = roleTagMeta(role);
  const priceMeta = priceTagMeta(price);
  // 两个维度都为空时：有编辑入口就渲染虚线占位按钮，否则不渲染。
  if (!roleMeta && !priceMeta) {
    // 只读模式下无标签就不显示。
    if (readonly || !onEdit) return null;
    // 渲染空态入口。
    return (
      <button
        type="button"
        data-probe-tag-edit
        title={translate("No recommendation or price tag yet; click to add")}
        aria-label={`${translate("Edit model tags")} ${leaf || ""}`.trim()}
        className="inline-flex shrink-0 items-center gap-0.5 rounded border border-dashed border-border px-1.5 py-0.5 text-[10px] text-text-muted transition hover:border-brand-500/40 hover:text-brand-500"
        onClick={(event) => {
          // 阻止卡片选中。
          event.preventDefault();
          // 阻止事件冒泡。
          event.stopPropagation();
          // 打开标签编辑。
          onEdit?.();
        }}
      >
        <span className="material-symbols-outlined text-[12px]">sell</span>
        {translate("Tag")}
      </button>
    );
  }
  // 判断是否可编辑。
  const editable = !readonly && Boolean(onEdit);
  // 渲染标签胶囊。
  const renderPill = (meta) => {
    // 该胶囊属于角色标签还是价格标签，用于输出正确语义文案与测试属性。
    const isRolePill = MODEL_ROLE_META.some((item) => item.key === meta.key);
    // title 供悬浮显示完整语义。
    const title = `${translate(isRolePill ? "Recommendation tag" : "Price tag")}: ${translate(meta.label)}`;
    const shortText = isRolePill ? shortRoleLabel(meta.key) : shortPriceLabel(meta.key);
    // 只读模式渲染 span。
    if (!editable) {
      return (
        <span
          key={meta.key}
          title={title}
          data-probe-tag-role={isRolePill ? meta.key : undefined}
          data-probe-tag-price={!isRolePill ? meta.key : undefined}
          className={`inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 text-[10px] font-medium ${meta.className}`}
        >
          {shortText}
        </span>
      );
    }
    // 可编辑模式渲染 button。
    return (
      <button
        key={meta.key}
        type="button"
        data-probe-tag-edit
        title={title}
        aria-label={title}
        className={`inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 text-[10px] font-medium transition hover:ring-1 hover:ring-brand-500/40 ${meta.className}`}
        onClick={(event) => {
          // 阻止卡片选中。
          event.preventDefault();
          // 阻止事件冒泡。
          event.stopPropagation();
          // 打开标签编辑。
          onEdit?.();
        }}
      >
        {shortText}
      </button>
    );
  };
  // 返回胶囊容器。
  return (
    <span className="inline-flex shrink-0 items-center gap-1" data-probe-tags>
      {roleMeta ? renderPill(roleMeta) : null}
      {priceMeta ? renderPill(priceMeta) : null}
    </span>
  );
}

// 模型标签图例：与评分、繁忙度图例并列展示。
// 推荐标签和价格标签分成两组，各带小标题，徽章带 title 悬浮完整语义。
export function TagLegend() {
  // 渲染图例。
  return (
    <div className="mb-3 rounded-lg border border-border-subtle bg-surface-2/40 px-3 py-2 text-[11px] text-text-muted" aria-label={translate("Model tags")}>
      {/* 推荐标签分组 */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className="font-medium text-text-main">{translate("Recommendation tags")}</span>
        {MODEL_ROLE_META.map((item) => (
          <span key={item.key} className="inline-flex items-center gap-1.5" title={`${translate("Recommendation tag")}: ${translate(item.label)}`}>
            <span className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] font-medium ${item.className}`}>{shortRoleLabel(item.key)}</span>
            <span className="text-text-muted">{translate(item.label)}</span>
          </span>
        ))}
      </div>
      {/* 价格标签分组 */}
      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-border-subtle pt-1.5">
        <span className="font-medium text-text-main">{translate("Price tags")}</span>
        {MODEL_PRICE_META.map((item) => (
          <span key={item.key} className="inline-flex items-center gap-1.5" title={`${translate("Price tag")}: ${translate(item.label)}`}>
            <span className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] font-medium ${item.className}`}>{shortPriceLabel(item.key)}</span>
            <span className="text-text-muted">{translate(item.label)}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

// 供其他子组件按需引用选中态样式。
export { SELECTED_CARD_STYLE, SELECTED_CARD_CLASS };
