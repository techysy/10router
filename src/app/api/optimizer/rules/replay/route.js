// 规则批量回放 API：在最近日志事件上回放草稿或已存规则，计算命中/误伤率并给出上线判定。
import path from "node:path";
import { NextResponse } from "next/server";
import { getDataDir } from "@/lib/dataDir.js";
import { getConsoleLogEntries } from "@/lib/consoleLogBuffer.js";
import { collectColdStartEvents, aggregateColdStartSignatures } from "@/lib/optimizer/coldStartJob.js";
import { verifyRuleReplay } from "@/lib/optimizer/replayVerifier.js";
import { getErrorRuleById } from "@/lib/optimizer/ruleRepository.js";
import { normalizeDraftRule } from "@/lib/optimizer/ruleDraft.js";

// 强制按请求读取最新数据。
export const dynamic = "force-dynamic";

// POST：body: { ruleId? | rule?: {...}, hours?/days?, providers?, models?, sampleRate?, maxEvents?, minHits?, maxFalsePositiveRate? }。
export async function POST(request) {
  try {
    // 解析请求体。
    const body = await request.json().catch(() => ({}));
    // 取得待回放规则。
    let rule = null;
    if (body.ruleId) {
      // 读取已存规则。
      const stored = await getErrorRuleById(String(body.ruleId));
      if (!stored) return NextResponse.json({ error: "规则不存在" }, { status: 404 });
      rule = stored;
    } else {
      // 校验草稿规则。
      const normalizedRule = normalizeDraftRule(body.rule || body);
      if (!normalizedRule.ok) return NextResponse.json({ error: "规则字段不合法", errors: normalizedRule.errors }, { status: 400 });
      rule = normalizedRule.rule;
    }
    // 时间范围参数校验。
    const hours = body.hours == null || body.hours === "" ? null : Number(body.hours);
    const days = body.days == null || body.days === "" ? 3 : Number(body.days);
    if (hours != null && (!Number.isInteger(hours) || hours < 1 || hours > 12)) {
      return NextResponse.json({ error: "小时范围必须是 1～12 之间的整数" }, { status: 400 });
    }
    if (!Number.isInteger(days) || days < 1 || days > 14) {
      return NextResponse.json({ error: "日志范围必须是 1～14 之间的整数" }, { status: 400 });
    }
    // 读取日志目录与实时缓冲行。
    const logDir = path.join(getDataDir(), "logs");
    const liveLines = getConsoleLogEntries(2000).map((entry) => entry.line);
    // 收集范围内事件。
    const events = await collectColdStartEvents({
      logDir,
      hours,
      days,
      liveLines,
      providers: Array.isArray(body.providers) ? body.providers : null,
      models: Array.isArray(body.models) ? body.models : null,
    });
    // 归一化并按签名聚合（拿到回放用事件列表）。
    const { normalizedEvents } = aggregateColdStartSignatures(events, {
      providers: Array.isArray(body.providers) ? body.providers : null,
      models: Array.isArray(body.models) ? body.models : null,
    });
    // 回放参数：默认全量抽样（上限 maxEvents），可通过 sampleRate 调整。
    const sampleRate = body.sampleRate != null && Number.isFinite(Number(body.sampleRate)) ? Number(body.sampleRate) : 1;
    // 执行回放验证。
    const replay = verifyRuleReplay({
      rule,
      events: normalizedEvents,
      excludeSignatures: [],
      excludeEventIds: [],
      sampleRate,
      maxEvents: body.maxEvents != null ? Number(body.maxEvents) : 10000,
      minHits: body.minHits != null ? Number(body.minHits) : 3,
      maxFalsePositiveRate: body.maxFalsePositiveRate != null ? Number(body.maxFalsePositiveRate) : 0.05,
    });
    // 返回回放结果。
    return NextResponse.json({ ok: true, replay, totalEvents: events.length, normalizedEvents: normalizedEvents.length, rule });
  } catch (error) {
    // 统一错误返回。
    return NextResponse.json({ error: error?.message || "批量回放失败" }, { status: 500 });
  }
}
