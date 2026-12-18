// TeleAgent 上游错误 → 客户端可行动信息。
//
// 原则（实施方案 §5.1）：签名/版本错与登录过期长得一样，必须分别给出下一步；
// 401/403/模型无权不自动换号重试；402 允许签到恢复；429/5xx 保留宿主常规退避。

import { getExecutor } from "open-sse/executors/index.js";

export const TELEAGENT_LOCAL_LIMIT_CODE = "TELEAGENT_LOCAL_RATE_LIMIT";

/**
 * @param {{status:number, error:string, headers?:object}} result chatCore 失败结果
 */
export function mapTeleagentFailure(result) {
  const status = Number(result?.status) || 502;
  const raw = String(result?.error || "");
  // 本机缺网关 apiKey 不是上游 401：把它归到 40105 类并提供获取指引。
  if (/gateway apiKey|GATEWAY_KEY_MISSING/i.test(raw)) {
    return {
      status: 401,
      message:
        "未配置 TeleAgent 网关 apiKey（对应上游 40105 类）。请在连接页填入网关 apiKey，"
        + "可从本机 TeleAgent 客户端自动读取，或向分享者索取；这不是你的账号密码。",
      code: "gateway_key_missing",
      teleagentCode: 40105,
      noFallback: true,
      markNeedsReauth: false,
      retryable: false,
    };
  }
  let parsed;
  try {
    parsed = getExecutor("teleagent").parseError({ status, headers: result?.headers || {} }, String(result?.error || ""));
  } catch {
    parsed = { status, message: String(result?.error || `HTTP ${status}`), code: "upstream_error" };
  }

  const noFallback = status === 401 || parsed.status === 403;
  return {
    status: parsed.status || status,
    message: parsed.message || `TeleAgent 请求失败（HTTP ${status}）`,
    code: parsed.code || "upstream_error",
    teleagentCode: parsed.teleagentCode ?? null,
    noFallback,
    markNeedsReauth: status === 401,
    retryable: status === 429 || status >= 500,
  };
}

export function teleagentLocalLimitBody(message, retryAfterMs) {
  return {
    error: {
      message,
      type: "rate_limit_error",
      code: TELEAGENT_LOCAL_LIMIT_CODE,
      local: true,
      retry_after_ms: Math.max(0, Math.round(retryAfterMs || 0)),
    },
  };
}
