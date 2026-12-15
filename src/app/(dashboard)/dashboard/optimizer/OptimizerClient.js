"use client";

// 自动优化面板：基础设置、请求策略、运行记录和模型工具。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
// 组合页链接用于空状态引导。
import Link from "next/link";
// 统一按钮组件。
import Button from "@/shared/components/Button";
// 统一开关组件。
import Toggle from "@/shared/components/Toggle";
// 统一悬浮提示组件。
import Tooltip from "@/shared/components/Tooltip";
// 全局通知用于保存、分析和错误反馈。
import { useNotificationStore } from "@/store/notificationStore";

// 稳定的空数组引用，避免没有数据时反复触发下游记忆化计算。
const EMPTY_ARRAY = [];

// 规则草稿序号在模块内递增，避免在组件渲染期读取系统时间生成 ID。
let ruleIdSequence = 0;

// 生成当前页面会话内稳定且不重复的规则 ID。
function createRuleId(prefix = "manual") {
  ruleIdSequence += 1;
  return `rule_${prefix}_${ruleIdSequence}`;
}

// 面板标签定义，图标与项目 Material Symbols 保持一致。
const TABS = [
  { value: "general", label: "基础设置", icon: "tune" },
  { value: "rules", label: "请求策略", icon: "route" },
  { value: "runs", label: "运行记录", icon: "history" },
  { value: "labs", label: "模型工具", icon: "science" },
];

// 手动规则支持的能力范围，保持原有选项不变。
const RULE_CAPABILITY_OPTIONS = [
  { value: "", label: "全部能力" },
  { value: "text", label: "文本" },
  { value: "tool", label: "工具调用" },
  { value: "structured", label: "结构化输出" },
  { value: "vision", label: "视觉理解" },
  { value: "pdf", label: "PDF" },
  { value: "audioInput", label: "音频输入" },
  { value: "videoInput", label: "视频输入" },
];

// 组合工作台支持的目标能力。
const TARGET_CAPABILITY_OPTIONS = [
  { value: "text", label: "文本" },
  { value: "code", label: "代码" },
  { value: "tool", label: "工具调用" },
  { value: "vision", label: "视觉理解" },
  { value: "audioInput", label: "音频输入" },
  { value: "pdf", label: "PDF" },
];

// 规则动作的名称和实际路由语义。
const RULE_ACTIONS = {
  prefer: { label: "优先", description: "提高匹配模型的排序权重，数值越大越靠前" },
  avoid: { label: "降权", description: "降低匹配模型的排序权重，数值越大越靠后" },
  exclude: { label: "首选排除", description: "有其他可用候选时后置；全部不可用时仍会兜底" },
  observe: { label: "仅观察", description: "只记录命中，不改变候选顺序" },
};

// 规则作用域说明。
const RULE_SCOPES = {
  all: "组合与适配器",
  combo: "仅组合原成员",
  adapter: "仅容量适配器候选",
};

// 规则来源的中文标签。
const RULE_SOURCE_LABELS = {
  manual: "手动创建",
  ai: "AI 建议",
  rule: "实时规则",
  history: "日志生成",
};

// 历史建议可信度的中文展示。
const HISTORY_CONFIDENCE_LABELS = {
  high: "证据较充分",
  medium: "可参考",
  low: "建议先观察",
};

// 运行状态对应的颜色和文案。
const RUN_STATUS = {
  running: { label: "进行中", tone: "amber" },
  completed: { label: "已完成", tone: "green" },
  failed: { label: "失败", tone: "red" },
  pending: { label: "等待中", tone: "neutral" },
};

// 运行类型对应的中文标签。
const RUN_TYPE_LABELS = {
  analysis: "限流分析",
  evaluation: "能力评估",
  generation: "组合生成",
};

// 技能维度的中文标签，覆盖目录和探针可能返回的主要能力。
const SKILL_LABELS = {
  text: "文本",
  code: "代码",
  tool: "工具调用",
  structured: "结构化输出",
  vision: "视觉",
  audio: "音频",
  pdf: "PDF",
  video: "视频",
};

// 技能证据等级对应的中文标签和颜色，避免把目录声明误写成实测擅长。
const SKILL_LEVELS = {
  verified: { label: "实测通过", tone: "green" },
  reused: { label: "同名参考", tone: "brand" },
  catalog: { label: "目录支持", tone: "neutral" },
  assessment: { label: "评估参考", tone: "amber" },
};

// 组合成员数量策略，数值表示供应商代表之外的额外备用数。
const MEMBER_POLICY_OPTIONS = [
  { value: "0", label: "精简：仅供应商代表", hint: "决策输入最少，适合先保证每个供应商有一个可用入口。" },
  { value: "2", label: "均衡：代表 + 2 个不同名备用", hint: "默认选项，兼顾供应商覆盖、故障转移和决策开销。" },
  { value: "5", label: "充分：代表 + 5 个不同名备用", hint: "候选更多，决策模型输入和选择复杂度也会增加。" },
  { value: "all", label: "全量：加入全部合格候选", hint: "仅在明确需要时使用；同名副本和成员数量都不会裁剪。" },
];

// 相对决策开销的中文展示；它不是实际 token 或费用估算。
const DECISION_COST_LABELS = {
  low: "较低",
  medium: "中等",
  high: "较高",
};

// 评估状态对应的颜色和文案。
const ASSESSMENT_STATUS = {
  pass: { label: "通过", tone: "green" },
  failed: { label: "未通过", tone: "red" },
  fail: { label: "未通过", tone: "red" },
  rate_limited: { label: "已限流", tone: "amber" },
  error: { label: "异常", tone: "red" },
  unknown: { label: "未知", tone: "neutral" },
};

// AI 建议类型的中文标签。
const SUGGESTION_TYPE_LABELS = {
  pause_model: "临时暂停",
  reorder_model: "调整顺序",
  observe: "继续观察",
};

// 统一输入框样式，禁用状态与开关联动时保持一致。
const inputClassName =
  "h-9 w-full rounded-lg border border-border bg-surface-2/60 px-3 text-sm text-text-main outline-none transition focus:border-brand-500/60 focus:ring-2 focus:ring-brand-500/10 disabled:cursor-not-allowed disabled:opacity-50";

// 通用卡片容器。
function Card({ title, description, icon, action, children }) {
  return (
    <section className="rounded-2xl border border-border bg-surface p-4 shadow-sm sm:p-5">
      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 items-start gap-3">
          {icon ? (
            <div className="flex size-9 shrink-0 items-center justify-center rounded-[10px] bg-surface-2 text-text-muted">
              <span className="material-symbols-outlined text-[20px]">{icon}</span>
            </div>
          ) : null}
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-text-main">{title}</h2>
            {description ? <p className="mt-1 max-w-2xl text-xs leading-5 text-text-muted">{description}</p> : null}
          </div>
        </div>
        {action ? <div className="flex shrink-0 flex-wrap items-center gap-2">{action}</div> : null}
      </div>
      {children}
    </section>
  );
}

