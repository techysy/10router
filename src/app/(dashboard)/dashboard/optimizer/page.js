// 自动优化模块页面入口。
import OptimizerClient from "./OptimizerClient";

// 服务端页面只负责挂载客户端交互组件。
export default function OptimizerPage() {
  // 返回客户端面板。
  return <OptimizerClient />;
}
