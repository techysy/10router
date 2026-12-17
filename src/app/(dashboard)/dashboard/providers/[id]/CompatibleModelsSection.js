"use client";

import { useState } from "react";
import PropTypes from "prop-types";
import { Button } from "@/shared/components";
import { useNotificationStore } from "@/store/notificationStore";
import { getProviderCustomModelRows } from "@/shared/utils/providerCustomModels";
import { translate } from "@/i18n/runtime";
import { CapsEditor } from "./ModelRow";
import { parseUpstreamModelCaps } from "@/shared/utils/upstreamModelCaps";
function CompatibleModelRow({ modelId, fullModel, copied, onCopy, onDeleteAlias, onToggle, enabled = true, onTest, testResult, isTesting, caps, baseCaps, capsPinned, onSaveCaps }) {
  const testStatus = testResult ? (testResult.ok ? "ok" : "error") : null;
  const borderColor = testStatus === "ok"
    ? "border-green-500/40"
    : testStatus === "error"
    ? "border-red-500/40"
    : "border-border";

  const iconColor = testStatus === "ok"
    ? "#22c55e"
    : testStatus === "error"
    ? "#ef4444"
    : undefined;

  return (
    <div className={`flex items-center gap-3 p-3 rounded-lg border ${borderColor} hover:bg-sidebar/50 ${enabled ? "" : "opacity-60"}`}>
      <span
        className="material-symbols-outlined text-base text-text-muted"
        style={iconColor ? { color: iconColor } : undefined}
      >
        {testStatus === "ok" ? "check_circle" : testStatus === "error" ? "cancel" : "smart_toy"}
      </span>
      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium truncate">{modelId}</p>
        <div className="flex items-center gap-1 mt-1">
          <code className="text-xs text-text-muted font-mono bg-sidebar px-1.5 py-0.5 rounded">{fullModel}</code>
          <div className="relative group/btn">
            <button
              onClick={() => onCopy(fullModel, `model-${modelId}`)}
              className="p-0.5 hover:bg-sidebar rounded text-text-muted hover:text-primary"
            >
              <span className="material-symbols-outlined text-sm">
                {copied === `model-${modelId}` ? "check" : "content_copy"}
              </span>
            </button>
            <span className="pointer-events-none absolute top-5 left-1/2 -translate-x-1/2 text-[10px] text-text-muted whitespace-nowrap opacity-0 group-hover/btn:opacity-100 transition-opacity">
              {copied === `model-${modelId}` ? "Copied!" : "Copy"}
            </span>
          </div>
          {onTest && (
            <div className="relative group/btn">
              <button
                onClick={onTest}
                disabled={isTesting}
                className="p-0.5 hover:bg-sidebar rounded text-text-muted hover:text-primary transition-colors"
              >
                <span className="material-symbols-outlined text-sm" style={isTesting ? { animation: "spin 1s linear infinite" } : undefined}>
                  {isTesting ? "progress_activity" : "science"}
                </span>
              </button>
              <span className="pointer-events-none absolute top-5 left-1/2 -translate-x-1/2 text-[10px] text-text-muted whitespace-nowrap opacity-0 group-hover/btn:opacity-100 transition-opacity">
                {isTesting ? "Testing..." : "Test"}
              </span>
            </div>
          )}
        </div>
        {testStatus === "error" && !isTesting && testResult?.error && (
          <p role="status" className="mt-1 break-words text-xs text-red-500">{testResult.error}</p>
        )}
      </div>
      {caps?.contextWindow ? (
        <span className="shrink-0 rounded bg-sidebar px-1.5 py-0.5 font-mono text-[10px] text-text-muted" title={translate("Context window")}>
          {caps.contextWindow >= 1000000
            ? `${(caps.contextWindow / 1000000).toFixed(caps.contextWindow % 1000000 ? 2 : 0)}M`
            : `${Math.round(caps.contextWindow / 1000)}k`} ctx{capsPinned ? " ·" : ""}
        </span>
      ) : null}
      {onSaveCaps && (
        <CapsEditor
          caps={caps}
          baseCaps={baseCaps}
          pinned={capsPinned}
          label={fullModel}
          onSave={onSaveCaps}
        />
      )}
      {onToggle && (
        <button
          onClick={onToggle}
          className={`p-1 rounded ${enabled ? "text-amber-500 hover:bg-amber-50 dark:hover:bg-amber-500/10" : "text-green-600 hover:bg-green-50 dark:hover:bg-green-500/10"}`}
          title={enabled ? "Disable model" : "Activate model"}
        >
          <span className="material-symbols-outlined text-sm">{enabled ? "block" : "restart_alt"}</span>
        </button>
      )}
      <button
        onClick={onDeleteAlias}
        className="p-1 hover:bg-red-50 rounded text-red-500"
        title="Remove model"
      >
        <span className="material-symbols-outlined text-sm">delete</span>
      </button>
    </div>
  );
}

