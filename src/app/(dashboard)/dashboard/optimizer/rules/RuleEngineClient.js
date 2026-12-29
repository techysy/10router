"use client";

// 规则引擎面板：规则列表/详情/归档 + 审计、请求追踪与分析记录。
import { useCallback, useEffect, useMemo, useState } from "react";
import Button from "@/shared/components/Button";
import Badge from "@/shared/components/Badge";
import SegmentedTabs from "@/shared/components/SegmentedTabs";
import Modal, { ConfirmModal } from "@/shared/components/Modal";
import { useNotificationStore } from "@/store/notificationStore";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { onLocaleChange } from "@/i18n/runtime";
import { createTranslator } from "@/i18n/createTranslator";
import { buildRuleLifecycleView } from "@/lib/optimizer/ruleLifecycle.js";
import { formatTime } from "@/lib/optimizer/displayFormat.js";

// 同目录拆分出的页签子组件。
import RuleListTab from "./RuleListTab";
import AuditTab from "./AuditTab";
import RecordsTab from "./RecordsTab";
import TraceTab from "./TraceTab";
// 规则引擎共享展示组件、词典与辅助函数。
import { CATEGORY_LABELS, EDIT_ACTIONS, JsonBlock, RECORD_PAGE_SIZE, RESULT_GROUPS, STATUS_FILTERS, STATUS_META, StatusBadge, Summary, TABS, TRACE_OUTCOME_LABELS, TraceTimeline, buildEditForm, actionLabel, categoryLabel, getProviderDisplayName, inputClassName, reasonLabel, resultLabel, sourceLabel, stageLabel } from "./ruleEngineUi";

// 词典翻译包装：使用优化器独立语言包。
const { translate, translateTemplate } = createTranslator("optimizer");

