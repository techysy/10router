// TeleAgent 网关 apiKey（不是账号密码）。
//
// 上游把 Authorization: Bearer <key> 当作「官方客户端形态」识别；两个参考实现
// 都没有把它写进仓库。获取顺序：
//   1) 连接记录 providerSpecificData.gatewayApiKey（加密 JSON，优先级最高）
//   2) ~/.config/TeleAgent/users/<scope>/TeleAgent.jsonc 的
//      provider.NewApi.options.apiKey
//   3) TeleAgent 桌面端 app.asar 里 id: "new-api" 附近的 apiKey 常量
//   4) 环境变量 TELEAGENT_GATEWAY_API_KEY（保留给自建/测试）
//
// 只写 providerSpecificData；不建表、不加列，也不改凭据统一出口。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getProviderConnectionById, updateProviderConnection } from "@/lib/localDb";

const MAX_ASAR_BYTES = 64 * 1024 * 1024;

function stripJsonc(text) {
  return String(text)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1")
    .replace(/,\s*([}\]])/g, "$1");
}

export function parseTeleagentJsonc(text) {
  try {
    return JSON.parse(stripJsonc(text));
  } catch {
    return null;
  }
}

export function gatewayKeyFromJsoncConfig(config) {
  const key = config?.provider?.NewApi?.options?.apiKey
    || config?.provider?.newApi?.options?.apiKey
    || config?.NewApi?.options?.apiKey;
  return typeof key === "string" ? key.trim() : "";
}

/** 从 asar 文本里按 id: "new-api" 锚点找最近的 apiKey 常量。 */
export function gatewayKeyFromAsarText(text) {
  const source = String(text || "");
  const anchor = source.search(/id:\s*["']new-api["']/);
  if (anchor < 0) return "";
  const segment = source.slice(anchor, anchor + 2000);
  const match = segment.match(/apiKey\s*:\s*["']([^"']{8,})["']/);
  return match ? match[1].trim() : "";
}

function jsoncCandidates(home, env) {
  const base = env.XDG_CONFIG_HOME || path.join(home, ".config");
  const roots = [path.join(base, "TeleAgent", "users")];
  if (env.APPDATA) roots.push(path.join(env.APPDATA, "TeleAgent", "users"));
  return roots;
}

function asarCandidates(platform, home, env) {
  if (platform === "darwin") {
    return [
      "/Applications/TeleAgent.app/Contents/Resources/app.asar",
      "/Applications/TeleAgent Space.app/Contents/Resources/app.asar",
      path.join(home, "Applications", "TeleAgent.app", "Contents", "Resources", "app.asar"),
    ];
  }
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const roaming = env.APPDATA || path.join(home, "AppData", "Roaming");
    const programFiles = env.ProgramFiles || "C:\\Program Files";
    return [
      path.join(local, "Programs", "TeleAgent", "resources", "app.asar"),
      path.join(local, "TeleAgent", "resources", "app.asar"),
      path.join(roaming, "TeleAgent", "resources", "app.asar"),
      path.join(programFiles, "TeleAgent", "resources", "app.asar"),
    ];
  }
  return [path.join(home, ".config", "TeleAgent", "resources", "app.asar")];
}

function readFirstJsonc(fsImpl, roots) {
  for (const root of roots) {
    let scopes = [];
    try {
      scopes = fsImpl.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const scope of scopes) {
      if (!scope?.isDirectory?.()) continue;
      const file = path.join(root, scope.name, "TeleAgent.jsonc");
      try {
        if (!fsImpl.existsSync(file)) continue;
        const parsed = parseTeleagentJsonc(fsImpl.readFileSync(file, "utf8"));
        const key = gatewayKeyFromJsoncConfig(parsed);
        if (key) return { key, source: file };
      } catch {
        // try the next scope
      }
    }
  }
  return null;
}

function readFirstAsar(fsImpl, candidates) {
  for (const file of candidates) {
    try {
      if (!fsImpl.existsSync(file)) continue;
      const stat = fsImpl.statSync(file);
      if (!stat?.size || stat.size > MAX_ASAR_BYTES) continue;
      const key = gatewayKeyFromAsarText(fsImpl.readFileSync(file, "utf8"));
      if (key) return { key, source: file };
    } catch {
      // try the next candidate
    }
  }
  return null;
}

/** 从本机客户端读网关 apiKey；找不到返回 {key:"", source:""}。 */
export function readTeleagentGatewayKeyFromClient(deps = {}) {
  const platform = deps.platform || process.platform;
  const home = deps.home || os.homedir();
  const env = deps.env || process.env;
  const fsImpl = deps.fs || fs;
  const fromJsonc = readFirstJsonc(fsImpl, jsoncCandidates(home, env));
  if (fromJsonc) return { key: fromJsonc.key, source: fromJsonc.source };
  const fromAsar = readFirstAsar(fsImpl, asarCandidates(platform, home, env));
  if (fromAsar) return { key: fromAsar.key, source: fromAsar.source };
  return { key: "", source: "" };
}

export function maskTeleagentGatewayKey(key) {
  const value = String(key || "");
  if (!value) return "";
  if (value.length <= 8) return "****";
  return `${value.slice(0, 4)}****${value.slice(-4)}`;
}

export async function saveTeleagentGatewayKey(connectionId, key) {
  const value = String(key || "").trim();
  if (!connectionId || !value) return null;
  const connection = await getProviderConnectionById(connectionId);
  if (!connection || connection.provider !== "teleagent") return null;
  const psd = { ...(connection.providerSpecificData || {}), gatewayApiKey: value };
  const updated = await updateProviderConnection(connectionId, { providerSpecificData: psd });
  return updated ? { saved: true } : null;
}
