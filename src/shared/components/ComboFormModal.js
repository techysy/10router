"use client";

import { useState, useEffect } from "react";
import { DndContext, closestCenter, KeyboardSensor, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { restrictToVerticalAxis, restrictToParentElement } from "@dnd-kit/modifiers";
import { translate } from "@/i18n/runtime";
import Modal from "./Modal";
import Input from "./Input";
import Button from "./Button";
import ModelSelectModal from "./ModelSelectModal";
import { cn } from "@/shared/utils/cn";
import { modelDisplayName } from "@/shared/utils/modelDisplayName";

const VALID_NAME_REGEX = /^[a-zA-Z0-9_.\-]+$/;

function ModelLabel({ model, showDisplayNames }) {
  if (!showDisplayNames) return model;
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
}

// Inline editable model row (shared between plain and sortable modes).
// disabled=true 时置灰保留排序位（issue #91 方案 A），调度层展开时跳过。
function ModelItemRow({ index, model, isFirst, isLast, disabled, showDisplayNames, dragHandle, setNodeRef, style, isDragging, onEdit, onMoveUp, onMoveDown, onRemove, onToggleDisabled }) {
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
      className={cn(
        "group flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1 transition-colors",
        "bg-black/[0.02] hover:bg-black/[0.04] dark:bg-white/[0.02] dark:hover:bg-white/[0.04]",
        isDragging && "shadow-md ring-1 ring-primary/30",
      )}
    >
      {dragHandle}
      <button
        type="button"
        onClick={onToggleDisabled}
        className={`shrink-0 rounded p-0.5 transition-colors ${disabled ? "text-text-muted/30 hover:text-text-muted" : "text-emerald-500 hover:bg-emerald-500/10"}`}
        title={disabled ? translate("Disabled — scheduler skips this entry (click to enable)") : translate("Enabled (click to disable without removing)")}
      >
        <span className="material-symbols-outlined text-[14px]">{disabled ? "toggle_off" : "toggle_on"}</span>
      </button>
      <span className={`text-[10px] font-medium w-3 text-center shrink-0 ${disabled ? "text-text-muted/30" : "text-text-muted"}`}>{index + 1}</span>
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
          className={cn(
            "min-w-0 flex-1 cursor-text truncate rounded px-1.5 py-0.5 font-mono text-xs hover:bg-black/5 dark:hover:bg-white/5",
            disabled ? "text-text-muted/40 line-through" : "text-text-main",
          )}
          onClick={() => setEditing(true)}
          title={`${translate("Click to edit")} — ${model}`}
        >
          <ModelLabel model={model} showDisplayNames={showDisplayNames} />
        </div>
      )}
      <div className="flex shrink-0 items-center gap-0.5">
        <button
          type="button"
          onClick={onMoveUp}
          disabled={isFirst}
          className={`p-0.5 rounded ${isFirst ? "text-text-muted/20 cursor-not-allowed" : "text-text-muted hover:text-primary hover:bg-black/5 dark:hover:bg-white/5"}`}
          title={translate("Move up")}
        >
          <span className="material-symbols-outlined text-[12px]">arrow_upward</span>
        </button>
        <button
          type="button"
          onClick={onMoveDown}
          disabled={isLast}
          className={`p-0.5 rounded ${isLast ? "text-text-muted/20 cursor-not-allowed" : "text-text-muted hover:text-primary hover:bg-black/5 dark:hover:bg-white/5"}`}
          title={translate("Move down")}
        >
          <span className="material-symbols-outlined text-[12px]">arrow_downward</span>
        </button>
      </div>
      <button
        type="button"
        onClick={onRemove}
        className="p-0.5 hover:bg-red-500/10 rounded text-text-muted hover:text-red-500 transition-all"
        title={translate("Remove")}
      >
        <span className="material-symbols-outlined text-[12px]">close</span>
      </button>
    </div>
  );
}

function SortableModelItem({ id, ...props }) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useSortable({ id });
  const style = {
    transform: CSS.Transform.toString(transform),
    opacity: isDragging ? 0.4 : 1,
    zIndex: isDragging ? 999 : undefined,
  };
  const dragHandle = (
    <button
      {...attributes}
      {...listeners}
      type="button"
      className="cursor-grab touch-none p-0.5 rounded text-text-muted hover:text-primary active:cursor-grabbing shrink-0"
      title={translate("Drag to reorder")}
    >
      <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
        <circle cx="9" cy="4" r="2" /><circle cx="15" cy="4" r="2" />
        <circle cx="9" cy="12" r="2" /><circle cx="15" cy="12" r="2" />
        <circle cx="9" cy="20" r="2" /><circle cx="15" cy="20" r="2" />
      </svg>
    </button>
  );
  return <ModelItemRow {...props} dragHandle={dragHandle} setNodeRef={setNodeRef} style={style} isDragging={isDragging} />;
}

