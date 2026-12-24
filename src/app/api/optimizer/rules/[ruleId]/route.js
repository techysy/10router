// 规则详情 API：读取详情与生命周期事件；支持启停、安全编辑、删除、归档与待审通过。
import { NextResponse } from "next/server";
import {
  getErrorRuleById,
  listRuleEvents,
  archiveRule,
  approvePendingRule,
  setRuleEnabled,
  updateErrorRule,
  deleteErrorRule,
} from "@/lib/optimizer/ruleRepository.js";
import { refreshRulesAfterMutation, resolveRuleActor } from "@/lib/optimizer/ruleManagement.js";

// 强制按请求读取最新数据。
export const dynamic = "force-dynamic";

// 可编辑字段：出现任一字段即走“安全编辑”分支。
const EDIT_FIELDS = ["action", "cooldownMs", "category", "scope", "model", "provider"];

// 把仓储返回的失败原因映射为 HTTP 状态码。
function failureResponse(result, fallbackMessage) {
  const reason = result?.reason || "unknown_error";
  const status = reason === "not_found"
    ? 404
    : reason === "builtin_protected" || reason === "rule_key_conflict" || reason === "no_customization"
      ? 409
      : 400;
  return NextResponse.json({ error: reason, reason, rule: result?.rule || null, message: fallbackMessage }, { status });
}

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

// PATCH：启停 / 安全编辑 / 归档规则 / 审核待审规则。
export async function PATCH(request, context) {
  try {
    // 读取路由参数。
    const params = await context?.params;
    const ruleId = params?.ruleId;
    // 解析请求体。
    const body = await request.json().catch(() => ({}));
    // 统一记录操作者。
    const actor = await resolveRuleActor();
    // 安全编辑分支：动作/冷却/类别/作用域/供应商/模型。
    if (EDIT_FIELDS.some((field) => Object.prototype.hasOwnProperty.call(body, field))) {
      const result = await updateErrorRule(ruleId, body, { actor });
      if (!result.ok) return failureResponse(result, "规则编辑失败");
      // 编辑后清掉旧冷却并刷新快照，让新配置立即生效。
      await refreshRulesAfterMutation({ ruleIds: [ruleId] });
      return NextResponse.json({ ok: true, rule: result.rule });
    }
    // 启停分支：单条停用/启用，不写 7 天重建冷却。
    if (Object.prototype.hasOwnProperty.call(body, "enabled")) {
      const result = await setRuleEnabled(ruleId, body.enabled, { actor });
      if (!result.ok) return failureResponse(result, "规则启停失败");
      // 停用时清理旧冷却；启用时只需刷新快照。
      await refreshRulesAfterMutation({ ruleIds: [ruleId], clearCooldowns: result.rule?.enabled === false });
      return NextResponse.json({ ok: true, rule: result.rule, unchanged: result.unchanged === true });
    }
    // 归档操作：不硬删，保留审计。
    if (body.status === "archived") {
      // 执行归档。
      const result = await archiveRule(ruleId, body.reason || "manual");
      if (!result.ok) return NextResponse.json({ error: result.reason || "规则不存在" }, { status: 404 });
      // 状态变更后刷新运行时快照并清理旧冷却。
      await refreshRulesAfterMutation({ ruleIds: [ruleId] });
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
      // 状态变更后刷新运行时快照。
      await refreshRulesAfterMutation({ ruleIds: [ruleId], clearCooldowns: false });
      // 返回通过后的规则。
      return NextResponse.json({ ok: true, rule: result.rule });
    }
    // 其他状态不支持。
    return NextResponse.json({ error: "仅支持 enabled、编辑字段、status=archived 或 status=active" }, { status: 400 });
  } catch (error) {
    // 统一错误返回。
    return NextResponse.json({ error: error?.message || "更新规则失败" }, { status: 500 });
  }
}

// DELETE：单条删除学习/自动规则；内置 auto:* 模板受保护。
export async function DELETE(_request, context) {
  try {
    // 读取路由参数。
    const params = await context?.params;
    const ruleId = params?.ruleId;
    // 解析操作者。
    const actor = await resolveRuleActor();
    // 执行删除。
    const result = await deleteErrorRule(ruleId, { actor });
    if (!result.ok) return failureResponse(result, "删除规则失败");
    // 删除后清理旧冷却并刷新快照，下一次请求不再被该规则拦截。
    await refreshRulesAfterMutation({ ruleIds: [ruleId] });
    // 返回被删除的规则快照，供前端提示。
    return NextResponse.json({ ok: true, rule: result.rule });
  } catch (error) {
    // 统一错误返回。
    return NextResponse.json({ error: error?.message || "删除规则失败" }, { status: 500 });
  }
}
