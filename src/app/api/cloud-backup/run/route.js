import { NextResponse } from "next/server";
import { isCloudBackupAuthorized } from "@/lib/cloudBackup/routeAuth";
import { runCloudBackup } from "@/lib/cloudBackup/service";

// POST /api/cloud-backup/run — 立即备份
// body.provider 省略时备份全部已启用的 provider；指定时只备份那一家。
export async function POST(request) {
  try {
    if (!(await isCloudBackupAuthorized(request))) {
      return NextResponse.json({ error: "Invalid password" }, { status: 401 });
    }
    const body = await request.json().catch(() => ({}));
    const data = await runCloudBackup(body?.provider || "");
    return NextResponse.json({ success: data.success, ...data });
  } catch (error) {
    console.log("Error running cloud backup:", error);
    return NextResponse.json(
      { error: error?.message || "Failed to run cloud backup" },
      { status: error?.status || 400 }
    );
  }
}
