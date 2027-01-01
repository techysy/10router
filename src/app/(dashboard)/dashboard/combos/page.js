"use client";

import { useState, useEffect, useCallback } from "react";
import { Card, Button, Modal, CardSkeleton, ModelSelectModal, ConfirmModal, CapacityBadges, Toggle, ComboFormModal } from "@/shared/components";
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
  const [diagnosingCombo, setDiagnosingCombo] = useState(null);
  const [actionError, setActionError] = useState("");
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

  // Declared before the mount effect that schedules it: react-hooks/immutability
  // flags an access that precedes the declaration.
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

  // Deferred fetch (same shape as ConnectionsCard): calling it synchronously in an
  // effect body trips react-hooks/set-state-in-effect.
  useEffect(() => {
    const t = setTimeout(fetchData, 0);
    return () => clearTimeout(t);
  }, []);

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
    setActionError("");
    try {
      const res = await fetch("/api/combos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      });
      if (res.ok) {
        await fetchData();
        setShowCreateModal(false);
        return null;
      }
      const err = await res.json().catch(() => ({}));
      const msg = err.error || "Failed to create combo";
      setActionError(msg);
      return { error: msg };
    } catch (error) {
      const msg = error?.message || "Failed to create combo";
      setActionError(msg);
      return { error: msg };
    }
  };

  const handleUpdate = async (id, data) => {
    setActionError("");
    try {
      const res = await fetch(`/api/combos/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      });
      if (res.ok) {
        await fetchData();
        setEditingCombo(null);
        return null;
      }
      const err = await res.json().catch(() => ({}));
      const msg = err.error || "Failed to update combo";
      setActionError(msg);
      return { error: msg };
    } catch (error) {
      const msg = error?.message || "Failed to update combo";
      setActionError(msg);
      return { error: msg };
    }
  };

  const handleDelete = async (id) => {
    const target = combos.find((c) => c.id === id);
    setConfirmState({
      title: "Delete Combo",
      message: "Delete this combo?",
      onConfirm: async () => {
        setConfirmState(null);
        setActionError("");
        try {
          const res = await fetch(`/api/combos/${id}`, { method: "DELETE" });
          if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            setActionError(err.error || `Failed to delete combo (HTTP ${res.status})`);
            return;
          }
          setCombos((prev) => prev.filter((c) => c.id !== id));
          if (target?.name) {
            setComboStrategies((prev) => {
              const next = { ...prev };
              delete next[target.name];
              return next;
            });
          }
        } catch (error) {
          setActionError(error?.message || "Failed to delete combo");
        }
      }
    });
  };

  // Atomically patch ONE combo's strategy override via comboStrategyPatch
  // (avoids full-map overwrite races across concurrent edits). Reverts local
  // state and surfaces an inline banner when saving fails.
  const handleSetComboStrategy = async (comboName, patch) => {
    const prevStrategies = comboStrategies;
    const next = { ...(prevStrategies[comboName] || {}), ...patch };
    const isDefaultStrategy = !next.fallbackStrategy || next.fallbackStrategy === "fallback";
    const hasExtras = !!next.retryOnEmpty || next.stickyWindowMinutes != null;
    const removeEntry = isDefaultStrategy && !hasExtras && (defaultStrategy === "fallback" || !next.fallbackStrategy);
    const optimistic = { ...prevStrategies };
    if (removeEntry) delete optimistic[comboName];
    else optimistic[comboName] = next;

    setComboStrategies(optimistic);
    setActionError("");
    try {
      const response = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          comboStrategyPatch: {
            [comboName]: removeEntry ? null : next,
          },
        }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    } catch (error) {
      setComboStrategies(prevStrategies);
      setActionError(`${translate("Failed to update combo strategy")}: ${error?.message || error}`);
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

      {/* Inline error banner (replaces silent console.log / alert()) */}
      {actionError && (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400">
          <span>{actionError}</span>
          <button type="button" onClick={() => setActionError("")} className="rounded p-0.5 hover:bg-red-500/10">
            <span className="material-symbols-outlined text-[14px]">close</span>
          </button>
        </div>
      )}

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
                  onDiagnose={() => setDiagnosingCombo(combo)}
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

      {/* Create Modal - unified shared ComboFormModal with sortable rows */}
      {showCreateModal && (
        <ComboFormModal
          key="create"
          isOpen={showCreateModal}
          onClose={() => setShowCreateModal(false)}
          onSave={handleCreate}
          activeProviders={activeProviders}
          sortable={true}
          showDisplayNames={true}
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
          sortable={true}
          showDisplayNames={true}
        />
      )}

      {diagnosingCombo && (
        <ComboDiagnoseModal
          combo={diagnosingCombo}
          isRouter={(comboStrategies[diagnosingCombo.name]?.fallbackStrategy || defaultStrategy) === "router"}
          onClose={() => setDiagnosingCombo(null)}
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

function ComboCard({ combo, getCaps, comboByName = {}, activeProviders = [], copied, onCopy, onEdit, onDelete, onDiagnose, onPinToTop, strategy = {}, defaultStrategy, onSetStrategy }) {
  const [showJudgeSelect, setShowJudgeSelect] = useState(false);
  const [showRouterSelect, setShowRouterSelect] = useState(false);
  const current = strategy.fallbackStrategy || defaultStrategy;
  const judge = strategy.judgeModel || "";
  const isFusion = current === "fusion";
  const isRouter = current === "router";
  const routerModel = strategy.routerModel || "";
  const disabledSet = new Set(Array.isArray(combo.disabledModels) ? combo.disabledModels : []);
  const enabledModels = combo.models.filter((m) => !disabledSet.has(m));
  const disabledCount = combo.models.length - enabledModels.length;
  // Compute aggregated caps over ENABLED members only so a disabled 1M/vision
  // entry doesn't misrepresent the combo's effective capacity.
  const comboCaps = enabledModels.length > 0 ? aggregateComboCapabilities(enabledModels, comboByName, getCaps) : null;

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
                  const isDisabled = disabledSet.has(model);
                  return (
                    <code
                      key={index}
                      className={cn(
                        "inline-flex items-center gap-1 rounded bg-black/5 px-1.5 py-0.5 font-mono text-xs text-text-muted dark:bg-white/5",
                        isDisabled && "line-through opacity-45",
                      )}
                      title={isDisabled ? `${model} (${translate("Disabled")})` : model}
                    >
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
              {disabledCount > 0 && (
                <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400">
                  {disabledCount} {translate("disabled")}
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
                  title={translate("Pick the model that fuses panel answers")}
                >
                  <span className="material-symbols-outlined text-[13px]">gavel</span>
                  <span className="truncate">{judge || `Auto — ${combo.models[0] || "first model"}`}</span>
                </button>
                {judge && (
                  <button
                    onClick={() => onSetStrategy({ judgeModel: "" })}
                    className="p-0.5 rounded text-text-muted hover:text-red-500 hover:bg-red-500/10 transition-colors"
                    title={translate("Reset judge to Auto")}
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
                    ? translate("Pick the decision model that selects the answering member")
                    : translate("No decision model set — the combo falls back to the normal order")}
                >
                  <span className="material-symbols-outlined text-[13px]">alt_route</span>
                  <span className="truncate">{routerModel || translate("Select decision model")}</span>
                </button>
                {routerModel && (
                  <button
                    onClick={() => onSetStrategy({ routerModel: "" })}
                    className="p-0.5 rounded text-text-muted hover:text-red-500 hover:bg-red-500/10 transition-colors"
                    title={translate("Clear decision model (falls back to normal order)")}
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
            {(current === "round-robin" || current === SESSION_ROUND_ROBIN) && (
              <p className="mt-1 text-[11px] leading-4 text-amber-600 dark:text-amber-400">
                {translate("Experimental feature — may be unstable. Use with caution.", "optimizer")}
              </p>
            )}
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

          <div className="grid grid-cols-5 gap-1 sm:flex">
            <button
              onClick={(e) => { e.stopPropagation(); onDiagnose?.(); }}
              className="flex flex-col items-center rounded px-2 py-1 text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5"
              title={translate("Diagnose candidate filtering & routing order")}
            >
              <span className="material-symbols-outlined text-[18px]">troubleshoot</span>
              <span className="text-[10px] leading-tight">{translate("Diagnose")}</span>
            </button>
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
              title={translate("Copy combo name")}
            >
              <span className="material-symbols-outlined text-[18px]">
                {copied === `combo-${combo.id}` ? "check" : "content_copy"}
              </span>
              <span className="text-[10px] leading-tight">{translate("Copy")}</span>
            </button>
            <button
              onClick={onEdit}
              className="flex flex-col items-center rounded px-2 py-1 text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5"
              title={translate("Edit")}
            >
              <span className="material-symbols-outlined text-[18px]">edit</span>
              <span className="text-[10px] leading-tight">{translate("Edit")}</span>
            </button>
            <button
              onClick={onDelete}
              className="flex flex-col items-center rounded px-2 py-1 text-red-500 transition-colors hover:bg-red-500/10"
              title={translate("Delete")}
            >
              <span className="material-symbols-outlined text-[18px]">delete</span>
              <span className="text-[10px] leading-tight">{translate("Delete")}</span>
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
          title={translate("Select Judge Model")}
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

function ComboDiagnoseModal({ combo, isRouter, onClose }) {
  const [prompt, setPrompt] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState(null);

  const runDiagnose = async (runRouter = false) => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch(`/api/combos/${combo.id}/diagnose`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt, runRouter }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setResult(data);
    } catch (e) {
      setError(e?.message || translate("Diagnosis failed"));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const t = setTimeout(() => runDiagnose(false), 0);
    return () => clearTimeout(t);
  }, [combo.id]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <Modal isOpen={true} onClose={onClose} title={`${translate("Diagnose Combo")} — ${combo.name}`}>
      <div className="flex flex-col gap-3 text-xs">
        <div className="flex flex-col gap-1.5">
          <label className="font-medium text-text-main">{translate("Sample prompt (optional)")}</label>
          <textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            rows={2}
            placeholder={translate("Enter a sample user prompt to inspect routing order...")}
            className="w-full rounded-md border border-border bg-transparent px-2.5 py-1.5 font-mono text-xs text-text-main outline-none focus:border-primary"
          />
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" onClick={() => runDiagnose(false)} disabled={loading}>
              {loading ? translate("Checking...") : translate("Preview candidates")}
            </Button>
            {isRouter && (
              <Button size="sm" onClick={() => runDiagnose(true)} disabled={loading}>
                {translate("Dry-run Router")}
              </Button>
            )}
          </div>
        </div>

        {error && (
          <div className="rounded-md border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-red-600 dark:text-red-400">
            {error}
          </div>
        )}

        {result && (
          <div className="flex flex-col gap-2.5">
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-text-muted">
              <span>{translate("Strategy")}: <code className="font-mono text-text-main">{result.comboStrategy ? translate(result.comboStrategy) : "—"}</code></span>
              {/* routerModel survives a strategy switch away from "router" (the override is
                  merged, not replaced) and is inert at runtime unless the strategy is router —
                  only show it when it is actually in effect, same as the card's picker. */}
              {result.comboStrategy === "router" && result.routerModel && (
                <span>{translate("Router")}: <code className="font-mono text-text-main">{result.routerModel}</code></span>
              )}
              {result.requiredCapabilities?.length > 0 && (
                <span>{translate("Capabilities")}: <code className="font-mono text-text-main">{result.requiredCapabilities.join(", ")}</code></span>
              )}
            </div>

            {result.routerDecision && (
              result.routerDecision.picked ? (
                <div className="rounded-md border border-primary/30 bg-primary/5 px-2.5 py-2">
                  <div className="font-medium text-primary">
                    {translate("Router picked")}: <code className="font-mono">{result.routerDecision.picked}</code>
                  </div>
                  {result.routerDecision.meta && (
                    <div className="mt-0.5 text-[11px] text-text-muted">
                      {result.routerDecision.meta.confidence != null && `${translate("conf")} ${result.routerDecision.meta.confidence.toFixed(2)}`}
                      {result.routerDecision.meta.runnerUp && ` · ${translate("next")} ${result.routerDecision.meta.runnerUp}`}
                      {result.routerDecision.meta.runnerUpP != null && ` (${result.routerDecision.meta.runnerUpP.toFixed(2)})`}
                    </div>
                  )}
                </div>
              ) : (
                // Dry-run degraded (picked: null): say why instead of rendering a blank pick.
                // "off" is the default COMBO_ROUTER_DECISION_MODE, where the model is never called.
                <div className="rounded-md border border-amber-500/40 bg-amber-500/5 px-2.5 py-2 text-[11px] text-amber-700 dark:text-amber-300">
                  {result.routerDecision.degradedReason === "off"
                    ? translate("Decision mode is off (COMBO_ROUTER_DECISION_MODE); the router model was not called")
                    : <>{translate("Router picked")}: — <code className="font-mono">{result.routerDecision.degradedReason || "decision_failed"}</code></>}
                </div>
              )
            )}

            <div>
              <div className="mb-1 font-medium text-text-main">
                {translate("Effective order")} ({result.effectiveOrder?.length || 0})
              </div>
              {result.effectiveOrder?.length ? (
                <ol className="flex flex-col gap-1 rounded-md border border-border/50 p-2 font-mono text-[11px]">
                  {result.effectiveOrder.map((m, idx) => (
                    <li key={`${m}-${idx}`} className="flex items-center justify-between gap-2">
                      <span className="truncate">{idx + 1}. {m}</span>
                      <span className="flex shrink-0 gap-1">
                        {result.adapterAdded?.includes(m) && (
                          <span className="rounded bg-blue-500/10 px-1 py-0.5 text-[10px] text-blue-600 dark:text-blue-400">{translate("adapter")}</span>
                        )}
                        {result.cooledModels?.includes(m) && (
                          <span className="rounded bg-amber-500/10 px-1 py-0.5 text-[10px] text-amber-600 dark:text-amber-400">{translate("cooled")}</span>
                        )}
                      </span>
                    </li>
                  ))}
                </ol>
              ) : (
                <div className="rounded-md border border-dashed border-amber-500/40 bg-amber-500/5 px-2.5 py-2 text-amber-700 dark:text-amber-300">
                  {translate("No enabled candidates remain")}
                </div>
              )}
            </div>

            {result.filteredOut?.length > 0 && (
              <div>
                <div className="mb-1 font-medium text-text-main">
                  {translate("Filtered out")} ({result.filteredOut.length})
                </div>
                <ul className="flex flex-col gap-1 rounded-md border border-border/50 p-2 font-mono text-[11px] text-text-muted">
                  {result.filteredOut.map((item, idx) => (
                    <li key={`${item.model}-${idx}`} className="flex items-center justify-between gap-2">
                      <span className="truncate line-through">{item.model}</span>
                      <span className="shrink-0 rounded bg-black/5 px-1.5 py-0.5 font-sans text-[10px] dark:bg-white/10">{translate(item.reason)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        <div className="pt-1">
          <Button variant="ghost" size="sm" fullWidth onClick={onClose}>
            {translate("Close")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
