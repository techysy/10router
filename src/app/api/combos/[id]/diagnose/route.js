import { NextResponse } from "next/server";
import { getComboById, getSettings } from "@/lib/localDb";
import { detectRequiredCapabilities } from "open-sse/services/combo.js";
import { loadGlobalDisabledSafe, loadNestedComboContext, resolveComboPlan } from "@/sse/services/comboDispatch.js";
import { runRouterDecisionWithMeta } from "@/sse/handlers/comboRouter.js";

export const dynamic = "force-dynamic";

// POST /api/combos/[id]/diagnose
// Read-only diagnostic preview: runs the exact same candidate eligibility
// pipeline used at chat time (combo disabled + global disabled + duplicates +
// capacityAdapter + capability reorder + transport breaker). Optionally dry-runs
// the router decision model when { runRouter: true } — never sends a chat call.
export async function POST(request, { params }) {
  try {
    const { id } = await params;
    const combo = await getComboById(id);
    if (!combo) {
      return NextResponse.json({ error: "Combo not found" }, { status: 404 });
    }

    const payload = await request.json().catch(() => ({}));
    const prompt = typeof payload?.prompt === "string" ? payload.prompt : "";
    const runRouter = payload?.runRouter === true;
    const syntheticBody = {
      messages: prompt ? [{ role: "user", content: prompt }] : [],
      stream: true,
    };

    const [settings, globalDisabledByProvider] = await Promise.all([
      getSettings(),
      loadGlobalDisabledSafe(),
    ]);

    const detectedCaps = detectRequiredCapabilities(syntheticBody);
    if (Array.isArray(payload?.capabilities)) {
      for (const c of payload.capabilities) {
        if (typeof c === "string" && c.trim()) detectedCaps.add(c.trim());
      }
    }

    const nestedCtx = await loadNestedComboContext(combo.name, combo, globalDisabledByProvider);
    const mergedDisabled = [...new Set([
      ...(Array.isArray(combo.disabledModels) ? combo.disabledModels : []),
      ...nestedCtx.disabledModels,
    ])];

    const plan = resolveComboPlan({
      comboName: combo.name,
      rawModels: Array.isArray(combo.models) ? combo.models : [],
      comboDisabledModels: mergedDisabled,
      globalDisabledByProvider,
      requiredCapabilities: detectedCaps,
      settings,
      resolveComboMembers: nestedCtx.resolveComboMembers,
    });

    let routerDecision = null;
    if (runRouter && plan.comboStrategy === "router") {
      const candidates = plan.healthyModels.length > 0 ? plan.healthyModels : plan.effectiveOrder;
      if (plan.routerModel && candidates.length > 0) {
        routerDecision = await runRouterDecisionWithMeta({
          routerModel: plan.routerModel,
          body: syntheticBody,
          candidates,
          disabledModels: combo.disabledModels,
          globalDisabledByProvider,
          requiredCapabilities: detectedCaps,
          endpoint: "/api/combos/diagnose",
        });
      }
    }

    return NextResponse.json({
      comboId: combo.id,
      comboName: combo.name,
      comboStrategy: plan.comboStrategy,
      routerModel: plan.routerModel || null,
      judgeModel: plan.judgeModel || null,
      requiredCapabilities: [...detectedCaps],
      rawModels: plan.rawModels,
      filteredOut: plan.filteredOut,
      activeModels: plan.activeModels,
      adapterAdded: plan.adapterAdded,
      healthyModels: plan.healthyModels,
      cooledModels: plan.cooledModels,
      effectiveOrder: plan.effectiveOrder,
      routerDecision,
    });
  } catch (error) {
    console.log("Error diagnosing combo:", error);
    return NextResponse.json({ error: error?.message || "Failed to diagnose combo" }, { status: 500 });
  }
}
