"use client";

// 独立的模型标签面板：按模型名（去供应商前缀、小写）分组聚合标签。
// 同一模型名跨供应商共享标签，避免每个供应商的同名模型重复设置。
import { useMemo, useState } from "react";
// 共享 UI 基础组件。
import CollapsibleCard from "@/shared/components/CollapsibleCard";
import { inputClassName } from "@/shared/components/formStyles";
// 翻译函数。
import { translate, translateTemplate } from "./modelToolsI18n";
// 完整标签枚举与元数据（含短标签）。
import { MODEL_PRICE_META, MODEL_ROLE_META, priceTagMeta, roleTagMeta } from "./modelToolsUtils";
// 按语言取短标签。
import { shortPriceLabel, shortRoleLabel } from "./ModelCardParts";
import { normalizeModelTagKey, resolveModelTag } from "@/lib/optimizer/modelTags.js";

// 模型标签独立面板。
export default function ModelTagsPanel({
  // 候选模型列表（probeCards 或 modelOptions），用于聚合唯一模型名。
  modelCards = [],
  // 当前用户已保存的标签映射（键 = 模型名小写）。
  modelTags = {},
  // 打开标签编辑弹窗（传完整 modelId）。
  openTagEditor,
}) {
  // 搜索关键词。
  const [query, setQuery] = useState("");
  // 归一化关键词。
  const keyword = query.trim().toLowerCase();

  // 聚合唯一模型名：从所有候选里取出 unique 模型名（小写），按字母序排列。
  const grouped = useMemo(() => {
    // 用 Map 收集：key = 归一化模型名，value = 展示信息。
    const map = new Map();
    // 遍历候选卡片，收集所有模型名。
    for (const card of modelCards) {
      // 取完整模型 ID。
      const fullId = card?.id || card?.modelId || "";
      // 无 ID 跳过。
      if (!fullId || typeof fullId !== "string") continue;
      // 归一化模型名。
      const key = normalizeModelTagKey(fullId);
      // 无 key 跳过。
      if (!key) continue;
      // 已存在则补充展示信息（多个完整 ID 都收集）。
      if (map.has(key)) {
        // 追加完整 ID 列表（去重）。
        const entry = map.get(key);
        if (!entry.fullIds.includes(fullId)) entry.fullIds.push(fullId);
      }
      // 首次出现时创建条目。
      else {
        // 展示名：从第一个完整 ID 取斜杠后的部分。
        const displayName = fullId.split("/").slice(1).join("/") || fullId;
        // 用 resolveModelTag 统一读取：先查用户手动，未命中回退成本预置规则。
        const resolvedTag = resolveModelTag(fullId, modelTags);
        // 存入 Map。
        map.set(key, {
          key,
          displayName,
          fullIds: [fullId],
          tags: resolvedTag,
        });
      }
    }
    // 转为数组并按 key 排序。
    const list = [...map.values()].sort((a, b) => a.key.localeCompare(b.key));
    // 关键词过滤。
    if (keyword) {
      return list.filter((entry) => {
        // key 匹配。
        if (entry.key.includes(keyword)) return true;
        // 展示名匹配。
        if (entry.displayName.toLowerCase().includes(keyword)) return true;
        // 完整 ID 匹配。
        return entry.fullIds.some((id) => id.toLowerCase().includes(keyword));
      });
    }
    // 返回完整列表。
    return list;
  }, [modelCards, modelTags, keyword]);

  // role tag 数量统计。
  const roleStats = useMemo(() => {
    // 初始化计数。
    const counts = {};
    // 遍历所有条目。
    for (const entry of grouped) {
      // 有 role 标签就计数。
      if (entry.tags?.role) counts[entry.tags.role] = (counts[entry.tags.role] || 0) + 1;
    }
    // 返回统计。
    return counts;
  }, [grouped]);

  // price tag 数量统计。
  const priceStats = useMemo(() => {
    // 初始化计数。
    const counts = {};
    // 遍历所有条目。
    for (const entry of grouped) {
      // 有 price 标签就计数。
      if (entry.tags?.price) counts[entry.tags.price] = (counts[entry.tags.price] || 0) + 1;
    }
    // 返回统计。
    return counts;
  }, [grouped]);

  // 渲染标签面板。
  return (
    <CollapsibleCard
      translate={translate}
      title={translate("Model Tags")}
      icon="sell"
      description={translate("Tag models by name (not per provider). Tags are shared across providers that expose the same model.")}
      summary={`${grouped.length} ${translate("unique models")}`}
      action={<span className="text-[11px] text-text-muted">{grouped.length} {translate("unique models")}</span>}
    >
      {/* 统计徽章：每个徽章带 title 悬浮完整语义 */}
      <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-border-subtle bg-surface-2/40 px-3 py-2 text-[11px]">
        <span className="font-medium text-text-main">{translate("Role tags")}</span>
        {MODEL_ROLE_META.map((item) => (
          <span
            key={item.key}
            title={`${translate("Recommendation tag")}: ${translate(item.label)}`}
            className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium ${item.className}`}
          >
            {shortRoleLabel(item.key)}
            <span className="tabular-nums opacity-80">({roleStats[item.key] || 0})</span>
          </span>
        ))}
        <span className="ml-2 font-medium text-text-main">{translate("Price tags")}</span>
        {MODEL_PRICE_META.map((item) => (
          <span
            key={item.key}
            title={`${translate("Price tag")}: ${translate(item.label)}`}
            className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium ${item.className}`}
          >
            {shortPriceLabel(item.key)}
            <span className="tabular-nums opacity-80">({priceStats[item.key] || 0})</span>
          </span>
        ))}
      </div>

      {/* 搜索框 */}
      <div className="mb-3">
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={translate("Search models by name")}
          aria-label={translate("Search models by name")}
          className={`${inputClassName} h-8 text-xs sm:max-w-xs`}
        />
      </div>

      {/* 标签列表 */}
      {grouped.length ? (
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {grouped.map((entry) => {
            // 读取 role/price meta。
            const roleMeta = roleTagMeta(entry.tags?.role);
            const priceMeta = priceTagMeta(entry.tags?.price);
            // 是否完全没标签。
            const noTag = !roleMeta && !priceMeta;
            // 点击打开编辑。
            const handleClick = () => openTagEditor?.(entry.fullIds[0]);
            return (
              <button
                key={entry.key}
                type="button"
                data-tag-entry={entry.key}
                title={translate("Click to edit tags")}
                onClick={handleClick}
                className="group flex flex-col gap-1.5 rounded-lg border border-border bg-surface p-3 text-left transition hover:border-brand-500/40 hover:shadow-[var(--shadow-soft)]"
              >
                {/* 模型名 */}
                <span className="min-w-0 truncate text-sm font-semibold text-text-main" title={entry.key}>{entry.displayName}</span>
                {/* 完整 ID 数量 */}
                <span className="text-[10px] text-text-muted">
                  {entry.fullIds.length > 1
                    ? translateTemplate("{count} providers share this model", { count: entry.fullIds.length })
                    : entry.fullIds[0]}
                </span>
                {/* 标签胶囊 */}
                <span className="mt-0.5 flex items-center gap-1">
                  {roleMeta ? (
                    <span className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] font-medium ${roleMeta.className}`} title={`${translate("Recommendation tag")}: ${translate(roleMeta.label)}`}>
                      {shortRoleLabel(roleMeta.key)}
                    </span>
                  ) : null}
                  {priceMeta ? (
                    <span className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] font-medium ${priceMeta.className}`} title={`${translate("Price tag")}: ${translate(priceMeta.label)}`}>
                      {shortPriceLabel(priceMeta.key)}
                    </span>
                  ) : null}
                  {noTag ? (
                    <span className="text-[10px] text-text-muted">{translate("No tags yet")}</span>
                  ) : null}
                  <span className="ml-auto text-[10px] text-text-muted opacity-0 transition group-hover:opacity-100">{translate("Edit")}</span>
                </span>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="rounded-xl border border-dashed border-border bg-surface-2/30 px-4 py-6 text-center text-xs text-text-muted">
          {translate("No models found matching the current filters.")}
        </div>
      )}
    </CollapsibleCard>
  );
}
