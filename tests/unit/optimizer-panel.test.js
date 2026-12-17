// @vitest-environment jsdom
// 验证自动优化面板的真实事件、请求和反馈，所有网络均为内存模拟。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";

// 测试环境固定模拟 zh-CN：组件保存英文 key，这里通过真实语言包还原中文文案。
vi.mock("@/i18n/runtime", async () => {
  // 面板使用独立优化器词典，公共词条仍可回退全局中文包。
  const optimizerCN = (await import("../../public/i18n/optimizer/zh-CN.json")).default;
  const globalCN = (await import("../../public/i18n/literals/zh-CN.json")).default;
  return {
    translate: (text, namespace) => {
      // 非字符串和空文本保持原样。
      if (typeof text !== "string" || !text.trim()) return text;
      // 与运行时一致，优先模块词典，再查公共词典。
      if (namespace === "optimizer" && optimizerCN[text.trim()]) return optimizerCN[text.trim()];
      return globalCN[text.trim()] || text;
    },
    // 面板会订阅语言切换；测试中返回空的取消订阅函数。
    onLocaleChange: () => () => {},
  };
});

// 将 Next 链接替换为原生锚点，避免测试依赖 App Router 上下文。
vi.mock("next/link", () => ({
  default: ({ children, ...props }) => React.createElement("a", props, children),
}));

// 将通用按钮替换为原生按钮，避免引入无关的 Next.js 运行时。
vi.mock("@/shared/components/Button", () => ({
  default: ({ children, loading, variant, size, icon, iconRight, fullWidth, ...props }) => React.createElement("button", { ...props, type: "button", disabled: props.disabled || loading }, children),
}));

// 将开关替换为原生复选框。
vi.mock("@/shared/components/Toggle", () => ({
  default: ({ checked, onChange, label, description }) => React.createElement("label", null, React.createElement("input", {
    type: "checkbox",
    checked,
    "aria-label": label,
    onChange: (event) => onChange(event.target.checked),
  }), label, description),
}));

// 导入真实面板组件。
const optimizerModule = await import("@/app/(dashboard)/dashboard/optimizer/OptimizerClient.js");
const OptimizerClient = optimizerModule.default;
// 组合类型判断同样复用面板导出的同一份口径。
const { isTextCombo, splitEvaluationBatches } = optimizerModule;

// 导入真实通知 store，用于验证面板操作反馈。
const { useNotificationStore } = await import("@/store/notificationStore.js");

// 在测试树中渲染全局通知文本，模拟 DashboardLayout 的通知区域。
function NotificationSink() {
  // 订阅当前通知列表。
  const notifications = useNotificationStore((state) => state.notifications);
  return React.createElement("div", null, notifications.map((item) => React.createElement("div", { key: item.id }, item.message)));
}

// 构造面板所需的最小完整数据。
function baseData() {
  return {
    settings: { enabled: false, applyToCombos: true, applyToAdapters: true, autoDisable: true, autoReorder: true, comboNames: [], rules: [], analysisIntervalMinutes: 30 },
    combos: [],
    runs: [],
    actions: [],
    assessments: [],
    models: [],
    runtime: {},
    // 手动规则下拉只列出已配置账号/凭据的供应商。
    providers: [
      { provider: "openai", accounts: 2, activeAccounts: 2, name: "OpenAI" },
      { provider: "p", accounts: 1, activeAccounts: 1, name: "P" },
    ],
  };
}

// 构造 fetch 响应。
function jsonResponse(payload, ok = true, status = 200) {
  return { ok, status, json: async () => payload };
}

// 等待异步状态刷新。
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

// 触发 React 受控输入：必须走原型 setter，直接赋值不会触发 onChange。
async function setInputValue(input, value) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

// 触发 React 受控下拉：供应商/动作都使用原生 select。
async function setSelectValue(select, value) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set;
  await act(async () => {
    setter.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

// 轮询等待界面满足断言条件。
async function waitFor(predicate) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (predicate()) return;
    await flush();
  }
  throw new Error("界面状态在等待后仍未满足条件");
}

// 按可见文字查找按钮。
function buttonByText(text) {
  return [...document.querySelectorAll("button")].find((button) => button.textContent.includes(text));
}

// 在统一确认弹窗内按文字查找按钮。
function modalButtonByText(text) {
  const modal = document.body.querySelector(".theme-modal");
  return [...(modal?.querySelectorAll("button") || [])].find((button) => button.textContent.trim() === text);
}

// 按文字查找复选框。
function checkboxByLabel(text) {
  return [...document.querySelectorAll("input[type=checkbox]")].find((input) => input.getAttribute("aria-label") === text || input.parentElement?.textContent.includes(text));
}

