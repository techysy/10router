// 规则详情 API：读取规则详情与生命周期事件；支持手动归档与待审规则通过。
import { NextResponse } from "next/server";
import { getErrorRuleById, listRuleEvents, archiveRule, approvePendingRule } from "@/lib/optimizer/ruleRepository.js";
import { refreshOptimizerRuntime } from "@/sse/services/optimizerRuntime.js";

// 强制按请求读取最新数据。
export const dynamic = "force-dynamic";

// GET：返回规则详情与最近生命周期事件。
export async function GET(_request, context) {
  try {
    // 读取路由参数（兼容 Next.js 15+ 异步 params）。
    const params = await context?.params;
    const ruleId = params?.ruleId;
    // 查询规则详情。
    const rule = await getErrorRuleById(ruleId);
    if (!rule) return NextResponse.json({ error: "规则不存在" }, { status: 404 });
    // 查询最近生命周期事件。
    const events = await listRuleEvents(ruleId, 50);
    // 返回详情与事件。
    return NextResponse.json({ rule, events });
  } catch (error) {
    // 统一错误返回。
    return NextResponse.json({ error: error?.message || "读取规则详情失败" }, { status: 500 });
  }
}

// PATCH：手动归档规则（body: { status: "archived", reason?: string }）。
export async function PATCH(request, context) {
  try {
    // 读取路由参数。
    const params = await context?.params;
    const ruleId = params?.ruleId;
    // 解析请求体。
    const body = await request.json().catch(() => ({}));
    // 归档操作：不硬删，保留审计。
    if (body.status === "archived") {
      // 执行归档。
      const result = await archiveRule(ruleId, body.reason || "manual");
      if (!result.ok) return NextResponse.json({ error: result.reason || "规则不存在" }, { status: 404 });
      // 状态变更后异步刷新运行时快照。
      refreshOptimizerRuntime({ force: true }).catch(() => {});
      // 返回归档后的规则。
      return NextResponse.json({ ok: true, rule: result.rule, alreadyArchived: result.alreadyArchived === true });
    }
    // 审核通过操作：仅 pending_review 规则可转 active。
    if (body.status === "active") {
      // 执行审核通过。
      const result = await approvePendingRule(ruleId, body.reason || "manual_approve");
      if (!result.ok) {
        // 不存在返回 404，状态不符返回 409。
        const status = result.reason === "not_found" ? 404 : 409;
        return NextResponse.json({ error: result.reason || "审核失败", rule: result.rule || null }, { status });
      }
      // 状态变更后异步刷新运行时快照。
      refreshOptimizerRuntime({ force: true }).catch(() => {});
      // 返回通过后的规则。
      return NextResponse.json({ ok: true, rule: result.rule });
    }
    // 其他状态不支持。
    return NextResponse.json({ error: "仅支持 status=archived 或 status=active" }, { status: 400 });
  } catch (error) {
    // 统一错误返回。
    return NextResponse.json({ error: error?.message || "归档规则失败" }, { status: 500 });
  }
}
