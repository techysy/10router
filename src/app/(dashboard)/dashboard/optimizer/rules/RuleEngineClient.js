"use client";

// 规则引擎面板：规则列表/详情/归档 + 手动冷启动 job（范围选择、候选确认、未知签名提示）。
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import Button from "@/shared/components/Button";
import Toggle from "@/shared/components/Toggle";
import { translate as translateRuntime, onLocaleChange } from "@/i18n/runtime";
import { buildRuleLifecycleView } from "@/lib/optimizer/ruleLifecycle.js";

// 词典翻译包装：使用优化器独立语言包。
function translate(text) {
  // 运行时代翻译，缺失时回退英文原文。
  return translateRuntime(text, "optimizer");
}

// 可选的日志时间范围。
const RANGES = [
  { value: "1h", hours: 1, label: "Last 1 hour" },
  { value: "2h", hours: 2, label: "Last 2 hours" },
  { value: "4h", hours: 4, label: "Last 4 hours" },
  { value: "12h", hours: 12, label: "Last 12 hours" },
  { value: "1d", days: 1, label: "Last 1 day" },
  { value: "3d", days: 3, label: "Last 3 days" },
  { value: "7d", days: 7, label: "Last 7 days" },
  { value: "14d", days: 14, label: "Last 14 days" },
];

// 将范围值转换为 API 请求体。
function rangeToBody(value) {
  // 查找对应范围定义。
  const item = RANGES.find((range) => range.value === value) || RANGES[5];
  // 小时优先，否则天数。
  return item.hours ? { hours: item.hours } : { days: item.days };
}

// 通用输入框样式。
const inputClassName = "h-9 rounded-lg border border-border-subtle bg-surface-1 px-3 text-sm text-text-main outline-none focus:border-brand";

// 规则状态筛选项。
const STATUS_FILTERS = [
  { value: "active,decaying,pending_review", label: "Active" },
  { value: "archived", label: "Archived" },
  { value: "", label: "All" },
];

// 可选错误类别。
const CATEGORIES = ["short_rate_limit", "queue", "quota_exhausted", "auth_or_forbidden", "transport", "server_error", "unknown"];

// 可选动作。
const ACTIONS = ["cooldown", "avoid", "prefer", "exclude", "excludeAll", "observe", "pause"];

// 将逗号/换行分隔的文本拆成去空数组。
function splitList(text) {
  // 支持中英文逗号与换行分隔。
  return String(text || "").split(/[,\n，]/).map((item) => item.trim()).filter(Boolean);
}

