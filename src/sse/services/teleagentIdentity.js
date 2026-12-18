// TeleAgent 设备身份（TA-REQ-004）。
//
// 稳定规则（设计 §5.3）：已有值 > 客户端值 > 账号派生；永不随机。
// 重新授权、换路径、改名称/优先级、重启、导出导入都必须复用旧值。

import crypto from "node:crypto";

export const TELEAGENT_DEVICE_ID_RE = /^[0-9a-f]{12}$/i;
export const TELEAGENT_INSTALL_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function uuidFromSha256(input) {
  const hex = crypto.createHash("sha256").update(input, "utf8").digest("hex").slice(0, 32).split("");
  hex[12] = "4";
  hex[16] = (parseInt(hex[16], 16) & 0x3 | 0x8).toString(16);
  const value = hex.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

export function deriveTeleagentIdentity(accountKey) {
  const key = String(accountKey || "").trim();
  if (!key) return { deviceId: "", installId: "" };
  return {
    deviceId: crypto.createHash("sha256").update(`teleagent-device:v1:${key}`, "utf8").digest("hex").slice(0, 12),
    installId: uuidFromSha256(`teleagent-install:v1:${key}`),
  };
}

export function isValidTeleagentDeviceId(value) {
  return typeof value === "string" && TELEAGENT_DEVICE_ID_RE.test(value);
}

export function isValidTeleagentInstallId(value) {
  return typeof value === "string" && TELEAGENT_INSTALL_ID_RE.test(value);
}

/**
 * 解析设备身份。
 * @param {object} options
 * @param {object} [options.existing] 该连接已有的 providerSpecificData
 * @param {object} [options.client]   路径 B 客户端提供的值
 * @param {string} [options.accountKey] portalUserId || JWT.sub
 */
export function resolveTeleagentIdentity({ existing, client, accountKey } = {}) {
  const existingDevice = existing?.deviceId;
  const existingInstall = existing?.installId;
  if (isValidTeleagentDeviceId(existingDevice) && isValidTeleagentInstallId(existingInstall)) {
    return { deviceId: existingDevice, installId: existingInstall };
  }

  const clientDevice = client?.deviceId;
  const clientInstall = client?.installId;
  if (isValidTeleagentDeviceId(clientDevice) && isValidTeleagentInstallId(clientInstall)) {
    return { deviceId: clientDevice, installId: clientInstall };
  }

  const derived = deriveTeleagentIdentity(accountKey);
  return {
    deviceId: isValidTeleagentDeviceId(existingDevice) ? existingDevice : derived.deviceId,
    installId: isValidTeleagentInstallId(existingInstall) ? existingInstall : derived.installId,
  };
}

// appVersion 校验（TA-REQ-005）：只接受 x.y.z 形状，非法值回退默认。
export function sanitizeTeleagentAppVersion(value, fallback) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return fallback;
  if (!/^\d{1,4}(?:\.\d{1,4}){1,3}$/.test(text)) return fallback;
  return text;
}
