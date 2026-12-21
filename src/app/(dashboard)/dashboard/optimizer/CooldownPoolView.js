"use client";

// 供应商级冷却池实时视图：从 GET /api/optimizer 读取 channelBlocks，每 5 秒自动刷新剩余时间。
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
 * 冷却池面板：列出当前所有 channelBlocks，自动倒计时刷新剩余时间。
 * @param {{ channelBlocks: Record<string, { until?: string, lastAt?: string, strikes?: number, durationMs?: number, escalated?: boolean }>, onRefresh: () => Promise<any>, translate: (key: string) => string, translateTemplate: (key: string, vars: Record<string, any>) => string }} props
 */
export default function CooldownPoolView({ channelBlocks, onRefresh, translate, translateTemplate }) {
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

  // 遍历 channelBlocks：过滤掉已过期的（剩余 <= 0 超过 1 秒说明服务端还没清，先隐藏避免误导）。
  const activeBlocks = useMemo(() => {
    // nowTick 依赖让每秒重算剩余时间。
    void nowTick;
    const entries = Object.entries(channelBlocks || {});
    // 过滤并按剩余时间升序（最快到期的排前面）。
    return entries
      .map(([provider, block]) => ({ provider, block, remaining: remainingMs(block) }))
      .filter((item) => item.remaining > 0)
      .sort((a, b) => a.remaining - b.remaining);
  }, [channelBlocks, nowTick]);

  // 无冷却时显示空状态。
  if (!activeBlocks.length) {
    return (
      <div className="rounded-xl border border-border-subtle bg-surface-1 p-8 text-center">
        <span className="material-symbols-outlined mx-auto mb-3 text-4xl text-emerald-500">verified</span>
        <div className="text-sm font-medium text-text-main">{translate("No providers are in cooldown right now.")}</div>
        <div className="mt-1 text-[11px] text-text-muted">{translate("Provider-level cooldown is triggered by channel-scope failures (e.g. upstream 429, unapproved channel, burst protection). Auto-clears when the window expires or a successful request clears it.")}</div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {/* 顶部统计摘要：总数 + 自动刷新提示 */}
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-[11px]">
        <span className="font-semibold text-amber-700 dark:text-amber-300">
          {translateTemplate("{count} provider(s) in cooldown", { count: activeBlocks.length })}
        </span>
        <span className="text-amber-600/70 dark:text-amber-400/70">·</span>
        <span className="text-text-muted">{translate("Auto-refreshes every 10 seconds")}</span>
      </div>

      {/* 冷却列表：表格式 */}
      <div className="overflow-hidden rounded-xl border border-border-subtle">
        {/* 表头 */}
        <div className="grid grid-cols-12 gap-2 border-b border-border-subtle bg-surface-2 px-3 py-2 text-[11px] font-medium text-text-muted">
          <div className="col-span-3">{translate("Provider")}</div>
          <div className="col-span-2 text-center">{translate("Strikes")}</div>
          <div className="col-span-2 text-center">{translate("Escalated")}</div>
          <div className="col-span-2 text-center">{translate("Remaining")}</div>
          <div className="col-span-3 text-right">{translate("Expires at")}</div>
        </div>
        {/* 行 */}
        {activeBlocks.map(({ provider, block, remaining }) => (
          <div key={provider} className="grid grid-cols-12 items-center gap-2 border-b border-border-subtle/50 px-3 py-2 text-xs last:border-b-0">
            {/* 供应商名 + 原始 id 悬停 */}
            <div className="col-span-3">
              <div className="font-medium text-text-main">{providerDisplayName(provider)}</div>
              <div className="truncate text-[10px] text-text-muted" title={provider}>{provider}</div>
            </div>
            {/* strikes 计数 */}
            <div className="col-span-2 text-center">
              <span className="rounded bg-surface-3 px-1.5 py-0.5 tabular-nums">{block.strikes ?? 0}</span>
            </div>
            {/* 是否升级过长冷却（escalated=true 表示在升级窗内再犯，时长翻倍） */}
            <div className="col-span-2 text-center">
              {block.escalated ? (
                <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-medium text-rose-600 dark:text-rose-400">
                  {translate("Yes")}
                </span>
              ) : (
                <span className="rounded bg-surface-3 px-1.5 py-0.5 text-[10px] text-text-muted">
                  {translate("No")}
                </span>
              )}
            </div>
            {/* 剩余时间倒计时：醒目黄色，不足 30 秒变红 */}
            <div className="col-span-2 text-center">
              <span className={`tabular-nums font-mono ${remaining < 30_000 ? "text-rose-600 dark:text-rose-400" : "text-amber-600 dark:text-amber-400"}`}>
                {formatCountdown(remaining)}
              </span>
            </div>
            {/* 到期时间戳 */}
            <div className="col-span-3 text-right tabular-nums text-text-muted">
              {block.until ? formatTime(block.until) : "—"}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
