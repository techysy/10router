import { NextResponse } from "next/server";
import { isCloudBackupAuthorized } from "@/lib/cloudBackup/routeAuth";
import { restoreCloudBackup } from "@/lib/cloudBackup/service";

// POST /api/cloud-backup/restore — 从指定云端恢复最新快照并整库覆盖本地配置
// 需 body { provider, confirm: true }：本地配置会被云端快照全量覆盖（云端备份连接本身保留）。
export async function POST(request) {
  try {
    if (!(await isCloudBackupAuthorized(request))) {
      return NextResponse.json({ error: "Invalid password" }, { status: 401 });
    }
    const body = await request.json().catch(() => ({}));
    if (body?.confirm !== true) {
      return NextResponse.json(
        { error: "恢复操作需 confirm=true 确认（本地配置将被云端快照全量覆盖）" },
        { status: 400 }
      );
    }
    const data = await restoreCloudBackup(body?.provider || "");
    return NextResponse.json({ success: true, ...data });
  } catch (error) {
    console.log("Error restoring cloud backup:", error);
    return NextResponse.json(
      { error: error?.message || "Failed to restore cloud backup" },
      { status: error?.status || 400 }
    );
  }
}
