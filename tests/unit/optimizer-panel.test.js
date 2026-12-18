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
    settings: { enabled: false, applyToCombos: true, applyToAdapters: true, autoDisable: true, autoReorder: true, comboNames: [], rules: [] },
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

  it("勾选超过单批上限时分批提交，不静默截断", () => {
    // 201 个模型超过同步单批 200 的上限，应拆成 200 + 1 两批。
    const models = Array.from({ length: 201 }, (_, index) => `p/m${index}`);
    const batches = splitEvaluationBatches(models);
    expect(batches.map((batch) => batch.length)).toEqual([200, 1]);
    expect(batches[0][0]).toBe("p/m0");
    expect(batches[1][0]).toBe("p/m200");
  });
});
