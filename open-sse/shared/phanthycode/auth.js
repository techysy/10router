import crypto from "crypto";

import { PHANTHYCODE_CONFIG } from "../../config/phanthycode.js";
import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { dedupRefresh } from "../../services/tokenRefresh/dedup.js";
import {
  dataHeaders,
  deviceCanonical,
  generateEd25519KeyPair,
  installationIdFromPublicKey,
  randomNonce,
  signCanonical,
  v1Canonical,
} from "./proof.js";

// PhanthyCode device lifecycle + data plane.
//
// Device state lives in credentials.providerSpecificData (psd). Private key
// fields are named *Secret so the credential-encryption key regex picks them
// up; public keys stay plaintext. Order is protocol: profile (account.uuid
// is the only accountScope source) → register → activities/summary (inference
// token). Credentials and key material never reach the log.

export class PhanthyCodeError extends Error {
  constructor(message, { status = 502, code = "PHANTHYCODE_ERROR", providerSpecificData } = {}) {
    super(message);
    this.name = "PhanthyCodeError";
    this.status = status;
    this.code = code;
    if (providerSpecificData) this.providerSpecificData = providerSpecificData;
  }
}

// Older OAuth logins stored the entire ensurePhanthyDevice result under
// providerSpecificData. Prefer a newer top-level device when both exist.
export function phanthyDeviceData(credentials) {
  const psd = credentials?.providerSpecificData || {};
  if (psd.phanthyInstallationId || !psd.providerSpecificData?.phanthyInstallationId) return psd;
  const { providerSpecificData: device, ...metadata } = psd;
  return { ...metadata, ...device };
}
const accessTokenOf = (credentials) => credentials?.accessToken || credentials?.apiKey || "";

function platformName(platform = process.platform) {
  if (platform === "win32") return "windows";
  if (platform === "darwin") return "macos";
  return "linux";
}

// Default transport is proxyAwareFetch; an injected fetchImpl (tests) wins.
function doFetch(fetchImpl, url, init, proxyOptions) {
  return fetchImpl ? fetchImpl(url, init) : proxyAwareFetch(url, init, proxyOptions);
}

async function readJsonBody(response) {
  try {
    const text = await response.text();
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      return { _text: text };
    }
  } catch {
    return {};
  }
}

const errorCodeOf = (body) => String(body?.error?.code ?? body?.code ?? (typeof body?.error === "string" ? body.error : "") ?? "");

/** Fresh device psd: three distinct ed25519 pairs, not yet registered. */
export function createPhanthyDevice() {
  const identity = generateEd25519KeyPair();
  const device = generateEd25519KeyPair();
  const inference = generateEd25519KeyPair();
  return {
    phanthyInstallationId: installationIdFromPublicKey(identity.publicKey),
    phanthyAccountScope: "",
    phanthyIdentityPublicKey: identity.publicKey,
    phanthyIdentitySecret: identity.privateKey,
    phanthyDevicePublicKey: device.publicKey,
    phanthyDeviceSecret: device.privateKey,
    phanthyInferencePublicKey: inference.publicKey,
    phanthyInferenceSecret: inference.privateKey,
    phanthyRegisteredAt: "",
    phanthyRegisterConflictAt: "",
  };
}

// Fill any missing key pair in-place on a psd copy. A regenerated identity
// key means a new installationId, so prior registration/conflict state (bound
// to the old id) is dropped; a regenerated device/inference key invalidates
// the registered binding, so registration must run again.
function fillMissingKeys(psd) {
  const pairs = [
    ["phanthyIdentityPublicKey", "phanthyIdentitySecret"],
    ["phanthyDevicePublicKey", "phanthyDeviceSecret"],
    ["phanthyInferencePublicKey", "phanthyInferenceSecret"],
  ];
  let identityRegenerated = false;
  let bindingRegenerated = false;
  for (const [publicField, secretField] of pairs) {
    if (!psd[publicField] || !psd[secretField]) {
      const pair = generateEd25519KeyPair();
      psd[publicField] = pair.publicKey;
      psd[secretField] = pair.privateKey;
      if (publicField === "phanthyIdentityPublicKey") identityRegenerated = true;
      else bindingRegenerated = true;
    }
  }
  const derivedId = installationIdFromPublicKey(psd.phanthyIdentityPublicKey);
  if (psd.phanthyInstallationId !== derivedId) {
    psd.phanthyInstallationId = derivedId;
    identityRegenerated = true;
  }
  if (identityRegenerated) {
    psd.phanthyAccountScope = psd.phanthyAccountScope || "";
    psd.phanthyRegisteredAt = "";
    psd.phanthyRegisterConflictAt = "";
  } else if (bindingRegenerated) {
    psd.phanthyRegisteredAt = "";
  }
  psd.phanthyAccountScope = psd.phanthyAccountScope || "";
  psd.phanthyRegisteredAt = psd.phanthyRegisteredAt || "";
  psd.phanthyRegisterConflictAt = psd.phanthyRegisterConflictAt || "";
  return psd;
}

