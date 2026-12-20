// @vitest-environment jsdom
// 验证模型工具独立模块的页签、屏蔽、适配器、组合生成和日志交互。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";

// 测试环境固定模拟 zh-CN：模型工具使用独立词典，公共词条回退 literals。
vi.mock("@/i18n/runtime", async () => {
  const modelToolsCN = (await import("../../public/i18n/model-tools/zh-CN.json")).default;
  const globalCN = (await import("../../public/i18n/literals/zh-CN.json")).default;
  return {
    translate: (text, namespace) => {
      if (typeof text !== "string" || !text.trim()) return text;
      if (namespace === "model-tools" && modelToolsCN[text.trim()]) return modelToolsCN[text.trim()];
      return globalCN[text.trim()] || text;
    },
    onLocaleChange: () => () => {},
  };
});

// 将通用按钮替换为原生按钮。
vi.mock("@/shared/components/Button", () => ({
  default: ({ children, loading, variant, size, icon, iconRight, fullWidth, ...props }) => React.createElement("button", { ...props, type: "button", disabled: props.disabled || loading }, children),
}));

// 导入真实面板组件。
const ModelToolsClient = (await import("@/app/(dashboard)/dashboard/model-tools/ModelToolsClient.js")).default;

const { useNotificationStore } = await import("@/store/notificationStore.js");

// 通知出口，模拟全局通知区域。
function NotificationSink() {
  const notifications = useNotificationStore((state) => state.notifications);
  return React.createElement("div", null, notifications.map((item) => React.createElement("div", { key: item.id }, item.message)));
}

// 构造模型工具所需的最小数据。
function baseData() {
  return {
    settings: {
      shieldedProviders: [],
      modelScores: {},
      comboNames: [],
      comboMaxModelsPerProvider: 2,
      comboMaxTotalModels: 16,
      probeConcurrency: 2,
      capacityAdapter: { vision: { models: [] }, audioInput: { models: [] } },
    },
    models: [
      { id: "p/a", provider: "p", leafName: "a", disabled: false, notRoutable: false, skills: [] },
      { id: "p/b", provider: "p", leafName: "b", disabled: false, notRoutable: false, skills: [] },
    ],
    combos: [],
    providers: [{ provider: "p", accounts: 1, name: "P" }],
    disabledModels: {},
    assessments: [],
    evaluationRuns: [],
    generationRuns: [],
    runtime: {},
  };
}

function jsonResponse(payload, ok = true, status = 200) {
  return { ok, status, json: async () => payload };
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (predicate()) return;
    await flush();
  }
  throw new Error("界面状态在等待后仍未满足条件");
}

function buttonByText(text) {
  return [...document.querySelectorAll("button")].find((button) => button.textContent.includes(text));
}

