import crypto from "crypto";
import os from "os";

import { PHANTHYCODE_CONFIG } from "../../config/phanthycode.js";

// PhanthyCode proof primitives — pure functions, no network, no logging of
// key material. Segment order in the three canonical strings is protocol
// (PROTOCOL-INFERENCE.md §四/§十一): LF-joined, missing tail segments stay
// as empty strings so the segment count never changes.
//
// Keys travel as base64url DER: public = SPKI, private = PKCS8. The three
// device keys (identity / device / inference) are distinct ed25519 pairs:
// identity signs v1 data-plane headers, device signs the registration
// binding, inference signs the 12-segment inference proof.

export const DEVICE_PREFIX = "desktop-device-v1";
export const V1_PREFIX = "v1";
export const INFERENCE_PREFIX = "desktop-inference-v2";

const ED25519_SPKI_HEADER = Buffer.from("302a300506032b6570032100", "hex");

function requiredString(value, name) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return value;
}

const optionalString = (value) => (value === undefined || value === null ? "" : String(value));

export function sha256B64Url(value) {
  const hash = crypto.createHash("sha256");
  if (typeof value === "string") hash.update(value, "utf8");
  else if (value instanceof Uint8Array) hash.update(value);
  else hash.update("");
  return hash.digest("base64url");
}

export function randomNonce(bytes = 24) {
  if (!Number.isInteger(bytes) || bytes <= 0) throw new TypeError("randomNonce: bytes must be a positive integer");
  return crypto.randomBytes(bytes).toString("base64url");
}

/** Fresh ed25519 pair as base64url DER strings { publicKey, privateKey }. */
export function generateEd25519KeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return {
    publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
    privateKey: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"),
  };
}

const privateKeyCache = new Map();

export function importPrivateKey(encoded) {
  if (encoded && typeof encoded === "object") return encoded; // already a KeyObject
  requiredString(encoded, "importPrivateKey: encoded");
  let key = privateKeyCache.get(encoded);
  if (!key) {
    key = crypto.createPrivateKey({ key: Buffer.from(encoded, "base64url"), format: "der", type: "pkcs8" });
    privateKeyCache.set(encoded, key);
  }
  return key;
}

export function importPublicKey(encoded) {
  if (encoded && typeof encoded === "object") return encoded;
  requiredString(encoded, "importPublicKey: encoded");
  return crypto.createPublicKey({ key: Buffer.from(encoded, "base64url"), format: "der", type: "spki" });
}

/**
 * installationId = "di_" + base64url(sha256(raw 32-byte ed25519 public key))
 * — the SPKI DER minus its 12-byte fixed header, identity key only.
 */
export function installationIdFromPublicKey(publicKeyB64Url) {
  requiredString(publicKeyB64Url, "installationIdFromPublicKey: publicKey");
  const der = Buffer.from(publicKeyB64Url, "base64url");
  if (der.length !== ED25519_SPKI_HEADER.length + 32 || !der.subarray(0, ED25519_SPKI_HEADER.length).equals(ED25519_SPKI_HEADER)) {
    throw new TypeError("installationIdFromPublicKey: publicKey is not an ed25519 SPKI DER");
  }
  return `di_${crypto.createHash("sha256").update(der.subarray(ED25519_SPKI_HEADER.length)).digest("base64url")}`;
}

// desktop-device-v1 / accountScope / installationId / identity public key /
// inference public key / timestamp / nonce. Carried in the register body as
// device_signature, signed with the device private key. All segments required.
export function deviceCanonical({
  accountScope,
  installationId,
  publicKey,
  identityPublicKey,
  sessionKeyPublicKey,
  inferencePublicKey,
  timestamp,
  nonce,
} = {}) {
  return [
    DEVICE_PREFIX,
    requiredString(accountScope, "deviceCanonical: accountScope"),
    requiredString(installationId, "deviceCanonical: installationId"),
    requiredString(publicKey || identityPublicKey, "deviceCanonical: publicKey"),
    requiredString(inferencePublicKey || sessionKeyPublicKey, "deviceCanonical: inferencePublicKey"),
    requiredString(String(timestamp ?? ""), "deviceCanonical: timestamp"),
    requiredString(nonce, "deviceCanonical: nonce"),
  ].join("\n");
}

