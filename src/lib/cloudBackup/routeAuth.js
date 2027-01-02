// /api/cloud-backup/* 的路由级鉴权：仅允许仪表盘登录会话、仪表盘密码、有效 CLI token
// 或 requireLogin=false 的零鉴权实例；虚拟代理 Key（Bearer sk-…）不得调用备份/恢复接口。
import { cookies } from "next/headers";
import { verifyDashboardPassword, getDashboardAuthSession } from "@/lib/auth/dashboardSession";
import { hasValidCliToken } from "@/lib/auth/cliToken";
import { readDashboardPassword } from "@/lib/auth/authHeaders";
import { getSettings } from "@/lib/localDb";

export async function isCloudBackupAuthorized(request) {
  // CLI token — 按值比对，不能只检查请求头存在（见 src/lib/auth/cliToken.js）。
  if (await hasValidCliToken(request)) return true;

  // Dashboard login session — no password re-entry for logged-in users.
  try {
    const cookieStore = await cookies();
    if (await getDashboardAuthSession(cookieStore.get("auth_token")?.value)) return true;
  } catch { /* no cookie context — fall through */ }

  // Zero-auth instances (requireLogin=false) intentionally skip passwords.
  try {
    const settings = await getSettings();
    if (settings?.requireLogin === false) return true;
  } catch { /* settings unavailable — keep verifying credentials */ }

  // Explicit dashboard password (same header as the database export/import).
  const password = readDashboardPassword(request);
  if (password && (await verifyDashboardPassword(password))) return true;

  return false;
}
