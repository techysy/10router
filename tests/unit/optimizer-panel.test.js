// @vitest-environment jsdom
// 验证自动优化面板的真实事件、请求和反馈，所有网络均为内存模拟。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";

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
const OptimizerClient = (await import("@/app/(dashboard)/dashboard/optimizer/OptimizerClient.js")).default;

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
    window.confirm.mockReturnValueOnce(false);
    await act(async () => buttonByText("立即分析").click());
    expect(fetchMock.mock.calls.some(([, options]) => options.method === "POST")).toBe(false);
    window.confirm.mockReturnValueOnce(true);
    fetchMock.mockImplementation(async (url, options = {}) => {
      if (options.method === "POST") return jsonResponse({ run: { id: "r1" }, summary: "分析完成", actionResults: { applied: 0, results: [] } });
      return jsonResponse(baseData());
    });
    await act(async () => buttonByText("立即分析").click());
    await waitFor(() => container.textContent.includes("分析完成"));
    expect(fetchMock.mock.calls.some(([url, options]) => options.method === "POST" && url.endsWith("/analyze"))).toBe(true);
    expect(window.confirm).toHaveBeenCalled();
  });

  it("分析部分成功时显示失败数量、模型和原因代码", async () => {
    // 先渲染空面板。
    await renderPanel();
    await openTab("运行记录");
    // 确认分析操作。
    window.confirm.mockReturnValueOnce(true);
    // 模拟一个动作成功、另一个动作因未授权而失败。
    fetchMock.mockImplementation(async (url, options = {}) => {
      if (options.method === "POST") return jsonResponse({
        run: { id: "r1", summary: "发现限流" },
        actionResults: { applied: 1, results: [{ ok: true }, { ok: false, model: "p/blocked", error: "no_authorized_target" }] },
      });
      return jsonResponse(baseData());
    });
    // 点击立即分析。
    await act(async () => buttonByText("立即分析").click());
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
    // 点击撤销并确认。
    await act(async () => buttonByText("撤销").click());
    await waitFor(() => container.textContent.includes("策略状态已变化，请刷新"));
    // 运行时策略没有组合快照，不应出现旧的合并冲突流程。
    expect(container.textContent).not.toContain("撤销冲突，需要手动合并");
  });

  it("新增规则可编辑并随设置整体保存，删除后提交空数组", async () => {
    // 渲染空规则面板。
    await renderPanel();
    await openTab("请求策略");
    // 新增一条草稿规则。
    await act(async () => buttonByText("手动新增").click());
    // 找到规则名称输入并使用原生 setter 触发 React change。
    const nameInput = container.querySelector('input[aria-label="规则名称 1"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    await act(async () => {
      setter.call(nameInput, "视觉优先");
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // 取消第一条规则的默认启用状态。
    const enabledCheckbox = [...container.querySelectorAll('input[type="checkbox"]')].find((input) => input.parentElement?.textContent.trim() === "已启用");
    await act(async () => enabledCheckbox.click());
    // 展开高级设置，验证完整匹配字段可见。
    await act(async () => buttonByText("高级设置").click());
    expect(container.querySelector('input[placeholder="provider/model-a, provider/model-b"]')).toBeTruthy();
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
    expect(rules[0]).toMatchObject({ name: "视觉优先", enabled: false, action: "prefer", scope: "all" });
    // 删除当前唯一规则后再次保存，必须明确提交空数组。
    await act(async () => container.querySelector('button[aria-label^="删除规则"]').click());
    await act(async () => buttonByText("保存设置").click());
    const patches = fetchMock.mock.calls.filter(([, options]) => options.method === "PATCH");
    const latestRules = JSON.parse(patches.at(-1)[1].body).autoOptimizer.rules;
    expect(latestRules).toEqual([]);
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
    const enabledCheckbox = [...container.querySelectorAll('input[type="checkbox"]')].find((input) => input.parentElement?.textContent.trim() === "已停用");
    expect(enabledCheckbox.checked).toBe(false);
    // 转换本身不发送 PATCH。
    expect(fetchMock.mock.calls.some(([, options]) => options.method === "PATCH")).toBe(false);
  });

  it("历史扫描展示生成原因，采纳后形成可编辑且默认停用的规则草稿", async () => {
    await renderPanel();
    await openTab("请求策略");
    // 构造一条与真实接口结构一致的历史建议。
    const report = {
      summary: "扫描 3 天，发现 1 条建议",
      from: "2026-12-11",
      to: "2026-12-13",
      newestLogAt: "2026-12-13T12:00:00.000Z",
      recentWindowStart: "2026-12-12T12:00:00.000Z",
      noActionCount: 2,
      method: ["unknown 不参与降权"],
      recommendations: [{
        id: "history_1",
        model: "p/a",
        comboNames: ["main"],
        confidence: "high",
        title: "近期限流较多",
        summary: "近期有 20 次限流，建议适度降权。",
        metrics: { recentSignals: 20, rateLimits: 20, queues: 0, quotas: 0, serverErrors: 0 },
        defaultSelected: true,
        rule: {
          name: "降权 · p/a",
          enabled: false,
          action: "avoid",
          models: ["p/a"],
          capabilities: [],
          scope: "combo",
          comboNames: ["main"],
          weight: 50,
          priority: 100,
          source: "history",
          reason: "近期有 20 次限流，建议适度降权。",
          evidence: { summary: "近期有 20 次限流", method: "只使用明确错误类别", metrics: { rateLimits: 20 }, recent: { totalSignals: 20 } },
        },
      }],
    };
    fetchMock.mockImplementation(async (url, options = {}) => {
      if (url.endsWith("/history")) return jsonResponse(report);
      return jsonResponse(baseData());
    });
    await act(async () => buttonByText("生成策略建议").click());
    await waitFor(() => container.textContent.includes("近期限流较多"));
    expect(container.textContent).toContain("近期有 20 次限流");
    await act(async () => buttonByText("将选中建议加入规则草稿").click());
    await waitFor(() => container.querySelector('input[aria-label="规则名称 1"]')?.value === "降权 · p/a");
    expect(container.textContent).toContain("策略摘要");
    expect(container.textContent).toContain("查看完整统计与生成方法");
    const enabledCheckbox = [...container.querySelectorAll('input[type="checkbox"]')].find((input) => input.parentElement?.textContent.trim() === "已停用");
    expect(enabledCheckbox.checked).toBe(false);
    // 采纳只修改草稿，不直接保存或改变路由。
    expect(fetchMock.mock.calls.some(([, options]) => options.method === "PATCH")).toBe(false);
    // 用户可以直接调整强度。
    const weightInput = [...container.querySelectorAll('input[type="number"]')].find((input) => input.min === "0" && input.max === "100");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    await act(async () => {
      setter.call(weightInput, "35");
      weightInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(weightInput.value).toBe("35");
  });

  it("评估默认同名去重，全量开关发送 fullEvaluation，禁用模型不可勾选", async () => {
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
    await act(async () => checkboxByLabel("p/a").click());
    await act(async () => buttonByText("评估选中模型").click());
    await waitFor(() => container.textContent.includes("评估完成：1 项结果"));
    const request = fetchMock.mock.calls.find(([url]) => url.endsWith("/evaluate"));
    expect(JSON.parse(request[1].body)).toMatchObject({ models: ["p/a"], fullEvaluation: false });
    // 勾选全量后再次评估，请求必须显式携带 true。
    await act(async () => checkboxByLabel("全量评估每个供应商").click());
    await act(async () => buttonByText("全量评估选中模型").click());
    const requests = fetchMock.mock.calls.filter(([url]) => url.endsWith("/evaluate"));
    await waitFor(() => requests.length === 2);
    expect(JSON.parse(requests[1][1].body)).toMatchObject({ models: ["p/a"], fullEvaluation: true });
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
    await act(async () => buttonByText("生成预览").click());
    await waitFor(() => container.textContent.includes("1 个入选模型"));
    await act(async () => buttonByText("创建为新组合").click());
    await waitFor(() => container.textContent.includes("已创建组合 optimizer-main"));
    const create = fetchMock.mock.calls.find(([, options]) => options.method === "POST" && JSON.parse(options.body).mode === "create");
    expect(JSON.parse(create[1].body)).toMatchObject({ name: "optimizer-main", targetCapability: "text", selectedModels: ["p/a"], extraMembers: "2" });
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
    await waitFor(() => fetchMock.mock.calls.some(([url, options]) => options.method === "DELETE" && url.includes("run%2F1")));
    window.confirm.mockReturnValueOnce(false);
    await act(async () => buttonByText("清空摘要").click());
    expect(fetchMock.mock.calls.filter(([, options]) => options.method === "DELETE")).toHaveLength(1);
    window.confirm.mockReturnValueOnce(true);
    await act(async () => buttonByText("清空摘要").click());
    await waitFor(() => fetchMock.mock.calls.some(([url, options]) => options.method === "DELETE" && url.endsWith("/api/optimizer/runs")));
    expect(window.confirm).toHaveBeenCalledTimes(3);
  });

  it("后台刷新不覆盖尚未保存的设置草稿", async () => {
    await renderPanel();
    // 关闭组合优化，形成与服务端基线不同的草稿。
    await act(async () => checkboxByLabel("优化组合候选").click());
    expect(checkboxByLabel("优化组合候选").checked).toBe(false);
    // 模拟其他标签页操作触发的状态刷新，服务端仍返回旧设置。
    await openTab("运行记录");
    await act(async () => buttonByText("立即分析").click());
    await waitFor(() => fetchMock.mock.calls.filter(([, options]) => !options.method).length >= 2);
    await openTab("基础设置");
    expect(checkboxByLabel("优化组合候选").checked).toBe(false);
    expect(container.textContent).toContain("有未保存的设置更改");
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
});
