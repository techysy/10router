// 云端备份模块共享常量（服务端 provider 与 dashboard 页面共用，不依赖 node 内置模块）。
// 云端表结构与 dev-board 云端同步保持一致：sync_blob(project_id, payload, updated_at)。
// 10router 只有一个库，固定用 BACKUP_KEY 作清单键，分片键为 `<key>::<gen>::c<i>`。
export const BACKUP_KEY = "10router";
// 分片大小（UTF-8 字节）：Cloudflare D1 / Supabase 单请求有体积限制，64KB 留足余量。
export const CHUNK_BYTES = 64 * 1024;
export const CHUNK_SEP = "::";
// Supabase 没有执行任意 SQL 的接口，需用户在 SQL Editor 手动建表（界面可复制）。
// 10router 用 secret key（service_role 角色）读写：必须显式 GRANT 表权限（否则 403 42501），
// 并开启 RLS 且不给 anon 任何策略——备份含明文凭据，不能让 publishable key 读到。
export const SUPABASE_TABLE_SQL = [
  "CREATE TABLE IF NOT EXISTS public.sync_blob (",
  "  project_id TEXT PRIMARY KEY,",
  "  payload TEXT NOT NULL,",
  "  updated_at TEXT NOT NULL",
  ");",
  "GRANT SELECT, INSERT, UPDATE, DELETE ON public.sync_blob TO service_role;",
  "ALTER TABLE public.sync_blob ENABLE ROW LEVEL SECURITY;",
].join("\n");
// 只补授权（旧版 SQL 建过表、但 service_role 没权限时在 SQL Editor 单独执行这一句）。
export const SUPABASE_GRANT_SQL =
  "GRANT SELECT, INSERT, UPDATE, DELETE ON public.sync_blob TO service_role;";
