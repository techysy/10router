"use client";

// 前置过滤视图：只读 prefilterTrace 的结构化记录，不读取、不渲染原始控制台日志。
// 原始日志仍然由官方日志模块负责，这里只提供一个跳转入口。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Card, Button } from "@/shared/components";
import { translate } from "@/i18n/runtime";
import {
  buildTraceRows,
  buildTraceTitle,
  groupTracesByRequest,
  resolveInitialExpanded,
  selectGroups,
  traceTone,
} from "@/lib/optimizer/prefilterTraceView";

// 单次拉取的请求条数；后端会再夹取一次，避免异常参数放大内存。
const TRACE_LIMIT = 20;

// 结果语气对应的左侧色条，避免整块卡片变色影响可读性。
const TONE_CLASS = {
  ok: "bg-emerald-500",
  warn: "bg-amber-500",
  error: "bg-rose-500",
  idle: "bg-slate-400",
};

// 统一走优化器独立词典；缺失词条时运行时自动回退公共词典。
function t(text) {
  return translate(text, "optimizer");
}

export default function PrefilterTracePanel() {
  // trace 列表按接口顺序保存（新→旧）。
  const [traces, setTraces] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  // 搜索只作用于本视图，不影响原始日志模块。
  const [query, setQuery] = useState("");
  // 展开状态按请求 id 记录；默认只展开最近一条。
  const [expanded, setExpanded] = useState(() => new Set());
  // 首次加载后才决定默认展开项，避免刷新把用户手动折叠的卡片重新打开。
  const initialized = useRef(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch(`/api/optimizer/prefilter-trace?limit=${TRACE_LIMIT}`);
      const payload = await response.json();
      const groups = groupTracesByRequest(payload);
      setTraces(groups);
      setError("");
      if (!initialized.current) {
        const first = resolveInitialExpanded(groups);
        setExpanded(first ? new Set([first]) : new Set());
        initialized.current = true;
      }
    } catch (err) {
      setError(err?.message || String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // 搜索过滤后的分组列表。
  const visible = useMemo(() => selectGroups(traces, query), [traces, query]);

  const toggle = useCallback((id) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  return (
    <div className="space-y-3">
      <Card>
        <div className="flex flex-wrap items-center gap-2 px-4 py-3">
          <div className="mr-auto flex items-center gap-2 text-sm font-medium text-text-primary">
            <span className="material-symbols-outlined text-base">filter_alt</span>
            {t("Prefilter Trace")}
          </div>
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            // 视图内容本身就是中文摘要，搜索框沿用中文占位，不额外占用 i18n 词条。
            placeholder="搜索模型或组合"
            aria-label="搜索模型或组合"
            data-testid="prefilter-search"
            className="h-8 w-44 rounded-lg border border-black/10 bg-transparent px-2 text-xs text-text-primary outline-none focus:border-brand-500 dark:border-white/15"
          />
          <Button size="sm" variant="outline" icon="refresh" onClick={load} loading={loading}>
            {t("Refresh")}
          </Button>
          {/* 只放跳转入口：不嵌入、不复制原始日志。 */}
          <Link
            href="/dashboard/console-log"
            data-testid="prefilter-raw-link"
            className="rounded-lg border border-black/10 px-2 py-1 text-xs text-text-secondary hover:text-text-primary dark:border-white/15"
          >
            {t("View raw logs")}
          </Link>
        </div>
      </Card>

      {error ? (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-400">
          {error}
        </div>
      ) : null}

      {!loading && visible.length === 0 ? (
        <Card>
          <div data-testid="prefilter-empty" className="px-4 py-10 text-center text-sm text-text-muted">
            {t("No prefilter records yet.")}
          </div>
        </Card>
      ) : null}

      {visible.map((group) => {
        const isOpen = expanded.has(group.id);
        const rows = buildTraceRows(group.trace);
        return (
          <Card key={group.id}>
            <div data-testid="prefilter-card" data-request-id={group.id} className="flex">
              {/* 左侧色条用结果语气，卡片其余部分保持中性。 */}
              <span className={`w-1 shrink-0 rounded-l-lg ${TONE_CLASS[traceTone(group.trace)] || TONE_CLASS.idle}`} />
              <div className="min-w-0 flex-1">
                <button
                  type="button"
                  onClick={() => toggle(group.id)}
                  aria-expanded={isOpen}
                  data-testid="prefilter-toggle"
                  className="flex w-full items-center gap-2 px-3 py-2 text-left"
                >
                  <span className="material-symbols-outlined text-base text-text-muted">
                    {isOpen ? "expand_less" : "expand_more"}
                  </span>
                  <span className="truncate font-mono text-xs text-text-primary">{buildTraceTitle(group.trace)}</span>
                </button>
                {isOpen ? (
                  <div data-testid="prefilter-body" className="space-y-1 border-t border-black/5 px-3 py-2 dark:border-white/10">
                    {rows.map((row) => (
                      <div key={row.key} className="flex gap-2 text-xs">
                        <span className="w-10 shrink-0 text-text-muted">{row.label}</span>
                        <span className="min-w-0 flex-1 break-words text-text-primary">{row.value}</span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>
          </Card>
        );
      })}
    </div>
  );
}
