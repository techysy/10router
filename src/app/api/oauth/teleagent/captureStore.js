// TeleAgent 浏览器捕获的一次性暂存（内存，TTL 120s，不落盘、不进日志）。
//
// 设计：书签在 agent.teleai.com.cn 上读 document.cookie，POST 到本机
// /api/oauth/teleagent/capture?ot=...；服务端用一次性 ot 换取 captureId，
// 只把布尔状态给面板；提交时 commit 用 captureId 从服务端取走原始凭据，
// token 不经过仪表盘 JS（与 lingxi/dumate 的 import-init 同构）。

import crypto from "node:crypto";
import { parseTeleagentCredential, maskTeleagentUserId } from "@/sse/services/teleagentCredential.js";

const TTL_MS = 120_000;
const MAX_SESSIONS = 32;

const sessions = new Map();
const otIndex = new Map();

function sweep(now = Date.now()) {
  for (const [captureId, session] of sessions) {
    if (session.expiresAt <= now) {
      sessions.delete(captureId);
      otIndex.delete(session.ot);
    }
  }
}

function pruneOverflow() {
  while (sessions.size >= MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    const session = sessions.get(oldest);
    sessions.delete(oldest);
    if (session) otIndex.delete(session.ot);
  }
}

export function createTeleagentCaptureSession() {
  const now = Date.now();
  sweep(now);
  pruneOverflow();
  const captureId = crypto.randomUUID();
  const ot = crypto.randomBytes(24).toString("hex");
  const session = {
    captureId,
    ot,
    tokenUsed: false,
    status: "pending",
    credential: null,
    error: null,
    createdAt: now,
    expiresAt: now + TTL_MS,
    slot: null,
  };
  sessions.set(captureId, session);
  otIndex.set(ot, captureId);
  return { captureId, ot, expiresAt: new Date(session.expiresAt).toISOString() };
}

/** 一次性 ot → captureId；重放返回 null。 */
export function authorizeTeleagentCapture(ot) {
  sweep();
  const value = String(ot || "");
  if (!value) return null;
  const captureId = otIndex.get(value);
  if (!captureId) return null;
  const session = sessions.get(captureId);
  if (!session || session.tokenUsed || session.expiresAt <= Date.now()) {
    otIndex.delete(value);
    return null;
  }
  session.tokenUsed = true;
  otIndex.delete(value);
  return captureId;
}

function credentialSummary(credential) {
  const parsed = credential ? parseTeleagentCredential(credential) : null;
  return {
    hasSso: Boolean(parsed?.ssoToken),
    hasPortal: Boolean(parsed?.portalToken),
    portalUserIdMasked: maskTeleagentUserId(parsed?.portalUserId),
  };
}

export function storeTeleagentCapture(captureId, credential, { slot = null } = {}) {
  sweep();
  const session = sessions.get(captureId);
  if (!session || session.expiresAt <= Date.now()) return null;
  const raw = typeof credential === "string" ? credential.trim() : "";
  if (!raw) {
    session.status = "failed";
    session.error = "empty credential";
    return session;
  }
  session.credential = raw;
  session.slot = slot;
  session.status = "captured";
  session.error = null;
  return session;
}

export function failTeleagentCapture(captureId, error) {
  const session = sessions.get(captureId);
  if (!session) return null;
  session.status = "failed";
  session.error = String(error || "capture failed").slice(0, 300);
  return session;
}

export function getTeleagentCaptureStatus(captureId) {
  sweep();
  const session = sessions.get(String(captureId || ""));
  if (!session) return { status: "expired" };
  return {
    status: session.status,
    expiresAt: new Date(session.expiresAt).toISOString(),
    slot: session.slot,
    error: session.error || "",
    ...(session.credential ? credentialSummary(session.credential) : {}),
  };
}

/** 读取原始凭据但不消费：落库失败时用户还能重试，不会把已捕获的 token 弄丢。 */
export function peekTeleagentCaptureCredential(captureId) {
  sweep();
  const session = sessions.get(String(captureId || ""));
  if (!session || session.status !== "captured" || !session.credential) return null;
  return session.credential;
}

/** 取走原始凭据（一次），之后状态查询返回 expired。 */
export function takeTeleagentCaptureCredential(captureId) {
  const credential = peekTeleagentCaptureCredential(captureId);
  if (!credential) return null;
  clearTeleagentCapture(captureId);
  return credential;
}

export function clearTeleagentCapture(captureId) {
  const session = sessions.get(String(captureId || ""));
  if (!session) return;
  sessions.delete(session.captureId);
  otIndex.delete(session.ot);
}

export const __test__ = {
  sessions,
  otIndex,
  TTL_MS,
  reset() {
    sessions.clear();
    otIndex.clear();
  },
};