export default function CompatibleModelsSection({ providerStorageAlias, providerDisplayAlias, modelAliases, customModels, copied, onCopy, onDeleteAlias, onAddCustomModel, onToggleCustomModel, onDeleteCustomModel, onBulkCustomModels, connections, isAnthropic, getCaps, getBaseCaps, onSaveCaps, isCapsPinned }) {
  const notify = useNotificationStore();
  const [newModel, setNewModel] = useState("");
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);
  const [testingModelId, setTestingModelId] = useState(null);
  const [modelTestResults, setModelTestResults] = useState({});

  const handleTestModel = async (modelId) => {
    if (testingModelId) return;
    setTestingModelId(modelId);
    try {
      const res = await fetch("/api/models/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: `${providerStorageAlias}/${modelId}` }),
      });
      const data = await res.json().catch(() => ({}));
      const ok = res.ok && data.ok === true;
      setModelTestResults((prev) => ({
        ...prev,
        [modelId]: { ok, error: ok ? null : (data.error || `Model test failed (HTTP ${res.status})`) },
      }));
    } catch (err) {
      setModelTestResults((prev) => ({ ...prev, [modelId]: { ok: false, error: err?.message || "Model test failed" } }));
    } finally {
      setTestingModelId(null);
    }
  };

  const allModels = getProviderCustomModelRows({
    customModels,
    modelAliases,
    providerAlias: providerStorageAlias,
    type: "llm",
  });
  // Fetched/imported custom models default to disabled; split so the disabled
  // ones stay visible and re-activatable instead of silently disappearing.
  const enabledRows = allModels.filter((model) => model.enabled !== false);
  const disabledRows = allModels.filter((model) => model.enabled === false);

  const handleAdd = async () => {
    if (!newModel.trim() || adding) return;
    const modelId = newModel.trim();
    if (allModels.some((model) => model.id === modelId)) {
      notify.warning("Model already exists for this provider.")
      return;
    }

    setAdding(true);
    try {
      await onAddCustomModel(modelId);
      setNewModel("");
    } catch (error) {
      console.log("Error adding model:", error);
    } finally {
      setAdding(false);
    }
  };

  const handleImport = async () => {
    if (importing) return;
    const activeConnection = connections.find((conn) => conn.isActive !== false);
    if (!activeConnection) return;

    setImporting(true);
    try {
      const res = await fetch(`/api/providers/${activeConnection.id}/models`);
      const data = await res.json();
      if (!res.ok) {
        notify.error(data.error || "Failed to import models")
        return;
      }
      const models = data.models || [];
      if (models.length === 0) {
        notify.warning("No models returned from /models.")
        return;
      }
      let importedCount = 0;
      for (const model of models) {
        const modelId = model.id || model.name || model.model;
        if (!modelId) continue;
        // Upstream-reported window/output (when the /models entry carries
        // one) rides into the custom row so /v1/models and combo
        // aggregation pick it up; a manual pin still beats it.
        const caps = parseUpstreamModelCaps(model);
        if (allModels.some((entry) => entry.id === modelId)) {
          // Already known: refresh the auto-detected caps in place,
          // leaving the enabled flag (and any manual pin) untouched.
          if (Object.keys(caps).length > 0) await onAddCustomModel(modelId, undefined, caps);
          continue;
        }
        // Fetched catalog → add disabled; the user enables on demand.
        await onAddCustomModel(modelId, false, caps);
        importedCount += 1;
      }
      if (importedCount === 0) {
        notify.warning("No new models were added.")
      }
    } catch (error) {
      console.log("Error importing models:", error);
    } finally {
      setImporting(false);
    }
  };

  const canImport = connections.some((conn) => conn.isActive !== false);

  // Effective/base caps for one row: the custom row's stored (auto-detected
  // or imported) values are the base a manual pin replaces; getCaps folds
  // the pin in. Keyed by the display prefix — that is the spelling combo
  // members and /v1/models look pins up by.
  const rowCapsProps = (row) => {
    if (!getCaps || !onSaveCaps) return {};
    const key = `${providerDisplayAlias}/${row.id}`;
    const stored = {
      ...(row.contextWindow ? { contextWindow: row.contextWindow } : {}),
      ...(row.maxOutput ? { maxOutput: row.maxOutput } : {}),
    };
    return {
      caps: { ...stored, ...(getCaps(key) || {}) },
      baseCaps: { ...(getBaseCaps ? getBaseCaps(key) || {} : {}), ...stored },
      capsPinned: isCapsPinned ? isCapsPinned(row.id) : false,
      onSaveCaps: (caps) => onSaveCaps(row.id, caps),
    };
  };

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-text-muted">
        Add {isAnthropic ? "Anthropic" : "OpenAI"}-compatible models manually or import them from the /models endpoint.
      </p>

      <div className="flex items-end gap-2 flex-wrap">
        <div className="flex-1 min-w-[240px]">
          <label htmlFor="new-compatible-model-input" className="text-xs text-text-muted mb-1 block">Model ID</label>
          <input
            id="new-compatible-model-input"
            type="text"
            value={newModel}
            onChange={(e) => setNewModel(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && handleAdd()}
            placeholder={isAnthropic ? "claude-3-opus-20240229" : "gpt-4o"}
            className="w-full px-3 py-2 text-sm border border-border rounded-lg bg-surface focus:outline-none focus:border-primary"
          />
        </div>
        <Button size="sm" icon="add" onClick={handleAdd} disabled={!newModel.trim() || adding}>
          {adding ? "Adding..." : "Add"}
        </Button>
        <Button size="sm" variant="secondary" icon="download" onClick={handleImport} disabled={!canImport || importing}>
          {importing ? "Importing..." : "Import from /models"}
        </Button>
      </div>

      {!canImport && (
        <p className="text-xs text-text-muted">
          Add a connection to enable importing models.
        </p>
      )}

      {allModels.length > 0 && onBulkCustomModels && (
        <div className="flex items-center gap-2 text-xs text-text-muted">
          <span>{allModels.length} custom model{allModels.length > 1 ? "s" : ""}</span>
          <span>·</span>
          <button onClick={() => onBulkCustomModels(true)} className="text-primary hover:underline">
            {translate("Enable all")}
          </button>
          <span>·</span>
          <button onClick={() => onBulkCustomModels(false)} className="text-text-muted hover:text-red-500 hover:underline">
            {translate("Disable all")}
          </button>
          <span>— {translate("bulk actions affect what clients see in /v1/models")}</span>
        </div>
      )}

      {enabledRows.length > 0 && (
        <div className="flex flex-col gap-3">
          {enabledRows.map((row) => { const { id, alias, source } = row; return (
            <CompatibleModelRow
              {...rowCapsProps(row)}
              key={`${source}-${providerStorageAlias}/${id}`}
              modelId={id}
              fullModel={`${providerDisplayAlias}/${id}`}
              copied={copied}
              onCopy={onCopy}
              onDeleteAlias={() => source === "custom" ? onDeleteCustomModel(id) : onDeleteAlias(alias)}
              onToggle={source === "custom" && onToggleCustomModel ? () => onToggleCustomModel(id, false) : undefined}
              onTest={connections.length > 0 ? () => handleTestModel(id) : undefined}
              testResult={modelTestResults[id]}
              isTesting={testingModelId === id}
            />
          ); })}
        </div>
      )}

      {/* Disabled models — activate to expose again */}
      {disabledRows.length > 0 && (
        <div className="flex flex-col gap-3">
          <p className="text-xs text-text-muted">Disabled (activate to expose again):</p>
          {disabledRows.map((row) => { const { id, alias, source } = row; return (
            <CompatibleModelRow
              {...rowCapsProps(row)}
              key={`disabled-${source}-${providerStorageAlias}/${id}`}
              modelId={id}
              fullModel={`${providerDisplayAlias}/${id}`}
              copied={copied}
              onCopy={onCopy}
              enabled={false}
              onDeleteAlias={() => source === "custom" ? onDeleteCustomModel(id) : onDeleteAlias(alias)}
              onToggle={source === "custom" && onToggleCustomModel ? () => onToggleCustomModel(id, true) : undefined}
              onTest={connections.length > 0 ? () => handleTestModel(id) : undefined}
              testResult={modelTestResults[id]}
              isTesting={testingModelId === id}
            />
          ); })}
        </div>
      )}

    </div>
  );
}

CompatibleModelsSection.propTypes = {
  providerStorageAlias: PropTypes.string.isRequired,
  providerDisplayAlias: PropTypes.string.isRequired,
  modelAliases: PropTypes.object.isRequired,
  customModels: PropTypes.arrayOf(PropTypes.object),
  copied: PropTypes.string,
  onCopy: PropTypes.func.isRequired,
  onDeleteAlias: PropTypes.func.isRequired,
  onAddCustomModel: PropTypes.func.isRequired,
  onBulkCustomModels: PropTypes.func,
  onToggleCustomModel: PropTypes.func,
  onDeleteCustomModel: PropTypes.func.isRequired,
  connections: PropTypes.arrayOf(PropTypes.shape({
    id: PropTypes.string,
    isActive: PropTypes.bool,
  })).isRequired,
  isAnthropic: PropTypes.bool,
  getCaps: PropTypes.func,
  getBaseCaps: PropTypes.func,
  onSaveCaps: PropTypes.func,
  isCapsPinned: PropTypes.func,
};
