// TeleAgent 配额跟踪 handler（src 层，绕过 open-sse 的 usage 白名单）。
//
// 门户（agent.teleai.com.cn/meter/super-agent/user/portal）提供三组只读接口：
//   GET /points/detail               → 当前积分余额 + 活跃分组到期时间
//   GET /companyStore/userCenter     → 套餐名 / 余额兜底 / 并发上限
//   GET /companyStore/v2/checkDayTask → 当日签到状态
// 本模块把它们转成配额页能渲染的形状；没有消费明细接口，因此不提供账单流水。

import { readTeleagentCredential } from "./teleagentCredential.js";
import {
  fetchTeleagentDailyStatus,
  fetchTeleagentPoints,
  fetchTeleagentUserCenter,
} from "./teleagentCheckin.js";
import { proxyAwareFetch } from "../../../open-sse/utils/proxyFetch.js";
import { resolveConnectionProxyConfig } from "../../lib/network/connectionProxy.js";

const CREDENTIAL_MISSING = "TeleAgent 连接缺少门户凭据（operationToken），无法查询积分与签到状态。请在供应商页重新授权浏览器登录或从本机客户端读取。";

/**
 * 供 route.js 直接调用的 handler——避开 open-sse USAGE_HANDLERS 白名单约束。
 * 连接走 src 层：teleagent 的 usage 能力是 src 独有的（消费端逆向，
 * 没有引擎通用配额协议）。
 *
 * 返回结构与 getUsageForProvider 对齐：{ quotas, message, checkinToday, ... }
 */
export async function getTeleagentUsage(connection) {
  const cred = readTeleagentCredential(connection);
  // 门户凭据缺失时三个接口都不可用，直接返回提示。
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

  // 三个只读接口并发请求，单个失败不影响其余数据展示。
  const deps = { fetch: fetchFn };
  const [dailyRes, pointsRes, centerRes] = await Promise.all([
    fetchTeleagentDailyStatus(cred, deps),
    fetchTeleagentPoints(cred, deps),
    fetchTeleagentUserCenter(cred, deps),
  ]);

  // 任一接口成功才算可用；全失败时交给卡片展示失败说明。
  if (!dailyRes.ok && !pointsRes.ok && !centerRes.ok) {
    return {
      quotas: [],
      message: `TeleAgent 门户数据读取失败（${dailyRes.error || dailyRes.status}）。门户登录凭据可能已过期，请重新授权。`,
    };
  }

  // 签到状态（读失败时为 null，不影响积分余额行）。
  const status = dailyRes.ok ? dailyRes.status || {} : null;
  // 积分详情与账号中心都可能带余额；points/detail 优先，userCenter 兜底。
  const points = pointsRes.ok ? pointsRes.points || {} : null;
  const center = centerRes.ok ? centerRes.center || {} : null;
  const balance = points?.balance ?? center?.balance ?? null;
  const expiresAt = points?.expiresAt || null;

  const quotas = [];
  // 积分余额行：名称含「余额」按储值行渲染（单值大数字），仅在有真实余额时产出。
  if (balance !== null) {
    quotas.push({
      name: "积分余额",
      used: 0,
      total: balance,
      recurring: false,
      isCreditBalance: true,
      ...(expiresAt ? { expiringBatch: { remaining: balance, resetAt: expiresAt } } : {}),
    });
  }
  // 下一次本地零点的 ISO 时间：签到周期重置点，避免卡片被判为“已耗尽”。
  const nextReset = new Date();
  nextReset.setHours(24, 0, 0, 0);
  if (status) {
    // 今日签到状态始终产出一行：即使“隐藏无配额卡片”开启，这个真实账号也不会被一起隐藏。
    // used 取「未签 = 1、已签 = 0」，让卡面进度按剩余量理解：已签满格、未签见底。
    quotas.push({
      name: "今日签到",
      used: status.claimedToday === true ? 0 : 1,
      total: 1,
      recurring: true,
      resetAt: nextReset.toISOString(),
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
  }

  // 部分接口失败时补充说明；余额也拿不到时优先提示余额失败原因。
  let message = null;
  if (balance === null) {
    message = `TeleAgent 积分余额读取失败（${pointsRes.error || centerRes.error || "无数据"}）。门户登录凭据可能已过期，请重新授权。`;
  } else if (!dailyRes.ok) {
    message = `TeleAgent 签到状态读取失败（${dailyRes.error || dailyRes.status}），积分余额仍可正常读取。`;
  }

  return {
    quotas,
    // 签到徽章：给卡片顶部显示"今日已签到"。
    checkinToday: status ? status.claimedToday === true : undefined,
    ...(center?.planName ? { plan: center.planName } : {}),
    // 说明文案：仅在部分接口失败时给出，成功时不占卡面。
    ...(message ? { message } : {}),
    // 附加签到详情——UI 层可选消费（ProviderLimits 没有专门字段，忽略也无妨）。
    totalClaimDays: status?.totalDays || 0,
    dailyClaimablePoints: status?.claimable || 0,
  };
}
