// 限流冷却策略：纯计算实现已下沉到 open-sse 引擎层（errorRouter.js），宿主层 re-export 并负责 DB 覆盖表读写。
import { getAdapter } from "@/lib/db/driver.js";
import { CATEGORY_COOLDOWN_DEFAULTS, getDefaultCooldownConfig, computeCooldownMs } from "open-sse/services/errorRouter.js";

// 统一导出类别默认参数与冷却计算，避免宿主层重复实现。
export { CATEGORY_COOLDOWN_DEFAULTS, getDefaultCooldownConfig, computeCooldownMs };

// 读取全部 provider+category 冷却覆盖配置，返回键值映射供请求路径同步查询。
export async function listCooldownConfigs() {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 读取全部覆盖行。
  const rows = db.all(`SELECT * FROM optimizerCooldownConfig`) || [];
  // 构造映射表。
  const map = {};
  // 逐行转换并写入映射。
  for (const row of rows) {
    // 读取该类别默认参数作为缺省值。
    const defaults = getDefaultCooldownConfig(row.category);
    // 覆盖字段优先，缺省回退默认值后按 provider|category 建键。
    map[`${row.provider}|${row.category}`] = {
      provider: row.provider,
      category: row.category,
      baseSeconds: Number(row.baseSeconds) || defaults.baseSeconds,
      retryAfterMaxSeconds: Number(row.retryAfterMaxSeconds) || defaults.retryAfterMaxSeconds,
      maxSeconds: Number(row.maxSeconds) || defaults.maxSeconds,
      backoffMultiplier: Number(row.backoffMultiplier) || defaults.backoffMultiplier,
      source: row.source || "override",
      updatedAt: row.updatedAt,
    };
  }
  // 返回映射表。
  return map;
}

// 读取 provider + category 级冷却参数覆盖，缺失时回退类别默认值。
export async function getCooldownConfig(provider, category) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 读取覆盖配置行。
  const row = db.get(`SELECT * FROM optimizerCooldownConfig WHERE provider = ? AND category = ?`, [provider, category]);
  // 默认参数作为基线。
  const defaults = getDefaultCooldownConfig(category);
  // 无覆盖行直接返回默认值。
  if (!row) return { provider, category, ...defaults, source: "default" };
  // 覆盖字段优先，缺省字段回退默认值。
  return {
    provider,
    category,
    baseSeconds: Number(row.baseSeconds) || defaults.baseSeconds,
    retryAfterMaxSeconds: Number(row.retryAfterMaxSeconds) || defaults.retryAfterMaxSeconds,
    maxSeconds: Number(row.maxSeconds) || defaults.maxSeconds,
    backoffMultiplier: Number(row.backoffMultiplier) || defaults.backoffMultiplier,
    source: row.source || "override",
    updatedAt: row.updatedAt,
  };
}

// 写入或更新 provider + category 级冷却参数覆盖。
export async function setCooldownConfig({ provider, category, baseSeconds, retryAfterMaxSeconds, maxSeconds, backoffMultiplier, source = "manual", now } = {}) {
  // 必填键校验。
  if (!provider || !category) throw new Error("cooldown config requires provider and category");
  // 获取数据库适配器。
  const db = await getAdapter();
  // 默认参数作为缺省值。
  const defaults = getDefaultCooldownConfig(category);
  // 更新时间。
  const updatedAt = now || new Date().toISOString();
  // 执行 upsert（主键 provider+category）。
  db.run(
    `INSERT INTO optimizerCooldownConfig(provider, category, baseSeconds, retryAfterMaxSeconds, maxSeconds, backoffMultiplier, updatedAt, source)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(provider, category) DO UPDATE SET
       baseSeconds = excluded.baseSeconds,
       retryAfterMaxSeconds = excluded.retryAfterMaxSeconds,
       maxSeconds = excluded.maxSeconds,
       backoffMultiplier = excluded.backoffMultiplier,
       updatedAt = excluded.updatedAt,
       source = excluded.source`,
    [
      provider,
      category,
      Number(baseSeconds) || defaults.baseSeconds,
      Number(retryAfterMaxSeconds) || defaults.retryAfterMaxSeconds,
      Number(maxSeconds) || defaults.maxSeconds,
      Number(backoffMultiplier) || defaults.backoffMultiplier,
      updatedAt,
      source,
    ],
  );
  // 返回更新后的配置。
  return getCooldownConfig(provider, category);
}