export default function RuleEngineClient({ initialTraceId = "" } = {}) {
  // 语言切换重渲染触发器。
  const [, setLocaleTick] = useState(0);
  // 当前 tab：rules / audit / trace / records。
  const [tab, setTab] = useState("rules");
  // 规则列表数据。
  const [rules, setRules] = useState([]);
  // 规则列表加载状态。
  const [loadingRules, setLoadingRules] = useState(false);
  // 规则状态过滤值。
  const [statusFilter, setStatusFilter] = useState(STATUS_FILTERS[0].value);
  // 当前打开的规则详情弹窗 id。
  const [detailRuleId, setDetailRuleId] = useState(null);
  // 规则详情数据（含生命周期事件）。
  const [ruleDetail, setRuleDetail] = useState(null);
  // 规则详情加载状态。
  const [detailLoading, setDetailLoading] = useState(false);
  // 待确认归档的规则 id。
  const [archiveTarget, setArchiveTarget] = useState(null);
  // 归档请求进行中。
  const [archiveBusy, setArchiveBusy] = useState(false);
  // 操作提示信息（仅保留加载失败时的页内重试条；常规操作反馈走全局通知）。
  const [message, setMessage] = useState("");
  const addNotification = useNotificationStore((state) => state.addNotification);
  const notify = useCallback((type, text) => {
    if (!text) return;
    addNotification({ type, message: text });
    if (type === "error") setMessage(text);
    else setMessage("");
  }, [addNotification]);
  // 审计数据（规则命中/误伤汇总、待审队列、未知签名）。
  const [auditData, setAuditData] = useState(null);
  // 审计数据加载失败原因（区别于空状态）。
  const [auditError, setAuditError] = useState("");
  // 审计数据加载状态。
  const [loadingAudit, setLoadingAudit] = useState(false);
  // 正在处理的待审规则 id。
  const [reviewBusyId, setReviewBusyId] = useState(null);
  // 手动按 ID 查询（默认折叠）。
  const [traceQueryOpen, setTraceQueryOpen] = useState(false);
  // traceId 查询输入。
  const [traceIdInput, setTraceIdInput] = useState("");
  // traceId 时间线结果。
  const [traceData, setTraceData] = useState(null);
  // traceId 时间线加载状态。
  const [loadingTrace, setLoadingTrace] = useState(false);
  // 最近请求列表（进程内 prefilterTrace）。
  const [recentTraces, setRecentTraces] = useState([]);
  // 最近请求加载状态。
  const [loadingTraces, setLoadingTraces] = useState(false);
  // 请求追踪详情弹窗：选中的请求摘要与开关。
  const [traceDetailTrace, setTraceDetailTrace] = useState(null);
  const [traceDetailOpen, setTraceDetailOpen] = useState(false);
  // 复制反馈。
  const { copied, copy } = useCopyToClipboard();

  // 分析记录页签：列表、总数、汇总、过滤条件与加载状态。
  const [analysisRecords, setAnalysisRecords] = useState([]);
  const [recordsTotal, setRecordsTotal] = useState(0);
  const [recordsSummary, setRecordsSummary] = useState({});
  const [recordFilters, setRecordFilters] = useState({ source: "", result: "", signature: "", jobId: "" });
  // 结果汇总 chip 的当前分组。
  const [resultGroup, setResultGroup] = useState("");
  // 默认隐藏非错误日志，避免正常请求淹没分析结果。
  const [hideNonError, setHideNonError] = useState(true);
  // 分析记录详情弹窗：选中记录，弹窗内同时展示详情与时间线。
  const [recordDetail, setRecordDetail] = useState(null);
  const [loadingRecords, setLoadingRecords] = useState(false);
  // 加载更多进行中。
  const [loadingMore, setLoadingMore] = useState(false);
  // 清空记录二次确认与进行中状态。
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [clearingRecords, setClearingRecords] = useState(false);

  // 内置 auto:* 模板（只读）与类别选项。
  const [builtinRules, setBuiltinRules] = useState([]);
  const [ruleCategories, setRuleCategories] = useState([]);
  // 单条启停进行中的规则 id。
  const [toggleBusyId, setToggleBusyId] = useState(null);
  // 待确认删除的规则。
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deleting, setDeleting] = useState(false);
  // 编辑弹窗与二次确认。
  const [editTarget, setEditTarget] = useState(null);
  const [editForm, setEditForm] = useState(buildEditForm(null));
  const [editConfirmOpen, setEditConfirmOpen] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);
  // 恢复默认二次确认。
  const [restoreTarget, setRestoreTarget] = useState(null);
  const [restoring, setRestoring] = useState(false);
  // 清空学习规则二次确认。
  const [clearRulesOpen, setClearRulesOpen] = useState(false);
  const [clearingRules, setClearingRules] = useState(false);

  // 监听语言切换事件，实时刷新翻译。
  useEffect(() => {
    // 订阅语言变更。
    const unsubscribe = onLocaleChange(() => setLocaleTick((tick) => tick + 1));
    // 卸载时取消订阅。
    return () => unsubscribe();
  }, []);

  // 加载规则列表。
  const loadRules = useCallback(() => {
    // 开始加载。
    setLoadingRules(true);
    // 构造查询参数。
    const params = new URLSearchParams();
    // 状态过滤存在时传入。
    if (statusFilter) params.set("status", statusFilter);
    // 请求规则列表。
    fetch(`/api/optimizer/rules?${params.toString()}`)
      .then((response) => response.json())
      .then((data) => {
        // 写入规则列表。
        setRules(Array.isArray(data.rules) ? data.rules : []);
        // 写入只读内置模板与可编辑类别。
        setBuiltinRules(Array.isArray(data.builtinRules) ? data.builtinRules : []);
        setRuleCategories(Array.isArray(data.categories) ? data.categories : []);
        // 记录错误信息。
        if (data.error) setMessage(data.error);
      })
      .catch(() => setMessage(translate("Failed to load rules")))
      .finally(() => setLoadingRules(false));
  }, [statusFilter]);

  // 当前时间戳用于估算剩余 TTL。
  const [nowMs, setNowMs] = useState(0);

  // 首次与过滤条件变化时加载规则。
  useEffect(() => {
    // 异步触发加载，避免在 effect 内同步 setState。
    const timer = setTimeout(() => loadRules(), 0);
    // 清理定时器。
    return () => clearTimeout(timer);
  }, [loadRules]);

  // 加载命中审计与待审队列数据。
  const loadAudit = useCallback(() => {
    // 开始加载。
    setLoadingAudit(true);
    // 请求审计接口。
    fetch("/api/optimizer/rules/audit")
      .then((response) => response.json())
      .then((data) => {
        // 写入审计数据。
        if (data.ok) {
          setAuditData(data);
          setAuditError("");
        } else {
          const err = data.error || translate("Failed to load audit data");
          setAuditError(err);
          notify("error", err);
        }
      })
      .catch(() => {
        const err = translate("Failed to load audit data");
        setAuditError(err);
        notify("error", err);
      })
      .finally(() => setLoadingAudit(false));
  }, [notify]);

  // 切换到审计页签时加载数据。
  useEffect(() => {
    // 非审计页签不加载。
    if (tab !== "audit") return undefined;
    // 异步触发加载，避免 effect 内同步 setState。
    const timer = setTimeout(() => loadAudit(), 0);
    // 清理定时器。
    return () => clearTimeout(timer);
  }, [tab, loadAudit]);

  // 首次加载审计汇总，供页签徽标显示待审数。
  useEffect(() => {
    const timer = setTimeout(() => loadAudit(), 0);
    return () => clearTimeout(timer);
  }, [loadAudit]);

  // 构造分析记录查询参数；offset > 0 表示加载更多。
  const buildRecordParams = useCallback((offset, limit) => {
    const params = new URLSearchParams();
    // 逐项写入非空过滤条件。
    for (const key of ["source", "result", "signature", "jobId"]) {
      if (recordFilters[key]) params.set(key, recordFilters[key]);
    }
    // 结果汇总 chip 对应多个 result 值。
    const group = RESULT_GROUPS.find((item) => item.key === resultGroup);
    if (group) params.set("results", group.results.join(","));
    // 分页参数由服务端夹取范围。
    params.set("limit", String(limit));
    params.set("offset", String(offset));
    return params;
  }, [recordFilters, resultGroup]);

  // 加载分析记录：offset=0 覆盖列表，offset>0 追加下一页。
  const loadAnalysisRecords = useCallback((offset = 0) => {
    const append = offset > 0;
    if (append) setLoadingMore(true);
    else setLoadingRecords(true);
    fetch(`/api/optimizer/analysis-records?${buildRecordParams(offset, RECORD_PAGE_SIZE).toString()}`)
      .then((response) => response.json())
      .then((data) => {
        const list = Array.isArray(data.records) ? data.records : [];
        setAnalysisRecords((current) => (append ? [...current, ...list] : list));
        // 总数与汇总以 API 为准，不能用当前页长度。
        setRecordsTotal(Number(data.total) || 0);
        setRecordsSummary(data.summaryAll || {});
        if (data.error) setMessage(data.error);
      })
      .catch(() => setMessage(translate("Failed to load analysis records")))
      .finally(() => {
        if (append) setLoadingMore(false);
        else setLoadingRecords(false);
      });
  }, [buildRecordParams]);

  // 切换到分析记录页签或筛选变化时重新加载第一页。
  useEffect(() => {
    // 非当前页签不加载。
    if (tab !== "records") return undefined;
    // 异步触发，避免 effect 内同步 setState。
    const timer = setTimeout(() => loadAnalysisRecords(0), 0);
    // 清理定时器。
    return () => clearTimeout(timer);
  }, [tab, loadAnalysisRecords]);

  // 清空当前筛选条件下的分析记录。
  const clearRecords = () => {
    if (clearingRecords) return;
    setClearingRecords(true);
    fetch(`/api/optimizer/analysis-records?${buildRecordParams(0, 1).toString()}`, { method: "DELETE" })
      .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
      .then(({ ok, data }) => {
        if (ok && data.ok) {
          notify("success", translateTemplate("Deleted {count} analysis records", { count: data.deleted ?? 0 }));
          setClearConfirmOpen(false);
          loadAnalysisRecords(0);
        } else {
          notify("error", data.error || translate("Failed to clear analysis records"));
        }
      })
      .catch(() => notify("error", translate("Failed to clear analysis records")))
      .finally(() => setClearingRecords(false));
  };

  // 是否存在实际筛选条件（隐藏非错误只是展示开关，不算筛选）。
  const hasRecordFilters = Boolean(resultGroup) || Object.values(recordFilters).some(Boolean);
  // 默认隐藏非错误日志；选择“非错误”chip 时自然只显示该组。
  const visibleRecords = useMemo(() => (hideNonError && !resultGroup
    ? analysisRecords.filter((record) => record.result !== "skipped_not_error")
    : analysisRecords), [analysisRecords, hideNonError, resultGroup]);
  const hiddenNonErrorCount = analysisRecords.length - visibleRecords.length;
  // 汇总 chip 计数来自不受 result 分组影响的 summaryAll。
  const summaryCount = (group) => group.results.reduce((sum, key) => sum + (Number(recordsSummary[key]) || 0), 0);
  const summaryTotal = Object.values(recordsSummary).reduce((sum, count) => sum + (Number(count) || 0), 0);

  // 审核待审规则：active 通过，archived 驳回。
  const reviewRule = (ruleId, status) => {
    // 防止重复提交。
    if (reviewBusyId) return;
    setReviewBusyId(ruleId);
    // 发送状态变更请求。
    fetch(`/api/optimizer/rules/${encodeURIComponent(ruleId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status, reason: status === "active" ? "manual_approve" : "manual_reject" }),
    })
      .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
      .then(({ ok, data }) => {
        // 成功提示并刷新审计与规则列表。
        if (ok && data.ok) {
          notify("success", translate(status === "active" ? "Rule approved" : "Rule rejected"));
          loadAudit();
          loadRules();
        } else {
          notify("error", data.error || translate("Review action failed"));
        }
      })
      .catch(() => notify("error", translate("Review action failed")))
      .finally(() => setReviewBusyId(null));
  };

  // 定时刷新当前时间，驱动剩余 TTL 展示。
  useEffect(() => {
    // 异步初始化时间戳。
    const kickoff = setTimeout(() => setNowMs(Date.now()), 0);
    // 每 30 秒更新一次。
    const interval = setInterval(() => setNowMs(Date.now()), 30000);
    // 清理定时器。
    return () => {
      clearTimeout(kickoff);
      clearInterval(interval);
    };
  }, []);

  // 打开规则详情弹窗并加载生命周期事件。
  const openRuleDetail = (ruleId) => {
    setDetailRuleId(ruleId);
    setRuleDetail(null);
    setDetailLoading(true);
    fetch(`/api/optimizer/rules/${encodeURIComponent(ruleId)}`)
      .then((response) => response.json())
      .then((data) => {
        // 写入详情。
        if (data.rule) setRuleDetail(data);
        else setMessage(data.error || translate("Failed to load rule details"));
      })
      .catch(() => setMessage(translate("Failed to load rule details")))
      .finally(() => setDetailLoading(false));
  };

  // 关闭详情弹窗。
  const closeRuleDetail = () => {
    setDetailRuleId(null);
    setRuleDetail(null);
    setDetailLoading(false);
  };

  // 归档规则：二次确认后提交。
  const confirmArchiveRule = () => {
    const ruleId = archiveTarget;
    if (!ruleId || archiveBusy) return;
    setArchiveBusy(true);
    fetch(`/api/optimizer/rules/${encodeURIComponent(ruleId)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: "archived", reason: "manual" }) })
      .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
      .then(({ ok, data }) => {
        if (ok && data.ok) {
          notify("success", translate("Rule archived"));
          setArchiveTarget(null);
          closeRuleDetail();
          loadRules();
          loadAudit();
        } else {
          notify("error", data.error || translate("Failed to archive rule"));
        }
      })
      .catch(() => notify("error", translate("Failed to archive rule")))
      .finally(() => setArchiveBusy(false));
  };

  // 单条启停：不写 7 天重建冷却，保存后立即刷新快照。
  const toggleRule = (rule) => {
    // 防止重复点击。
    if (!rule?.ruleId || toggleBusyId) return;
    setToggleBusyId(rule.ruleId);
    fetch(`/api/optimizer/rules/${encodeURIComponent(rule.ruleId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: rule.enabled === false }),
    })
      .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
      .then(({ ok, data }) => {
        if (ok && data.ok) {
          notify("success", translate(rule.enabled === false ? "Enabled" : "Disabled"));
          loadRules();
          loadAudit();
        } else {
          notify("error", data.message || data.error || translate("Failed to save rule"));
        }
      })
      .catch(() => notify("error", translate("Failed to save rule")))
      .finally(() => setToggleBusyId(null));
  };

  // 打开编辑弹窗。
  const openEditRule = (rule) => {
    setEditTarget(rule);
    setEditForm(buildEditForm(rule));
    setEditConfirmOpen(false);
  };

  // 关闭编辑弹窗。
  const closeEditRule = () => {
    if (savingEdit) return;
    setEditTarget(null);
    setEditConfirmOpen(false);
  };

  // 提交编辑：先二次确认，再发送 PATCH。
  const submitEditRule = () => {
    if (!editTarget || savingEdit) return;
    setSavingEdit(true);
    const payload = {
      action: editForm.action,
      cooldownMs: editForm.cooldownMs === "" ? null : Number(editForm.cooldownMs),
      category: editForm.category,
      scope: editForm.scope,
      model: editForm.scope === "model" ? editForm.model : "",
      provider: editForm.provider,
    };
    fetch(`/api/optimizer/rules/${encodeURIComponent(editTarget.ruleId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
      .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
      .then(({ ok, data }) => {
        if (ok && data.ok) {
          notify("success", translate("Saved"));
          setEditTarget(null);
          setEditConfirmOpen(false);
          loadRules();
          loadAudit();
        } else {
          notify("error", data.message || data.error || translate("Failed to save rule"));
        }
      })
      .catch(() => notify("error", translate("Failed to save rule")))
      .finally(() => setSavingEdit(false));
  };

  // 单条删除：二次确认后硬删除学习/自动规则。
  const confirmDeleteRule = () => {
    const rule = deleteTarget;
    if (!rule || deleting) return;
    setDeleting(true);
    fetch(`/api/optimizer/rules/${encodeURIComponent(rule.ruleId)}`, { method: "DELETE" })
      .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
      .then(({ ok, data }) => {
        if (ok && data.ok) {
          notify("success", translate("Rule deleted"));
          setDeleteTarget(null);
          loadRules();
          loadAudit();
        } else {
          notify("error", data.message || data.error || translate("Failed to delete rule"));
        }
      })
      .catch(() => notify("error", translate("Failed to delete rule")))
      .finally(() => setDeleting(false));
  };

  // 恢复默认：二次确认后写回首次编辑前的字段快照。
  const confirmRestoreRule = () => {
    const rule = restoreTarget;
    if (!rule || restoring) return;
    setRestoring(true);
    fetch(`/api/optimizer/rules/${encodeURIComponent(rule.ruleId)}/restore`, { method: "POST" })
      .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
      .then(({ ok, data }) => {
        if (ok && data.ok) {
          notify("success", translate("Saved"));
          setRestoreTarget(null);
          setEditTarget(null);
          loadRules();
          loadAudit();
        } else {
          notify("error", data.error || translate("Failed to restore defaults"));
        }
      })
      .catch(() => notify("error", translate("Failed to restore defaults")))
      .finally(() => setRestoring(false));
  };

  // 清空学习规则：二次确认后删除模板/自动生成的规则，内置模板与用户规则保留。
  const confirmClearRules = () => {
    if (clearingRules) return;
    setClearingRules(true);
    fetch("/api/optimizer/rules/clear", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: true }),
    })
      .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
      .then(({ ok, data }) => {
        if (ok && data.ok) {
          notify("success", translateTemplate("Deleted {count} rules", { count: data.deleted ?? 0 }));
          setClearRulesOpen(false);
          loadRules();
          loadAudit();
        } else {
          notify("error", data.message || data.error || translate("Failed to clear learned rules"));
        }
      })
      .catch(() => notify("error", translate("Failed to clear learned rules")))
      .finally(() => setClearingRules(false));
  };

  // 按 traceId 查询时间线（错误事件 + 相关日志行）；openDetail 为真时直接打开追踪详情弹窗。
  const loadTraceById = (traceId, { openDetail = false } = {}) => {
    const id = String(traceId || "").trim();
    if (!id) {
      setMessage(translate("traceId is required"));
      return;
    }
    setLoadingTrace(true);
    setTraceData(null);
    fetch(`/api/optimizer/rules/trace?traceId=${encodeURIComponent(id)}`)
      .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
      .then(({ ok, data }) => {
        if (ok && data.ok) {
          setTraceData(data);
          if (openDetail) setTraceDetailOpen(true);
        } else setMessage(data.error || translate("Failed to load trace timeline"));
      })
      .catch(() => setMessage(translate("Failed to load trace timeline")))
      .finally(() => setLoadingTrace(false));
  };

  // 手动输入查询。
  const loadTrace = () => {
    setTraceDetailTrace(null);
    loadTraceById(traceIdInput, { openDetail: true });
  };

  // 最近请求列表：只读 prefilterTrace 进程内环形缓冲。
  const loadRecentTraces = useCallback(() => {
    setLoadingTraces(true);
    fetch("/api/optimizer/rules/traces?limit=50")
      .then((response) => response.json())
      .then((data) => {
        setRecentTraces(Array.isArray(data.traces) ? data.traces : []);
        if (data.error) setMessage(data.error);
      })
      .catch(() => setMessage(translate("Failed to load recent requests")))
      .finally(() => setLoadingTraces(false));
  }, []);

  // 切到请求追踪页签时加载最近请求。
  useEffect(() => {
    if (tab !== "trace") return undefined;
    const timer = setTimeout(() => loadRecentTraces(), 0);
    return () => clearTimeout(timer);
  }, [tab, loadRecentTraces]);

  // 外部传入 traceId（控制台日志或分析记录）时直接定位追踪详情。
  useEffect(() => {
    if (!initialTraceId) return undefined;
    // 下一次事件循环再切换，避免在 effect 内同步 setState 触发级联渲染。
    const timer = setTimeout(() => {
      setTab("trace");
      setTraceIdInput(initialTraceId);
      setTraceDetailTrace(null);
      loadTraceById(initialTraceId, { openDetail: true });
    }, 0);
    return () => clearTimeout(timer);
  }, [initialTraceId]);

  // 从分析记录跳转追踪。
  const openTrace = (traceId) => {
    setTab("trace");
    setTraceIdInput(traceId);
    setTraceDetailTrace(null);
    loadTraceById(traceId, { openDetail: true });
  };

  // 打开某条最近请求的详情弹窗：详情与时间线一起展示，不再滚动页面。
  const openTraceDetail = (trace) => {
    setTraceDetailTrace(trace || null);
    setTraceDetailOpen(true);
    setTraceData(null);
    loadTraceById(trace?.id, { openDetail: true });
  };

  // 关闭追踪详情弹窗并清空本次时间线，避免下次打开闪现旧数据。
  const closeTraceDetail = () => {
    setTraceDetailOpen(false);
    setTraceDetailTrace(null);
    setTraceData(null);
  };

  // 打开分析记录详情弹窗；有 traceId 时同时加载时间线。
  const openRecordDetail = (record) => {
    setRecordDetail(record);
    setTraceData(null);
    if (record?.traceId) loadTraceById(record.traceId);
  };

  // 关闭分析记录详情弹窗。
  const closeRecordDetail = () => {
    setRecordDetail(null);
    setTraceData(null);
  };

  // 把错误事件与日志按时间合并成竖向时间线。
  const traceTimeline = useMemo(() => {
    if (!traceData) return [];
    // 把 HH:MM:SS 转成当天秒数，用于与事件时间比较。
    const secondsOf = (value) => {
      const match = String(value || "").match(/(\d{2}):(\d{2}):(\d{2})/);
      return match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : null;
    };
    const items = [];
    (traceData.events || []).forEach((event) => {
      const date = new Date(event.createdAt);
      items.push({
        kind: "event",
        order: Number.isNaN(date.getTime()) ? 0 : date.getHours() * 3600 + date.getMinutes() * 60 + date.getSeconds(),
        time: Number.isNaN(date.getTime()) ? "" : event.createdAt,
        event,
      });
    });
    (traceData.logs || []).forEach((log, index) => {
      items.push({ kind: "log", order: secondsOf(log.raw) ?? Number.MAX_SAFE_INTEGER - index, time: String(log.raw || "").match(/\d{2}:\d{2}:\d{2}/)?.[0] || "", log });
    });
    return items.sort((left, right) => left.order - right.order);
  }, [traceData]);

  // 计算 TTL 剩余文本。
  const formatRemaining = (rule) => {
    // 时间戳尚未初始化时返回占位符。
    if (!nowMs) return "-";
    // 候选到期时间列表。
    const deadlines = [];
    // ttlMs 到期时间。
    if (Number(rule.ttlMs) > 0 && rule.activatedAt) deadlines.push(Date.parse(rule.activatedAt) + Number(rule.ttlMs));
    // maxTtlMs 到期时间。
    if (Number(rule.maxTtlMs) > 0 && rule.createdAt) deadlines.push(Date.parse(rule.createdAt) + Number(rule.maxTtlMs));
    // 无 TTL 显示永不或 "-"。
    if (!deadlines.length) return "-";
    // 取最近的到期时间。
    const next = Math.min(...deadlines);
    // 计算剩余毫秒。
    const remaining = Math.max(0, next - nowMs);
    // 超过 1 小时按分钟显示，否则按秒。
    if (remaining >= 3600000) return `${Math.floor(remaining / 3600000)}h`;
    if (remaining >= 60000) return `${Math.floor(remaining / 60000)}m`;
    return `${Math.floor(remaining / 1000)}s`;
  };

  // 格式化 JSON 展示。
  const pretty = (value) => JSON.stringify(value ?? null, null, 2);

  // 渲染页面主体。
  return (
    <div className="space-y-4">
      {/* 错误提示条（语义危险色 + 可关闭） */}
      {message ? (
        <div className="ui-alert-danger flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs">
          <span>{message}</span>
          <button type="button" className="shrink-0 font-medium hover:underline" onClick={() => setMessage("")}>{translate("Close")}</button>
        </div>
      ) : null}

      {/* 子页签：使用轻量 sm 尺寸，避免与主导航形成双层等重胶囊条 */}
      <SegmentedTabs
        size="sm"
        tabs={TABS.map((item) => ({ ...item, label: translate(item.label) }))}
        value={tab}
        onChange={setTab}
        ariaLabel={translate("Rule engine sections")}
        getCount={(item) => (item.value === "rules" ? rules.length : item.value === "audit" ? (Number(auditData?.totals?.pendingReview) || 0) : 0)}
      />

      {/* 规则列表 tab */}
  {tab === "rules" ? (
    <RuleListTab
      statusFilter={statusFilter}
      setStatusFilter={setStatusFilter}
      loadRules={loadRules}
      loadingRules={loadingRules}
      clearingRules={clearingRules}
      setClearRulesOpen={setClearRulesOpen}
      rules={rules}
      builtinRules={builtinRules}
      openRuleDetail={openRuleDetail}
      toggleRule={toggleRule}
      toggleBusyId={toggleBusyId}
      openEditRule={openEditRule}
      setDeleteTarget={setDeleteTarget}
      formatRemaining={formatRemaining}
    />
  ) : null}

  {/* 审计与待审队列 tab */}
  {tab === "audit" ? (
    <AuditTab
      auditData={auditData}
      auditError={auditError}
      loadingAudit={loadingAudit}
      loadAudit={loadAudit}
      reviewBusyId={reviewBusyId}
      reviewRule={reviewRule}
      copied={copied}
      copy={copy}
    />
  ) : null}

  {/* 分析记录 tab */}
  {tab === "records" ? (
    <RecordsTab
      recordFilters={recordFilters}
      setRecordFilters={setRecordFilters}
      loadingRecords={loadingRecords}
      loadAnalysisRecords={loadAnalysisRecords}
      copied={copied}
      copy={copy}
      visibleRecords={visibleRecords}
      hideNonError={hideNonError}
      setHideNonError={setHideNonError}
      recordsTotal={recordsTotal}
      hasRecordFilters={hasRecordFilters}
      setClearConfirmOpen={setClearConfirmOpen}
      resultGroup={resultGroup}
      setResultGroup={setResultGroup}
      summaryTotal={summaryTotal}
      summaryCount={summaryCount}
      loadingMore={loadingMore}
      analysisRecords={analysisRecords}
      hiddenNonErrorCount={hiddenNonErrorCount}
      openRecordDetail={openRecordDetail}
      openTrace={openTrace}
    />
  ) : null}

  {/* 请求追踪 tab */}
  {tab === "trace" ? (
    <TraceTab
      recentTraces={recentTraces}
      loadingTraces={loadingTraces}
      loadRecentTraces={loadRecentTraces}
      traceQueryOpen={traceQueryOpen}
      setTraceQueryOpen={setTraceQueryOpen}
      traceIdInput={traceIdInput}
      setTraceIdInput={setTraceIdInput}
      loadingTrace={loadingTrace}
      loadTrace={loadTrace}
      copied={copied}
      copy={copy}
      openTraceDetail={openTraceDetail}
    />
  ) : null}

  {/* 规则详情弹窗：避免把详情塞进表格行导致列错位 */}
      <Modal
        isOpen={Boolean(detailRuleId)}
        onClose={closeRuleDetail}
        title={translate("Rule details")}
        size="full"
        footer={(
          <div className="flex w-full items-center justify-between gap-2">
            {ruleDetail?.rule && ruleDetail.rule.status !== "archived" ? (
              <Button size="sm" variant="outline" className="ui-btn-retry-danger" onClick={() => setArchiveTarget(ruleDetail.rule.ruleId)}>{translate("Archive")}</Button>
            ) : <span />}
            <Button size="sm" variant="ghost" onClick={closeRuleDetail}>{translate("Close")}</Button>
          </div>
        )}
      >
        <div className="space-y-4">
          {detailLoading ? <div className="text-xs text-text-muted">{translate("Loading…")}</div> : ruleDetail?.rule ? (() => {
            const rule = ruleDetail.rule;
            // 生命周期只读展示。
            const lifecycle = buildRuleLifecycleView(rule, ruleDetail.events || []);
            const fpRate = rule.hitCount > 0 ? `${Math.round(((rule.falsePositiveCount || 0) / rule.hitCount) * 100)}%` : "0%";
            return (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-base font-semibold text-text-main">{getProviderDisplayName(rule.provider)}</span>
                  <Badge variant="default" size="sm">{categoryLabel(rule.category)}</Badge>
                  <Badge variant="info" size="sm">{actionLabel(rule.action)}</Badge>
                  <StatusBadge status={rule.status} />
                  <span className="text-[11px] text-text-muted">v{rule.version ?? 1}</span>
                </div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
                  <Summary label={translate("Hits")} value={`${rule.hitCount ?? 0}`} />
                  <Summary label={translate("False positive rate")} value={fpRate} />
                  <Summary label={translate("TTL remaining")} value={formatRemaining(rule)} />
                  <Summary label={translate("Last hit")} value={formatTime(rule.lastHitAt)} />
                  <Summary label={translate("Source")} value={sourceLabel(rule.source)} />
                  <Summary label="ruleKey" value={rule.ruleKey || "-"} mono />
                </div>
                {/* 生命周期状态机只读展示 */}
                <div className="rounded-xl border border-border-subtle p-3">
                  <div className="text-xs font-medium text-text-muted">{translate("Lifecycle state machine")}</div>
                  <div className="mt-1 flex flex-wrap items-center gap-1 text-[11px]">
                    {lifecycle.states.map((item, index) => (
                      <span key={item.state} className="flex items-center gap-1">
                        {index > 0 ? <span className="text-text-muted">→</span> : null}
                        <span className={`rounded border px-1.5 py-0.5 ${item.current ? "border-brand-500 bg-brand-500/10 font-medium text-text-main" : item.reached ? "border-border-subtle bg-surface-2 text-text-main" : "border-border-subtle/60 text-text-muted"}`}>
                          {translate(STATUS_META[item.state]?.label || item.state)}
                          {item.timestamp ? <span className="ml-1 text-text-muted">{formatTime(item.timestamp)}</span> : null}
                        </span>
                      </span>
                    ))}
                  </div>
                  <div className="mt-1 text-[11px] text-text-muted">
                    {translate("Allowed transitions")}: {lifecycle.transitions.length ? lifecycle.transitions.map((item) => `${item.to}(${item.trigger})`).join(" / ") : translate("None")}
                  </div>
                </div>
                <div className="grid gap-3 md:grid-cols-2">
                  <JsonBlock title={translate("Match conditions")} value={rule.match} id="rule-match" copied={copied} copy={copy} />
                  <JsonBlock title={translate("Extract config")} value={rule.extract} id="rule-extract" copied={copied} copy={copy} />
                  <JsonBlock title={translate("Decay config")} value={rule.decay} id="rule-decay" copied={copied} copy={copy} />
                </div>
                <div>
                  <div className="text-xs font-medium text-text-muted">{translate("Lifecycle events")}</div>
                  <ol className="mt-2 space-y-2 border-l border-border pl-4">
                    {(ruleDetail.events || []).slice().sort((left, right) => String(left.createdAt || "").localeCompare(String(right.createdAt || ""))).map((event) => (
                      <li key={event.id} className="relative">
                        <span className="absolute -left-[21px] top-2 size-2 rounded-full bg-brand-500" />
                        <div className="flex flex-wrap items-center gap-2 text-[11px]">
                          <Badge variant="default" size="xs">{event.eventType}</Badge>
                          <span className="text-text-muted">{formatTime(event.createdAt)}</span>
                        </div>
                        <details className="mt-1 text-[11px] text-text-muted">
                          <summary className="cursor-pointer select-none">{translate("Payload")}</summary>
                          <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all custom-scrollbar">{pretty(event.payload)}</pre>
                        </details>
                      </li>
                    ))}
                    {!(ruleDetail.events || []).length ? <li className="text-[11px] text-text-muted">{translate("No lifecycle events")}</li> : null}
                  </ol>
                </div>
              </>
            );
          })() : <div className="text-xs text-text-muted">{translate("Failed to load rule details")}</div>}
        </div>
      </Modal>

      {/* 请求追踪详情弹窗：详情与时间线同屏，不再先展开再滚动页面 */}
      <Modal
        isOpen={traceDetailOpen}
        onClose={closeTraceDetail}
        title={translate("Trace details")}
        size="full"
        footer={<Button size="sm" variant="ghost" onClick={closeTraceDetail}>{translate("Close")}</Button>}
      >
        <div className="space-y-4 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-[11px] text-text-muted">{traceDetailTrace?.id || traceData?.traceId || traceIdInput || "-"}</span>
            <Button
              size="xs"
              variant="ghost"
              icon={copied === "trace-detail" ? "check" : "content_copy"}
              onClick={() => copy(traceDetailTrace?.id || traceData?.traceId || traceIdInput, "trace-detail")}
            >
              {copied === "trace-detail" ? translate("Copied!") : translate("Copy")}
            </Button>
          </div>
          {traceDetailTrace ? (
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              <Summary label={translate("Attempts")} value={traceDetailTrace.attempts?.length ? traceDetailTrace.attempts.map((attempt) => `${attempt.model} → ${attempt.status ?? "?"}`).join(" · ") : translate("None")} />
              <Summary label={translate("Skipped")} value={traceDetailTrace.skipped?.length ? traceDetailTrace.skipped.map((skip) => `${skip.model}（${skip.reason || translate("Cooling")}）`).join(" · ") : translate("None")} />
              <Summary label={translate("Cooling")} value={traceDetailTrace.cooling?.length ? traceDetailTrace.cooling.map((entry) => (entry.models?.length ? entry.models.join("、") : entry.provider)).join(" · ") : translate("None")} />
              <Summary label={translate("Final status")} value={traceDetailTrace.finalStatus ?? "-"} />
              <Summary label={translate("Result")} value={translate(TRACE_OUTCOME_LABELS[traceDetailTrace.outcome] || "Unknown")} />
              <Summary label={translate("Final model")} value={traceDetailTrace.finalModel || "-"} />
            </div>
          ) : null}
          <div className="rounded-xl border border-border-subtle p-3">
            <div className="text-xs font-semibold text-text-main">{translate("Trace timeline")}</div>
            <TraceTimeline items={traceTimeline} loading={loadingTrace} />
          </div>
        </div>
      </Modal>

      {/* 分析记录详情弹窗：字段、尝试明细、原始日志与时间线集中展示 */}
      <Modal
        isOpen={Boolean(recordDetail)}
        onClose={closeRecordDetail}
        title={translate("Analysis record details")}
        size="full"
        footer={<Button size="sm" variant="ghost" onClick={closeRecordDetail}>{translate("Close")}</Button>}
      >
        {recordDetail ? (
          <div className="space-y-4 text-xs">
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              <Summary label={translate("Time")} value={recordDetail.createdAt || "-"} />
              <Summary label={translate("Source")} value={sourceLabel(recordDetail.source)} />
              <Summary label={translate("Stage")} value={stageLabel(recordDetail.stage)} />
              <Summary label={translate("Result")} value={resultLabel(recordDetail.result)} />
              <Summary label={translate("Provider")} value={recordDetail.provider ? getProviderDisplayName(recordDetail.provider) : translate("Unrecognized")} />
              <Summary label={translate("Model")} value={recordDetail.model || translate("Unrecognized")} mono />
              <Summary label={translate("Status")} value={recordDetail.statusCode ?? "-"} />
              <Summary label={translate("Signature")} value={recordDetail.signature || "-"} mono />
              <Summary label={translate("Rule ID")} value={recordDetail.ruleId || "-"} mono />
              <Summary label={translate("Reason")} value={reasonLabel(recordDetail.reason)} />
              <Summary label={translate("Target")} value={recordDetail.aiTarget || "-"} mono />
              <Summary label={translate("Hit model")} value={recordDetail.aiModel || "-"} mono />
              <Summary label={translate("Total tokens")} value={`${(Number(recordDetail.promptTokens) || 0) + (Number(recordDetail.completionTokens) || 0) || "-"}`} />
            </div>
            <div className="rounded-xl border border-border-subtle p-3">
              <div className="text-xs font-semibold text-text-main">{translate("Attempt details")}</div>
              {recordDetail.attempts?.length ? (
                <div className="mt-2 space-y-1">
                  {recordDetail.attempts.map((attempt, index) => (
                    <div key={`${recordDetail.id}-detail-${index}`} className="font-mono text-[11px] text-text-main">
                      {`${index + 1}. ${attempt.model || "-"} · ${attempt.status ?? attempt.error ?? "-"} · ${attempt.durationMs ?? "-"}ms · ${attempt.promptTokens ?? "—"}/${attempt.completionTokens ?? "—"} tokens`}
                      {attempt.promptTokens == null ? <span className="text-text-muted">{` · ${translate("Usage not returned (may still be billed)")}`}</span> : null}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="mt-2 text-[11px] text-text-muted">{translate("No attempts recorded")}</div>
              )}
            </div>
            <div className="rounded-xl border border-border-subtle p-3 text-[11px] text-text-muted">
              <span className="font-medium">{translate("Raw log")}: </span>
              {recordDetail.rawLine
                ? <span className="break-all font-mono text-text-main">{recordDetail.rawLine}</span>
                : translate("Not recorded")}
            </div>
            <div className="rounded-xl border border-border-subtle p-3">
              <div className="text-xs font-semibold text-text-main">{translate("Trace timeline")}</div>
              {recordDetail.traceId ? (
                <TraceTimeline items={traceTimeline} loading={loadingTrace} />
              ) : (
                <div className="mt-2 text-[11px] text-text-muted">{translate("No trace linked to this record")}</div>
              )}
            </div>
          </div>
        ) : null}
      </Modal>

      {/* 规则安全编辑：动作/冷却/类别/作用域/provider/model，保存前二次确认 */}
      <Modal
        isOpen={Boolean(editTarget)}
        onClose={closeEditRule}
        title={translate("Edit rule")}
        size="lg"
        footer={(
          <div className="flex w-full items-center justify-between gap-2">
            {editTarget?.defaults ? (
              <Button size="sm" variant="outline" onClick={() => setRestoreTarget(editTarget)}>{translate("Restore defaults")}</Button>
            ) : <span />}
            <div className="flex items-center gap-2">
              <Button size="sm" variant="ghost" onClick={closeEditRule}>{translate("Cancel")}</Button>
              <Button
                size="sm"
                variant="primary"
                disabled={editForm.scope === "model" && !editForm.model.trim()}
                onClick={() => setEditConfirmOpen(true)}
              >
                {translate("Save")}
              </Button>
            </div>
          </div>
        )}
      >
        <div className="space-y-3 text-xs text-text-main">
          <p className="leading-5 text-text-muted">
            {translate("Cooldown is clamped to 1000–86400000 ms; changes are recorded in the audit log.")}
          </p>
          <label className="block">
            <span className="mb-1 block text-text-muted">{translate("Action")}</span>
            <select className={`${inputClassName} w-full`} value={editForm.action} onChange={(event) => setEditForm((current) => ({ ...current, action: event.target.value }))}>
              {EDIT_ACTIONS.map((item) => <option key={item.value} value={item.value}>{translate(item.label)}</option>)}
            </select>
          </label>
          <label className="block">
            <span className="mb-1 block text-text-muted">{translate("Cooldown (ms)")}</span>
            <input
              type="number"
              min={1000}
              max={86400000}
              step={1000}
              className={`${inputClassName} w-full`}
              value={editForm.cooldownMs}
              onChange={(event) => setEditForm((current) => ({ ...current, cooldownMs: event.target.value }))}
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-text-muted">{translate("Category")}</span>
            <select className={`${inputClassName} w-full`} value={editForm.category} onChange={(event) => setEditForm((current) => ({ ...current, category: event.target.value }))}>
              {(ruleCategories.length ? ruleCategories : Object.keys(CATEGORY_LABELS)).map((category) => (
                <option key={category} value={category}>{categoryLabel(category)}</option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="mb-1 block text-text-muted">{translate("Provider")}</span>
            <input
              className={`${inputClassName} w-full`}
              value={editForm.provider}
              onChange={(event) => setEditForm((current) => ({ ...current, provider: event.target.value }))}
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-text-muted">{translate("Scope")}</span>
            <select className={`${inputClassName} w-full`} value={editForm.scope} onChange={(event) => setEditForm((current) => ({ ...current, scope: event.target.value }))}>
              <option value="provider">{translate("Provider")}</option>
              <option value="model">{translate("Model")}</option>
            </select>
            <span className="mt-1 block text-[11px] text-text-muted">{translate("Provider scope matches every model of the provider.")}</span>
          </label>
          <label className="block">
            <span className="mb-1 block text-text-muted">{translate("Model")}</span>
            <input
              className={`${inputClassName} w-full`}
              value={editForm.model}
              disabled={editForm.scope !== "model"}
              placeholder={translate("No model")}
              onChange={(event) => setEditForm((current) => ({ ...current, model: event.target.value }))}
            />
          </label>
        </div>
      </Modal>

      {/* 编辑保存二次确认 */}
      <ConfirmModal
        isOpen={editConfirmOpen}
        onClose={() => { if (!savingEdit) setEditConfirmOpen(false); }}
        onConfirm={submitEditRule}
        title={translate("Save")}
        message={translate("Cooldown is clamped to 1000–86400000 ms; changes are recorded in the audit log.")}
        confirmText={translate("Save")}
        cancelText={translate("Cancel")}
        variant="primary"
        loading={savingEdit}
      />

      {/* 删除单条规则二次确认 */}
      <ConfirmModal
        isOpen={Boolean(deleteTarget)}
        onClose={() => { if (!deleting) setDeleteTarget(null); }}
        onConfirm={confirmDeleteRule}
        title={translate("Delete this rule?")}
        message={translate("This permanently deletes the rule.")}
        confirmText={translate("Delete")}
        cancelText={translate("Cancel")}
        variant="danger"
        loading={deleting}
      />

      {/* 恢复默认二次确认 */}
      <ConfirmModal
        isOpen={Boolean(restoreTarget)}
        onClose={() => { if (!restoring) setRestoreTarget(null); }}
        onConfirm={confirmRestoreRule}
        title={translate("Restore defaults for this rule?")}
        message={translate("This removes manual edits and re-enables the rule.")}
        confirmText={translate("Restore defaults")}
        cancelText={translate("Cancel")}
        variant="primary"
        loading={restoring}
      />

      {/* 清空学习规则二次确认 */}
      <ConfirmModal
        isOpen={clearRulesOpen}
        onClose={() => { if (!clearingRules) setClearRulesOpen(false); }}
        onConfirm={confirmClearRules}
        title={translate("Clear learned rules?")}
        message={translate("This removes learned rules only; built-in and user rules are kept.")}
        confirmText={translate("Clear")}
        cancelText={translate("Cancel")}
        variant="danger"
        loading={clearingRules}
      />

      {/* 归档二次确认：文案固定，避免误操作 */}
      <ConfirmModal
        isOpen={Boolean(archiveTarget)}
        onClose={() => { if (!archiveBusy) setArchiveTarget(null); }}
        onConfirm={confirmArchiveRule}
        title={translate("Archive this rule?")}
        message={translate("After archiving, matching stops immediately and the original weight is restored; the record is kept for auditing, and after a manual archive the same error type will not be rebuilt automatically for 7 days. This action cannot be undone.")}
        confirmText={translate("Archive")}
        cancelText={translate("Cancel")}
        variant="danger"
        loading={archiveBusy}
      />

      {/* 清空分析记录：只删分析记录，不影响规则/配置/日志/任务历史 */}
      <ConfirmModal
        isOpen={clearConfirmOpen}
        onClose={() => { if (!clearingRecords) setClearConfirmOpen(false); }}
        onConfirm={clearRecords}
        title={translate("Clear analysis records?")}
        message={translateTemplate("This permanently deletes {count} analysis records; rules, provider settings, console logs, and job history are not affected. This action cannot be undone.", { count: recordsTotal })}
        confirmText={translate("Clear")}
        cancelText={translate("Cancel")}
        variant="danger"
        loading={clearingRecords}
      />
    </div>
  );
}