/**
 * One data-plane request. Returns { status, body } for any HTTP status
 * (callers branch on it); only transport failures throw. `sign` is true
 * (sign with the psd identity key) or { installationId, secret }.
 * The v1 canonical covers the pathname and the exact serialized body.
 */
export async function phanthyDataRequest(credentials, {
  path,
  method = "GET",
  body,
  sign = false,
  idempotencyKey = "",
  headers: extraHeaders = {},
  fetchImpl,
  proxyOptions = null,
  timeoutMs = PHANTHYCODE_CONFIG.dataTimeoutMs,
} = {}) {
  if (!path) throw new TypeError("phanthyDataRequest: path is required");
  const url = path.startsWith("http") ? path : `${PHANTHYCODE_CONFIG.base}${path}`;
  const bodyString = body === undefined || body === null ? "" : typeof body === "string" ? body : JSON.stringify(body);
  const headers = dataHeaders(accessTokenOf(credentials), extraHeaders);
  if (bodyString) headers["content-type"] = "application/json";

  if (sign) {
    const psd = phanthyDeviceData(credentials);
    const installationId = sign === true ? psd.phanthyInstallationId : sign.installationId;
    const secret = sign === true ? psd.phanthyIdentitySecret : sign.secret || sign.privateKey;
    if (!installationId || !secret) {
      throw new PhanthyCodeError("PhanthyCode device keys missing; ensure the device first", { status: 409, code: "device_not_registered" });
    }
    const timestamp = String(Date.now());
    const nonce = randomNonce();
    const canonical = v1Canonical({
      method,
      upstreamPath: new URL(url).pathname,
      timestamp,
      nonce,
      body: bodyString,
      idempotencyKey,
    });
    headers["x-desktop-installation-id"] = installationId;
    headers["x-desktop-timestamp"] = timestamp;
    headers["x-desktop-nonce"] = nonce;
    headers["x-desktop-signature"] = signCanonical(secret, canonical);
    if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
  }

  const response = await doFetch(fetchImpl, url, {
    method,
    headers,
    body: bodyString === "" ? undefined : bodyString,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  }, proxyOptions);
  return { status: response.status, body: await readJsonBody(response) };
}

const ensureFlights = new Map();

/**
 * Make sure the device keys exist and the installation is registered.
 * Returns { providerSpecificData } (also assigned onto credentials so the
 * caller/executor sees it; persisting it is the caller's job). A register
 * 409 records phanthyRegisterConflictAt and throws with the updated psd on
 * error.providerSpecificData; within 24h it rethrows without any request
 * unless force is set. Concurrent calls for one device coalesce.
 */