describe("optimizer panel", () => {
  let container;
  let root;
  let fetchMock;

  beforeEach(() => {
    global.IS_REACT_ACT_ENVIRONMENT = true;
    // 每条用例从空通知列表开始，避免上一条用例的消息干扰断言。
    useNotificationStore.getState().clearAll();
    window.confirm = vi.fn(() => true);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    fetchMock = vi.fn();
    global.fetch = fetchMock;
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  // 渲染面板并等待首次聚合请求完成。
  async function renderPanel(data = baseData()) {
    fetchMock.mockImplementation(async () => jsonResponse(data));
    await act(async () => root.render(React.createElement(React.Fragment, null, React.createElement(OptimizerClient), React.createElement(NotificationSink))));
    await waitFor(() => container.textContent.includes("AI 分析与自动化"));
  }

  // 切换到指定标签页。
  async function openTab(label) {
    await act(async () => buttonByText(label).click());
  }

  // 切到手动勾选模型，返回“创建名单”的模型选择区。
  async function openModelPicker(data) {
    await renderPanel(data);
    await openTab("模型工具");
    // 候选模型范围下拉包含授权组合成员和手动勾选两个选项。
    const sourceSelect = [...container.querySelectorAll("select")].find((select) => [...select.options].some((option) => option.value === "selected"));
    await setSelectValue(sourceSelect, "selected");
    await waitFor(() => Boolean(container.querySelector("[data-model-picker]")));
    return container.querySelector("[data-model-picker]");
  }

  it("页面标题显示智能路由，不再使用自动优化", async () => {
    await renderPanel();
    // 模块名统一为用户可见的“智能路由”。
    expect(container.querySelector("h1").textContent).toBe("智能路由");
    expect(container.textContent).not.toContain("自动优化");
  });

  it("保存设置发出 PATCH 并显示成功反馈", async () => {
    await renderPanel();
    // 先修改一个开关，使保存栏出现。
    await act(async () => checkboxByLabel("优化组合候选").click());
    fetchMock.mockImplementation(async (url, options = {}) => {
      if (options.method === "PATCH") return jsonResponse({ settings: baseData().settings });
      return jsonResponse(baseData());
    });
    await act(async () => buttonByText("保存设置").click());
    await waitFor(() => container.textContent.includes("优化设置已保存并立即生效"));
    const patch = fetchMock.mock.calls.find(([, options]) => options.method === "PATCH");
    expect(patch).toBeTruthy();
    expect(JSON.parse(patch[1].body).autoOptimizer.comboNames).toEqual([]);
  });

  it("分析先确认，取消不发请求，确认后发送 POST", async () => {
    await renderPanel();
    await openTab("运行记录");
    await act(async () => buttonByText("立即分析").click());
    await waitFor(() => Boolean(modalButtonByText("取消")));
    await act(async () => modalButtonByText("取消").click());
    expect(fetchMock.mock.calls.some(([, options]) => options.method === "POST")).toBe(false);
    fetchMock.mockImplementation(async (url, options = {}) => {
      if (options.method === "POST") return jsonResponse({ run: { id: "r1" }, summary: "分析完成", actionResults: { applied: 0, results: [] } });
      return jsonResponse(baseData());
    });
    await act(async () => buttonByText("立即分析").click());
    await waitFor(() => Boolean(modalButtonByText("立即分析")));
    await act(async () => modalButtonByText("立即分析").click());
    await waitFor(() => container.textContent.includes("分析完成"));
    expect(fetchMock.mock.calls.some(([url, options]) => options.method === "POST" && url.endsWith("/analyze"))).toBe(true);
  });

  it("分析部分成功时显示失败数量、模型和原因代码", async () => {
    // 先渲染空面板。
    await renderPanel();
    await openTab("运行记录");
    // 模拟一个动作成功、另一个动作因未授权而失败。
    fetchMock.mockImplementation(async (url, options = {}) => {
      if (options.method === "POST") return jsonResponse({
        run: { id: "r1", summary: "发现限流" },
        actionResults: { applied: 1, results: [{ ok: true }, { ok: false, model: "p/blocked", error: "no_authorized_target" }] },
      });
      return jsonResponse(baseData());
    });
    // 点击立即分析并在统一弹窗中确认。
    await act(async () => buttonByText("立即分析").click());
    await waitFor(() => Boolean(modalButtonByText("立即分析")));
    await act(async () => modalButtonByText("立即分析").click());
    // 等待部分失败反馈出现。
    await waitFor(() => container.textContent.includes("未应用 1 项"));
    // 核对具体原因对用户可见。
    expect(container.textContent).toContain("p/blocked: no_authorized_target");
  });

  it("撤销失败显示通用错误，不再提示组合字段合并", async () => {
    // 准备活动动作。
    const data = baseData();
    data.actions = [{ id: "a1", status: "active", type: "pause_model", model: "p/a", comboName: "main" }];
    await renderPanel(data);
    await openTab("运行记录");
    // 模拟策略状态竞争或服务端错误。
    fetchMock.mockImplementation(async (url, options = {}) => {
      if (options.method === "PATCH") return jsonResponse({ error: "策略状态已变化，请刷新" }, false, 409);
      return jsonResponse(data);
    });
    // 点击撤销并在统一弹窗中确认。
    await act(async () => buttonByText("撤销").click());
    await waitFor(() => Boolean(modalButtonByText("撤销")));
    await act(async () => modalButtonByText("撤销").click());
    await waitFor(() => container.textContent.includes("策略状态已变化，请刷新"));
    // 运行时策略没有组合快照，不应出现旧的合并冲突流程。
    expect(container.textContent).not.toContain("撤销冲突，需要手动合并");
  });

  it("新增规则可编辑并随设置整体保存，删除后提交空数组", async () => {
    // 渲染空规则面板。
    await renderPanel();
    await openTab("请求策略");
    // 点击新增只打开弹窗，确认前不写入任何规则。
    await act(async () => buttonByText("新增手动规则").click());
    await waitFor(() => Boolean(document.body.querySelector(".theme-modal")));
    expect(document.body.querySelector(".theme-modal").textContent).toContain("新增手动规则");
    // 供应商是注册表下拉，必须选中已知供应商后才能提交。
    const modal = document.body.querySelector(".theme-modal");
    const providerSelect = modal.querySelector('select[aria-label="目标供应商"]');
    expect(providerSelect?.tagName).toBe("SELECT");
    expect(modalButtonByText("添加规则").disabled).toBe(true);
    await setSelectValue(providerSelect, "openai");
    // 规则名称在弹窗内填写。
    await setInputValue(modal.querySelector('input[aria-label="规则名称"]'), "视觉优先");
    await act(async () => modalButtonByText("添加规则").click());
    await waitFor(() => !document.body.querySelector(".theme-modal"));
    // 供应商策略卡片默认展开，直接展开该规则的详细配置。
    await act(async () => container.querySelector('button[aria-label^="规则详情"]').click());
    // 取消第一条规则的默认启用状态。
    const enabledCheckbox = [...container.querySelectorAll('input[type="checkbox"]')].find((input) => input.parentElement?.textContent.trim() === "已启用");
    await act(async () => enabledCheckbox.click());
    // 规则详细区的供应商同样是下拉，不再是自由输入框。
    expect(container.querySelector('select[aria-label="目标供应商"]')).toBeTruthy();
    expect(container.querySelector('input[placeholder="例如 openai"]')).toBeNull();
    // 保存设置并让随后的 GET 返回已保存规则，模拟真实持久化。
    let savedRules = [];
    fetchMock.mockImplementation(async (url, options = {}) => {
      if (options.method === "PATCH") {
        savedRules = JSON.parse(options.body).autoOptimizer.rules;
        return jsonResponse({ settings: { ...baseData().settings, rules: savedRules } });
      }
      return jsonResponse({ ...baseData(), settings: { ...baseData().settings, rules: savedRules } });
    });
    await act(async () => buttonByText("保存设置").click());
    await waitFor(() => fetchMock.mock.calls.some(([, options]) => options.method === "PATCH"));
    await waitFor(() => container.querySelector('input[aria-label="规则名称 1"]')?.value === "视觉优先");
    const patch = fetchMock.mock.calls.find(([, options]) => options.method === "PATCH");
    const rules = JSON.parse(patch[1].body).autoOptimizer.rules;
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ name: "视觉优先", enabled: false, action: "prefer", provider: "openai", weight: 20 });
    // 删除当前唯一规则后再次保存，必须明确提交空数组。
    await act(async () => container.querySelector('button[aria-label^="删除规则"]').click());
    await act(async () => buttonByText("保存设置").click());
    const patches = fetchMock.mock.calls.filter(([, options]) => options.method === "PATCH");
    const latestRules = JSON.parse(patches.at(-1)[1].body).autoOptimizer.rules;
    expect(latestRules).toEqual([]);
  });

  it("新增弹窗只列已配置账号的供应商，限流可填时长且与完全排除分开", async () => {
    await renderPanel();
    await openTab("请求策略");
    await act(async () => buttonByText("新增手动规则").click());
    await waitFor(() => Boolean(document.body.querySelector(".theme-modal")));
    const modal = document.body.querySelector(".theme-modal");
    // 供应商下拉只来自已配置账号/凭据的供应商，并显示账号数。
    const providerSelect = modal.querySelector('select[aria-label="目标供应商"]');
    expect(providerSelect?.tagName).toBe("SELECT");
    expect(providerSelect.options.length).toBe(3);
    expect(providerSelect.textContent).toContain("OpenAI · 2 个账号");
    expect(providerSelect.textContent).toContain("P · 1 个账号");
    expect(modal.querySelector('input[placeholder="例如 openai"]')).toBeNull();
    await setSelectValue(providerSelect, "openai");
    await setSelectValue(modal.querySelector('select[aria-label="操作"]'), "rateLimit");
    // 限流是按时长的临时排除：出现时长输入，并说明 0 秒跟随实时信号。
    const cooldownInput = modal.querySelector('input[aria-label="限流时长（秒）"]');
    expect(cooldownInput).toBeTruthy();
    expect(modal.textContent).toContain("限流（临时排除，到期自动恢复）");
    expect(modal.textContent).toContain("0 秒表示跟随供应商实时限流信号");
    expect(modal.querySelector('input[type="number"]')).toBeTruthy();
    // 完全排除是独立动作，不展示时长的语义。
    await setSelectValue(modal.querySelector('select[aria-label="操作"]'), "excludeAll");
    expect(modal.querySelector('input[aria-label="限流时长（秒）"]')).toBeNull();
    expect(modal.textContent).toContain("完全排除（不进兜底）");
    expect(modal.textContent).toContain("不会自动到期");
    await act(async () => modalButtonByText("添加规则").click());
    await waitFor(() => !document.body.querySelector(".theme-modal"));
    // 供应商卡片默认展开，动作名和摘要直接可见，不再出现无意义的“排序权重/强度”。
    expect(container.textContent).toContain("OpenAI");
    expect(container.textContent).toContain("完全排除（不进兜底）");
    expect(container.textContent).not.toContain("排序权重");
    // 新增只改草稿，保存前不发送 PATCH。
    expect(fetchMock.mock.calls.some(([, options]) => options.method === "PATCH")).toBe(false);
  });

  it("AI 建议转为默认停用的规则草稿，保存前不写规则", async () => {
    // 准备一条带模型和原因的 AI 暂停建议。
    const data = baseData();
    data.runs = [{ id: "r1", type: "analysis", status: "completed", summary: "发现 429", suggestions: { items: [{ type: "pause_model", model: "p/a", reason: "连续限流", source: "ai", eventKey: "e1" }] } }];
    await renderPanel(data);
    await openTab("运行记录");
    // 展开摘要详情后点击转换。
    await act(async () => container.querySelector("details summary").click());
    await act(async () => buttonByText("转为规则草稿").click());
    await waitFor(() => container.textContent.includes("建议已加入规则草稿"));
    // 草稿映射为首选排除且未启用；切换到策略页检查编辑器中的草稿。
    const rule = data.runs[0].suggestions.items[0];
    expect(rule.model).toBe("p/a");
    await openTab("请求策略");
    // 供应商策略卡片默认展开，直接展开该规则的详细配置。
    await act(async () => container.querySelector('button[aria-label^="规则详情"]').click());
    // 语言包中 Disabled 的简体文案为“已禁用”。
    const enabledCheckbox = [...container.querySelectorAll('input[type="checkbox"]')].find((input) => input.parentElement?.textContent.trim() === "已禁用");
    expect(enabledCheckbox.checked).toBe(false);
    // 转换本身不发送 PATCH。
    expect(fetchMock.mock.calls.some(([, options]) => options.method === "PATCH")).toBe(false);
  });

  it("历史扫描展示生成原因，采纳后形成可编辑且默认停用的规则草稿", async () => {
    await renderPanel();
    await openTab("请求策略");
    // 构造与新 issues API 一致的返回结构（合并历史日志 + 实时限流）。
    const issuesPayload = {
      summary: "已读取 1 个供应商的问题（含实时限流状态）",
      generatedAt: new Date().toISOString(),
      providers: [{
        provider: "p",
        issues: [{
          source: "history",
          type: "history_signal",
          title: "近期限流较多",
          summary: "近期有 20 次限流，建议适度降权。",
          confidence: "high",
          metrics: { recentSignals: 20, rateLimits: 20, queues: 0 },
          lastSeen: new Date().toISOString(),
          defaultAction: "avoid",
          defaultWeight: 50,
          defaultPriority: 100,
        }],
      }],
    };
    fetchMock.mockImplementation(async (url, options = {}) => {
      if (url.endsWith("/issues") && options.method === "POST") return jsonResponse(issuesPayload);
      return jsonResponse(baseData());
    });
    await act(async () => buttonByText("生成策略建议").click());
    // Modal 用了 portal，内容渲染在 body 里，需要用 document.body 查询。
    await waitFor(() => document.body.textContent.includes("近期限流较多"));
    // 默认勾选了建议的 action（issuesPayload 里的 defaultAction 是 "avoid"），点击确认生成。
    await act(async () => buttonByText("确认生成策略").click());
    // 等待 Modal 关闭。
    await waitFor(() => !document.body.textContent.includes("确认生成策略"));
    // Card B 应该出现一个 p 供应商的策略卡片（默认展开）；展开规则详情后可编辑强度。
    await act(async () => container.querySelector('button[aria-label^="规则详情"]').click());
    const nameInput = container.querySelector('input[aria-label="规则名称 1"]');
    expect(nameInput?.value).toBeDefined();
    // 确认生成只修改草稿，不直接 PATCH 保存。
    expect(fetchMock.mock.calls.some(([, options]) => options.method === "PATCH")).toBe(false);
    // 用户可以直接调整强度（纯 provider 级没有 models 字段，但有 weight）。
    const weightInput = [...container.querySelectorAll('input[type="number"]')].find((input) => input.min === "0" && input.max === "100");
    expect(weightInput).toBeTruthy();
  });

  it("可达性探针不提供全量开关，勾选模型直接评估且禁用模型不可勾选", async () => {
    const data = baseData();
    data.models = [{ id: "p/a" }, { id: "p/off", disabled: true }];
    await renderPanel(data);
    await openTab("模型工具");
    // 禁用模型仍显示隐藏数量，但不会出现可勾选的复选框。
    expect(container.textContent).toContain("已隐藏 1 个禁用项");
    expect(checkboxByLabel("p/off")).toBeUndefined();
    fetchMock.mockImplementation(async (url, options = {}) => {
      if (url.endsWith("/evaluate")) return jsonResponse({ results: [{ id: "assessment-1" }], stoppedReason: "" });
      return jsonResponse(data);
    });
    // 探针列表按供应商分组后只显示供应商内模型名，按行 title 的完整 id 勾选 p/a。
    const modelCheckbox = container.querySelector('label[title="p/a"] input[type=checkbox]');
    expect(modelCheckbox).toBeTruthy();
    await act(async () => modelCheckbox.click());
    await act(async () => buttonByText("评估选中模型").click());
    await waitFor(() => Boolean(modalButtonByText("评估选中模型")));
    await act(async () => modalButtonByText("评估选中模型").click());
    await waitFor(() => container.textContent.includes("评估完成: 实际探测 1 个，跳过 0 个，失败 0 个"));
    const request = fetchMock.mock.calls.find(([url]) => url.endsWith("/evaluate"));
    // 界面不再提供“全量评估”开关；请求只携带用户勾选的模型，并显式放宽 maxModels。
    expect(JSON.parse(request[1].body)).toMatchObject({ models: ["p/a"], maxModels: 1 });
    expect(JSON.parse(request[1].body).fullEvaluation).toBeUndefined();
    expect(checkboxByLabel("全量评估每个供应商")).toBeUndefined();
    expect(buttonByText("全量评估选中模型")).toBeUndefined();
  });

  it("所有面板默认展开，标题栏可折叠并保留一行摘要", async () => {
    await renderPanel();
    await openTab("模型工具");
    // 默认全部展开：每张卡片至少有一个 aria-expanded=true 的标题控件。
    const toggles = [...container.querySelectorAll("section [aria-expanded]")];
    expect(toggles.length).toBeGreaterThan(0);
    expect(toggles.every((element) => element.getAttribute("aria-expanded") === "true")).toBe(true);
    // 找到“可达性探针”卡片并点击标题栏。
    const probeSection = [...container.querySelectorAll("section")].find((section) => section.querySelector("h2")?.textContent === "可达性探针");
    await act(async () => probeSection.querySelector('[role="button"][aria-expanded="true"]').click());
    // 折叠后 aria-expanded=false，内容区 hidden，标题与摘要仍在。
    await waitFor(() => probeSection.querySelector('[role="button"][aria-expanded="false"]'));
    expect(probeSection.querySelector('[role="region"]').hidden).toBe(true);
    expect(probeSection.textContent).toContain("可达性探针");
    expect(probeSection.textContent).toContain("个可用模型");
  });

  it("禁用模型后立即从探针列表隐藏，分组计数排除禁用项", async () => {
    const data = baseData();
    data.models = [{ id: "p/a" }, { id: "p/b" }];
    await renderPanel(data);
    await openTab("模型工具");
    // 默认只显示启用模型，两行都在。
    expect(container.querySelector('label[title="p/b"]')).toBeTruthy();
    fetchMock.mockImplementation(async (url, options = {}) => {
      if (url.includes("/api/models/disabled") && options.method === "POST") return jsonResponse({ success: true });
      return jsonResponse(data);
    });
    // 点击 p/b 行内的禁用按钮，不等待整页刷新。
    const row = container.querySelector('label[title="p/b"]');
    await act(async () => {
      [...row.querySelectorAll("button")].find((button) => button.textContent.trim() === "禁用").click();
    });
    // 立即隐藏，并出现隐藏数量提示。
    await waitFor(() => !container.querySelector('label[title="p/b"]'));
    expect(container.textContent).toContain("已隐藏 1 个禁用项");
    // 打开“显示已禁用模型”后才出现，并带已禁用标记；分组计数为 启用/总数。
    await act(async () => buttonByText("显示已禁用模型").click());
    await waitFor(() => Boolean(container.querySelector('label[title="已手动禁用或当前不可路由，无法发起探针"]')));
    expect(container.querySelector('label[title="已手动禁用或当前不可路由，无法发起探针"]').textContent).toContain("已禁用");
    expect(container.textContent).toContain("1/2");
  });

  it("全部探测启动服务端任务、跳过已评估模型并在列表行实时标记", async () => {
    const data = baseData();
    // p/a 24 小时内已有明确结论，p/b 尚未评估。
    data.models = [{ id: "p/a", provider: "p" }, { id: "p/b", provider: "p" }];
    data.assessments = [{ model: "p/a", capability: "text", status: "pass", latencyMs: 12, assessedAt: new Date().toISOString() }];
    await renderPanel(data);
    await openTab("模型工具");
    // 跳过选项默认勾选。
    const skip = checkboxByLabel("跳过已评估可达性");
    expect(skip?.checked).toBe(true);
    // 服务端任务运行中：返回当前模型 p/b，便于断言列表行实时标记。
    fetchMock.mockImplementation(async (url) => {
      if (url.endsWith("/evaluate")) {
        return jsonResponse({
          runId: "task-1",
          total: 1,
          status: "running",
          run: { id: "task-1", status: "running", stats: { mode: "all", total: 1, done: 0, pending: ["p/b"] } },
        }, true, 202);
      }
      if (url.includes("/api/optimizer/runs/task-1")) {
        return jsonResponse({ run: { id: "task-1", status: "running", startedAt: new Date().toISOString(), stats: { mode: "all", total: 1, done: 0, currentModel: "p/b", pending: ["p/b"] } } });
      }
      return jsonResponse(data);
    });
    await act(async () => buttonByText("全部探测").click());
    await waitFor(() => Boolean(modalButtonByText("全部探测")));
    // 确认框说明本次会跳过已评估的模型。
    expect(document.body.textContent).toContain("跳过 1 个已评估");
    await act(async () => modalButtonByText("全部探测").click());
    // 只提交未评估的 p/b，且请求走 background 任务模式。
    await waitFor(() => fetchMock.mock.calls.some(([url]) => url.endsWith("/evaluate")));
    const evaluateCall = fetchMock.mock.calls.find(([url]) => url.endsWith("/evaluate"));
    expect(JSON.parse(evaluateCall[1].body)).toMatchObject({ models: ["p/b"], background: true });
    // 轮询得到服务端 currentModel 后，列表行出现正在评估标记。
    await waitFor(() => container.textContent.includes("正在评估"));
  });

  it("评分徽标按三档显示颜色与文字标记，图例覆盖低分和无评分", async () => {
    const data = baseData();
    data.models = [{ id: "p/a" }, { id: "p/b" }, { id: "p/c" }, { id: "p/d" }];
    // 手动评分直接覆盖三档与低于 60 的展示。
    data.settings = { ...data.settings, modelScores: { "p/a": { composite: 85 }, "p/b": { composite: 75 }, "p/c": { composite: 65 }, "p/d": { composite: 55 } } };
    await renderPanel(data);
    await openTab("模型工具");
    // 图例说明档位含义与颜色。
    expect(container.textContent).toContain("评分档位");
    expect(container.textContent).toContain("高档 80–89");
    // 行内徽标带文字标记，不只靠颜色区分。
    const badges = [...container.querySelectorAll('button[title^="综合评分"]')].map((button) => button.textContent.trim());
    expect(badges).toEqual(expect.arrayContaining(["高85", "中75", "低65", "!55"]));
    // aria-label 包含档位，供读屏使用。
    expect(container.querySelector('button[title^="综合评分"][aria-label*="高档"]')).toBeTruthy();
  });

  it("探测批次失败在页面常驻错误条展示错误码、影响模型和重试入口", async () => {
    const data = baseData();
    data.models = [{ id: "p/a" }];
    await renderPanel(data);
    await openTab("模型工具");
    // 评估接口直接失败，模拟网络或上游异常。
    fetchMock.mockImplementation(async (url) => {
      if (url.endsWith("/evaluate")) throw new Error("network down");
      return jsonResponse(data);
    });
    await act(async () => buttonByText("全部探测").click());
    await waitFor(() => Boolean(modalButtonByText("全部探测")));
    await act(async () => modalButtonByText("全部探测").click());
    // 错误条常驻，包含错误码、原因和受影响模型，并提供重试。
    await waitFor(() => container.textContent.includes("evaluate_all_failed"));
    expect(container.textContent).toContain("network down");
    expect(container.textContent).toContain("影响的模型: p/a");
    expect(buttonByText("重试")).toBeTruthy();
    // 等待多轮刷新后错误仍然存在，不会自动消失。
    await flush();
    await flush();
    expect(container.textContent).toContain("evaluate_all_failed");
  });

  it("点击评分打开编辑弹窗并把手动评分保存到优化器设置", async () => {
    const data = baseData();
    data.models = [{ id: "p/a" }];
    data.assessments = [{ model: "p/a", capability: "text", status: "pass", score: 88, assessedAt: new Date().toISOString() }];
    await renderPanel(data);
    await openTab("模型工具");
    // 评分徽标是可点击按钮。
    const badge = container.querySelector('button[title^="综合评分"]');
    expect(badge).toBeTruthy();
    await act(async () => badge.click());
    const input = document.querySelector('input[aria-label="综合评分"]');
    expect(input).toBeTruthy();
    // 修改综合分为 42。
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    await act(async () => {
      setter.call(input, "42");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => buttonByText("保存评分").click());
    await waitFor(() => fetchMock.mock.calls.some(([, options]) => options.method === "PATCH"));
    const patch = fetchMock.mock.calls.find(([, options]) => options.method === "PATCH");
    expect(JSON.parse(patch[1].body).autoOptimizer.modelScores["p/a"].composite).toBe(42);
  });

  it("可达性结果以多列卡片直接显示模型、状态和延迟", async () => {
    const data = baseData();
    data.assessments = [
      { model: "p/a", capability: "text", status: "pass", latencyMs: 123, updatedAt: "2026-12-15T00:00:00.000Z" },
      { model: "p/b", capability: "text", status: "fail", latencyMs: 456, updatedAt: "2026-12-15T00:00:00.000Z" },
    ];
    await renderPanel(data);
    await openTab("模型工具");
    // 结果按供应商分组，行内展示供应商内模型名、状态和延迟。
    expect(container.textContent).toContain("p");
    expect(container.textContent).toContain("a");
    expect(container.textContent).toContain("123");
    expect(container.textContent).toContain("b");
    expect(container.textContent).toContain("456");
    const grid = container.querySelector(".grid.grid-cols-1.sm\\:grid-cols-2.lg\\:grid-cols-3");
    expect(grid).toBeTruthy();
    // 探针列表每个模型只显示一个综合评分徽标，不显示图片/音频徽标。
    expect(container.querySelectorAll('button[title="综合评分；点击可编辑综合、图片、音频评分"]').length).toBe(2);
    expect(grid.children.length).toBe(2);
  });

  it("生成预览后可创建组合，创建请求沿用预览名称和能力", async () => {
    const data = baseData();
    data.settings.comboNames = ["main"];
    data.combos = [{ id: "c1", name: "main", models: ["p/a"] }];
    await renderPanel(data);
    await openTab("模型工具");
    const preview = { name: "optimizer-main", models: ["p/a"], reasons: [{ model: "p/a", evidenceSources: ["catalog"] }] };
    fetchMock.mockImplementation(async (url, options = {}) => {
      if (options.method === "POST" && JSON.parse(options.body).mode !== "create") return jsonResponse({ preview });
      if (options.method === "POST") return jsonResponse({ combo: { id: "c1", name: "optimizer-main" } });
      return jsonResponse(baseData());
    });
    await act(async () => buttonByText("高级档（80+）").click());
    await waitFor(() => container.textContent.includes("1 个入选模型"));
    await act(async () => buttonByText("创建为新组合").click());
    await waitFor(() => container.textContent.includes("已创建组合 optimizer-main"));
    const create = fetchMock.mock.calls.find(([, options]) => options.method === "POST" && JSON.parse(options.body).mode === "create");
    expect(JSON.parse(create[1].body)).toMatchObject({ name: "optimizer-main", targetCapability: "text", selectedModels: ["p/a"], extraMembers: "2", scoreTier: "advanced" });
  });

  it("生成预览按供应商分组、多列展示且没有内部滚动条", async () => {
    const data = baseData();
    data.settings.comboNames = ["main"];
    data.combos = [{ id: "c1", name: "main", models: ["p/a"] }];
    await renderPanel(data);
    await openTab("模型工具");
    const preview = {
      name: "optimizer-main",
      models: ["p/a", "q/b"],
      reasons: [
        { model: "p/a", provider: "p", leafName: "a", score: 85, selected: true, selectionReason: "供应商代表" },
        { model: "q/b", provider: "q", leafName: "b", score: 82, selected: true, selectionReason: "额外备用" },
      ],
    };
    fetchMock.mockImplementation(async (url, options = {}) => (options.method === "POST" ? jsonResponse({ preview }) : jsonResponse(data)));
    await act(async () => buttonByText("高级档（80+）").click());
    await waitFor(() => container.textContent.includes("2 个入选模型"));
    // 每个供应商一个分组标题和独立多列网格（可达性探针也会渲染同款网格，这里只看预览卡片）。
    const grids = [...container.querySelectorAll(".grid.grid-cols-1.sm\\:grid-cols-2.lg\\:grid-cols-3.xl\\:grid-cols-4")]
      .filter((grid) => grid.textContent.includes("供应商代表") || grid.textContent.includes("额外备用"));
    expect(grids.length).toBe(2);
    expect(container.textContent).toContain("供应商代表");
    expect(container.textContent).toContain("额外备用");
    // 不再使用固定高度内部滚动条，结果随页面滚动。
    expect(container.querySelector(".max-h-72")).toBeNull();
  });

  it("更新目标下拉只列文本/通用组合，媒体组合保留展示但不参与更新", async () => {
    const data = baseData();
    data.combos = [
      // 通用组合：无 kind，成员供应商 p 无注册表条目，按通用处理。
      { id: "c1", name: "main", kind: null, models: ["p/a"] },
      // 显式 image kind 的媒体组合。
      { id: "c2", name: "images", kind: "image", models: ["openai/gpt-image-1"] },
      // 无 kind，但成员供应商只有 music 能力。
      { id: "c3", name: "music", kind: null, models: ["acemusic/song"] },
    ];
    await renderPanel(data);
    await openTab("模型工具");
    const targetSelect = [...container.querySelectorAll("select")].find((select) => [...select.options].some((option) => option.value === "update"));
    await setSelectValue(targetSelect, "update");
    const comboTargetSelect = [...container.querySelectorAll("select")].find((select) => [...select.options].some((option) => option.value === "c1"));
    // 目标下拉只有空选项和通用组合，媒体组合不出现在可选项里。
    expect([...comboTargetSelect.options].map((option) => option.value)).toEqual(["", "c1"]);
    // 分类口径：显式 kind 优先；没有标记时按成员供应商主能力判断；未知供应商按通用处理。
    expect(isTextCombo({ kind: "image", models: ["p/a"] })).toBe(false);
    expect(isTextCombo({ kind: "video", models: ["acemusic/song"] })).toBe(false);
    expect(isTextCombo({ kind: null, models: ["acemusic/song"] })).toBe(false);
    expect(isTextCombo({ kind: null, models: ["openai/gpt-image-1"] })).toBe(true);
    expect(isTextCombo({ kind: null, models: ["p/a"] })).toBe(true);
    expect(isTextCombo({ kind: "llm", models: ["p/a"] })).toBe(true);
  });

  it("选择更新现有组合时覆盖其成员并携带版本号", async () => {
    const data = baseData();
    data.settings.comboNames = ["main"];
    data.combos = [{ id: "c1", name: "main", models: ["p/old"], updatedAt: "2026-12-15T00:00:00.000Z" }];
    await renderPanel(data);
    await openTab("模型工具");
    const preview = { name: "optimizer-main", models: ["p/new"], reasons: [] };
    fetchMock.mockImplementation(async (url, options = {}) => {
      if (options.method === "POST" && JSON.parse(options.body).mode === "update") return jsonResponse({ combo: { id: "c1", name: "main" } });
      if (options.method === "POST") return jsonResponse({ preview });
      return jsonResponse(data);
    });
    // 把生成目标切换为“更新现有组合”。
    const targetSelect = [...container.querySelectorAll("select")].find((select) => [...select.options].some((option) => option.value === "update"));
    await act(async () => {
      targetSelect.value = "update";
      targetSelect.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    // 选择目标组合 c1。
    await waitFor(() => [...container.querySelectorAll("select")].some((select) => [...select.options].some((option) => option.value === "c1")));
    const comboTargetSelect = [...container.querySelectorAll("select")].find((select) => [...select.options].some((option) => option.value === "c1"));
    await act(async () => {
      comboTargetSelect.value = "c1";
      comboTargetSelect.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    await waitFor(() => container.textContent.includes("将更新"));
    await act(async () => buttonByText("高级档（80+）").click());
    await waitFor(() => container.textContent.includes("更新组合 main"));
    await act(async () => buttonByText("更新组合 main").click());
    await waitFor(() => container.textContent.includes("组合已更新"));
    const update = fetchMock.mock.calls.find(([, options]) => options.method === "POST" && JSON.parse(options.body).mode === "update");
    expect(JSON.parse(update[1].body)).toMatchObject({
      comboId: "c1",
      expectedUpdatedAt: "2026-12-15T00:00:00.000Z",
      confirmUpdate: true,
      overwrite: true,
      selectedModels: ["p/new"],
      scoreTier: "advanced",
    });
  });

  it("提前恢复动作发送 release，成功后重新加载并提示", async () => {
    // 准备一个活动暂停动作。
    const data = baseData();
    data.actions = [{ id: "a1", status: "active", type: "pause_model", model: "p/a", comboName: "main" }];
    // 渲染含活动动作的面板。
    await renderPanel(data);
    await openTab("运行记录");
    // 模拟恢复成功和随后的聚合刷新。
    fetchMock.mockImplementation(async (url, options = {}) => {
      if (options.method === "PATCH") return jsonResponse({ action: { ...data.actions[0], status: "completed" } });
      return jsonResponse(data);
    });
    // 点击提前恢复。
    await act(async () => buttonByText("提前恢复").click());
    // 等待成功提示。
    await waitFor(() => container.textContent.includes("已提前恢复，仅影响后续请求"));
    // 找到恢复请求并核对模式。
    const release = fetchMock.mock.calls.find(([, options]) => options.method === "PATCH");
    expect(JSON.parse(release[1].body).mode).toBe("release");
    // 提前恢复不是危险删除，不应弹出确认框。
    expect(window.confirm).not.toHaveBeenCalled();
  });

  it("删除单条摘要调用对应 URL，清空全部需确认并调用集合接口", async () => {
    const data = baseData();
    data.runs = [{ id: "run/1", type: "analysis", status: "completed", summary: "已有摘要" }];
    await renderPanel(data);
    await openTab("运行记录");
    fetchMock.mockImplementation(async (url, options = {}) => {
      if (options.method === "DELETE") return jsonResponse({});
      return jsonResponse(data);
    });
    await act(async () => container.querySelector('button[aria-label="删除运行摘要"]').click());
    await waitFor(() => Boolean(modalButtonByText("删除摘要")));
    await act(async () => modalButtonByText("删除摘要").click());
    await waitFor(() => fetchMock.mock.calls.some(([url, options]) => options.method === "DELETE" && url.includes("run%2F1")));
    // 取消清空：不产生第二个 DELETE。
    await act(async () => buttonByText("清空摘要").click());
    await waitFor(() => Boolean(modalButtonByText("取消")));
    await act(async () => modalButtonByText("取消").click());
    expect(fetchMock.mock.calls.filter(([, options]) => options.method === "DELETE")).toHaveLength(1);
    // 确认清空：调用集合接口。
    await act(async () => buttonByText("清空摘要").click());
    await waitFor(() => Boolean(modalButtonByText("清空摘要")));
    await act(async () => modalButtonByText("清空摘要").click());
    await waitFor(() => fetchMock.mock.calls.some(([url, options]) => options.method === "DELETE" && url.endsWith("/api/optimizer/runs")));
  });

  it("后台刷新不覆盖尚未保存的设置草稿", async () => {
    await renderPanel();
    // 关闭组合优化，形成与服务端基线不同的草稿。
    await act(async () => checkboxByLabel("优化组合候选").click());
    expect(checkboxByLabel("优化组合候选").checked).toBe(false);
    // 模拟其他标签页操作触发的状态刷新，服务端仍返回旧设置。
    await openTab("运行记录");
    await act(async () => buttonByText("立即分析").click());
    await waitFor(() => Boolean(modalButtonByText("立即分析")));
    await act(async () => modalButtonByText("立即分析").click());
    await waitFor(() => fetchMock.mock.calls.filter(([, options]) => !options.method).length >= 2);
    await openTab("基础设置");
    expect(checkboxByLabel("优化组合候选").checked).toBe(false);
    expect(container.textContent).toContain("有未保存的设置更改");
  });

  it("按分数生成固定综合维度，目标能力固定综合文本", async () => {
    const data = baseData();
    data.settings.comboNames = ["main"];
    data.combos = [{ id: "c1", name: "main", models: ["p/a"] }];
    await renderPanel(data);
    await openTab("模型工具");
    // 分数维度只保留综合，不再出现图片/音频分段按钮。
    const scoreField = container.querySelector('[aria-label="分数维度"]');
    expect(scoreField).toBeTruthy();
    expect(scoreField.textContent).toBe("综合");
    expect(scoreField.querySelectorAll("button")).toHaveLength(0);
    fetchMock.mockImplementation(async (url, options = {}) => {
      if (options.method === "POST") return jsonResponse({ preview: { name: "optimizer-main", models: ["p/a"], reasons: [] } });
      return jsonResponse(data);
    });
    await act(async () => buttonByText("高级档（80+）").click());
    const previewRequest = fetchMock.mock.calls.find(([, options]) => options.method === "POST");
    // 目标能力固定 text，分数维度固定 composite，档位随按钮提交。
    expect(JSON.parse(previewRequest[1].body)).toMatchObject({ targetCapability: "text", scoreDimension: "composite", scoreTier: "advanced" });
  });

  it("规则卡片展示观察语义与路由命中证据", async () => {
    const data = baseData();
    data.settings.rules = [{ id: "r1", name: "观察 · p", action: "observe", provider: "p", enabled: true, weight: 20, priority: 100, capabilities: [] }];
    data.runtime = { ruleHits: [{ id: "r1", name: "观察 · p", action: "observe", count: 5, lastHitAt: new Date().toISOString(), models: ["p/a"] }] };
    await renderPanel(data);
    await openTab("请求策略");
    // 供应商策略卡片默认展开，规则命中证据直接可见。
    expect(container.textContent).toContain("仅观察只记录命中，不改变候选顺序");
    expect(container.textContent).toContain("路由命中： 5");
    expect(container.textContent).toContain("p/a");
  });

  it("供应商策略卡片默认展开，手动收起后保存刷新不会被重置", async () => {
    const data = baseData();
    data.settings.rules = [{ id: "r1", name: "观察 · p", action: "observe", provider: "p", enabled: true, weight: 20, priority: 100, capabilities: [] }];
    await renderPanel(data);
    await openTab("请求策略");
    // 默认展开：规则详情入口直接可见，卡片提供收起操作。
    expect(container.querySelector('button[aria-label^="规则详情"]')).toBeTruthy();
    expect(container.textContent).toContain("收起详情");
    // 先制造一次未保存变更，让底部保存条出现。
    const enabledCheckbox = [...container.querySelectorAll('input[type="checkbox"]')].find((input) => input.parentElement?.textContent.trim() === "已启用");
    await act(async () => enabledCheckbox.click());
    // 手动收起后只显示摘要。
    await act(async () => buttonByText("收起详情").click());
    expect(container.querySelector('button[aria-label^="规则详情"]')).toBeNull();
    expect(container.textContent).toContain("展开详情");
    // 保存触发 PATCH + 重新 GET，收起状态不能被数据刷新重置。
    fetchMock.mockImplementation(async (url, options = {}) => {
      if (options.method === "PATCH") return jsonResponse({ settings: data.settings });
      return jsonResponse(data);
    });
    await act(async () => buttonByText("保存设置").click());
    await waitFor(() => fetchMock.mock.calls.some(([, options]) => options.method === "PATCH"));
    await waitFor(() => fetchMock.mock.calls.filter(([, options]) => !options.method || options.method === "GET").length > 1);
    expect(container.textContent).toContain("展开详情");
    expect(container.querySelector('button[aria-label^="规则详情"]')).toBeNull();
  });

  it("模型工具的分组标题使用供应商友好显示名，不再显示 id", async () => {
    const data = baseData();
    data.models = [{ id: "openai/gpt-4o" }];
    await renderPanel(data);
    await openTab("模型工具");
    // 可达性探针按供应商分组，标题使用注册表 display.name。
    const group = container.querySelector('[data-provider-group="openai"]');
    expect(group).toBeTruthy();
    expect(group.firstElementChild.textContent).toContain("OpenAI");
    expect(group.firstElementChild.textContent).not.toContain("openai");
  });

  it("没有分析锁时将遗留 running 摘要标为可能中断", async () => {
    const data = baseData();
    data.runtime = { analysisRunning: false };
    data.runs = [
      { id: "r1", type: "analysis", status: "running", startedAt: "2026-12-13T03:46:24.000Z" },
      { id: "r2", type: "analysis", status: "running", startedAt: "2026-12-13T03:46:24.000Z" },
    ];
    await renderPanel(data);
    await openTab("运行记录");
    expect(container.textContent).toContain("可能已中断");
    expect(container.textContent).toContain("当前进程没有正在执行的分析任务");
    expect(buttonByText("立即分析").disabled).toBe(false);
  });

  it("按供应商三态全选只作用于当前分组，再点取消全选", async () => {
    const data = baseData();
    data.models = [
      { id: "p/a", provider: "p" },
      { id: "p/b", provider: "p" },
      { id: "q/c", provider: "q" },
    ];
    const picker = await openModelPicker(data);
    const group = picker.querySelector('[data-provider-group="p"]');
    const headerBox = group.querySelector('input[data-provider-select="p"]');
    // 初始未选。
    expect(headerBox.checked).toBe(false);
    expect(headerBox.indeterminate).toBe(false);
    // 全选只勾选 p 组，q 组保持未选。
    await act(async () => headerBox.click());
    expect(headerBox.checked).toBe(true);
    expect([...group.querySelectorAll("label input[type=checkbox]")].every((input) => input.checked)).toBe(true);
    expect(picker.querySelector('[data-provider-group="q"] input[data-provider-select="q"]').checked).toBe(false);
    expect(container.textContent).toContain("已选 2 / 3 个可用模型");
    // 再点一次取消该组全选。
    await act(async () => headerBox.click());
    expect(headerBox.checked).toBe(false);
    expect([...group.querySelectorAll("label input[type=checkbox]")].some((input) => input.checked)).toBe(false);
  });

  it("部分选中时分组头显示半选", async () => {
    const data = baseData();
    data.models = [
      { id: "p/a", provider: "p" },
      { id: "p/b", provider: "p" },
    ];
    const picker = await openModelPicker(data);
    const group = picker.querySelector('[data-provider-group="p"]');
    const headerBox = group.querySelector('input[data-provider-select="p"]');
    const cardA = [...group.querySelectorAll("label")].find((label) => label.textContent.includes("p/a"));
    await act(async () => cardA.querySelector("input[type=checkbox]").click());
    expect(headerBox.checked).toBe(false);
    expect(headerBox.indeterminate).toBe(true);
    expect(container.textContent).toContain("已选 1 / 2 个可用模型");
  });

  it("禁用模型不参与供应商全选", async () => {
    const data = baseData();
    data.models = [
      { id: "p/a", provider: "p" },
      { id: "p/off", provider: "p", disabled: true },
    ];
    const picker = await openModelPicker(data);
    const group = picker.querySelector('[data-provider-group="p"]');
    // 禁用模型不进入可选列表，只保留隐藏数量提示。
    expect(group.textContent).not.toContain("p/off");
    expect(container.textContent).toContain("隐藏 1 个禁用项");
    await act(async () => group.querySelector('input[data-provider-select="p"]').click());
    expect(container.textContent).toContain("已选 1 / 1 个可用模型");
    expect(container.textContent).not.toContain("已选 2");
  });

  it("可达性探针的供应商标题支持三态全选，并显示已选 n/m", async () => {
    const data = baseData();
    data.models = [
      { id: "p/a", provider: "p" },
      { id: "p/b", provider: "p" },
      { id: "p/off", provider: "p", disabled: true },
      { id: "q/c", provider: "q" },
    ];
    await renderPanel(data);
    await openTab("模型工具");
    const pGroup = container.querySelector('[data-provider-group="p"]');
    const qGroup = container.querySelector('[data-provider-group="q"]');
    const headerBox = pGroup.querySelector('input[data-provider-select="p"]');
    const qHeaderBox = qGroup.querySelector('input[data-provider-select="q"]');
    // 初始未选；计数和全选只统计可选的启用模型，禁用模型不参与。
    expect(headerBox.checked).toBe(false);
    expect(headerBox.indeterminate).toBe(false);
    expect(pGroup.firstElementChild.textContent).toContain("已选 0/2");
    await act(async () => headerBox.click());
    // 全选只作用于 p 组，q 组保持未选。
    expect(headerBox.checked).toBe(true);
    expect([...pGroup.querySelectorAll("label input[type=checkbox]")].every((input) => input.checked)).toBe(true);
    expect(qHeaderBox.checked).toBe(false);
    expect(pGroup.firstElementChild.textContent).toContain("已选 2/2");
    // 取消其中一个模型后分组头显示半选。
    await act(async () => pGroup.querySelector('label[title="p/b"] input[type=checkbox]').click());
    expect(headerBox.checked).toBe(false);
    expect(headerBox.indeterminate).toBe(true);
    expect(pGroup.firstElementChild.textContent).toContain("已选 1/2");
    // 再次点击补满该组。
    await act(async () => headerBox.click());
    expect(headerBox.checked).toBe(true);
    expect(headerBox.indeterminate).toBe(false);
    expect(pGroup.firstElementChild.textContent).toContain("已选 2/2");
  });

  it("候选排序值输入框默认显示评估分或 60，手改后预览与创建按该值降序", async () => {
    const data = baseData();
    data.settings.comboNames = ["main"];
    data.combos = [{ id: "c1", name: "main", models: ["p/a", "p/b"] }];
    const preview = {
      name: "optimizer-main",
      models: ["p/a", "p/b"],
      reasons: [
        { model: "p/a", provider: "p", leafName: "a", score: 85, selected: true, selectionReason: "供应商代表" },
        { model: "p/b", provider: "p", leafName: "b", score: null, selected: true, selectionReason: "额外备用" },
      ],
    };
    await renderPanel(data);
    // renderPanel 会先重置 fetch 实现，必须在其后覆盖，才能让生成预览拿到上面的响应。
    fetchMock.mockImplementation(async (url, options = {}) => {
      if (options.method === "POST" && JSON.parse(options.body).mode === "create") return jsonResponse({ combo: { id: "c1", name: "optimizer-main" } });
      if (options.method === "POST") return jsonResponse({ preview });
      return jsonResponse(data);
    });
    await openTab("模型工具");
    await act(async () => buttonByText("高级档（80+）").click());
    await waitFor(() => Boolean(container.querySelector("[data-preview-list]")));
    const list = container.querySelector("[data-preview-list]");
    const sortInputs = () => [...list.querySelectorAll('input[aria-label="排序值"]')];
    const visibleOrder = () => sortInputs().map((input) => input.closest(".rounded-lg").querySelector("span[title]")?.getAttribute("title"));
    // 输入框显示排序值（= 100 - 能力分，小=优先）：p/a(85分)→15，p/b(无分默认60分)→40。
    expect(sortInputs().map((input) => input.value)).toEqual(["15", "40"]);
    // 默认 asc 方向：小的排前 → 15(p/a) < 40(p/b) → p/a 在前。
    expect(visibleOrder()).toEqual(["p/a", "p/b"]);
    // 手动把 p/b 排序值改小到 5（比 p/a 的 15 还小 → 排到最前）。
    await setInputValue(sortInputs()[1], "5");
    expect(visibleOrder()).toEqual(["p/b", "p/a"]);
    // 创建请求沿用同一份排序值和顺序。
    await act(async () => buttonByText("创建为新组合").click());
    await waitFor(() => fetchMock.mock.calls.some(([, options]) => options.method === "POST" && JSON.parse(options.body).mode === "create"));
    const create = fetchMock.mock.calls.find(([, options]) => options.method === "POST" && JSON.parse(options.body).mode === "create");
    const body = JSON.parse(create[1].body);
    expect(body.selectedModels).toEqual(["p/b", "p/a"]);
    expect(body.sortValues).toMatchObject({ "p/a": 15, "p/b": 5 });
  });

  it("供应商全选遵循每供应商上限并显示已选 N/上限", async () => {
    const data = baseData();
    data.models = [
      { id: "p/a", provider: "p" },
      { id: "p/b", provider: "p" },
      { id: "p/c", provider: "p" },
    ];
    const picker = await openModelPicker(data);
    const group = picker.querySelector('[data-provider-group="p"]');
    const headerBox = group.querySelector('input[data-provider-select="p"]');
    // 默认每供应商上限为 2：全选只补足到上限，第三项保持未选。
    await act(async () => headerBox.click());
    expect(headerBox.checked).toBe(false);
    expect(headerBox.indeterminate).toBe(true);
    expect(headerBox.parentElement.textContent).toContain("已选 2/2");
    const cardC = [...group.querySelectorAll("label")].find((label) => label.textContent.includes("p/c"));
    expect(cardC.querySelector("input[type=checkbox]").checked).toBe(false);
    expect(container.textContent).toContain("已选 2 / 3 个可用模型");
  });

  it("候选模型表为无评估分模型显示默认排序值 60，有评估分显示真实分", async () => {
    const data = baseData();
    data.models = [
      { id: "p/scored", provider: "p" },
      { id: "p/no-score", provider: "p" },
    ];
    data.assessments = [
      { model: "p/scored", capability: "text", score: 85, assessedAt: "2026-12-13T00:00:00.000Z" },
    ];
    const picker = await openModelPicker(data);
    const scored = [...picker.querySelectorAll("label")].find((label) => label.textContent.includes("p/scored"));
    const unscored = [...picker.querySelectorAll("label")].find((label) => label.textContent.includes("p/no-score"));
    // 有评估分时显示真实分。
    expect(scored.textContent).toContain("85");
    // 无评估分时显示默认排序值 60，而不是空值占位符。
    expect(unscored.textContent).toContain("60");
    expect(unscored.textContent).not.toContain("—");
  });

  it("搜索过滤后的供应商全选只作用于当前可见模型，清空搜索后状态正确", async () => {
    const data = baseData();
    data.models = [
      { id: "p/alpha", provider: "p" },
      { id: "p/beta", provider: "p" },
      { id: "p/gamma", provider: "p" },
    ];
    const picker = await openModelPicker(data);
    // 放宽上限，单独验证搜索范围。
    const capInput = [...container.querySelectorAll("label")].find((label) => label.textContent.includes("每供应商最多模型数"))?.querySelector('input[type="number"]');
    await setInputValue(capInput, "8");
    await setInputValue(picker.querySelector('input[type="search"]'), "alpha");
    const group = picker.querySelector('[data-provider-group="p"]');
    const headerBox = group.querySelector('input[data-provider-select="p"]');
    // 过滤后只有 alpha 可见，全选只勾选 alpha。
    await act(async () => headerBox.click());
    expect(container.textContent).toContain("已选 1 / 3 个可用模型");
    // 清空搜索后选择保留，分组头恢复为半选。
    await setInputValue(picker.querySelector('input[type="search"]'), "");
    expect(headerBox.checked).toBe(false);
    expect(headerBox.indeterminate).toBe(true);
    expect(headerBox.parentElement.textContent).toContain("已选 1/8");
    // 再次全选补齐剩余两个可见模型。
    await act(async () => headerBox.click());
    expect(headerBox.checked).toBe(true);
    expect(container.textContent).toContain("已选 3 / 3 个可用模型");
  });

  it("创建名单预览的分组全选遵循每供应商上限并提交最终名单", async () => {
    const data = baseData();
    data.settings.comboNames = ["main"];
    data.combos = [{ id: "c1", name: "main", models: ["p/a", "p/b", "p/c"] }];
    await renderPanel(data);
    await openTab("模型工具");
    const preview = {
      name: "optimizer-main",
      models: ["p/a"],
      reasons: [
        { model: "p/a", provider: "p", leafName: "a", score: 85, selected: true, selectionReason: "供应商代表" },
        { model: "p/b", provider: "p", leafName: "b", score: 84, selected: false, selectionReason: "达到上限" },
        { model: "p/c", provider: "p", leafName: "c", score: 83, selected: false, selectionReason: "达到上限" },
      ],
    };
    fetchMock.mockImplementation(async (url, options = {}) => {
      if (options.method === "POST" && JSON.parse(options.body).mode === "create") return jsonResponse({ combo: { id: "c1", name: "optimizer-main" } });
      if (options.method === "POST") return jsonResponse({ preview });
      return jsonResponse(data);
    });
    await act(async () => buttonByText("高级档（80+）").click());
    await waitFor(() => Boolean(container.querySelector("[data-preview-list]")));
    const list = container.querySelector("[data-preview-list]");
    const headerBox = list.querySelector('input[data-provider-select="p"]');
    // 预览已有 1 个入选、2 个未入选，分组头显示半选和 已选 1/2。
    expect(headerBox.indeterminate).toBe(true);
    expect(headerBox.parentElement.textContent).toContain("已选 1/2");
    await act(async () => headerBox.click());
    // 上限为 2：只补一个到上限，第三项保持未选。
    expect(headerBox.parentElement.textContent).toContain("已选 2/2");
    const cardC = list.querySelector('[title="p/c"]').closest(".rounded-lg");
    expect(cardC.querySelector("input[type=checkbox]").checked).toBe(false);
    // 创建时提交最终名单，不携带超出上限的模型。
    await act(async () => buttonByText("创建为新组合").click());
    await waitFor(() => fetchMock.mock.calls.some(([, options]) => options.method === "POST" && JSON.parse(options.body).mode === "create"));
    const create = fetchMock.mock.calls.find(([, options]) => options.method === "POST" && JSON.parse(options.body).mode === "create");
    expect(JSON.parse(create[1].body).selectedModels).toEqual(["p/a", "p/b"]);
  });

  it("全部探测启动服务端任务，请求不带 AbortSignal，卸载后服务端任务仍继续", async () => {
    const data = baseData();
    data.models = [{ id: "p/a", name: "a", provider: "p", disabled: false, notRoutable: false, skills: [] }];
    data.runtime = {};
    await renderPanel(data);
    await openTab("模型工具");
    let evaluateOptions = null;
    fetchMock.mockImplementation(async (url, options = {}) => {
      if (url.endsWith("/api/optimizer/evaluate") && options.method === "POST") {
        evaluateOptions = options;
        return jsonResponse({
          runId: "task-1",
          total: 1,
          status: "running",
          run: { id: "task-1", status: "running", stats: { mode: "all", total: 1, done: 0, pending: ["p/a"] } },
        }, true, 202);
      }
      if (url.includes("/api/optimizer/runs/task-1")) {
        return jsonResponse({ run: { id: "task-1", status: "running", startedAt: new Date().toISOString(), stats: { mode: "all", total: 1, done: 0, pending: ["p/a"] } } });
      }
      return jsonResponse(data);
    });
    await act(async () => buttonByText("全部探测").click());
    await waitFor(() => Boolean(modalButtonByText("全部探测")));
    await act(async () => modalButtonByText("全部探测").click());
    await waitFor(() => container.textContent.includes("评估任务已启动"));
    // 评估请求不能带 AbortController 的 signal，否则切页会真的打断服务端任务。
    expect(evaluateOptions?.signal).toBeUndefined();
    // 卸载组件模拟 SPA 切页：请求本身没有取消信号，服务端任务不会被中止。
    await act(async () => root.unmount());
    expect(evaluateOptions?.signal).toBeUndefined();
    // 卸载后重新挂一个空 root，交给 afterEach 统一清理。
    root = createRoot(document.createElement("div"));
  });

  it("刷新/返回页面时从运行记录恢复后台评估进度并轮询", async () => {
    const data = baseData();
    data.models = [{ id: "p/a", name: "a", provider: "p", disabled: false, notRoutable: false, skills: [] }];
    const activeRun = {
      id: "task-9",
      type: "evaluation",
      status: "running",
      startedAt: new Date().toISOString(),
      stats: { mode: "all", total: 10, done: 4, succeeded: 3, failed: 1, currentModel: "p/a", pending: ["p/b"], capabilities: ["text"] },
    };
    data.runtime = { evaluationRunning: true, evaluationRunId: "task-9" };
    data.runs = [activeRun];
    fetchMock.mockImplementation(async (url) => {
      if (url.includes("/api/optimizer/runs/task-9")) return jsonResponse({ run: activeRun });
      return jsonResponse(data);
    });
    await act(async () => root.render(React.createElement(React.Fragment, null, React.createElement(OptimizerClient), React.createElement(NotificationSink))));
    // 运行中的任务会自动切到模型工具页，直接等待探针卡片出现。
    await waitFor(() => container.textContent.includes("可达性探针"));
    // 进度来自服务端 run.stats，而非仅组件内存。
    await waitFor(() => container.textContent.includes("进度 4/10"));
    expect(container.textContent).toContain("当前模型：p/a");
    expect(container.textContent).toContain("失败 1");
    // 自动回到模型工具页并轮询运行记录。
    await waitFor(() => fetchMock.mock.calls.some(([url]) => String(url).includes("/api/optimizer/runs/task-9")));
  });

  it("中断的评估记录显示继续未完成入口", async () => {
    const data = baseData();
    data.runtime = {};
    data.runs = [{
      id: "task-old",
      type: "evaluation",
      status: "interrupted",
      startedAt: "2026-12-13T03:46:24.000Z",
      finishedAt: "2026-12-13T03:48:24.000Z",
      stats: { mode: "all", total: 5, done: 3, succeeded: 2, failed: 1, pending: ["p/b", "p/c"] },
    }];
    await renderPanel(data);
    await openTab("运行记录");
    expect(container.textContent).toContain("已中断");
    expect(container.textContent).toContain("继续未完成模型 (2)");
  });

  it("勾选超过单批上限时分批提交，不静默截断", () => {
    // 201 个模型超过同步单批 200 的上限，应拆成 200 + 1 两批。
    const models = Array.from({ length: 201 }, (_, index) => `p/m${index}`);
    const batches = splitEvaluationBatches(models);
    expect(batches.map((batch) => batch.length)).toEqual([200, 1]);
    expect(batches[0][0]).toBe("p/m0");
    expect(batches[1][0]).toBe("p/m200");
  });
});
