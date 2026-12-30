// 云端备份 provider：turso（libSQL HTTP pipeline）/ cloudflare（D1 REST API）/ supabase（PostgREST）。
// 三家都用原生 fetch 访问，零新增依赖；云端统一用 sync_blob(project_id, payload, updated_at) 存分片文本。
// 协议与 dev-board 云端同步一致，区别只是这里备份的是 10router 的整库配置快照（exportDb 结果）。
import net from "node:net";
import { SUPABASE_TABLE_SQL, SUPABASE_GRANT_SQL } from "./constants.js";
import { pushSnapshotBlob, pullSnapshotBlob } from "./snapshot.js";

const providers = new Map();

// 远端不可达/挂起时必须有超时，否则 globalThis.__cloudBackupRunning 会长期为 true，
// 阻塞后续手动与定时备份。
const FETCH_TIMEOUT_MS = 30_000;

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

// 把 IPv6 展开成 8 个 16 位分组（处理 `::` 压缩与末尾点分 IPv4），非法返回 null。
function expandIPv6Groups(addr) {
  let text = String(addr || "").toLowerCase();
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (tail) {
    const [a, b, c, d] = tail[1].split(".").map(Number);
    text = `${text.slice(0, -tail[1].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 ? (halves[1] ? halves[1].split(":") : []) : null;
  const groups = rest === null ? head : [...head, ...Array(8 - head.length - rest.length).fill("0"), ...rest];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

function groupsToIPv4(hi, lo) {
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

// 出站 URL 防 SSRF：只放行公网 HTTPS，拒绝 http://、用户名密码、回环/内网/链路本地地址
// （包括 127.0.0.1、10/8、172.16/12、192.168/16、169.254.169.254、::1、fc00::/7 等）。
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
    return false;
  }
  if (net.isIPv6(ip)) {
    const groups = expandIPv6Groups(ip);
    if (!groups) return true; // 解析不了就按内网处理（fail-closed）
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
    const zeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
    // ::（未指定）与 ::1（回环）
    if (zeroPrefix && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true;
    // IPv4 映射（::ffff:a.b.c.d）与已废弃的 IPv4 兼容形式（::a.b.c.d）：WHATWG URL 会把
    // [::ffff:127.0.0.1] 序列化成十六进制 [::ffff:7f00:1]，直接拿 "7f00:1" 递归既不是 IPv4
    // 也不是 IPv6 会漏放行，这里先展开分组再还原成点分四段。
    if (zeroPrefix && (g5 === 0xffff || g5 === 0)) return isPrivateIp(groupsToIPv4(g6, g7));
    // IPv4-translated（::ffff:0:a.b.c.d）同样内嵌 IPv4。
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
      return isPrivateIp(groupsToIPv4(g6, g7));
    }
    // NAT64（64:ff9b::/96）与 6to4（2002::/16）内嵌 IPv4，按内嵌地址判断。
    if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return isPrivateIp(groupsToIPv4(g6, g7));
    }
    if (g0 === 0x2002) return isPrivateIp(groupsToIPv4(g1, g2));
    if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }
  return false;
}

function assertPublicHttpsUrl(raw, label) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${label} 需要有效的 HTTPS URL`);
  }
  if (url.protocol !== "https:") {
    throw new Error(`${label} 只允许 https:// 地址（不允许 http:// 或内网地址）`);
  }
  if (url.username || url.password) {
    throw new Error(`${label} 不允许在 URL 中携带用户名或密码`);
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error(`${label} 不允许指向本机或内网地址`);
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error(`${label} 不允许指向内网/回环地址`);
  } else if (!host.includes(".")) {
    throw new Error(`${label} 不允许指向内网主机名`);
  }
  return url;
}

function friendlyTimeout(msg, label) {
  if (/timeout|timed? out|aborted/i.test(msg)) {
    return `${label} 请求超时（超过 ${FETCH_TIMEOUT_MS / 1000} 秒），请检查网络或云端服务状态`;
  }
  return null;
}

// 三家 fetch 都带 redirect: "error"：服务端 302 跳转（可能被引向内网或云元数据地址）会被直接拒绝。
function friendlyRedirect(err, label) {
  const msg = `${err?.message || ""} ${err?.cause?.message || ""} ${err?.cause?.code || ""}`;
  if (/redirect/i.test(msg)) {
    return `${label} 接口返回了重定向，已按安全策略拒绝跟随（请确认 URL 与账号配置，勿指向会跳转的地址）`;
  }
  return null;
}

function friendlyCause(err) {
  const cause = err?.cause ? (err.cause.code || err.cause.message || String(err.cause)) : "";
  return cause ? `（${cause}）` : "";
}

