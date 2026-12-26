// Migration 017 — remove residual TeleAgent connections and model records.
//
// The provider was removed wholesale on 2026-12-19 (account banned, upstream no
// longer usable). Registry entries are gone, so a residual provider="teleagent"
// row would no longer resolve to an executor and would keep secrets around.
//
// Sequence — safety first:
//   1. Deactivate existing connections (isActive=0 + delistReason stamped in
//      data blob), then delete them. Deletion MUST NOT fail-open: if we cannot
//      remove the row after disabling, re-throw so the admin sees it.
//      This matches the croli precedent (migration 009) but goes one step
//      further — croli chose to keep the deactivated rows; TeleAgent deletes
//      after disabling because the upstream is gone for good, not just
//      temporarily risk-gated.
//   2. Delete provider-scoped kv rows (disabled list, caps, custom models,
//      pricing, aliases). Fail-open per statement — a missing table in an old
//      database must not break the chain.
//   3. Strip `teleagent/*` members from combos.models / combos.disabledModels
//      and apiKeys.allowedModels (JSON arrays), and delete provider=teleagent
//      rows from optimizerCooldownConfig. We do NOT delete the combo/key row
//      itself — the user may have other members and should see the "member
//      no longer resolves" hint. Fail-open per row: a failed write logs a
//      warning and leaves that row untouched; these are display-layer
//      cleanups, not safety-critical removal.
//
// Idempotent: every DELETE is keyed to provider id; deactivate skips rows
// already inactive; strip-then-write leaves rows unchanged when no teleagent
// member exists.

// TeleAgent provider id — matches registry id removed in the provider deletion commit
const PROVIDER = "teleagent";

// KV key prefix: kv keys for modelCaps / customModels are "teleagent|<model>"
const PREFIX = `${PROVIDER}|%`;

// KV value prefix for model aliases: value is stored via stringifyJson, so a
// bare string like "teleagent/chat-pro" becomes the JSON literal `"teleagent/chat-pro"`
// — meaning LIKE must match with the leading quote. This was the original bug
// (P1-1): the pre-fix `LIKE 'teleagent/%'` never hit because all alias values
// are JSON-quoted. Anchored on the quote so values merely containing
// "teleagent/" mid-string are not hit. Unquoted legacy values (only possible
// via manual DB edits) are intentionally not matched.
const MODEL_ALIAS_VALUE_PREFIX = `"${PROVIDER}/%`;

// Delist reason stamped into each disabled connection's data blob — mirrors the
// croli precedent (migration 009) so UI/admin tools can filter delisted rows.
const DELIST_REASON = "teleagent_delisted_2026-12-19";

// KV deletion statements — intentionally kept fail-open (missing table = skip).
// Each entry carries its scope label directly for logging, instead of
// back-inferring it from the SQL text with a fragile regex.
const KV_STATEMENTS = [
  // Provider-level disabled models list (scope keyed by provider id)
  ["disabledModels", `DELETE FROM kv WHERE scope = 'disabledModels' AND key = ?`, [PROVIDER]],
  // Model capability overrides keyed by "teleagent|<model>"
  ["modelCaps", `DELETE FROM kv WHERE scope = 'modelCaps' AND key LIKE ?`, [PREFIX]],
  // Custom model definitions keyed by "teleagent|<model>"
  ["customModels", `DELETE FROM kv WHERE scope = 'customModels' AND key LIKE ?`, [PREFIX]],
  // Provider-level pricing table (keyed by provider id)
  ["pricing", `DELETE FROM kv WHERE scope = 'pricing' AND key = ?`, [PROVIDER]],
  // Model aliases whose JSON-quoted value starts with "teleagent/" — must
  // match with leading quote because stringifyJson always wraps strings.
  ["modelAliases", `DELETE FROM kv WHERE scope = 'modelAliases' AND value LIKE ?`, [MODEL_ALIAS_VALUE_PREFIX]],
];

