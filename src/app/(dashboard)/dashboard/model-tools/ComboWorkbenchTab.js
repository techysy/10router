"use client";

// 按分数生成组合页签：表单、候选范围、层级选择、预览与创建/更新。
// 供应商友好名。
import { providerDisplayName } from "@/lib/optimizer/providerDisplayName.js";
import CollapsibleCard from "@/shared/components/CollapsibleCard";
import Field from "@/shared/components/Field";
import Badge from "@/shared/components/Badge";
import Button from "@/shared/components/Button";
import { inputClassName } from "@/shared/components/formStyles";
// 排序与候选值计算工具。
import { DEFAULT_SORT_VALUE, nextSortState, resolveSortValue } from "@/lib/optimizer/comboSort";
// 翻译与模板插值。
import { translate, translateTemplate } from "./modelToolsI18n";
// 分组网格与组头三态。
import GroupedModelGrid, { ProviderTriState } from "./ModelGrid";
// 模型选择器。
import ModelPicker from "./ModelPicker";
// 卡片视觉组件。
import { BusyLine, ModelTagPills, SelectionBadge } from "./ModelCardParts";
// 组合排除原因、选中态与繁忙度工具。
import { EXCLUSION_REASON_LABELS, SELECTED_CARD_CLASS, SELECTED_CARD_STYLE, STATUS_PILL_CLASS, busynessBadgeMeta, busynessTooltip, selectionCardProps } from "./modelToolsUtils";
// 解析模型最终生效的标签（含成本预置规则）。
import { resolveModelTag } from "@/lib/optimizer/modelTags.js";

