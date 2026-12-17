// 规则详情 API：读取规则详情与生命周期事件；支持手动归档。
import { NextResponse } from "next/server";
import { getErrorRuleById, listRuleEvents, archiveRule } from "@/lib/optimizer/ruleRepository.js";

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
    // 目前只支持归档操作。
    if (body.status !== "archived") return NextResponse.json({ error: "仅支持 status=archived" }, { status: 400 });
    // 执行归档（不硬删，保留审计）。
    const result = await archiveRule(ruleId, body.reason || "manual");
    if (!result.ok) return NextResponse.json({ error: result.reason || "规则不存在" }, { status: 404 });
    // 返回归档后的规则。
    return NextResponse.json({ ok: true, rule: result.rule, alreadyArchived: result.alreadyArchived === true });
  } catch (error) {
    // 统一错误返回。
    return NextResponse.json({ error: error?.message || "归档规则失败" }, { status: 500 });
  }
}