describe("model tools panel", () => {
  let container;
  let root;
  let fetchMock;
  let data;

  beforeEach(() => {
    global.IS_REACT_ACT_ENVIRONMENT = true;
    useNotificationStore.getState().clearAll();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    fetchMock = vi.fn();
    global.fetch = fetchMock;
    data = baseData();
    // 页签状态写在 URL 上，测试之间必须重置，避免串状态。
    window.history.replaceState(null, "", "/dashboard/model-tools");
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  // 渲染模型工具并等待首次加载完成。
  async function renderPanel(nextData = data) {
    data = nextData;
    fetchMock.mockImplementation(async (url, options = {}) => {
      if (url === "/api/model-tools" && options.method === "PATCH") {
        const body = JSON.parse(options.body);
        // 合并提交的设置，模拟服务端返回。
        const patch = body.autoOptimizer || {};
        const capacity = body.capacityAdapter;
        return jsonResponse({
          settings: {
            ...data.settings,
            ...patch,
            ...(capacity ? { capacityAdapter: { ...data.settings.capacityAdapter, ...capacity } } : {}),
          },
        });
      }
      if (url === "/api/model-tools") return jsonResponse(data);
      if (url === "/api/usage/quotas") return jsonResponse({ connections: [] });
      if (String(url).includes("/api/optimizer/assessments")) return jsonResponse({ assessments: [] });
      return jsonResponse(data);
    });
    await act(async () => root.render(React.createElement(React.Fragment, null, React.createElement(ModelToolsClient), React.createElement(NotificationSink))));
    await waitFor(() => container.querySelector("h1")?.textContent === "模型工具");
  }

  it("默认进入供应商与可达性，四个页签均可切换", async () => {
    await renderPanel();
    // 顶部四个页签。
    for (const label of ["供应商与可达性", "适配器默认模型", "按分数生成组合", "日志"]) {
      expect(buttonByText(label)).toBeTruthy();
    }
    // 供应商与可达性合并为单页：探针与屏蔽供应商同屏，且没有子页签。
    expect(container.textContent).toContain("可达性探针");
    expect(container.textContent).toContain("屏蔽供应商");
    // 繁忙标识位于卡片右侧，图例文案与实际位置一致。
    expect(container.textContent).toContain("每张卡片右侧显示圆点");
    expect(buttonByText("可达性测试")).toBeFalsy();
    expect([...container.querySelectorAll("button")].some((button) => button.textContent.includes("屏蔽供应商"))).toBe(false);
    // 适配器页签显示视觉/音频两个子页签。
    await act(async () => buttonByText("适配器默认模型").click());
    expect(buttonByText("视觉适配器")).toBeTruthy();
    expect(buttonByText("音频适配器")).toBeTruthy();
    // 日志页签显示两类日志。
    await act(async () => buttonByText("日志").click());
    expect(buttonByText("可达性测试日志")).toBeTruthy();
    expect(buttonByText("按分数生成组合日志")).toBeTruthy();
  });

  it("探针网格回到宽屏 4 列，间距与边框可辨", async () => {
    await renderPanel();
    const card = container.querySelector('[data-probe-model="p/a"]');
    const grid = card.parentElement;
    // 宽屏 4 列，卡片间距 12px。
    expect(grid.className).toContain("lg:grid-cols-4");
    expect(grid.className).toContain("gap-3");
    // 卡片内边距 12px，去掉上一版的 auto-fill 三列样式。
    expect(card.className).toContain("p-3");
    expect(card.className).toContain("rounded-xl");
    expect(card.className).toContain("border-border");
    expect(card.className).not.toContain("border-border/60");
    // 分组标题用 2px 底边，边界更明显。
    const groupHeader = container.querySelector('[data-provider-group="p"] > div');
    expect(groupHeader.className).toContain("border-b-2");
  });

  it("卡片两层：名称三行、延迟右上可折叠、分数原位、选中水印不挡内容", async () => {
    data.settings.modelScores = { "p/a": { composite: 84 }, "p/b": { composite: 62 } };
    data.models = data.models.map((model) => (model.id === "p/a"
      ? { ...model, busyness: { level: "high", count1h: 2, count24h: 5, cooldownRatio1h: 0.2 } }
      : model));
    data.assessments = [
      { model: "p/a", capability: "text", status: "pass", latencyMs: 445, assessedAt: "2026-12-20T00:00:00.000Z" },
      { model: "p/b", capability: "text", status: "fail", latencyMs: 5214, errorCategory: "request_rejected", assessedAt: "2026-12-20T00:00:00.000Z" },
    ];
    await renderPanel(data);

    const okCard = container.querySelector('[data-probe-model="p/a"]');
    const name = okCard.querySelector('span[title="p/a"]');
    // 名称允许换行但最多三行，不做单行截断。
    expect(name.className).toContain("line-clamp-3");
    expect(name.className).toContain("break-words");
    expect(name.className).not.toContain("truncate");
    // 延迟在右上，可折叠成 ms 标记，aria-label 始终保留完整数值。
    const latency = okCard.querySelector("[data-probe-latency]");
    expect(latency).toBeTruthy();
    expect(latency.textContent).toContain("445 ms");
    expect(latency.getAttribute("aria-label")).toBe("445 ms");
    expect(latency.parentElement.className).toContain("text-right");
    await act(async () => latency.click());
    expect(latency.textContent).toContain("ms");
    expect(latency.textContent).not.toContain("445 ms");
    // 分数保持原位置（底部元信息行），不在右上。
    expect(okCard.textContent).toContain("高84");
    const scoreChip = okCard.querySelector("[data-probe-score]");
    expect(scoreChip.className).toContain("bg-emerald-700");
    expect(scoreChip.className).toContain("border");
    expect(latency.compareDocumentPosition(scoreChip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 繁忙度圆点可见，并位于选中水印之上。
    const busyDot = okCard.querySelector("[data-busy-dot]");
    expect(busyDot).toBeTruthy();
    expect(busyDot.className).toContain("z-20");
    // 选中后出现背景水印大勾，弱边框，不再有左上角方框复选框。
    expect(okCard.querySelector("[data-selection-watermark]")).toBeNull();
    await act(async () => okCard.click());
    expect(okCard.getAttribute("aria-checked")).toBe("true");
    const watermark = okCard.querySelector("[data-selection-watermark]");
    expect(watermark).toBeTruthy();
    expect(watermark.className).toContain("z-0");
    expect(watermark.className).toContain("text-[64px]");
    expect(okCard.className).toContain("border-emerald-500/30");
    expect(okCard.className).not.toContain("bg-emerald-500/[0.06]");
    expect(okCard.querySelector('input[type="checkbox"]')).toBeNull();
    const sortInput = okCard.querySelector('input[type="number"]');
    expect(sortInput).toBeTruthy();
    expect(sortInput.className).toContain("font-mono");
    // 禁用按钮常驻低对比，不依赖 hover 才出现。
    const disableButton = okCard.querySelector("[data-probe-disable]");
    expect(disableButton).toBeTruthy();
    expect(disableButton.className).not.toContain("hidden");
    expect(disableButton.className).not.toContain("opacity-0");
    // 排序与禁用都在底部元信息行，名称在上层。
    expect(name.compareDocumentPosition(sortInput) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(sortInput.compareDocumentPosition(disableButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // 异常态：状态胶囊带短原因，左侧红条，但整卡不变成红底。
    const failCard = container.querySelector('[data-probe-model="p/b"]');
    expect(failCard.textContent).toContain("不可用");
    expect(failCard.textContent).toContain("request_rejected");
    expect(failCard.getAttribute("data-probe-severity")).toBe("error");
    expect(failCard.querySelector('[data-probe-severity-bar]')).toBeTruthy();
    expect(failCard.className).not.toContain("bg-red-500");
    // 低等级同样使用有底色的等级徽标，而不是无色文字。
    expect(failCard.textContent).toContain("低62");
    const lowChip = failCard.querySelector("[data-probe-score]");
    expect(lowChip.className).toContain("bg-indigo-100");
  });

  it("后台探测进行中显示当前供应商/模型与进度", async () => {
    // 恢复一个正在运行的后台任务，进度里带当前模型与供应商。
    data.runtime = { evaluationRunId: "e1" };
    data.evaluationRuns = [{
      id: "e1",
      type: "evaluation",
      status: "running",
      startedAt: "2026-12-18T00:00:00.000Z",
      stats: { mode: "all", total: 9, done: 3, succeeded: 2, failed: 1, pending: ["p/b"], currentModel: "p/a", currentProvider: "p" },
    }];
    await renderPanel(data);
    // 当前供应商与模型、进度都必须可见，而不是只剩一个进度数字。
    await waitFor(() => container.textContent.includes("当前模型：p · a"));
    expect(container.textContent).toContain("进度 3/9");
  });

  it("预算耗尽中断后显示停止原因并可继续未完成模型", async () => {
    data.runtime = {};
    data.evaluationRuns = [{
      id: "e2",
      type: "evaluation",
      status: "interrupted",
      startedAt: "2026-12-18T00:00:00.000Z",
      finishedAt: "2026-12-18T00:01:00.000Z",
      stats: { mode: "all", total: 9, done: 3, pending: ["p/a"], stoppedReason: "run_budget_exceeded", statusReason: "budget_exhausted" },
    }];
    await renderPanel(data);
    // 停止原因需要落在界面上，用户才知道为什么没有测完。
    await waitFor(() => container.textContent.includes("超过整体探测预算"));
    expect(container.textContent).toContain("3/9");
    // 未完成模型仍可通过“继续未完成模型”重跑。
    expect(buttonByText("继续未完成模型")).toBeTruthy();
  });

  it("窗口重新获得焦点时重新拉取禁用状态", async () => {
    await renderPanel();
    const countLoads = () => fetchMock.mock.calls.filter(([url]) => url === "/api/model-tools").length;
    const before = countLoads();
    // 从供应商管理切回本页会触发 window focus；必须重新读取同一份禁用存储。
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => countLoads() > before);
  });

  it("屏蔽供应商草稿通过统一保存栏提交，且不再提供搜索框", async () => {
    await renderPanel();
    await waitFor(() => Boolean([...container.querySelectorAll('label input[type="checkbox"]')].find((input) => input.parentElement?.textContent.includes("P"))));
    // 屏蔽供应商已不再提供搜索框。
    expect(container.querySelector('input[type="search"][placeholder="搜索供应商"]')).toBeFalsy();
    const providerCheckbox = [...container.querySelectorAll('label input[type="checkbox"]')].find((input) => input.parentElement?.textContent.includes("P"));
    expect(providerCheckbox).toBeTruthy();
    await act(async () => providerCheckbox.click());
    // 出现未保存保存栏。
    await waitFor(() => Boolean(buttonByText("保存更改")));
    await act(async () => buttonByText("保存更改").click());
    await waitFor(() => fetchMock.mock.calls.some(([url, options]) => url === "/api/model-tools" && options?.method === "PATCH"));
    const patch = fetchMock.mock.calls.find(([url, options]) => url === "/api/model-tools" && options?.method === "PATCH");
    expect(JSON.parse(patch[1].body).autoOptimizer.shieldedProviders).toEqual(["p"]);
  });

  it("适配器默认模型可选择候选并保存到 capacityAdapter", async () => {
    data.settings.modelScores = { "p/a": { composite: 88, vision: 90, audio: 80 }, "p/b": { composite: 80, vision: 85, audio: 75 } };
    data.models = data.models.map((model) => (model.id === "p/a"
      ? { ...model, busyness: { level: "medium", count1h: 1, count24h: 2, cooldownRatio1h: 0.1 } }
      : model));
    data.assessments = [
      { model: "p/a", capability: "text", status: "pass", latencyMs: 300, assessedAt: "2026-12-20T00:00:00.000Z" },
      { model: "p/b", capability: "text", status: "fail", latencyMs: 900, assessedAt: "2026-12-20T00:00:00.000Z" },
    ];
    await renderPanel(data);
    await act(async () => buttonByText("适配器默认模型").click());
    await waitFor(() => container.querySelectorAll("[data-adapter-model]").length > 0);
    // 不可达候选使用虚线边框与禁用标识，和可选候选有明确层次。
    const disabledCard = container.querySelector('[data-adapter-model="p/b"]');
    expect(disabledCard.getAttribute("data-adapter-disabled")).toBeTruthy();
    expect(disabledCard.className).toContain("border-dashed");
    const candidateCard = container.querySelector('[data-adapter-model="p/a"]');
    await act(async () => candidateCard.click());
    const selectedCard = container.querySelector('[data-adapter-model="p/a"]');
    expect(selectedCard.getAttribute("aria-checked")).toBe("true");
    expect(selectedCard.getAttribute("data-adapter-selected")).toBeTruthy();
    expect(selectedCard.className).toContain("border-emerald-500/30");
    expect(selectedCard.className).not.toContain("bg-emerald-500/[0.07]");
    expect(selectedCard.querySelector("[data-selection-watermark]")).toBeTruthy();
    const adapterBusy = selectedCard.querySelector("[data-busy-dot]");
    expect(adapterBusy).toBeTruthy();
    expect(adapterBusy.className).toContain("z-20");
    // 视觉适配器不再显示左上角方框复选框。
    expect(selectedCard.querySelector('input[type="checkbox"]')).toBeNull();
    await waitFor(() => Boolean(buttonByText("保存更改")));
    await act(async () => buttonByText("保存更改").click());
    await waitFor(() => fetchMock.mock.calls.some(([url, options]) => url === "/api/model-tools" && options?.method === "PATCH"));
    const patch = fetchMock.mock.calls.find(([url, options]) => url === "/api/model-tools" && options?.method === "PATCH");
    expect(JSON.parse(patch[1].body).capacityAdapter.vision.models).toContain("p/a");
  });

  it("按分数生成组合可预览并创建，日志 runId 随预览返回", async () => {
    data.settings.comboNames = ["c1"];
    data.settings.modelScores = { "p/a": { composite: 88, vision: 90, audio: 80 } };
    data.combos = [{ id: "c1", name: "c1", kind: "llm", models: ["p/a"], updatedAt: "2026-12-18T00:00:00.000Z" }];
    await renderPanel(data);
    fetchMock.mockImplementation(async (url, options = {}) => {
      if (url === "/api/optimizer/generate") {
        const body = JSON.parse(options.body);
        if (body.mode === "create") return jsonResponse({ combo: { id: "c2", name: "Auto" }, preview: {} });
        return jsonResponse({
          logRunId: "run-g1",
          preview: {
            name: "Auto",
            models: ["p/a"],
            reasons: [
              { model: "p/a", provider: "p", score: 88, selected: true, skills: [] },
              { model: "p/b", provider: "p", score: 72, selected: false, busyness: { level: "high", count1h: 3, count24h: 6, cooldownRatio1h: 0.3 }, skills: [] },
            ],
            selectionPolicy: { providerCount: 1, selectedCount: 1, omittedCount: 1 },
            evidenceSummary: { eligibleModels: 2 },
          },
        });
      }
      if (url === "/api/model-tools") return jsonResponse(data);
      return jsonResponse(data);
    });
    await act(async () => buttonByText("按分数生成组合").click());
    await act(async () => buttonByText("高级档（80+）").click());
    await waitFor(() => Boolean(container.querySelector("[data-preview-list]")));
    expect(container.querySelector("[data-preview-list]").textContent).toContain("p/a");
    // 选中卡只保留弱边框和大勾水印，不再出现“入选”文字或整卡绿底。
    const selectedCandidate = container.querySelector('[data-preview-model="p/a"]');
    expect(selectedCandidate.getAttribute("aria-checked")).toBe("true");
    expect(selectedCandidate.className).toContain("border-emerald-500/30");
    expect(selectedCandidate.className).not.toContain("bg-emerald-500/[0.06]");
    expect(selectedCandidate.querySelector("[data-selection-watermark]")).toBeTruthy();
    expect(selectedCandidate.textContent).not.toContain("入选");
    // 未加入卡使用中性繁忙点，不再用红色圆点表达未选中。
    const omittedCandidate = container.querySelector('[data-preview-model="p/b"]');
    expect(omittedCandidate.getAttribute("aria-checked")).toBe("false");
    expect(omittedCandidate.querySelector("[data-selection-watermark]")).toBeNull();
    const omittedDot = omittedCandidate.querySelector("[data-busy-dot] span");
    expect(omittedDot.className).toContain("bg-text-muted/35");
    expect(omittedDot.className).not.toContain("bg-red-500");
    await act(async () => buttonByText("创建为新组合").click());
    await waitFor(() => fetchMock.mock.calls.some(([url, options]) => url === "/api/optimizer/generate" && JSON.parse(options.body).mode === "create"));
    const create = fetchMock.mock.calls.find(([url, options]) => url === "/api/optimizer/generate" && JSON.parse(options.body).mode === "create");
    expect(JSON.parse(create[1].body).selectedModels).toEqual(["p/a"]);
    expect(JSON.parse(create[1].body).logRunId).toBe("run-g1");
  });

  it("日志页签展示可达性日志和持久化的组合生成日志", async () => {
    data.evaluationRuns = [{
      id: "e1",
      type: "evaluation",
      status: "completed",
      startedAt: "2026-12-18T00:00:00.000Z",
      finishedAt: "2026-12-18T00:01:00.000Z",
      stats: { mode: "all", total: 2, done: 2, succeeded: 2, failed: 0, pending: [] },
    }];
    data.generationRuns = [{
      id: "g1",
      type: "generation",
      status: "completed",
      startedAt: "2026-12-18T00:02:00.000Z",
      stats: {
        tier: "advanced",
        candidateCount: 2,
        excluded: [{ model: "p/b", reason: "provider_shielded" }],
        selectedModels: ["p/a"],
        outcome: { status: "created", comboId: "c2" },
      },
    }];
    await renderPanel(data);
    await act(async () => buttonByText("日志").click());
    // 默认可达性日志。
    expect(container.textContent).toContain("e1");
    await act(async () => buttonByText("按分数生成组合日志").click());
    await waitFor(() => container.textContent.includes("g1"));
    expect(container.textContent).toContain("排除模型");
    // 展开详情展示最终模型与排除原因。
    const detailButton = buttonByText("运行详情");
    await act(async () => detailButton.click());
    await waitFor(() => container.textContent.includes("p/b (provider_shielded)"));
    expect(container.textContent).toContain("p/a");
  });
});
