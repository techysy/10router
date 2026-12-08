/**
 * Pure mapping for Loomy 2.0 Core credentials pasted into a connection's
 * providerSpecificData.loomyCoreSession. 1.x sessions (CreditDaddy's normal
 * sync shape) stay untouched — chat keeps Bearer on the registry endpoint,
 * models/points keep the `token:` header. A Core credential is explicitly NOT
 * a points credential, so this helper only affects the chat transport.
 */

const LEGACY_CHAT_URL = "https://loomyad.xunfei.cn/api/v1/chat/completions";

/** Accept only a well-shaped 2.0 credential; null means "keep 1.x behavior". */
export function loomyCoreTransportFromPsd(psd) {
  if (!psd || typeof psd !== "object" || !psd.loomyCoreSession || typeof psd.loomyCoreSession !== "object") return null;
  const core = psd.loomyCoreSession;
  const session = core.session ?? core.accessToken;
  if (typeof session !== "string" || !session.trim()) return null;
  // A 2.0 credential is short-lived; never accept an already-expired one —
  // the user must re-mint it from the desktop client instead of getting 401s.
  // When the pasted payload omits expiresAt, treat it as long-lived rather than
  // silently falling back to an older 1.x session that may itself be dead.
  if (typeof core.expiresAt === "number" && Number.isFinite(core.expiresAt) && core.expiresAt <= Date.now()) return null;
  const base = typeof core.baseUrl === "string" && core.baseUrl.startsWith("https://")
    ? core.baseUrl.replace(/\/$/, "")
    : "https://loomyad.xunfei.cn/api/v1";
  return {
    token: session,
    runtimeTransport: {
      baseUrl: `${base}/chat/completions`,
      format: "openai",
      auth: { combined: true, header: "Authorization", scheme: "bearer" },
    },
  };
}

export const LOOMY_LEGACY_CHAT_URL = LEGACY_CHAT_URL;
