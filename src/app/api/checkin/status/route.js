import { NextResponse } from "next/server";
import { getCheckinStatusSnapshot } from "@/sse/services/checkinStatus.js";

export const dynamic = "force-dynamic";
export const revalidate = 0;

/**
 * GET /api/checkin/status
 *
 * Returns a sanitized, credential-free snapshot of today's daily check-in /
 * credit-claim status across all 11 Experimental automations (plus CodeBuddy
 * CN compensation), including manually disabled connections (isActive: false)
 * and needs-reauth cooling markers.
 */
export async function GET() {
  try {
    const snapshot = await getCheckinStatusSnapshot();
    return NextResponse.json(snapshot, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    console.warn("[Checkin Status]", error?.message || error);
    return NextResponse.json(
      { error: error?.message || "Failed to load check-in status" },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