// ─── turso：SQL over HTTP /v2/pipeline ───
// 请求：POST https://<db>.turso.io/v2/pipeline  body {requests:[{type:"execute",stmt:{sql,args}},{type:"close"}]}
// 文档：https://docs.turso.tech/sdk/http/reference
function tursoPipelineUrl(tursoUrl) {
  const raw = String(tursoUrl || "").trim();
  if (!/^(libsql|turso|https?):\/\//i.test(raw)) return "";
  const normalized = raw.replace(/^(libsql|turso):\/\//i, "https://").replace(/\/+$/, "");
  assertPublicHttpsUrl(normalized, "Turso Database URL");
  return `${normalized}/v2/pipeline`;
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
    redirect: "error",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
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
  const timeout = friendlyTimeout(msg, "Turso");
  if (timeout) return timeout;
  const redirect = friendlyRedirect(err, "Turso");
  if (redirect) return redirect;
  if (/no such table/i.test(msg)) {
    return "Turso 远端未找到 sync_blob 表：首次同步会自动建表，若仍报此错请检查 Database URL 是否指向正确的数据库";
  }
  if (isAlreadyFriendly(msg)) return msg;
  if (!String(config?.tursoUrl || "").trim()) return "Turso 需要配置 Database URL（libsql:// 开头）";
  return `Turso 备份失败：${msg.slice(0, 200)}${friendlyCause(err)}`;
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
      // 同步是「先拉后推」：全新库首次 pull 时表还不存在，先建表（与 push 一致）。
      await tursoExecute(config, BLOB_TABLE_SQL);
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
    redirect: "error",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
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
  const timeout = friendlyTimeout(msg, "Cloudflare D1");
  if (timeout) return timeout;
  const redirect = friendlyRedirect(err, "Cloudflare D1");
  if (redirect) return redirect;
  if (/no such table/i.test(msg)) {
    return "Cloudflare D1 远端未找到 sync_blob 表：首次同步会自动建表，若仍报此错请检查 accountId / databaseId 是否正确";
  }
  if (isAlreadyFriendly(msg)) return msg;
  if (!String(config?.accountId || "").trim() || !String(config?.databaseId || "").trim() || !String(config?.apiToken || "").trim()) {
    return "Cloudflare D1 需要配置 accountId / databaseId / apiToken";
  }
  return `Cloudflare D1 备份失败：${msg.slice(0, 200)}${friendlyCause(err)}`;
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
      // 与 turso 同理：全新 D1 库首次 pull 前先建表，避免 no such table: sync_blob。
      await d1Query(config, BLOB_TABLE_SQL);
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
  assertPublicHttpsUrl(raw, "Supabase Project URL");
  return raw;
}

function supabaseAdapter(config) {
  const base = supabaseBaseUrl(config.supabaseUrl);
  const key = String(config.apiKey || "");
  const headers = { apikey: key, Authorization: `Bearer ${key}` };
  const tableUrl = `${base}/rest/v1/sync_blob`;
  const fetchOpts = { redirect: "error", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers };
  return {
    async put(k, payload) {
      const res = await fetch(tableUrl, {
        ...fetchOpts,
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
      const res = await fetch(`${tableUrl}?project_id=eq.${encodeURIComponent(k)}&select=payload`, fetchOpts);
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`Supabase 拒绝读取：${res.status} ${text.slice(0, 200)}`);
      }
      const rows = await res.json().catch(() => []);
      return Array.isArray(rows) && rows.length ? rows[0].payload : null;
    },
    async list(prefix) {
      const res = await fetch(`${tableUrl}?project_id=like.${encodeURIComponent(prefix)}*&select=project_id`, fetchOpts);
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
      const res = await fetch(`${tableUrl}?project_id=in.(${list})`, { ...fetchOpts, method: "DELETE" });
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
  const timeout = friendlyTimeout(msg, "Supabase");
  if (timeout) return timeout;
  const redirect = friendlyRedirect(err, "Supabase");
  if (redirect) return redirect;
  if (/404|not found|does not exist|relation/i.test(msg) && !msg.includes("未找到 sync_blob")) {
    return `Supabase 未找到 sync_blob 表：请先在 Supabase SQL Editor 执行建表 SQL（页面上可复制）\n${SUPABASE_TABLE_SQL}`;
  }
  if (isAlreadyFriendly(msg)) return msg;
  if (!String(config?.supabaseUrl || "").trim()) return "Supabase 需要配置 Project URL（https:// 开头）";
  return `Supabase 备份失败：${msg.slice(0, 200)}${friendlyCause(err)}`;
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
