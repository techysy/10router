"use client";

// 模型工具独立模块：供应商与可达性、适配器默认模型、按分数生成组合和日志。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
// 运行时国际化：语言切换后触发重渲染。
import { onLocaleChange } from "@/i18n/runtime";
// 统一按钮与弹窗组件。
import Button from "@/shared/components/Button";
// 分段页签导航（共享组件）。
import SegmentedTabs from "@/shared/components/SegmentedTabs";
// 统一输入框样式。
import { inputClassName } from "@/shared/components/formStyles";
// 全局通知用于保存、分析和错误反馈。
import { useNotificationStore } from "@/store/notificationStore";
// 通用弹窗组件。
import Modal, { ConfirmModal } from "@/shared/components/Modal";
// 可达性结果展示 + 默认基座分 fallback。
import { aggregateModelCapabilityScores, buildCapabilityScores } from "@/lib/optimizer/capabilityScore";
// 候选排序：分数/供应商/模型列头切换与排序值解析。
import { orderedProviderKeys, resolveSortValue, sortCandidateReasons, sortModelIdsBySortValue, sortModelsByProviderAndSortValue, withCandidateSortValue } from "@/lib/optimizer/comboSort";
// 拖拽排序数组移动工具（探测顺序与缓存刷新回调中使用）。
import { arrayMove } from "@dnd-kit/sortable";
// 复用统一模型身份解析：展示用 leaf name，避免各处手工 split。
import { isModelDisabled, splitModelId } from "@/lib/optimizer/modelIdentity";
// 供应商别名归一化。
import { canonicalProviderId } from "@/lib/optimizer/providerAliases";
// 组合类型判断复用公共口径。
import { isTextCombo } from "@/lib/optimizer/analysisTarget.js";
// 供应商展示名解析：注册表 + 自定义兼容节点名。
import { providerDisplayName, registerProviderNames } from "@/lib/optimizer/providerDisplayName.js";
// 展示层通用分批工具。
import { splitEvaluationBatches } from "@/lib/optimizer/displayFormat.js";
// 模型工具独立词典翻译函数。
import { translate, translateTemplate } from "./modelToolsI18n";
// 同目录拆分出的页签与面板子组件。
import ProvidersTab from "./ProvidersTab";
import ComboWorkbenchTab from "./ComboWorkbenchTab";
import AdapterDefaultsPanel from "./AdapterDefaultsPanel";
import ReachabilityLogsPanel from "./ReachabilityLogsPanel";
import ComboGenerationLogsPanel from "./ComboGenerationLogsPanel";
// 模型工具共享辅助函数与常量。
import { EMPTY_ARRAY, PROBE_DECISIVE_STATUSES, PROBE_FRESH_TTL_MS, SUB_TABS, TABS, DEFAULT_VIEW, evaluationTaskFromRun, latestTextAssessments, modelLeafText, readViewFromUrl, stoppedReasonLabel, writeViewToUrl } from "./modelToolsUtils";

