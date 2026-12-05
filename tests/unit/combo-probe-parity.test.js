// Combo ↔ direct parity (follow-up to #176).
// A combo seat used to get a flat COMBO_PROBE_TIMEOUT_MS (12s) whatever the
// request size, so a large prompt whose prefill takes >12s failed through a
// combo while the same model called directly (60s) answered. A one-member combo
// was hit hardest: it has no fallback, so the probe cut turned every big request
// into a guaranteed failure.
//
// Rule now: the LAST seat of any combo (incl. a one-member combo) gets the direct
// budget; earlier seats get the probe budget plus a per-KB prefill allowance,
// capped at the direct budget.
import { describe, expect, it, vi } from "vitest";
import { comboProbeBudgetMs } from "../../open-sse/services/comboProbeBudget.js";
import { handleComboChat } from "../../open-sse/services/combo.js";
import { COMBO_PROBE_TIMEOUT_MS, COMBO_PROBE_MS_PER_KB, FETCH_CONNECT_TIMEOUT_MS } from "../../open-sse/config/runtimeConfig.js";

const KB = 1024;

describe("comboProbeBudgetMs", () => {
  it("last seat returns null → no override → same budget as a direct call", () => {
    expect(comboProbeBudgetMs({ bodyBytes: 412 * KB, lastSeat: true })).toBeNull();
    expect(comboProbeBudgetMs({ bodyBytes: 0, lastSeat: true })).toBeNull();
  });

  it("a small body keeps the fast hand-off (~the old 12s)", () => {
    const b = comboProbeBudgetMs({ bodyBytes: 2 * KB });
    expect(b).toBe(COMBO_PROBE_TIMEOUT_MS + 2 * COMBO_PROBE_MS_PER_KB);
    expect(b).toBeLessThan(15000);
  });

  it("a large body gets prefill room (412KB → well over 12s)", () => {
    const b = comboProbeBudgetMs({ bodyBytes: 412 * KB, baseMs: 12000, msPerKb: 100, directBudgetMs: 60000 });
    expect(b).toBe(12000 + 412 * 100);
  });

  it("never exceeds the direct budget", () => {
    expect(comboProbeBudgetMs({ bodyBytes: 5000 * KB, baseMs: 12000, msPerKb: 100, directBudgetMs: 60000 })).toBe(60000);
    expect(comboProbeBudgetMs({ bodyBytes: 5000 * KB })).toBeLessThanOrEqual(FETCH_CONNECT_TIMEOUT_MS);
  });

  it("msPerKb = 0 restores the flat #176 probe budget", () => {
    expect(comboProbeBudgetMs({ bodyBytes: 412 * KB, baseMs: 12000, msPerKb: 0, directBudgetMs: 60000 })).toBe(12000);
  });

  it("a direct budget smaller than the probe never shrinks the probe", () => {
    expect(comboProbeBudgetMs({ bodyBytes: 0, baseMs: 12000, msPerKb: 100, directBudgetMs: 5000 })).toBe(12000);
  });

  it("COMBO_PROBE_MS_PER_KB=0 is honoured by the env parser (not reset to default)", async () => {
    const prev = process.env.COMBO_PROBE_MS_PER_KB;
    process.env.COMBO_PROBE_MS_PER_KB = "0";
    try {
      vi.resetModules();
      const mod = await import("../../open-sse/config/runtimeConfig.js");
      expect(mod.COMBO_PROBE_MS_PER_KB).toBe(0);
      process.env.COMBO_PROBE_MS_PER_KB = "junk";
      vi.resetModules();
      const mod2 = await import("../../open-sse/config/runtimeConfig.js");
      expect(mod2.COMBO_PROBE_MS_PER_KB).toBe(100);
    } finally {
      if (prev == null) delete process.env.COMBO_PROBE_MS_PER_KB; else process.env.COMBO_PROBE_MS_PER_KB = prev;
      vi.resetModules();
    }
  });
});

describe("combo seat loop tells each seat whether it is the last", () => {
  const ok = () => new Response(JSON.stringify({ choices: [{ message: { content: "pong" }, finish_reason: "stop" }] }), { status: 200, headers: { "content-type": "application/json" } });
  const bad = () => new Response(JSON.stringify({ error: { message: "upstream hung" } }), { status: 502, headers: { "content-type": "application/json" } });
  const log = { info() {}, warn() {}, error() {}, debug() {} };

  it("one-member combo: its only seat is the last seat (direct parity)", async () => {
    const seen = [];
    await handleComboChat({
      body: { messages: [{ role: "user", content: "ping" }] },
      models: ["b1/qwen4-max"],
      handleSingleModel: async (_b, m, seat) => { seen.push([m, seat?.lastSeat]); return ok(); },
      log, comboName: "parity-1", comboStrategy: "fallback",
    });
    expect(seen).toEqual([["b1/qwen4-max", true]]);
  });

  it("multi-member combo: earlier seats are probes, the final one is last", async () => {
    const seen = [];
    await handleComboChat({
      body: { messages: [{ role: "user", content: "ping" }] },
      models: ["a/x", "b/y", "c/z"],
      handleSingleModel: async (_b, m, seat) => { seen.push([m, seat?.lastSeat]); return bad(); },
      log, comboName: "parity-3", comboStrategy: "fallback",
    });
    expect(seen).toEqual([["a/x", false], ["b/y", false], ["c/z", true]]);
  });
});