export async function ensurePhanthyDevice(credentials, { fetchImpl, proxyOptions = null, log, force = false } = {}) {
  const existing = phanthyDeviceData(credentials);
  const flightKey = existing.phanthyInstallationId
    || crypto.createHash("sha256").update(`phanthycode:${accessTokenOf(credentials)}`).digest("hex");
  const inFlight = ensureFlights.get(flightKey);
  if (inFlight && !force) return inFlight;

  const promise = (async () => {
    const psd = fillMissingKeys({ ...phanthyDeviceData(credentials) });
    const finish = () => {
      if (credentials && typeof credentials === "object") credentials.providerSpecificData = psd;
      return { providerSpecificData: psd };
    };

    if (!force && psd.phanthyRegisteredAt && psd.phanthyAccountScope) return finish();

    if (!force && psd.phanthyRegisterConflictAt) {
      const conflictAt = Date.parse(psd.phanthyRegisterConflictAt);
      if (Number.isFinite(conflictAt) && Date.now() - conflictAt < PHANTHYCODE_CONFIG.registerConflictCooldownMs) {
        if (credentials && typeof credentials === "object") credentials.providerSpecificData = psd;
        throw new PhanthyCodeError("PhanthyCode device registration conflict (cooldown, not retrying)", {
          status: 409,
          code: "desktop_installation_conflict",
          providerSpecificData: psd,
        });
      }
    }

    // 1) profile — account.uuid is the only legitimate accountScope.
    const profile = await phanthyDataRequest(credentials, {
      path: PHANTHYCODE_CONFIG.profilePath,
      fetchImpl,
      proxyOptions,
    });
    if (profile.status !== 200) {
      throw new PhanthyCodeError(`PhanthyCode profile failed (HTTP ${profile.status})`, {
        status: profile.status,
        code: errorCodeOf(profile.body) || "profile_failed",
        providerSpecificData: psd,
      });
    }
    const accountScope = profile.body?.account?.uuid;
    if (typeof accountScope !== "string" || !accountScope.trim()) {
      throw new PhanthyCodeError("PhanthyCode profile has no account.uuid", { status: 502, code: "account_scope_missing", providerSpecificData: psd });
    }
    if (psd.phanthyAccountScope && psd.phanthyAccountScope !== accountScope) psd.phanthyRegisteredAt = "";
    psd.phanthyAccountScope = accountScope;
    if (!force && psd.phanthyRegisteredAt) return finish();

    // 2) register — device canonical (device key) inside the body, v1 header
    // signature (identity key) over the final body string; same ts/nonce.
    const timestamp = String(Date.now());
    const nonce = randomNonce();
    const deviceSignature = signCanonical(psd.phanthyDeviceSecret, deviceCanonical({
      accountScope,
      installationId: psd.phanthyInstallationId,
      publicKey: psd.phanthyIdentityPublicKey,
      inferencePublicKey: psd.phanthyInferencePublicKey,
      timestamp,
      nonce,
    }));
    const registerBody = {
      public_key: psd.phanthyIdentityPublicKey,
      edition: PHANTHYCODE_CONFIG.edition,
      platform: platformName(),
      version: PHANTHYCODE_CONFIG.appVersion,
      device_public_key: psd.phanthyDevicePublicKey,
      device_signature: deviceSignature,
      inference_public_key: psd.phanthyInferencePublicKey,
    };
    const bodyString = JSON.stringify(registerBody);
    const idempotencyKey = `register:${psd.phanthyInstallationId}`;
    const headerSignature = signCanonical(psd.phanthyIdentitySecret, v1Canonical({
      method: "POST",
      upstreamPath: PHANTHYCODE_CONFIG.registerPath,
      timestamp,
      nonce,
      body: bodyString,
      idempotencyKey,
    }));
    const response = await doFetch(fetchImpl, `${PHANTHYCODE_CONFIG.base}${PHANTHYCODE_CONFIG.registerPath}`, {
      method: "POST",
      headers: {
        ...dataHeaders(accessTokenOf(credentials)),
        "content-type": "application/json",
        "x-desktop-installation-id": psd.phanthyInstallationId,
        "x-desktop-timestamp": timestamp,
        "x-desktop-nonce": nonce,
        "x-desktop-signature": headerSignature,
        "idempotency-key": idempotencyKey,
      },
      body: bodyString,
      redirect: "manual",
      signal: AbortSignal.timeout(PHANTHYCODE_CONFIG.dataTimeoutMs),
    }, proxyOptions);
    const responseBody = await readJsonBody(response);

    if (response.status === 409) {
      psd.phanthyRegisterConflictAt = new Date().toISOString();
      if (credentials && typeof credentials === "object") credentials.providerSpecificData = psd;
      log?.warn?.("PHANTHYCODE", "Device registration conflict (409); cooling down 24h");
      throw new PhanthyCodeError("PhanthyCode device registration conflict", {
        status: 409,
        code: errorCodeOf(responseBody) || "desktop_installation_conflict",
        providerSpecificData: psd,
      });
    }
    if (response.status !== 200 && response.status !== 201) {
      throw new PhanthyCodeError(`PhanthyCode device registration failed (HTTP ${response.status})`, {
        status: response.status,
        code: errorCodeOf(responseBody) || "register_failed",
        providerSpecificData: psd,
      });
    }
    psd.phanthyRegisteredAt = new Date().toISOString();
    psd.phanthyRegisterConflictAt = "";
    return finish();
  })();

  ensureFlights.set(flightKey, promise);
  try {
    return await promise;
  } finally {
    if (ensureFlights.get(flightKey) === promise) ensureFlights.delete(flightKey);
  }
}

