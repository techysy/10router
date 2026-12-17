/**
 * TeleAI 开放平台（星辰 MaaS，api-maas.teleai.com.cn）的宿主侧运行时装配。
 *
 * 上游是标准 OpenAI Chat Completions：`Authorization: Bearer <API Key>`（与
 * `x-api-key` 等价，但两者不能同时传），流式是普通 `data:` SSE，以 `data: [DONE]`
 * 结束。它没有 OAuth/刷新，也不需要 translator。
 *
 * 为什么放在 src 而不是给 open-sse 加 registry：引擎的 registry 是脚本生成的
 * 供应商配置，`open-sse` 有白名单闸门（见 open-sse/AGENTS.md）；而 DefaultExecutor
 * 的 `buildUrl`/`buildHeaders` 会优先使用凭据上的 `runtimeTransport`（Loomy Core
 * 用的同一机制）。宿主在这里把 baseUrl/鉴权挂到 `runtimeTransport` 上，引擎无需
 * 改动即可把 `teleai/<model>` 发到开放平台。
 */

export const TELEAI_DEFAULT_BASE_URL = "https://api-maas.teleai.com.cn/v1";

function resolveBaseUrl(psd) {
  const raw = psd && typeof psd.baseUrl === "string" ? psd.baseUrl.trim() : "";
  // 只接受 https 的显式覆盖（私有网关/反代）；空值回落到官方地址。
  if (raw && /^https:\/\//i.test(raw)) return raw.replace(/\/+$/, "");
  return TELEAI_DEFAULT_BASE_URL;
}

/**
 * 生成 DefaultExecutor 可用的 runtimeTransport。
 * baseUrl 已经是完整端点，executor 不会再次拼接 `/chat/completions`。
 */
export function teleaiChatTransport(connection) {
  const psd = connection?.providerSpecificData || {};
  return {
    baseUrl: `${resolveBaseUrl(psd)}/chat/completions`,
    format: "openai",
    auth: { combined: true, header: "Authorization", scheme: "bearer" },
  };
}

function upstreamMessage(bodyText) {
  if (typeof bodyText !== "string" || !bodyText.trim()) return null;
  try {
    const parsed = JSON.parse(bodyText);
    const message = parsed?.message ?? parsed?.error?.message ?? parsed?.msg;
    return typeof message === "string" && message.trim() ? message.trim().slice(0, 200) : null;
  } catch {
    return null;
  }
}

/**
 * 探活失败时的用户可读原因。
 *
 * 开放平台的错误体不是 OpenAI 结构，而是
 * `{success:false, code:"10011021", httpStatus:401, message:"协议入口 API Key 不能为空"}`，
 * 直接把 `HTTP 401` 抛给用户会丢掉 key 缺失/未订阅这类关键信息。
 */
export function describeTeleaiProbeError(status, bodyText) {
  if (status === 401 || status === 403) {
    const detail = upstreamMessage(bodyText);
    return detail ? `Invalid API key: ${detail}` : "Invalid API key";
  }
  if (status === 402) {
    return "TeleAI quota exhausted — subscribe the model or top up in the 星辰 MaaS console";
  }
  const detail = upstreamMessage(bodyText);
  return detail ? `HTTP ${status}: ${detail}` : `HTTP ${status}`;
}
