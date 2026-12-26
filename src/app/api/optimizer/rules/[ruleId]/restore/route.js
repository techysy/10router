// 恢复默认：把规则首次人工编辑前的字段快照写回，并重新启用规则。
import { NextResponse } from "next/server";
import { restoreRuleDefaults } from "@/lib/optimizer/ruleRepository.js";
import { refreshRulesAfterMutation, resolveRuleActor } from "@/lib/optimizer/ruleManagement.js";

// 强制按请求读取最新数据。
export const dynamic = "force-dynamic";

// POST：恢复指定规则的默认管理字段。
export async function POST(_request, context) {
  try {
    // 读取路由参数。
    const params = await context?.params;
    const ruleId = params?.ruleId;
    // 解析操作者。
    const actor = await resolveRuleActor();
    // 执行恢复默认。
    const result = await restoreRuleDefaults(ruleId, { actor });
    // 失败原因映射状态码。
    if (!result.ok) {
      const status = result.reason === "not_found" ? 404 : result.reason === "builtin_protected" || result.reason === "no_customization" || result.reason === "rule_key_conflict" ? 409 : 400;
      return NextResponse.json({ ok: false, error: result.reason, rule: result.rule || null }, { status });
    }
    // 恢复后清理旧冷却并刷新快照。
    await refreshRulesAfterMutation({ ruleIds: [ruleId] });
    // 返回恢复后的规则。
    return NextResponse.json({ ok: true, rule: result.rule });
  } catch (error) {
    // 统一错误返回。
    return NextResponse.json({ ok: false, error: error?.message || "恢复默认失败" }, { status: 500 });
  }
}