function parseJwtPayload(token) {
  try {
    const segment = String(token).split(".")[1];
    if (!segment) return null;
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

// A cached/fetched token is only usable when it is proof_version 2, bound to
// the current inference public key, and not within the refresh skew of exp.
function inferenceTokenExpiry(token, inferencePublicKey) {
  const payload = parseJwtPayload(token);
  if (!payload || payload.proof_version !== 2) return 0;
  if (payload.inference_public_key !== inferencePublicKey) return 0;
  const exp = Number(payload.exp);
  if (!Number.isFinite(exp) || exp <= 0) return 0;
  return exp * 1000;
}

const inferenceTokenCache = new Map(); // installationId -> { token, expiresAt }
const inferenceTokenFlights = new Map();

export function clearPhanthyInferenceTokenCache() {
  inferenceTokenCache.clear();
}

/**
 * desktop_inference_token via POST activities/summary (v1-signed, no
 * idempotency key). Memory-cached per installationId; force re-fetches
 * (the 403 request_not_authorized path). Assumes ensurePhanthyDevice ran.
 */
export async function getPhanthyInferenceToken(credentials, { fetchImpl, proxyOptions = null, force = false } = {}) {
  const psd = phanthyDeviceData(credentials);
  const installationId = psd.phanthyInstallationId;
  if (!installationId || !psd.phanthyIdentitySecret || !psd.phanthyInferencePublicKey) {
    throw new PhanthyCodeError("PhanthyCode device keys missing; ensure the device first", { status: 409, code: "device_not_registered" });
  }
  if (!force) {
    const cached = inferenceTokenCache.get(installationId);
    if (cached && cached.expiresAt - PHANTHYCODE_CONFIG.inferenceTokenRefreshSkewMs > Date.now()
      && inferenceTokenExpiry(cached.token, psd.phanthyInferencePublicKey) === cached.expiresAt) {
      return cached.token;
    }
  }
  const inFlight = inferenceTokenFlights.get(installationId);
  if (inFlight && !force) return inFlight;

  const promise = (async () => {
    const { status, body } = await phanthyDataRequest(credentials, {
      path: PHANTHYCODE_CONFIG.activitySummaryPath,
      method: "POST",
      body: { inference_public_key: psd.phanthyInferencePublicKey },
      sign: true,
      idempotencyKey: "",
      fetchImpl,
      proxyOptions,
    });
    if (status !== 200 && status !== 201) {
      throw new PhanthyCodeError(`PhanthyCode inference token request failed (HTTP ${status})`, {
        status,
        code: errorCodeOf(body) || "inference_token_failed",
      });
    }
    const token = typeof body?.desktop_inference_token === "string" ? body.desktop_inference_token.trim() : "";
    const expiresAt = token ? inferenceTokenExpiry(token, psd.phanthyInferencePublicKey) : 0;
    if (!token || !expiresAt || expiresAt <= Date.now()) {
      throw new PhanthyCodeError("PhanthyCode inference token missing or invalid", { status: 502, code: "inference_token_invalid" });
    }
    inferenceTokenCache.set(installationId, { token, expiresAt });
    return token;
  })();

  inferenceTokenFlights.set(installationId, promise);
  try {
    return await promise;
  } finally {
    if (inferenceTokenFlights.get(installationId) === promise) inferenceTokenFlights.delete(installationId);
  }
}

/**
 * OAuth refresh grant (form-encoded). Returns { accessToken, refreshToken,
 * expiresIn }, { error: "invalid_grant" } when the credential is truly dead,
 * or null on transient failure. A missing refresh_token in the response
 * keeps the old one (upstream may not rotate). Concurrent refreshes on the
 * same token coalesce via dedupRefresh. fetchImpl may ride on proxyOptions
 * or a 4th argument (tests).
 */
export async function refreshPhanthyToken(refreshToken, log, proxyOptions = null, fetchImpl) {
  if (!refreshToken) return null;
  const impl = fetchImpl || proxyOptions?.fetchImpl;
  return dedupRefresh("phanthycode", refreshToken, async () => {
    try {
      const form = new URLSearchParams({
        grant_type: "refresh_token",
        client_id: PHANTHYCODE_CONFIG.clientId,
        refresh_token: refreshToken,
        scope: PHANTHYCODE_CONFIG.scope,
      });
      const response = await doFetch(impl, PHANTHYCODE_CONFIG.tokenUrl, {
        method: "POST",
        headers: { ...dataHeaders(), "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
        redirect: "manual",
        signal: AbortSignal.timeout(PHANTHYCODE_CONFIG.dataTimeoutMs),
      }, proxyOptions);
      const body = await readJsonBody(response);
      if (response.status === 200 && typeof body?.access_token === "string" && body.access_token) {
        const expiresIn = Number(body.expires_in);
        return {
          accessToken: body.access_token,
          refreshToken: typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : refreshToken,
          expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : PHANTHYCODE_CONFIG.defaultExpiresIn,
        };
      }
      if (errorCodeOf(body) === "invalid_grant") return { error: "invalid_grant" };
      log?.warn?.("TOKEN_REFRESH", `PhanthyCode refresh failed (HTTP ${response.status})`);
      return null;
    } catch (error) {
      log?.warn?.("TOKEN_REFRESH", `PhanthyCode refresh failed (${error?.code || error?.name || "network error"})`);
      return null;
    }
  }, log);
}

// --- Daily login claim -------------------------------------------------------
// Activity days roll at UTC+8; the server_date from rewards wins over the
// local day key. claimed means this call actually granted new points
// (reconciled against rewards before/after), done means already granted.

const ACTIVITY_TZ_OFFSET_MINUTES = 480;

export function phanthyDayKey(now = Date.now(), offsetMinutes = ACTIVITY_TZ_OFFSET_MINUTES) {
  const shifted = new Date(Number(now) + offsetMinutes * 60_000);
  const month = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const day = String(shifted.getUTCDate()).padStart(2, "0");
  return `${shifted.getUTCFullYear()}-${month}-${day}`;
}

function rewardsView(body) {
  const value = body && typeof body === "object" ? body : {};
  const wallet = value.wallet && typeof value.wallet === "object" ? value.wallet : {};
  const bills = Array.isArray(value.rewards) ? value.rewards
    : Array.isArray(value.bills) ? value.bills
      : Array.isArray(value.items) ? value.items : null;
  const serverDate = /^\d{4}-\d{2}-\d{2}$/.test(String(value.daily?.server_date ?? "")) ? String(value.daily.server_date) : "";
  const available = Number(wallet.availablePoints ?? wallet.available_points);
  return { bills, serverDate, availablePoints: Number.isFinite(available) ? available : null };
}

function dailyGrantToday(view, dayKey) {
  if (!view?.bills) return null;
  for (const bill of view.bills) {
    if (!bill || typeof bill !== "object") continue;
    if (String(bill.reasonCode ?? bill.reason_code ?? "") !== "daily_login") continue;
    if (String(bill.status ?? "") !== "granted") continue;
    if (grantDay(bill) === dayKey) return bill;
  }
  return null;
}

function grantDay(bill) {
  const stamp = String(bill.grantedAt ?? bill.granted_at ?? "");
  // Like the wallet expiry timestamp, zone-less times are China wall time.
  if (/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(stamp)) return stamp;
  const ms = Date.parse(/(?:z|[+-][0-9]{2}:?[0-9]{2})$/i.test(stamp) ? stamp : stamp + "+08:00");
  return Number.isFinite(ms) ? phanthyDayKey(ms) : null;
}

const billKey = (bill) => String(
  bill?.bill_id || bill?.biz_id || bill?.id
  || `${bill?.grantedAt ?? bill?.granted_at ?? bill?.created_at ?? ""}:${bill?.points ?? bill?.amount ?? 0}:${bill?.reasonCode ?? bill?.reason_code ?? bill?.event_name ?? ""}`,
);

const claimFlights = new Map();

export async function claimPhanthyDailyLogin(credentials, { fetchImpl, proxyOptions = null } = {}) {
  const psd = phanthyDeviceData(credentials);
  if (!psd.phanthyInstallationId || !psd.phanthyIdentitySecret) {
    return { outcome: "inactive", reason: "device_not_registered" };
  }
  const flightKey = `daily:${psd.phanthyInstallationId}:${phanthyDayKey()}`;
  const inFlight = claimFlights.get(flightKey);
  if (inFlight) return inFlight;

  const promise = (async () => {
    const rewardsPath = `${PHANTHYCODE_CONFIG.rewardsPath}?type=daily_login`;
    const fetchRewards = async () => {
      try {
        const { status, body } = await phanthyDataRequest(credentials, { path: rewardsPath, fetchImpl, proxyOptions });
        return status === 200 ? rewardsView(body) : null;
      } catch {
        return null;
      }
    };

    const before = await fetchRewards();
    const dayKey = before?.serverDate || phanthyDayKey();
    if (before && dailyGrantToday(before, dayKey)) return { outcome: "done", credit: 0, dayKey };

    let claim;
    try {
      claim = await phanthyDataRequest(credentials, {
        path: PHANTHYCODE_CONFIG.dailyClaimPath,
        method: "POST",
        body: {},
        sign: true,
        idempotencyKey: `daily:${psd.phanthyInstallationId}:${dayKey}`,
        fetchImpl,
        proxyOptions,
      });
    } catch (error) {
      return { outcome: "failed", dayKey, message: String(error?.message || "network error") };
    }
    if (claim.status === 409) return { outcome: "done", credit: 0, dayKey };
    if (claim.status !== 200 && claim.status !== 201) {
      const outcome = claim.status === 401 ? "signIn" : claim.status === 402 ? "insufficient" : claim.status === 403 ? "forbidden" : "failed";
      return { outcome, status: claim.status, code: errorCodeOf(claim.body), dayKey };
    }

    // 200 alone does not prove a new grant (upstream answers 200 with
    // "already claimed" too) — reconcile the rewards diff.
    const after = await fetchRewards();
    const unconfirmed = { outcome: "failed", code: "grant_unconfirmed", dayKey };
    if (before?.bills && after?.bills) {
      const seen = new Set(before.bills.map(billKey));
      let credit = 0;
      for (const bill of after.bills) {
        if ((bill?.reasonCode ?? bill?.reason_code ?? "daily_login") !== "daily_login" ||
            (bill?.status ?? "granted") !== "granted") continue;
        if ((bill?.grantedAt || bill?.granted_at) && grantDay(bill) !== dayKey) continue;
        const points = Math.max(0, Math.floor(Number(bill?.points ?? bill?.amount) || 0));
        if (points <= 0 || seen.has(billKey(bill))) continue;
        seen.add(billKey(bill));
        credit += points;
      }
      if (credit > 0) return { outcome: "claimed", credit, dayKey };
      return dailyGrantToday(after, dayKey) ? { outcome: "done", credit: 0, dayKey } : unconfirmed;
    }
    if (dailyGrantToday(after, dayKey)) return { outcome: "done", credit: 0, dayKey };
    if (before?.availablePoints !== null && before?.availablePoints !== undefined
      && after?.availablePoints !== null && after?.availablePoints !== undefined) {
      const credit = Math.max(0, after.availablePoints - before.availablePoints);
      if (credit > 0) return { outcome: "claimed", credit, dayKey };
    }
    return unconfirmed;
  })();

  claimFlights.set(flightKey, promise);
  try {
    return await promise;
  } finally {
    if (claimFlights.get(flightKey) === promise) claimFlights.delete(flightKey);
  }
}
