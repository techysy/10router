// 一键清空学习规则：只删除模板/实时解析/AI 生成的错误规则，内置 auto:* 与用户规则保留。
import { NextResponse } from "next/server";
import { clearLearnedErrorRules } from "@/lib/optimizer/ruleRepository.js";
import { refreshRulesAfterMutation, resolveRuleActor } from "@/lib/optimizer/ruleManagement.js";

// 强制按请求读取最新数据。
export const dynamic = "force-dynamic";

// POST：清空学习规则；需要显式 confirm=true，避免误触清空。
export async function POST(request) {
  try {
    // 解析请求体。
    const body = await request.json().catch(() => ({}));
    // 缺少确认标记时拒绝执行。
    if (body?.confirm !== true) {
      return NextResponse.json({ ok: false, error: "confirm_required", message: "清空学习规则需要 confirm=true" }, { status: 400 });
    }
    // 解析操作者。
    const actor = await resolveRuleActor();
    // 执行清空。
    const result = await clearLearnedErrorRules({ actor });
    // 清空后清理旧冷却并刷新快照，下一次请求重新读规则。
    await refreshRulesAfterMutation({ ruleIds: result.ruleIds });
    // 返回删除数量。
    return NextResponse.json({ ok: true, deleted: result.deleted });
  } catch (error) {
    // 统一错误返回。
    return NextResponse.json({ ok: false, error: error?.message || "清空学习规则失败" }, { status: 500 });
  }
}
