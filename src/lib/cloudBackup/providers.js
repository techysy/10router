// 云端备份 provider：turso（libSQL HTTP pipeline）/ cloudflare（D1 REST API）/ supabase（PostgREST）。
// 三家都用原生 fetch 访问，零新增依赖；云端统一用 sync_blob(project_id, payload, updated_at) 存分片文本。
// 协议与 dev-board 云端同步一致，区别只是这里备份的是 10router 的整库配置快照（exportDb 结果）。
import { SUPABASE_TABLE_SQL, SUPABASE_GRANT_SQL } from "./constants.js";
import { pushSnapshotBlob, pullSnapshotBlob } from "./snapshot.js";

const providers = new Map();

export function registerProvider(name, impl) {
  if (!name || !impl) throw new Error("Provider 需要 name 与 impl");
  providers.set(name, impl);
}

export function listProviders() {
  return [...providers.keys()];
}

export function getProvider(name) {
  return providers.get(name) || null;
}

// 每个 provider 必填字段与密钥字段（密钥回显脱敏、留空不修改）。
export const PROVIDER_REQUIRED_FIELDS = {
  turso: ["tursoUrl", "token"],
  cloudflare: ["accountId", "databaseId", "apiToken"],
  supabase: ["supabaseUrl", "apiKey"],
};

export const PROVIDER_SECRET_FIELDS = {
  turso: ["token"],
  cloudflare: ["apiToken"],
  supabase: ["apiKey"],
};

export const ALL_SECRET_FIELDS = [...new Set(Object.values(PROVIDER_SECRET_FIELDS).flat())];

const BLOB_TABLE_SQL = "CREATE TABLE IF NOT EXISTS sync_blob (project_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at TEXT NOT NULL)";
const UPSERT_SQL = "INSERT INTO sync_blob (project_id, payload, updated_at) VALUES (?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at";
const nowIso = () => new Date().toISOString();

function requireConfig(label, config, fields) {
  const missing = fields.filter((f) => !String(config?.[f] ?? "").trim());
  if (missing.length) throw new Error(`${label} 缺少配置：${missing.join(" / ")}`);
}

function isAlreadyFriendly(msg) {
  return /^(Turso|Cloudflare D1|Supabase|云端备份|10router)/.test(msg);
}