// Helper: read JSON array column, filter out any entry that starts with
// "teleagent/", write back if changed. Returns { scanned, strippedRows }.
// Used for combos.models / combos.disabledModels and apiKeys.allowedModels —
// both are TEXT columns storing JSON arrays, neither of which the original
// 017 touched (P1-3 gap).
//
// Failure policy: fail-open, same as Phase 2 kv cleanup. These are display-
// layer cleanups, not safety-critical data removal. A write failure must not
// drag the whole migration down and leave schemaVersion stuck below 17; the
// operator sees a console warning and the residual entry stays visible in UI
// (which already handles unknown providers gracefully).
function stripTeleagentPrefixFromJsonArrayColumn(db, table, column) {
  // Read all rows where the column contains teleagent/ entries
  let rows;
  try {
    rows = db.all(`SELECT id, ${column} FROM ${table} WHERE ${column} LIKE ?`, ["%teleagent/%"]);
  } catch (err) {
    // Table or column missing — old schema, skip silently
    console.warn(`[migration] remove-teleagent-data: cannot read ${table}.${column}:`, err?.message || err);
    return { scanned: 0, strippedRows: 0, writeFailed: 0 };
  }

  let strippedRows = 0;
  let writeFailed = 0;
  for (const row of rows) {
    let arr;
    try {
      arr = JSON.parse(row[column] || "[]");
    } catch {
      // Unparseable blob — leave alone, don't clobber
      continue;
    }
    if (!Array.isArray(arr)) continue;

    // Keep entries that do NOT start with "teleagent/"
    const cleaned = arr.filter((entry) => typeof entry !== "string" || !entry.startsWith("teleagent/"));

    // Only write back if something was actually removed
    if (cleaned.length !== arr.length) {
      try {
        db.run(`UPDATE ${table} SET ${column} = ? WHERE id = ?`, [JSON.stringify(cleaned), row.id]);
        strippedRows += 1;
      } catch (err) {
        // Single-row write failure — fail-open, leave this row untouched and
        // keep going so the migration itself still completes.
        console.warn(`[migration] remove-teleagent-data: failed to strip ${table}.${column} for id=${row.id}:`, err?.message || err);
        writeFailed += 1;
      }
    }
  }
  return { scanned: rows.length, strippedRows, writeFailed };
}

