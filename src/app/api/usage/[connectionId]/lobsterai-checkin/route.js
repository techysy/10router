import { getProviderConnectionById } from "@/lib/localDb";
import { claimLobsterAIDaily } from "@/sse/services/lobsteraiCheckin.js";

export const dynamic = "force-dynamic";

// POST /api/usage/[connectionId]/lobsterai-checkin — 连接卡「每日签到」按钮。
// 与后台调度器（lobsteraiCheckin）同一份实现：context.state.claimedToday 门控，
// 已签不重复打 check_in。
export async function POST(request, { params }) {
  try {
    const { connectionId } = await params;
    const connection = await getProviderConnectionById(connectionId);
    if (!connection) return Response.json({ error: "Connection not found" }, { status: 404 });
    if (connection.provider !== "lobsterai") {
      return Response.json({ error: "Daily check-in is only available for LobsterAI connections." }, { status: 400 });
    }
    return Response.json(await claimLobsterAIDaily(connection));
  } catch (error) {
    return Response.json({ claimed: false, outcome: "failed", message: error?.message || "签到失败" }, { status: 500 });
  }
}
