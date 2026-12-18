// Migration 017 — remove residual TeleAgent connections and model records.
//
// The provider was removed wholesale on 2026-12-19 (account banned, upstream no
// longer usable). Registry entries are gone, so a residual provider="teleagent"
// row would no longer resolve to an executor and would keep secrets around.
// This deletes the connection rows plus the provider-scoped model configuration
// (disabled list, capability overrides, custom models, pricing) and any model
// alias still pointing at teleagent/<model>.
//
// Idempotent: every statement is a DELETE keyed by the provider id, so running
// it again changes nothing. Fail-open per statement: a missing table in an old
// database must not break the migration chain.
const PROVIDER = "teleagent";
const PREFIX = `${PROVIDER}|%`;
const MODEL_PREFIX = `${PROVIDER}/%`;

const STATEMENTS = [
  [`DELETE FROM providerConnections WHERE provider = ?`, [PROVIDER]],
  [`DELETE FROM kv WHERE scope = 'disabledModels' AND key = ?`, [PROVIDER]],
  [`DELETE FROM kv WHERE scope = 'modelCaps' AND key LIKE ?`, [PREFIX]],
  [`DELETE FROM kv WHERE scope = 'customModels' AND key LIKE ?`, [PREFIX]],
  [`DELETE FROM kv WHERE scope = 'pricing' AND key = ?`, [PROVIDER]],
  [`DELETE FROM kv WHERE scope = 'modelAliases' AND value LIKE ?`, [MODEL_PREFIX]],
];

const migration = {
  version: 17,
  name: "remove-teleagent-data",
  up(db) {
    for (const [sql, params] of STATEMENTS) {
      try {
        db.run(sql, params);
      } catch (error) {
        console.warn("[migration] remove-teleagent-data: statement failed:", error?.message || error);
      }
    }
  },
};

export default migration;
