// 规则单行测试器 API：对单条事件验证草稿或已存规则是否命中及计算决策。
import { NextResponse } from "next/server";
import { normalizeErrorSignature } from "@/lib/optimizer/errorSignature.js";
import { resolveBestRule } from "@/lib/optimizer/ruleMatcher.js";
import { buildRuleDecision } from "@/lib/optimizer/ruleEngine.js";
import { getErrorRuleById } from "@/lib/optimizer/ruleRepository.js";
import { normalizeDraftRule } from "@/lib/optimizer/ruleDraft.js";

// 强制按请求读取最新数据。
export const dynamic = "force-dynamic";

// POST：body: { ruleId? | rule?: {...}, event: { provider, status, body|rawText, headers, model, attempt } }。
export async function POST(request) {
  try {
    // 解析请求体。
    const body = await request.json().catch(() => ({}));
    // 取得待测规则：优先 ruleId 读取已存规则，否则规范化草稿。
    let rule = null;
    if (body.ruleId) {
      // 查询已存规则。
      const stored = await getErrorRuleById(String(body.ruleId));
      if (!stored) return NextResponse.json({ error: "规则不存在" }, { status: 404 });
      rule = stored;
    } else {
      // 校验草稿规则。
      const normalizedRule = normalizeDraftRule(body.rule || body);
      if (!normalizedRule.ok) return NextResponse.json({ error: "规则字段不合法", errors: normalizedRule.errors }, { status: 400 });
      rule = normalizedRule.rule;
    }
    // 事件输入校验。
    const eventInput = body.event && typeof body.event === "object" ? body.event : null;
    if (!eventInput) return NextResponse.json({ error: "event 不能为空" }, { status: 400 });
    if (!eventInput.provider) return NextResponse.json({ error: "event.provider 必填" }, { status: 400 });
    // 归一化事件签名。
    const normalized = normalizeErrorSignature({
      provider: eventInput.provider,
      status: eventInput.status,
      headers: eventInput.headers,
      body: eventInput.body,
      rawText: eventInput.rawText || eventInput.rawLine || eventInput.message,
      nowMs: Number.isFinite(Number(eventInput.nowMs)) ? Number(eventInput.nowMs) : undefined,
    });
    // 匹配规则并取得冲突列表。
    const { rule: matchedRule, conflicts } = resolveBestRule([rule], { ...normalized, headers: eventInput.headers });
    // 未命中直接返回。
    if (!matchedRule) {
      return NextResponse.json({ ok: true, matched: false, rule: null, decision: null, signature: normalized.signature, normalized, conflicts });
    }
    // 命中后计算决策（cooldown 会按类别配置计算时长）。
    const decision = await buildRuleDecision(matchedRule, normalized, {
      nowMs: Number.isFinite(Number(eventInput.nowMs)) ? Number(eventInput.nowMs) : Date.now(),
      attempt: Number(eventInput.attempt) || 0,
    });
    // 返回测试结果。
    return NextResponse.json({ ok: true, matched: true, rule: matchedRule, decision, signature: normalized.signature, normalized, conflicts });
  } catch (error) {
    // 统一错误返回。
    return NextResponse.json({ error: error?.message || "规则测试失败" }, { status: 500 });
  }
}
