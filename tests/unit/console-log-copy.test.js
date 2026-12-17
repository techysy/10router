// @vitest-environment jsdom
// 控制台日志页“一键复制”：只验证按钮行为与剪贴板载荷，不依赖真实浏览器。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 剪贴板工具改成可断言的 mock；hook 内部引用的就是同一个模块。
const clipboardMock = vi.hoisted(() => ({ copyTextToClipboard: vi.fn(async () => true) }));
vi.mock("@/shared/utils/clipboard", () => clipboardMock);
// 直接返回 key，避免断言依赖具体语言包。
vi.mock("@/i18n/runtime", () => ({ translate: (key) => key }));
// 只替换重组件库，保留 Card/Button 的最小 DOM 语义。
vi.mock("@/shared/components", async () => {
  const React = await import("react");
  const Card = ({ children }) => React.createElement("div", null, children);
  const Button = ({ children, onClick, disabled, icon }) =>
    React.createElement("button", { onClick, disabled, "data-icon": icon }, children);
  return { Card, Button };
});

const { default: ConsoleLogClient } = await import("../../src/app/(dashboard)/dashboard/console-log/ConsoleLogClient.js");

// React 19 只有显式声明后才会把 act(...) 当成测试环境使用。
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// 可控的 EventSource：测试自己触发 init/lines 消息。
let sources = [];
class FakeEventSource {
  constructor() {
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    sources.push(this);
  }
  close() {}
}

// 挂载组件并返回容器与卸载函数。
function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(createElement(ConsoleLogClient)));
  return {
    container,
    unmount: () => act(() => root.unmount()),
  };
}

// 模拟服务端推送初始日志（每行自带时间戳与级别）。
function pushInit(lines) {
  act(() => sources[0].onmessage({ data: JSON.stringify({ type: "init", logs: lines }) }));
}

describe("console log copy button", () => {
  beforeEach(() => {
    sources = [];
    clipboardMock.copyTextToClipboard.mockClear();
    global.EventSource = FakeEventSource;
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("复制当前显示的全部日志，保留时间戳与级别", () => {
    const lines = ["[12:00:00] [INFO] upstream ok", "[12:00:01] [WARN] retry"];
    const { container, unmount } = mount();
    pushInit(lines);
    // 第一个按钮是复制，第二个是清理。
    const buttons = container.querySelectorAll("button");
    expect(buttons).toHaveLength(2);
    act(() => buttons[0].dispatchEvent(new MouseEvent("click", { bubbles: true })));
    // 载荷是整段纯文本，行序与内容保持原样。
    expect(clipboardMock.copyTextToClipboard).toHaveBeenCalledWith(lines.join("\n"));
    // 复制后按钮给出反馈。
    expect(container.querySelectorAll("button")[0].textContent).toBe("Copied!");
    expect(container.querySelectorAll("button")[0].getAttribute("data-icon")).toBe("check");
    unmount();
  });

  it("没有日志时复制按钮不可用", () => {
    const { container, unmount } = mount();
    const copyButton = container.querySelectorAll("button")[0];
    expect(copyButton.textContent).toBe("Copy");
    expect(copyButton.disabled).toBe(true);
    unmount();
  });

  it("优化器日志 tab 使用独立视图，不再复用控制台组件", () => {
    const source = readFileSync(
      resolve(process.cwd(), "../src/app/(dashboard)/dashboard/optimizer/OptimizerClient.js"),
      "utf8"
    );
    // 智能路由只渲染自己的决策日志视图。
    expect(source).toContain(
      'import OptimizerLogView from "@/app/(dashboard)/dashboard/optimizer/OptimizerLogView"'
    );
    expect(source).toContain("<OptimizerLogView />");
    // 官方控制台组件不得再进入优化器，否则两个 Tab 又会显示同一份日志。
    expect(source).not.toContain("ConsoleLogClient");
  });
});
