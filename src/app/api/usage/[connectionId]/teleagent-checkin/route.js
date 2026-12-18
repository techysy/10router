// TeleAgent 手动每日签到（门户 operationToken / Cookie）。
// 与自动调度无关：只有用户点击连接行里的「每日签到」才会触发。
import { getProviderConnectionById } from "@/lib/localDb";
import { checkinTeleagentConnection } from "@/sse/services/teleagentCheckin.js";

/**
 * POST /api/usage/[connectionId]/teleagent-checkin
 *
 * 契约：
 *   200 { status: "already", claimed: false, points: 0, message: "今日已签到" }
 *   200 { status: "checked-in", claimed: true, points: N, message: "签到成功，+N 积分" }
 *   200 { status: "failed", claimed: false, points: 0, message: 原因 }
 *   404 连接不存在；400 非 TeleAgent 连接。
 */
export async function POST(request, { params }) {
  try {
    const { connectionId } = await params;
    const connection = await getProviderConnectionById(connectionId);
    if (!connection) return Response.json({ error: "Connection not found" }, { status: 404 });
    if (connection.provider !== "teleagent") {
      return Response.json({ error: "Daily check-in is only available for TeleAgent connections." }, { status: 400 });
    }

    const result = await checkinTeleagentConnection(connection);
    // 续期已下线；即使旧服务实现回传了内部字段，也不能出站。
    delete result.refreshedCookie;
    return Response.json(result);
  } catch (error) {
    console.warn(`[TeleAgent Checkin] ${error.message}`);
    return Response.json({ error: error.message }, { status: 500 });
  }
}
