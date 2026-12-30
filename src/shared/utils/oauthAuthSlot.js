// Account-slot eligibility & QR verification URL detection for OAuthModal.
//
// Background:
// - Desktop shell (Electron) exposes `window.sessionPool.openAuthSlot` so users
//   can open OAuth web login pages inside persistent `persist:auth-slot-<n>`
//   partitions (Chrome-profile-style multi-account switching, primarily for
//   Google sign-in reuse).
// - Only providers whose login flow supports Google sign-in belong in the
//   account-slot allowlist. Non-Google flows (QR mini-program scan, GitHub
//   device code, domestic phone/WeChat logins, AWS Builder ID, etc.) should
//   never display or pause on account slots.
// - QR verification URLs (e.g. `/api/oauth/xiaohuanxiong/qr?data=...`) must be
//   rendered inline as an image inside OAuthModal rather than opened in an
//   external browser or account-slot window.

// Keep in sync with SESSION_POOL_SLOTS (src/app/api/cookie-sites/cookieSiteRegistry.js)
// and desktop/main.js.
export const AUTH_SLOT_COUNT = 6;

// Direct Google OAuth providers (`accounts.google.com/o/oauth2/v2/auth`).
export const DIRECT_GOOGLE_OAUTH_PROVIDERS = new Set([
  "antigravity",
  "gemini-cli",
]);

// Third-party web OAuth/device portals that offer Google SSO login, where
// persistent `persist:auth-slot-<n>` partitions help switch Google accounts.
// Note: `autoclaw` (intl) is intentionally excluded because it uses manual
// paste-callback to localhost:18432 (and Google SSO was retired upstream), so
// an Electron slot window without an address bar cannot return the callback URL.
export const GOOGLE_SSO_AUTH_SLOT_PROVIDERS = new Set([
  "claude",
  "codex",
  "xai",
  "grok-cli",
  "cline",
  "clinepass",
  "kilocode",
  "windsurf",
  "trae",
  "qoder",
  "qwenwork",
  "codebuddy-intl",
  "minimax-code-global",
  "nous",
  "junie",
  "kimchi",
]);

export const AUTH_SLOT_PROVIDERS = new Set([
  ...DIRECT_GOOGLE_OAUTH_PROVIDERS,
  ...GOOGLE_SSO_AUTH_SLOT_PROVIDERS,
]);

const OAUTH_QR_PATH_RE = /^\/api\/oauth\/[^/]+\/qr\/?$/i;

/**
 * Return true when a device-code verification URL points at a QR image route
 * (e.g. `/api/oauth/xiaohuanxiong/qr?data=...`) or an inline `data:image/...` URI.
 */
export function isQrVerificationUrl(rawUrl) {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (/^data:image\//i.test(trimmed)) return true;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    try {
      const parsed = new URL(trimmed, "http://localhost");
      return OAUTH_QR_PATH_RE.test(parsed.pathname);
    } catch {
      return false;
    }
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return OAUTH_QR_PATH_RE.test(parsed.pathname);
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Return true only when an OAuth provider should offer desktop account slots
 * (`persist:auth-slot-<n>`) for the given verification/authorization URL.
 */
export function supportsAuthSlot(provider, verificationUrl = "") {
  if (typeof provider !== "string" || !provider) return false;
  if (isQrVerificationUrl(verificationUrl)) return false;
  return AUTH_SLOT_PROVIDERS.has(provider);
}
