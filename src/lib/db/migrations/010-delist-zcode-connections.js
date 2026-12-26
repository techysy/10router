// Deactivate residual ZCode Start Plan connections after delisting.
//
// `zcode-cn` and `zcode-free` were removed from the registry on 2026-12-26 per
// explicit user decision (the campaign reward switch was also removed; official
// paid GLM Coding Plan lines `glm` / `glm-cn` remain untouched). Because the
// registry entries are gone, an active residual row would fall back through
// DefaultExecutor's `PROVIDERS[provider] || PROVIDERS.openai` and dispatch the
// stored token to api.openai.com.
//
// No data is destroyed: rows keep their credentials and history and are only
// flagged inactive with `delistReason` recorded (same contract as migration 009
// for Croli). Idempotent and fail-open on unreadable blobs. No SCHEMA_VERSION
// bump because TABLES itself is unchanged.
const REASON = "zcode_delisted_2026-12-26";

export default {
  version: 10,
  name: "delist-zcode-connections",
  up(db) {
    let rows;
    try {
      rows = db.all(
        `SELECT id, isActive, data FROM providerConnections WHERE provider IN ('zcode-cn', 'zcode-free')`,
      );
    } catch (err) {
      console.warn("[migration] delist-zcode-connections: could not read connections:", err?.message || err);
      return;
    }

    for (const row of rows) {
      try {
        if (row.isActive === 0) continue;
        let data = null;
        try { data = JSON.parse(row.data); } catch { data = null; }
        if (data && typeof data === "object" && !Array.isArray(data)) {
          db.run(
            `UPDATE providerConnections SET isActive = 0, data = ?, updatedAt = ? WHERE id = ?`,
            [JSON.stringify({ ...data, delistReason: REASON }), new Date().toISOString(), row.id],
          );
        } else {
          db.run(
            `UPDATE providerConnections SET isActive = 0, updatedAt = ? WHERE id = ?`,
            [new Date().toISOString(), row.id],
          );
        }
      } catch {
        // Leave unusable rows untouched; delisted providers have no refresh handler.
      }
    }
  },
};
