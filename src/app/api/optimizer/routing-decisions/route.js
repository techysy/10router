// 路由决策与结果账本查询接口：只读查询 + 裁剪（DELETE）。
// 数据由 routingDecisionTrace 在请求结束时异步写入 SQLite，这里只负责读取与聚合。
import { NextResponse } from "next/server";
import {
  listRoutingDecisions, summarizeRoutingDecisions, countRoutingDecisions, pruneRoutingDecisions,
} from "@/lib/db/repos/routingDecisionsRepo.js";

// 每次读取实时账本，避免 Next 缓存旧的决策数据。
export const dynamic = "force-dynamic";

// GET /api/optimizer/routing-decisions?sinceMinutes=60&comboName=...&outcome=...&limit=200
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const sinceMinutes = Number(searchParams.get("sinceMinutes"));
  const sinceMsRaw = Number(searchParams.get("sinceMs"));
  // sinceMinutes 优先：换算成毫秒起点；否则接受显式 sinceMs。
  const sinceMs = Number.isFinite(sinceMinutes) && sinceMinutes > 0
    ? Date.now() - sinceMinutes * 60_000
    : (Number.isFinite(sinceMsRaw) && sinceMsRaw > 0 ? sinceMsRaw : undefined);
  const options = {
    sinceMs,
    comboName: searchParams.get("comboName") || undefined,
    outcome: searchParams.get("outcome") || undefined,
    kind: searchParams.get("kind") || undefined,
    limit: Number(searchParams.get("limit")) || 200,
  };
  const [decisions, summary, totalRows] = await Promise.all([
    listRoutingDecisions(options),
    summarizeRoutingDecisions(options),
    countRoutingDecisions(),
  ]);
  return NextResponse.json({ decisions, summary, totalRows });
}

// DELETE /api/optimizer/routing-decisions?keepHours=168&maxRows=50000
// 用于手动裁剪账本；不传参数时按默认保留期（7 天）裁剪。
export async function DELETE(request) {
  const { searchParams } = new URL(request.url);
  const keepHours = Number(searchParams.get("keepHours"));
  const maxRows = Number(searchParams.get("maxRows"));
  const result = await pruneRoutingDecisions({
    ...(Number.isFinite(keepHours) && keepHours > 0 ? { keepMs: keepHours * 3600_000 } : {}),
    ...(Number.isFinite(maxRows) && maxRows > 0 ? { maxRows: Math.floor(maxRows) } : {}),
  });
  return NextResponse.json({ ...result, totalRows: await countRoutingDecisions() });
}
