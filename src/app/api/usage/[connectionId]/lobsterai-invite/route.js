import { getProviderConnectionById } from "@/lib/localDb";
import { withLobsterAIToken } from "@/sse/services/lobsteraiCheckin.js";

export const dynamic = "force-dynamic";

// LobsterAI 邀请有礼：
//   GET  → 邀请进度（邀请码 / 已邀请人数 / 阶段 / 奖励池），不创建邀请码
//   POST → 同上，但账号还没有邀请码时先 POST /api/invitation/code 生成（幂等）
// 返回 summary.share.text 为门户「复制邀请」同款文案。
async function handle(params, createCode) {
  const { connectionId } = await params;
  const connection = await getProviderConnectionById(connectionId);
  if (!connection) return Response.json({ error: "Connection not found" }, { status: 404 });
  if (connection.provider !== "lobsterai") {
    return Response.json({ error: "Invitations are only available for LobsterAI connections." }, { status: 400 });
  }
  const { getLobsterAIInviteSummary } = await import("open-sse/shared/lobsterai/account.js");
  const { resolveConnectionProxyConfig } = await import("@/lib/network/connectionProxy.js");
  const cfg = await resolveConnectionProxyConfig(connection.providerSpecificData);
  const proxyOptions = {
    connectionProxyEnabled: cfg.connectionProxyEnabled === true,
    connectionProxyUrl: cfg.connectionProxyUrl || "",
    connectionNoProxy: cfg.connectionNoProxy || "",
    vercelRelayUrl: cfg.vercelRelayUrl || "",
    strictProxy: cfg.strictProxy === true,
  };
  const summary = await withLobsterAIToken(
    connection,
    (token) => getLobsterAIInviteSummary(token, { createCode, proxyOptions }),
    { proxyOptions },
  );
  return Response.json({ success: true, ...summary });
}

export async function GET(request, { params }) {
  try {
    return await handle(params, false);
  } catch (error) {
    return Response.json({ success: false, error: error?.message || "读取邀请信息失败" }, { status: error?.status === 401 ? 401 : 500 });
  }
}

export async function POST(request, { params }) {
  try {
    return await handle(params, true);
  } catch (error) {
    return Response.json({ success: false, error: error?.message || "生成邀请码失败" }, { status: error?.status === 401 ? 401 : 500 });
  }
}
