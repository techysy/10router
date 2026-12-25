import { NextResponse } from "next/server";
import { getSettings } from "@/lib/localDb";
import { CHECKIN_ITEM_MAP, CHECKIN_ITEMS, getCheckinStatusSnapshot } from "@/sse/services/checkinStatus.js";

export const dynamic = "force-dynamic";
export const revalidate = 0;

let activeRun = null;

async function runSingleCheckinItem(itemKey, { force = false } = {}) {
  const skip = !force;
  switch (itemKey) {
    case "minimax": {
      const { runMinimaxCheckinTick } = await import("@/sse/services/minimaxCheckin.js");
      return runMinimaxCheckinTick({ skipIfCheckedToday: skip });
    }
    case "trae": {
      const { runTraeCheckinTick } = await import("@/sse/services/traeCheckin.js");
      return runTraeCheckinTick({ skipIfCheckedToday: skip });
    }
    case "autoclaw": {
      const { runAutoclawCheckinTick } = await import("@/sse/services/autoclawCheckin.js");
      return runAutoclawCheckinTick({ skipIfCheckedToday: skip });
    }
    case "lingxi": {
      const { runLingxiCheckinTick } = await import("@/sse/services/lingxiCheckin.js");
      return runLingxiCheckinTick({ skipIfCheckedToday: skip });
    }
    case "quwork": {
      const { runQuworkCheckinTick } = await import("@/sse/services/quworkCheckin.js");
      return runQuworkCheckinTick({ skipIfCheckedToday: skip });
    }
    case "lobsterai": {
      const { runLobsterAICheckinTick } = await import("@/sse/services/lobsteraiCheckin.js");
      return runLobsterAICheckinTick({ skipIfCheckedToday: skip });
    }
    case "codebuddy-cn": {
      const { runCodebuddyCheckinTick, __internals } = await import("@/sse/services/codebuddyCheckin.js");
      const memo = await __internals.getDoneMap();
      const res = await runCodebuddyCheckinTick({
        skipIfCheckedToday: skip,
        memo: skip ? memo : undefined,
      });
      if (skip) await __internals.persistDoneMap();
      return res;
    }
    case "codebuddy-intl": {
      const { runCodebuddyIntlCheckinTick, __internals } = await import("@/sse/services/codebuddyCheckin.js");
      const memo = await __internals.getIntlDoneMap();
      const res = await runCodebuddyIntlCheckinTick({
        memo: skip ? memo : undefined,
      });
      if (skip) await __internals.persistIntlDoneMap();
      return res;
    }
    case "codebuddy-cn-compensation": {
      const { runCodebuddyCompensationTick, __internals } = await import("@/sse/services/codebuddyCheckin.js");
      const memo = await __internals.getCompensationDoneMap();
      const res = await runCodebuddyCompensationTick({
        memo: skip ? memo : undefined,
      });
      if (skip) await __internals.persistCompensationDoneMap();
      return res;
    }
    case "zcode-cn-campaign": {
      const { runZcodeCampaignTick } = await import("@/sse/services/zcodeCampaignClaim.js");
      return runZcodeCampaignTick({
        skipIfCheckedToday: skip,
        force,
        source: force ? "manual" : "auto",
      });
    }
    case "meoo": {
      const { runMeooCheckinTick } = await import("@/sse/services/meooCheckin.js");
      return runMeooCheckinTick({ skipIfCheckedToday: skip });
    }
    case "qoder": {
      const { runQoderCheckinTick } = await import("@/sse/services/qoderCheckin.js");
      return runQoderCheckinTick({ skipIfCheckedToday: skip });
    }
    case "xiaohuanxiong": {
      const { runXiaohuanxiongCheckinTick } = await import("@/sse/services/xiaohuanxiongCheckin.js");
      return runXiaohuanxiongCheckinTick({ skipIfCheckedToday: skip });
    }
    case "loomy": {
      const { runLoomyCheckinTick } = await import("@/sse/services/loomyCheckin.js");
      return runLoomyCheckinTick({ skipIfCheckedToday: skip });
    }
    default:
      return [];
  }
}

/**
 * POST /api/checkin/run
 *
 * Manual trigger / retry for the Experimental page's check-in status dashboard.
 * Body: { itemKey?: string, force?: boolean }
 *   - With itemKey: runs that one automation (even if its auto toggle is off).
 *   - Without itemKey: runs all currently enabled daily automations.
 *   - force defaults to false (skip accounts already confirmed done today).
 */
export async function POST(request) {
  if (activeRun) {
    return NextResponse.json(
      { success: false, error: "A check-in run is already in progress" },
      { status: 409, headers: { "Cache-Control": "no-store" } }
    );
  }

  let body = {};
  try {
    body = (await request.json()) || {};
  } catch {
    body = {};
  }

  const itemKey = typeof body.itemKey === "string" && body.itemKey.trim() ? body.itemKey.trim() : null;
  const force = body.force === true;

  if (itemKey && !CHECKIN_ITEM_MAP.has(itemKey)) {
    return NextResponse.json(
      { success: false, error: `Unknown check-in item: ${itemKey}` },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }

  const job = (async () => {
    const settings = (await getSettings().catch(() => ({}))) || {};
    const targetKeys = itemKey
      ? [itemKey]
      : CHECKIN_ITEMS.filter((it) => it.slice !== "standalone" && settings[it.settingKey] === true).map((it) => it.key);

    const ranKeys = [];
    const errors = {};
    for (const key of targetKeys) {
      ranKeys.push(key);
      try {
        await runSingleCheckinItem(key, { force });
      } catch (err) {
        errors[key] = err?.message || String(err);
      }
    }

    const snapshot = await getCheckinStatusSnapshot();
    return { success: true, ranKeys, errors, snapshot };
  })();

  activeRun = job;
  try {
    const payload = await job;
    return NextResponse.json(payload, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json(
      { success: false, error: error?.message || "Failed to run check-in" },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  } finally {
    if (activeRun === job) activeRun = null;
  }
}
