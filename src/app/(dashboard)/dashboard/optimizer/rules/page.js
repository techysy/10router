// 规则引擎已合并到智能路由页签；旧地址直接重定向，不再提供独立页面。
import { redirect } from "next/navigation";

// 服务端重定向到智能路由的规则引擎页签。
export default function OptimizerRulesPage() {
  redirect("/dashboard/optimizer?tab=engine");
}
