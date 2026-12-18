// 规则列表 API：只读查询 error_signature 规则；规则写入统一由实时解析/历史分析产生。
import { NextResponse } from "next/server";
import { listErrorRules, flushHitCounters } from "@/lib/optimizer/ruleRepository.js";

// 强制按请求读取最新数据，不缓存规则列表。
export const dynamic = "force-dynamic";

// GET：按状态/供应商/类别查询错误规则列表。
export async function GET(request) {
  try {
    // 查询前先把进程内累计的命中计数刷盘，避免调度器 60 秒间隙内看到 hitCount=0。
    await flushHitCounters().catch(() => {});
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
