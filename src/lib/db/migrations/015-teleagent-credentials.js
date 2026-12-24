// Migration 015 — TeleAgent 凭据拆分（历史迁移，供应商已于 2026-12-19 移除）。
//
// 背景：旧版 teleagentCheckin 把门户 operationToken 写进 accessToken，并在
// 签到 401 时用 token-refresh 续期。聊天网关把 accessToken 当 SSO JWT 发出，
// 结果是稳定的 401/风控。该迁移原本负责把字段拆开并修复旧行。
//
// TeleAgent 供应商整体移除后，相关服务与执行器已删除；本迁移保留版本号占位，
// 避免既有数据库的 schemaVersion 链断裂。残留数据由迁移 017 统一清理。
const migration = {
  version: 15,
  name: "teleagent-credentials",
  up() {
    // No-op: provider removed.
  },
};

export default migration;