// ─── turso：SQL over HTTP /v2/pipeline ───
// 请求：POST https://<db>.turso.io/v2/pipeline  body {requests:[{type:"execute",stmt:{sql,args}},{type:"close"}]}
// 文档：https://docs.turso.tech/sdk/http/reference
function tursoPipelineUrl(tursoUrl) {
  const raw = String(tursoUrl || "").trim();
  if (!/^(libsql|turso|https?):\/\//i.test(raw)) return "";
  return `${raw.replace(/^(libsql|turso):\/\//i, "https://").replace(/\/+$/, "")}/v2/pipeline`;
}

function toTursoArg(value) {
  if (value === null || value === undefined) return { type: "null" };
  if (typeof value === "number") {
    return Number.isInteger(value)
      ? { type: "integer", value: String(value) }
      : { type: "float", value };
  }
  return { type: "text", value: String(value) };
}

function fromTursoCell(cell) {
  if (!cell || cell.type === "null") return null;
  if (cell.type === "integer") return Number(cell.value);
  return cell.value ?? null;
}

async function tursoExecute(config, sql, args = []) {
  const url = tursoPipelineUrl(config?.tursoUrl);
  if (!url) throw new Error("Turso 需要配置 Database URL（libsql:// 开头）");
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${String(config?.token || "")}`,
    },
    body: JSON.stringify({
      requests: [
        { type: "execute", stmt: { sql, args: args.map(toTursoArg) } },
        { type: "close" },
      ],
    }),
  });
  const text = await res.text().catch(() => "");
  if (!res.ok) throw new Error(`Turso 拒绝请求：${res.status} ${text.slice(0, 200)}`);
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error("Turso 返回了无法解析的响应");
  }
  const first = Array.isArray(body?.results) ? body.results[0] : null;
  if (!first) throw new Error("Turso 响应缺少结果");
  if (first.type === "error") throw new Error(`Turso 执行失败：${first.error?.message || "未知错误"}`);
  const result = first.response?.result || {};
  const cols = (result.cols || []).map((c) => c.name);
  return (result.rows || []).map((row) => Object.fromEntries(row.map((cell, i) => [cols[i], fromTursoCell(cell)])));
}

function tursoAdapter(config) {
  return {
    async put(key, payload) {
      await tursoExecute(config, UPSERT_SQL, [key, payload, nowIso()]);
    },
    async get(key) {
      const rows = await tursoExecute(config, "SELECT payload FROM sync_blob WHERE project_id = ?", [key]);
      return rows.length ? rows[0].payload : null;
    },
    async list(prefix) {
      const rows = await tursoExecute(config, "SELECT project_id FROM sync_blob WHERE project_id LIKE ?", [`${prefix}%`]);
      return rows.map((r) => r.project_id).filter((k) => typeof k === "string");
    },
    async del(keys) {
      for (const key of keys) await tursoExecute(config, "DELETE FROM sync_blob WHERE project_id = ?", [key]);
    },
  };
}

function tursoFriendlyError(err, config) {
  const msg = String(err?.message || err);
  if (/401|unauthori[sz]ed/i.test(msg) && !msg.includes("鉴权失败")) {
    return "Turso 鉴权失败（401）：token 无效或已过期，请重新生成 token 后更新配置";
  }
  if (isAlreadyFriendly(msg)) return msg;
  if (!String(config?.tursoUrl || "").trim()) return "Turso 需要配置 Database URL（libsql:// 开头）";
  return `Turso 备份失败：${msg.slice(0, 200)}`;
}

registerProvider("turso", {
  label: "Turso",
  validate(config) {
    requireConfig("Turso", config, PROVIDER_REQUIRED_FIELDS.turso);
    if (!tursoPipelineUrl(config.tursoUrl)) throw new Error("Turso 需要配置 Database URL（libsql:// 开头）");
  },
  async push(key, payload, config) {
    try {
      await tursoExecute(config, BLOB_TABLE_SQL);
      return await pushSnapshotBlob(tursoAdapter(config), payload, { key });
    } catch (err) {
      throw new Error(tursoFriendlyError(err, config));
    }
  },
  async pull(key, config) {
    try {
      return await pullSnapshotBlob(tursoAdapter(config), { key });
    } catch (err) {
      throw new Error(tursoFriendlyError(err, config));
    }
  },
});

// ─── cloudflare：D1 REST API ───
// POST https://api.cloudflare.com/client/v4/accounts/{accountId}/d1/database/{databaseId}/query
// body {sql, params}；数据同样存 sync_blob 表（表由本模块自动创建）。
async function d1Query(config, sql, params = []) {
  const { accountId, databaseId, apiToken } = config || {};
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(databaseId)}/query`;
  const body = params.length ? { sql, params } : { sql };
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiToken}` },
    body: JSON.stringify(body),
  });
  const text = await res.text().catch(() => "");
  if (!res.ok) throw new Error(`Cloudflare D1 拒绝请求：${res.status} ${text.slice(0, 200)}`);
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("Cloudflare D1 返回了无法解析的响应");
  }
  if (json?.success === false) {
    const detail = Array.isArray(json.errors)
      ? json.errors.map((e) => e?.message).filter(Boolean).join("；")
      : "";
    throw new Error(`Cloudflare D1 执行失败：${detail || "未知错误"}`);
  }
  return json?.result?.[0]?.results || [];
}

function d1Adapter(config) {
  return {
    async put(key, payload) {
      await d1Query(config, UPSERT_SQL, [key, payload, nowIso()]);
    },
    async get(key) {
      const rows = await d1Query(config, "SELECT payload FROM sync_blob WHERE project_id = ?", [key]);
      return rows.length ? rows[0].payload : null;
    },
    async list(prefix) {
      const rows = await d1Query(config, "SELECT project_id FROM sync_blob WHERE project_id LIKE ?", [`${prefix}%`]);
      return rows.map((r) => r.project_id).filter((k) => typeof k === "string");
    },
    async del(keys) {
      for (const key of keys) await d1Query(config, "DELETE FROM sync_blob WHERE project_id = ?", [key]);
    },
  };
}

function d1FriendlyError(err, config) {
  const msg = String(err?.message || err);
  if (/401|403|unauthori[sz]ed|forbidden/i.test(msg) && !msg.includes("鉴权失败")) {
    return "Cloudflare 鉴权失败：apiToken 无效或缺少 D1 编辑权限，请到 Cloudflare 控制台重新生成后更新配置";
  }
  if (isAlreadyFriendly(msg)) return msg;
  if (!String(config?.accountId || "").trim() || !String(config?.databaseId || "").trim() || !String(config?.apiToken || "").trim()) {
    return "Cloudflare D1 需要配置 accountId / databaseId / apiToken";
  }
  return `Cloudflare D1 备份失败：${msg.slice(0, 200)}`;
}

registerProvider("cloudflare", {
  label: "Cloudflare D1",
  validate(config) {
    requireConfig("Cloudflare D1", config, PROVIDER_REQUIRED_FIELDS.cloudflare);
  },
  async push(key, payload, config) {
    try {
      await d1Query(config, BLOB_TABLE_SQL);
      return await pushSnapshotBlob(d1Adapter(config), payload, { key });
    } catch (err) {
      throw new Error(d1FriendlyError(err, config));
    }
  },
  async pull(key, config) {
    try {
      return await pullSnapshotBlob(d1Adapter(config), { key });
    } catch (err) {
      throw new Error(d1FriendlyError(err, config));
    }
  },
});

// ─── supabase：PostgREST ───
// 表需先手动建（界面可复制 SUPABASE_TABLE_SQL）。为保护含明文凭据的备份，
// 建议用 service_role / secret key 并让 sync_blob 表不向 anon 开放。
function supabaseBaseUrl(supabaseUrl) {
  const raw = String(supabaseUrl || "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(raw)) return "";
  return raw;
}

function supabaseAdapter(config) {
  const base = supabaseBaseUrl(config.supabaseUrl);
  const key = String(config.apiKey || "");
  const headers = { apikey: key, Authorization: `Bearer ${key}` };
  const tableUrl = `${base}/rest/v1/sync_blob`;
  return {
    async put(k, payload) {
      const res = await fetch(tableUrl, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json", Prefer: "resolution=merge-duplicates" },
        body: JSON.stringify([{ project_id: k, payload, updated_at: nowIso() }]),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`Supabase 拒绝写入：${res.status} ${text.slice(0, 200)}`);
      }
    },
    async get(k) {
      const res = await fetch(`${tableUrl}?project_id=eq.${encodeURIComponent(k)}&select=payload`, { headers });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`Supabase 拒绝读取：${res.status} ${text.slice(0, 200)}`);
      }
      const rows = await res.json().catch(() => []);
      return Array.isArray(rows) && rows.length ? rows[0].payload : null;
    },
    async list(prefix) {
      const res = await fetch(`${tableUrl}?project_id=like.${encodeURIComponent(prefix)}*&select=project_id`, { headers });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`Supabase 拒绝查询分片：${res.status} ${text.slice(0, 200)}`);
      }
      const rows = await res.json().catch(() => []);
      return Array.isArray(rows) ? rows.map((r) => r.project_id).filter((x) => typeof x === "string") : [];
    },
    async del(keys) {
      if (!keys.length) return;
      const list = keys.map((k) => encodeURIComponent(`"${k}"`)).join(",");
      const res = await fetch(`${tableUrl}?project_id=in.(${list})`, { method: "DELETE", headers });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`Supabase 拒绝清理旧分片：${res.status} ${text.slice(0, 200)}`);
      }
    },
  };
}

function supabaseFriendlyError(err, config) {
  const msg = String(err?.message || err);
  if (/42501|permission denied/i.test(msg)) {
    return `Supabase 没有 sync_blob 表权限（403）：请在 Supabase SQL Editor 执行这句授权：\n${SUPABASE_GRANT_SQL}\n（或直接重跑页面「复制 SQL」里的完整建表 SQL）`;
  }
  if (/401|api key/i.test(msg) && !msg.includes("鉴权失败")) {
    return "Supabase 鉴权失败（401）：API Key 无效，请在 Supabase 控制台 Settings → API 复制正确的 key";
  }
  if (/404|not found|does not exist|relation/i.test(msg) && !msg.includes("未找到 sync_blob")) {
    return `Supabase 未找到 sync_blob 表：请先在 Supabase SQL Editor 执行建表 SQL（页面上可复制）\n${SUPABASE_TABLE_SQL}`;
  }
  if (isAlreadyFriendly(msg)) return msg;
  if (!supabaseBaseUrl(config?.supabaseUrl)) return "Supabase 需要配置 Project URL（https:// 开头）";
  return `Supabase 备份失败：${msg.slice(0, 200)}`;
}

registerProvider("supabase", {
  label: "Supabase",
  validate(config) {
    requireConfig("Supabase", config, PROVIDER_REQUIRED_FIELDS.supabase);
    if (!supabaseBaseUrl(config.supabaseUrl)) throw new Error("Supabase 需要配置 Project URL（https:// 开头）");
  },
  async push(key, payload, config) {
    try {
      return await pushSnapshotBlob(supabaseAdapter(config), payload, { key });
    } catch (err) {
      throw new Error(supabaseFriendlyError(err, config));
    }
  },
  async pull(key, config) {
    try {
      return await pullSnapshotBlob(supabaseAdapter(config), { key });
    } catch (err) {
      throw new Error(supabaseFriendlyError(err, config));
    }
  },
});
