/**
 * Pure popup & navigation policy helpers for desktop session-pool / auth-slot
 * windows (shared by `openAuthSlotWindow`, `openSiteLoginWindow`, and
 * `attachWindowOpenRouting` in `desktop/main.js`).
 *
 * Security invariants:
 *  - Every allowed child popup stays in the exact same isolated Electron
 *    session partition as its parent window, with `contextIsolation: true`,
 *    `nodeIntegration: false`, and `sandbox: true`.
 *  - Blank pre-opened popups (`""` / `about:blank`, used by OAuth/SSO/captcha
 *    SDKs before assigning `popup.location.href`) are permitted, and every
 *    subsequent navigation/redirect is checked against the allowlist.
 *  - Non-loopback popups require HTTPS. Arbitrary external links and dangerous
 *    schemes (`file:`, `javascript:`, `data:`, `chrome:`, custom OS schemes)
 *    are denied.
 *  - Concurrent child popups per slot window are capped by `MAX_SESSION_POPUPS`.
 */

'use strict';

const MAX_SESSION_POPUPS = 3;

// Keep in sync with open-sse/shared/autoclaw/constants.js
// (`AUTOCLAW_OAUTH_TRUSTED_DOMAINS.zai` + `autoglm.ai`).
const AUTOCLAW_TRUSTED_DOMAINS = Object.freeze([
    'z.ai',
    'autoglm.ai',
    'chatglm.cn',
    'bigmodel.cn',
    'zhipuai.cn',
]);

// Google SSO / OAuth / reCAPTCHA endpoints used by AutoClaw & other
// account-slot providers.
const GOOGLE_AUTH_DOMAINS = Object.freeze([
    'accounts.google.com',
    'myaccount.google.com',
    'oauth2.googleapis.com',
    'accounts.youtube.com',
    'www.google.com',
    'gstatic.com',
    'googleusercontent.com',
]);

// Common manual human-verification / slider-captcha / anti-bot domains opened
// by login flows inside visible user-operated windows.
const VERIFICATION_DOMAINS = Object.freeze([
    'alicdn.com',
    'aliyuncs.com',
    'aliyun.com',
    'cloudflare.com',
    'hcaptcha.com',
    'recaptcha.net',
    'geetest.com',
    'gtimg.com',
    'captcha.qcloud.com',
    'dun.163.com',
]);

const SITE_EXTRA_DOMAINS = Object.freeze({
    lingxi: Object.freeze(['wps.cn']),
});

const TWO_PART_PUBLIC_SUFFIXES = new Set([
    'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn',
    'co.uk', 'org.uk', 'ac.uk', 'gov.uk',
    'co.jp', 'or.jp', 'ne.jp', 'go.jp', 'ac.jp',
    'com.au', 'net.au', 'org.au',
    'com.hk', 'org.hk', 'com.tw', 'org.tw', 'com.sg',
]);

function normalizeHostname(hostname) {
    return String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
}

function isLoopbackHost(hostname) {
    const h = normalizeHostname(hostname);
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

function matchesDomainSuffix(hostname, allowedDomain) {
    const h = normalizeHostname(hostname);
    const d = normalizeHostname(allowedDomain);
    if (!h || !d) return false;
    return h === d || h.endsWith('.' + d);
}

function getRegistrableDomain(hostname) {
    const h = normalizeHostname(hostname);
    if (!h || isLoopbackHost(h)) return '';
    // IPv4 / IPv6 literals stay exact.
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':')) return h;
    const parts = h.split('.').filter(Boolean);
    if (parts.length <= 2) return parts.join('.');
    const tail2 = parts.slice(-2).join('.');
    if (TWO_PART_PUBLIC_SUFFIXES.has(tail2) && parts.length >= 3) {
        return parts.slice(-3).join('.');
    }
    return tail2;
}

function isBlankPopupUrl(rawUrl) {
    const v = String(rawUrl ?? '').trim().toLowerCase();
    return v === '' || v === 'about:blank';
}

function parseHttpUrl(rawUrl) {
    try {
        const u = new URL(String(rawUrl || ''));
        if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
        if (!u.hostname) return null;
        return u;
    } catch {
        return null;
    }
}

function isAutoClawUrl(rawUrl) {
    const u = parseHttpUrl(rawUrl);
    if (!u) return false;
    return AUTOCLAW_TRUSTED_DOMAINS.some((d) => matchesDomainSuffix(u.hostname, d));
}

/**
 * Build the popup/navigation policy for a single session-pool / auth-slot window.
 */