// 状态标签，可选圆点用于运行状态。
function Badge({ children, tone = "neutral", dot = false }) {
  // 不同语义使用低对比度背景，避免大面积高饱和色块。
  const tones = {
    neutral: "bg-surface-2 text-text-muted",
    green: "bg-green-500/10 text-green-600 dark:text-green-400",
    amber: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
    red: "bg-red-500/10 text-red-600 dark:text-red-400",
    brand: "bg-brand-500/10 text-brand-600",
  };
  return (
    <span className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${tones[tone]}`}>
      {dot ? <span className={`size-1.5 rounded-full bg-current ${children === "进行中" ? "animate-pulse" : ""}`} /> : null}
      {children}
    </span>
  );
}

// 带悬浮解释的帮助图标。
function HelpTip({ text }) {
  return (
    <Tooltip text={text} position="top">
      <span className="material-symbols-outlined cursor-help text-[14px] text-text-muted/70">help</span>
    </Tooltip>
  );
}

// 表单字段容器，统一标签、提示和控件间距。
function Field({ label, hint, children, className = "" }) {
  return (
    <label className={`block ${className}`}>
      <span className="mb-1.5 flex items-center gap-1 text-xs font-medium text-text-muted">{label}</span>
      {children}
      {hint ? <span className="mt-1 block text-[11px] leading-4 text-text-muted/80">{hint}</span> : null}
    </label>
  );
}

// 顶部运行状态小卡片。
function StatCard({ label, value, hint, tone = "neutral" }) {
  // 状态值只改变颜色，不改变布局。
  const valueTones = {
    neutral: "text-text-main",
    green: "text-green-600 dark:text-green-400",
    amber: "text-amber-600 dark:text-amber-400",
    red: "text-red-600 dark:text-red-400",
  };
  return (
    <div className="rounded-xl border border-border-subtle bg-surface-2/40 px-3 py-2.5">
      <div className="text-[11px] text-text-muted">{label}</div>
      <div className={`mt-0.5 truncate text-sm font-semibold ${valueTones[tone]}`} title={value}>{value}</div>
      {hint ? <div className="mt-0.5 truncate text-[11px] text-text-muted/80" title={hint}>{hint}</div> : null}
    </div>
  );
}

// 将失败动作压缩为可展示的脱敏原因列表。
function describeFailedActions(results) {
  // 只保留明确失败的动作。
  const failures = (results || []).filter((item) => !item.ok);
  return {
    // 返回失败总数。
    count: failures.length,
    // 返回前三项的模型、类型和错误代码。
    details: failures
      .slice(0, 3)
      .map((item) => `${item.model || item.actionId || "未知动作"}: ${item.error || "failed"}`)
      .join("；"),
  };
}

// 格式化完整时间，非法值显示占位符。
function formatTime(value) {
  // 空时间不做日期转换。
  if (!value) return "—";
  const date = new Date(value);
  // 非法日期统一显示占位符。
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("zh-CN", { hour12: false });
}

// 将时间转换为相对描述，完整时间通过 title 展示。
function formatRelative(value, now) {
  // 没有时间时显示未安排。
  if (!value) return "未安排";
  const date = new Date(value);
  // 非法时间回退到占位符。
  if (Number.isNaN(date.getTime())) return "—";
  // 首次渲染尚未取得浏览器时钟时显示完整日期，避免渲染期读取当前时间。
  if (!now) return date.toLocaleDateString("zh-CN");
  const diff = date.getTime() - now;
  // 未来时间单独处理，用于下次分析。
  const future = diff > 0;
  const seconds = Math.abs(diff) / 1000;
  // 一分钟内统一显示刚刚或即将。
  if (seconds < 60) return future ? "即将" : "刚刚";
  const minutes = Math.floor(seconds / 60);
  // 一小时内按分钟显示。
  if (minutes < 60) return future ? `${minutes} 分钟后` : `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  // 一天内按小时显示。
  if (hours < 24) return future ? `${hours} 小时后` : `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  // 七天内按天显示。
  if (days < 7) return future ? `${days} 天后` : `${days} 天前`;
  // 更早的记录直接显示日期。
  return date.toLocaleDateString("zh-CN");
}

// 可搜索的模型多选列表，评估和组合工作台各自维护独立勾选。
function ModelPicker({ models, selected, onChange, maxHeight = "max-h-60", showSkills = false }) {
  // 搜索词只影响当前可见项，不影响已选模型。
  const [query, setQuery] = useState("");
  // 规范化搜索关键词。
  const keyword = query.trim().toLowerCase();
  // 禁用模型不能参与新评估或新组合；缺少 disabled 字段的旧数据仍视为可选。
  const selectableModels = useMemo(() => models.filter((model) => !model.disabled), [models]);
  // 按模型 ID 和提供商过滤。
  const filtered = useMemo(
    () => selectableModels.filter((model) => !keyword || model.id.toLowerCase().includes(keyword) || String(model.provider || "").toLowerCase().includes(keyword)),
    [selectableModels, keyword],
  );
  // 判断当前筛选结果是否已全部勾选。
  const allVisibleSelected = filtered.length > 0 && filtered.every((model) => selected.includes(model.id));
  // 全选或取消当前筛选结果，同时保留筛选范围外的选择。
  const toggleVisible = () => {
    const visibleIds = filtered.map((model) => model.id);
    if (allVisibleSelected) {
      onChange(selected.filter((id) => !visibleIds.includes(id)));
      return;
    }
    onChange([...new Set([...selected, ...visibleIds])]);
  };
  return (
    <div>
      <div className="relative mb-2">
        <span className="material-symbols-outlined pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[16px] text-text-muted">search</span>
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="搜索模型 ID 或提供商"
          aria-label="搜索模型"
          className={`${inputClassName} pl-8`}
        />
      </div>
      <div className="mb-2 flex items-center justify-between gap-2 text-[11px] text-text-muted">
        <span>已选 {selected.length} / {selectableModels.length} 个可用模型{models.length > selectableModels.length ? `；已隐藏 ${models.length - selectableModels.length} 个禁用项` : ""}</span>
        <div className="flex shrink-0 items-center gap-2">
          <button type="button" className="text-brand-500 hover:underline" onClick={toggleVisible} disabled={!filtered.length}>
            {allVisibleSelected ? "取消当前结果" : "全选当前结果"}
          </button>
          <span className="text-border">|</span>
          <button type="button" className="hover:text-text-main" onClick={() => onChange([])} disabled={!selected.length}>清空</button>
        </div>
      </div>
      <div className={`${maxHeight} space-y-0.5 overflow-y-auto rounded-xl border border-border p-1.5 custom-scrollbar`}>
        {filtered.map((model) => (
          <label key={model.id} className="flex cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 text-xs text-text-main hover:bg-surface-2">
            <input
              type="checkbox"
              className="mt-0.5 size-3.5 shrink-0 accent-brand-500"
              checked={selected.includes(model.id)}
              onChange={(event) => onChange(event.target.checked ? [...selected, model.id] : selected.filter((id) => id !== model.id))}
            />
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate" title={model.id}>{model.id}</span>
                {model.authorized ? <span className="shrink-0 rounded bg-brand-500/10 px-1.5 py-0.5 text-[10px] text-brand-600">授权组合</span> : null}
              </span>
              {showSkills && model.skills?.length ? (
                <span className="mt-1 flex flex-wrap gap-1">
                  {model.skills.slice(0, 5).map((skill) => (
                    <span key={`${skill.capability}-${skill.level}`} title={skill.level === "reused" ? `参考自 ${skill.sourceModel}` : undefined} className="rounded bg-surface-3 px-1.5 py-0.5 text-[10px] text-text-muted">
                      {SKILL_LABELS[skill.capability] || skill.capability} · {SKILL_LEVELS[skill.level]?.label || skill.level}
                    </span>
                  ))}
                </span>
              ) : null}
            </span>
          </label>
        ))}
        {!filtered.length ? <div className="px-3 py-8 text-center text-xs text-text-muted">没有匹配的模型，可尝试更换搜索词。</div> : null}
      </div>
    </div>
  );
}

// 面板主组件。
export default function OptimizerClient() {
  // 聚合数据包含组合、模型、动作、摘要和评估。
  const [data, setData] = useState(null);
  // 当前设置草稿，用户编辑后不会立即写库。
  const [settings, setSettings] = useState(null);
  // 最近一次保存的设置，用于未保存变更检测和还原。
  const [savedSettings, setSavedSettings] = useState(null);
  // 首次加载状态。
  const [loading, setLoading] = useState(true);
  // 当前忙碌操作标识，避免同一操作重复提交。
  const [busy, setBusy] = useState("");
  // 最近一次状态刷新错误，仅在页面内提示。
  const [loadError, setLoadError] = useState("");
  // 当前标签页。
  const [activeTab, setActiveTab] = useState("general");
  // 评估列表独立勾选的模型。
  const [selectedModels, setSelectedModels] = useState([]);
  // 是否显式要求跨供应商全量评估；默认同名模型只实测一个可用代表。
  const [fullEvaluation, setFullEvaluation] = useState(false);
  // 工作台成员数量策略，默认每个供应商代表之外增加两个不同名备用。
  const [memberPolicy, setMemberPolicy] = useState("2");
  // 工作台候选来源：授权组合或手动勾选。
  const [workbenchSource, setWorkbenchSource] = useState("authorized");
  // 工作台独立勾选的模型，不与评估共用。
  const [workbenchModels, setWorkbenchModels] = useState([]);
  // 工作台目标能力。
  const [targetCapability, setTargetCapability] = useState("text");
  // 新组合名称，留空时由后端生成。
  const [comboName, setComboName] = useState("");
  // 用户是否手动编辑过名称；未手动编辑时切换能力会清理旧的自动名称。
  const [nameManuallyEdited, setNameManuallyEdited] = useState(false);
  // 当前组合预览。
  const [preview, setPreview] = useState(null);
  // 生成预览时实际使用的候选范围，创建时复用，避免预览和写入范围不一致。
  const [previewRequest, setPreviewRequest] = useState(null);
  // 授权组合搜索词。
  const [comboQuery, setComboQuery] = useState("");
  // 历史日志扫描范围，默认最近 3 个有归档的日志日。
  const [historyDays, setHistoryDays] = useState(3);
  // 历史扫描结果，仅保存在当前页面会话。
  const [historyReport, setHistoryReport] = useState(null);
  // 已勾选准备加入规则草稿的历史建议 ID。
  const [selectedHistory, setSelectedHistory] = useState([]);
  // 已加入规则草稿的历史建议 ID，避免重复添加。
  const [adoptedHistory, setAdoptedHistory] = useState([]);
  // 已展开高级参数的规则 ID。
  const [expandedRules, setExpandedRules] = useState([]);
  // 相对时间在挂载后取得浏览器时钟，并每分钟刷新一次。
  const [clock, setClock] = useState(null);
  // 请求序号用于忽略过期的并发刷新响应。
  const loadSequence = useRef(0);
  // 获取全局通知方法，store action 本身保持稳定。
  const addNotification = useNotificationStore((state) => state.addNotification);

  // 统一发出全局通知。
  const notify = useCallback((type, message, title) => {
    addNotification({ type, message, title });
  }, [addNotification]);

  // 统一请求 JSON，并保留后端错误信息。
  const request = useCallback(async (url, options = {}) => {
    const response = await fetch(url, {
      cache: "no-store",
      ...options,
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw Object.assign(new Error(payload.error || `请求失败 (${response.status})`), {
        payload,
        status: response.status,
      });
    }
    return payload;
  }, []);

  // 加载聚合状态；默认不弹错误，避免后台轮询打扰用户。
  const load = useCallback((options = {}) => {
    // 生成当前请求序号。
    const sequence = loadSequence.current + 1;
    loadSequence.current = sequence;
    return request("/api/optimizer")
      .then((payload) => {
        // 旧请求返回时直接丢弃，避免覆盖较新的状态。
        if (sequence !== loadSequence.current) return payload;
        setData(payload);
        setLoadError("");
        // 设置只在首次加载时填入；后续动作刷新不能覆盖用户正在编辑的草稿。
        setSettings((current) => current ?? payload.settings);
        setSavedSettings((current) => current ?? payload.settings);
        return payload;
      })
      .catch((error) => {
        // 只展示最后一次刷新的错误。
        if (sequence === loadSequence.current) setLoadError(error.message);
        if (!options.silent) notify("error", error.message, "刷新失败");
        return null;
      });
  }, [notify, request]);

  // 首次加载面板数据；开发模式 StrictEffect 重放时只让最后一次加载结束占位。
  useEffect(() => {
    let active = true;
    load({ silent: true }).finally(() => {
      if (active) setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [load]);

  // 挂载后异步初始化时钟，并每分钟更新相对时间。
  useEffect(() => {
    // 延迟到 effect 之外的回调更新，避免同步级联渲染。
    const initialTimer = window.setTimeout(() => setClock(Date.now()), 0);
    const timer = window.setInterval(() => setClock(Date.now()), 60000);
    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(timer);
    };
  }, []);

  // 是否存在未保存的设置变更。
  const dirty = useMemo(
    () => !!settings && !!savedSettings && JSON.stringify(settings) !== JSON.stringify(savedSettings),
    [settings, savedSettings],
  );

  // 保存全部优化器设置。
  const saveSettings = () => {
    // 防止重复提交。
    if (busy === "save") return;
    // 记录本次提交的快照，用于识别请求期间是否又产生了新编辑。
    const submittedSettings = settings;
    setBusy("save");
    request("/api/optimizer", { method: "PATCH", body: JSON.stringify({ autoOptimizer: submittedSettings }) })
      .then((payload) => {
        // 基线始终更新为服务端已保存配置。
        setSavedSettings(payload.settings);
        // 请求期间若继续编辑，保留较新的草稿；否则用规范化后的服务端设置替换。
        setSettings((current) => JSON.stringify(current) === JSON.stringify(submittedSettings) ? payload.settings : current);
        // 授权范围可能已变化，只作废旧预览，不清空用户可能正在编辑的名称。
        setPreview(null);
        setPreviewRequest(null);
        notify("success", "优化设置已保存并立即生效", "保存成功");
        return load({ silent: true });
      })
      .catch((error) => notify("error", error.message, "保存失败"))
      .finally(() => setBusy(""));
  };

  // 放弃当前草稿并还原到最近一次保存的设置。
  const discardChanges = () => {
    if (!savedSettings) return;
    setSettings(savedSettings);
    notify("info", "已还原未保存的更改");
  };

  // 修改单个设置字段。
  const updateSetting = (key, value) => {
    setSettings((current) => ({ ...current, [key]: value }));
  };

  // 修改单条规则的部分字段。
  const updateRule = (id, patch) => {
    const rules = (settings.rules || []).map((rule) => rule.id === id ? { ...rule, ...patch } : rule);
    updateSetting("rules", rules);
  };

  // 新增一条规则，默认值与旧版编辑器保持一致。
  const addRule = () => {
    const rules = settings.rules || [];
    updateSetting("rules", [
      ...rules,
      {
        id: createRuleId("manual"),
        name: `自定义规则 ${rules.length + 1}`,
        enabled: true,
        action: "prefer",
        models: [],
        capabilities: [],
        scope: "all",
        comboNames: [],
        weight: 20,
        priority: 100,
        source: "manual",
        reason: "",
      },
    ]);
  };

  // 将 AI 建议加入可编辑规则草稿，不直接写组合或持久化。
  const suggestionToRule = (suggestion) => {
    // 暂停映射为首选排除，重排映射为有限优先，其他类型只允许观察。
    const action = suggestion.type === "pause_model" ? "exclude" : suggestion.type === "reorder_model" ? "prefer" : "observe";
    const rules = settings.rules || [];
    // 追加一条带来源和原因的声明式规则。
    updateSetting("rules", [
      ...rules,
      {
        id: createRuleId("ai"),
        name: `AI · ${suggestion.type} · ${suggestion.model}`,
        enabled: false,
        action,
        models: [suggestion.model],
        capabilities: suggestion.capability ? [suggestion.capability] : [],
        scope: suggestion.comboName ? "combo" : suggestion.scope === "adapter" ? "adapter" : "all",
        comboNames: suggestion.comboName ? [suggestion.comboName] : [],
        weight: 30,
        priority: 100,
        source: suggestion.source || "ai",
        reason: suggestion.reason || "",
      },
    ]);
    notify("info", "建议已加入规则草稿，默认停用；调整后点击“保存设置”生效", "已添加草稿");
  };

  // 扫描历史归档日志，只生成建议，不清理日志也不写运行记录。
  const scanHistory = () => {
    setBusy("history-scan");
    request("/api/optimizer/history", { method: "POST", body: JSON.stringify({ days: historyDays }) })
      .then((payload) => {
        setHistoryReport(payload);
        // 默认勾选近期有明确异常的降权建议，观察项由用户自行选择。
        setSelectedHistory(payload.recommendations?.filter((item) => item.defaultSelected).map((item) => item.id) || []);
        setAdoptedHistory([]);
        notify("success", `生成 ${payload.recommendations?.length || 0} 条可调整建议；扫描不会清理日志或改变路由`, "历史分析完成");
      })
      .catch((error) => notify("error", error.message, "历史分析失败"))
      .finally(() => setBusy(""));
  };

  // 将选中的历史建议一次性加入规则草稿。
  const adoptHistory = () => {
    if (!historyReport || !selectedHistory.length) return;
    // 找出本次勾选且尚未加入的建议。
    const items = historyReport.recommendations.filter((item) => selectedHistory.includes(item.id) && !adoptedHistory.includes(item.id));
    if (!items.length) {
      notify("info", "所选建议已经加入规则草稿，请在下方规则列表中调整");
      return;
    }
    // 为每条建议生成独立规则 ID，其余字段完整保留。
    const additions = items.map((item) => ({ ...item.rule, id: createRuleId("history") }));
    updateSetting("rules", [...(settings.rules || []), ...additions]);
    // 记录已采纳项并取消勾选，防止重复加入。
    setAdoptedHistory((current) => [...current, ...items.map((item) => item.id)]);
    setSelectedHistory([]);
    notify("info", `已加入 ${items.length} 条停用草稿；可修改动作、强度和范围，然后点击底部“保存设置”`, "请确认后保存");
  };

  // 将扫描建议涉及的组合加入授权草稿，仍需用户点击保存后生效。
  const authorizeHistoryCombos = () => {
    if (!historyReport) return;
    // 汇总全部建议涉及的组合，避免只授权当前勾选项造成误解。
    const names = historyReport.recommendations.flatMap((item) => item.comboNames || []);
    updateSetting("comboNames", [...new Set([...(settings.comboNames || []), ...names])]);
    notify("info", "相关组合已加入授权草稿；请检查基础设置并点击“保存设置”");
  };

  // 立即分析日志。
  const analyze = () => {
    if (!window.confirm("将分析当前控制台缓冲；摘要成功保存后会清除已分析的实时日志（日期归档保留）。是否继续？")) return;
    setBusy("analyze");
    request("/api/optimizer/analyze", { method: "POST", body: JSON.stringify({ force: true }) })
      .then((payload) => {
        // 统计逐项执行失败，确保部分成功不会只显示一个模糊的警告色。
        const failed = describeFailedActions(payload.actionResults?.results);
        const text = `分析完成：${payload.run?.summary || "已生成摘要"}；运行时策略 ${payload.actionResults?.applied ?? 0} 项${failed.count ? `；未应用 ${failed.count} 项：${failed.details}` : ""}`;
        notify(failed.count ? "warning" : "success", text, failed.count ? "分析完成，部分策略未应用" : "分析完成");
        return load({ silent: true });
      })
      .catch((error) => notify("error", error.message, "分析失败"))
      .finally(() => setBusy(""));
  };

  // 执行动作的提前恢复或撤销。
  const actionRequest = (id, mode) => {
    if (mode === "undo" && !window.confirm("确定撤销该运行时策略？不会修改组合成员或手动禁用。")) return;
    setBusy(`action-${id}-${mode}`);
    request(`/api/optimizer/actions/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ mode }) })
      .then(() => {
        notify("success", mode === "release" ? "已提前恢复，仅影响后续请求，不改动组合配置" : "运行时策略已撤销，组合配置未被修改");
        return load({ silent: true });
      })
      .catch((error) => notify("error", error.message, "操作失败"))
      .finally(() => setBusy(""));
  };

  // 删除单条摘要。
  const deleteRun = (id) => {
    if (!window.confirm("删除这条摘要？已执行的动作和审计记录会保留。")) return;
    request(`/api/optimizer/runs/${encodeURIComponent(id)}`, { method: "DELETE" })
      .then(() => load({ silent: true }))
      .catch((error) => notify("error", error.message, "删除失败"));
  };

  // 清空全部摘要。
  const clearRuns = () => {
    if (!window.confirm("确定清空全部运行摘要？活动动作和评估记录不会删除。")) return;
    request("/api/optimizer/runs", { method: "DELETE" })
      .then(() => {
        notify("success", "运行摘要已清空");
        return load({ silent: true });
      })
      .catch((error) => notify("error", error.message, "清空失败"));
  };

  // 启动模型评估。
  const evaluate = () => {
    // 禁用或不在当前可路由目录中的模型不能发起计费探针；服务端还会再次校验。
    const enabledIds = new Set((data?.models || []).filter((model) => !model.disabled).map((model) => model.id));
    const runnableModels = selectedModels.filter((id) => enabledIds.has(id));
    if (!runnableModels.length) {
      notify("error", "请先勾选至少一个未禁用模型", "无法开始评估");
      return;
    }
    // 前端预估同名去重后的请求数，最终仍由服务端重新校验。
    const uniqueNames = new Set();
    for (const id of runnableModels) {
      const leaf = id.includes("/") ? id.slice(id.indexOf("/") + 1).toLowerCase() : id.toLowerCase();
      uniqueNames.add(fullEvaluation ? id : leaf || id);
    }
    const estimatedModels = uniqueNames.size;
    const duplicateCount = runnableModels.length - estimatedModels;
    const confirmation = fullEvaluation
      ? `全量评估将对 ${runnableModels.length} 个模型分别发起最多四项短探针，会产生真实模型用量。是否继续？`
      : `预计实测 ${estimatedModels} 个模型${duplicateCount ? `，同名跳过 ${duplicateCount} 个` : ""}；每个模型最多四项短探针，会产生真实模型用量。是否继续？`;
    if (!window.confirm(confirmation)) return;
    setBusy("evaluate");
    request("/api/optimizer/evaluate", { method: "POST", body: JSON.stringify({ models: runnableModels, fullEvaluation }) })
      .then((payload) => {
        // 同名跳过和禁用排除单独汇总，避免用户把探针条数误认为模型数。
        const skippedNames = (payload.excluded || []).filter((item) => item.reason === "duplicate_name_skipped").length;
        const completionText = payload.allReused
          ? `本次无需重复实测：${skippedNames} 个模型的同名记录已覆盖所选能力，可在组合生成中作为“同名参考”。`
          : `评估完成：${payload.results?.length || 0} 项结果${skippedNames ? `；同名跳过 ${skippedNames} 个` : ""}${payload.stoppedReason ? `，已停止：${payload.stoppedReason}` : ""}`;
        notify(
          payload.stoppedReason ? "warning" : "success",
          completionText,
        );
        return load({ silent: true });
      })
      .catch((error) => notify("error", error.message, "评估失败"))
      .finally(() => setBusy(""));
  };

  // 构造工作台候选范围；返回 null 表示尚未选择有效范围。
  const buildWorkbenchRequest = () => {
    if (workbenchSource === "selected") {
      if (!workbenchModels.length) {
        notify("error", "请先勾选至少一个候选模型", "无法生成预览");
        return null;
      }
      return { models: workbenchModels };
    }
    const names = savedSettings?.comboNames || [];
    if (!names.length) {
      notify("error", "请先在基础设置中授权至少一个组合，或改为手动勾选模型", "没有可用候选范围");
      return null;
    }
    // 将授权组合展开为成员列表，确保预览和创建使用同一份明确白名单。
    const nameSet = new Set(names);
    const models = [...new Set(combos.filter((combo) => nameSet.has(combo.name)).flatMap((combo) => combo.models || []))];
    if (!models.length) {
      notify("error", "已授权组合中还没有模型成员，请先调整组合或改为手动勾选", "没有可用候选模型");
      return null;
    }
    return { models };
  };

  // 清空过期预览，防止用户在修改条件后误创建旧结果。
  const clearPreview = () => {
    setPreview(null);
    setPreviewRequest(null);
    // 未手动编辑的名称由后端按能力生成，条件变化后一并清理。
    if (!nameManuallyEdited) setComboName("");
  };

  // 在创建前手动增减预览成员；只改当前预览，不写任何配置。
  const togglePreviewModel = (model) => {
    setPreview((current) => {
      // 没有预览时不做任何修改。
      if (!current) return current;
      // 判断目标模型当前是否入选；旧响应缺少 selected 字段时以 models 为准。
      const wasSelected = current.models?.includes(model);
      // 取消时移除，勾选时追加到名单末尾。
      const models = wasSelected ? (current.models || []).filter((id) => id !== model) : [...new Set([...(current.models || []), model])];
      // 同步每条原因的选中状态，控制复选框和样式。
      const reasons = (current.reasons || []).map((reason) => reason.model === model ? { ...reason, selected: !wasSelected } : reason);
      // 按手动调整后的名单重新计算供应商数和相对开销，避免沿用旧摘要。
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
        note: "已手动调整创建名单；以下供应商数和决策开销按当前勾选重新统计，最终创建以勾选名单为准。",
      } : current.selectionPolicy;
      // 返回新预览对象，保留原有证据。
      return { ...current, models, reasons, selectionPolicy };
    });
  };

  // 生成组合预览。
  const generatePreview = () => {
    const scope = buildWorkbenchRequest();
    if (!scope) return;
    setBusy("preview");
    request("/api/optimizer/generate", {
      method: "POST",
      body: JSON.stringify({
        targetCapability,
        // all 是显式全量，其余值是供应商代表之外的额外备用数量。
        extraMembers: memberPolicy,
        ...scope,
        // 只有用户手动编辑过名称才提交，避免沿用其他能力或范围的旧自动名称。
        name: nameManuallyEdited ? comboName.trim() || undefined : undefined,
      }),
    })
      .then((payload) => {
        setPreview(payload.preview);
        setPreviewRequest({ targetCapability, extraMembers: memberPolicy, ...scope });
        // 用户未手动指定名称时，将后端生成的默认名称回填到输入框。
        if (!nameManuallyEdited && payload.preview?.name) setComboName(payload.preview.name);
        if (payload.preview?.nameError) notify("warning", payload.preview.nameError, "名称需要调整");
      })
      .catch((error) => notify("error", error.message, "预览失败"))
      .finally(() => setBusy(""));
  };

  // 创建新组合，请求范围固定为生成预览时的范围。
  const createCombo = () => {
    if (!preview?.models?.length || !previewRequest) return;
    setBusy("create-combo");
    request("/api/optimizer/generate", {
      method: "POST",
      body: JSON.stringify({
        mode: "create",
        ...previewRequest,
        // 提交用户在预览中最终勾选的名单；后端仍会校验授权、禁用和可路由状态。
        selectedModels: preview.models,
        // 名称留空时由后端生成默认名称，避免用户清空输入后无法创建。
        name: preview.name?.trim() || undefined,
      }),
    })
      .then((payload) => {
        notify("success", `已创建组合 ${payload.combo.name}，可在组合页继续调整`, "组合已创建");
        setPreview(null);
        setPreviewRequest(null);
        setComboName("");
        setNameManuallyEdited(false);
        return load({ silent: true });
      })
      .catch((error) => notify("error", error.message, "创建失败"))
      .finally(() => setBusy(""));
  };

  // 重新进行首次加载，用于加载失败后的重试。
  const retryLoad = () => {
    setLoading(true);
    load({ silent: true }).finally(() => setLoading(false));
  };

  // 组合列表在缺省时复用稳定空数组。
  const combos = data?.combos || EMPTY_ARRAY;
  // 已保存的授权名单才是后端实际使用的范围，未保存草稿不参与工作台请求。
  const authorizedComboNames = savedSettings?.comboNames || EMPTY_ARRAY;
  // 已授权组合的成员模型，用于展示工作台范围和模型目录。
  const authorizedModels = useMemo(() => {
    const names = new Set(authorizedComboNames);
    return [...new Set(combos.filter((combo) => names.has(combo.name)).flatMap((combo) => combo.models || []))];
  }, [authorizedComboNames, combos]);

  // 活动动作只显示未结束或已应用状态。
  const activeActions = useMemo(
    () => (data?.actions || []).filter((action) => action.status === "active" || action.status === "completed"),
    [data],
  );

  // 模型列表优先标记授权组合成员，同时保留完整可路由目录。
  const modelOptions = useMemo(() => {
    const map = new Map();
    for (const model of data?.models || []) map.set(model.id, { ...model, authorized: false });
    for (const model of authorizedModels) {
      const existing = map.get(model);
      map.set(model, existing ? { ...existing, authorized: true } : { id: model, provider: "combo", authorized: true });
    }
    return [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
  }, [data?.models, authorizedModels]);

  // 授权组合搜索过滤。
  const filteredCombos = useMemo(() => {
    const keyword = comboQuery.trim().toLowerCase();
    return combos.filter((combo) => !keyword || combo.name.toLowerCase().includes(keyword));
  }, [combos, comboQuery]);

  // 运行记录和统计数据。
  const runs = data?.runs || [];
  const assessments = data?.assessments || [];
  const rules = settings?.rules || [];
  // 运行时调度信息在加载占位之后也可安全使用空对象兜底。
  const runtime = data?.runtime || {};
  // 最新一条运行中的分析才可能对应当前进程的唯一分析锁。
  const latestRunningAnalysisId = runs.find((run) => run.status === "running" && run.type === "analysis")?.id;
  // 标签只统计当前进程确实可能在执行的分析；中断遗留记录单独标识。
  const runningRuns = runs.filter((run) => run.status === "running" && (run.type !== "analysis" || (runtime.analysisRunning && run.id === latestRunningAnalysisId)));
  // 仅在运行记录标签页且当前进程确实有分析任务时轮询，避免遗留 running 记录造成无限请求。
  useEffect(() => {
    if (activeTab !== "runs" || !runtime.analysisRunning) return undefined;
    const timer = window.setInterval(() => {
      if (!document.hidden) load({ silent: true });
    }, 5000);
    return () => window.clearInterval(timer);
  }, [activeTab, runtime.analysisRunning, load]);

  // 首次加载中的占位。
  if (loading) {
    return (
      <div className="flex min-h-48 items-center justify-center gap-2 text-sm text-text-muted">
        <span className="material-symbols-outlined animate-spin text-[18px]">progress_activity</span>
        正在加载优化器状态…
      </div>
    );
  }

  // 设置加载失败时提供明确原因和重试入口。
  if (!settings) {
    return (
      <div className="mx-auto max-w-lg rounded-2xl border border-red-500/30 bg-red-500/5 p-6 text-center">
        <span className="material-symbols-outlined text-[32px] text-red-500">error</span>
        <h1 className="mt-2 text-base font-semibold text-text-main">无法加载优化器设置</h1>
        <p className="mt-1 text-xs leading-5 text-text-muted">{loadError || "请检查服务日志或数据库连接后重试。"}</p>
        <Button size="sm" className="mt-4" onClick={retryLoad}>重新加载</Button>
      </div>
    );
  }

  // 调度器状态缺少字段时使用空对象，保证首次渲染安全。
  const scheduler = runtime.scheduler || {};
  // 手动规则数量用于标签和空状态。
  const enabledRuleCount = rules.filter((rule) => rule.enabled !== false).length;
  // 历史建议中尚未进入授权草稿的组合，用于准确提示规则是否会生效。
  const missingHistoryCombos = historyReport
    ? [...new Set(historyReport.recommendations.flatMap((item) => item.comboNames || []).filter((name) => !settings.comboNames?.includes(name)))]
    : [];

  return (
    <div className={`flex min-w-0 flex-col gap-5 px-1 sm:px-0 ${dirty ? "pb-20" : ""}`}>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-text-main">自动优化</h1>
          <p className="mt-1 max-w-2xl text-xs leading-5 text-text-muted">
            按健康状态、能力证据和手动规则调整后续请求；所有临时动作都不会改写原组合配置。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={settings.enabled ? "green" : "neutral"} dot>{settings.enabled ? "自动分析已开启" : "自动分析已停用"}</Badge>
          <span className={`inline-flex items-center gap-1 text-[11px] ${dirty ? "text-amber-600" : "text-text-muted"}`}>
            <span className={`size-1.5 rounded-full ${dirty ? "bg-amber-500" : "bg-green-500"}`} />
            {dirty ? "有未保存更改" : "设置已保存"}
          </span>
        </div>
      </div>

      <SegmentedTabs tabs={TABS} value={activeTab} onChange={setActiveTab} runningCount={runningRuns.length} ruleCount={rules.length} />

      {loadError ? (
        <div className="flex flex-col gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 sm:flex-row sm:items-center sm:justify-between dark:text-amber-400">
          <span>状态刷新失败：{loadError}。当前页面仍显示最近一次成功加载的数据。</span>
          <button type="button" className="shrink-0 font-medium hover:underline" onClick={retryLoad}>立即重试</button>
        </div>
      ) : null}

      {activeTab === "general" ? (
        <div className="space-y-5">
          <Card
            title="AI 分析与自动化"
            icon="auto_graph"
            description="定时分析脱敏日志并生成建议。AI 总开关控制后台定时分析和 AI 临时动作，不会停用手动请求策略，也不影响手动立即分析。"
            action={<Badge tone={settings.enabled ? "brand" : "neutral"}>{settings.enabled ? "定时分析已开启" : "定时分析已关闭"}</Badge>}
          >
            <div className="space-y-5">
              <div className={`rounded-xl border p-3 transition-colors ${settings.enabled ? "border-brand-500/30 bg-brand-500/5" : "border-border bg-surface-2/30"}`}>
                <Toggle
                  checked={settings.enabled}
                  onChange={(value) => updateSetting("enabled", value)}
                  label="启用 AI 分析与自动动作"
                  description="开启后按间隔执行后台分析并生成临时策略；关闭后停止定时分析和 AI 动作，手动立即分析与手动规则仍可使用"
                />
              </div>

              <div className="grid gap-5 lg:grid-cols-2">
                <div className="space-y-3">
                  <div className="text-xs font-semibold text-text-main">分析方式</div>
                  <Field label="AI 分析模型" hint="留空时仅使用确定性规则；手动立即分析也会使用此模型。">
                    <input
                      list="optimizer-router-model-options"
                      className={inputClassName}
                      value={settings.routerModel || ""}
                      onChange={(event) => updateSetting("routerModel", event.target.value)}
                      placeholder="例如 provider/model，或留空"
                    />
                  </Field>
                  <Field label="定时分析间隔" hint="仅用于后台自动分析，允许 1 分钟到 7 天；手动立即分析不受此间隔限制。">
                    <div className="relative">
                      <input
                        type="number"
                        min="1"
                        max="10080"
                        className={`${inputClassName} pr-12`}
                        value={settings.analysisIntervalMinutes}
                        disabled={!settings.enabled}
                        onChange={(event) => updateSetting("analysisIntervalMinutes", Number(event.target.value))}
                        onBlur={() => updateSetting("analysisIntervalMinutes", Math.max(1, Number(settings.analysisIntervalMinutes) || 1))}
                      />
                      <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[11px] text-text-muted">分钟</span>
                    </div>
                  </Field>
                </div>

                <div className="space-y-3">
                  <div className="flex items-center gap-2 text-xs font-semibold text-text-main">
                    自动执行动作
                    <HelpTip text="动作只在请求前的内存候选中生效，到期或撤销后恢复，不会修改组合成员。" />
                  </div>
                  <div className="space-y-3 rounded-xl border border-border-subtle p-3">
                    <Toggle
                      checked={settings.autoDisable}
                      disabled={!settings.enabled}
                      onChange={(value) => updateSetting("autoDisable", value)}
                      label="自动暂停限流模型"
                      description="临时后置限流模型，到期自动恢复；全部冷却时仍允许兜底"
                    />
                    <Toggle
                      checked={settings.autoReorder}
                      disabled={!settings.enabled}
                      onChange={(value) => updateSetting("autoReorder", value)}
                      label="按健康与证据稳定重排"
                      description="结合限流、健康和能力证据调整候选顺序；手动规则排序不受影响"
                    />
                  </div>
                  {!settings.enabled ? (
                    <button type="button" className="text-[11px] text-brand-500 hover:underline" onClick={() => setActiveTab("rules")}>
                      AI 已停用，仍可前往配置手动请求策略 →
                    </button>
                  ) : null}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2 border-t border-border pt-4 lg:grid-cols-4">
                <StatCard label="活动动作" value={`${runtime.activeActions || 0} 项`} hint={`${assessments.length} 条最新能力评估`} tone={runtime.activeActions ? "amber" : "neutral"} />
                <StatCard label="分析任务" value={runtime.analysisRunning ? "正在分析" : "空闲"} hint={runtime.analysisRunning ? "完成后会自动刷新摘要" : "同一时间仅允许一个分析任务"} tone={runtime.analysisRunning ? "amber" : "green"} />
                <StatCard label="上次调度检查" value={formatRelative(scheduler.lastTick, clock)} hint={formatTime(scheduler.lastTick)} />
                <StatCard label="下次定时分析" value={settings.enabled ? formatRelative(scheduler.nextRunAt, clock) : "未安排"} hint={settings.enabled ? formatTime(scheduler.nextRunAt) : "AI 总开关已关闭"} />
              </div>

              <div className="space-y-1 text-[11px] leading-5 text-text-muted">
                <div>策略缓存：{runtime.lastError ? <span className="text-red-600">{runtime.lastError}</span> : "正常"}</div>
                <div className="text-amber-600 dark:text-amber-400">多实例部署不保证跨进程互斥；自动写操作建议仅在单实例网关使用。</div>
              </div>
            </div>
          </Card>

          <Card
            title="授权与生效范围"
            icon="shield"
            description="组合白名单同时约束 AI 动作和手动规则。空白名单表示不优化任何组合；适配器开关只影响容量适配器候选。"
            action={<Badge tone={authorizedComboNames.length ? "brand" : "amber"}>已授权 {authorizedComboNames.length} 个</Badge>}
          >
            <div className="mb-4 grid gap-3 md:grid-cols-2">
              <div className="rounded-xl border border-border-subtle p-3">
                <Toggle
                  checked={settings.applyToCombos}
                  onChange={(value) => updateSetting("applyToCombos", value)}
                  label="优化组合候选"
                  description="关闭后，AI 动作和手动规则都不会作用于组合请求"
                />
              </div>
              <div className="rounded-xl border border-border-subtle p-3">
                <Toggle
                  checked={settings.applyToAdapters}
                  onChange={(value) => updateSetting("applyToAdapters", value)}
                  label="优化视觉 / 音频适配器候选"
                  description="允许对纯适配器请求及组合内追加的适配器候选生效"
                />
              </div>
            </div>

            <div className="mb-2 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-2 text-xs font-medium text-text-main">
                允许请求前优化的组合
                <HelpTip text="即使规则写了某个组合，也必须先加入此白名单。此处修改需要保存后生效。" />
              </div>
              <div className="flex items-center gap-2 text-[11px]">
                <button
                  type="button"
                  className="text-brand-500 hover:underline"
                  onClick={() => updateSetting("comboNames", [...new Set([...settings.comboNames, ...filteredCombos.map((combo) => combo.name)])])}
                  disabled={!settings.applyToCombos || !filteredCombos.length}
                >
                  全选当前
                </button>
                <span className="text-border">|</span>
                <button type="button" className="text-text-muted hover:text-text-main" onClick={() => updateSetting("comboNames", [])} disabled={!settings.applyToCombos || !settings.comboNames.length}>
                  清空授权
                </button>
              </div>
            </div>

            {combos.length > 8 ? (
              <input
                type="search"
                value={comboQuery}
                onChange={(event) => setComboQuery(event.target.value)}
                placeholder="搜索组合名称"
                aria-label="搜索组合"
                className={`${inputClassName} mb-2 h-8 text-xs`}
              />
            ) : null}

            <div className={`grid max-h-60 gap-2 overflow-y-auto rounded-xl border border-border-subtle p-2 sm:grid-cols-2 lg:grid-cols-3 custom-scrollbar ${settings.applyToCombos === false ? "pointer-events-none opacity-50" : ""}`}>
              {filteredCombos.map((combo) => {
                const checked = settings.comboNames.includes(combo.name);
                return (
                  <label key={combo.id} className="flex cursor-pointer items-center gap-2 rounded-lg border border-border px-2.5 py-2 text-xs text-text-main hover:bg-surface-2" title={(combo.models || []).join(", ")}>
                    <input
                      type="checkbox"
                      className="size-3.5 shrink-0 accent-brand-500"
                      checked={checked}
                      disabled={!settings.applyToCombos}
                      onChange={(event) => updateSetting("comboNames", event.target.checked ? [...settings.comboNames, combo.name] : settings.comboNames.filter((name) => name !== combo.name))}
                    />
                    <span className="min-w-0 flex-1 truncate">{combo.name}</span>
                    <span className="shrink-0 text-[10px] text-text-muted">{combo.models?.length || 0} 模型</span>
                  </label>
                );
              })}
              {!filteredCombos.length && combos.length ? <div className="col-span-full py-6 text-center text-xs text-text-muted">没有匹配的组合。</div> : null}
              {!combos.length ? (
                <div className="col-span-full flex flex-col items-center gap-2 py-7 text-center text-xs text-text-muted">
                  <span>暂无组合，可先在组合页创建。</span>
                  <Link href="/dashboard/combos" className="font-medium text-brand-500 hover:underline">前往组合管理 →</Link>
                </div>
              ) : null}
            </div>
            {settings.applyToCombos === false ? <p className="mt-2 text-[11px] text-amber-600">组合候选总开关已关闭，白名单暂时不可编辑；重新开启后可继续使用原授权名单。</p> : null}
          </Card>

          <datalist id="optimizer-router-model-options">
            {modelOptions.map((model) => <option key={model.id} value={model.id} />)}
          </datalist>
        </div>
      ) : null}

      {activeTab === "rules" ? (
        <div className="space-y-5">
          <Card
            title="日志策略助手"
            icon="auto_awesome"
            description="自动阅读本机按天归档的错误日志，把反复出现的限流、排队、额度和服务端异常整理成看得懂、可逐条调整的建议。只读扫描，不清理日志、不调用付费 AI。"
            action={<Badge tone="green">不会直接改路由</Badge>}
          >
            <div className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface-2/40 p-3 sm:flex-row sm:items-end">
              <Field label="分析最近几个日志日" hint="没有归档的日期会自动跳过；最多 14 天。" className="sm:w-56">
                <select className={inputClassName} value={historyDays} onChange={(event) => setHistoryDays(Number(event.target.value))} disabled={busy === "history-scan"}>
                  <option value={1}>最近 1 天</option>
                  <option value={3}>最近 3 天</option>
                  <option value={7}>最近 7 天</option>
                  <option value={14}>最近 14 天</option>
                </select>
              </Field>
              <Button icon="search" loading={busy === "history-scan"} onClick={scanHistory} className="sm:mb-0.5">
                {busy === "history-scan" ? "正在分析日志…" : "生成策略建议"}
              </Button>
              <p className="text-[11px] leading-5 text-text-muted sm:ml-auto sm:max-w-xs sm:text-right">
                建议加入后默认停用。只有点击“保存设置”并勾选“启用”的规则才会参与后续请求。
              </p>
            </div>

            {historyReport ? (
              <div className="mt-4 space-y-3">
                {missingHistoryCombos.length ? (
                  <div className="flex flex-col gap-2 rounded-xl border border-amber-500/25 bg-amber-500/10 px-3 py-2.5 text-[11px] leading-5 text-amber-700 sm:flex-row sm:items-center sm:justify-between dark:text-amber-400">
                    <span>{settings.comboNames?.length ? "以下建议组合尚未授权，对应规则即使启用也不会生效：" : "当前授权组合为空，规则不会改变任何组合请求；建议涉及的组合："}{missingHistoryCombos.join("、")}。可将它们加入授权草稿后保存。</span>
                    <button type="button" className="shrink-0 self-start font-medium hover:underline sm:self-auto" onClick={authorizeHistoryCombos}>授权建议涉及的组合</button>
                  </div>
                ) : null}
                <div className="rounded-xl border border-brand-500/20 bg-brand-500/5 px-3 py-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone="brand">{historyReport.from || "无日期"} 至 {historyReport.to || "无日期"}</Badge>
                    <Badge>{historyReport.recommendations.length} 条建议</Badge>
                    <Badge tone="green">{historyReport.noActionCount} 个模型暂不调整</Badge>
                  </div>
                  <p className="mt-2 text-xs leading-5 text-text-main">{historyReport.summary}</p>
                  {historyReport.logDir ? <p className="mt-1 break-all text-[10px] text-text-muted">日志来源：{historyReport.logDir}</p> : null}
                  <details className="mt-1.5 text-[11px] text-text-muted">
                    <summary className="cursor-pointer hover:text-text-main">查看统计口径与边界</summary>
                    <ul className="mt-2 list-disc space-y-1 pl-5 leading-5">
                      {historyReport.method.map((item) => <li key={item}>{item}</li>)}
                      <li>“最近 24 小时”范围：{formatTime(historyReport.recentWindowStart)} 至 {formatTime(historyReport.newestLogAt)}（按日志最后事件计算）。</li>
                    </ul>
                  </details>
                </div>

                {historyReport.recommendations.length ? (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-text-muted">
                      <span>已选择 {selectedHistory.length} 条；已采纳 {adoptedHistory.length} 条</span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          className="text-brand-500 hover:underline"
                          onClick={() => setSelectedHistory(historyReport.recommendations.filter((item) => !adoptedHistory.includes(item.id)).map((item) => item.id))}
                        >
                          全选未采纳
                        </button>
                        <span className="text-border">|</span>
                        <button type="button" className="hover:text-text-main" onClick={() => setSelectedHistory([])}>取消选择</button>
                      </div>
                    </div>

                    <div className="max-h-[34rem] space-y-2 overflow-y-auto pr-1 custom-scrollbar">
                      {historyReport.recommendations.map((item) => {
                        const adopted = adoptedHistory.includes(item.id);
                        const checked = selectedHistory.includes(item.id);
                        return (
                          <label key={item.id} className={`block cursor-pointer rounded-xl border p-3 transition ${adopted ? "border-green-500/25 bg-green-500/5" : checked ? "border-brand-500/40 bg-brand-500/5" : "border-border bg-surface hover:bg-surface-2/40"}`}>
                            <div className="flex items-start gap-2.5">
                              <input
                                type="checkbox"
                                className="mt-1 size-3.5 shrink-0 accent-brand-500"
                                checked={checked || adopted}
                                disabled={adopted}
                                onChange={(event) => setSelectedHistory((current) => event.target.checked ? [...current, item.id] : current.filter((id) => id !== item.id))}
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="break-all text-xs font-semibold text-text-main">{item.model}</span>
                                  <Badge tone={item.rule.action === "observe" ? "neutral" : item.confidence === "high" ? "green" : "amber"}>
                                    {item.rule.action === "observe" ? "仅观察" : `建议降权 ${item.rule.weight}`}
                                  </Badge>
                                  <span className="text-[10px] text-text-muted">{HISTORY_CONFIDENCE_LABELS[item.confidence]}</span>
                                  {adopted ? <Badge tone="green">已加入草稿</Badge> : null}
                                </div>
                                <div className="mt-1 text-xs font-medium text-text-main">{item.title}</div>
                                <p className="mt-1 text-[11px] leading-5 text-text-muted">{item.summary}</p>
                                <div className="mt-2 flex flex-wrap gap-1.5 text-[10px]">
                                  <span className="rounded bg-surface-2 px-1.5 py-0.5 text-text-muted">近期明确信号 {item.metrics.recentSignals} 次</span>
                                  <span className="rounded bg-surface-2 px-1.5 py-0.5 text-text-muted">限流 {item.metrics.rateLimits}</span>
                                  <span className="rounded bg-surface-2 px-1.5 py-0.5 text-text-muted">排队/锁 {item.metrics.queues}</span>
                                  <span className="rounded bg-surface-2 px-1.5 py-0.5 text-text-muted">额度 {item.metrics.quotas}</span>
                                  <span className="rounded bg-surface-2 px-1.5 py-0.5 text-text-muted">5xx {item.metrics.serverErrors}</span>
                                  <span className="rounded bg-surface-2 px-1.5 py-0.5 text-text-muted">影响：{item.comboNames.join("、")}</span>
                                </div>
                              </div>
                            </div>
                          </label>
                        );
                      })}
                    </div>

                    <div className="flex flex-col gap-2 border-t border-border pt-3 sm:flex-row sm:items-center sm:justify-between">
                      <p className="text-[11px] leading-5 text-text-muted">加入后可在下方逐条修改；不会修改你的原组合成员。</p>
                      <Button size="sm" icon="playlist_add" disabled={!selectedHistory.length} onClick={adoptHistory}>将选中建议加入规则草稿</Button>
                    </div>
                  </>
                ) : (
                  <div className="rounded-xl border border-dashed border-border py-8 text-center text-xs leading-5 text-text-muted">
                    当前组合模型没有达到建议阈值，暂时不需要调整。
                    <br />
                    可以扩大日志范围，或先使用“新增规则”手动配置。
                  </div>
                )}
              </div>
            ) : null}
          </Card>

          <Card
            title="可配置请求策略"
            icon="route"
            description="规则只调整后续请求的候选顺序和首选集合，不修改组合成员、手动禁用或供应商配置。手动规则在 AI 总开关关闭时仍可独立启用。"
            action={<Button size="sm" variant="outline" icon="add" onClick={addRule}>手动新增</Button>}
          >
            <div className="mb-4 flex flex-wrap items-center gap-2 rounded-xl bg-surface-2/50 px-3 py-2 text-[11px] text-text-muted">
              <Badge tone={enabledRuleCount ? "green" : "neutral"}>{enabledRuleCount} 条已启用</Badge>
              <span>共 {rules.length} 条规则；组合授权名单和作用域仍优先于规则匹配。</span>
            </div>

            <div className="space-y-3">
            {rules.map((rule, index) => {
              const actionMeta = RULE_ACTIONS[rule.action] || RULE_ACTIONS.prefer;
              const weightedAction = rule.action === "prefer" || rule.action === "avoid";
              const expanded = expandedRules.includes(rule.id);
              const evidence = rule.evidence;
              return (
                <div key={rule.id} className={`rounded-xl border border-border p-3 transition-opacity ${rule.enabled === false ? "bg-surface-2/20" : "bg-surface"}`}>
                  <div className="mb-2 flex flex-wrap items-center gap-2">
                    <label className="flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg bg-surface-2/70 px-2 py-1 text-[11px] text-text-muted">
                      <input
                        type="checkbox"
                        className="size-3.5 accent-brand-500"
                        checked={rule.enabled !== false}
                        onChange={(event) => updateRule(rule.id, { enabled: event.target.checked })}
                      />
                      {rule.enabled === false ? "已停用" : "已启用"}
                    </label>
                    <input
                      aria-label={`规则名称 ${index + 1}`}
                      className="h-8 min-w-40 flex-1 rounded-lg border border-transparent bg-transparent px-2 text-sm font-medium text-text-main outline-none transition hover:border-border focus:border-brand-500/60 focus:bg-surface-2/60"
                      value={rule.name}
                      onChange={(event) => updateRule(rule.id, { name: event.target.value })}
                    />
                    <Badge tone={rule.source === "ai" || rule.source === "history" ? "brand" : "neutral"}>{RULE_SOURCE_LABELS[rule.source] || rule.source || "手动创建"}</Badge>
                    <button
                      type="button"
                      aria-expanded={expanded}
                      className="flex h-7 items-center gap-1 rounded-lg px-2 text-[11px] text-text-muted transition hover:bg-surface-2 hover:text-text-main"
                      onClick={() => setExpandedRules((current) => expanded ? current.filter((id) => id !== rule.id) : [...current, rule.id])}
                    >
                      <span className="material-symbols-outlined text-[16px]">tune</span>
                      高级设置
                      <span className={`material-symbols-outlined text-[14px] transition-transform ${expanded ? "rotate-180" : ""}`}>expand_more</span>
                    </button>
                    <button
                      type="button"
                      aria-label={`删除规则 ${index + 1}`}
                      className="flex size-7 items-center justify-center rounded-lg text-text-muted transition hover:bg-red-500/10 hover:text-red-500"
                      onClick={() => updateSetting("rules", rules.filter((item) => item.id !== rule.id))}
                    >
                      <span className="material-symbols-outlined text-[17px]">delete</span>
                    </button>
                  </div>

                  <div className="mb-3 rounded-lg bg-surface-2/45 px-2.5 py-2">
                    <p className="text-[11px] leading-5 text-text-muted">
                      <span className="mr-1 font-medium text-text-main">{evidence ? "策略摘要：" : "为什么这样建议："}</span>
                      {evidence?.summary || rule.reason || "手动创建的规则，尚未填写原因。可在高级设置中补充，方便以后回顾。"}
                    </p>
                    {evidence && rule.reason && rule.reason !== evidence.summary ? (
                      <p className="mt-1 text-[11px] leading-5 text-text-muted"><span className="font-medium text-text-main">我的备注：</span>{rule.reason}</p>
                    ) : null}
                    {evidence ? (
                      <details className="mt-1 text-[11px] text-text-muted">
                        <summary className="cursor-pointer text-brand-500 hover:underline">查看完整统计与生成方法</summary>
                        <div className="mt-2 space-y-2 border-l-2 border-border pl-3 leading-5">
                          <p>{evidence.method}</p>
                          <p>
                            日志范围：{evidence.from || "未知"} 至 {evidence.to || "未知"}；最后明确异常：{formatTime(evidence.lastSignalAt || evidence.lastSeen)}；最后一次可识别事件：{formatTime(evidence.lastSeen)}
                            {evidence.maxRetryAfterSeconds ? `；最长服务端重试建议：${Math.ceil(evidence.maxRetryAfterSeconds / 60)} 分钟` : ""}
                          </p>
                          <div className="flex flex-wrap gap-1.5 text-[10px]">
                            {Object.entries({
                              总信号: evidence.metrics?.totalSignals,
                              近期信号: evidence.recent?.totalSignals,
                              限流: evidence.metrics?.rateLimits,
                              排队或锁定: evidence.metrics?.queues,
                              额度: evidence.metrics?.quotas,
                              "5xx": evidence.metrics?.serverErrors,
                              网络: evidence.metrics?.transportErrors,
                              授权: evidence.metrics?.authErrors,
                              "unknown（未用于降权）": evidence.metrics?.unknownEvents,
                            }).map(([label, value]) => (
                              <span key={label} className="rounded bg-surface px-1.5 py-0.5">{label} {value || 0}</span>
                            ))}
                          </div>
                        </div>
                      </details>
                    ) : null}
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="这条规则要做什么" hint={actionMeta.description}>
                      <select className={inputClassName} value={rule.action} onChange={(event) => updateRule(rule.id, { action: event.target.value })}>
                        {Object.entries(RULE_ACTIONS).map(([value, meta]) => <option key={value} value={value}>{meta.label}</option>)}
                      </select>
                    </Field>
                    <Field label={weightedAction ? "调整强度（0～100）" : "调整强度（当前动作不使用）"} hint={weightedAction ? (rule.action === "avoid" ? "数值越大，模型越靠后；建议先用 30～50。" : "数值越大，模型越靠前。") : "仅观察和首选排除不使用该数值。"}>
                      <input
                        type="number"
                        min="0"
                        max="100"
                        className={inputClassName}
                        disabled={!weightedAction}
                        value={Math.abs(Number(rule.weight) || 0)}
                        onChange={(event) => updateRule(rule.id, { weight: Math.max(0, Math.min(100, Number(event.target.value))) })}
                      />
                    </Field>
                  </div>

                  <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-text-muted">
                    <span>匹配模型：<span className="text-text-main">{(rule.models || []).join("、") || "全部候选"}</span></span>
                    <span>生效组合：<span className="text-text-main">{(rule.comboNames || []).join("、") || "不限制"}</span></span>
                  </div>

                  {expanded ? (
                    <div className="mt-3 grid gap-3 border-t border-border-subtle pt-3 sm:grid-cols-2 xl:grid-cols-4">
                      <Field label="能力范围" hint="仅匹配指定能力的请求。">
                        <select
                          className={inputClassName}
                          value={(rule.capabilities || [])[0] || ""}
                          onChange={(event) => updateRule(rule.id, { capabilities: event.target.value ? [event.target.value] : [] })}
                        >
                          {RULE_CAPABILITY_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                        </select>
                      </Field>
                      <Field label="优先级" hint="0～1000；同模型方向性规则取最高优先级。">
                        <input
                          type="number"
                          min="0"
                          max="1000"
                          className={inputClassName}
                          value={rule.priority ?? 100}
                          onChange={(event) => updateRule(rule.id, { priority: Number(event.target.value) })}
                        />
                      </Field>
                      <Field label="作用域" hint="决定是否允许作用于容量适配器。">
                        <select className={inputClassName} value={rule.scope || "all"} onChange={(event) => updateRule(rule.id, { scope: event.target.value })}>
                          {Object.entries(RULE_SCOPES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                        </select>
                      </Field>
                      <Field label="规则原因" hint="可手动修改，便于以后回顾。">
                        <input
                          className={inputClassName}
                          value={rule.reason || ""}
                          placeholder="例如：视觉请求优先使用稳定模型"
                          onChange={(event) => updateRule(rule.id, { reason: event.target.value })}
                        />
                      </Field>
                      <Field label="匹配模型" hint="多个模型用英文逗号分隔；留空匹配全部候选。" className="sm:col-span-2">
                        <input
                          className={inputClassName}
                          value={(rule.models || []).join(", ")}
                          placeholder="provider/model-a, provider/model-b"
                          onChange={(event) => updateRule(rule.id, { models: event.target.value.split(",").map((model) => model.trim()).filter(Boolean) })}
                        />
                      </Field>
                      <Field label="限定组合" hint="多个组合用英文逗号分隔；留空不额外限制。" className="sm:col-span-2">
                        <input
                          className={inputClassName}
                          value={(rule.comboNames || []).join(", ")}
                          placeholder="留空 = 不按组合限制"
                          onChange={(event) => updateRule(rule.id, { comboNames: event.target.value.split(",").map((name) => name.trim()).filter(Boolean) })}
                        />
                      </Field>
                    </div>
                  ) : null}
                </div>
              );
            })}

            {!rules.length ? (
              <div className="flex flex-col items-center rounded-xl border border-dashed border-border px-6 py-12 text-center">
                <div className="flex size-11 items-center justify-center rounded-full bg-surface-2 text-text-muted">
                  <span className="material-symbols-outlined text-[22px]">rule</span>
                </div>
                <h3 className="mt-3 text-sm font-medium text-text-main">还没有配置请求策略</h3>
                <p className="mt-1 max-w-md text-xs leading-5 text-text-muted">可以新增“视觉请求优先某模型”或“工具调用回避某模型”等规则。保存后按启用状态参与路由，也可以随时暂时停用。</p>
                <Button size="sm" className="mt-4" icon="add" onClick={addRule}>新增第一条规则</Button>
              </div>
            ) : (
              <Button variant="outline" fullWidth icon="add" onClick={addRule}>继续新增规则</Button>
            )}
            </div>
          </Card>
        </div>
      ) : null}

      {activeTab === "runs" ? (
        <div className="space-y-5">
          <Card
            title="限流分析与摘要"
            icon="analytics"
            description="只向 AI 提供脱敏聚合统计；摘要落库后才清理已分析的实时控制台缓冲，日期归档、请求详情和用量记录保留。"
            action={(
              <>
                <Button size="sm" variant="outline" icon="delete_sweep" onClick={clearRuns} disabled={!runs.length}>清空摘要</Button>
                <Button size="sm" icon="play_arrow" loading={busy === "analyze"} disabled={runtime.analysisRunning} onClick={analyze}>{runtime.analysisRunning ? "分析进行中" : "立即分析"}</Button>
              </>
            )}
          >
            {dirty ? (
              <div className="mb-3 rounded-lg border border-amber-500/20 bg-amber-500/5 px-3 py-2 text-[11px] text-amber-700 dark:text-amber-400">
                当前有未保存的设置草稿；立即分析和定时分析仍使用最近一次保存的配置。
              </div>
            ) : null}
            <div className="space-y-2.5">
              {runs.map((run) => {
                // 没有分析锁，或不是最新运行记录时，持久化的 running 更可能是中断遗留。
                const possiblyInterrupted = run.status === "running" && run.type === "analysis" && (!runtime.analysisRunning || run.id !== latestRunningAnalysisId);
                // 区分“当前没有任务”和“已有更新任务在执行”两种遗留原因。
                const supersededRunning = possiblyInterrupted && runtime.analysisRunning && run.id !== latestRunningAnalysisId;
                const status = possiblyInterrupted
                  ? { label: "可能已中断", tone: "red" }
                  : RUN_STATUS[run.status] || { label: run.status || "未知", tone: "neutral" };
                const suggestionItems = run.suggestions?.items || [];
                return (
                  <details key={run.id} className="group rounded-xl border border-border bg-surface-2/40 px-3 py-2.5">
                    <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                        <div className="flex min-w-0 items-start gap-2">
                          <span className="material-symbols-outlined mt-0.5 shrink-0 text-[17px] text-text-muted transition-transform group-open:rotate-180">expand_more</span>
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <Badge tone={status.tone} dot>{status.label}</Badge>
                              <Badge>{RUN_TYPE_LABELS[run.type] || run.type || "运行记录"}</Badge>
                            </div>
                            <div className="mt-1 break-words text-sm font-medium text-text-main">{run.summary || (run.type === "evaluation" ? "模型能力评估" : run.type === "analysis" ? "日志限流分析" : "等待生成摘要")}</div>
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center justify-between gap-2 pl-7 sm:justify-end sm:pl-0">
                          <span className="text-[11px] text-text-muted" title={formatTime(run.startedAt)}>{formatRelative(run.startedAt, clock)}</span>
                          <button
                            type="button"
                            aria-label="删除运行摘要"
                            className="flex size-7 items-center justify-center rounded-lg text-text-muted hover:bg-red-500/10 hover:text-red-500"
                            onClick={(event) => {
                              event.preventDefault();
                              deleteRun(run.id);
                            }}
                          >
                            <span className="material-symbols-outlined text-[16px]">delete</span>
                          </button>
                        </div>
                      </div>
                    </summary>

                    <div className="mt-3 space-y-2 border-t border-border-subtle pt-3 text-xs text-text-muted">
                      <div className="text-[11px]">开始时间：{formatTime(run.startedAt)}{run.finishedAt ? `；结束时间：${formatTime(run.finishedAt)}` : null}</div>
                      {run.status === "running" ? (
                        <div className={`rounded-lg px-2.5 py-2 leading-5 ${possiblyInterrupted ? "bg-red-500/10 text-red-600" : "bg-amber-500/10 text-amber-700 dark:text-amber-400"}`}>
                          {possiblyInterrupted
                            ? supersededRunning
                              ? "已有更新的分析记录正在执行；同一进程同时只允许一个分析任务，因此这条更早的记录可能是中断遗留，可删除。"
                              : "当前进程没有正在执行的分析任务，这条记录可能是服务重启后遗留的中断状态。可删除摘要，或重新立即分析。"
                            : "任务执行中可稍候刷新；若长时间未结束，也可能是服务重启后遗留的中断记录，可删除该条摘要。"}
                        </div>
                      ) : null}
                      {run.type === "analysis" ? (
                        <div>清理：{run.cleanup?.status || "pending"}，删除 {run.cleanup?.removed ?? 0} 行；未解析 {run.stats?.unparsedLines ?? 0} 行</div>
                      ) : null}
                      {run.degradation?.length ? <div className="text-amber-600">降级：{run.degradation.map((item) => item.message || item.code).join("；")}</div> : null}
                      {run.error ? <div className="break-words text-red-600">错误：{run.error}</div> : null}

                      <div className="space-y-1.5">
                        {suggestionItems.map((suggestion, index) => (
                          <div key={`${suggestion.model}-${index}`} className="rounded-lg bg-surface p-2.5 text-text-main">
                            <div className="flex flex-wrap items-center gap-2">
                              <Badge tone="brand">{suggestion.source || "AI"}</Badge>
                              <span className="text-xs font-medium">{SUGGESTION_TYPE_LABELS[suggestion.type] || suggestion.type}</span>
                              <span className="min-w-0 break-all text-xs">{suggestion.model}</span>
                              {suggestion.durationSeconds ? <span className="text-[11px] text-text-muted">{suggestion.durationSeconds}s</span> : null}
                              <button type="button" className="ml-auto shrink-0 text-[11px] text-brand-500 hover:underline" onClick={() => suggestionToRule(suggestion)}>转为规则草稿</button>
                            </div>
                            <div className="mt-1 break-words text-[11px] leading-5 text-text-muted">{suggestion.reason}</div>
                          </div>
                        ))}
                        {run.suggestions?.rejected?.length ? <div className="text-amber-600">已拒绝 {run.suggestions.rejected.length} 项越界或非法建议</div> : null}
                        {run.type === "analysis" && !suggestionItems.length && run.status === "completed" ? <div>本次没有可执行建议。</div> : null}
                      </div>

                      {run.type === "analysis" && suggestionItems.length ? (
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => request(`/api/optimizer/runs/${run.id}/undo`, { method: "POST" })
                            .then((payload) => {
                              const failed = describeFailedActions(payload.results);
                              notify(
                                failed.count ? "warning" : "success",
                                failed.count
                                  ? `撤销完成 ${payload.results?.length - failed.count || 0} 项，失败 ${failed.count} 项：${failed.details}`
                                  : "本运行的请求策略已撤销，组合配置未修改",
                              );
                              return load({ silent: true });
                            })
                            .catch((error) => notify("error", error.message, "撤销失败"))}
                        >
                          撤销本运行的请求策略
                        </Button>
                      ) : null}
                    </div>
                  </details>
                );
              })}
              {!runs.length ? (
                <div className="flex flex-col items-center px-6 py-12 text-center">
                  <div className="flex size-11 items-center justify-center rounded-full bg-surface-2 text-text-muted">
                    <span className="material-symbols-outlined text-[22px]">query_stats</span>
                  </div>
                  <h3 className="mt-3 text-sm font-medium text-text-main">还没有运行摘要</h3>
                  <p className="mt-1 max-w-md text-xs leading-5 text-text-muted">点击“立即分析”生成第一份限流规律；开启 AI 定时分析后，摘要也会按间隔自动出现。</p>
                </div>
              ) : null}
            </div>
          </Card>

          <Card title="活动策略与恢复" icon="restore" description="以下记录只影响请求前候选排序；到期、提前恢复和撤销均不修改组合配置，也不会覆盖用户编辑。">
            <div className="space-y-2">
              {activeActions.map((action) => (
                <div key={action.id} className="flex flex-col gap-2 rounded-xl border border-border p-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium text-text-main">{action.model || action.comboName}</span>
                      <Badge tone={action.status === "active" ? "amber" : "green"}>{action.type === "pause_model" ? "临时暂停" : action.type === "reorder_model" ? "顺序调整" : action.type}</Badge>
                    </div>
                    <div className="mt-1 break-words text-text-muted">
                      {action.reason || "无说明"} · 到期 {formatTime(action.expiresAt)} · 组合 {action.comboName || "优化器范围"}
                    </div>
                  </div>
                  <div className="flex shrink-0 gap-2">
                    {action.status === "active" ? (
                      <Button size="xs" variant="outline" loading={busy === `action-${action.id}-release`} onClick={() => actionRequest(action.id, "release")}>提前恢复</Button>
                    ) : null}
                    <Button size="xs" variant="ghost" loading={busy === `action-${action.id}-undo`} onClick={() => actionRequest(action.id, "undo")}>撤销</Button>
                  </div>
                </div>
              ))}
              {!activeActions.length ? <div className="rounded-xl border border-dashed border-border py-8 text-center text-xs text-text-muted">暂无活动或已应用动作。</div> : null}
            </div>
          </Card>
        </div>
      ) : null}

      {activeTab === "labs" ? (
        <div className="grid items-start gap-5 xl:grid-cols-2">
          <Card
            title="按需能力评估"
            icon="fact_check"
            description="默认同名模型只实测一个可用供应商，其他供应商标为同名参考；禁用模型不会评估。探针严格串行，连续限流自动停止，普通文本回复不会被当作工具或视觉强项。"
            action={<Badge tone="amber">探针会产生真实用量</Badge>}
          >
            <ModelPicker models={modelOptions} selected={selectedModels} onChange={setSelectedModels} maxHeight="max-h-64" showSkills />
            <label className="mt-3 flex cursor-pointer items-start gap-2 rounded-xl border border-border-subtle bg-surface-2/40 px-3 py-2 text-[11px] leading-5 text-text-muted">
              <input
                type="checkbox"
                className="mt-1 size-3.5 shrink-0 accent-brand-500"
                checked={fullEvaluation}
                onChange={(event) => setFullEvaluation(event.target.checked)}
              />
              <span>
                <span className="font-medium text-text-main">全量评估每个供应商</span>
                <br />
                默认不勾选：同名模型只实测一次；勾选后会分别产生更多真实模型用量。
              </span>
            </label>
            <Button fullWidth className="mt-3" loading={busy === "evaluate"} onClick={evaluate}>{fullEvaluation ? "全量评估选中模型" : "评估选中模型（同名只测一次）"}</Button>
            <p className="mt-2 text-[11px] leading-5 text-text-muted">
              技能标签中，“实测通过”只属于当前供应商；“同名参考”来自其他供应商的同名模型；“目录支持”不是实测结论。
            </p>

            <div className="mt-5 border-t border-border pt-4">
              <div className="mb-2 flex items-center justify-between">
                <h3 className="text-xs font-semibold text-text-main">最近评估结果</h3>
                <span className="text-[11px] text-text-muted">{assessments.length} 条最新记录</span>
              </div>
              <div className="max-h-56 space-y-1 overflow-y-auto pr-1 custom-scrollbar">
                {assessments.slice(0, 20).map((item) => {
                  const status = ASSESSMENT_STATUS[item.status] || { label: item.status, tone: "neutral" };
                  return (
                    <div key={item.id} className="flex items-center justify-between gap-2 rounded-lg bg-surface-2/60 px-2.5 py-1.5 text-[11px]">
                      <span className="min-w-0 flex-1 truncate text-text-main" title={`${item.model} · ${item.capability}`}>{item.model} · {TARGET_CAPABILITY_OPTIONS.find((option) => option.value === item.capability)?.label || item.capability}</span>
                      <Badge tone={status.tone}>{status.label}</Badge>
                    </div>
                  );
                })}
                {!assessments.length ? <div className="rounded-lg border border-dashed border-border py-6 text-center text-[11px] text-text-muted">暂无评估结果，选择模型并开始第一次评估。</div> : null}
              </div>
            </div>
          </Card>

          <Card
            title="快速组合工作台"
            icon="layers"
            description="按能力生成新组合草稿：预览不写库，只有点击“创建为新组合”才会创建。自动优化不会使用这里的结果改写原组合。"
            action={<Badge>独立配置操作</Badge>}
          >
            <div className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="目标能力">
                  <select
                    className={inputClassName}
                    value={targetCapability}
                    onChange={(event) => {
                      setTargetCapability(event.target.value);
                      // 清理旧预览和未手动指定的能力前缀名称。
                      clearPreview();
                    }}
                  >
                    {TARGET_CAPABILITY_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                  </select>
                </Field>
                <Field label="新组合名称" hint="留空则自动生成；创建时不能与现有组合重名。">
                  <input
                    className={inputClassName}
                    value={comboName}
                    placeholder="留空自动生成"
                    onChange={(event) => {
                      const value = event.target.value;
                      setNameManuallyEdited(true);
                      setComboName(value);
                      setPreview((current) => current ? { ...current, name: value, nameError: null } : current);
                    }}
                  />
                </Field>
              </div>

              <Field label="成员数量与决策成本" hint="默认先覆盖供应商，再少量增加不同名备用；不是模型越多越好。">
                <select
                  className={inputClassName}
                  value={memberPolicy}
                  onChange={(event) => {
                    setMemberPolicy(event.target.value);
                    clearPreview();
                  }}
                >
                  {MEMBER_POLICY_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
                <span className="mt-1 block text-[11px] leading-5 text-text-muted">
                  {MEMBER_POLICY_OPTIONS.find((option) => option.value === memberPolicy)?.hint}
                </span>
              </Field>

              <Field label="候选模型范围" hint="工作台只使用这里选择的范围，与左侧评估勾选互不影响。">
                <select
                  className={inputClassName}
                  value={workbenchSource}
                  onChange={(event) => {
                    setWorkbenchSource(event.target.value);
                    clearPreview();
                  }}
                >
                  <option value="authorized">已授权组合的成员</option>
                  <option value="selected">手动勾选模型</option>
                </select>
              </Field>

              {workbenchSource === "authorized" ? (
                <div className="rounded-xl border border-border-subtle bg-surface-2/40 px-3 py-2.5 text-[11px] leading-5 text-text-muted">
                  {authorizedComboNames.length ? (
                    <>
                      <div className="font-medium text-text-main">将使用最近保存的 {authorizedComboNames.length} 个授权组合</div>
                      <div className="mt-0.5 break-words">{authorizedComboNames.join("、")}</div>
                      {dirty ? <div className="mt-1 text-amber-600">基础设置中有未保存的授权变更；此处仍以最近一次保存的名单为准。</div> : null}
                    </>
                  ) : (
                    <div className="flex flex-col items-start gap-1 text-amber-600">
                      <span>尚未授权任何组合，无法使用此范围。</span>
                      <button type="button" className="font-medium hover:underline" onClick={() => setActiveTab("general")}>前往基础设置授权 →</button>
                    </div>
                  )}
                </div>
              ) : (
                <ModelPicker
                  models={modelOptions}
                  selected={workbenchModels}
                  onChange={(next) => {
                    setWorkbenchModels(next);
                    clearPreview();
                  }}
                  maxHeight="max-h-52"
                />
              )}

              <Button fullWidth variant="outline" icon="auto_awesome" loading={busy === "preview"} onClick={generatePreview}>生成预览</Button>

              {preview ? (
                <div className="space-y-3 rounded-xl border border-border-subtle p-3 text-xs">
                  {preview.nameError ? <div className="rounded-lg bg-red-500/10 px-2.5 py-2 text-red-600">{preview.nameError}</div> : null}
                  <div className="flex flex-wrap items-center gap-2 text-text-muted">
                    <Badge tone={preview.models?.length ? "green" : "red"}>{preview.models?.length || 0} 个入选模型</Badge>
                    {preview.selectionPolicy ? <Badge tone="brand">{preview.selectionPolicy.providerCount} 个供应商</Badge> : null}
                    {preview.selectionPolicy ? <Badge tone="amber">相对决策开销{DECISION_COST_LABELS[preview.selectionPolicy.decisionCostLevel] || "未知"}</Badge> : null}
                    <span>缺失能力：{preview.missingCapabilities?.join(", ") || "无"}</span>
                    {typeof preview.evidenceSummary?.excludedCount === "number" ? <span>禁用/越界排除 {preview.evidenceSummary.excludedCount} 个</span> : null}
                  </div>
                  {preview.selectionPolicy?.note ? (
                    <div className="rounded-lg bg-brand-500/10 px-2.5 py-2 text-[11px] leading-5 text-brand-700 dark:text-brand-300">
                      {preview.selectionPolicy.note}
                      {preview.selectionPolicy.omittedCount ? ` 另有 ${preview.selectionPolicy.omittedCount} 个合格候选因名额或同名重复未加入，可在下方查看。` : ""}
                    </div>
                  ) : null}
                  <div className="max-h-72 space-y-1.5 overflow-y-auto pr-1 custom-scrollbar">
                    {(preview.reasons || []).map((reason, index) => (
                      <div key={`${reason.model}-${index}`} className={`rounded-lg border p-2.5 text-text-main ${reason.selected === false ? "border-border-subtle bg-surface-2/30 opacity-75" : "border-brand-500/20 bg-brand-500/5"}`}>
                        <div className="flex flex-wrap items-center gap-2">
                          <input
                            type="checkbox"
                            className="size-3.5 shrink-0 accent-brand-500"
                            checked={reason.selected !== false && preview.models?.includes(reason.model)}
                            onChange={() => togglePreviewModel(reason.model)}
                            aria-label={`将 ${reason.model} 加入创建名单`}
                          />
                          <span className="min-w-0 flex-1 break-all text-xs font-medium">{index + 1}. {reason.model}</span>
                          <Badge tone={reason.selected === false ? "neutral" : "green"}>{reason.selected === false ? "未加入" : "入选"}</Badge>
                        </div>
                        {reason.skills?.length ? (
                          <div className="mt-1.5 flex flex-wrap gap-1">
                            {reason.skills.map((skill) => (
                              <span key={`${skill.capability}-${skill.level}`} title={skill.sourceModel && skill.sourceModel !== reason.model ? `参考自 ${skill.sourceModel}` : undefined} className="rounded bg-surface-3 px-1.5 py-0.5 text-[10px] text-text-muted">
                                {SKILL_LABELS[skill.capability] || skill.capability} · {SKILL_LEVELS[skill.level]?.label || skill.level}
                              </span>
                            ))}
                          </div>
                        ) : null}
                        <div className="mt-1 text-[11px] leading-4 text-text-muted">{reason.selectionReason || reason.rationale || reason.evidenceSources?.join(", ") || "无额外证据"}</div>
                        {reason.selected !== false && reason.rationale ? <div className="mt-1 text-[11px] leading-4 text-text-muted">{reason.rationale}</div> : null}
                      </div>
                    ))}
                    {!preview.reasons?.length ? <div className="py-4 text-center text-text-muted">没有可展示的候选原因。</div> : null}
                  </div>
                  {preview.riskTags?.length ? <div className="rounded-lg bg-amber-500/10 px-2.5 py-2 text-[11px] leading-5 text-amber-700 dark:text-amber-400">风险：{preview.riskTags.join("；")}</div> : null}
                  <Button fullWidth loading={busy === "create-combo"} disabled={!preview.models?.length || !!preview.nameError} onClick={createCombo}>{preview.name?.trim() ? "创建为新组合" : "使用自动名称创建"}</Button>
                </div>
              ) : (
                <div className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-xs leading-5 text-text-muted">
                  选择目标能力和候选范围后生成预览。
                  <br />
                  预览不会写入数据库，也不会改变现有组合。
                </div>
              )}
            </div>
          </Card>
        </div>
      ) : null}

      {dirty ? (
        <div className="fixed inset-x-4 bottom-4 z-40 mx-auto flex max-w-xl items-center justify-between gap-3 rounded-2xl border border-border bg-surface/95 px-3 py-2.5 shadow-[0_12px_40px_rgba(0,0,0,0.18)] backdrop-blur-md lg:left-auto lg:right-8 lg:mx-0 lg:w-[520px]">
          <div className="flex min-w-0 items-center gap-2 text-xs">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-amber-500/10 text-amber-600">
              <span className="material-symbols-outlined text-[17px]">edit_note</span>
            </span>
            <div className="min-w-0">
              <div className="font-medium text-text-main">有未保存的设置更改</div>
              <div className="truncate text-[11px] text-text-muted">保存后立即生效，未保存内容不会影响请求路由。</div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button size="sm" variant="ghost" onClick={discardChanges} disabled={busy === "save"}>还原</Button>
            <Button size="sm" icon="save" loading={busy === "save"} onClick={saveSettings}>保存设置</Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

// 标签导航单独封装，保持主组件 JSX 更清晰。
function SegmentedTabs({ tabs, value, onChange, runningCount, ruleCount }) {
  return (
    <div role="tablist" aria-label="优化器设置分区" className="flex w-full items-center gap-1 overflow-x-auto rounded-[12px] bg-surface-2 p-1 custom-scrollbar sm:w-fit">
      {tabs.map((tab) => {
        const active = value === tab.value;
        // 运行记录显示进行中数量，策略页显示规则总数。
        const count = tab.value === "runs" ? runningCount : tab.value === "rules" ? ruleCount : 0;
        return (
          <button
            key={tab.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(tab.value)}
            className={`flex h-9 shrink-0 items-center gap-1.5 rounded-[9px] px-3 text-xs font-medium transition-all sm:px-4 sm:text-sm ${active ? "bg-surface text-text-main shadow-sm" : "text-text-muted hover:text-text-main"}`}
          >
            <span className="material-symbols-outlined text-[16px]">{tab.icon}</span>
            {tab.label}
            {count ? <span className={`rounded-full px-1.5 py-0.5 text-[10px] ${active ? "bg-brand-500/10 text-brand-600" : "bg-surface-3 text-text-muted"}`}>{count}</span> : null}
          </button>
        );
      })}
    </div>
  );
}
