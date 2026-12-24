// 规则命中统计与误伤审计 API：汇总规则命中/误伤率、待审队列与未知签名。
import { NextResponse } from "next/server";
import { listErrorRules, flushHitCounters, listManagementEvents } from "@/lib/optimizer/ruleRepository.js";
import { listUnknownSignatures } from "@/lib/db/repos/unknownSignaturesRepo.js";

// 强制按请求读取最新数据。
export const dynamic = "force-dynamic";

// 计算单条规则误伤率（命中为 0 时按 0 处理）。
function withFalsePositiveRate(rule) {
  // 命中总数。
  const hits = Number(rule.hitCount) || 0;
  // 误伤数。
  const falsePositives = Number(rule.falsePositiveCount) || 0;
  // 计算误伤率并保留四位小数。
  const falsePositiveRate = hits > 0 ? Math.round((falsePositives / hits) * 10000) / 10000 : 0;
  // 返回带误伤率的规则对象。
  return { ...rule, falsePositiveRate };
}

// GET：返回规则审计汇总、待审队列与未知签名列表。
export async function GET() {
  try {
    // 查询前先把进程内累计的命中计数刷盘，避免调度器 60 秒间隙内看到 hitCount=0。
    await flushHitCounters().catch(() => {});
    // 查询全部错误签名规则（含归档，最多 500 条）。
    const rulesRaw = await listErrorRules({ limit: 500 });
    // 附加误伤率。
    const rules = rulesRaw.map(withFalsePositiveRate);
    // 按状态统计数量。
    const active = rules.filter((rule) => rule.status === "active").length;
    const decaying = rules.filter((rule) => rule.status === "decaying").length;
    const pendingReview = rules.filter((rule) => rule.status === "pending_review").length;
    const archived = rules.filter((rule) => rule.status === "archived").length;
    // 汇总命中与误伤总数。
    const totalHits = rules.reduce((sum, rule) => sum + (Number(rule.hitCount) || 0), 0);
    const totalFalsePositives = rules.reduce((sum, rule) => sum + (Number(rule.falsePositiveCount) || 0), 0);
    // 总误伤率。
    const overallFalsePositiveRate = totalHits > 0 ? Math.round((totalFalsePositives / totalHits) * 10000) / 10000 : 0;
    // 按命中数倒序取高命中规则用于审计展示。
    const topHits = [...rules].sort((left, right) => (Number(right.hitCount) || 0) - (Number(left.hitCount) || 0)).slice(0, 20);
    // 待审队列：pending_review 规则。
    const reviewQueue = rules.filter((rule) => rule.status === "pending_review");
    // 查询未知签名队列（最多 100 条）。
    const unknownRaw = await listUnknownSignatures({ limit: 100 });
    // 查询最近的人工规则变更审计（谁、何时、改了什么）。
    const managementEvents = await listManagementEvents(100).catch(() => []);
    // 精简未知签名字段供前端展示。
    const unknownSignatures = unknownRaw.map((item) => ({
      signature: item.signature,
      provider: item.provider,
      statusCode: item.statusCode,
      count: Number(item.count) || 0,
      queueStatus: item.queueStatus,
      // AI 归纳尝试次数与最后尝试时间，便于前端展示与判断是否已停止识别。
      aiAttemptCount: Number(item.aiAttemptCount) || 0,
      lastAiAttemptAt: item.lastAiAttemptAt,
      firstSeen: item.firstSeen,
      lastSeen: item.lastSeen,
      // 样本原始日志行，供“复制日志”按钮使用。
      sampleLines: Array.isArray(item.sampleLines) ? item.sampleLines : [],
    }));
    // 返回审计结果。
    return NextResponse.json({
      ok: true,
      generatedAt: new Date().toISOString(),
      totals: { rules: rules.length, active, decaying, pendingReview, archived, totalHits, totalFalsePositives, overallFalsePositiveRate },
      topHits,
      reviewQueue,
      unknownSignatures,
      // 规则管理审计：编辑/启停/删除/清空/恢复默认。
      managementEvents,
    });
  } catch (error) {
    // 统一错误返回。
    return NextResponse.json({ error: error?.message || "读取规则审计数据失败" }, { status: 500 });
  }
}
