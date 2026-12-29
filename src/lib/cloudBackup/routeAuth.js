// /api/cloud-backup/* 的路由级鉴权：与 /api/settings/database/import-usage 同款。
// 外层 dashboardGuard 已对 /api/* 做 deny-by-default；这里再支持 CLI/脚本用
// x-10r-password 或虚拟代理 key 直接调用，无需浏览器会话。
import { cookies } from "next/headers";
import { verifyDashboardPassword, getDashboardAuthSession } from "@/lib/auth/dashboardSession";
import { readCliToken, readDashboardPassword } from "@/lib/auth/authHeaders";
import { getSettings, validateApiKey } from "@/lib/localDb";

export async function isCloudBackupAuthorized(request) {
  // CLI token — value already validated by the dashboard guard middleware.
  if (readCliToken(request)) return true;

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

  // Virtual proxy key (sk-…) — plugins can reuse the keys they already hold.
  const authHeader = request.headers.get("authorization") || "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (bearer && (await validateApiKey(bearer))) return true;

  return false;
}
