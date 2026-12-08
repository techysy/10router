/**
 * Loomy 2.0 微信扫码登录（workspace 面）。
 *
 * 2.0 官网登录不再走 account.xfinfr.com 签名短信链，而是 workspace 页面
 * cookie 会话。协议（逆向自 loomy-desktop-v2 2.0.0 客户端源码）：
 *   POST /api/workspace/auth/wechat/login/start {}
 *     -> {state(48hex), expiresIn, appId, redirectUri, authorizationUrl}
 *   浏览器打开 authorizationUrl（微信开放平台二维码页）扫码
 *     -> 跳回 redirectUri?code=..&state=..（回调在官网域，10R 拿不到 code，
 *        沿用 QuWork 方案：用户把回调后的浏览器地址粘回来）
 *   POST /api/workspace/auth/wechat/login {code,state}（同一 cookie jar）
 *     -> Set-Cookie loomy_web_session（登录成功）；未绑定手机时 200
 *        {status:"phone_required", nickname, avatarUrl, expiresIn}，此时必须
 *        先在官网完成手机号绑定，10R 不做短信绑号（验证码 + GT4 在官网）。
 *   POST /api/workspace/auth/model-session {}（同一 jar）
 *     -> {userId, session, baseUrl, expiresAt}（短期 Core credential）
 *
 * 10R 连接存的仍是「一个 session 字段」：这里直接把 Core credential 存进
 * providerSpecificData.loomyCoreSession，连接 apiKey 放 credential.session
 * 以兼容按 apiKey 展示/脱敏的路径（chat 由 loomyCoreCredential 自动切 Bearer）。
 *
 * 纯函数 + fetch，不依赖 DB；路由层负责限流/落库。
 */

