// 规则引擎页面入口：规则列表/详情 + 手动冷启动候选。
import RuleEngineClient from "./RuleEngineClient";

// 服务端页面只负责挂载客户端交互组件。
export default function OptimizerRulesPage() {
  // 返回客户端面板。
  return <RuleEngineClient />;
}