export default function RuleEngineClient() {
  // 语言切换重渲染触发器。
  const [, setLocaleTick] = useState(0);
  // 当前 tab：rules / candidates。
  const [tab, setTab] = useState("rules");
  // 规则列表数据。
  const [rules, setRules] = useState([]);
  // 规则列表加载状态。
  const [loadingRules, setLoadingRules] = useState(false);
  // 规则状态过滤值。
  const [statusFilter, setStatusFilter] = useState(STATUS_FILTERS[0].value);
  // 展开的规则详情。
  const [expandedRuleId, setExpandedRuleId] = useState(null);
  // 规则详情数据（含生命周期事件）。
  const [ruleDetail, setRuleDetail] = useState(null);
  // 操作提示信息。
  const [message, setMessage] = useState("");
  // 冷启动范围选择。
  const [range, setRange] = useState("3d");
  // 是否对未知签名启用 AI 归纳。
  const [enableAi, setEnableAi] = useState(false);
  // 供应商过滤输入（逗号分隔）。
  const [providersInput, setProvidersInput] = useState("");
  // 启动中状态。
  const [starting, setStarting] = useState(false);
  // 当前正在轮询的 jobId。
  const [activeJobId, setActiveJobId] = useState(null);
  // 最近一次任务对象。
  const [job, setJob] = useState(null);
  // 最近一次任务的候选列表。
  const [candidates, setCandidates] = useState([]);
  // 已勾选的候选 id 集合。
  const [selectedCandidateIds, setSelectedCandidateIds] = useState([]);
  // 是否展开新建规则/测试器面板。
  const [showCreate, setShowCreate] = useState(false);
  // 草稿规则表单状态。
  const [draft, setDraft] = useState({ provider: "", category: "server_error", action: "avoid", status: "", bodyContains: "", bodyNotContains: "", headerContains: "", confirm: false });
  // 保存草稿规则中状态。
  const [savingRule, setSavingRule] = useState(false);
  // 单行测试事件输入。
  const [testEvent, setTestEvent] = useState({ provider: "", status: "500", body: "" });
  // 单行测试结果。
  const [testResult, setTestResult] = useState(null);
  // 单行测试执行中状态。
  const [testing, setTesting] = useState(false);
  // 批量回放日志范围。
  const [replayRange, setReplayRange] = useState("3d");
  // 批量回放结果。
  const [replayResult, setReplayResult] = useState(null);
  // 批量回放执行中状态。
  const [replaying, setReplaying] = useState(false);
  // 审计数据（规则命中/误伤汇总、待审队列、未知签名）。
  const [auditData, setAuditData] = useState(null);
  // 审计数据加载状态。
  const [loadingAudit, setLoadingAudit] = useState(false);
  // 正在处理的待审规则 id。
  const [reviewBusyId, setReviewBusyId] = useState(null);
  // traceId 时间线查询输入。
  const [traceIdInput, setTraceIdInput] = useState("");
  // traceId 时间线结果。
  const [traceData, setTraceData] = useState(null);
  // traceId 时间线加载状态。
  const [loadingTrace, setLoadingTrace] = useState(false);

  // 分析记录页签：列表、过滤条件与加载状态。
  const [analysisRecords, setAnalysisRecords] = useState([]);
  const [recordFilters, setRecordFilters] = useState({ source: "", result: "", signature: "", jobId: "" });
  const [loadingRecords, setLoadingRecords] = useState(false);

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
        if (data.ok) setAuditData(data);
        else setMessage(data.error || translate("Failed to load audit data"));
      })
      .catch(() => setMessage(translate("Failed to load audit data")))
      .finally(() => setLoadingAudit(false));
  }, []);

  // 切换到审计页签时加载数据。
  useEffect(() => {
    // 非审计页签不加载。
    if (tab !== "audit") return undefined;
    // 异步触发加载，避免 effect 内同步 setState。
    const timer = setTimeout(() => loadAudit(), 0);
    // 清理定时器。
    return () => clearTimeout(timer);
  }, [tab, loadAudit]);

  // 加载分析记录，支持按来源/结果/签名/job 过滤。
  const loadAnalysisRecords = useCallback(() => {
    // 开始加载。
    setLoadingRecords(true);
    // 构造查询参数。
    const params = new URLSearchParams();
    // 逐项写入非空过滤条件。
    for (const key of ["source", "result", "signature", "jobId"]) {
      if (recordFilters[key]) params.set(key, recordFilters[key]);
    }
    // 限制返回条数。
    params.set("limit", "300");
    // 请求分析记录接口。
    fetch(`/api/optimizer/analysis-records?${params.toString()}`)
      .then((response) => response.json())
      .then((data) => {
        // 写入记录列表。
        setAnalysisRecords(Array.isArray(data.records) ? data.records : []);
        // 接口错误提示。
        if (data.error) setMessage(data.error);
      })
      .catch(() => setMessage(translate("Failed to load analysis records")))
      .finally(() => setLoadingRecords(false));
  }, [recordFilters]);

  // 切换到分析记录页签时加载。
  useEffect(() => {
    // 非当前页签不加载。
    if (tab !== "records") return undefined;
    // 异步触发，避免 effect 内同步 setState。
    const timer = setTimeout(() => loadAnalysisRecords(), 0);
    // 清理定时器。
    return () => clearTimeout(timer);
  }, [tab, loadAnalysisRecords]);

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
          setMessage(translate(status === "active" ? "Rule approved" : "Rule rejected"));
          loadAudit();
          loadRules();
        } else {
          setMessage(data.error || translate("Review action failed"));
        }
      })
      .catch(() => setMessage(translate("Review action failed")))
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

  // 轮询当前冷启动任务状态，完成后刷新规则列表。
  useEffect(() => {
    // 无活动任务时不轮询。
    if (!activeJobId) return undefined;
    // 停止标记，避免卸载后继续更新。
    let stopped = false;
    let timer = null;
    // 轮询函数。
    const poll = () => {
      // 查询任务详情与候选。
      fetch(`/api/optimizer/rules/jobs?jobId=${encodeURIComponent(activeJobId)}`)
        .then((response) => response.json())
        .then((data) => {
          // 已停止时忽略结果。
          if (stopped) return;
          // 更新任务与候选。
          if (data.job) {
            setJob(data.job);
            setCandidates(Array.isArray(data.candidates) ? data.candidates : []);
          }
          // 仍在运行则继续轮询。
          if (data.job && data.job.status === "running") {
            timer = setTimeout(poll, 1500);
          } else if (data.job) {
            // 结束：停止轮询并刷新规则列表。
            setActiveJobId(null);
            setMessage(data.job.status === "completed" ? translate("Analysis task completed") : translate("Analysis task failed"));
            loadRules();
          } else {
            // 任务不存在时停止。
            setActiveJobId(null);
          }
        })
        .catch(() => {
          // 网络异常稍后重试。
          if (!stopped) timer = setTimeout(poll, 2500);
        });
    };
    // 启动第一次轮询。
    poll();
    // 清理定时器。
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [activeJobId, loadRules]);

  // 设置活动 job 并清空旧候选与勾选。
  const setJobIdAndClear = (jobId) => {
    // 清空候选和勾选状态。
    setCandidates([]);
    setSelectedCandidateIds([]);
    // 记录任务并开始轮询。
    setActiveJobId(jobId);
  };

  // 启动冷启动 job。
  const startJob = () => {
    // 防止重复点击。
    if (starting) return;
    setStarting(true);
    setMessage("");
    // 解析供应商过滤（逗号分隔）。
    const providers = providersInput.split(",").map((item) => item.trim()).filter(Boolean);
    // 构造请求体。
    const body = { ...rangeToBody(range), enableAi, ...(providers.length ? { providers } : {}) };
    // 提交创建任务请求。
    fetch("/api/optimizer/rules/jobs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
      .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
      .then(({ ok, data }) => {
        // 成功后开始轮询。
        if (ok && data.jobId) {
          setJobIdAndClear(data.jobId);
          setMessage(translate("Analysis task started"));
        } else {
          setMessage(data.error || translate("Failed to start analysis"));
        }
      })
      .catch(() => setMessage(translate("Failed to start analysis")))
      .finally(() => setStarting(false));
  };

  // 展开/收起规则详情并加载事件。
  const toggleRuleDetail = (ruleId) => {
    // 已展开则收起。
    if (expandedRuleId === ruleId) {
      setExpandedRuleId(null);
      setRuleDetail(null);
      return;
    }
    // 展开并请求详情。
    setExpandedRuleId(ruleId);
    setRuleDetail(null);
    fetch(`/api/optimizer/rules/${encodeURIComponent(ruleId)}`)
      .then((response) => response.json())
      .then((data) => {
        // 写入详情。
        if (data.rule) setRuleDetail(data);
        else setMessage(data.error || translate("Failed to load rule details"));
      })
      .catch(() => setMessage(translate("Failed to load rule details")));
  };

  // 手动归档规则。
  const archiveRule = (ruleId) => {
    // 发送归档请求。
    fetch(`/api/optimizer/rules/${encodeURIComponent(ruleId)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: "archived", reason: "manual" }) })
      .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
      .then(({ ok, data }) => {
        // 成功提示并刷新。
        if (ok && data.ok) {
          setMessage(translate("Rule archived"));
          setExpandedRuleId(null);
          loadRules();
        } else {
          setMessage(data.error || translate("Failed to archive rule"));
        }
      })
      .catch(() => setMessage(translate("Failed to archive rule")));
  };

  // 勾选/取消勾选候选。
  const toggleCandidate = (candidateId) => {
    // 已勾选则移除，否则追加。
    setSelectedCandidateIds((prev) => (prev.includes(candidateId) ? prev.filter((id) => id !== candidateId) : [...prev, candidateId]));
  };

  // 全选/清空 pending 候选。
  const toggleSelectAll = () => {
    // 只允许勾选 pending 候选。
    const pendingIds = candidates.filter((item) => item.status === "pending").map((item) => item.candidateId);
    // 全部已选时清空，否则全选。
    setSelectedCandidateIds((prev) => (prev.length >= pendingIds.length ? [] : pendingIds));
  };

  // 批量确认或驳回候选。
  const confirmCandidates = (action) => {
    // 无勾选时直接返回。
    if (!selectedCandidateIds.length) return;
    // 提交批量处理请求。
    fetch("/api/optimizer/rules/candidates", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids: selectedCandidateIds, action }) })
      .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
      .then(({ ok, data }) => {
        // 成功提示并刷新候选与规则列表。
        if (ok) {
          setMessage(translate("Candidates confirmed"));
          setSelectedCandidateIds([]);
          // 重新拉取当前 job 的候选。
          if (job?.jobId) {
            fetch(`/api/optimizer/rules/candidates?jobId=${encodeURIComponent(job.jobId)}`)
              .then((response) => response.json())
              .then((list) => setCandidates(Array.isArray(list.candidates) ? list.candidates : []))
              .catch(() => {});
          }
          // 刷新规则列表。
          loadRules();
        } else {
          setMessage(data.error || translate("Failed to confirm candidates"));
        }
      })
      .catch(() => setMessage(translate("Failed to confirm candidates")));
  };

  // 构造当前草稿规则请求体。
  const buildDraftRuleBody = () => {
    // 解析状态码并过滤非法值。
    const status = splitList(draft.status).map((value) => Number(value)).filter((value) => Number.isInteger(value));
    // 返回结构化规则对象。
    return {
      provider: String(draft.provider || "").trim(),
      category: draft.category,
      action: draft.action,
      match: {
        status,
        bodyContains: splitList(draft.bodyContains),
        bodyNotContains: splitList(draft.bodyNotContains),
        headerContains: splitList(draft.headerContains),
      },
    };
  };

  // 保存草稿规则（POST /api/optimizer/rules）。
  const saveDraftRule = () => {
    // 防重复提交。
    if (savingRule) return;
    setSavingRule(true);
    setMessage("");
    // 提交创建请求。
    fetch("/api/optimizer/rules", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...buildDraftRuleBody(), confirm: draft.confirm === true }) })
      .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
      .then(({ ok, data }) => {
        // 成功提示并刷新列表。
        if (ok && data.ok) {
          setMessage(translate("Rule created"));
          setShowCreate(false);
          loadRules();
        } else {
          setMessage(data.error || translate("Failed to create rule"));
        }
      })
      .catch(() => setMessage(translate("Failed to create rule")))
      .finally(() => setSavingRule(false));
  };

  // 单行测试当前草稿规则。
  const testDraftRule = () => {
    // 防重复提交。
    if (testing) return;
    setTesting(true);
    setTestResult(null);
    // 构造事件输入。
    const event = { provider: String(testEvent.provider || draft.provider || "").trim(), status: Number(testEvent.status) || 500, body: testEvent.body };
    // 调用测试接口。
    fetch("/api/optimizer/rules/test", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ rule: buildDraftRuleBody(), event }) })
      .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
      .then(({ ok, data }) => {
        // 展示结果或错误。
        if (ok && data.ok) setTestResult(data);
        else setMessage(data.error || translate("Failed to test rule"));
      })
      .catch(() => setMessage(translate("Failed to test rule")))
      .finally(() => setTesting(false));
  };

  // 批量回放草稿或已存规则。
  const replayRule = (ruleId) => {
    // 防重复提交。
    if (replaying) return;
    setReplaying(true);
    setReplayResult(null);
    // 构造回放请求体。
    const body = { ...rangeToBody(replayRange), ...(ruleId ? { ruleId } : { rule: buildDraftRuleBody() }) };
    // 调用回放接口。
    fetch("/api/optimizer/rules/replay", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
      .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
      .then(({ ok, data }) => {
        // 展示结果或错误。
        if (ok && data.ok) setReplayResult({ ...data, target: ruleId || "draft" });
        else setMessage(data.error || translate("Failed to replay rule"));
      })
      .catch(() => setMessage(translate("Failed to replay rule")))
      .finally(() => setReplaying(false));
  };

  // 查询 traceId 时间线（错误事件 + 相关日志行）。
  const loadTrace = () => {
    // 去除首尾空白。
    const traceId = String(traceIdInput || "").trim();
    // 空值提示。
    if (!traceId) {
      setMessage(translate("traceId is required"));
      return;
    }
    setLoadingTrace(true);
    setTraceData(null);
    // 请求时间线接口。
    fetch(`/api/optimizer/rules/trace?traceId=${encodeURIComponent(traceId)}`)
      .then((response) => response.json().then((data) => ({ ok: response.ok, data })))
      .then(({ ok, data }) => {
        // 写入结果或错误提示。
        if (ok && data.ok) setTraceData(data);
        else setMessage(data.error || translate("Failed to load trace timeline"));
      })
      .catch(() => setMessage(translate("Failed to load trace timeline")))
      .finally(() => setLoadingTrace(false));
  };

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

  // 任务统计信息（未知签名与 cooldown 校准）。
  const stats = job?.stats || null;

  // 渲染页面主体。
  return (
    <div className="space-y-4">
      {/* 顶部标题与返回入口 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-lg font-semibold text-text-main">{translate("Rule Engine")}</h1>
          <p className="text-xs text-text-muted">{translate("Real-time rule matching, cold-start rule candidates and rule lifecycle management.")}</p>
        </div>
        <Link href="/dashboard/optimizer" className="text-xs text-brand hover:underline">
          ← {translate("Back to Optimizer")}
        </Link>
      </div>

      {/* 操作提示条 */}
      {message ? <div className="rounded-lg border border-border-subtle bg-surface-2/60 px-3 py-2 text-xs text-text-muted">{message}</div> : null}

      {/* Tab 切换 */}
      <div className="flex gap-2">
        <Button size="sm" variant={tab === "rules" ? "primary" : "outline"} onClick={() => setTab("rules")}>{translate("Rules")}</Button>
        <Button size="sm" variant={tab === "candidates" ? "primary" : "outline"} onClick={() => setTab("candidates")}>{translate("Cold-start Candidates")}</Button>
        <Button size="sm" variant={tab === "audit" ? "primary" : "outline"} onClick={() => setTab("audit")}>{translate("Audit & Review")}</Button>
        <Button size="sm" variant={tab === "trace" ? "primary" : "outline"} onClick={() => setTab("trace")}>{translate("Trace Timeline")}</Button>
        <Button size="sm" variant={tab === "records" ? "primary" : "outline"} onClick={() => setTab("records")}>{translate("Analysis Records")}</Button>
      </div>

      {/* 规则列表 tab */}
      {tab === "rules" ? (
        <section className="rounded-xl border border-border-subtle bg-surface-2/40 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-text-muted">{translate("Status filter")}</span>
            <select className={inputClassName} value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
              {STATUS_FILTERS.map((item) => (
                <option key={item.value || "all"} value={item.value}>{translate(item.label)}</option>
              ))}
            </select>
            <Button size="sm" variant="outline" onClick={loadRules} loading={loadingRules}>{translate("Refresh")}</Button>
            <Button size="sm" variant={showCreate ? "outline" : "primary"} onClick={() => setShowCreate((value) => !value)} className="ml-auto">{translate("New Rule / Tester")}</Button>
          </div>

          {/* 新建规则 + 单行测试器 + 批量回放面板 */}
          {showCreate ? (
            <div className="mt-3 space-y-3 rounded-lg border border-border-subtle bg-surface-1 p-3">
              <div className="text-xs font-medium text-text-muted">{translate("Rule draft")}</div>
              {/* 草稿规则字段 */}
              <div className="grid gap-2 md:grid-cols-3">
                <input className={inputClassName} placeholder={translate("Provider")} value={draft.provider} onChange={(event) => setDraft((prev) => ({ ...prev, provider: event.target.value }))} />
                <select className={inputClassName} value={draft.category} onChange={(event) => setDraft((prev) => ({ ...prev, category: event.target.value }))}>
                  {CATEGORIES.map((item) => (<option key={item} value={item}>{item}</option>))}
                </select>
                <select className={inputClassName} value={draft.action} onChange={(event) => setDraft((prev) => ({ ...prev, action: event.target.value }))}>
                  {ACTIONS.map((item) => (<option key={item} value={item}>{item}</option>))}
                </select>
                <input className={inputClassName} placeholder={translate("Status codes (comma separated)")} value={draft.status} onChange={(event) => setDraft((prev) => ({ ...prev, status: event.target.value }))} />
                <input className={inputClassName} placeholder={translate("Body contains (comma separated)")} value={draft.bodyContains} onChange={(event) => setDraft((prev) => ({ ...prev, bodyContains: event.target.value }))} />
                <input className={inputClassName} placeholder={translate("Body must not contain (comma separated)")} value={draft.bodyNotContains} onChange={(event) => setDraft((prev) => ({ ...prev, bodyNotContains: event.target.value }))} />
                <input className={inputClassName} placeholder={translate("Header contains (comma separated)")} value={draft.headerContains} onChange={(event) => setDraft((prev) => ({ ...prev, headerContains: event.target.value }))} />
                {/* 高风险动作需要显式确认 */}
                {draft.action === "exclude" || draft.action === "excludeAll" ? (
                  <label className="flex items-center gap-2 text-xs text-text-muted">
                    <input type="checkbox" checked={draft.confirm === true} onChange={(event) => setDraft((prev) => ({ ...prev, confirm: event.target.checked }))} />
                    {translate("Confirm high-risk exclude action")}
                  </label>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="primary" loading={savingRule} onClick={saveDraftRule}>{translate("Save Rule")}</Button>
                <Button size="sm" variant="outline" loading={replaying} onClick={() => replayRule(null)}>{translate("Batch Replay")}</Button>
                <select className={inputClassName} value={replayRange} onChange={(event) => setReplayRange(event.target.value)}>
                  {RANGES.map((item) => (<option key={item.value} value={item.value}>{translate(item.label)}</option>))}
                </select>
              </div>

              {/* 单行测试器 */}
              <div className="border-t border-border-subtle/60 pt-2">
                <div className="text-xs font-medium text-text-muted">{translate("Test event")}</div>
                <div className="mt-1 grid gap-2 md:grid-cols-4">
                  <input className={inputClassName} placeholder={translate("Provider")} value={testEvent.provider} onChange={(event) => setTestEvent((prev) => ({ ...prev, provider: event.target.value }))} />
                  <input className={inputClassName} placeholder="status" value={testEvent.status} onChange={(event) => setTestEvent((prev) => ({ ...prev, status: event.target.value }))} />
                  <input className={`${inputClassName} md:col-span-2`} placeholder="body / error message" value={testEvent.body} onChange={(event) => setTestEvent((prev) => ({ ...prev, body: event.target.value }))} />
                </div>
                <div className="mt-2 flex items-center gap-2">
                  <Button size="sm" variant="outline" loading={testing} onClick={testDraftRule}>{testing ? translate("Testing…") : translate("Test Rule")}</Button>
                  {testResult ? (
                    <span className="text-xs text-text-muted">{translate("Matched")}: {String(testResult.matched)} · {testResult.signature} {testResult.decision ? `· ${testResult.decision.action}` : ""}</span>
                  ) : null}
                </div>
                {testResult ? (
                  <pre className="mt-2 max-h-40 overflow-auto rounded border border-border-subtle bg-surface-2/40 p-2 text-[11px]">{pretty({ matched: testResult.matched, decision: testResult.decision, signature: testResult.signature, normalized: testResult.normalized?.extracted })}</pre>
                ) : null}
              </div>
            </div>
          ) : null}

          {/* 规则表格 */}
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-left text-xs text-text-main">
              <thead className="text-text-muted">
                <tr>
                  <th className="px-2 py-1">{translate("Provider")}</th>
                  <th className="px-2 py-1">{translate("Category")}</th>
                  <th className="px-2 py-1">{translate("Action")}</th>
                  <th className="px-2 py-1">{translate("Source")}</th>
                  <th className="px-2 py-1">{translate("Status")}</th>
                  <th className="px-2 py-1">{translate("Hits")}</th>
                  <th className="px-2 py-1">{translate("False positive rate")}</th>
                  <th className="px-2 py-1">{translate("TTL remaining")}</th>
                  <th className="px-2 py-1">{translate("Last hit")}</th>
                  <th className="px-2 py-1">{translate("Actions")}</th>
                </tr>
              </thead>
              <tbody>
                {rules.length === 0 ? (
                  <tr><td colSpan={10} className="px-2 py-4 text-center text-text-muted">{loadingRules ? translate("Loading…") : translate("No rules found")}</td></tr>
                ) : rules.map((rule) => (
                  <tr key={rule.ruleId} className="border-t border-border-subtle/50 align-top">
                    <td className="px-2 py-1">{rule.provider || "-"}</td>
                    <td className="px-2 py-1">{rule.category || "-"}</td>
                    <td className="px-2 py-1">{rule.action || "-"}</td>
                    <td className="px-2 py-1">{rule.source || "-"}</td>
                    <td className="px-2 py-1">{translate(rule.status || "-")}</td>
                    <td className="px-2 py-1">{rule.hitCount ?? 0}</td>
                    <td className="px-2 py-1">{rule.hitCount > 0 ? `${Math.round(((rule.falsePositiveCount || 0) / rule.hitCount) * 100)}%` : "0%"}</td>
                    <td className="px-2 py-1">{formatRemaining(rule)}</td>
                    <td className="px-2 py-1">{rule.lastHitAt || "-"}</td>
                    <td className="px-2 py-1">
                      <div className="flex gap-1">
                        <Button size="xs" variant="outline" onClick={() => toggleRuleDetail(rule.ruleId)}>{translate("Rule details")}</Button>
                        <Button size="xs" variant="outline" loading={replaying} onClick={() => replayRule(rule.ruleId)}>{translate("Batch Replay")}</Button>
                        {rule.status !== "archived" ? (
                          <Button size="xs" variant="danger" onClick={() => archiveRule(rule.ruleId)}>{translate("Archive")}</Button>
                        ) : null}
                      </div>
                    </td>
                    {/* 展开详情行 */}
                    {expandedRuleId === rule.ruleId ? (
                      <td colSpan={10} className="px-2 pb-2">
                        {ruleDetail ? (
                          <div className="space-y-2 rounded-lg border border-border-subtle bg-surface-1 p-2">
                            {/* 生命周期只读状态机：展示当前状态、到达时间与允许迁移 */}
                            {(() => {
                              // 计算只读状态机视图。
                              const lifecycle = buildRuleLifecycleView(ruleDetail.rule || {}, ruleDetail.events || []);
                              // 渲染状态流。
                              return (
                                <div>
                                  <div className="text-xs font-medium text-text-muted">{translate("Lifecycle state machine")}</div>
                                  <div className="mt-1 flex flex-wrap items-center gap-1 text-[11px]">
                                    {lifecycle.states.map((item, index) => (
                                      <span key={item.state} className="flex items-center gap-1">
                                        {index > 0 ? <span className="text-text-muted">→</span> : null}
                                        <span className={`rounded border px-1.5 py-0.5 ${item.current ? "border-brand-500 bg-brand-500/10 font-medium text-text-main" : item.reached ? "border-border-subtle bg-surface-2 text-text-main" : "border-border-subtle/60 text-text-muted"}`}>
                                          {translate(item.state)}
                                          {item.timestamp ? <span className="ml-1 text-text-muted">{item.timestamp}</span> : null}
                                        </span>
                                      </span>
                                    ))}
                                  </div>
                                  <div className="mt-1 text-[11px] text-text-muted">
                                    {translate("Allowed transitions")}: {lifecycle.transitions.length ? lifecycle.transitions.map((item) => `${item.to}(${item.trigger})`).join(" / ") : translate("None")}
                                  </div>
                                </div>
                              );
                            })()}
                            <div className="grid gap-2 md:grid-cols-3">
                              <div>
                                <div className="font-medium text-text-muted">{translate("Match conditions")}</div>
                                <pre className="max-h-40 overflow-auto text-[11px]">{pretty(ruleDetail.rule?.match)}</pre>
                              </div>
                              <div>
                                <div className="font-medium text-text-muted">{translate("Extract config")}</div>
                                <pre className="max-h-40 overflow-auto text-[11px]">{pretty(ruleDetail.rule?.extract)}</pre>
                              </div>
                              <div>
                                <div className="font-medium text-text-muted">{translate("Decay config")}</div>
                                <pre className="max-h-40 overflow-auto text-[11px]">{pretty(ruleDetail.rule?.decay)}</pre>
                              </div>
                            </div>
                            <div>
                              <div className="font-medium text-text-muted">{translate("Lifecycle events")}</div>
                              <ul className="max-h-40 space-y-1 overflow-auto text-[11px]">
                                {(ruleDetail.events || []).map((event) => (
                                  <li key={event.id}>{event.createdAt} · {event.eventType} · {JSON.stringify(event.payload)}</li>
                                ))}
                              </ul>
                            </div>
                          </div>
                        ) : (
                          <div className="text-text-muted">{translate("Loading…")}</div>
                        )}
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* 批量回放结果 */}
          {replayResult ? (
            <div className="mt-3 rounded-lg border border-border-subtle bg-surface-1 p-2 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-medium text-text-muted">{translate("Replay result")}</span>
                <Button size="xs" variant="ghost" onClick={() => setReplayResult(null)}>{translate("Close")}</Button>
              </div>
              <div className="mt-1 flex flex-wrap gap-3 text-text-main">
                <span>{translate("Verdict")}: {replayResult.replay?.verdict || "-"}</span>
                <span>{translate("Matched")}: {replayResult.replay?.matched ?? 0}</span>
                <span>{translate("False positives")}: {replayResult.replay?.falsePositives ?? 0}</span>
                <span>{translate("False positive rate")}: {replayResult.replay?.falsePositiveRate != null ? `${Math.round(replayResult.replay.falsePositiveRate * 100)}%` : "-"}</span>
                <span>{translate("Total events")}: {replayResult.normalizedEvents ?? replayResult.totalEvents ?? 0}</span>
                {replayResult.replay?.reason ? <span>reason: {replayResult.replay.reason}</span> : null}
              </div>
            </div>
          ) : null}
        </section>
      ) : tab === "candidates" ? (
        /* 冷启动候选 tab */
        <section className="space-y-3 rounded-xl border border-border-subtle bg-surface-2/40 p-3">
          {/* 范围与 AI 开关 */}
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex flex-col gap-1">
              <span className="text-xs text-text-muted">{translate("Analyze Range")}</span>
              <select className={inputClassName} value={range} onChange={(event) => setRange(event.target.value)}>
                {RANGES.map((item) => (
                  <option key={item.value} value={item.value}>{translate(item.label)}</option>
                ))}
              </select>
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-xs text-text-muted">{translate("Providers (comma separated, optional)")}</span>
              <input className={`${inputClassName} w-64`} value={providersInput} onChange={(event) => setProvidersInput(event.target.value)} placeholder="loomy, qoder-cn" />
            </div>
            <div className="flex items-center gap-2 pb-2">
              <Toggle checked={enableAi} onChange={setEnableAi} />
              <span className="text-xs text-text-muted">{translate("Enable AI induction for unknown signatures")}</span>
            </div>
            <Button size="sm" variant="primary" loading={starting} onClick={startJob} className="mb-0.5">
              {starting ? translate("Starting analysis…") : translate("Start Rule Analysis")}
            </Button>
          </div>

          {/* 任务状态与统计 */}
          {job ? (
            <div className="rounded-lg border border-border-subtle bg-surface-1 p-2 text-xs text-text-muted">
              <div>{translate("Status")}: {translate(job.status || "-")} · {translate("Candidates")}: {candidates.length}</div>
              {stats ? (
                <div className="mt-1 flex flex-wrap gap-3">
                  <span>{translate("Total events")}: {stats.totalEvents ?? 0}</span>
                  <span>{translate("Distinct signatures")}: {stats.distinctSignatures ?? 0}</span>
                  <span>{translate("Passed")}: {stats.passed ?? 0}</span>
                  <span>{translate("Rejected")}: {stats.rejected ?? 0}</span>
                  <span>{translate("Cooldown only")}: {stats.cooldownOnly ?? 0}</span>
                </div>
              ) : null}
            </div>
          ) : null}

          {/* 候选批量操作 */}
          {candidates.length ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" variant="outline" onClick={toggleSelectAll}>{translate("Select")}</Button>
              <Button size="sm" variant="primary" disabled={!selectedCandidateIds.length} onClick={() => confirmCandidates("approve")}>{translate("Approve selected")}</Button>
              <Button size="sm" variant="danger" disabled={!selectedCandidateIds.length} onClick={() => confirmCandidates("reject")}>{translate("Reject selected")}</Button>
            </div>
          ) : null}

          {/* 候选表格 */}
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs text-text-main">
              <thead className="text-text-muted">
                <tr>
                  <th className="px-2 py-1"> </th>
                  <th className="px-2 py-1">{translate("Provider")}</th>
                  <th className="px-2 py-1">{translate("Category")}</th>
                  <th className="px-2 py-1">{translate("Action")}</th>
                  <th className="px-2 py-1">{translate("Source")}</th>
                  <th className="px-2 py-1">{translate("Hits")}</th>
                  <th className="px-2 py-1">{translate("False positive rate")}</th>
                  <th className="px-2 py-1">{translate("Status")}</th>
                </tr>
              </thead>
              <tbody>
                {candidates.length === 0 ? (
                  <tr><td colSpan={8} className="px-2 py-4 text-center text-text-muted">{translate("No candidates yet. Select a log range and start a rule analysis job.")}</td></tr>
                ) : candidates.map((candidate) => {
                  // 仅 pending 候选可勾选确认。
                  const selectable = candidate.status === "pending";
                  // 回放命中与误伤率。
                  const replay = candidate.replay || {};
                  return (
                    <tr key={candidate.candidateId} className="border-t border-border-subtle/50">
                      <td className="px-2 py-1">
                        <input type="checkbox" disabled={!selectable} checked={selectedCandidateIds.includes(candidate.candidateId)} onChange={() => toggleCandidate(candidate.candidateId)} />
                      </td>
                      <td className="px-2 py-1">{candidate.provider || "-"}</td>
                      <td className="px-2 py-1">{candidate.category || "-"}</td>
                      <td className="px-2 py-1">{candidate.action || "-"}</td>
                      <td className="px-2 py-1">{candidate.source || "-"}</td>
                      <td className="px-2 py-1">{replay.matched ?? "-"}</td>
                      <td className="px-2 py-1">{replay.falsePositiveRate != null ? `${Math.round(replay.falsePositiveRate * 100)}%` : "-"}</td>
                      <td className="px-2 py-1">{translate(candidate.status === "cooldown_only" ? "Cooldown only" : candidate.status || "-")}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* 范围外未覆盖签名提示 */}
          {stats?.unknownSignatures?.length ? (
            <div className="rounded-lg border border-border-subtle bg-surface-1 p-2">
              <div className="text-xs font-medium text-text-muted">{translate("Unknown signatures not covered by templates or AI")}</div>
              <ul className="mt-1 max-h-40 space-y-1 overflow-auto text-[11px] text-text-main">
                {stats.unknownSignatures.slice(0, 50).map((item) => (
                  <li key={item.signature}>{item.provider} · {item.count} · {item.signature}</li>
                ))}
              </ul>
            </div>
          ) : null}

          {/* 限流类只做 cooldown 校准提示 */}
          {stats?.cooldownCalibrations?.length ? (
            <div className="rounded-lg border border-border-subtle bg-surface-1 p-2">
              <div className="text-xs font-medium text-text-muted">{translate("Cooldown-only rate-limit signals (no persistent rules created)")}</div>
              <ul className="mt-1 space-y-1 text-[11px] text-text-main">
                {stats.cooldownCalibrations.map((item) => (
                  <li key={`${item.provider}-${item.category}`}>{item.provider} · {item.category} · baseSeconds={item.baseSeconds}</li>
                ))}
              </ul>
            </div>
          ) : null}
        </section>
      ) : tab === "audit" ? (
        /* 审计与待审队列 tab */
        <section className="space-y-3 rounded-xl border border-border-subtle bg-surface-2/40 p-3">
          <div className="flex items-center gap-2">
            <Button size="sm" variant="outline" loading={loadingAudit} onClick={loadAudit}>{translate("Refresh")}</Button>
            {auditData?.generatedAt ? <span className="text-xs text-text-muted">{auditData.generatedAt}</span> : null}
          </div>

          {/* 汇总指标 */}
          {auditData?.totals ? (
            <div className="grid gap-2 text-xs sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-lg border border-border-subtle bg-surface-1 p-2">{translate("Rules")}: {auditData.totals.rules}</div>
              <div className="rounded-lg border border-border-subtle bg-surface-1 p-2">{translate("Active")}: {auditData.totals.active} · {translate("Decaying")}: {auditData.totals.decaying}</div>
              <div className="rounded-lg border border-border-subtle bg-surface-1 p-2">{translate("Pending review")}: {auditData.totals.pendingReview} · {translate("Archived")}: {auditData.totals.archived}</div>
              <div className="rounded-lg border border-border-subtle bg-surface-1 p-2">{translate("Hits")}: {auditData.totals.totalHits} · {translate("False positive rate")}: {Math.round((auditData.totals.overallFalsePositiveRate || 0) * 100)}%</div>
            </div>
          ) : null}

          {/* 待审队列：exclude/excludeAll 等需人工确认的规则 */}
          <div>
            <div className="text-xs font-medium text-text-muted">{translate("Pending review queue")}</div>
            <div className="mt-1 overflow-x-auto">
              <table className="w-full text-left text-xs text-text-main">
                <thead className="text-text-muted">
                  <tr>
                    <th className="px-2 py-1">{translate("Provider")}</th>
                    <th className="px-2 py-1">{translate("Category")}</th>
                    <th className="px-2 py-1">{translate("Action")}</th>
                    <th className="px-2 py-1">{translate("Match conditions")}</th>
                    <th className="px-2 py-1">{translate("Source")}</th>
                    <th className="px-2 py-1">{translate("Actions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {(auditData?.reviewQueue || []).length === 0 ? (
                    <tr><td colSpan={6} className="px-2 py-3 text-center text-text-muted">{loadingAudit ? translate("Loading…") : translate("No pending review rules")}</td></tr>
                  ) : auditData.reviewQueue.map((rule) => (
                    <tr key={rule.ruleId} className="border-t border-border-subtle/50">
                      <td className="px-2 py-1">{rule.provider || "-"}</td>
                      <td className="px-2 py-1">{rule.category || "-"}</td>
                      <td className="px-2 py-1">{rule.action || "-"}</td>
                      <td className="px-2 py-1"><code className="text-[11px]">{JSON.stringify(rule.match)}</code></td>
                      <td className="px-2 py-1">{rule.source || "-"}</td>
                      <td className="px-2 py-1">
                        <div className="flex gap-1">
                          <Button size="xs" variant="primary" loading={reviewBusyId === rule.ruleId} onClick={() => reviewRule(rule.ruleId, "active")}>{translate("Approve")}</Button>
                          <Button size="xs" variant="danger" loading={reviewBusyId === rule.ruleId} onClick={() => reviewRule(rule.ruleId, "archived")}>{translate("Reject")}</Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* 高命中规则审计 */}
          <div>
            <div className="text-xs font-medium text-text-muted">{translate("Top hit rules")}</div>
            <div className="mt-1 overflow-x-auto">
              <table className="w-full text-left text-xs text-text-main">
                <thead className="text-text-muted">
                  <tr>
                    <th className="px-2 py-1">{translate("Provider")}</th>
                    <th className="px-2 py-1">{translate("Category")}</th>
                    <th className="px-2 py-1">{translate("Action")}</th>
                    <th className="px-2 py-1">{translate("Status")}</th>
                    <th className="px-2 py-1">{translate("Hits")}</th>
                    <th className="px-2 py-1">{translate("False positives")}</th>
                    <th className="px-2 py-1">{translate("False positive rate")}</th>
                    <th className="px-2 py-1">{translate("Last hit")}</th>
                  </tr>
                </thead>
                <tbody>
                  {(auditData?.topHits || []).length === 0 ? (
                    <tr><td colSpan={8} className="px-2 py-3 text-center text-text-muted">{loadingAudit ? translate("Loading…") : translate("No rules found")}</td></tr>
                  ) : auditData.topHits.map((rule) => (
                    <tr key={rule.ruleId} className="border-t border-border-subtle/50">
                      <td className="px-2 py-1">{rule.provider || "-"}</td>
                      <td className="px-2 py-1">{rule.category || "-"}</td>
                      <td className="px-2 py-1">{rule.action || "-"}</td>
                      <td className="px-2 py-1">{translate(rule.status || "-")}</td>
                      <td className="px-2 py-1">{rule.hitCount ?? 0}</td>
                      <td className="px-2 py-1">{rule.falsePositiveCount ?? 0}</td>
                      <td className="px-2 py-1">{Math.round((rule.falsePositiveRate || 0) * 100)}%</td>
                      <td className="px-2 py-1">{rule.lastHitAt || "-"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* 未知签名队列 */}
          <div>
            <div className="text-xs font-medium text-text-muted">{translate("Unknown signature queue")}</div>
            {(auditData?.unknownSignatures || []).length === 0 ? (
              <div className="mt-1 text-xs text-text-muted">{loadingAudit ? translate("Loading…") : translate("No unknown signatures")}</div>
            ) : (
              <div className="mt-1 max-h-60 overflow-auto">
                <table className="w-full text-left text-[11px] text-text-main">
                  <thead className="sticky top-0 bg-surface-2 text-text-muted">
                    <tr>
                      <th className="px-2 py-1">{translate("Signature")}</th>
                      <th className="px-2 py-1">{translate("Provider")}</th>
                      <th className="px-2 py-1">{translate("Count")}</th>
                      <th className="px-2 py-1">{translate("Queue status")}</th>
                      <th className="px-2 py-1">{translate("Last seen")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {auditData.unknownSignatures.map((item) => (
                      <tr key={item.signature} className="border-t border-border-subtle/50">
                        <td className="px-2 py-1 font-mono">{item.signature}</td>
                        <td className="px-2 py-1">{item.provider || "-"}</td>
                        <td className="px-2 py-1">{item.count ?? 0}</td>
                        <td className="px-2 py-1">{item.queueStatus || "-"}</td>
                        <td className="px-2 py-1">{item.lastSeen || "-"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      ) : tab === "records" ? (
        /* 分析记录 tab：逐条日志是否分析、结果与原因 */
        <section className="space-y-3 rounded-xl border border-border-subtle bg-surface-2/40 p-3">
          {/* 过滤条件 */}
          <div className="flex flex-wrap items-center gap-2">
            <select className={inputClassName} value={recordFilters.source} onChange={(event) => setRecordFilters((prev) => ({ ...prev, source: event.target.value }))}>
              <option value="">{translate("All sources")}</option>
              <option value="realtime">realtime</option>
              <option value="history">history</option>
            </select>
            <input className={inputClassName} placeholder={translate("Filter by result")} value={recordFilters.result} onChange={(event) => setRecordFilters((prev) => ({ ...prev, result: event.target.value }))} />
            <input className={`${inputClassName} w-64`} placeholder={translate("Filter by signature")} value={recordFilters.signature} onChange={(event) => setRecordFilters((prev) => ({ ...prev, signature: event.target.value }))} />
            <input className={inputClassName} placeholder={translate("Filter by jobId")} value={recordFilters.jobId} onChange={(event) => setRecordFilters((prev) => ({ ...prev, jobId: event.target.value }))} />
            <Button size="sm" variant="outline" loading={loadingRecords} onClick={loadAnalysisRecords}>{translate("Refresh")}</Button>
            <span className="ml-auto text-xs text-text-muted">{translate("Total")}: {analysisRecords.length}</span>
          </div>
          {/* 记录表格 */}
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs text-text-main">
              <thead className="text-text-muted">
                <tr>
                  <th className="px-2 py-1">{translate("Time")}</th>
                  <th className="px-2 py-1">{translate("Source")}</th>
                  <th className="px-2 py-1">{translate("Stage")}</th>
                  <th className="px-2 py-1">{translate("Result")}</th>
                  <th className="px-2 py-1">{translate("Provider")}</th>
                  <th className="px-2 py-1">{translate("Model")}</th>
                  <th className="px-2 py-1">{translate("Status")}</th>
                  <th className="px-2 py-1">{translate("Signature")}</th>
                  <th className="px-2 py-1">ruleId</th>
                  <th className="px-2 py-1">{translate("Reason")}</th>
                </tr>
              </thead>
              <tbody>
                {analysisRecords.length === 0 ? (
                  <tr><td colSpan={10} className="px-2 py-3 text-center text-text-muted">{translate("No analysis records")}</td></tr>
                ) : analysisRecords.map((record) => (
                  <tr key={record.id} className="border-t border-border-subtle/50">
                    <td className="px-2 py-1 whitespace-nowrap">{record.createdAt || "-"}</td>
                    <td className="px-2 py-1">{record.source || "-"}</td>
                    <td className="px-2 py-1">{record.stage || "-"}</td>
                    <td className="px-2 py-1">{record.result || "-"}</td>
                    <td className="px-2 py-1">{record.provider || "-"}</td>
                    <td className="px-2 py-1">{record.model || "-"}</td>
                    <td className="px-2 py-1">{record.statusCode ?? "-"}</td>
                    <td className="px-2 py-1 font-mono text-[11px] break-all max-w-[22rem]">{record.signature || "-"}</td>
                    <td className="px-2 py-1 font-mono text-[11px]">{record.ruleId || "-"}</td>
                    <td className="px-2 py-1 text-text-muted">{record.reason || "-"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : (
        /* traceId 时间线 tab */
        <section className="space-y-3 rounded-xl border border-border-subtle bg-surface-2/40 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <input className={`${inputClassName} w-72`} placeholder="traceId" value={traceIdInput} onChange={(event) => setTraceIdInput(event.target.value)} />
            <Button size="sm" variant="primary" loading={loadingTrace} onClick={loadTrace}>{translate("Search")}</Button>
          </div>
          {traceData ? (
            <>
              {/* 错误事件表 */}
              <div>
                <div className="text-xs font-medium text-text-muted">{translate("Error events")} ({traceData.events?.length || 0})</div>
                <div className="mt-1 overflow-x-auto">
                  <table className="w-full text-left text-xs text-text-main">
                    <thead className="text-text-muted">
                      <tr>
                        <th className="px-2 py-1">{translate("Time")}</th>
                        <th className="px-2 py-1">{translate("Provider")}</th>
                        <th className="px-2 py-1">{translate("Model")}</th>
                        <th className="px-2 py-1">{translate("Status")}</th>
                        <th className="px-2 py-1">{translate("Signature")}</th>
                        <th className="px-2 py-1">ruleId</th>
                        <th className="px-2 py-1">{translate("Category")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(traceData.events || []).length === 0 ? (
                        <tr><td colSpan={7} className="px-2 py-3 text-center text-text-muted">{translate("No error events for this traceId")}</td></tr>
                      ) : traceData.events.map((event) => (
                        <tr key={event.eventId} className="border-t border-border-subtle/50">
                          <td className="px-2 py-1">{event.createdAt || "-"}</td>
                          <td className="px-2 py-1">{event.provider || "-"}</td>
                          <td className="px-2 py-1">{event.model || "-"}</td>
                          <td className="px-2 py-1">{event.statusCode ?? "-"}</td>
                          <td className="px-2 py-1 font-mono text-[11px]">{event.signature || "-"}</td>
                          <td className="px-2 py-1 font-mono text-[11px]">{event.matchedRuleId || "-"}</td>
                          <td className="px-2 py-1">{event.category || "-"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
              {/* 相关日志行 */}
              <div>
                <div className="text-xs font-medium text-text-muted">{translate("Related log lines")} ({traceData.logs?.length || 0})</div>
                {(traceData.logs || []).length === 0 ? (
                  <div className="mt-1 text-xs text-text-muted">{translate("No log lines for this traceId")}</div>
                ) : (
                  <ul className="mt-1 max-h-64 space-y-1 overflow-auto font-mono text-[11px] text-text-main">
                    {traceData.logs.map((item, index) => (
                      <li key={`${index}-${item.raw?.slice(0, 24)}`} className="break-all">
                        {item.prefix ? <span className="mr-1 text-brand">[{item.prefix}]</span> : null}
                        {item.raw}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </>
          ) : (
            <div className="text-xs text-text-muted">{translate("Enter a traceId to view rule events and related logs.")}</div>
          )}
        </section>
      )}
    </div>
  );
}
