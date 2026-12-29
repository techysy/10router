// Deactivate residual Atria Dawn connections after delisting.
//
// `atria` was removed from the registry on 2026-12-29 per explicit user
// decision (both https://api.atria-asi.ai/console and /v1/models return
// HTTP 410 "Service retired"). Because the registry entry is gone, an active
// residual row would fall back through DefaultExecutor's
// `PROVIDERS[provider] || PROVIDERS.openai` and dispatch the stored token to
// api.openai.com.
//
// No data is destroyed: rows keep their credentials and history and are only
// flagged inactive with `delistReason` recorded (same contract as migrations
// 009 and 010). Idempotent and fail-open on unreadable blobs. No
// SCHEMA_VERSION bump because TABLES itself is unchanged.
const REASON = "atria_delisted_2026-12-29";

export default {
  version: 17,
  name: "delist-atria-connections",
  up(db) {
    let rows;
    try {
      rows = db.all(
        `SELECT id, isActive, data FROM providerConnections WHERE provider IN ('atria', 'atria-asi')`,
      );
    } catch (err) {
      console.warn("[migration] delist-atria-connections: could not read connections:", err?.message || err);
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