// 兼容既有测试从主文件导入 busynessTooltip 的路径。
export { busynessTooltip } from "./modelToolsUtils";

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
  // 同步评估的中止控制器：停止按钮会 abort 当前批次请求。
  const syncAbortRef = useRef(null);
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
        // 服务端已返回最新禁用状态时，清理本地乐观禁用集合里已被恢复的模型。
        setLocallyDisabled((current) => {
          // 本地没有记录时无需处理。
          if (!current.size) return current;
          // 统计服务端当前仍标记禁用的模型。
          const serverDisabled = new Set((payload.models || []).filter((model) => model.disabled).map((model) => model.id));
          // 仅保留服务端仍禁用的项，探针通过自动恢复的模型因此立即解除本地禁用。
          const next = new Set([...current].filter((id) => serverDisabled.has(id)));
          // 内容未变化时复用原集合，避免多余渲染。
          return next.size === current.size ? current : next;
        });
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

  // 登记自定义兼容节点展示名，供 providerDisplayName 按 owned_by 前缀解析友好名称。
  useEffect(() => {
    registerProviderNames(data?.providerNames);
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

  // 同步分批评估；includeDisabled 为真时允许探测已禁用模型并在通过后自动恢复。
  const runSyncEvaluation = async (models, { busyKey, errorCode, includeDisabled = false }) => {
    // 同一时间只允许一个评估，避免 busy/评估中状态互相覆盖；先停止再重新发起。
    if (syncAbortRef.current || evaluationTask?.status === "running" || evaluationTask?.status === "starting") {
      notify("warning", translate("An evaluation is already running"), translate("Cannot start the evaluation"));
      return;
    }
    const batches = splitEvaluationBatches(models);
    let done = 0;
    let skipped = 0;
    let failedBatches = 0;
    const failedModels = new Set();
    // 创建中止控制器，停止按钮通过它打断当前批次请求。
    const controller = new AbortController();
    // 记录当前同步控制器供停止按钮读取。
    syncAbortRef.current = controller;
    setBusy(busyKey);
    setProbeProgress(batches.length > 1 ? { done: 0, total: models.length } : null);
    try {
      for (const batch of batches) {
        // 用户已点击停止时不再发起后续批次。
        if (controller.signal.aborted) break;
        setEvaluatingIds(batch);
        try {
          const payload = await request("/api/optimizer/evaluate", {
            method: "POST",
            // 停止按钮 abort 时立即中断 fetch。
            signal: controller.signal,
            body: JSON.stringify({
              models: batch,
              maxModels: batch.length,
              // 探针页允许测试禁用模型并在通过后恢复。
              includeDisabled,
              // 跳过当前处于限流冷却中的供应商模型。
              skipCooldownProviders,
            }),
          });
          skipped += Array.isArray(payload.skipped) ? payload.skipped.length : 0;
          for (const result of payload.results || []) {
            if (result?.capability === "text" && result.status && result.status !== "pass") failedModels.add(result.model);
          }
          // 预算/熔断提前停止时明确标注原因，避免界面只显示“完成”却漏测了模型。
          if (payload.stoppedReason && payload.stoppedReason !== "aborted") {
            addProbeError({ code: payload.stoppedReason, message: stoppedReasonLabel(payload.stoppedReason), models: [] });
          }
        } catch (error) {
          // 用户主动停止导致的中止不算批次失败。
          if (error?.name === "AbortError" || controller.signal.aborted) break;
          failedBatches += 1;
          addProbeError({ code: errorCode, message: error.message, models: batch });
        }
        done += batch.length;
        setProbeProgress({ done, total: models.length });
      }
      await load({ silent: true });
      // 被停止时只提示已取消，不给出“评估完成”的错误结论。
      if (controller.signal.aborted) {
        notify("info", translate("Evaluation cancelled"));
      } else {
        const summary = `${translate("Evaluation complete")}: ${translateTemplate("Probed {probed}, skipped {skipped}, failed {failed}", { probed: done, skipped, failed: failedModels.size })}${failedBatches ? `, ${translate("failed batches")}: ${failedBatches}` : ""}`;
        notify(failedModels.size || failedBatches ? "warning" : "success", summary);
      }
    } finally {
      // 仅清理自己持有的控制器。
      if (syncAbortRef.current === controller) syncAbortRef.current = null;
      setBusy("");
      setProbeProgress(null);
      setEvaluatingIds([]);
    }
  };

  // 评估所选模型；已禁用模型也允许勾选测试，通过后自动恢复。
  const evaluate = async () => {
    // 所有可评估目录模型（包含已禁用模型）。
    const catalogIds = new Set((data?.models || []).map((model) => model.id));
    // 过滤出目录内选中的模型。
    const runnableModels = selectedModels.filter((id) => catalogIds.has(id));
    if (!runnableModels.length) {
      notify("error", translate("Select at least one model first"), translate("Cannot start the evaluation"));
      return;
    }
    // 是否存在已禁用模型（服务端或本地标记）。
    const includesDisabled = runnableModels.some((id) => locallyDisabled.has(id) || (data?.models || []).some((model) => model.id === id && model.disabled));
    const confirmed = await askConfirm({
      title: translate("Evaluate selected models"),
      message: `${translate("Will test")} ${runnableModels.length} ${translate("models; each runs one lightweight text request and consumes real model usage. Continue?")}`,
      confirmText: translate("Evaluate selected models"),
    });
    if (!confirmed) return;
    await runSyncEvaluation(runnableModels, { busyKey: "evaluate", errorCode: "evaluate_failed", includeDisabled: includesDisabled });
  };

  // 单独评估一个模型；用于卡片上的评估图标。
  const evaluateSingleModel = async (modelId) => {
    // 模型 ID 为空时直接返回。
    if (!modelId) return;
    // 单个模型直接走同步评估，不弹确认框。
    await runSyncEvaluation([modelId], { busyKey: "evaluate-single", errorCode: "evaluate_single", includeDisabled: true });
  };

  // 全部探测：启动服务端后台任务。
  const evaluateAll = async () => {
    // 默认只探测可用模型；显示禁用模型时一并探测，便于批量恢复。
    const selectableModels = (data?.models || []).filter((model) => !locallyDisabled.has(model.id) && (showDisabledProbe || !model.disabled));
    // 目标模型 ID 列表。
    const enabledIds = selectableModels.map((model) => model.id);
    if (!enabledIds.length) {
      notify("error", translate("Select at least one enabled model first"), translate("Cannot start the evaluation"));
      return;
    }
    // 是否包含禁用模型。
    const includesDisabled = selectableModels.some((model) => model.disabled);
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
          // 探针页显示禁用模型时允许一并探测并在通过后恢复。
          includeDisabled: includesDisabled,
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

  // 停止当前任何评估（后台任务或同步批次），并立即重置本地评估状态。
  const stopEvaluation = async () => {
    // 先标记用户已请求停止，防止同步请求返回后继续提示完成。
    const controller = syncAbortRef.current;
    // 尝试取消服务端活动 run：后台任务有 runId，同步任务通过查询接口获取。
    let runId = evaluationTask?.runId || runtime.evaluationRunId || null;
    try {
      if (!runId) {
        // 同步评估没有本地 runId，查询服务端当前活动 run。
        const info = await request("/api/optimizer/evaluate").catch(() => null);
        runId = info?.runId || null;
      }
      if (runId) {
        // 记录已停止的 runId，防止刷新时恢复逻辑把刚取消的任务又显示为运行中。
        restoredEvaluationRunRef.current = runId;
        // 调用取消接口中止后台或同步探针。
        await request(`/api/optimizer/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" });
      }
    } catch (error) {
      // 取消请求失败仍继续清理本地状态。
      addProbeError({ code: "cancel_failed", message: error.message, models: [] });
    }
    // 中止前端同步请求。
    controller?.abort();
    // 立即清空评估相关本地状态，修复“一直正在评估”的脏状态。
    setBusy("");
    setProbeProgress(null);
    setEvaluatingIds([]);
    setEvaluationTask(null);
    notify("info", translate("Evaluation cancelled"));
    // 刷新卡片获取服务端已写入的部分结果。
    await load({ silent: true });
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
    // 已禁用的模型（含不可路由项）都允许恢复启用。
    const shouldEnable = Boolean(model.disabled);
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

  // 切换免费模型标识：加入/移除 settings.autoOptimizer.freeModels 数组。
  // 免费模型在 SWRR 权重计算里跳过 quota 维度（额度永远充足）。
  const toggleFreeModel = (modelId) => {
    // 读取当前免费模型列表，兼容旧数据非数组情况。
    const current = Array.isArray(settings?.freeModels) ? [...settings.freeModels] : [];
    // 判断当前是否已标记为免费。
    const isFree = current.includes(modelId);
    // 构造下一版数组：已标记则移除，未标记则追加。
    const nextFreeModels = isFree
      ? current.filter((id) => id !== modelId)
      : [...current, modelId];
    // 先乐观更新按钮状态，点击后立即反馈颜色与图标变化。
    setSettings((prev) => ({ ...prev, freeModels: nextFreeModels }));
    // 提交 PATCH 保存免费模型数组。
    return request("/api/model-tools", { method: "PATCH", body: JSON.stringify({ autoOptimizer: { freeModels: nextFreeModels } }) })
      // 成功时以服务端规范化结果为准。
      .then((payload) => {
        // 读取服务端返回的免费模型列表，缺失时回退本次结果。
        const saved = Array.isArray(payload?.settings?.freeModels) ? payload.settings.freeModels : nextFreeModels;
        // 同步本地设置草稿。
        setSettings((prev) => ({ ...prev, freeModels: saved }));
        // 同步已保存快照。
        setSavedSettings((prev) => ({ ...prev, freeModels: saved }));
        // 通知用户操作结果。
        notify("success", isFree ? translate("Removed from free tier") : translate("Marked as free"));
      })
      // 失败时恢复原免费列表并提示。
      .catch((error) => {
        // 回滚乐观更新。
        setSettings((prev) => ({ ...prev, freeModels: current }));
        // 通知用户。
        notify("error", error.message, translate("Operation failed"));
      });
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
    // 排序保存不占用评估的 busy 状态，评估进行中也能正常排序。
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
      .catch((error) => notify("error", error.message, translate("Save failed")));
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
      .catch((error) => notify("error", error.message, translate("Save failed")));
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
    request("/api/model-tools", { method: "PATCH", body: JSON.stringify({ autoOptimizer: { providerOrder: nextMap } }) })
      .then((payload) => {
        setSettings((current) => ({ ...current, providerOrder: payload.settings.providerOrder }));
        setSavedSettings((current) => ({ ...current, providerOrder: payload.settings.providerOrder }));
        notify("success", translate("Provider order saved"));
        return load({ silent: true });
      })
      .catch((error) => notify("error", error.message, translate("Save failed")));
  };

  // 批量更新供应商排序值映射（组间拖拽后自动重建 providerOrder 用 0/10/20... 步长赋值）。
  const updateProviderOrderBatch = (nextMap) => {
    request("/api/model-tools", { method: "PATCH", body: JSON.stringify({ autoOptimizer: { providerOrder: nextMap } }) })
      .then((payload) => {
        setSettings((current) => ({ ...current, providerOrder: payload.settings.providerOrder }));
        setSavedSettings((current) => ({ ...current, providerOrder: payload.settings.providerOrder }));
        notify("success", translate("Provider order saved"));
        return load({ silent: true });
      })
      .catch((error) => notify("error", error.message, translate("Save failed")));
  };

  // 一键重置所有模型排序值 + 供应商排序值；恢复默认排序（组间字典序 + 组内按综合评分）。
  const resetAllSortValues = () => {
    request("/api/model-tools", { method: "PATCH", body: JSON.stringify({ autoOptimizer: { modelSortValues: {}, providerOrder: {} } }) })
      .then((payload) => {
        setSettings((current) => ({ ...current, modelSortValues: payload.settings.modelSortValues, providerOrder: payload.settings.providerOrder }));
        setSavedSettings((current) => ({ ...current, modelSortValues: payload.settings.modelSortValues, providerOrder: payload.settings.providerOrder }));
        notify("success", translate("All sort values reset to defaults"));
        return load({ silent: true });
      })
      .catch((error) => notify("error", error.message, translate("Save failed")));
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
    request("/api/model-tools", { method: "PATCH", body: JSON.stringify({ autoOptimizer: { modelSortValues: nextMap } }) })
      .then((payload) => {
        setSettings((current) => ({ ...current, modelSortValues: payload.settings.modelSortValues }));
        setSavedSettings((current) => ({ ...current, modelSortValues: payload.settings.modelSortValues }));
        notify("success", translate("Sort value saved"));
        return load({ silent: true });
      })
      .catch((error) => notify("error", error.message, translate("Save failed")));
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

  // 从 runtime 恢复后台评估任务；只恢复仍在运行的 run，完成/中断的旧 run 不再显示“正在评估”。
  useEffect(() => {
    const runId = runtime.evaluationRunId;
    if (!runId || restoredEvaluationRunRef.current === runId) return;
    const run = runs.find((item) => item.id === runId);
    // run 列表还没刷新到该记录时等待下一轮，不提前标记已恢复。
    if (!run) return;
    restoredEvaluationRunRef.current = runId;
    // 仅 running 状态才恢复进度与忙碌态。
    if (run.status !== "running") {
      setEvaluationTask(null);
      setProbeProgress(null);
      setEvaluatingIds([]);
      setBusy((current) => (current === "evaluate-all" ? "" : current));
      return;
    }
    const task = evaluationTaskFromRun(run) || { runId, status: "running", total: 0, done: 0, succeeded: 0, failed: 0, currentModel: null, pending: [] };
    setEvaluationTask(task);
    setProbeProgress({ done: task.done, total: task.total });
    setEvaluatingIds(task.currentModel ? [task.currentModel] : []);
    setBusy((current) => current || "evaluate-all");
    setActiveView("providers");
  }, [runtime.evaluationRunId, runs]);

  // 清理脏的“正在评估”状态：没有任何评估任务在跑时，强制清空 evaluatingIds。
  useEffect(() => {
    // 判断当前是否处于评估活跃期。
    const active = evaluationTask?.status === "running"
      || evaluationTask?.status === "starting"
      || busy === "evaluate"
      || busy === "evaluate-single"
      || busy === "evaluate-all"
      || busy === "evaluate-unreachable"
      || busy === "probe-retry";
    // 不活跃但仍残留评估中的模型时清理。
    if (!active && evaluatingIds.length) setEvaluatingIds([]);
  }, [busy, evaluationTask?.status, evaluatingIds.length]);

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

      <SegmentedTabs sticky tabs={TABS.map((tab) => ({ ...tab, label: translate(tab.label) }))} value={view.tab} onChange={(tab) => setActiveView(tab)} ariaLabel={translate("Model Tools")} />

      {loadError ? (
        <div className="flex flex-col gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 sm:flex-row sm:items-center sm:justify-between dark:text-amber-400">
          <span>{translate("Status refresh failed:")}{" "}{loadError}{translate(". The page still shows the last successfully loaded data.")}</span>
          <button type="button" className="shrink-0 font-medium hover:underline" onClick={retryLoad}>{translate("Retry now")}</button>
        </div>
      ) : null}

      {SUB_TABS[view.tab] ? (
        <SegmentedTabs tabs={SUB_TABS[view.tab].map((tab) => ({ ...tab, label: translate(tab.label) }))} value={view.sub} onChange={(sub) => setActiveView(view.tab, sub)} ariaLabel={translate("Model Tools")} />
      ) : null}

      {/* 页签 ①：供应商与可达性（探针与屏蔽供应商合并为单页） */}
      {view.tab === "providers" ? (
        <ProvidersTab
          shieldedProviderSet={shieldedProviderSet}
          shieldProviderOptions={shieldProviderOptions}
          updateSetting={updateSetting}
          toggleShieldedProvider={toggleShieldedProvider}
          probeCards={probeCards}
          skipFreshProbe={skipFreshProbe}
          setSkipFreshProbe={setSkipFreshProbe}
          skipCooldownProviders={skipCooldownProviders}
          setSkipCooldownProviders={setSkipCooldownProviders}
          busy={busy}
          evaluate={evaluate}
          evaluateAll={evaluateAll}
          evaluateUnreachable={evaluateUnreachable}
          evaluateSingleModel={evaluateSingleModel}
          evaluationTask={evaluationTask}
          probeProgress={probeProgress}
          evaluatingIds={evaluatingIds}
          pauseEvaluationTask={pauseEvaluationTask}
          cancelEvaluationTask={cancelEvaluationTask}
          stopEvaluation={stopEvaluation}
          latestBackgroundEvaluationRun={latestBackgroundEvaluationRun}
          resumeEvaluationRun={resumeEvaluationRun}
          probeErrors={probeErrors}
          retryProbeTargets={retryProbeTargets}
          removeProbeError={removeProbeError}
          probeQuery={probeQuery}
          setProbeQuery={setProbeQuery}
          selectedModels={selectedModels}
          setSelectedModels={setSelectedModels}
          probeView={probeView}
          resetAllSortValues={resetAllSortValues}
          showDisabledProbe={showDisabledProbe}
          setShowDisabledProbe={setShowDisabledProbe}
          sortedProbeCards={sortedProbeCards}
          sortGroupsByProviderOrder={sortGroupsByProviderOrder}
          handleProbeReorderGroup={handleProbeReorderGroup}
          handleProbeReorderItems={handleProbeReorderItems}
          providerQuotaTotal={providerQuotaTotal}
          groupSortDraft={groupSortDraft}
          setGroupSortDraft={setGroupSortDraft}
          batchAssignSortToProvider={batchAssignSortToProvider}
          openScoreEditor={openScoreEditor}
          settings={settings}
          updateModelSortValue={updateModelSortValue}
          updateProviderOrder={updateProviderOrder}
          toggleModelDisabled={toggleModelDisabled}
          toggleFreeModel={toggleFreeModel}
          freeModels={settings?.freeModels || []}
        />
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
          settings={settings}
          sortGroupsByProviderOrder={sortGroupsByProviderOrder}
          updateProviderOrderBatch={updateProviderOrderBatch}
          setSettings={setSettings}
          setSavedSettings={setSavedSettings}
          setBusy={setBusy}
          request={request}
          load={load}
          notify={notify}
        />
      ) : null}

      {/* 页签 ③：按分数生成组合 */}
      {view.tab === "combos" ? (
        <ComboWorkbenchTab
          comboName={comboName}
          setComboName={setComboName}
          setNameManuallyEdited={setNameManuallyEdited}
          setPreview={setPreview}
          comboTarget={comboTarget}
          setComboTarget={setComboTarget}
          targetComboId={targetComboId}
          setTargetComboId={setTargetComboId}
          clearPreview={clearPreview}
          targetComboOptions={targetComboOptions}
          targetCombo={targetCombo}
          targetComboIsMedia={targetComboIsMedia}
          comboMaxPerProvider={comboMaxPerProvider}
          setComboMaxPerProvider={setComboMaxPerProvider}
          comboMaxTotal={comboMaxTotal}
          setComboMaxTotal={setComboMaxTotal}
          updateSetting={updateSetting}
          workbenchSource={workbenchSource}
          setWorkbenchSource={setWorkbenchSource}
          modelOptions={modelOptions}
          openScoreEditor={openScoreEditor}
          latestReachability={latestReachability}
          workbenchModels={workbenchModels}
          setWorkbenchModels={setWorkbenchModels}
          comboProviderLimit={comboProviderLimit}
          catalogCandidateCount={catalogCandidateCount}
          authorizedComboNames={authorizedComboNames}
          scoreTier={scoreTier}
          setMemberPolicy={setMemberPolicy}
          generatePreview={generatePreview}
          busy={busy}
          preview={preview}
          setActiveView={setActiveView}
          candidateSort={candidateSort}
          setCandidateSort={setCandidateSort}
          previewReasonsSorted={previewReasonsSorted}
          sortPreviewGroups={sortPreviewGroups}
          previewProviderOrder={previewProviderOrder}
          setPreviewProviderOrder={setPreviewProviderOrder}
          previewSortValues={previewSortValues}
          setPreviewSortValues={setPreviewSortValues}
          settings={settings}
          updatePreviewModels={updatePreviewModels}
          providerQuotaTotal={providerQuotaTotal}
          togglePreviewModel={togglePreviewModel}
          updateExistingCombo={updateExistingCombo}
          createCombo={createCombo}
        />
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

