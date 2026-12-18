// TeleAgent 配额跟踪 handler（src 层，绕过 open-sse 的 usage 白名单）。
//
// TeleAgent 消费端没有公开额度/余额 API——能读到的只有门户签到任务状态
// （累计签到积分 + 今日是否已签 + 签到天数），没有当前可用余额、没有消费明细。
// 这个 handler 把门户签到状态转成配额页能渲染的形状，同时明确告知用户
// "当前可用积分需到官网查看"，避免卡片看起来像数据缺失。

import { readTeleagentCredential } from "./teleagentCredential.js";
import { fetchTeleagentDailyStatus } from "./teleagentCheckin.js";
import { proxyAwareFetch } from "../../../open-sse/utils/proxyFetch.js";
import { resolveConnectionProxyConfig } from "../../lib/network/connectionProxy.js";

const CREDENTIAL_MISSING = "TeleAgent 连接缺少门户凭据（operationToken），无法查询签到状态。请在供应商页重新授权浏览器登录或从本机客户端读取。";

/**
 * 供 route.js 直接调用的 handler——避开 open-sse USAGE_HANDLERS 白名单约束。
 * 连接走 src 层：teleagent 的 usage 能力是 src 独有的（消费端逆向，
 * 没有引擎通用配额协议）。
 *
 * 返回结构与 getUsageForProvider 对齐：{ quotas, message, checkinToday, ... }
 * quotas 为空数组（没有可用余额 API），但签到状态 + 累计积分 + 说明文案
 * 足以让配额跟踪器渲染出"存在但有限"的卡片。
 */
export async function getTeleagentUsage(connection) {
  const cred = readTeleagentCredential(connection);
  if (!cred.portalToken) {
    return { message: CREDENTIAL_MISSING, quotas: [] };
  }

  let fetchFn = null;
  try {
    const proxyOptions = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
    fetchFn = (url, init) => proxyAwareFetch(url, init, proxyOptions);
  } catch {
    fetchFn = (url, init) => fetch(url, init);
  }

  const res = await fetchTeleagentDailyStatus(cred, { fetch: fetchFn });

  if (!res.ok) {
    // 签到状态读失败，但不要让整个 quota 入口 500——返回说明，让卡片展示 message。
    return {
      quotas: [],
      message: `TeleAgent 签到状态读取失败（${res.error || res.status}）。门户登录凭据可能已过期，请重新授权。`,
    };
  }

  const status = res.status || {};
  // 累计签到积分可以作为 quota 行（但不是可用余额，只是打卡记录）。
  const quotas = [];
  // 下一次本地零点的 ISO 时间：签到周期重置点，避免卡片被判为“已耗尽”。
  const nextReset = new Date();
  nextReset.setHours(24, 0, 0, 0);
  // 今日签到状态始终产出一行：即使“隐藏无配额卡片”开启，这个真实账号也不会被一起隐藏。
  // detailOnly=true 让它只进逐包明细，不占卡面头部额度条（避免出现假余额感）。
  quotas.push({
    name: "今日签到",
    used: status.claimedToday === true ? 1 : 0,
    total: 1,
    recurring: true,
    resetAt: nextReset.toISOString(),
    detailOnly: true,
  });
  if (status.totalPoints > 0) {
    quotas.push({
      name: "累计签到积分",
      used: 0,
      total: status.totalPoints,
      recurring: false,
      // 这是历史累计而非可消费余额——标 detailOnly 让它只进逐包明细，
      // 不卡面占头部额度条（避免"360 分已用 0 分"的假余额感）。
      detailOnly: true,
    });
  }

  return {
    quotas,
    // 签到徽章：给卡片顶部显示"今日已签到"或"可签到 +N"。
    checkinToday: status.claimedToday === true,
    // 说明文案：卡片 body 只在 quotas 为空或需要补充上下文时显示。
    message:
      "TeleAgent 消费端没有公开额度/余额 API。当前可用积分与消费明细需到官网 agent.teleai.com.cn 查看；本卡只显示签到状态。",
    // 附加签到详情——UI 层可选消费（ProviderLimits 没有专门字段，忽略也无妨）。
    totalClaimDays: status.totalDays || 0,
    dailyClaimablePoints: status.claimable || 0,
  };
}