// v1 / METHOD (as sent, not uppercased) / upstream pathname / timestamp /
// nonce / b64url(sha256(final body string)) / idempotency-key or "".
// Signed with the identity private key into x-desktop-signature.
export function v1Canonical({ method, upstreamPath, path, timestamp, nonce, body = "", idempotencyKey = "" } = {}) {
  return [
    V1_PREFIX,
    requiredString(method, "v1Canonical: method"),
    requiredString(upstreamPath || path, "v1Canonical: upstreamPath"),
    requiredString(String(timestamp ?? ""), "v1Canonical: timestamp"),
    requiredString(nonce, "v1Canonical: nonce"),
    sha256B64Url(body ?? ""),
    optionalString(idempotencyKey),
  ].join("\n");
}

// desktop-inference-v2 / METHOD (uppercased) / pathname / timestamp / nonce /
// b64url(sha256(raw body)) / b64url(sha256(Authorization header, full value
// incl. "Bearer ")) / b64url(sha256(desktop_inference_token)) /
// x-request-id or "" / x-claude-code-session-id or "" / x-phanthy-expert-id
// or "" / x-phanthy-skill-names or "". Signed with the inference private key.
export function inferenceCanonical({
  method,
  pathname,
  path,
  timestamp,
  nonce,
  body = "",
  authorization,
  inferenceToken,
  desktopSession,
  requestId = "",
  sessionId = "",
  expertId = "",
  skillNames = "",
} = {}) {
  return [
    INFERENCE_PREFIX,
    requiredString(String(method ?? "").toUpperCase(), "inferenceCanonical: method"),
    requiredString(pathname || path, "inferenceCanonical: pathname"),
    requiredString(String(timestamp ?? ""), "inferenceCanonical: timestamp"),
    requiredString(nonce, "inferenceCanonical: nonce"),
    sha256B64Url(body ?? ""),
    sha256B64Url(requiredString(authorization, "inferenceCanonical: authorization")),
    sha256B64Url(requiredString(inferenceToken || desktopSession, "inferenceCanonical: inferenceToken")),
    optionalString(requestId),
    optionalString(sessionId),
    optionalString(expertId),
    optionalString(skillNames),
  ].join("\n");
}

/** ed25519-sign a canonical string; privateKey is base64url PKCS8 (or KeyObject). */
export function signCanonical(privateKey, canonical) {
  requiredString(canonical, "signCanonical: canonical");
  return crypto.sign(null, Buffer.from(canonical, "utf8"), importPrivateKey(privateKey)).toString("base64url");
}

export function verifyCanonical(publicKey, canonical, signatureB64Url) {
  try {
    return crypto.verify(
      null,
      Buffer.from(String(canonical), "utf8"),
      importPublicKey(publicKey),
      Buffer.from(String(signatureB64Url), "base64url"),
    );
  } catch {
    return false;
  }
}

/**
 * x-phanthy-cli-device: base64url(JSON {version, platform, arch, osRelease,
 * cliVersion, ipCandidates}) — the same fingerprint fields the official
 * desktop sidecar sends. No-arg calls are cached (process-stable values).
 */
let cachedDeviceHeader = null;

export function officialDeviceHeader(options) {
  if (!options && cachedDeviceHeader) return cachedDeviceHeader;
  const {
    platform = process.platform,
    arch = process.arch,
    osRelease,
    release,
    cliVersion = PHANTHYCODE_CONFIG.appVersion,
    ipCandidates,
    interfaces,
  } = options || {};
  let candidates = ipCandidates;
  if (!Array.isArray(candidates)) {
    try {
      candidates = Object.values(interfaces || os.networkInterfaces() || {})
        .flatMap((rows) => rows || [])
        .filter((row) => row?.family === "IPv4")
        .map((row) => row.address);
    } catch {
      candidates = [];
    }
  }
  const header = Buffer.from(
    JSON.stringify({
      version: 1,
      platform: String(platform ?? ""),
      arch: String(arch ?? ""),
      osRelease: String(osRelease ?? release ?? os.release()),
      cliVersion: String(cliVersion ?? ""),
      ipCandidates: candidates,
    }),
    "utf8",
  ).toString("base64url");
  if (!options) cachedDeviceHeader = header;
  return header;
}

