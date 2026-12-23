import { NextResponse } from "next/server";

/**
 * POST /api/oauth/codebuddy-intl/checkin
 * Trigger a manual CodeBuddy International daily check-in for all eligible
 * codebuddy-intl connections (including manually disabled ones), and return per-account results.
 *
 * Sibling of the CN route (`/api/oauth/codebuddy-cn/checkin`): same contract,
 * same "never touches tokens" rule — only a per-account status string
 * ("checked-in" / "already" / "no-activity" / "failed") leaves this route.
 */
export async function POST() {
  try {
    const { runCodebuddyIntlCheckinTick } = await import(
      "@/sse/services/codebuddyCheckin.js"
    );
    const results = await runCodebuddyIntlCheckinTick();
    return NextResponse.json({ success: true, results });
  } catch (error) {
    console.log("Error running CodeBuddy Intl check-in:", error.message);
    return NextResponse.json(
      { success: false, error: error.message },
      { status: 500 }
    );
  }
}