// 按分数生成组合页签。
export default function ComboWorkbenchTab({
  // 新组合名称。
  comboName,
  // 更新组合名称。
  setComboName,
  // 标记名称已被手动编辑。
  setNameManuallyEdited,
  // 更新预览数据。
  setPreview,
  // 生成目标：create 或 update。
  comboTarget,
  // 更新生成目标。
  setComboTarget,
  // 目标组合 ID。
  targetComboId,
  // 更新目标组合 ID。
  setTargetComboId,
  // 清空预览。
  clearPreview,
  // 可更新的文本组合选项。
  targetComboOptions,
  // 当前选中的目标组合。
  targetCombo,
  // 目标组合是否为媒体组合。
  targetComboIsMedia,
  // 每供应商最大模型数草稿。
  comboMaxPerProvider,
  // 更新每供应商最大模型数草稿。
  setComboMaxPerProvider,
  // 最大模型总数草稿。
  comboMaxTotal,
  // 更新最大模型总数草稿。
  setComboMaxTotal,
  // 写入单个设置字段。
  updateSetting,
  // 候选范围：catalog/authorized/selected。
  workbenchSource,
  // 更新候选范围。
  setWorkbenchSource,
  // 全部可选模型。
  modelOptions,
  // 打开评分编辑弹窗。
  openScoreEditor,
  // 最近可达性结论表。
  latestReachability,
  // 手动选择的候选模型。
  workbenchModels,
  // 更新手动选择的候选模型。
  setWorkbenchModels,
  // 每供应商候选上限。
  comboProviderLimit,
  // 可路由模型总数。
  catalogCandidateCount,
  // 已授权组合名称。
  authorizedComboNames,
  // 当前档位。
  scoreTier,
  // 修正成员策略。
  setMemberPolicy,
  // 生成预览。
  generatePreview,
  // 当前忙碌动作标识。
  busy,
  // 预览结果。
  preview,
  // 切换页签（跳转生成日志）。
  setActiveView,
  // 候选列排序状态。
  candidateSort,
  // 更新候选列排序状态。
  setCandidateSort,
  // 排序后的候选原因列表。
  previewReasonsSorted,
  // 供应商分组排序器。
  sortPreviewGroups,
  // 预览态供应商顺序草稿。
  previewProviderOrder,
  // 更新预览态供应商顺序草稿。
  setPreviewProviderOrder,
  // 预览态模型排序草稿。
  previewSortValues,
  // 更新预览态模型排序草稿。
  setPreviewSortValues,
  // 当前设置（读取已保存的供应商顺序）。
  settings,
  // 更新预览选中模型集合。
  updatePreviewModels,
  // 读取供应商配额总数。
  providerQuotaTotal,
  // 切换预览模型选中状态。
  togglePreviewModel,
  // 更新已有组合。
  updateExistingCombo,
  // 创建新组合。
  createCombo,
  // 模型标签映射（含成本预置规则回退）。
  modelTags,
}) {
  // 渲染组合生成工作台。
  return (
    <CollapsibleCard
      translate={translate}
      title={translate("Generate Combos by Score")}
      icon="auto_awesome"
      description={translate("Two tiers by composite score: Quick 70–79 and Advanced 80+; Auto accepts both. Models below 70 never enter a combo. Preview never writes until you create or update.")}
      summary={`${translate(comboTarget === "update" ? "Update existing combo" : "Create as new combo")} · ${translate("Max total models")}: ${comboMaxTotal}`}
    >
      <div className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <span className="mb-1.5 flex items-center gap-1 text-xs font-medium text-text-main">{translate("Score dimension")}</span>
            <div aria-label={translate("Score dimension")} className="flex h-9 items-center rounded-lg border border-border-subtle bg-surface-2/30 px-3 text-xs font-medium text-text-muted">
              {translate("Composite (overall)")}
            </div>
            <span className="mt-1 block text-[11px] leading-4 text-text-muted">{translate("Only the composite score is used. Image and audio defaults are configured in Adapter Default Models below.")}</span>
          </div>
          <Field label={translate("New combo name")} hint={translate("Auto-generated when empty")}>
            <input
              className={inputClassName}
              value={comboName}
              disabled={comboTarget === "update"}
              placeholder={translate("Auto-generate when empty")}
              onChange={(event) => {
                // 读取输入值。
                const value = event.target.value;
                // 标记用户已手动编辑名称。
                setNameManuallyEdited(true);
                // 更新名称草稿。
                setComboName(value);
                // 同步预览中的名称显示。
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
                // 切换生成目标。
                setComboTarget(event.target.value);
                // 清空目标组合选择。
                setTargetComboId("");
                // 清空旧预览。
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
                  // 更新目标组合 ID。
                  setTargetComboId(event.target.value);
                  // 清空旧预览。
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
            <div className="ui-alert-danger rounded-xl border px-3 py-2 text-[11px] leading-5">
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
                // 读取新值。
                const nextProvider = event.target.value;
                // 转成数字用于比较。
                const providerNum = Number(nextProvider);
                // 读取当前总上限。
                const totalNum = Number(comboMaxTotal);
                // 每供应商上限高于总上限时自动抬高总上限。
                if (Number.isFinite(providerNum) && providerNum > 0 && (!Number.isFinite(totalNum) || totalNum < providerNum)) {
                  // 同步总上限输入框。
                  setComboMaxTotal(String(providerNum));
                  // 写入设置草稿。
                  updateSetting("comboMaxTotalModels", providerNum);
                }
                // 更新每供应商上限草稿。
                setComboMaxPerProvider(nextProvider);
                // 同步写入设置草稿，保存后刷新仍保留，避免每次预览只在本次请求生效。
                if (Number.isFinite(providerNum) && providerNum >= 0) updateSetting("comboMaxModelsPerProvider", providerNum);
                // 配置变化后清空旧预览。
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
                // 读取新值。
                const nextTotal = event.target.value;
                // 更新总上限草稿。
                setComboMaxTotal(nextTotal);
                // 同步写入设置草稿，保存后刷新仍保留。
                const totalNum = Number(nextTotal);
                // 数值合法时写入设置草稿。
                if (Number.isFinite(totalNum) && totalNum >= 0) updateSetting("comboMaxTotalModels", totalNum);
                // 配置变化后清空旧预览。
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
              // 更新候选范围。
              setWorkbenchSource(event.target.value);
              // 清空旧预览。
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
              // 更新手动选择模型。
              setWorkbenchModels(next);
              // 清空旧预览。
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
          <div className="ui-alert-warning rounded-xl border px-3 py-2.5 text-[11px] leading-5">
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
                  // 保持默认成员策略。
                  setMemberPolicy("2");
                  // 生成对应档位预览。
                  generatePreview(option.value);
                }}
              >
                <div className="font-medium text-text-main">{option.label}</div>
              </button>
            ))}
          </div>
        </div>

        {preview ? (
          <div className="space-y-3 rounded-xl border border-border-subtle bg-bg/40 p-3 text-xs" data-preview-list>
            {preview.nameError ? <div className="ui-alert-danger rounded-lg border px-2.5 py-2">{preview.nameError}</div> : null}
            <div className="flex flex-wrap items-center gap-2 text-text-muted">
              <Badge size="compact" tone={preview.models?.length ? "green" : "red"}>{preview.models?.length || 0} {translate("selected models")}</Badge>
              {preview.selectionPolicy ? <Badge size="compact" tone="brand">{preview.selectionPolicy.providerCount} {translate("providers")}</Badge> : null}
              {preview.selectionPolicy ? <Badge size="compact" tone="amber">{translate("Decision cost")} {translate({ low: "Low cost", medium: "Medium cost", high: "High cost" }[preview.selectionPolicy.decisionCostLevel]) || translate("Unknown")}</Badge> : null}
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
                // 当前列是否激活排序。
                const active = candidateSort.key === column.key;
                // 渲染列头按钮。
                return (
                  <button
                    key={column.key}
                    type="button"
                    aria-pressed={active}
                    title={active ? (candidateSort.direction === "asc" ? translate("Ascending") : translate("Descending")) : translate(column.label)}
                    className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[10px] font-medium transition ${active ? "border-brand-500/40 bg-brand-500/10 text-brand-700 dark:text-brand-300" : "border-border bg-surface text-text-muted hover:border-brand-500/30 hover:text-text-main"}`}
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
                // 读取供应商配额总数。
                const total = providerQuotaTotal(provider);
                // 有配额时展示徽标。
                return total != null ? (
                  <span className="rounded-md border border-border-subtle bg-surface-2 px-1.5 py-0.5 tabular-nums text-[11px] text-text-muted" title={translate("Provider quota total from the quota tracker")}>
                    {translate("Quota")} {total.toLocaleString()}
                  </span>
                ) : null;
              }}
              renderGroupActions={(provider) => {
                // 供应商排序值：优先草稿，否则读取已保存值。
                const providerDraft = previewProviderOrder[provider] ?? (settings?.providerOrder?.[provider] ?? "");
                return (
                  <span className="inline-flex items-center gap-1 text-[11px]">
                    <input
                      type="number"
                      min="0"
                      step="1"
                      aria-label={translateTemplate("Provider sort value for {provider}", { provider: providerDisplayName(provider) })}
                      placeholder={translate("Provider #")}
                      title={translate("Provider sort value (ascending; smaller numbers rank first)")}
                      value={providerDraft}
                      onClick={(event) => event.stopPropagation()}
                      onChange={(event) => {
                        event.stopPropagation();
                        const raw = event.target.value;
                        setPreviewProviderOrder((current) => ({
                          ...current,
                          [provider]: raw,
                        }));
                      }}
                      className="h-6 w-14 rounded border border-border bg-surface px-1.5 text-[11px] tabular-nums text-text-muted placeholder:text-text-muted/60 focus:outline-none focus:ring-1 focus:ring-brand-500/40"
                    />
                  </span>
                );
              }}
              renderItem={(reason) => {
                // 当前候选是否选中。
                const selected = reason.selected !== false && preview.models?.includes(reason.model);
                // 展示用模型短名。
                const leaf = reason.leafName || String(reason.model).split("/").slice(1).join("/") || reason.model;
                // 能力评分，缺失时用默认排序值。
                const capabilityScore = reason.score ?? DEFAULT_SORT_VALUE;
                // 取整后的排序值。
                const sortValue = Math.round(resolveSortValue(reason));
                // 繁忙度徽标。
                const busyMeta = busynessBadgeMeta(reason.busyness);
                // 渲染候选卡片。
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
                    className={`relative isolate flex h-full min-h-[108px] flex-col rounded-lg border bg-surface p-3 text-text-main transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40 ${selected ? `overflow-hidden ${SELECTED_CARD_CLASS}` : "border-border hover:border-brand-500/40"}`}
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
                            // 阻止卡片选中。
                            event.stopPropagation();
                            // 读取原始输入值。
                            const raw = event.target.value;
                            // 更新预览态排序草稿。
                            setPreviewSortValues((current) => {
                              // 复制草稿。
                              const next = { ...current };
                              // 清空表示恢复默认排序。
                              if (raw === "") delete next[reason.model];
                              else next[reason.model] = raw;
                              // 返回新草稿。
                              return next;
                            });
                          }}
                          className="h-5 w-8 rounded border-0 bg-transparent p-0 font-mono text-xs tabular-nums text-text-muted focus:outline-none focus:ring-0"
                        />
                      </span>
                      <span className="min-w-0 flex-1 truncate text-sm font-semibold" title={reason.model}>{leaf}</span>
                      <span className="shrink-0 rounded-md border border-border-subtle bg-surface-2 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-text-muted">
                        {translate("Score")} {Math.round(capabilityScore)}
                      </span>
                      {reason.rateLimited ? <span className={`${STATUS_PILL_CLASS} ui-tone-warning`}>{translate("Rate limited")}</span> : null}
                      {reason.unscored ? <span className={`${STATUS_PILL_CLASS} border-border bg-surface-2 text-text-muted`}>{translate("No score")}</span> : null}
                    </div>
                    {/* 模型标签（只读展示，与可达性/适配器面板口径一致） */}
                    <div className="relative z-10 mt-1 flex min-w-0 items-center gap-1">
                      <ModelTagPills
                        role={resolveModelTag(reason.model, modelTags).role}
                        price={resolveModelTag(reason.model, modelTags).price}
                        leaf={reason.leafName || leaf}
                        readonly
                      />
                    </div>
                    {reason.skills?.length ? (
                      <div className="relative z-10 mt-2 flex min-h-5 flex-wrap items-center gap-1">
                        {reason.skills.map((skill) => {
                          // 已验证/评估得到的技能使用实心标识。
                          const verified = skill.level === "verified" || skill.level === "assessment";
                          // 渲染技能标签。
                          return (
                            <span key={`${skill.capability}-${skill.level}`} className={`inline-flex h-5 items-center gap-0.5 rounded px-1.5 text-[11px] ${verified ? "border border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400" : "border border-border bg-transparent text-text-muted"}`}>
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
  );
}
