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

  it("规则引擎页签使用分段控件与统一卡片，不再重复标题", async () => {
    await renderPanel();
    await openTab("规则引擎");
    await waitFor(() => container.textContent.includes("状态筛选"));
    // 子页签统一为分段控件，包含请求追踪与分析记录。
    expect(container.textContent).toContain("请求追踪");
    expect(container.textContent).toContain("分析记录");
    // 归档说明常驻在状态筛选旁。
    expect(container.textContent).toContain("归档 = 停用这条规则并撤销它对排序的影响");
    // 不再渲染内部重复的 h1 与副标题。
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    expect(container.textContent).not.toContain("实时规则匹配、手动历史分析和规则生命周期管理。");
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
    // 轮询 rate-limits 等 GET 不带 options；必须可选读取 method，避免把 GET 草稿当成 PATCH。
    const patch = fetchMock.mock.calls.find(([, options]) => options?.method === "PATCH");
    expect(patch).toBeTruthy();
    expect(patch[0]).toBe("/api/optimizer");
    expect(patch[1].headers["Content-Type"]).toBe("application/json");
    const body = JSON.parse(patch[1].body);
    expect(body.autoOptimizer.comboNames).toEqual([]);
    expect(body.autoOptimizer.applyToCombos).toBe(false);
    expect(body.comboRotation).toMatchObject({ comboStrategy: "fallback" });
  });

  it("基础设置直接展示组合轮换和历史分析，不再保留请求策略页签和手动新增入口", async () => {
    await renderPanel();
    // 默认页是基础设置；旧的请求策略页签已移除。
    const tabs = [...container.querySelectorAll('[role="tab"]')];
    expect(tabs.some((tab) => tab.getAttribute("aria-selected") === "true" && tab.textContent.includes("基础设置"))).toBe(true);
    expect(tabs.some((tab) => tab.textContent.includes("请求策略"))).toBe(false);
    // 基础设置先是组合轮换，随后直接嵌入历史分析；供应商范围使用多选按钮而非逗号文本框。
    const headings = [...container.querySelectorAll("h2")].map((heading) => heading.textContent);
    expect(headings[0]).toBe("组合轮换");
    expect(headings).toContain("历史分析");
    expect(container.textContent).toContain("全部供应商");
    expect(container.textContent).toContain("OpenAI · 2");
    expect(container.querySelector('input[placeholder="loomy, qoder-cn"]')).toBeNull();
    // 旧的供应商策略卡和手动新增入口不再渲染。
    expect(container.textContent).not.toContain("当前供应商策略");
    expect(buttonByText("新增手动规则")).toBeUndefined();
    expect(buttonByText("清空全部")).toBeUndefined();
  });

  it("AI 关闭提示链接跳到规则引擎，不会切到已移除的请求策略页", async () => {
    await renderPanel();
    const link = buttonByText("仍可前往配置手动请求策略");
    expect(link).toBeTruthy();
    await act(async () => link.click());
    await waitFor(() => container.textContent.includes("状态筛选"));
    const activeTopTab = [...container.querySelectorAll('[role="tab"]')].find((tab) => tab.getAttribute("aria-selected") === "true");
    expect(activeTopTab.textContent).toContain("规则引擎");
  });

  it("旧手动策略数据不再渲染旧策略卡和停用、删除入口", async () => {
    const data = baseData();
    data.settings.rules = [{ id: "r1", name: "视觉优先", action: "prefer", provider: "openai", enabled: true, weight: 20, priority: 100, capabilities: [] }];
    await renderPanel(data);
    // c00939c5 已移除旧版供应商策略卡；历史数据也不再显示只读名称、开关或删除按钮。
    expect(container.textContent).not.toContain("视觉优先");
    expect(container.textContent).not.toContain("当前供应商策略");
    expect(container.querySelector('input[aria-label="规则名称 1"]')).toBeNull();
    expect(buttonByText("新增手动规则")).toBeUndefined();
    expect(container.querySelector('button[aria-label^="删除规则"]')).toBeNull();
  });

  it("规则引擎列表展示观察规则与命中次数", async () => {
    await renderPanel();
    const rule = {
      ruleId: "r-observe",
      provider: "p",
      model: "p/a",
      category: "short_rate_limit",
      action: "observe",
      source: "manual",
      status: "active",
      enabled: true,
      hitCount: 5,
      falsePositiveCount: 0,
      createdAt: "2026-12-17T00:00:00.000Z",
      lastHitAt: "2026-12-17T00:01:00.000Z",
    };
    fetchMock.mockImplementation(async (url) => {
      if (String(url).startsWith("/api/optimizer/rules?")) {
        return jsonResponse({ rules: [rule], builtinRules: [], categories: [], counts: { active: 1 } });
      }
      return jsonResponse(baseData());
    });
    await openTab("规则引擎");
    await waitFor(() => [...container.querySelectorAll("tbody tr")].some((row) => row.textContent.includes("p/a")));
    const row = [...container.querySelectorAll("tbody tr")].find((item) => item.textContent.includes("p/a"));
    expect(row.textContent).toContain("观察");
    expect(row.textContent).toContain("5");
    expect(row.textContent).not.toContain("仅观察只记录命中，不改变候选顺序");
  });

  it("历史分析卡片默认展开，手动收起后保存刷新不会被重置", async () => {
    const data = baseData();
    await renderPanel(data);
    const historyCard = () => [...container.querySelectorAll("section")]
      .find((section) => section.querySelector("h2")?.textContent === "历史分析");
    const toggle = historyCard().querySelector('button[aria-expanded]');
    // 默认展开：历史分析的范围与供应商多选直接可见。
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(historyCard().querySelector('[role="region"]').hidden).toBe(false);
    expect(historyCard().textContent).toContain("分析范围");
    // 收起后仅标题和摘要可见，正文通过 hidden 保留草稿。
    await act(async () => toggle.click());
    expect(historyCard().querySelector('button[aria-expanded]').getAttribute("aria-expanded")).toBe("false");
    expect(historyCard().querySelector('[role="region"]').hidden).toBe(true);
    // 先制造一次未保存变更，让底部保存条出现。
    await act(async () => checkboxByLabel("优化组合候选").click());
    fetchMock.mockImplementation(async (url, options = {}) => {
      if (options.method === "PATCH") {
        const submitted = JSON.parse(options.body);
        return jsonResponse({ settings: submitted.autoOptimizer, comboRotation: submitted.comboRotation });
      }
      return jsonResponse(data);
    });
    await act(async () => buttonByText("保存设置").click());
    await waitFor(() => fetchMock.mock.calls.some(([url, options]) => url === "/api/optimizer" && options?.method === "PATCH"));
    await waitFor(() => fetchMock.mock.calls.filter(([url]) => url === "/api/optimizer").length >= 2);
    // 保存后的静默刷新不会重置当前卡片的收起状态。
    expect(historyCard().querySelector('button[aria-expanded]').getAttribute("aria-expanded")).toBe("false");
    expect(historyCard().querySelector('[role="region"]').hidden).toBe(true);
  });

  it("授权组合使用紧凑圆角标签，不再固定三列", async () => {
    const data = baseData();
    data.combos = [
      { id: "c1", name: "daily", models: ["p/a"], kind: "llm" },
      { id: "c2", name: "complex", models: ["p/b"], kind: "llm" },
    ];
    await renderPanel(data);
    const tag = [...container.querySelectorAll("label")].find((label) => label.textContent.includes("daily"));
    expect(tag).toBeTruthy();
    // 标签按内容自适应宽度，使用和分析候选链一致的圆角胶囊样式。
    expect(tag.className).toContain("rounded-full");
    expect(tag.className).not.toContain("grid");
    expect(tag.className).toContain("h-7");
  });

  it("分析模型下拉框与历史分析范围同宽，占位短且超长值省略", async () => {
    const data = baseData();
    data.settings.analysisModel = { model: "provider/very-long-model-id-that-needs-truncation" };
    await renderPanel(data);
    await waitFor(() => [...document.querySelectorAll("button")].some((button) => button.title === "provider/very-long-model-id-that-needs-truncation"));
    const trigger = [...document.querySelectorAll("button")].find((button) => button.title === "provider/very-long-model-id-that-needs-truncation");
    // 与“历史分析 → 分析范围”的 select 保持同宽区间、内边距和字号。
    expect(trigger.className).toContain("min-w-[12rem]");
    expect(trigger.className).toContain("max-w-[18rem]");
    expect(trigger.className).toContain("px-3");
    expect(trigger.className).toContain("text-sm");
    expect(trigger.getAttribute("aria-haspopup")).toBe("listbox");
    // 选中值超长时使用省略号，并用 title 提供完整值。
    expect(trigger.querySelector(".truncate")).toBeTruthy();
  });

  it("分析模型下拉框未选中时使用短占位文案", async () => {
    await renderPanel(baseData());
    await waitFor(() => Boolean(buttonByText("选择模型")));
    const trigger = buttonByText("选择模型");
    expect(trigger.title).toBe("选择模型");
    expect(trigger.className).toContain("max-w-[18rem]");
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