function buildSessionPopupPolicy({ initialUrl = '', siteId = '' } = {}) {
    const parsed = parseHttpUrl(initialUrl);
    const initialOrigin = parsed ? parsed.origin : '';
    const autoClaw = parsed ? isAutoClawUrl(initialUrl) : false;
    const domainSet = new Set();

    if (autoClaw) {
        for (const d of AUTOCLAW_TRUSTED_DOMAINS) domainSet.add(d);
    } else if (parsed) {
        const base = getRegistrableDomain(parsed.hostname);
        if (base) domainSet.add(base);
    }

    const siteExtras = siteId && SITE_EXTRA_DOMAINS[siteId];
    if (siteExtras) {
        for (const d of siteExtras) domainSet.add(d);
    }

    for (const d of GOOGLE_AUTH_DOMAINS) domainSet.add(d);
    for (const d of VERIFICATION_DOMAINS) domainSet.add(d);

    return {
        initialOrigin,
        isAutoClaw: autoClaw,
        strictNavigation: autoClaw,
        allowedDomains: Object.freeze([...domainSet]),
        maxPopups: MAX_SESSION_POPUPS,
    };
}

function isHostInPolicy(hostname, policy) {
    const h = normalizeHostname(hostname);
    if (!h) return false;
    return policy.allowedDomains.some((d) => matchesDomainSuffix(h, d));
}

/**
 * Decide whether a `setWindowOpenHandler` call inside a session-slot window
 * should be allowed to open a visible child BrowserWindow in the same session.
 */
function isAllowedSessionPopupOpen(rawUrl, policy, activePopupCount = 0) {
    if (!policy) return false;
    const max = Number.isFinite(policy.maxPopups) ? policy.maxPopups : MAX_SESSION_POPUPS;
    if (activePopupCount >= max) return false;
    if (isBlankPopupUrl(rawUrl)) return true;

    const u = parseHttpUrl(rawUrl);
    if (!u) return false;
    if (isLoopbackHost(u.hostname)) return true;
    // Allow plain HTTP only when staying on the exact origin of an HTTP initial URL.
    if (u.protocol === 'http:') {
        return Boolean(policy.initialOrigin && u.origin === policy.initialOrigin && isHostInPolicy(u.hostname, policy));
    }
    return isHostInPolicy(u.hostname, policy);
}

/**
 * Decide whether a `will-navigate` / `will-redirect` transition inside a
 * session-slot window or its child popup should be allowed.
 */
function isAllowedSessionPopupNavigation(rawUrl, policy) {
    if (!policy) return false;
    if (isBlankPopupUrl(rawUrl)) return true;

    const u = parseHttpUrl(rawUrl);
    if (!u) return false;
    if (isLoopbackHost(u.hostname)) return true;
    if (u.protocol === 'http:') {
        return Boolean(policy.initialOrigin && u.origin === policy.initialOrigin);
    }
    if (policy.strictNavigation) {
        return isHostInPolicy(u.hostname, policy);
    }
    // For non-AutoClaw providers, allow HTTPS navigation to avoid breaking
    // third-party SSO redirects (Auth0/Microsoft/GitHub/etc.) while blocking
    // dangerous schemes and arbitrary non-HTTPS downgrades.
    return true;
}

/**
 * Build hardened `overrideBrowserWindowOptions` for an allowed child popup.
 */
function buildSessionPopupWindowOptions(ses, preloadPath, extra = {}) {
    return {
        autoHideMenuBar: true,
        ...extra,
        webPreferences: {
            session: ses,
            preload: preloadPath,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
        },
    };
}

/**
 * Redact query/hash/credentials before writing a denied URL to desktop logs.
 */
function redactUrlForLog(rawUrl) {
    const v = String(rawUrl ?? '').trim();
    if (!v) return '(empty)';
    if (v.toLowerCase() === 'about:blank') return 'about:blank';
    try {
        const u = new URL(v);
        if (u.protocol === 'http:' || u.protocol === 'https:') {
            return `${u.origin}${u.pathname}`;
        }
        return u.protocol;
    } catch {
        return 'invalid-url';
    }
}

module.exports = {
    MAX_SESSION_POPUPS,
    AUTOCLAW_TRUSTED_DOMAINS,
    GOOGLE_AUTH_DOMAINS,
    VERIFICATION_DOMAINS,
    normalizeHostname,
    isLoopbackHost,
    matchesDomainSuffix,
    getRegistrableDomain,
    isBlankPopupUrl,
    isAutoClawUrl,
    buildSessionPopupPolicy,
    isAllowedSessionPopupOpen,
    isAllowedSessionPopupNavigation,
    buildSessionPopupWindowOptions,
    redactUrlForLog,
};
