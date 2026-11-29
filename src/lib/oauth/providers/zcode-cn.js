import crypto from "crypto";
import { ZCODE_CN_OAUTH_CONFIG } from "../constants/oauth.js";

// ZCode 国内线（zai_cn）OAuth — ZCode CLI 轮询流程的 CN 分支（同 glm.js 的协议，
// 2026-11-29 真实登录实测闭环）。与 glm（国际线）的差异：
//   - init 带 {"provider":"zai_cn"}，授权页在 zchat.z.ai（+86 验证码/密码/微信扫码）
//   - ready 载荷 {status, token, user, zai:{}, bigmodel:{}} —— zai_cn 线只给 plan JWT
//     （204 字符 HS256，claims user_id/token_version/sub/iat，无 exp），不发 oauth
//     access/refresh 对，也没有 glm 那条「OAuth token → 业务 JWT → coding-plan key」
//     换 key 链。连接 accessToken = plan JWT 本身，无 refresh，被吊销就重登。
const zcodeCn = {
  config: ZCODE_CN_OAUTH_CONFIG,
  flowType: "device_code",
  requestDeviceCode: async (config) => {
    // 本地随机 poll token：作为整条 CLI 流程的会话凭证（同 glm）
    const zcodePollToken = crypto.randomBytes(32).toString("hex");
    const response = await fetch(config.cliInitUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${zcodePollToken}`,
      },
      body: JSON.stringify({ provider: config.providerId || "zai_cn" }),
    });
    if (!response.ok) {
      const error = await response.text();
      throw new Error(`ZCode CN OAuth init failed: ${error}`);
    }
    const payload = await response.json();
    if (!isSuccessCode(payload.code) || !payload.data) {
      throw new Error(payload.msg || "ZCode CN OAuth init returned no data");
    }
    const data = payload.data;
    if (!data.flow_id || !data.authorize_url) {
      throw new Error("ZCode CN OAuth init response missing flow_id/authorize_url");
    }
    return {
      device_code: data.flow_id,
      verification_uri: data.authorize_url,
      // expires_at 是上游绝对时间戳；换算为相对秒数供 UI 倒计时
      expires_in: relativeSeconds(data.expires_at) ?? 300,
      interval: data.poll_interval_sec || 3,
      _zcodePollToken: zcodePollToken,
    };
  },
  pollToken: async (config, deviceCode, _codeVerifier, extraData) => {
    const zcodePollToken = extraData?._zcodePollToken;
    if (!zcodePollToken) {
      return {
        ok: true,
        data: {
          error: "access_denied",
          error_description: "Missing ZCode CN poll token — restart the login flow",
        },
      };
    }

    const response = await fetch(`${config.cliPollUrl}/${encodeURIComponent(deviceCode)}`, {
      headers: { Authorization: `Bearer ${zcodePollToken}` },
    });
    if (!response.ok) {
      return {
        ok: true,
        data: {
          error: "access_denied",
          error_description: `ZCode CN poll failed (HTTP ${response.status})`,
        },
      };
    }
    const payload = await response.json();
    if (!isSuccessCode(payload.code)) {
      return {
        ok: true,
        data: { error: "access_denied", error_description: payload.msg || "ZCode CN poll failed" },
      };
    }

    const data = payload.data || {};
    if (data.status === "pending") {
      return { ok: true, data: { error: "authorization_pending" } };
    }
    if (data.status === "failed") {
      return {
        ok: true,
        data: {
          error: "access_denied",
          error_description: "ZCode CN authorization failed or was cancelled",
        },
      };
    }
    if (data.status !== "ready") {
      return {
        ok: true,
        data: { error: "authorization_pending", error_description: `Unknown status: ${data.status}` },
      };
    }

    // zai_cn 线的 plan JWT 在顶层 data.token（实测 204 字符 HS256，无 exp）。
    // zai_cn 键为空对象、无 access/refresh 对——顶层兜底只防载荷漂移。
    const planJwt = data.token || "";
    if (!planJwt) {
      return {
        ok: true,
        data: {
          error: "access_denied",
          error_description: "ZCode CN poll response missing plan token",
        },
      };
    }

    return {
      ok: true,
      data: {
        access_token: planJwt,
        _zcodeUser: data.user || {},
      },
    };
  },
  mapTokens: (tokens) => {
    const user = tokens._zcodeUser || {};
    const displayName = user.name || user.email || null;
    return {
      accessToken: tokens.access_token,
      refreshToken: null,
      email: user.email || null,
      ...(displayName ? { displayName } : {}),
      providerSpecificData: {
        authMethod: "cli_poll",
        username: user.name || undefined,
        userId: user.user_id || undefined,
      },
    };
  },
};

function isSuccessCode(code) {
  return code === undefined || code === null || code === 0 || code === 200 || code === "0" || code === "200";
}

// 绝对时间戳（秒或毫秒）→ 距现在的秒数；缺失/非法返回 null。
function relativeSeconds(expiresAt) {
  const raw = Number(expiresAt);
  if (!Number.isFinite(raw) || raw <= 0) return null;
  const ms = raw > 1e12 ? raw : raw * 1000;
  const seconds = Math.floor((ms - Date.now()) / 1000);
  return seconds > 0 ? seconds : null;
}

export default zcodeCn;
