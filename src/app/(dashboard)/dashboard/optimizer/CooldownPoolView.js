"use client";

// 供应商级冷却池实时视图：合并 channelBlocks（渠道风控）与 rateLimits（实时限流冷却），每秒刷新剩余时间。
import { useEffect, useMemo, useState } from "react";
// 供应商友好显示名。
import { providerDisplayName } from "@/lib/optimizer/providerDisplayName.js";
// 时间格式化。
import { formatTime } from "@/lib/optimizer/displayFormat.js";

/**
 * 单个冷却块的剩余毫秒数。
 * @param {{ until: string }} block - 带 until ISO 时间戳的冷却记录
 * @returns {number} 剩余毫秒（可能为负数，表示已过期但还在表里，前端按 0 展示）
 */
function remainingMs(block) {
  // 解析 until 时间戳。
  const until = block?.until ? new Date(block.until).getTime() : 0;
  // 过期返回 0，避免展示负数。
  return Math.max(0, until - Date.now());
}

/**
 * 毫秒格式化为 mm:ss 或 h:mm:ss。
 * @param {number} ms
 * @returns {string}
 */
function formatCountdown(ms) {
  // 不足 1 秒按 0 展示。
  const total = Math.floor(ms / 1000);
  if (total <= 0) return "0:00";
  // 小时部分。
  const hours = Math.floor(total / 3600);
  // 分钟部分。
  const minutes = Math.floor((total % 3600) / 60);
  // 秒数部分。
  const seconds = total % 60;
  const pad = (n) => String(n).padStart(2, "0");
  // 超过 1 小时带小时前缀。
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

/**
 * 冷却池面板：合并渠道风控块与实时限流冷却，自动倒计时刷新剩余时间。
 * @param {{ channelBlocks: Record<string, { until?: string, lastAt?: string, strikes?: number, durationMs?: number, escalated?: boolean }>, rateLimits: Array<{ provider?: string, active?: boolean, consecutive?: number, remainingMs?: number }>, onRefresh: () => Promise<any>, translate: (key: string) => string, translateTemplate: (key: string, vars: Record<string, any>) => string }} props
 */
export default function CooldownPoolView({ channelBlocks, rateLimits, onRefresh, translate, translateTemplate }) {
  // 当前时间，每 1 秒 tick 一次用于倒计时刷新。
  const [nowTick, setNowTick] = useState(0);

  // 每秒 tick 一次——只驱动重渲染，不触发网络请求。
  useEffect(() => {
    const timer = setInterval(() => setNowTick((t) => t + 1), 1000);
    return () => clearInterval(timer);
  }, []);

  // 每 10 秒主动拉一次最新 channelBlocks（冷却过期后要从列表消失需要服务端确认）。
  useEffect(() => {
    // 首次加载也触发一次静默刷新。
    onRefresh?.();
    const timer = setInterval(() => onRefresh?.(), 10_000);
    return () => clearInterval(timer);
  }, [onRefresh]);

  // 合并两本账：渠道风控块与实时限流冷却；同供应商保留剩余时间更长的记录。
  const activeBlocks = useMemo(() => {
    // nowTick 依赖让每秒重算剩余时间。
    void nowTick;
    // 以供应商为键去重合并。
    const merged = new Map();
    // 先遍历渠道风控块（渠道级故障，如未授权渠道）。
    for (const [provider, block] of Object.entries(channelBlocks || {})) {
      const remaining = remainingMs(block);
      if (remaining <= 0) continue;
      merged.set(provider, {
        provider,
        source: "channel",
        strikes: block.strikes ?? 0,
        escalated: Boolean(block.escalated),
        remaining,
        until: block.until,
      });
    }
    // 再遍历实时限流冷却（429/504 等），仅保留仍在窗口内的活跃项。
    for (const entry of rateLimits || []) {
      if (!entry?.active) continue;
      const provider = entry.provider;
      const remaining = Number(entry.remainingMs) || 0;
      if (!provider || remaining <= 0) continue;
      const existing = merged.get(provider);
      // 同一供应商已有剩余更长的渠道块时保留渠道块，避免两行并存。
      if (existing && existing.remaining >= remaining) continue;
      merged.set(provider, {
        provider,
        source: "rate",
        strikes: Number(entry.consecutive) || 0,
        escalated: null,
        remaining,
        until: Number(entry.expiresAt) || undefined,
      });
    }
    // 按剩余时间升序（最快到期的排前面）。
    return [...merged.values()].sort((a, b) => a.remaining - b.remaining);
  }, [channelBlocks, rateLimits, nowTick]);

  // 无冷却时显示空状态。
  if (!activeBlocks.length) {
    return (
      <div className="theme-card rounded-[var(--radius-card)] border border-dashed border-border bg-surface-2/30 p-8 text-center">
        <span className="material-symbols-outlined mx-auto mb-3 text-4xl text-success">verified</span>
        <div className="text-sm font-semibold text-text-main">{translate("No providers are in cooldown right now.")}</div>
        <div className="mx-auto mt-1.5 max-w-xl text-xs leading-5 text-text-muted">{translate("Provider-level cooldown is triggered by channel-scope failures (e.g. unapproved channel) and rate-limit errors. Auto-clears when the window expires or a successful request clears it.")}</div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {/* 顶部统计摘要：总数 + 自动刷新提示 */}
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs">
        <span className="font-semibold text-amber-800 dark:text-amber-300">
          {translateTemplate("{count} provider(s) in cooldown", { count: activeBlocks.length })}
        </span>
        <span className="text-amber-700/60 dark:text-amber-400/60">·</span>
        <span className="text-text-muted">{translate("Auto-refreshes every 10 seconds")}</span>
      </div>

      {/* 冷却列表：表格式（小屏支持横向滚动，避免列挤压） */}
      <div className="theme-card overflow-x-auto rounded-[var(--radius-card)] border border-border-subtle bg-surface shadow-[var(--shadow-card)] custom-scrollbar">
        <div className="min-w-[640px]">
          {/* 表头 */}
          <div className="grid grid-cols-12 gap-2 border-b border-border-subtle bg-surface-2/80 px-4 py-2.5 text-[11px] font-medium text-text-muted">
            <div className="col-span-3">{translate("Provider")}</div>
            <div className="col-span-2">{translate("Source")}</div>
            <div className="col-span-1 text-center">{translate("Strikes")}</div>
            <div className="col-span-2 text-center">{translate("Escalated")}</div>
            <div className="col-span-2 text-center">{translate("Remaining")}</div>
            <div className="col-span-2 text-right">{translate("Expires at")}</div>
          </div>
          {/* 行 */}
          {activeBlocks.map(({ provider, source, strikes, escalated, remaining, until }) => (
            <div key={provider} className="grid grid-cols-12 items-center gap-2 border-b border-border-subtle/60 px-4 py-2.5 text-xs transition-colors last:border-b-0 hover:bg-surface-2/40">
              {/* 供应商名 + 原始 id 悬停 */}
              <div className="col-span-3 min-w-0">
                <div className="truncate font-medium text-text-main">{providerDisplayName(provider)}</div>
                <div className="truncate font-mono text-[10px] text-text-muted" title={provider}>{provider}</div>
              </div>
              {/* 冷却来源：渠道风控 / 限流冷却 */}
              <div className="col-span-2">
                <span className={`inline-flex rounded px-1.5 py-0.5 text-[10px] font-medium ${source === "channel" ? "bg-rose-500/15 text-rose-700 dark:text-rose-400" : "bg-amber-500/15 text-amber-700 dark:text-amber-400"}`}>
                  {source === "channel" ? translate("Channel risk") : translate("Rate limit")}
                </span>
              </div>
              {/* strikes 计数 */}
              <div className="col-span-1 text-center">
                <span className="rounded bg-surface-3 px-1.5 py-0.5 tabular-nums text-text-main">{strikes ?? 0}</span>
              </div>
              {/* 是否升级过长冷却（escalated=true 表示在升级窗内再犯，时长翻倍） */}
              <div className="col-span-2 text-center">
                {escalated === true ? (
                  <span className="inline-flex rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-medium text-rose-700 dark:text-rose-400">
                    {translate("Yes")}
                  </span>
                ) : escalated === false ? (
                  <span className="inline-flex rounded bg-surface-3 px-1.5 py-0.5 text-[10px] text-text-muted">
                    {translate("No")}
                  </span>
                ) : (
                  <span className="text-[10px] text-text-muted">—</span>
                )}
              </div>
              {/* 剩余时间倒计时：醒目琥珀色，不足 30 秒变红 */}
              <div className="col-span-2 text-center">
                <span className={`font-mono font-medium tabular-nums ${remaining < 30_000 ? "text-rose-700 dark:text-rose-400" : "text-amber-700 dark:text-amber-400"}`}>
                  {formatCountdown(remaining)}
                </span>
              </div>
              {/* 到期时间戳 */}
              <div className="col-span-2 text-right tabular-nums text-text-muted">
                {until ? formatTime(until) : "—"}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
