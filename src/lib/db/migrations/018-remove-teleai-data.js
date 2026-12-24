// Migration 018 — remove residual TeleAI (天翼开放平台) connections and model records.
//
// 上游 api-maas.teleai.com.cn 账号封禁，功能整体下线。registry 不在白名单内，
// 所以宿主侧的 teleaiProviders.js / teleaiRuntime.js 已直接删除。
// 数据库里可能残留 provider="teleai" 的连接行（含 API Key 凭据）、
// kv 行（disabledModels / modelCaps / customModels / pricing / modelAliases）、
// 以及 combos.models / combos.disabledModels / apiKeys.allowedModels 里的
// "teleai/<model>" 成员。

// Provider id — 与宿主侧删除的 teleaiProviders.js 里 id 一致
const PROVIDER = "teleai";

// KV key 前缀
const PREFIX = `${PROVIDER}|%`;

// JSON 引号匹配——stringifyJson 存字符串会加引号，LIKE 要匹配 `"teleai/%`
const MODEL_ALIAS_VALUE_PREFIX = `"${PROVIDER}/%`;

// 从组合/Key 的 JSON 数组里剥离 teleai/* 前缀的条目
function stripTeleaiPrefixFromJsonArrayColumn(db, table, column) {
  let rows;
  try {
    rows = db.all(`SELECT id, ${column} FROM ${table} WHERE ${column} LIKE ?`, ["%teleai/%"]);
  } catch (err) {
    console.warn(`[migration] remove-teleai-data: cannot read ${table}.${column}:`, err?.message || err);
    return { scanned: 0, strippedRows: 0, writeFailed: 0 };
  }

  let strippedRows = 0;
  let writeFailed = 0;
  for (const row of rows) {
    let arr;
    try {
      arr = JSON.parse(row[column] || "[]");
    } catch {
      continue;
    }
    if (!Array.isArray(arr)) continue;

    const cleaned = arr.filter((entry) => typeof entry !== "string" || !entry.startsWith("teleai/"));
    if (cleaned.length !== arr.length) {
      try {
        db.run(`UPDATE ${table} SET ${column} = ? WHERE id = ?`, [JSON.stringify(cleaned), row.id]);
        strippedRows += 1;
      } catch (err) {
        console.warn(`[migration] remove-teleai-data: failed to strip ${table}.${column} id=${row.id}:`, err?.message || err);
        writeFailed += 1;
      }
    }
  }
  return { scanned: rows.length, strippedRows, writeFailed };
}

// 共享 purge 入口——up() 和 legacy JSON / backup restore 都走它
export function purgeTeleaiData(db) {
  // --- Phase 1: connections — 安全关键，不允许 fail-open ---
  let connectionRows;
  try {
    connectionRows = db.all(`SELECT id, isActive, data FROM providerConnections WHERE provider = ?`, [PROVIDER]);
  } catch (err) {
    throw new Error(`remove-teleai-data: cannot read providerConnections: ${err?.message || err}`);
  }

  // Phase 1a: 逐个停用（与 017 同模式）
  let deactivatedCount = 0;
  let deleteCount = 0;
  for (const row of connectionRows) {
    if (row.isActive === 0) continue;
    try {
      let dataObj;
      try { dataObj = row.data ? JSON.parse(row.data) : null; } catch { dataObj = null; }
      if (dataObj && typeof dataObj === "object" && !Array.isArray(dataObj)) {
        db.run(
          `UPDATE providerConnections SET isActive = 0, data = ?, updatedAt = ? WHERE id = ?`,
          [JSON.stringify({ ...dataObj, delistReason: "teleai_delisted_2026-12-19" }), new Date().toISOString(), row.id],
        );
      } else {
        db.run(
          `UPDATE providerConnections SET isActive = 0, updatedAt = ? WHERE id = ?`,
          [new Date().toISOString(), row.id],
        );
      }
      deactivatedCount += 1;
    } catch (err) {
      console.warn("[migration] remove-teleai-data: failed to deactivate connection:", row.id, err?.message || err);
    }
  }

  // Phase 1b: 批量删除——必须成功，否则凭据残留在孤儿行里
  try {
    const result = db.run(`DELETE FROM providerConnections WHERE provider = ?`, [PROVIDER]);
    deleteCount = result?.changes ?? (connectionRows.length - deactivatedCount);
  } catch (err) {
    throw new Error(`remove-teleai-data: failed to delete teleai connections: ${err?.message || err}. Transaction rolled back.`);
  }
  console.log(`[migration] remove-teleai-data: connections deactivated=${deactivatedCount} deleted=${deleteCount} total=${connectionRows.length}`);

  // --- Phase 2: kv 行 — fail-open，表可能不存在 ---
  const kvStatements = [
    ["disabledModels", `DELETE FROM kv WHERE scope = 'disabledModels' AND key = ?`, [PROVIDER]],
    ["modelCaps", `DELETE FROM kv WHERE scope = 'modelCaps' AND key LIKE ?`, [PREFIX]],
    ["customModels", `DELETE FROM kv WHERE scope = 'customModels' AND key LIKE ?`, [PREFIX]],
    ["pricing", `DELETE FROM kv WHERE scope = 'pricing' AND key = ?`, [PROVIDER]],
    ["modelAliases", `DELETE FROM kv WHERE scope = 'modelAliases' AND value LIKE ?`, [MODEL_ALIAS_VALUE_PREFIX]],
  ];
  for (const [scope, sql, params] of kvStatements) {
    try {
      const result = db.run(sql, params);
      console.log(`[migration] remove-teleai-data: deleted ${result?.changes ?? "?"} kv rows scope=${scope}`);
    } catch (error) {
      console.warn(`[migration] remove-teleai-data: kv statement failed scope=${scope}:`, error?.message || error);
    }
  }

  // --- Phase 3: combos / apiKeys 剥离 teleai/* 成员 — fail-open ---
  const comboResult = stripTeleaiPrefixFromJsonArrayColumn(db, "combos", "models");
  console.log(`[migration] remove-teleai-data: combos.models stripped=${comboResult.strippedRows}`);

  const comboDisabledResult = stripTeleaiPrefixFromJsonArrayColumn(db, "combos", "disabledModels");
  console.log(`[migration] remove-teleai-data: combos.disabledModels stripped=${comboDisabledResult.strippedRows}`);

  const keyResult = stripTeleaiPrefixFromJsonArrayColumn(db, "apiKeys", "allowedModels");
  console.log(`[migration] remove-teleai-data: apiKeys.allowedModels stripped=${keyResult.strippedRows}`);

  // optimizerCooldownConfig 里可能残留 provider="teleai" 的冷却记录
  try {
    const cd = db.run(`DELETE FROM optimizerCooldownConfig WHERE provider = ?`, [PROVIDER]);
    console.log(`[migration] remove-teleai-data: optimizerCooldownConfig deleted=${cd?.changes ?? 0}`);
  } catch (error) {
    console.warn("[migration] remove-teleai-data: optimizerCooldownConfig cleanup failed:", error?.message || error);
  }
}

const migration = {
  version: 18,
  name: "remove-teleai-data",
  up(db) {
    purgeTeleaiData(db);
  },
};

export default migration;
