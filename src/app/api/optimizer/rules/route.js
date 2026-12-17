// 规则列表与用户规则创建 API：读取 error_signature 规则，或由用户通过结构化条件创建/更新规则。
import { NextResponse } from "next/server";
import { listErrorRules, upsertRule } from "@/lib/optimizer/ruleRepository.js";
import { INDUCTION_CATEGORIES } from "@/lib/optimizer/ruleInduction.js";

// 强制按请求读取最新数据，不缓存规则列表。
export const dynamic = "force-dynamic";

// 用户规则允许的动作集合（含手动高风险动作）。
const USER_RULE_ACTIONS = ["cooldown", "avoid", "prefer", "exclude", "excludeAll", "observe", "pause"];

// avoid 类用户规则默认分段衰减配置：每 6h ×0.5，3 步归零归档。
const AVOID_DECAY = { intervalMs: 6 * 60 * 60 * 1000, factor: 0.5, maxSteps: 3 };

// avoid 类最大 TTL：7 天。
const AVOID_MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// 校验并规范化用户提交的结构化匹配条件；禁止裸正则。
function normalizeMatch(input = {}) {
  // 错误列表。
  const errors = [];
  // 禁止裸正则字段。
  if (input.bodyRegex || input.regex) errors.push("body_regex_forbidden");
  // status 只接受 4xx/5xx 整数数组。
  const status = Array.isArray(input.status) ? input.status.map((value) => Number(value)).filter((value) => Number.isInteger(value) && value >= 400 && value <= 599) : [];
  // 字符串数组字段统一裁剪并限制数量。
  const toStrList = (value) => (Array.isArray(value) ? value.map((item) => String(item || "").trim()).filter(Boolean).slice(0, 10) : []);
  const bodyContains = toStrList(input.bodyContains);
  const bodyNotContains = toStrList(input.bodyNotContains);
  const headerContains = toStrList(input.headerContains);
  // 至少需要一个有效条件，避免匹配全部请求的规则。
  if (!status.length && !bodyContains.length && !headerContains.length) errors.push("match_condition_required");
  // 返回校验结果。
  if (errors.length) return { ok: false, errors };
  return { ok: true, match: { status, bodyContains, bodyNotContains, headerContains } };
}

// GET：按状态/供应商/类别查询错误规则列表。
export async function GET(request) {
  try {
    // 解析查询参数。
    const { searchParams } = new URL(request.url);
    // 状态支持逗号分隔多值。
    const statusParam = searchParams.get("status");
    const status = statusParam ? statusParam.split(",").map((item) => item.trim()).filter(Boolean) : null;
    // 查询规则列表。
    const rules = await listErrorRules({
      status,
      provider: searchParams.get("provider") || null,
      category: searchParams.get("category") || null,
      limit: searchParams.get("limit"),
    });
    // 汇总各状态数量便于面板展示。
    const counts = {};
    for (const rule of rules) counts[rule.status] = (counts[rule.status] || 0) + 1;
    // 返回列表与统计。
    return NextResponse.json({ rules, counts });
  } catch (error) {
    // 统一错误返回。
    return NextResponse.json({ error: error?.message || "读取规则失败" }, { status: 500 });
  }
}

// POST：用户创建/更新结构化规则（namespace=user，自动规则不可覆盖）。
export async function POST(request) {
  try {
    // 解析请求体。
    const body = await request.json().catch(() => ({}));
    // 必填字段校验。
    const provider = String(body.provider || "").trim();
    const category = String(body.category || "").trim();
    const action = String(body.action || "").trim();
    if (!provider || !category || !action) return NextResponse.json({ error: "provider/category/action 必填" }, { status: 400 });
    // 类别与动作白名单校验。
    if (!INDUCTION_CATEGORIES.includes(category)) return NextResponse.json({ error: `category 不合法：${category}` }, { status: 400 });
    if (!USER_RULE_ACTIONS.includes(action)) return NextResponse.json({ error: `action 不合法：${action}` }, { status: 400 });
    // 校验结构化匹配条件。
    const matchCheck = normalizeMatch(body.match || {});
    if (!matchCheck.ok) return NextResponse.json({ error: "匹配条件不合法", errors: matchCheck.errors }, { status: 400 });
    // 数值字段校验（可选）。
    const weight = body.weight != null ? Number(body.weight) : null;
    if (weight != null && (!Number.isFinite(weight) || weight < 0)) return NextResponse.json({ error: "weight 必须是非负数字" }, { status: 400 });
    const ttlMs = body.ttlMs != null ? Number(body.ttlMs) : null;
    const maxTtlMs = body.maxTtlMs != null ? Number(body.maxTtlMs) : action === "avoid" ? AVOID_MAX_TTL_MS : null;
    // 用户规则：namespace=user，source=user；exclude 类由用户显式创建可直接 active，但默认仍走 pending_review 除非 confirm=true。
    const status = action === "exclude" || action === "excludeAll" ? (body.confirm === true ? "active" : "pending_review") : "active";
    // 写入规则表（ruleKey 幂等）。
    const result = await upsertRule({
      provider,
      category,
      action,
      matchJson: matchCheck.match,
      extractJson: body.extract || {},
      decayJson: action === "avoid" ? (body.decay || AVOID_DECAY) : (body.decay || null),
      ttlMs,
      maxTtlMs,
      weight: weight ?? (action === "avoid" || action === "prefer" ? 100 : null),
      confidence: body.confidence != null ? Number(body.confidence) : 1,
      namespace: "user",
      source: "user",
      status,
      signature: body.signature || null,
      evidenceJson: body.evidence ? { note: body.evidence } : null,
      version: body.version,
    });
    // upsert 拒绝时按原因返回。
    if (!result.ok) {
      const code = result.reason === "archive_cooldown" ? 409 : result.reason === "version_conflict" ? 409 : 400;
      return NextResponse.json({ error: result.reason, existing: result.existing || null }, { status: code });
    }
    // 返回创建/更新后的规则。
    return NextResponse.json({ ok: true, action: result.action, rule: result.rule }, { status: result.action === "created" ? 201 : 200 });
  } catch (error) {
    // 统一错误返回。
    return NextResponse.json({ error: error?.message || "创建规则失败" }, { status: 500 });
  }
}