const WORKSPACE_BASE = "https://loomy.xunfei.cn";
const STATE_RE = /^[a-f0-9]{48}$/;
const CALLBACK_CODE_RE = /[?&]code=([^&#]+)/;
const CALLBACK_STATE_RE = /[?&]state=([^&#]+)/;

/**
 * The start endpoint plants an HttpOnly `loomy_wechat_login` cookie (600s) —
 * that cookie IS the client session of the login handshake. The login call must
 * present it: without it the site answers WECHAT_LOGIN_EXPIRED, with it the
 * code/state are accepted and the request reaches the business check (real
 * probes: with cookie → 270101 for a bogus code, without → WECHAT_LOGIN_EXPIRED).
 * The QR page lives in the user's browser (another origin), so the cookie never
 * reaches it — the gateway keeps it server-side, keyed by state.
 */
const COOKIE_TTL_MS = 10 * 60 * 1000;
const sessionCookies = new Map();

function rememberCookie(state, cookie) {
  const now = Date.now();
  for (const [key, entry] of sessionCookies) if (now - entry.at > COOKIE_TTL_MS) sessionCookies.delete(key);
  if (cookie) sessionCookies.set(state, { cookie, at: now });
}

function takeCookie(state) {
  const entry = sessionCookies.get(state);
  if (!entry) return "";
  if (Date.now() - entry.at > COOKIE_TTL_MS) {
    sessionCookies.delete(state);
    return "";
  }
  sessionCookies.delete(state); // one-time use, like the code itself
  return entry.cookie;
}

/** 从用户粘贴的官网回调地址中提取 code/state，并校验落在官方回调域。 */
export function parseLoomyWechatCallback(rawUrl) {
  const text = String(rawUrl || "").trim();
  if (!text || text.length > 4096) throw new Error("请粘贴微信登录完成后的浏览器地址");
  let url;
  try { url = new URL(text); } catch { throw new Error("地址格式不正确，请复制完整浏览器地址"); }
  const expected = new URL(`${WORKSPACE_BASE}/oauth/wechat/callback`);
  if (url.origin !== expected.origin || url.pathname !== expected.pathname) {
    throw new Error("这不是 Loomy 微信登录回调地址，请重新复制");
  }
  const code = CALLBACK_CODE_RE.exec(url.search);
  const state = CALLBACK_STATE_RE.exec(url.search);
  if (!code || !state || !STATE_RE.test(state[1])) {
    throw new Error("回调地址缺少有效的授权码，请重新扫码");
  }
  // Decode first: `%0A` is printable in the raw query but becomes a newline
  // after decoding — validate the actual code we will send upstream.
  let decodedCode;
  try { decodedCode = decodeURIComponent(code[1]); } catch { throw new Error("回调地址缺少有效的授权码，请重新扫码"); }
  if (!/^[\x21-\x7e]{1,1024}$/.test(decodedCode)) throw new Error("回调地址缺少有效的授权码，请重新扫码");
  return { code: decodedCode, state: state[1] };
}

/** 第一步：从官网取二维码授权参数（公开端点，无需登录）。 */
export async function createLoomyWechatQr() {
  const res = await fetch(`${WORKSPACE_BASE}/api/workspace/auth/wechat/login/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(15000),
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || payload?.success !== true || !payload?.data) {
    throw new Error(payload?.error || `Loomy 微信登录启动失败 (${res.status})`);
  }
  const data = payload.data;
  if (!STATE_RE.test(data.state) || typeof data.authorizationUrl !== "string" ||
      !data.authorizationUrl.startsWith("https://open.weixin.qq.com/connect/qrconnect")) {
    throw new Error("Loomy 微信登录配置响应无效");
  }
  const expiresIn = Number(data.expiresIn);
  if (!Number.isFinite(expiresIn) || expiresIn <= 0 || expiresIn > 600) throw new Error("Loomy 微信登录配置响应无效");
  // Keep the HttpOnly handshake cookie server-side, keyed by state.
  const startCookie = (res.headers.getSetCookie?.() ?? [])
    .map((c) => c.split(";")[0])
    .filter((c) => c.startsWith("loomy_wechat_login="))
    .join("; ");
  rememberCookie(data.state, startCookie);
  return {
    url: data.authorizationUrl,
    state: data.state,
    expiresIn,
    redirectUri: data.redirectUri || `${WORKSPACE_BASE}/oauth/wechat/callback`,
  };
}

/** Empty cookie jar — one login flow owns every request in the chain. */
function newJar() {
  const cookies = new Map();
  return {
    seed(raw) {
      for (const part of String(raw || "").split(";")) {
        const trimmed = part.trim();
        const idx = trimmed.indexOf("=");
        if (idx > 0) cookies.set(trimmed.slice(0, idx), trimmed.slice(idx + 1));
      }
    },
    apply(headers) {
      if (cookies.size) headers.set("Cookie", [...cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    },
    absorb(res) {
      const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
      for (const raw of setCookies) {
        const [pair] = raw.split(";");
        const idx = pair.indexOf("=");
        if (idx > 0) cookies.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
      }
    },
  };
}

async function workspacePost(path, body, jar) {
  const headers = new Headers({ "Content-Type": "application/json", Accept: "application/json" });
  jar.apply(headers);
  const res = await fetch(`${WORKSPACE_BASE}/api/workspace/${path}`, {
    method: "POST", headers, body: JSON.stringify(body),
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(20000),
  });
  jar.absorb(res);
  const payload = await res.json().catch(() => null);
  if (!res.ok || payload?.success !== true) {
    const code = payload?.code || "";
    if (code === "WECHAT_LOGIN_EXPIRED" || code === "WECHAT_STATE_MISMATCH") {
      throw new Error("微信登录已失效，请重新扫码");
    }
    throw new Error(payload?.error || `Loomy 微信登录失败 (${res.status})`);
  }
  return payload.data;
}

/**
 * 第二步：用用户粘回的回调地址换 Loomy 登录 cookie，再铸 2.0 Core credential。
 * @returns {{credential: object, email: string|null, userId: string, needPhone: boolean}}
 */
export async function exchangeLoomyWechatLogin(rawCallbackUrl) {
  const { code, state } = parseLoomyWechatCallback(rawCallbackUrl);
  const jar = newJar();
  // The handshake cookie from the start call — without it the site rejects the
  // code outright (WECHAT_LOGIN_EXPIRED) and the official page keeps waiting
  // for a client that never confirms.
  const startCookie = takeCookie(state);
  if (startCookie) jar.seed(startCookie);
  const login = await workspacePost("auth/wechat/login", { code, state }, jar);
  if (login?.status === "phone_required") {
    // 官网要求先绑定手机号；验证码与 GT4 都在官网，10R 不代做。
    const e = new Error("该微信账号需先在 Loomy 官网绑定手机号后重试扫码");
    e.needPhone = true;
    e.nickname = login.nickname || null;
    throw e;
  }
  if (login?.status !== "authenticated") throw new Error("微信登录响应无效，请重新扫码");

  const credential = await workspacePost("auth/model-session", {}, jar);
  if (!credential || typeof credential.session !== "string" || !credential.session ||
      credential.session.length > 16384 || /[\r\n\0]/.test(credential.session)) {
    throw new Error("Loomy 登录凭据无效，请重新扫码");
  }
  const baseUrl = typeof credential.baseUrl === "string" && credential.baseUrl.startsWith("https://")
    ? credential.baseUrl.replace(/\/$/, "")
    : "https://loomyad.xunfei.cn/api/v1";
  const expiresAt = Number(credential.expiresAt);
  return {
    credential: {
      userId: String(credential.userId || ""),
      session: credential.session,
      baseUrl,
      ...(Number.isFinite(expiresAt) ? { expiresAt } : {}),
    },
    userId: String(credential.userId || ""),
    needPhone: false,
  };
}

export const LOOMY_WECHAT_CALLBACK_PATH = "/oauth/wechat/callback";
