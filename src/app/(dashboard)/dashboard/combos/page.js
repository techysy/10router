"use client";

import { useState, useEffect, useCallback } from "react";
import { DndContext, closestCenter, KeyboardSensor, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { restrictToVerticalAxis, restrictToParentElement } from "@dnd-kit/modifiers";
import { Card, Button, Modal, Input, CardSkeleton, ModelSelectModal, ConfirmModal, CapacityBadges, Select, Toggle } from "@/shared/components";
import DraggableCard from "@/shared/components/DraggableCard";
import { buildComboCardComparator, moveComboCardInOrder, pinComboCardToTop, saveComboCardOrder } from "@/shared/utils/comboCardOrder";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { useModelCaps } from "@/shared/hooks/useModelCaps";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider } from "@/shared/constants/providers";
import { aggregateComboCapabilities } from "open-sse/providers/capabilities.js";
import { cn } from "@/shared/utils/cn";
import { modelDisplayName } from "@/shared/utils/modelDisplayName";
import { translate } from "@/i18n/runtime";
import { RoutingStrategySelect, useRoutingLocale } from "@/shared/components/RoutingStrategySelect";
import { SESSION_ROUND_ROBIN } from "open-sse/config/routingStrategies.js";

// Validate combo name: only a-z, A-Z, 0-9, -, _
const VALID_NAME_REGEX = /^[a-zA-Z0-9_.\-]+$/;

// Capacity adapter: global fallback pools of models per input-modality capability.
// A request needing a capability the target model/combo lacks switches straight
// to the first enabled model here instead of erroring or dropping the data.
const CAPACITY_ADAPTER_CAPS = [
  { key: "vision", label: "Vision", icon: "visibility", desc: "Images" },
  // pdf, videoInput temporarily hidden — no translator support yet for those blocks.
  { key: "audioInput", label: "Audio", icon: "graphic_eq", desc: "Audio input" },
];
// Kept in sync with capacityAdapter's DEFAULT_FALLBACK_MODEL — v2.5-free is
// retiring; the live zen free list serves the v2.6 flash id.
const DEFAULT_FALLBACK_MODEL = "oc/mimo-v2.6-flash-free";
const EMPTY_CAP_ENTRY = { enabled: true, roundRobin: false, models: [] };
const EMPTY_CAPACITY_ADAPTER = {
  vision: { ...EMPTY_CAP_ENTRY },
  pdf: { ...EMPTY_CAP_ENTRY },
  audioInput: { ...EMPTY_CAP_ENTRY },
  videoInput: { ...EMPTY_CAP_ENTRY },
};
// Backward-compat: legacy stored form was an array of {model, enabled}.
function normalizeCapEntry(entry) {
  if (Array.isArray(entry)) {
    return { enabled: true, roundRobin: false, models: entry.map((e) => e?.model || e).filter(Boolean) };
  }
  if (entry && typeof entry === "object") {
    return {
      enabled: entry.enabled !== false,
      roundRobin: !!entry.roundRobin,
      models: Array.isArray(entry.models) ? entry.models.filter(Boolean) : [],
    };
  }
  return { ...EMPTY_CAP_ENTRY };
}

