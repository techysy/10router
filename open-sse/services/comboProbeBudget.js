import { COMBO_PROBE_TIMEOUT_MS, COMBO_PROBE_MS_PER_KB, FETCH_CONNECT_TIMEOUT_MS } from "../config/runtimeConfig.js";
// Probe budget for one combo seat (#176 + parity fix).
//  - The LAST seat of a rotation is not a probe: nobody is left to hand off to,
//    so cutting it early only turns a slow answer into a guaranteed failure. It
//    gets the same delivery budget a direct request to that model gets, which
//    makes a one-member combo behave exactly like calling the model directly.
//  - Earlier seats keep the short COMBO_PROBE_TIMEOUT_MS, plus a prefill
//    allowance per KB of upstream body, never more than the direct budget.
// Returns null when no override should be passed (use the executor's own).
export function comboProbeBudgetMs({ bodyBytes = 0, lastSeat = false, directBudgetMs = FETCH_CONNECT_TIMEOUT_MS, baseMs = COMBO_PROBE_TIMEOUT_MS, msPerKb = COMBO_PROBE_MS_PER_KB } = {}) {
  if (lastSeat) return null;
  const allowance = Math.ceil(Math.max(0, bodyBytes) / 1024) * Math.max(0, msPerKb);
  const budget = baseMs + allowance;
  return directBudgetMs > 0 ? Math.min(budget, Math.max(baseMs, directBudgetMs)) : budget;
}