// Shared purge entry: runs all three phases. Also called after legacy JSON
// import and backup restore (importDb) so removed-provider rows written back
// later cannot resurrect teleagent data.
export function purgeRemovedProviderData(db) {
    // --- Phase 1: connections — safety critical, do NOT fail-open ---
    let connectionRows;
    try {
      connectionRows = db.all(`SELECT id, isActive, data FROM providerConnections WHERE provider = ?`, [PROVIDER]);
    } catch (err) {
      // Cannot even read the table — this is a broken DB, re-throw so the
      // operator sees it instead of silently leaving residual connections that
      // would fall back to DefaultExecutor → PROVIDERS.openai on next request.
      throw new Error(`remove-teleagent-data: cannot read providerConnections: ${err?.message || err}`);
    }

    // Phase 1a: deactivate every teleagent connection per croli precedent
    let deactivatedCount = 0;
    let deleteCount = 0;
    for (const row of connectionRows) {
      try {
        // Skip rows already inactive — idempotent
        if (row.isActive === 0) continue;

        // Parse the data blob to stamp delistReason alongside credentials
        let dataObj;
        try {
          dataObj = row.data ? JSON.parse(row.data) : null;
        } catch {
          // Unparseable blob — just flip isActive to 0, same pattern as 009
          dataObj = null;
        }

        if (dataObj && typeof dataObj === "object" && !Array.isArray(dataObj)) {
          // Append delistReason, re-stringify — credentials stay as enc:v1 blobs
          db.run(
            `UPDATE providerConnections SET isActive = 0, data = ?, updatedAt = ? WHERE id = ?`,
            [JSON.stringify({ ...dataObj, delistReason: DELIST_REASON }), new Date().toISOString(), row.id],
          );
        } else {
          // Cannot parse data — deactivate only, don't risk clobbering bytes
          db.run(
            `UPDATE providerConnections SET isActive = 0, updatedAt = ? WHERE id = ?`,
            [new Date().toISOString(), row.id],
          );
        }
        deactivatedCount += 1;
      } catch (err) {
        // Individual row failure — log and continue to the next; the row stays
        // as-is but Phase 1b will try to delete the whole batch anyway.
        console.warn("[migration] remove-teleagent-data: failed to deactivate connection:", row.id, err?.message || err);
      }
    }

    // Phase 1b: delete the rows now that they are all safely isActive=0
    // MUST NOT fail-open here — if the table cannot be modified at all, re-throw.
    try {
      const result = db.run(`DELETE FROM providerConnections WHERE provider = ?`, [PROVIDER]);
      // better-sqlite3 returns { changes: N } for run()
      deleteCount = result?.changes ?? (connectionRows.length - deactivatedCount);
    } catch (err) {
      // The whole migration runs inside a transaction, so the earlier
      // deactivation is rolled back together with this failure.
      throw new Error(`remove-teleagent-data: failed to delete teleagent connections: ${err?.message || err}. Transaction rolled back, no changes applied — manual intervention required.`);
    }

    console.log(`[migration] remove-teleagent-data: connections deactivated=${deactivatedCount} deleted=${deleteCount} total=${connectionRows.length}`);

    // --- Phase 2: provider-scoped kv rows — fail-open, table may be missing ---
    for (const [scope, sql, params] of KV_STATEMENTS) {
      try {
        const result = db.run(sql, params);
        console.log(`[migration] remove-teleagent-data: deleted ${result?.changes ?? "?"} kv rows scope=${scope}`);
      } catch (error) {
        console.warn(`[migration] remove-teleagent-data: kv statement failed scope=${scope}:`, error?.message || error);
      }
    }

    // --- Phase 3: strip teleagent members from combos and apiKey whitelists ---
    // Neither table is dropped, only rows that had teleagent/* entries get cleaned.
    // Fail-open per row: a failed write logs a warning and leaves that row
    // untouched instead of aborting the whole migration.
    const comboResult = stripTeleagentPrefixFromJsonArrayColumn(db, "combos", "models");
    console.log(`[migration] remove-teleagent-data: combos scanned=${comboResult.scanned} stripped=${comboResult.strippedRows} writeFailed=${comboResult.writeFailed ?? 0}`);

    const keyResult = stripTeleagentPrefixFromJsonArrayColumn(db, "apiKeys", "allowedModels");
    console.log(`[migration] remove-teleagent-data: apiKeys scanned=${keyResult.scanned} stripped=${keyResult.strippedRows} writeFailed=${keyResult.writeFailed ?? 0}`);

    // --- Phase 3.5: combos.disabledModels and optimizerCooldownConfig ---
    // Both carry provider-scoped cleanup that the original 017 missed:
    // combos.disabledModels is a JSON array just like combos.models, and
    // optimizerCooldownConfig keeps per-provider cooldown rows that would
    // linger with no executor left to honor them. Fail-open for both.
    const comboDisabledResult = stripTeleagentPrefixFromJsonArrayColumn(db, "combos", "disabledModels");
    console.log(`[migration] remove-teleagent-data: combos.disabledModels scanned=${comboDisabledResult.scanned} stripped=${comboDisabledResult.strippedRows} writeFailed=${comboDisabledResult.writeFailed ?? 0}`);

    try {
      const cooldownResult = db.run(`DELETE FROM optimizerCooldownConfig WHERE provider = ?`, [PROVIDER]);
      console.log(`[migration] remove-teleagent-data: optimizerCooldownConfig deleted=${cooldownResult?.changes ?? 0}`);
    } catch (error) {
      console.warn("[migration] remove-teleagent-data: optimizerCooldownConfig cleanup failed:", error?.message || error);
    }
}

const migration = {
  version: 17,
  name: "remove-teleagent-data",
  up(db) {
    purgeRemovedProviderData(db);
  },
};

export default migration;
