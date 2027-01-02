// 云端备份服务：三 provider 独立配置/启停、批量备份、指定来源恢复。
// 快照内容 = exportDb() 的整库配置 JSON（与 profile「下载备份」同源）；恢复走 importDb()。
import { exportDb, importDb, getSettings } from "@/lib/db/index.js";
import { getAdapter } from "@/lib/db/driver.js";
import { makeBackupDir, backupDbLite, pruneOldBackups } from "@/lib/db/backup.js";
import { applyOutboundProxyEnv } from "@/lib/network/outboundProxy";
import { BACKUP_KEY } from "./constants.js";
import {
  getProvider, listProviders, PROVIDER_REQUIRED_FIELDS, ALL_SECRET_FIELDS,
} from "./providers.js";
import { readState, listStates, saveState, deleteState, appendLog } from "./store.js";

// 错误文案里如果意外带上配置中的真实密钥值（上游把请求头/凭据回显在响应里等），
// 落库（last_error / 日志）前统一替换成 ***；store 层还有一层通用模式脱敏。
function redactConfigSecrets(message, config) {
  let out = String(message || "");
  for (const field of ALL_SECRET_FIELDS) {
    const value = String(config?.[field] ?? "").trim();
    if (value.length >= 6) out = out.split(value).join("***");
  }
  return out;
}

