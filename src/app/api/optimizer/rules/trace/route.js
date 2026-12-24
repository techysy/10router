// traceId 时间线 API：聚合错误事件表记录与当前控制台缓冲中的相关日志行。
import { NextResponse } from "next/server";
import { listErrorEventsByTraceId } from "@/lib/optimizer/ruleRepository.js";
import { getConsoleLogEntries } from "@/lib/consoleLogBuffer.js";
import { parseRuleEngineLine } from "@/lib/optimizer/ruleEngineLog.js";

// 强制按请求读取最新数据。
export const dynamic = "force-dynamic";

// GET：?traceId=xxx 返回该 traceId 的错误事件与匹配日志行。
export async function GET(request) {
  try {
    // 读取 traceId 参数。
    const { searchParams } = new URL(request.url);
    const traceId = String(searchParams.get("traceId") || "").trim();
    // 缺少 traceId 返回 400。
    if (!traceId) return NextResponse.json({ error: "traceId 不能为空" }, { status: 400 });
    // 查询数据库错误事件（可能尚未写入，返回空数组）。
    const events = await listErrorEventsByTraceId(traceId, 200);
    // 扫描最近控制台缓冲行，匹配包含 traceId 的日志。
    const logLines = getConsoleLogEntries(5000)
      .map((entry) => String(entry.line || ""))
      .filter((line) => line.includes(traceId))
      .slice(-200)
      .map((line) => {
        // 尝试解析规则引擎结构化字段。
        const parsed = parseRuleEngineLine(line);
        // 返回解析结果或原始行。
        return parsed ? { prefix: parsed.prefix, fields: parsed.fields, raw: line } : { prefix: null, fields: null, raw: line };
      });
    // 返回时间线数据。
    return NextResponse.json({ ok: true, traceId, events, logs: logLines });
  } catch (error) {
    // 统一错误返回。
    return NextResponse.json({ error: error?.message || "读取 traceId 时间线失败" }, { status: 500 });
  }
}
