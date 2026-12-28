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
      modelTags: {},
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
    expect(container.textContent).toContain("每张卡片左侧显示竖线");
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
    // 卡片外层有拖拽包装 div，网格容器需向上找到最近的 grid。
    const grid = card.closest(".grid");
    // 宽屏 4 列，卡片间距 12px。
    expect(grid.className).toContain("lg:grid-cols-4");
    expect(grid.className).toContain("gap-3");
    // 卡片内边距 12px，去掉上一版的 auto-fill 三列样式。
    expect(card.className).toContain("p-3");
    expect(card.className).toContain("rounded-lg");
    expect(card.className).toContain("border-border");
    expect(card.className).not.toContain("border-border/60");
    // 分组标题用 2px 底边，边界更明显。
    const groupHeader = container.querySelector('[data-provider-group="p"] > div');
    expect(groupHeader.className).toContain("border-b-2");
  });

  it("免费标记图标即时更新状态，单独测试按钮只评估该模型", async () => {
    await renderPanel();
    const card = container.querySelector('[data-probe-model="p/a"]');
    const freeButton = card.querySelector("[data-probe-free]");
    // 初始未标记。
    expect(freeButton.getAttribute("data-active")).toBeNull();
    // 点击后乐观更新按钮状态并提交 PATCH。
    await act(async () => freeButton.click());
    await flush();
    expect(freeButton.getAttribute("data-active")).toBe("true");
    const patchCall = fetchMock.mock.calls.find(([url, options]) => url === "/api/model-tools" && options?.method === "PATCH" && String(options.body).includes("freeModels"));
    expect(patchCall).toBeTruthy();
    expect(JSON.parse(patchCall[1].body).autoOptimizer.freeModels).toContain("p/a");
    // 点击单独测试图标只提交当前模型。
    const testButton = card.querySelector("[data-probe-test]");
    await act(async () => testButton.click());
    await flush();
    const evaluateCall = fetchMock.mock.calls.find(([url, options]) => url === "/api/optimizer/evaluate" && options?.method === "POST");
    expect(evaluateCall).toBeTruthy();
    const body = JSON.parse(evaluateCall[1].body);
    expect(body.models).toEqual(["p/a"]);
    expect(body.includeDisabled).toBe(true);
  });

  it("已完成的旧评估 run 不会残留“正在评估”状态", async () => {
    const stale = baseData();
    stale.runtime = { evaluationRunId: "run-old" };
    stale.evaluationRuns = [{ id: "run-old", status: "completed", stats: { done: 2, total: 2, currentModel: "p/a" }, finishedAt: new Date().toISOString() }];
    await renderPanel(stale);
    await flush();
    // 卡片本身不再显示“正在评估”，且没有停止按钮。
    const staleCard = container.querySelector('[data-probe-model="p/a"]');
    expect(staleCard.textContent).not.toContain("正在评估");
    expect(container.querySelector('button[aria-label="停止评估"]')).toBeNull();
  });

  it("评估进行中显示停止按钮，点击后取消并重置状态", async () => {
    const running = baseData();
    running.runtime = { evaluationRunId: "run-1" };
    running.evaluationRuns = [{ id: "run-1", status: "running", stats: { done: 0, total: 2, currentModel: "p/a" }, startedAt: new Date().toISOString() }];
    await renderPanel(running);
    await flush();
    // 停止按钮在评估进行中出现。
    const stopButton = container.querySelector('button[aria-label="停止评估"]');
    expect(stopButton).toBeTruthy();
    // 点击后调用取消接口。
    await act(async () => stopButton.click());
    await flush();
    const cancelCall = fetchMock.mock.calls.find(([url, options]) => String(url).includes("/api/optimizer/runs/run-1/cancel") && options?.method === "POST");
    expect(cancelCall).toBeTruthy();
  });

  it("同组卡片使用等高骨架", async () => {
    await renderPanel();
    const cards = [...container.querySelectorAll("[data-probe-model]")];
    expect(cards.length).toBeGreaterThan(1);
    cards.forEach((card) => expect(card.className).toContain("h-full"));
  });

  it("探测卡：左繁忙线、状态胶囊不截断、中性评分、选中大勾水印", async () => {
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
    // 层级：14px 加粗名称，单行省略。
    expect(name.className).toContain("text-sm");
    expect(name.className).toContain("font-semibold");
    expect(name.className).toContain("truncate");
    // 左侧繁忙线存在：z-1 位于水印之上、正文内容之下。
    const busyLine = okCard.querySelector("[data-busy-line]");
    expect(busyLine).toBeTruthy();
    expect(busyLine.className).toContain("left-0");
    expect(busyLine.className).toContain("z-1");
    expect(busyLine.className).toContain("w-1");
    // 单一状态胶囊：完整状态 + 延迟，不带被截断的原因。
    const status = okCard.querySelector("[data-probe-status]");
    expect(status).toBeTruthy();
    expect(status.className).toContain("h-5");
    expect(status.className).toContain("text-xs");
    expect(status.className).toContain("rounded-md");
    expect(status.textContent).toContain("可达");
    expect(status.textContent).toContain("445ms");
    expect(status.textContent).not.toContain("r...");
    // 高档评分恢复绿色档位色。
    const scoreChip = okCard.querySelector("[data-probe-score]");
    expect(scoreChip.className).toContain("bg-emerald-50");
    expect(scoreChip.className).toContain("text-emerald-700");
    // 选中后出现 80px 背景大勾，浅绿底 + 1px 绿边，水印在下层。
    expect(okCard.querySelector("[data-selection-watermark]")).toBeNull();
    await act(async () => okCard.click());
    expect(okCard.getAttribute("aria-checked")).toBe("true");
    const watermark = okCard.querySelector("[data-selection-watermark]");
    expect(watermark).toBeTruthy();
    expect(watermark.className).toContain("z-0");
    expect(watermark.className).toContain("text-[80px]");
    expect(okCard.className).toContain("border-emerald-500");
    expect(okCard.className).toContain("bg-emerald-50");
    // 每个模型前提供显式勾选框。
    expect(okCard.querySelector("[data-probe-checkbox]")).toBeTruthy();
    expect(okCard.className).toContain("h-full");
    // 旧的模型级排序值输入已移除；卡片内不再有排序输入框。
    expect(okCard.querySelector('input[type="number"]')).toBeNull();
    // 当前可达性卡片不再内嵌手动排序输入；分组仍沿用已保存的供应商顺序。
    expect(container.querySelectorAll("[data-provider-order]").length).toBe(0);
    expect(container.querySelectorAll("[data-model-sort]").length).toBe(0);
    const disableButton = okCard.querySelector("[data-probe-disable]");
    expect(disableButton).toBeTruthy();
    expect(disableButton.className).toContain("size-6");
    expect(disableButton.getAttribute("title")).toBeTruthy();
    // 单独测试按钮存在并支持单模型评估。
    expect(okCard.querySelector("[data-probe-test]")).toBeTruthy();
    // 免费标记按钮存在且通过 data-active 表达状态。
    expect(okCard.querySelector("[data-probe-free]")).toBeTruthy();

    // 异常态：单一胶囊显示不可用 + 延迟，原因只进 title；左线变红。
    const failCard = container.querySelector('[data-probe-model="p/b"]');
    const failStatus = failCard.querySelector("[data-probe-status]");
    expect(failStatus.textContent).toContain("不可用");
    expect(failStatus.textContent).toContain("5214ms");
    expect(failStatus.textContent).not.toContain("request_rejected");
    expect(failStatus.getAttribute("title")).toContain("request_rejected");
    expect(failCard.querySelector("[data-busy-line]").className).toContain("bg-rose-400");
    expect(failCard.className).not.toContain("bg-red-500");
    const lowChip = failCard.querySelector("[data-probe-score]");
    expect(lowChip.className).toContain("bg-surface-2");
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
      ? { ...model, busyness: { cooling: true, coolingRemainingSeconds: 30, level: "high", count1h: 1, count24h: 2, cooldownRatio1h: 0.1 } }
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
    // 适配器选中态与三处卡片统一为主题 info 边 + 右上角三角角标，不再整块铺背景色。
    expect(selectedCard.className).toContain("border-info");
    expect(selectedCard.className).not.toContain("bg-emerald-50");
    expect(selectedCard.className).toContain("h-full");
    // 适配器选中用小 badge，不再出现巨大水印。
    expect(selectedCard.querySelector("[data-selection-badge]")).toBeTruthy();
    expect(selectedCard.querySelector("[data-selection-watermark]")).toBeNull();
    // 左繁忙线存在，右侧不再有孤立圆点。
    const adapterBusy = selectedCard.querySelector("[data-busy-line]");
    expect(adapterBusy).toBeTruthy();
    expect(adapterBusy.className).toContain("z-1");
    expect(selectedCard.querySelector("[data-busy-dot]")).toBeNull();
    // 已限流用状态胶囊表达。
    expect(selectedCard.textContent).toContain("已限流");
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
              { model: "p/a", provider: "p", score: 88, selected: true, skills: [{ capability: "text", level: "verified" }, { capability: "code", level: "catalog" }], selectionReason: "Highest verified text score in this provider with enough remaining quota" },
              { model: "p/b", provider: "p", score: 72, selected: false, busyness: { level: "high", count1h: 3, count24h: 6, cooldownRatio1h: 0.3 }, skills: [{ capability: "audio", level: "catalog" }], selectionReason: "Omitted because the provider quota is already covered by higher ranked models" },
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
    expect(container.querySelector("[data-preview-list]").textContent).toContain("得分 88");
    // 选中卡使用右上角小三角角标 + 主题 info 边，不再出现“入选”文字、大勾或整卡高饱和。
    const selectedCandidate = container.querySelector('[data-preview-model="p/a"]');
    expect(selectedCandidate.getAttribute("aria-checked")).toBe("true");
    expect(selectedCandidate.className).toContain("border-info");
    expect(selectedCandidate.className).toContain("bg-surface");
    expect(selectedCandidate.className).not.toContain("bg-emerald-50");
    expect(selectedCandidate.className).toContain("h-full");
    expect(selectedCandidate.querySelector("[data-selection-badge]")).toBeTruthy();
    expect(selectedCandidate.querySelector("[data-selection-watermark]")).toBeNull();
    expect(selectedCandidate.textContent).not.toContain("入选");
    // 得分中性色，能力拆短胶囊，实心/空心区分实测/目录。
    const scorePill = [...selectedCandidate.querySelectorAll("span")].find((span) => span.textContent === "得分 88");
    expect(scorePill.className).toContain("bg-surface-2");
    const textSkill = [...selectedCandidate.querySelectorAll("span")].find((span) => span.textContent === "●文本");
    const codeSkill = [...selectedCandidate.querySelectorAll("span")].find((span) => span.textContent === "○代码");
    expect(textSkill.className).toContain("bg-emerald-500/10");
    expect(codeSkill.className).toContain("border");
    // 说明压成一行并保留完整 title。
    const reasonLine = [...selectedCandidate.querySelectorAll("span")].find((span) => span.textContent.includes("Highest verified text score"));
    expect(reasonLine.className).toContain("truncate");
    expect(reasonLine.parentElement.getAttribute("title")).toContain("Highest verified text score");
    // 未加入卡不使用右红点，繁忙度改左线。
    const omittedCandidate = container.querySelector('[data-preview-model="p/b"]');
    expect(omittedCandidate.getAttribute("aria-checked")).toBe("false");
    expect(omittedCandidate.querySelector("[data-selection-badge]")).toBeNull();
    expect(omittedCandidate.querySelector("[data-selection-watermark]")).toBeNull();
    expect(omittedCandidate.querySelector("[data-busy-dot]")).toBeNull();
    const omittedLine = omittedCandidate.querySelector("[data-busy-line]");
    expect(omittedLine).toBeTruthy();
    expect(omittedLine.className).toContain("z-1");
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

  it("模型标签：图例可见，未打标时供应商卡片只读无编辑入口", async () => {
    await renderPanel();
    // 图例展示推荐标签与价格标签的明细。
    expect(container.textContent).toContain("模型标签");
    expect(container.textContent).toContain("日常主力");
    expect(container.textContent).toContain("性价比高");
    // 供应商卡片是只读展示：未打标时不显示标签胶囊，也没有编辑入口（编辑集中在独立标签页）。
    const card = container.querySelector('[data-probe-model="p/a"]');
    expect(card.querySelector("[data-probe-tags]")).toBeNull();
    expect(card.querySelector("[data-probe-tag-edit]")).toBeNull();
  });

  it("模型标签：已保存的标签在供应商卡片只读渲染为短标签胶囊", async () => {
    // 键归一为模型名小写（去供应商前缀）。
    data.settings.modelTags = { a: { role: "daily_main", price: "value" }, b: { role: "restricted", price: "expensive" } };
    await renderPanel(data);
    const cardA = container.querySelector('[data-probe-model="p/a"]');
    expect(cardA.querySelector('[data-probe-tag-role="daily_main"]').textContent).toBe("主力");
    expect(cardA.querySelector('[data-probe-tag-price="value"]').textContent).toBe("划算");
    // 只读卡片没有编辑入口。
    expect(cardA.querySelector("[data-probe-tag-edit]")).toBeNull();
    const cardB = container.querySelector('[data-probe-model="p/b"]');
    expect(cardB.querySelector('[data-probe-tag-role="restricted"]').textContent).toBe("严控");
    expect(cardB.querySelector('[data-probe-tag-price="expensive"]').textContent).toBe("高耗");
  });

  it("模型标签：独立标签页可编辑并 PATCH 保存（键归一为模型名）", async () => {
    await renderPanel();
    // 进入模型标签独立页签。
    await act(async () => buttonByText("模型标签").click());
    // 模型名键：p/a 归一为 "a"（去供应商前缀小写）。
    const entry = container.querySelector('[data-tag-entry="a"]');
    expect(entry).toBeTruthy();
    await act(async () => entry.click());
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).toBeTruthy();
    // 依次选择推荐标签与价格标签。
    await act(async () => dialog.querySelector('[data-tag-option="role:daily_main"]').click());
    await act(async () => dialog.querySelector('[data-tag-option="price:value"]').click());
    // 提交保存。
    await act(async () => dialog.querySelector("[data-tag-save]").click());
    await flush();
    const patchCall = fetchMock.mock.calls.find(([url, options]) => url === "/api/model-tools" && options?.method === "PATCH" && String(options.body).includes("modelTags"));
    expect(patchCall).toBeTruthy();
    expect(JSON.parse(patchCall[1].body).autoOptimizer.modelTags).toEqual({ a: { role: "daily_main", price: "value" } });
    // 保存后标签页条目立即显示短标签胶囊，弹窗关闭。
    await waitFor(() => container.querySelector('[data-tag-entry="a"]')?.textContent.includes("主力"));
    expect(container.querySelector('[data-tag-entry="a"]').textContent).toContain("划算");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("模型标签：再次点击已选项清除该维度，两个维度都空时保留空条目覆盖预置", async () => {
    // 键归一为模型名小写（去供应商前缀）。
    data.settings.modelTags = { a: { role: "daily_main", price: "value" } };
    await renderPanel(data);
    // 进入模型标签独立页签。
    await act(async () => buttonByText("模型标签").click());
    const entry = container.querySelector('[data-tag-entry="a"]');
    await act(async () => entry.click());
    const dialog = document.querySelector('[role="dialog"]');
    // 再次点击已选中的推荐标签即清除。
    await act(async () => dialog.querySelector('[data-tag-option="role:daily_main"]').click());
    // 再清除价格维度。
    await act(async () => dialog.querySelector('[data-tag-option="price:value"]').click());
    await act(async () => dialog.querySelector("[data-tag-save]").click());
    await flush();
    const patchCall = fetchMock.mock.calls.find(([url, options]) => url === "/api/model-tools" && options?.method === "PATCH" && String(options.body).includes("modelTags"));
    expect(patchCall).toBeTruthy();
    expect(JSON.parse(patchCall[1].body).autoOptimizer.modelTags).toEqual({ a: { role: null, price: null } });
    // 清空后标签页条目回到无标签态，不再显示胶囊。
    await waitFor(() => container.querySelector('[data-tag-entry="a"]')?.textContent.includes("暂无标签"));
    expect(container.querySelector('[data-tag-entry="a"]').textContent).not.toContain("主力");
  });
});
