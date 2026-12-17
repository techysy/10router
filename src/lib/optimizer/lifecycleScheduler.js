// 规则生命周期调度：统一接管到期归档、分段衰减与命中计数刷盘。
import { expireOptimizerActions } from "@/lib/db/repos/optimizerRepo.js";
import { archiveExpiredErrorRules, decayErrorRules, flushHitCounters } from "./ruleRepository.js";

// 执行一次到期规则归档：旧 candidate 动作归档为 archived(expired)，错误规则按 TTL/maxTtl 归档。
export async function expireRules(options = {}) {
  // 注入批量到期函数用于测试，生产使用仓库实现。
  const expire = options.expireOptimizerActions || expireOptimizerActions;
  // 注入错误规则到期函数用于测试，生产使用规则仓储实现。
  const expireErrorRules = options.archiveExpiredErrorRules || archiveExpiredErrorRules;
  // 当前时间可注入，保证测试可控。
  const now = options.now || new Date().toISOString();
  // 归档旧 candidate 动作。
  const legacy = await expire(now);
  // 归档 TTL/maxTtl 到期的错误规则。
  const errorRules = await expireErrorRules(now);
  // 合并返回结果。
  return { ...(legacy || {}), errorRulesExpired: errorRules?.expired ?? 0 };
}

// 执行一次分段衰减；到期权重归零或达到最大步进后归档。
export async function decayRules(options = {}) {
  // 注入衰减函数用于测试。
  const decay = options.decayErrorRules || decayErrorRules;
  // 当前时间可注入。
  const now = options.now || new Date().toISOString();
  // 返回衰减统计。
  return decay(now);
}

// 将内存累计的命中计数批量刷入数据库。
export async function flushRuleHitCounters(options = {}) {
  // 注入刷盘函数用于测试。
  const flush = options.flushHitCounters || flushHitCounters;
  // 返回刷盘统计。
  return flush();
}
