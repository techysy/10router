// 模型工具页面入口：只挂载客户端交互组件。
import ModelToolsClient from "./ModelToolsClient";

// 服务端页面只负责渲染客户端面板。
export default function ModelToolsPage() {
  return <ModelToolsClient />;
}
