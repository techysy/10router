import { NextResponse } from "next/server";
import {
  getComboById,
  updateCombo,
  deleteCombo,
  getComboByName,
  setComboStrategyOverride,
  renameComboStrategyKey,
  removeComboFromCardOrder,
} from "@/lib/localDb";
import { resetComboRotation } from "open-sse/services/combo.js";
import { resetDecisionComboRotation } from "@/sse/services/decisionCombo.js";
import { validateComboPayload } from "open-sse/services/combo/validate.js";

// GET /api/combos/[id] - Get combo by ID
export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const combo = await getComboById(id);
    
    if (!combo) {
      return NextResponse.json({ error: "Combo not found" }, { status: 404 });
    }
    
    return NextResponse.json(combo);
  } catch (error) {
    console.log("Error fetching combo:", error);
    return NextResponse.json({ error: "Failed to fetch combo" }, { status: 500 });
  }
}

// PUT /api/combos/[id] - Update combo
export async function PUT(request, { params }) {
  try {
    const { id } = await params;
    const body = await request.json();

    // Capture previous combo for validation & rename migration
    const prev = await getComboById(id);
    if (!prev) {
      return NextResponse.json({ error: "Combo not found" }, { status: 404 });
    }

    const validated = validateComboPayload(body, { existing: prev, isCreate: false });
    if (validated.error) {
      return NextResponse.json({ error: validated.error }, { status: 400 });
    }

    if (validated.name) {
      // Check if name already exists (exclude current combo)
      const existing = await getComboByName(validated.name);
      if (existing && existing.id !== id) {
        return NextResponse.json({ error: "Combo name already exists" }, { status: 400 });
      }
    }

    const combo = await updateCombo(id, validated);
    if (!combo) {
      return NextResponse.json({ error: "Combo not found" }, { status: 404 });
    }

    // Migrate per-combo strategy entry when renamed so routerModel/fusion/sticky survive.
    if (prev.name && combo.name && prev.name !== combo.name) {
      await renameComboStrategyKey(prev.name, combo.name).catch(() => {});
    }

    // Invalidate rotation state (models/strategy/name may have changed)
    if (prev?.name) {
      resetComboRotation(prev.name);
      resetDecisionComboRotation(prev.name);
    }
    if (combo.name && combo.name !== prev?.name) {
      resetComboRotation(combo.name);
      resetDecisionComboRotation(combo.name);
    }

    return NextResponse.json(combo);
  } catch (error) {
    console.log("Error updating combo:", error);
    return NextResponse.json({ error: "Failed to update combo" }, { status: 500 });
  }
}

// DELETE /api/combos/[id] - Delete combo
export async function DELETE(request, { params }) {
  try {
    const { id } = await params;
    const prev = await getComboById(id);
    const success = await deleteCombo(id);
    
    if (!success) {
      return NextResponse.json({ error: "Combo not found" }, { status: 404 });
    }

    if (prev?.name) {
      resetComboRotation(prev.name);
      resetDecisionComboRotation(prev.name);
      await setComboStrategyOverride(prev.name, null).catch(() => {});
    }
    await removeComboFromCardOrder(id).catch(() => {});
    
    return NextResponse.json({ success: true });
  } catch (error) {
    console.log("Error deleting combo:", error);
    return NextResponse.json({ error: "Failed to delete combo" }, { status: 500 });
  }
}