function clientHeaders(userAgent) {
  return {
    "user-agent": userAgent,
    "x-app": "cli",
    "x-phanthy-client-source": PHANTHYCODE_CONFIG.clientSource,
    "x-phanthy-client-version": PHANTHYCODE_CONFIG.appVersion,
    "x-phanthy-cli-device": officialDeviceHeader(),
  };
}

/**
 * Data-plane headers (CLI UA). Accepts an access token string, an options
 * object { accessToken, ...extra }, or nothing; extra headers merge last.
 */
export function dataHeaders(accessTokenOrOptions, extra = {}) {
  const options = typeof accessTokenOrOptions === "string" || accessTokenOrOptions == null
    ? { accessToken: accessTokenOrOptions || "" }
    : accessTokenOrOptions;
  const { accessToken = "", ...rest } = options;
  const headers = { ...clientHeaders(PHANTHYCODE_CONFIG.dataUserAgent), accept: "application/json", ...rest, ...extra };
  if (accessToken) headers.authorization = `Bearer ${accessToken}`;
  return headers;
}

/**
 * Inference-plane headers (claude-cli UA) including the four proof headers.
 * x-phanthy-desktop-session carries the desktop_inference_token itself.
 * The signature covers the exact body string that will be sent.
 */
export function inferenceHeaders({
  accessToken = "",
  authorization,
  inferenceToken = "",
  privateKey,
  inferenceSecret,
  body = "",
  method = "POST",
  pathname = PHANTHYCODE_CONFIG.messagesPath,
  // The official sidecar always sends an x-request-id (magpie proof.mjs
  // makes the canonical segment required); an empty segment + missing
  // header is answered with an empty HTTP 500 upstream.
  requestId = crypto.randomUUID(),
  // The embedded claude-cli always carries a session id (canonical segment
  // 10); an empty segment + missing header is a shape the official client
  // never sends, so generate one when the caller has none.
  sessionId = crypto.randomUUID(),
  expertId = "",
  skillNames = "",
  timestamp = String(Date.now()),
  nonce = randomNonce(),
  extra = {},
} = {}) {
  const auth = authorization || (accessToken ? `Bearer ${accessToken}` : "");
  const headers = { ...clientHeaders(PHANTHYCODE_CONFIG.inferenceUserAgent), "anthropic-version": PHANTHYCODE_CONFIG.anthropicVersion, "anthropic-beta": PHANTHYCODE_CONFIG.anthropicBeta, accept: "application/json", ...extra };
  if (auth) headers.authorization = auth;
  const secret = privateKey || inferenceSecret;
  if (inferenceToken && secret) {
    const canonical = inferenceCanonical({
      method,
      pathname,
      timestamp,
      nonce,
      body,
      authorization: auth,
      inferenceToken,
      requestId,
      sessionId,
      expertId,
      skillNames,
    });
    headers["x-phanthy-desktop-session"] = inferenceToken;
    headers["x-phanthy-proof-timestamp"] = String(timestamp);
    headers["x-phanthy-proof-nonce"] = nonce;
    headers["x-phanthy-proof-signature"] = signCanonical(secret, canonical);
  }
  if (requestId) headers["x-request-id"] = requestId;
  if (sessionId) headers["x-claude-code-session-id"] = sessionId;
  if (expertId) headers["x-phanthy-expert-id"] = expertId;
  if (skillNames) headers["x-phanthy-skill-names"] = skillNames;
  return headers;
}
