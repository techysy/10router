// 规则变更后的运行时同步：清规则快照、清理旧规则冷却、让下一次请求重新读库。
import { clearProviderRateLimit, listProviderRateLimits } from "open-sse/services/modelRateLimitCooldown.js";
import { refreshOptimizerRuntime } from "@/sse/services/optimizerRuntime.js";
import { refreshRuleSnapshot, resetRuleSnapshot } from "./ruleEngine.js";

// 清理由指定规则写入的供应商/模型冷却，避免删除规则后仍被旧冷却窗口拦截。
function clearRuleCooldowns(ruleIds) {
  // 空集合不处理。
  if (!Array.isArray(ruleIds) || ruleIds.length === 0) return;
  // 规则 id 集合。
  const targets = new Set(ruleIds);
  // 遍历当前内存冷却记录；只清理最后写入者命中的规则，避免误清真实 429 冷却。
  for (const record of listProviderRateLimits({ includeSuccessOnly: true })) {
    if (record?.ruleId && targets.has(record.ruleId)) clearProviderRateLimit(record.provider);
  }
}

// 读取当前操作者；SSO 会话有邮箱/名称时优先使用，否则回退本地看板。
export async function resolveRuleActor() {
  try {
    // 动态导入，避免测试环境缺少 Next 请求上下文时影响模块加载。
    const [{ cookies }, { getDashboardAuthSession }] = await Promise.all([
      import("next/headers"),
      import("@/lib/auth/dashboardSession"),
    ]);
    // 读取看板登录 Cookie。
    const cookieStore = await cookies();
    const token = cookieStore?.get?.("auth_token")?.value;
    // 解析会话。
    const session = await getDashboardAuthSession(token);
    // 返回可识别身份。
    return session?.samlEmail || session?.oidcEmail || session?.samlName || session?.oidcName || "dashboard";
  } catch {
    // 本地无登录或测试环境统一记为 dashboard。
    return "dashboard";
  }
}

// 规则变更后的统一刷新：停用/删除/清空/编辑都走这里。
export async function refreshRulesAfterMutation(options = {}) {
  // 先清宿主规则快照，保证下一次 getRuleSnapshot 不会命中旧规则。
  resetRuleSnapshot();
  // 清理旧规则写入的冷却窗口。
  if (options.clearCooldowns !== false) clearRuleCooldowns(options.ruleIds);
  // 刷新请求路径运行时快照（失败时保留旧快照，下一次请求仍会重试）。
  await refreshOptimizerRuntime({ force: true }).catch(() => null);
  // 立即按数据库重建宿主规则快照，让删除后第一次请求就看不到旧规则。
  await refreshRuleSnapshot().catch(() => null);
}
