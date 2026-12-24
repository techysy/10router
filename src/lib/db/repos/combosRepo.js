import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

function rowToCombo(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    models: parseJson(row.models, []),
    disabledModels: parseJson(row.disabledModels, []),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function getCombos() {
  const db = await getAdapter();
  const rows = db.all(`SELECT * FROM combos ORDER BY createdAt ASC`);
  return rows.map(rowToCombo);
}

export async function getComboById(id) {
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM combos WHERE id = ?`, [id]);
  return rowToCombo(row);
}

export async function getComboByName(name) {
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM combos WHERE name = ?`, [name]);
  return rowToCombo(row);
}

export async function createCombo(data) {
  const db = await getAdapter();
  const now = new Date().toISOString();
  const combo = {
    id: uuidv4(),
    name: data.name,
    kind: data.kind || null,
    models: data.models || [],
    disabledModels: Array.isArray(data.disabledModels) ? data.disabledModels : [],
    createdAt: now,
    updatedAt: now,
  };
  db.run(
    `INSERT INTO combos(id, name, kind, models, disabledModels, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?)`,
    [combo.id, combo.name, combo.kind, stringifyJson(combo.models), stringifyJson(combo.disabledModels), combo.createdAt, combo.updatedAt]
  );
  return combo;
}

export async function updateCombo(id, data, options = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 保存成功结果或版本冲突信息。
  let result = null;
  // 事务内重读并比较版本，避免读取快照后被其他写入插队。
  db.transaction(() => {
    // 始终在事务内读取当前行。
    const row = db.get(`SELECT * FROM combos WHERE id = ?`, [id]);
    // 不存在时保持原有 null 语义。
    if (!row) return;
    // 条件更新必须精确匹配调用方读取的版本。
    if (options.expectedUpdatedAt && row.updatedAt !== options.expectedUpdatedAt) {
      // 返回当前组合，供调用方生成冲突差异。
      result = { conflict: true, current: rowToCombo(row) };
      return;
    }
    // 合并当前行与请求字段。
    const merged = { ...rowToCombo(row), ...data };
    // PUT body 不带 disabledModels 时保留库里现值。
    if (!Array.isArray(merged.disabledModels)) merged.disabledModels = parseJson(row.disabledModels, []);
    // 生成单调递增的 ISO 版本，避免同一毫秒连续更新后旧快照仍匹配。
    const now = new Date();
    // 当前版本不晚于此刻时使用当前时间，否则在旧版本上加 1 毫秒。
    const previousTime = Date.parse(row.updatedAt);
    // 计算严格大于旧版本的新时间戳。
    const nextTime = Number.isFinite(previousTime) && previousTime >= now.getTime() ? previousTime + 1 : now.getTime();
    // 写入新版本。
    merged.updatedAt = new Date(nextTime).toISOString();
    // 执行更新。
    db.run(
      `UPDATE combos SET name = ?, kind = ?, models = ?, disabledModels = ?, updatedAt = ? WHERE id = ?`,
      [merged.name, merged.kind, stringifyJson(merged.models || []), stringifyJson(Array.isArray(merged.disabledModels) ? merged.disabledModels : []), merged.updatedAt, id]
    );
    // 记录成功合并后的完整对象。
    result = merged;
  });
  // 返回成功对象、冲突对象或 null。
  return result;
}

export async function deleteCombo(id) {
  const db = await getAdapter();
  const res = db.run(`DELETE FROM combos WHERE id = ?`, [id]);
  return (res?.changes ?? 0) > 0;
}