function httpError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function parseJsonObject(text) {
  if (text && typeof text === "object") return text;
  try {
    const v = JSON.parse(text || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

// 回显脱敏：任何 provider 的密钥字段只要已保存就显示 ***。
export function maskConfig(config) {
  const out = { ...(config || {}) };
  for (const field of ALL_SECRET_FIELDS) {
    if (out[field]) out[field] = "***";
  }
  return out;
}

// 保存时合并配置：密钥字段留空或为 *** 表示保留旧值；其余字段按传入值覆盖。
export function mergeConfig(oldConfig, incoming) {
  const next = { ...(oldConfig && typeof oldConfig === "object" ? oldConfig : {}) };
  for (const [key, value] of Object.entries(incoming || {})) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (ALL_SECRET_FIELDS.includes(key) && (trimmed === "" || trimmed === "***")) continue;
    next[key] = trimmed;
  }
  return next;
}

export function normalizeInterval(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 4320) {
    throw httpError("interval_min 须为 1-4320 的整数（分钟）");
  }
  return n;
}

function viewProvider(st) {
  const config = parseJsonObject(st.config);
  return {
    provider: st.provider,
    enabled: Boolean(st.enabled),
    configured: Object.keys(config).length > 0,
    config: maskConfig(config),
    last_backup_at: st.last_backup_at || null,
    last_status: st.last_status || "",
    last_error: st.last_error || "",
    interval_min: st.interval_min ?? null,
    updated_at: st.updated_at || null,
  };
}

export async function getStateView() {
  const states = await listStates();
  const byProvider = new Map(states.map((s) => [s.provider, s]));
  return {
    providers: listProviders().map((name) => viewProvider(byProvider.get(name) || {
      provider: name, config: "{}", enabled: 0,
    })),
    running: Boolean(globalThis.__cloudBackupRunning),
  };
}

// 保存单个 provider 的配置（支持启用/停用/独立定时间隔）；三行互不覆盖。
export async function saveCloudBackupConfig(body = {}) {
  const providerName = String(body.provider || "").trim();
  const provider = getProvider(providerName);
  if (!provider) throw httpError(`未知 provider（可用：${listProviders().join(" / ")}）`);
  const st = await readState(providerName);
  const config = mergeConfig(parseJsonObject(st.config), body.config);
  const enabled = Object.prototype.hasOwnProperty.call(body, "enabled")
    ? Boolean(body.enabled)
    : Boolean(st.enabled);
  if (enabled) provider.validate(config);
  const hasInterval = Object.prototype.hasOwnProperty.call(body, "intervalMin")
    || Object.prototype.hasOwnProperty.call(body, "interval_min");
  const intervalMin = hasInterval
    ? normalizeInterval(body.intervalMin ?? body.interval_min)
    : (st.interval_min ?? null);
  await saveState(providerName, { config: JSON.stringify(config), enabled, interval_min: intervalMin });
  return await getStateView();
}

// 删除某个 provider 的配置与启用状态（历史日志保留）。
export async function removeCloudBackupConfig(providerName) {
  const name = String(providerName || "").trim();
  if (!getProvider(name)) throw httpError(`未知 provider（可用：${listProviders().join(" / ")}）`);
  await deleteState(name);
  return await getStateView();
}

function beginRun() {
  if (globalThis.__cloudBackupRunning) throw httpError("云端备份/恢复正在进行中，请稍候", 409);
  globalThis.__cloudBackupRunning = true;
}

export function isCloudBackupRunning() {
  return Boolean(globalThis.__cloudBackupRunning);
}

async function resolveTarget(providerName) {
  const name = String(providerName || "").trim();
  const provider = getProvider(name);
  if (!provider) throw httpError(`未知 provider（可用：${listProviders().join(" / ")}）`);
  const st = await readState(name);
  const config = parseJsonObject(st.config);
  provider.validate(config);
  return { st, provider, providerName: name, config };
}

// 立即备份：可指定单个 provider，或留空则备份全部已启用的 provider。
// 只导出一次整库快照，逐个推送；单家失败不影响其它家，结果按 provider 汇总。
export async function runCloudBackup(providerName = "") {
  beginRun();
  try {
    let targets;
    if (providerName) {
      targets = [await resolveTarget(providerName)];
    } else {
      const states = await listStates();
      const enabledNames = states.filter((s) => s.enabled).map((s) => s.provider);
      if (!enabledNames.length) throw httpError("请先启用至少一个云端备份 provider");
      targets = [];
      for (const name of enabledNames) targets.push(await resolveTarget(name));
    }

    const payload = await exportDb();
    const credentialErrors = Array.isArray(payload?.credentialErrors) ? payload.credentialErrors.length : 0;
    const results = [];
    for (const { provider, providerName: name, config } of targets) {
      const startedAt = new Date().toISOString();
      const t0 = Date.now();
      try {
        const res = await provider.push(BACKUP_KEY, payload, config);
        const finishedAt = new Date().toISOString();
        const durationMs = Date.now() - t0;
        await saveState(name, { last_backup_at: finishedAt, last_status: "ok", last_error: "" });
        await appendLog({
          provider: name, action: "backup", status: "ok",
          sizeBytes: res.size_bytes, chunks: res.chunks, durationMs, startedAt, finishedAt,
        });
        results.push({ provider: name, ok: true, size_bytes: res.size_bytes, chunks: res.chunks, duration_ms: durationMs });
      } catch (err) {
        const message = redactConfigSecrets(String(err?.message || err), config).slice(0, 500);
        const finishedAt = new Date().toISOString();
        try {
          await saveState(name, { last_status: "error", last_error: message });
          await appendLog({
            provider: name, action: "backup", status: "error",
            error: message, durationMs: Date.now() - t0, startedAt, finishedAt,
          });
        } catch { /* 状态/日志写失败不覆盖原始错误 */ }
        results.push({ provider: name, ok: false, error: message, duration_ms: Date.now() - t0 });
      }
    }
    return { success: results.every((r) => r.ok), results, credential_errors: credentialErrors };
  } finally {
    globalThis.__cloudBackupRunning = false;
  }
}

// 从指定云端恢复：拉取最新快照 → 先做本地安全备份 → 整库覆盖导入 → 重新应用出站代理
// （与导入备份路由一致）。
export async function restoreCloudBackup(providerName = "") {
  beginRun();
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  let name = String(providerName || "").trim();
  let activeConfig = null;
  try {
    if (!name) {
      const enabled = (await listStates()).filter((s) => s.enabled).map((s) => s.provider);
      if (enabled.length === 1) name = enabled[0];
      else throw httpError("请指定要恢复的云端来源（provider）");
    }
    const { provider, providerName: resolvedName, config } = await resolveTarget(name);
    name = resolvedName;
    activeConfig = config;
    const pulled = await provider.pull(BACKUP_KEY, config);
    if (!pulled || !pulled.payload) throw httpError("该云端还没有备份快照，请先执行一次备份", 400);
    const payload = pulled.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw httpError("云端备份内容格式不正确，无法恢复", 400);
    }
    if (!payload.settings && !payload.providerConnections && !payload.apiKeys && !payload.combos) {
      throw httpError("云端备份内容缺少可识别的配置字段，无法恢复", 400);
    }
    // importDb 会先 DELETE 多张核心表再写入；误恢复旧快照/损坏快照时必须有路可退，
    // 所以先复用迁移前的轻量备份（backupDbLite，保留最近 3 份）生成一份本地安全备份。
    // 备份失败只告警不阻塞恢复（与 migrate.js 迁移前备份的处理一致）。
    let localBackup = null;
    try {
      const adapter = await getAdapter();
      const backupDir = makeBackupDir("pre-cloud-restore");
      localBackup = backupDbLite(adapter, backupDir);
      pruneOldBackups();
    } catch (err) {
      console.warn("[cloud-backup] 恢复前本地安全备份失败（继续恢复）:", err?.message || err);
    }
    await importDb(payload);
    try {
      const settings = await getSettings();
      applyOutboundProxyEnv(settings);
    } catch (err) {
      console.warn("[cloud-backup] 恢复后重新应用出站代理失败:", err?.message || err);
    }
    const finishedAt = new Date().toISOString();
    const durationMs = Date.now() - t0;
    await saveState(name, { last_status: "ok", last_error: "" });
    await appendLog({
      provider: name, action: "restore", status: "ok",
      sizeBytes: pulled.meta?.size_bytes ?? null, chunks: pulled.meta?.chunks ?? null,
      durationMs, startedAt, finishedAt,
    });
    return {
      provider: name,
      size_bytes: pulled.meta?.size_bytes ?? null,
      chunks: pulled.meta?.chunks ?? null,
      created_at: pulled.meta?.created_at || null,
      duration_ms: durationMs,
      local_backup: localBackup,
    };
  } catch (err) {
    const message = redactConfigSecrets(String(err?.message || err), activeConfig).slice(0, 500);
    const finishedAt = new Date().toISOString();
    if (name) {
      try {
        await saveState(name, { last_status: "error", last_error: message });
        await appendLog({
          provider: name, action: "restore", status: "error",
          error: message, durationMs: Date.now() - t0, startedAt, finishedAt,
        });
      } catch { /* 状态/日志写失败不覆盖原始错误 */ }
    }
    throw err;
  } finally {
    globalThis.__cloudBackupRunning = false;
  }
}

export { PROVIDER_REQUIRED_FIELDS };