// Unified Combo create/edit modal (replaces the old duplicate in combos/page.js).
// Supports optional drag-and-drop sorting, friendly model display names,
// forcePrefix, soft-disabled models, and inline save error feedback.
export default function ComboFormModal({
  isOpen,
  combo,
  onClose,
  onSave,
  activeProviders,
  kindFilter = null,
  forcePrefix = "",
  title,
  sortable = false,
  showDisplayNames = false,
}) {
  const initialName = combo?.name
    ? (forcePrefix && combo.name.startsWith(forcePrefix) ? combo.name.slice(forcePrefix.length) : combo.name)
    : "";
  const [name, setName] = useState(initialName);
  const [models, setModels] = useState(combo?.models || []);
  const [disabledModels, setDisabledModels] = useState(
    Array.isArray(combo?.disabledModels) ? combo.disabledModels.filter((m) => (combo?.models || []).includes(m)) : []
  );
  const [showModelSelect, setShowModelSelect] = useState(false);
  const [saving, setSaving] = useState(false);
  const [nameError, setNameError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [modelAliases, setModelAliases] = useState({});

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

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

  useEffect(() => {
    if (!isOpen) return;
    fetch("/api/models/alias")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setModelAliases(d.aliases || {}))
      .catch(() => {});
  }, [isOpen]);

  const validateName = (value) => {
    if (!value.trim()) { setNameError(translate("Name is required")); return false; }
    const full = forcePrefix + value;
    if (!VALID_NAME_REGEX.test(full)) { setNameError(translate("Only letters, numbers, -, _ and . allowed")); return false; }
    setNameError("");
    return true;
  };

  const handleNameChange = (e) => {
    let value = e.target.value;
    if (forcePrefix && value.startsWith(forcePrefix)) value = value.slice(forcePrefix.length);
    setName(value);
    setSaveError("");
    if (value) validateName(value);
    else setNameError("");
  };

  const handleAddModel = (model) => {
    if (!models.includes(model.value)) setModels([...models, model.value]);
  };
  const handleDeselectModel = (model) => {
    setModels(models.filter((m) => m !== model.value));
    setDisabledModels(disabledModels.filter((m) => m !== model.value));
  };
  const handleRemoveModel = (i) => {
    const removed = models[i];
    setModels(models.filter((_, idx) => idx !== i));
    setDisabledModels(disabledModels.filter((m) => m !== removed));
  };
  const handleToggleDisabled = (i) => {
    const model = models[i];
    setDisabledModels(disabledModels.includes(model)
      ? disabledModels.filter((m) => m !== model)
      : [...disabledModels, model]);
  };
  const handleMoveUp = (i) => {
    if (i === 0) return;
    const a = [...models]; [a[i - 1], a[i]] = [a[i], a[i - 1]]; setModels(a);
  };
  const handleMoveDown = (i) => {
    if (i === models.length - 1) return;
    const a = [...models]; [a[i], a[i + 1]] = [a[i + 1], a[i]]; setModels(a);
  };

  const handleSave = async () => {
    if (!validateName(name)) return;
    setSaving(true);
    setSaveError("");
    try {
      const result = await onSave({ name: forcePrefix + name.trim(), models, disabledModels });
      if (result && typeof result === "object" && result.error) {
        setSaveError(result.error);
      }
    } catch (e) {
      setSaveError(e?.message || translate("Failed to save combo"));
    } finally {
      setSaving(false);
    }
  };

  const isEdit = !!combo;

  const renderRow = ({ uid, model }, index) => {
    const rowProps = {
      index,
      model,
      isFirst: index === 0,
      isLast: index === modelItems.length - 1,
      disabled: disabledModels.includes(model),
      showDisplayNames,
      onEdit: (v) => {
        const a = [...models]; a[index] = v; setModels(a);
        // 禁用清单记的是 id——改名时同步，否则禁用状态静默丢失
        if (disabledModels.includes(model)) {
          setDisabledModels(disabledModels.map((m) => (m === model ? v : m)));
        }
      },
      onMoveUp: () => handleMoveUp(index),
      onMoveDown: () => handleMoveDown(index),
      onRemove: () => handleRemoveModel(index),
      onToggleDisabled: () => handleToggleDisabled(index),
    };
    return sortable
      ? <SortableModelItem key={uid} id={uid} {...rowProps} />
      : <ModelItemRow key={uid} {...rowProps} />;
  };

  return (
    <>
      <Modal isOpen={isOpen} onClose={onClose} title={title || (isEdit ? translate("Edit Combo") : translate("Create Combo"))}>
        <div className="flex flex-col gap-3">
          {saveError && (
            <div className="rounded-md border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-xs text-red-600 dark:text-red-400">
              {saveError}
            </div>
          )}

          <div>
            {forcePrefix ? (
              <>
                <label className="text-sm font-medium mb-1 block">{translate("Combo Name")}</label>
                <div className="flex items-stretch">
                  <span className="inline-flex items-center px-2 rounded-l border border-r-0 border-black/10 dark:border-white/10 bg-black/[0.04] dark:bg-white/[0.04] text-text-muted font-mono text-sm">{forcePrefix}</span>
                  <input
                    value={name}
                    onChange={handleNameChange}
                    placeholder="my-combo"
                    className="flex-1 min-w-0 rounded-r border border-black/10 dark:border-white/10 bg-white dark:bg-black/20 px-2 py-1.5 font-mono text-sm outline-none focus:border-primary"
                  />
                </div>
                {nameError && <p className="text-[11px] text-red-500 mt-0.5">{nameError}</p>}
              </>
            ) : (
              <Input label={translate("Combo Name")} value={name} onChange={handleNameChange} placeholder="my-combo" error={nameError} />
            )}
            <p className="text-[10px] text-text-muted mt-0.5">
              {forcePrefix ? `${translate('Auto-prefixed with "{prefix}".').replace("{prefix}", forcePrefix)} ` : ""}{translate("Only letters, numbers, -, _ and . allowed")}
            </p>
          </div>

          <div>
            <label className="text-sm font-medium mb-1.5 block">{translate("Models")}</label>
            {models.length === 0 ? (
              <div className="text-center py-4 border border-dashed border-black/10 dark:border-white/10 rounded-lg bg-black/[0.01] dark:bg-white/[0.01]">
                <span className="material-symbols-outlined text-text-muted text-xl mb-1">layers</span>
                <p className="text-xs text-text-muted">{translate("No models added yet")}</p>
              </div>
            ) : sortable ? (
              <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd} modifiers={[restrictToVerticalAxis, restrictToParentElement]}>
                <SortableContext items={modelItems.map((m) => m.uid)} strategy={verticalListSortingStrategy}>
                  <div className="flex max-h-[55vh] min-w-0 flex-col gap-1 overflow-y-auto sm:max-h-[350px]">
                    {modelItems.map(renderRow)}
                  </div>
                </SortableContext>
              </DndContext>
            ) : (
              <div className="flex max-h-[55vh] min-w-0 flex-col gap-1 overflow-y-auto sm:max-h-[350px]">
                {modelItems.map(renderRow)}
              </div>
            )}
            <button
              type="button"
              onClick={() => setShowModelSelect(true)}
              className="w-full mt-2 py-2 border border-dashed border-black/10 dark:border-white/10 rounded-lg text-xs text-primary font-medium hover:text-primary hover:border-primary/50 transition-colors flex items-center justify-center gap-1"
            >
              <span className="material-symbols-outlined text-[16px]">add</span>
              {translate("Add Model")}
            </button>
          </div>

          <div className="flex flex-col gap-2 pt-1 sm:flex-row">
            <Button onClick={onClose} variant="ghost" fullWidth size="sm">{translate("Cancel")}</Button>
            <Button onClick={handleSave} fullWidth size="sm" disabled={!name.trim() || !!nameError || saving}>
              {saving ? translate("Saving...") : isEdit ? translate("Save") : translate("Create")}
            </Button>
          </div>
        </div>
      </Modal>

      {showModelSelect && (
        <ModelSelectModal
          isOpen={showModelSelect}
          onClose={() => setShowModelSelect(false)}
          onSelect={handleAddModel}
          onDeselect={handleDeselectModel}
          activeProviders={activeProviders}
          modelAliases={modelAliases}
          title={translate("Add Model to Combo")}
          kindFilter={kindFilter}
          addedModelValues={models}
          closeOnSelect={false}
        />
      )}
    </>
  );
}