export default function CombosPage() {
  useRoutingLocale();
  const [combos, setCombos] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [editingCombo, setEditingCombo] = useState(null);
  const [activeProviders, setActiveProviders] = useState([]);
  const [comboStrategies, setComboStrategies] = useState({});
  const [defaultStrategy, setDefaultStrategy] = useState("fallback");
  const [comboCardOrder, setComboCardOrder] = useState([]);
  const [draggingCardId, setDraggingCardId] = useState(null);
  const [dragOverCardId, setDragOverCardId] = useState(null);
  const [capacityAdapter, setCapacityAdapter] = useState(EMPTY_CAPACITY_ADAPTER);
  const { getCaps } = useModelCaps();
  const [confirmState, setConfirmState] = useState(null);
  const { copied, copy } = useCopyToClipboard();

  // Deferred fetch (same shape as ConnectionsCard): calling it synchronously in
  // an effect body trips react-hooks/set-state-in-effect.
  useEffect(() => {
    const t = setTimeout(fetchData, 0);
    return () => clearTimeout(t);
  }, []);

  const fetchData = async () => {
    try {
      const [combosRes, providersRes, settingsRes] = await Promise.all([
        fetch("/api/combos"),
        fetch("/api/providers"),
        fetch("/api/settings"),
      ]);
      const combosData = await combosRes.json();
      const providersData = await providersRes.json();
      const settingsData = settingsRes.ok ? await settingsRes.json() : {};
      
      // Only LLM combos here - webSearch/webFetch combos belong to media-providers/web
      if (combosRes.ok) setCombos((combosData.combos || []).filter(c => !c.kind || c.kind === "llm"));
      if (providersRes.ok) {
        setActiveProviders(providersData.connections || []);
      }
      setComboStrategies(settingsData.comboStrategies || {});
      setDefaultStrategy(settingsData.comboStrategy || "fallback");
      if (Array.isArray(settingsData.comboCardOrder)) {
        setComboCardOrder(settingsData.comboCardOrder);
      }
      const rawAdapter = settingsData.capacityAdapter || {};
      const normalized = {};
      for (const cap of CAPACITY_ADAPTER_CAPS) {
        normalized[cap.key] = normalizeCapEntry(rawAdapter[cap.key]);
      }
      setCapacityAdapter(normalized);
    } catch (error) {
      console.log("Error fetching data:", error);
    } finally {
      setLoading(false);
    }
  };

  const handleCardDrop = useCallback(
    (targetId) => {
      const sourceId = draggingCardId;
      setDraggingCardId(null);
      setDragOverCardId(null);
      if (!sourceId || !targetId || sourceId === targetId) return;

      setComboCardOrder((prev) => {
        const allIds = combos.map((c) => c.id);
        const next = moveComboCardInOrder(prev, allIds, sourceId, targetId);
        if (next !== prev) {
          saveComboCardOrder(next).catch((err) =>
            console.log("Failed to save combo card order:", err)
          );
        }
        return next;
      });
    },
    [draggingCardId, combos]
  );

  const handlePinToTop = useCallback(
    (comboId) => {
      if (!comboId) return;
      setComboCardOrder((prev) => {
        const allIds = combos.map((c) => c.id);
        const next = pinComboCardToTop(prev, allIds, comboId);
        if (next !== prev) {
          saveComboCardOrder(next).catch((err) =>
            console.log("Failed to save combo card order:", err)
          );
        }
        return next;
      });
    },
    [combos]
  );

  const handleSetCapacityAdapter = async (next) => {
    setCapacityAdapter(next);
    try {
      await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ capacityAdapter: next }),
      });
    } catch (error) {
      console.log("Error updating capacity adapter:", error);
    }
  };

  const handleCreate = async (data) => {
    try {
      const res = await fetch("/api/combos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      });
      if (res.ok) {
        await fetchData();
        setShowCreateModal(false);
      } else {
        const err = await res.json();
        alert(err.error || "Failed to create combo");
      }
    } catch (error) {
      console.log("Error creating combo:", error);
    }
  };

  const handleUpdate = async (id, data) => {
    try {
      const res = await fetch(`/api/combos/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      });
      if (res.ok) {
        await fetchData();
        setEditingCombo(null);
      } else {
        const err = await res.json();
        // 并发冲突时明确提示刷新，不用旧草稿覆盖其他修改。
        alert(res.status === 409 ? "组合已在其他窗口修改，请刷新后重新编辑；当前内容未被覆盖" : (err.error || "Failed to update combo"));
      }
    } catch (error) {
      console.log("Error updating combo:", error);
    }
  };

  const handleDelete = async (id) => {
    setConfirmState({
      title: "Delete Combo",
      message: "Delete this combo?",
      onConfirm: async () => {
        setConfirmState(null);
        try {
          const res = await fetch(`/api/combos/${id}`, { method: "DELETE" });
          if (res.ok) {
            setCombos(combos.filter(c => c.id !== id));
          }
        } catch (error) {
          console.log("Error deleting combo:", error);
        }
      }
    });
  };

  // Merge a per-combo strategy patch into settings.comboStrategies. Passing an empty
  // patch (strategy back to default "fallback") drops the entry entirely.
  const handleSetComboStrategy = async (comboName, patch) => {
    try {
      const updated = { ...comboStrategies };
      const next = { ...(updated[comboName] || {}), ...patch };
      // Prune to keep settings clean: default strategy with no extras = no entry.
      // retryOnEmpty / stickyWindowMinutes are extras that must survive the
      // default "fallback" strategy (stickyWindowMinutes keeps a per-combo idle
      // window pinned even when the strategy falls back to the global one).
      const isDefaultStrategy = !next.fallbackStrategy || next.fallbackStrategy === "fallback";
      const hasExtras = !!next.retryOnEmpty || next.stickyWindowMinutes != null;
      if (isDefaultStrategy && !hasExtras && (defaultStrategy === "fallback" || !next.fallbackStrategy)) {
        delete updated[comboName];
      } else {
        updated[comboName] = next;
      }

      const response = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ comboStrategies: updated }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      setComboStrategies(updated);
    } catch (error) {
      console.log("Error updating combo strategy:", error);
    }
  };

  if (loading) {
    return (
      <div className="flex flex-col gap-6">
        <CardSkeleton />
        <CardSkeleton />
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-6 px-1 sm:px-0">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <p className="text-sm text-text-muted mt-1">
            {translate("Group models under one name, then pick a strategy per combo:")}
          </p>
          <ul className="text-sm text-text-muted mt-2 flex flex-col gap-1">
            <li><span className="font-medium text-text-main">{translate("Fallback")}</span> {translate("— tries models in order (next on failure)")}</li>
            <li>{translate("Round Robin — by time")} / {translate("Round Robin — by session")}</li>
            <li><span className="font-medium text-text-main">{translate("Fusion")}</span> {translate("— queries all models in parallel, then a judge synthesizes one answer. Best quality, but costs the most: every request bills all panel models + the judge (N+1 calls)")}</li>
            <li><span className="font-medium text-text-main">{translate("Router")}</span> {translate("— decision model analyzes user prompt and selects the best-suited member model to answer (fast, capability-aware routing)")}</li>
          </ul>
        </div>
        <Button icon="add" onClick={() => setShowCreateModal(true)} className="w-full sm:w-auto whitespace-nowrap">
          Create Combo
        </Button>
      </div>

      {/* Combos List */}
      {combos.length === 0 ? (
        <Card>
          <div className="text-center py-12">
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-primary/10 text-primary mb-4">
              <span className="material-symbols-outlined text-[32px]">layers</span>
            </div>
            <p className="text-text-main font-medium mb-1">No combos yet</p>
            <p className="text-sm text-text-muted mb-4">Create model combos with fallback support</p>
            <Button icon="add" onClick={() => setShowCreateModal(true)} className="w-full sm:w-auto">
              Create Combo
            </Button>
          </div>
        </Card>
      ) : (
        /* 双栏网格（2xl+）：组合多了以后单列太长。拖拽是 id 语义（拖到目标卡上
           即换位），网格逐行铺排与数组顺序一致，跨列拖放依然成立。 */
        <div className="grid grid-cols-1 gap-4 2xl:grid-cols-2">
          {(() => {
            const sortedCombos = [...combos].sort(buildComboCardComparator({ cardOrder: comboCardOrder }));
            const comboByName = Object.fromEntries(sortedCombos.map((c) => [c.name, c.models]));
            return sortedCombos.map((combo) => (
              <DraggableCard
                key={combo.id}
                cardId={combo.id}
                isDragging={draggingCardId === combo.id}
                isOver={dragOverCardId === combo.id}
                onDragStart={setDraggingCardId}
                onDragOver={setDragOverCardId}
                onDrop={handleCardDrop}
                onDragEnd={() => {
                  setDraggingCardId(null);
                  setDragOverCardId(null);
                }}
              >
                <ComboCard
                  combo={combo}
                  getCaps={getCaps}
                  comboByName={comboByName}
                  activeProviders={activeProviders}
                  copied={copied}
                  onCopy={copy}
                  onEdit={() => setEditingCombo(combo)}
                  onDelete={() => handleDelete(combo.id)}
                  onPinToTop={handlePinToTop}
                  strategy={comboStrategies[combo.name] || {}}
                  defaultStrategy={defaultStrategy}
                  onSetStrategy={(patch) => handleSetComboStrategy(combo.name, patch)}
                />
              </DraggableCard>
            ));
          })()}
        </div>
      )}

      {/* Capacity Adapter */}
      <CapacityAdapterSection
        capacityAdapter={capacityAdapter}
        onChange={handleSetCapacityAdapter}
        activeProviders={activeProviders}
        getCaps={getCaps}
      />

      {/* Create Modal - Use key to force remount and reset state */}
      {showCreateModal && (
        <ComboFormModal
          key="create"
          isOpen={showCreateModal}
          onClose={() => setShowCreateModal(false)}
          onSave={handleCreate}
          activeProviders={activeProviders}
        />
      )}

      {editingCombo && (
        <ComboFormModal
          key={editingCombo.id}
          isOpen={!!editingCombo}
          combo={editingCombo}
          onClose={() => setEditingCombo(null)}
          onSave={(data) => handleUpdate(editingCombo.id, data)}
          activeProviders={activeProviders}
        />
      )}

      {/* Confirm Delete Modal */}
      <ConfirmModal
        isOpen={!!confirmState}
        onClose={() => setConfirmState(null)}
        onConfirm={confirmState?.onConfirm}
        title={confirmState?.title || "Confirm"}
        message={confirmState?.message}
        variant="danger"
      />
    </div>
  );
}

const fmtK = (n) => {
  if (!n) return "?";
  if (n >= 1000000) {
    const m = n / 1000000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  return `${Math.round(n / 1000)}k`;
};

// Labels go through translate() — Select renders option.label verbatim.
const STRATEGY_OPTIONS = [
  { value: "fallback", label: "Fallback — try in order" },
  { value: "round-robin", label: "Round Robin — rotate" },
  { value: "fusion", label: "Fusion — panel + judge" },
  { value: "router", label: "Router — decision model picks member" },
];

function ComboCard({ combo, getCaps, comboByName = {}, activeProviders = [], copied, onCopy, onEdit, onDelete, onPinToTop, strategy = {}, defaultStrategy, onSetStrategy }) {
  const [showJudgeSelect, setShowJudgeSelect] = useState(false);
  const [showRouterSelect, setShowRouterSelect] = useState(false);
  const current = strategy.fallbackStrategy || defaultStrategy;
  const judge = strategy.judgeModel || "";
  const isFusion = current === "fusion";
  const isRouter = current === "router";
  const routerModel = strategy.routerModel || "";
  // The synced catalog is server-only, so resolving here would fall back to the
  // generic patterns and under-report the limits. getCaps carries the server's
  // answer for /api/models; the local tables still own tools/pdf/thinking*.
  const comboCaps = aggregateComboCapabilities(combo.models, comboByName, getCaps);

  return (
    // h-full：双栏网格下同排两张卡等高（grid item 默认拉伸，Card 撑满壳层）
    <Card padding="sm" className="group h-full">
      <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-1 items-start gap-3 sm:items-center">
          <div className="size-8 rounded-lg bg-primary/10 flex items-center justify-center shrink-0">
            <span className="material-symbols-outlined text-primary text-[18px]">layers</span>
          </div>
          <div className="min-w-0 flex-1">
            <code className="block truncate font-mono text-sm font-medium">{combo.name}</code>
            {/* Read-only summary: the card deliberately caps the chip list at 3
                with a "+N more" tail — every model is editable in the edit modal.
                Chips show the display name (Qwen4-Max-Preview) with the raw id
                in the tooltip — bare ids like qdc/qmodel_latest read as noise. */}
            <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1">
              {combo.models.length === 0 ? (
                <span className="text-xs text-text-muted italic">{translate("No models")}</span>
              ) : (
                combo.models.slice(0, 3).map((model, index) => {
                  const slashIdx = model.indexOf("/");
                  const provider = slashIdx > 0 ? model.slice(0, slashIdx) : "";
                  const bare = slashIdx > 0 ? model.slice(slashIdx + 1) : model;
                  const display = modelDisplayName(provider, bare);
                  return (
                    <code key={index} className="inline-flex items-center gap-1 rounded bg-black/5 px-1.5 py-0.5 font-mono text-xs text-text-muted dark:bg-white/5" title={model}>
                      <span>{display}</span>
                      <CapacityBadges caps={
                        comboByName[model]
                          ? aggregateComboCapabilities(comboByName[model], comboByName, getCaps)
                          : getCaps?.(model)
                      } />
                    </code>
                  );
                })
              )}
              {combo.models.length > 3 && (
                <span className="text-[10px] text-text-muted" title={combo.models.slice(3).join("\n")}>
                  +{combo.models.length - 3} {translate("more")}
                </span>
              )}
            </div>
            {comboCaps && (
              <div className="mt-1 flex items-center gap-2 text-[10px] text-text-muted">
                <span>ctx {fmtK(comboCaps.contextWindow)}</span>
                <span className="opacity-40">·</span>
                <span>max {fmtK(comboCaps.maxOutput)}</span>
              </div>
            )}
            {/* Fusion: judge picker (Auto = first model) */}
            {isFusion && (
              <div className="mt-2 flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="text-[11px] font-medium text-text-muted">Judge</span>
                <button
                  onClick={() => setShowJudgeSelect(true)}
                  className="inline-flex max-w-full items-center gap-1 rounded border border-dashed border-primary/40 px-1.5 py-0.5 font-mono text-[11px] text-primary hover:border-primary hover:bg-primary/5 transition-colors"
                  title="Pick the model that fuses panel answers"
                >
                  <span className="material-symbols-outlined text-[13px]">gavel</span>
                  <span className="truncate">{judge || `Auto — ${combo.models[0] || "first model"}`}</span>
                </button>
                {judge && (
                  <button
                    onClick={() => onSetStrategy({ judgeModel: "" })}
                    className="p-0.5 rounded text-text-muted hover:text-red-500 hover:bg-red-500/10 transition-colors"
                    title="Reset judge to Auto"
                  >
                    <span className="material-symbols-outlined text-[13px]">close</span>
                  </button>
                )}
              </div>
            )}
            {/* Router: decision-model picker (issue #73). Required — without a
                decision model the strategy degrades to plain fallback, so the
                empty state is surfaced, not hidden. */}
            {isRouter && (
              <div className="mt-2 flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="text-[11px] font-medium text-text-muted">Router</span>
                <button
                  onClick={() => setShowRouterSelect(true)}
                  className={cn(
                    "inline-flex max-w-full items-center gap-1 rounded border border-dashed px-1.5 py-0.5 font-mono text-[11px] transition-colors",
                    routerModel
                      ? "border-primary/40 text-primary hover:border-primary hover:bg-primary/5"
                      : "border-amber-500/50 text-amber-600 dark:text-amber-400 hover:border-amber-500"
                  )}
                  title={routerModel
                    ? "Pick the decision model that selects the answering member"
                    : "No decision model set — the combo falls back to the normal order"}
                >
                  <span className="material-symbols-outlined text-[13px]">alt_route</span>
                  <span className="truncate">{routerModel || translate("Select decision model")}</span>
                </button>
                {routerModel && (
                  <button
                    onClick={() => onSetStrategy({ routerModel: "" })}
                    className="p-0.5 rounded text-text-muted hover:text-red-500 hover:bg-red-500/10 transition-colors"
                    title="Clear decision model (falls back to normal order)"
                  >
                    <span className="material-symbols-outlined text-[13px]">close</span>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Actions */}
        <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center sm:gap-3 sm:shrink-0">
          {/* Strategy selector — always visible */}
          <div className="w-full sm:w-[200px]">
            <RoutingStrategySelect
              layer="combo"
              options={STRATEGY_OPTIONS}
              value={current}
              onChange={(e) => onSetStrategy({ fallbackStrategy: e.target.value })}
              selectClassName="py-1.5 text-xs"
            />
            {/* Issue #10: opt-in empty-answer fallback. Fusion has its own quality
                pipeline (panel + judge), so the toggle only shows for fallback/RR. */}
            {current !== "fusion" && (
              <label
                className="mt-1 flex cursor-pointer items-center gap-1.5 text-[11px] text-text-muted"
                title={translate("When the model returns an empty answer (content filter or zero output), fall through to the next model. The abandoned attempt still consumes its input tokens.")}
              >
                <Toggle
                  size="sm"
                  checked={!!strategy.retryOnEmpty}
                  onChange={(v) => onSetStrategy({ retryOnEmpty: v })}
                />
                <span>{translate("Retry on empty")}</span>
              </label>
            )}
            {/* Per-combo sticky window (minutes): overrides the global idle window
                while this combo is round-robin. Empty = use the global setting.
                Session rotation uses this window only for unidentified requests. */}
            {(current === "round-robin" || current === SESSION_ROUND_ROBIN) && (
              <label
                className="mt-1 flex items-center gap-1.5 text-[11px] text-text-muted"
                title={translate(
                  current === SESSION_ROUND_ROBIN
                    ? "Requests with a session identifier stick to their model for 30 idle minutes regardless of this field; it only applies to requests without a session identifier, which fall back to time-based rotation. Empty = use the global setting (Settings page)."
                    : "Minutes this combo keeps answering with the same model while active; after the idle window it rotates to the next. Empty = use the global setting (Settings page)."
                )}
              >
                <span className="material-symbols-outlined text-[13px]">schedule</span>
                <input
                  type="number"
                  min="0.5"
                  step="0.5"
                  value={strategy.stickyWindowMinutes ?? ""}
                  placeholder={translate("global")}
                  onChange={(e) => {
                    const v = e.target.value;
                    onSetStrategy({ stickyWindowMinutes: v === "" ? null : parseFloat(v) || null });
                  }}
                  className="w-14 rounded border border-border bg-transparent px-1 py-0.5 text-center text-[11px] text-text-main focus:border-primary focus:outline-none"
                />
                <span>min</span>
              </label>
            )}
          </div>

          <div className="grid grid-cols-4 gap-1 sm:flex">
            <button
              onClick={(e) => { e.stopPropagation(); onPinToTop?.(combo.id); }}
              className="flex flex-col items-center rounded px-2 py-1 text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5"
              title={translate("Pin to top")}
            >
              <span className="material-symbols-outlined text-[18px]">vertical_align_top</span>
              <span className="text-[10px] leading-tight">{translate("Pin to top")}</span>
            </button>
            <button
              onClick={(e) => { e.stopPropagation(); onCopy(combo.name, `combo-${combo.id}`); }}
              className="flex flex-col items-center rounded px-2 py-1 text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5"
              title="Copy combo name"
            >
              <span className="material-symbols-outlined text-[18px]">
                {copied === `combo-${combo.id}` ? "check" : "content_copy"}
              </span>
              <span className="text-[10px] leading-tight">Copy</span>
            </button>
            <button
              onClick={onEdit}
              className="flex flex-col items-center rounded px-2 py-1 text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5"
              title="Edit"
            >
              <span className="material-symbols-outlined text-[18px]">edit</span>
              <span className="text-[10px] leading-tight">Edit</span>
            </button>
            <button
              onClick={onDelete}
              className="flex flex-col items-center rounded px-2 py-1 text-red-500 transition-colors hover:bg-red-500/10"
              title="Delete"
            >
              <span className="material-symbols-outlined text-[18px]">delete</span>
              <span className="text-[10px] leading-tight">Delete</span>
            </button>
          </div>
        </div>
      </div>

      {/* Judge model picker (single-select; combo members make natural judges too) */}
      {showJudgeSelect && (
        <ModelSelectModal
          isOpen={showJudgeSelect}
          onClose={() => setShowJudgeSelect(false)}
          onSelect={(m) => { onSetStrategy({ judgeModel: m?.value || "" }); setShowJudgeSelect(false); }}
          activeProviders={activeProviders}
          title="Select Judge Model"
          addedModelValues={judge ? [judge] : []}
          closeOnSelect={true}
        />
      )}

      {/* Router decision-model picker (issue #73): decision lane only — a
          System One model picks the answering member and never answers itself,
          so the picker lists exactly kind:"systemone" rows. */}
      {showRouterSelect && (
        <ModelSelectModal
          isOpen={showRouterSelect}
          onClose={() => setShowRouterSelect(false)}
          onSelect={(m) => { onSetStrategy({ routerModel: m?.value || "" }); setShowRouterSelect(false); }}
          activeProviders={activeProviders}
          kindFilter="systemone"
          title={translate("Select Decision Model")}
          addedModelValues={routerModel ? [routerModel] : []}
          closeOnSelect={true}
        />
      )}
    </Card>
  );
}

function CapacityAdapterSection({ capacityAdapter, onChange, activeProviders, getCaps }) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <p className="text-sm font-medium">{translate("Vision Adapter")}</p>
          <p className="text-xs text-text-muted mt-0.5">
            {translate("Your model can't read image/audio? Auto-switches to a model in the pool below.")}
          </p>
          <ul className="mt-1.5 text-[11px] text-text-muted flex flex-col gap-0.5">
            <li><span className="font-medium text-text-main">Vision</span> — {translate("Images")} (png, jpg, webp, …)</li>
            <li><span className="font-medium text-text-main">Audio</span> — {translate("Audio input")}</li>
          </ul>
        </div>
      </div>
      <div className="flex flex-col gap-4">
        {CAPACITY_ADAPTER_CAPS.map((cap) => (
          <CapacityAdapterCap
            key={cap.key}
            cap={cap}
            entry={capacityAdapter[cap.key] || EMPTY_CAP_ENTRY}
            onChange={(entry) => onChange({ ...capacityAdapter, [cap.key]: entry })}
            activeProviders={activeProviders}
            getCaps={getCaps}
          />
        ))}
      </div>
    </div>
  );
}

function CapacityAdapterCap({ cap, entry, onChange, activeProviders, getCaps }) {
  const [showModelSelect, setShowModelSelect] = useState(false);
  const { enabled, roundRobin, models } = entry;

  const patch = (p) => onChange({ ...entry, ...p });

  const handleAdd = (model) => {
    if (models.includes(model.value)) return;
    patch({ models: [...models, model.value] });
  };

  // Modal checkbox unselect — keep the pool in sync, never empty (the adapter
  // falls back to the free default when the last model leaves).
  const handleDeselect = (model) => {
    const next = models.filter((m) => m !== model.value);
    patch({ models: next.length === 0 ? [DEFAULT_FALLBACK_MODEL] : next });
  };

  const handleRemove = (index) => {
    const next = models.filter((_, i) => i !== index);
    patch({ models: next.length === 0 ? [DEFAULT_FALLBACK_MODEL] : next });
  };

  const handleMove = (index, delta) => {
    const target = index + delta;
    if (target < 0 || target >= models.length) return;
    const next = [...models];
    [next[index], next[target]] = [next[target], next[index]];
    patch({ models: next });
  };

  return (
    <Card padding="sm" className={`group ${!enabled ? "opacity-50" : ""}`}>
      <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        {/* Master toggle + icon + label */}
        <div className="flex min-w-0 flex-1 items-start gap-2.5 sm:items-center">
          <Toggle
            checked={enabled}
            onChange={(v) => patch({ enabled: v })}
            aria-label={`${translate("Enable")} ${cap.label} ${translate("adapter")}`}
          />
          <div className="size-8 rounded-lg bg-primary/10 flex items-center justify-center shrink-0">
            <span className="material-symbols-outlined text-primary text-[18px]">{cap.icon}</span>
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <code className="font-mono text-sm font-medium">{cap.label}</code>
              <span className="text-[10px] text-text-muted">— {translate(cap.desc)}</span>
            </div>
          </div>
        </div>

        {/* Actions: Round-robin toggle + Add Model */}
        <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center sm:gap-3 sm:shrink-0">
          <label className="flex items-center gap-1.5 text-xs text-text-muted cursor-pointer select-none">
            <Toggle
              checked={roundRobin}
              onChange={(v) => patch({ roundRobin: v })}
              disabled={!enabled}
              aria-label={`${translate("Round-robin")} ${cap.label} ${translate("adapter")}`}
            />
            <span>{translate("Round")}</span>
          </label>
          <Button
            icon="add"
            variant="ghost"
            size="sm"
            onClick={() => setShowModelSelect(true)}
            disabled={!enabled}
            title={`${translate("Add Model")} — ${cap.label}`}
          >
            {translate("Add Model")}
          </Button>
        </div>
      </div>

      {/* Model pool table — the adapter's editor. One row per model with its
          priority explicit, so long pools stay readable and reorderable (the
          old hover-revealed chips cramped both). */}
      {models.length === 0 ? (
        <div className="mt-3 py-2 text-center text-xs text-text-muted italic">
          {translate("No models in pool")} ({translate("will fallback to")} <code className="font-mono">{DEFAULT_FALLBACK_MODEL}</code>)
        </div>
      ) : (
        <div className="mt-3 overflow-hidden rounded-lg border border-border/50">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-border/40 bg-black/[0.02] text-text-muted dark:bg-white/[0.02]">
                <th className="w-12 px-3 py-1.5 text-center font-medium">#</th>
                <th className="px-3 py-1.5 font-medium">{translate("Model")}</th>
                <th className="w-24 px-3 py-1.5 text-center font-medium">{translate("Order")}</th>
                <th className="w-12 px-3 py-1.5 text-right"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/30 font-mono">
              {models.map((model, index) => (
                <tr key={`${model}-${index}`} className="transition-colors hover:bg-black/[0.02] dark:hover:bg-white/[0.02]">
                  <td className="px-3 py-2 text-center font-sans text-[11px] text-text-muted">
                    #{index + 1}
                  </td>
                  <td className="px-3 py-2 text-text-main">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="truncate" title={model}>
                        {(() => {
                          const slashIdx = model.indexOf("/");
                          const provider = slashIdx > 0 ? model.slice(0, slashIdx) : "";
                          const bare = slashIdx > 0 ? model.slice(slashIdx + 1) : model;
                          const display = modelDisplayName(provider, bare);
                          return display !== model ? (
                            <>
                              <span className="font-sans">{display}</span>
                              <span className="text-[10px] text-text-muted">{model}</span>
                            </>
                          ) : model;
                        })()}
                      </span>
                      <CapacityBadges caps={getCaps?.(model)} />
                      {model === DEFAULT_FALLBACK_MODEL && (
                        <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 font-sans text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
                          free default
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex items-center justify-center gap-1">
                      <button
                        type="button"
                        onClick={() => handleMove(index, -1)}
                        disabled={!enabled || index === 0}
                        className={`rounded p-1 transition-colors ${
                          !enabled || index === 0
                            ? "cursor-not-allowed text-text-muted/20"
                            : "text-text-muted hover:bg-black/5 hover:text-primary dark:hover:bg-white/5"
                        }`}
                        title={translate("Move up")}
                      >
                        <span className="material-symbols-outlined text-[16px] leading-none">arrow_upward</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleMove(index, 1)}
                        disabled={!enabled || index === models.length - 1}
                        className={`rounded p-1 transition-colors ${
                          !enabled || index === models.length - 1
                            ? "cursor-not-allowed text-text-muted/20"
                            : "text-text-muted hover:bg-black/5 hover:text-primary dark:hover:bg-white/5"
                        }`}
                        title={translate("Move down")}
                      >
                        <span className="material-symbols-outlined text-[16px] leading-none">arrow_downward</span>
                      </button>
                    </div>
                  </td>
                  <td className="px-3 py-2 text-right">
                    <button
                      type="button"
                      onClick={() => handleRemove(index)}
                      disabled={!enabled}
                      className={`rounded p-1 transition-colors ${
                        !enabled
                          ? "cursor-not-allowed text-text-muted/20"
                          : "text-text-muted hover:bg-red-500/10 hover:text-red-500"
                      }`}
                      title={translate("Remove model")}
                    >
                      <span className="material-symbols-outlined text-[16px] leading-none">close</span>
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {showModelSelect && (
        <ModelSelectModal
          isOpen={showModelSelect}
          onClose={() => setShowModelSelect(false)}
          onSelect={handleAdd}
          onDeselect={handleDeselect}
          activeProviders={activeProviders}
          title={`Add ${cap.label} Model`}
          addedModelValues={models}
          capFilter={cap.key}
          closeOnSelect={false}
        />
      )}
    </Card>
  );
}

function ModelItem({ id, index, model, isFirst, isLast, disabled, onEdit, onMoveUp, onMoveDown, onRemove, onToggleDisabled }) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useSortable({ id });
  const style = {
    transform: CSS.Transform.toString(transform),
    // no transition — prevents the CSS settle animation fighting React's re-render on drop
    opacity: isDragging ? 0.4 : 1,
    zIndex: isDragging ? 999 : undefined,
  };
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(model);
  const commit = () => {
    const trimmed = draft.trim();
    if (trimmed && trimmed !== model) onEdit(trimmed);
    else setDraft(model);
    setEditing(false);
  };

  const handleKeyDown = (e) => {
    if (e.key === "Enter") commit();
    if (e.key === "Escape") { setDraft(model); setEditing(false); }
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={`group flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1 bg-black/[0.02] hover:bg-black/[0.04] dark:bg-white/[0.02] dark:hover:bg-white/[0.04] transition-colors ${isDragging ? "shadow-md ring-1 ring-primary/30" : ""}`}
    >
      {/* Drag handle */}
      <button
        {...attributes}
        {...listeners}
        type="button"
        className="cursor-grab touch-none p-0.5 rounded text-text-muted hover:text-primary active:cursor-grabbing shrink-0"
        title="Drag to reorder"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
          <circle cx="9" cy="4" r="2"/><circle cx="15" cy="4" r="2"/>
          <circle cx="9" cy="12" r="2"/><circle cx="15" cy="12" r="2"/>
          <circle cx="9" cy="20" r="2"/><circle cx="15" cy="20" r="2"/>
        </svg>
      </button>

      {/* Enable/disable toggle (issue #91 方案 A)：禁用置灰保留排序位，调度展开时跳过 */}
      <button
        type="button"
        onClick={onToggleDisabled}
        className={`shrink-0 rounded p-0.5 transition-colors ${disabled ? "text-text-muted/30 hover:text-text-muted" : "text-emerald-500 hover:bg-emerald-500/10"}`}
        title={disabled ? translate("Disabled — scheduler skips this entry (click to enable)") : translate("Enabled (click to disable without removing)")}
      >
        <span className="material-symbols-outlined text-[14px]">{disabled ? "toggle_off" : "toggle_on"}</span>
      </button>

      {/* Index badge */}
      <span className={`text-[10px] font-medium w-3 text-center shrink-0 ${disabled ? "text-text-muted/30" : "text-text-muted"}`}>{index + 1}</span>

      {/* Inline editable model value — display name (Qwen4-Max-Preview) with the
          raw routed id as small print; the id stays the source of truth on edit. */}
      {editing ? (
        <input
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={handleKeyDown}
          className="min-w-0 flex-1 rounded border border-primary/40 bg-white px-1.5 py-0.5 font-mono text-xs text-text-main outline-none dark:bg-black/20"
        />
      ) : (
        <div
          className={`min-w-0 flex-1 cursor-text truncate rounded px-1.5 py-0.5 font-mono text-xs hover:bg-black/5 dark:hover:bg-white/5 ${disabled ? "text-text-muted/40 line-through" : "text-text-main"}`}
          onClick={() => setEditing(true)}
          title={`${translate("Click to edit")} — ${model}`}
        >
          {(() => {
            const slashIdx = model.indexOf("/");
            const provider = slashIdx > 0 ? model.slice(0, slashIdx) : "";
            const bare = slashIdx > 0 ? model.slice(slashIdx + 1) : model;
            const display = modelDisplayName(provider, bare);
            return display !== model ? (
              <>
                <span className="font-sans">{display}</span>
                <span className="ml-1 text-[10px] text-text-muted">{model}</span>
              </>
            ) : model;
          })()}
        </div>
      )}

      {/* Priority arrows */}
      <div className="flex shrink-0 items-center gap-0.5">
        <button
          onClick={onMoveUp}
          disabled={isFirst}
          className={`p-0.5 rounded ${isFirst ? "text-text-muted/20 cursor-not-allowed" : "text-text-muted hover:text-primary hover:bg-black/5 dark:hover:bg-white/5"}`}
          title="Move up"
        >
          <span className="material-symbols-outlined text-[12px]">arrow_upward</span>
        </button>
        <button
          onClick={onMoveDown}
          disabled={isLast}
          className={`p-0.5 rounded ${isLast ? "text-text-muted/20 cursor-not-allowed" : "text-text-muted hover:text-primary hover:bg-black/5 dark:hover:bg-white/5"}`}
          title="Move down"
        >
          <span className="material-symbols-outlined text-[12px]">arrow_downward</span>
        </button>
      </div>

      {/* Remove */}
      <button
        onClick={onRemove}
        className="p-0.5 hover:bg-red-500/10 rounded text-text-muted hover:text-red-500 transition-all"
        title="Remove"
      >
        <span className="material-symbols-outlined text-[12px]">close</span>
      </button>
    </div>
  );
}

function ComboFormModal({ isOpen, combo, onClose, onSave, activeProviders, kindFilter = null }) {
  // Initialize state with combo values - key prop on parent handles reset on remount
  const [name, setName] = useState(combo?.name || "");
  const [models, setModels] = useState(combo?.models || []);
  // 旁挂禁用清单（issue #91 方案 A）：models 保序，禁用 id 存这里
  const [disabledModels, setDisabledModels] = useState(
    Array.isArray(combo?.disabledModels) ? combo.disabledModels.filter((m) => (combo?.models || []).includes(m)) : []
  );

  const [showModelSelect, setShowModelSelect] = useState(false);
  const [saving, setSaving] = useState(false);
  const [nameError, setNameError] = useState("");
  const [modelAliases, setModelAliases] = useState({});
  // 创建/更新方式：快速按能力生成，高级使用原有手动排序和禁用控件。
  const [editorMode, setEditorMode] = useState("advanced");
  // 快速模式的目标能力。
  const [quickCapability, setQuickCapability] = useState("text");
  // 快速生成中的状态和反馈。
  const [quickLoading, setQuickLoading] = useState(false);
  const [quickMessage, setQuickMessage] = useState("");
  const [quickPreview, setQuickPreview] = useState(null);

  // 请求能力候选并填入草稿，不直接保存组合。
  const generateQuickDraft = () => {
    // 防止重复点击。
    if (quickLoading) return;
    // 进入加载状态并清空旧反馈。
    setQuickLoading(true);
    setQuickMessage("");
    // 调用优化器的只读预览接口。
    fetch("/api/optimizer/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "preview",
        targetCapability: quickCapability,
        // 更新已有组合只重排现有成员；新建只读预览由后端使用真实可路由目录。
        ...(isEdit ? { comboId: combo.id } : { useCatalog: true }),
        name: name.trim() || undefined,
      }),
    }).then(async (response) => {
      // 解析响应，保留后端错误信息。
      const payload = await response.json();
      // 非成功状态抛出可读错误。
      if (!response.ok) throw new Error(payload.error || "生成失败");
      // 保存预览证据。
      setQuickPreview(payload.preview);
      // 新候选排在前面，原成员全部保留且不重复。
      const generated = payload.preview?.models || [];
      // 合并去重，避免快速生成删除用户已有成员。
      setModels((current) => [...new Set([...generated, ...current])]);
      // 提示用户检查后保存。
      setQuickMessage(`已生成 ${generated.length} 个优先候选；请检查后点击${isEdit ? "保存" : "创建"}`);
    }).catch((error) => {
      // 显示生成失败原因。
      setQuickMessage(error.message || "生成失败");
    }).finally(() => {
      // 结束加载状态。
      setQuickLoading(false);
    });
  };

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  // Use stable index-based IDs so duplicates and similar names are handled correctly
  const modelItems = models.map((model, i) => ({ uid: `item-${i}`, model }));

  const handleDragEnd = (event) => {
    const { active, over } = event;
    if (over && active.id !== over.id) {
      const oldIndex = modelItems.findIndex((m) => m.uid === active.id);
      const newIndex = modelItems.findIndex((m) => m.uid === over.id);
      if (oldIndex !== -1 && newIndex !== -1) {
        setModels((prev) => arrayMove(prev, oldIndex, newIndex));
      }
    }
  };

  const fetchModalData = async () => {
    try {
      const aliasesRes = await fetch("/api/models/alias");
      if (!aliasesRes.ok) return;
      const aliasesData = await aliasesRes.json();
      setModelAliases(aliasesData.aliases || {});
    } catch (error) {
      console.error("Error fetching modal data:", error);
    }
  };

  useEffect(() => {
    if (isOpen) fetchModalData();
  }, [isOpen]);

  const validateName = (value) => {
    if (!value.trim()) {
      setNameError("Name is required");
      return false;
    }
    if (!VALID_NAME_REGEX.test(value)) {
      setNameError("Only letters, numbers, -, _ and . allowed");
      return false;
    }
    setNameError("");
    return true;
  };

  const handleNameChange = (e) => {
    const value = e.target.value;
    setName(value);
    if (value) validateName(value);
    else setNameError("");
  };

  const handleAddModel = (model) => {
    if (!models.includes(model.value)) {
      setModels([...models, model.value]);
    }
  };

  const handleDeselectModel = (model) => {
    setModels(models.filter((m) => m !== model.value));
    setDisabledModels(disabledModels.filter((m) => m !== model.value));
  };

  const handleRemoveModel = (index) => {
    const removed = models[index];
    setModels(models.filter((_, i) => i !== index));
    setDisabledModels(disabledModels.filter((m) => m !== removed));
  };

  const handleToggleDisabled = (index) => {
    // 读取被切换的模型。
    const model = models[index];
    // 更新用户手动禁用集合；该配置始终优先于优化器临时策略。
    setDisabledModels(disabledModels.includes(model)
      ? disabledModels.filter((m) => m !== model)
      : [...disabledModels, model]);
  };

  const handleMoveUp = (index) => {
    if (index === 0) return;
    const newModels = [...models];
    [newModels[index - 1], newModels[index]] = [newModels[index], newModels[index - 1]];
    setModels(newModels);
  };

  const handleMoveDown = (index) => {
    if (index === models.length - 1) return;
    const newModels = [...models];
    [newModels[index], newModels[index + 1]] = [newModels[index + 1], newModels[index]];
    setModels(newModels);
  };

  const handleSave = async () => {
    if (!validateName(name)) return;
    setSaving(true);
    await onSave({ name: name.trim(), models, disabledModels, ...(isEdit && combo.updatedAt ? { expectedUpdatedAt: combo.updatedAt } : {}) });
    setSaving(false);
  };

  const isEdit = !!combo;

  return (
    <>
      <Modal
        isOpen={isOpen}
        onClose={onClose}
        title={isEdit ? "Edit Combo" : "Create Combo"}
      >
        <div className="flex flex-col gap-3">
          {/* Name */}
          <div>
            <Input
              label="Combo Name"
              value={name}
              onChange={handleNameChange}
              placeholder="my-combo"
              error={nameError}
            />
            <p className="text-[10px] text-text-muted mt-0.5">
              Only letters, numbers, -, _ and . allowed
            </p>
          </div>

          {/* 快速/高级只是草稿编辑方式，最终都通过同一个保存按钮写入。 */}
          <div className="flex flex-col gap-2 rounded-xl border border-border p-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex rounded-lg bg-surface-2 p-1">
              <button type="button" className={`rounded-md px-3 py-1 text-xs ${editorMode === "quick" ? "bg-primary text-white" : "text-text-muted"}`} onClick={() => setEditorMode("quick")}>快速</button>
              <button type="button" className={`rounded-md px-3 py-1 text-xs ${editorMode === "advanced" ? "bg-primary text-white" : "text-text-muted"}`} onClick={() => setEditorMode("advanced")}>高级</button>
            </div>
            {editorMode === "quick" ? <div className="flex flex-1 flex-col gap-2 sm:flex-row sm:justify-end">
              <select aria-label="快速能力分组" className="h-8 rounded-lg border border-border bg-surface-2 px-2 text-xs text-text-main" value={quickCapability} onChange={(event) => setQuickCapability(event.target.value)}>
                <option value="text">文本对话</option>
                <option value="code">代码生成</option>
                <option value="tool">工具调用</option>
                <option value="structured">结构化输出</option>
                <option value="vision">视觉理解</option>
                <option value="audioInput">音频输入</option>
                <option value="pdf">PDF 理解</option>
              </select>
              <Button size="xs" variant="outline" loading={quickLoading} onClick={generateQuickDraft}>按能力生成草稿</Button>
            </div> : <span className="text-[11px] text-text-muted">高级模式可拖拽排序、添加/移除模型和设置手动禁用</span>}
          </div>
          {editorMode === "quick" ? <div className="rounded-lg bg-surface-2 p-2 text-[11px] leading-5 text-text-muted">
            快速模式只生成草稿，不会直接保存。{isEdit ? "更新时仅重排当前组合成员，原成员不会被删除。" : "新建时从当前可路由模型目录筛选。"}图片生成、TTS、STT、embedding 暂无多模型组合 fallback，不在此列表中。
            {quickMessage ? <div className="mt-1 text-text-main">{quickMessage}</div> : null}
            {quickPreview?.reasons?.length ? <div className="mt-2 max-h-28 space-y-1 overflow-y-auto">{quickPreview.reasons.slice(0, 12).map((reason) => <div key={reason.model}><span className="font-mono text-text-main">{reason.model}</span> · {(reason.evidenceSources || []).join("/")} · {reason.reason}{reason.missingCapabilities?.length ? ` · 缺少 ${reason.missingCapabilities.join(",")}` : ""}</div>)}</div> : null}
          </div> : null}

          {/* Models */}
          <div>
            <label className="text-sm font-medium mb-1.5 block">Models</label>

            {models.length === 0 ? (
              <div className="text-center py-4 border border-dashed border-black/10 dark:border-white/10 rounded-lg bg-black/[0.01] dark:bg-white/[0.01]">
                <span className="material-symbols-outlined text-text-muted text-xl mb-1">layers</span>
                <p className="text-xs text-text-muted">No models added yet</p>
              </div>
            ) : (
            <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd} modifiers={[restrictToVerticalAxis, restrictToParentElement]}>
              <SortableContext items={modelItems.map((m) => m.uid)} strategy={verticalListSortingStrategy}>
                <div className="flex max-h-[55vh] min-w-0 flex-col gap-1 overflow-y-auto sm:max-h-[350px]">
                  {modelItems.map(({ uid, model }, index) => (
                    <ModelItem
                      key={uid}
                      id={uid}
                      index={index}
                      model={model}
                      isFirst={index === 0}
                      isLast={index === modelItems.length - 1}
                      disabled={disabledModels.includes(model)}
                      onEdit={(newVal) => {
                        const updated = [...models];
                        updated[index] = newVal;
                        setModels(updated);
                        // 禁用清单记的是 id——改名时同步，否则禁用状态静默丢失
                        if (disabledModels.includes(model)) {
                          setDisabledModels(disabledModels.map((m) => (m === model ? newVal : m)));
                        }
                      }}
                      onMoveUp={() => handleMoveUp(index)}
                      onMoveDown={() => handleMoveDown(index)}
                      onRemove={() => handleRemoveModel(index)}
                      onToggleDisabled={() => handleToggleDisabled(index)}
                    />
                  ))}
                </div>
              </SortableContext>
            </DndContext>
            )}

            {/* 快速模式只展示草稿顺序；精细操作切换到高级模式。 */}
            {editorMode === "advanced" && <button
              onClick={() => setShowModelSelect(true)}
              className="w-full mt-2 py-2 border border-dashed border-black/10 dark:border-white/10 rounded-lg text-xs text-primary font-medium hover:text-primary hover:border-primary/50 transition-colors flex items-center justify-center gap-1"
            >
              <span className="material-symbols-outlined text-[16px]">add</span>
              Add Model
            </button>}
          </div>

          {/* Actions */}
          <div className="flex flex-col gap-2 pt-1 sm:flex-row">
            <Button onClick={onClose} variant="ghost" fullWidth size="sm">
              Cancel
            </Button>
            <Button
              onClick={handleSave}
              fullWidth
              size="sm"
              disabled={!name.trim() || !!nameError || saving}
            >
              {saving ? "Saving..." : isEdit ? "Save" : "Create"}
            </Button>
          </div>
        </div>
      </Modal>

      {/* Model Select Modal */}
      {showModelSelect && (
        <ModelSelectModal
          isOpen={showModelSelect}
          onClose={() => setShowModelSelect(false)}
          onSelect={handleAddModel}
          onDeselect={handleDeselectModel}
          activeProviders={activeProviders}
          modelAliases={modelAliases}
          title="Add Model to Combo"
          kindFilter={kindFilter}
          addedModelValues={models}
          closeOnSelect={false}
        />
      )}
    </>
  );
}
