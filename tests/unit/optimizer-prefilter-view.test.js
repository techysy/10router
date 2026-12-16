// @vitest-environment jsdom
// 前置过滤视图的测试：只渲染 trace、空态、按请求分组、展开/折叠，不涉及原始日志。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

// 固定 zh-CN：与运行时一致，优先优化器独立词典，再回退公共词典。
vi.mock("@/i18n/runtime", async () => {
  const optimizerCN = (await import("../../public/i18n/optimizer/zh-CN.json")).default;
  const globalCN = (await import("../../public/i18n/literals/zh-CN.json")).default;
  return {
    translate: (text, namespace) => {
      if (typeof text !== "string" || !text.trim()) return text;
      if (namespace === "optimizer" && optimizerCN[text.trim()]) return optimizerCN[text.trim()];
      return globalCN[text.trim()] || text;
    },
    onLocaleChange: () => () => {},
  };
});

// next/link 替换成原生锚点，避免依赖 App Router 上下文。
vi.mock("next/link", () => ({
  default: ({ children, ...props }) => React.createElement("a", props, children),
}));

// 共享组件替换成最简实现，测试只关心结构与文案。
vi.mock("@/shared/components", () => ({
  Card: ({ children, ...props }) => React.createElement("section", props, children),
  Button: ({ children, loading, icon, size, variant, ...props }) =>
    React.createElement("button", { ...props, type: "button", disabled: props.disabled || loading }, children),
}));

// 延迟导入被测组件，确保上面的 mock 已生效。
const { default: PrefilterTracePanel } = await import("@/app/(dashboard)/dashboard/optimizer/PrefilterTracePanel");

// 构造一条前置过滤记录。
function trace(overrides = {}) {
  return {
    id: "p1abcd",
    startedAt: Date.parse("2026-12-16T12:43:12"),
    comboName: "autoModel",
    kind: "combo",
    candidateCount: 3,
    availableCount: 2,
    primary: ["trae-cn/deepseek-v4-pro", "quwork/deepseek-v4-pro"],
    next: ["quwork/deepseek-v4-pro"],
    cooling: [{ provider: "trae-cn", models: ["trae-cn/deepseek-v4"], expiresAt: Date.parse("2026-12-16T12:44:12"), lastStatus: 429 }],
    deferred: [],
    allCooling: false,
    fallbackAllowed: false,
    filterEnabled: true,
    attempts: [
      { model: "trae-cn/deepseek-v4-pro", status: 502 },
      { model: "quwork/deepseek-v4-pro", status: 200 },
    ],
    skipped: [],
    outcome: "served",
    finalModel: "quwork/deepseek-v4-pro",
    finalStatus: 200,
    ...overrides,
  };
}

// 构造 fetch 响应。
function jsonResponse(payload) {
  return { ok: true, status: 200, json: async () => payload };
}

// 等待异步状态刷新。
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

// 渲染面板并返回容器与卸载函数。
async function renderPanel(payload) {
  global.fetch = vi.fn(async () => jsonResponse(payload));
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(PrefilterTracePanel));
  });
  await flush();
  return { container, unmount: () => { act(() => root.unmount()); container.remove(); } };
}

// 当前渲染的卡片。
function cards(container) {
  return [...container.querySelectorAll('[data-testid="prefilter-card"]')];
}

