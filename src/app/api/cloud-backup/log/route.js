import { NextResponse } from "next/server";
import { isCloudBackupAuthorized } from "@/lib/cloudBackup/routeAuth";
import { listLogs, clearLogs } from "@/lib/cloudBackup/store";

// GET /api/cloud-backup/log?limit=20&provider=turso — 备份/恢复记录（时间倒序）
export async function GET(request) {
  try {
    if (!(await isCloudBackupAuthorized(request))) {
      return NextResponse.json({ error: "Invalid password" }, { status: 401 });
    }
    const params = new URL(request.url).searchParams;
    const logs = await listLogs({ limit: params.get("limit") || 20, provider: params.get("provider") || "" });
    return NextResponse.json({ logs });
  } catch (error) {
    console.log("Error reading cloud backup log:", error);
    return NextResponse.json({ error: "Failed to read cloud backup log" }, { status: 500 });
  }
}

// DELETE /api/cloud-backup/log?provider=turso — 清空备份/恢复记录（可只清空某一家）
export async function DELETE(request) {
  try {
    if (!(await isCloudBackupAuthorized(request))) {
      return NextResponse.json({ error: "Invalid password" }, { status: 401 });
    }
    const provider = new URL(request.url).searchParams.get("provider") || "";
    const deleted = await clearLogs({ provider });
    return NextResponse.json({ success: true, deleted });
  } catch (error) {
    console.log("Error clearing cloud backup log:", error);
    return NextResponse.json({ error: "Failed to clear cloud backup log" }, { status: 500 });
  }
}
