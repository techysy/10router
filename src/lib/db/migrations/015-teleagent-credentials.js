// Migration 015 — TeleAgent 凭据拆分与「门户 token 当聊天 JWT」清理。
//
// 背景：旧版 teleagentCheckin 把门户 operationToken 写进 accessToken，并在
// 签到 401 时用 token-refresh 续期。聊天网关把 accessToken 当 SSO JWT 发出，
// 结果是稳定的 401/风控。迁移把字段拆开，并让这类旧行进入 needs-reauth。
//
// 三类旧行（实施方案 §4.3）：
//   1. 正常门户行：apiKey 解析出 operationToken → 补 psd.portalToken/operToken/
//      userId/authMethod/deviceId/installId/appVersion；
//   2. 危险行：accessToken 不是 SSO JWT（或与门户 token 相同）→ 值移入
//      psd.portalToken（若缺）、清空 accessToken、标记 legacyPortalAsChat +
//      needs-reauth；
//   3. 凭据不可解密：跳过不动（写回会抹掉密文）。
//
// 幂等：只补缺失字段；重复执行不产生字节变化。不打印任何 token（含截断/哈希）。

import {
  decryptConnectionData,
  encryptConnectionData,
} from "../crypto/credentialCipher.js";
import { isTeleagentSsoJwt } from "open-sse/executors/teleagent.js";
import { TELEAGENT_DEFAULT_APP_VERSION } from "open-sse/config/teleagentConfig.js";
import { parseTeleagentCredential } from "../../../sse/services/teleagentCredential.js";
import {
  resolveTeleagentIdentity,
  sanitizeTeleagentAppVersion,
} from "../../../sse/services/teleagentIdentity.js";

const ROW_PROVIDER = "teleagent";
const LEGACY_METHOD = "paste-legacy";
const REAUTH_MESSAGE =
  "TeleAgent 旧连接曾把门户 operationToken 当作聊天 JWT 使用，已停止发送；请重新授权（浏览器登录或从本机客户端读取）。";

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export default {
  version: 15,
  name: "teleagent-credentials",
  up(db) {
    let rows;
    try {
      rows = db.all(`SELECT id, data FROM providerConnections WHERE provider = ?`, [ROW_PROVIDER]);
    } catch (error) {
      console.warn("[migration] teleagent-credentials: could not read connections:", error?.message || error);
      return;
    }

    let normalized = 0;
    let quarantined = 0;
    let skipped = 0;

    for (const row of rows) {
      let raw;
      try {
        raw = JSON.parse(row.data || "{}");
      } catch {
        skipped += 1;
        continue;
      }

      const { data, error } = decryptConnectionData(raw);
      if (error) {
        // 不可读：保留密文，任何写回都会抹掉它。
        skipped += 1;
        continue;
      }

      const psd = isPlainObject(data.providerSpecificData) ? { ...data.providerSpecificData } : {};
      const legacy = parseTeleagentCredential(data.apiKey || "");
      const accessToken = typeof data.accessToken === "string" ? data.accessToken : "";
      const portalToken = psd.portalToken || legacy.portalToken || "";
      const accessTokenIsSso = isTeleagentSsoJwt(accessToken);
      const accessTokenIsPortal =
        Boolean(accessToken) && (!accessTokenIsSso || (portalToken && accessToken === portalToken));

      let dirty = false;

      if (accessTokenIsPortal && !psd.legacyPortalAsChat) {
        // 旧 accessToken 不能当聊天凭据：保留到门户字段，清掉聊天字段。
        if (!psd.portalToken && accessToken) {
          psd.portalToken = accessToken;
          dirty = true;
        }
        delete data.accessToken;
        dirty = true;
        psd.legacyPortalAsChat = true;
        psd.authMethod = psd.authMethod || LEGACY_METHOD;
        data.testStatus = "needs-reauth";
        data.errorCode = 401;
        data.lastError = REAUTH_MESSAGE;
        data.lastErrorAt = new Date().toISOString();
        dirty = true;
        quarantined += 1;
      }

      const effectivePortal = psd.portalToken || portalToken;
      if (effectivePortal && !psd.portalToken) {
        psd.portalToken = effectivePortal;
        dirty = true;
      }
      if (legacy.operToken && !psd.operToken) {
        psd.operToken = legacy.operToken;
        dirty = true;
      }
      const portalUserId = psd.portalUserId || legacy.portalUserId || "";
      if (portalUserId && !psd.portalUserId) {
        psd.portalUserId = portalUserId;
        dirty = true;
      }
      if (effectivePortal && !psd.authMethod) {
        psd.authMethod = LEGACY_METHOD;
        dirty = true;
      }
      const nextAppVersion = sanitizeTeleagentAppVersion(psd.appVersion, TELEAGENT_DEFAULT_APP_VERSION);
      if ((effectivePortal || accessTokenIsSso) && psd.appVersion !== nextAppVersion) {
        psd.appVersion = nextAppVersion;
        dirty = true;
      }

      const accountKey = portalUserId || "";
      if (accountKey && (!psd.deviceId || !psd.installId)) {
        const identity = resolveTeleagentIdentity({ existing: psd, accountKey });
        if (identity.deviceId && psd.deviceId !== identity.deviceId) {
          psd.deviceId = identity.deviceId;
          dirty = true;
        }
        if (identity.installId && psd.installId !== identity.installId) {
          psd.installId = identity.installId;
          dirty = true;
        }
      }

      // 结构化字段与旧 apiKey 串保持一致（apiKey 只写不读，但签到/导出仍依赖）。
      if (effectivePortal && data.apiKey !== undefined) {
        const cookie = [
          `operationToken=${effectivePortal}`,
          psd.operToken ? `operToken=${psd.operToken}` : "",
          psd.portalUserId ? `userId=${psd.portalUserId}` : "",
        ].filter(Boolean).join("; ");
        if (cookie && data.apiKey !== cookie) {
          data.apiKey = cookie;
          dirty = true;
        }
      }

      if (!dirty) continue;

      data.providerSpecificData = psd;
      try {
        db.run(`UPDATE providerConnections SET data = ? WHERE id = ?`, [
          JSON.stringify(encryptConnectionData(data)),
          row.id,
        ]);
        normalized += 1;
      } catch (writeError) {
        skipped += 1;
        if (skipped === 1) {
          console.warn(
            "[migration] teleagent-credentials: could not write a connection:",
            writeError?.message || writeError,
          );
        }
      }
    }

    if (normalized || quarantined || skipped) {
      console.log(
        `[migration] teleagent-credentials: normalized ${normalized} row(s), ` +
        `quarantined ${quarantined}, skipped ${skipped}`,
      );
    }
  },
};