beforeEach(() => {
  // 每个用例独立 DOM。
  document.body.innerHTML = "";
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("prefilter trace view", () => {
  it("只请求前置过滤接口，不读取原始日志", async () => {
    const { unmount } = await renderPanel({ traces: [trace()] });
    const urls = global.fetch.mock.calls.map(([url]) => String(url));
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("/api/optimizer/prefilter-trace");
    // 任何原始日志接口都不应被调用。
    expect(urls.some((url) => url.includes("console-logs"))).toBe(false);
    unmount();
  });

  it("按请求分组渲染，每个请求一张卡片", async () => {
    const { container, unmount } = await renderPanel({
      traces: [trace({ id: "p2new" }), trace({ id: "p1old", comboName: "daily" })],
    });
    const list = cards(container);
    expect(list).toHaveLength(2);
    expect(list[0].getAttribute("data-request-id")).toBe("p2new");
    expect(list[1].getAttribute("data-request-id")).toBe("p1old");
    expect(container.textContent).toContain("autoModel");
    expect(container.textContent).toContain("daily");
    unmount();
  });

  it("空态显示暂无前置过滤记录", async () => {
    const { container, unmount } = await renderPanel({ traces: [] });
    const empty = container.querySelector('[data-testid="prefilter-empty"]');
    expect(empty).not.toBeNull();
    expect(empty.textContent).toContain("暂无前置过滤记录");
    expect(cards(container)).toHaveLength(0);
    unmount();
  });

  it("默认展开最近一条，其余折叠", async () => {
    const { container, unmount } = await renderPanel({ traces: [trace({ id: "p2new" }), trace({ id: "p1old" })] });
    const [first, second] = cards(container);
    expect(first.querySelector('[data-testid="prefilter-body"]')).not.toBeNull();
    expect(second.querySelector('[data-testid="prefilter-body"]')).toBeNull();
    unmount();
  });

  it("点击标题可折叠与展开", async () => {
    const { container, unmount } = await renderPanel({ traces: [trace({ id: "p2new" }), trace({ id: "p1old" })] });
    const [first, second] = cards(container);
    // 折叠最近一条。
    await act(async () => {
      first.querySelector('[data-testid="prefilter-toggle"]').dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(first.querySelector('[data-testid="prefilter-body"]')).toBeNull();
    // 展开另一条。
    await act(async () => {
      second.querySelector('[data-testid="prefilter-toggle"]').dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(second.querySelector('[data-testid="prefilter-body"]')).not.toBeNull();
    unmount();
  });

  it("展开内容包含模型/冷却/首选/尝试/结果，且不混入原始日志行", async () => {
    const { container, unmount } = await renderPanel({ traces: [trace()] });
    const body = cards(container)[0].querySelector('[data-testid="prefilter-body"]');
    const text = body.textContent;
    expect(text).toContain("3 个候选 → 2 个可用");
    expect(text).toContain("trae-cn/deepseek-v4 到");
    expect(text).toContain("首选");
    expect(text).toContain("第 2 个 quwork/deepseek-v4-pro → 200");
    expect(text).toContain("切到第 2 个 quwork/deepseek-v4-pro，成功");
    // 原始日志标志性文本不应出现。
    for (const marker of ["[DBG:", "pipe start", "upstream EOF", "chunk #", "[RTK]"]) {
      expect(text).not.toContain(marker);
    }
    unmount();
  });

  it("搜索只过滤当前视图的卡片", async () => {
    const { container, unmount } = await renderPanel({ traces: [trace({ id: "p2new" }), trace({ id: "p1old", comboName: "daily", primary: ["openai/gpt-4o"], attempts: [] })] });
    const input = container.querySelector('[data-testid="prefilter-search"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    await act(async () => {
      setter.call(input, "daily");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();
    const list = cards(container);
    expect(list).toHaveLength(1);
    expect(list[0].getAttribute("data-request-id")).toBe("p1old");
    unmount();
  });

  it("提供跳转原始日志的链接而不是内嵌", async () => {
    const { container, unmount } = await renderPanel({ traces: [trace()] });
    const link = container.querySelector('[data-testid="prefilter-raw-link"]');
    expect(link).not.toBeNull();
    expect(link.getAttribute("href")).toBe("/dashboard/console-log");
    unmount();
  });
});

describe("prefilter trace view helpers", () => {
  it("matchesQuery 覆盖组合名、模型名与冷却供应商", async () => {
    const { matchesQuery } = await import("@/lib/optimizer/prefilterTraceView");
    const item = trace();
    expect(matchesQuery(item, "")).toBe(true);
    expect(matchesQuery(item, "AUTOMODEL")).toBe(true);
    expect(matchesQuery(item, "quwork")).toBe(true);
    expect(matchesQuery(item, "trae-cn")).toBe(true);
    expect(matchesQuery(item, "not-exist")).toBe(false);
  });

  it("buildTraceRows 在有冷却时多一行，无冷却时省略", async () => {
    const { buildTraceRows } = await import("@/lib/optimizer/prefilterTraceView");
    expect(buildTraceRows(trace()).map((row) => row.key)).toEqual(["models", "cooling", "primary", "attempts", "outcome"]);
    expect(buildTraceRows(trace({ cooling: [] })).map((row) => row.key)).toEqual(["models", "primary", "attempts", "outcome"]);
    // 结果行与日志摘要同源。
    const outcome = buildTraceRows(trace()).find((row) => row.key === "outcome");
    expect(outcome.value).toBe("第 1 个模型 trae-cn/deepseek-v4-pro 失败（502），切到第 2 个 quwork/deepseek-v4-pro，成功");
  });

  it("resolveInitialExpanded 默认取最新一条", async () => {
    const { groupTracesByRequest, resolveInitialExpanded, selectGroups } = await import("@/lib/optimizer/prefilterTraceView");
    const groups = groupTracesByRequest({ traces: [trace({ id: "b" }), trace({ id: "a" })] });
    expect(resolveInitialExpanded(groups)).toBe("b");
    expect(resolveInitialExpanded([])).toBeNull();
    expect(selectGroups(groups, "autoModel")).toHaveLength(2);
    expect(selectGroups(groups, "nope")).toHaveLength(0);
  });
});
