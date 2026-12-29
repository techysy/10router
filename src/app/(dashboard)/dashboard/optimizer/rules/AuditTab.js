"use client";

// 审计与待审队列页签：规则命中/误伤汇总、待审队列与未知签名队列。
import Button from "@/shared/components/Button";
// 规则引擎共享展示组件、词典与辅助函数。
import { ROW_CLASS, StatusBadge, TD_CLASS, TH_CLASS, actionLabel, buildUnknownSignatureLog, categoryLabel, getProviderDisplayName, sourceLabel, translate } from "./ruleEngineUi";

// 审计与待审队列页签。
export default function AuditTab({ auditData, auditError = "", loadingAudit, loadAudit, reviewBusyId, reviewRule, copied, copy }) {
  // 渲染审计内容。
  return (
          <section className="theme-card space-y-4 rounded-[var(--radius-card)] border border-border-subtle bg-surface p-4 shadow-[var(--shadow-card)] sm:p-5">
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" loading={loadingAudit} onClick={loadAudit}>{translate("Refresh")}</Button>
          {auditData?.generatedAt ? <span className="text-xs text-text-muted">{auditData.generatedAt}</span> : null}
        </div>

        {/* 加载失败态：区别于真正空列表并提供重试入口 */}
        {auditError && !auditData ? (
          <div className="ui-alert-danger flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs">
            <span>{auditError}</span>
            <Button size="xs" variant="outline" className="ui-btn-retry-danger" onClick={loadAudit}>{translate("Retry")}</Button>
          </div>
        ) : null}

        {/* 汇总指标：对齐 Summary 卡片结构 */}
        {auditData?.totals ? (
          <div className="grid gap-2 text-xs sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-xl border border-border-subtle bg-surface-2/40 px-3 py-2.5">
              <div className="text-[11px] text-text-muted">{translate("Rules")}</div>
              <div className="mt-0.5 text-sm font-semibold tabular-nums text-text-main">{auditData.totals.rules}</div>
            </div>
            <div className="rounded-xl border border-border-subtle bg-surface-2/40 px-3 py-2.5">
              <div className="text-[11px] text-text-muted">{translate("Active")} / {translate("Decaying")}</div>
              <div className="mt-0.5 text-sm font-semibold tabular-nums text-text-main">{auditData.totals.active} / {auditData.totals.decaying}</div>
            </div>
            <div className="rounded-xl border border-border-subtle bg-surface-2/40 px-3 py-2.5">
              <div className="text-[11px] text-text-muted">{translate("Pending review")} / {translate("Archived")}</div>
              <div className="mt-0.5 text-sm font-semibold tabular-nums text-text-main">{auditData.totals.pendingReview} / {auditData.totals.archived}</div>
            </div>
            <div className="rounded-xl border border-border-subtle bg-surface-2/40 px-3 py-2.5">
              <div className="text-[11px] text-text-muted">{translate("Hits")} / {translate("False positive rate")}</div>
              <div className="mt-0.5 text-sm font-semibold tabular-nums text-text-main">{auditData.totals.totalHits} · {Math.round((auditData.totals.overallFalsePositiveRate || 0) * 100)}%</div>
            </div>
          </div>
        ) : null}

        {/* 待审队列：exclude/excludeAll 等需人工确认的规则 */}
        <div>
          <div className="text-xs font-medium text-text-muted">{translate("Pending review queue")}</div>
          <div className="mt-1 overflow-x-auto">
            <table className="w-full text-left text-xs text-text-main">
              <thead className="text-text-muted">
                <tr>
                  <th className={TH_CLASS}>{translate("Provider")}</th>
                  <th className={TH_CLASS}>{translate("Category")}</th>
                  <th className={TH_CLASS}>{translate("Action")}</th>
                  <th className={TH_CLASS}>{translate("Match conditions")}</th>
                  <th className={TH_CLASS}>{translate("Source")}</th>
                  <th className={TH_CLASS}>{translate("Actions")}</th>
                </tr>
              </thead>
              <tbody>
                {(auditData?.reviewQueue || []).length === 0 ? (
                  <tr><td colSpan={6} className="px-3 py-6 text-center text-text-muted">{loadingAudit ? translate("Loading…") : translate("No pending review rules")}</td></tr>
                ) : auditData.reviewQueue.map((rule) => (
                  <tr key={rule.ruleId} className={ROW_CLASS}>
                    <td className={TD_CLASS}>{getProviderDisplayName(rule.provider)}</td>
                    <td className={TD_CLASS}>{categoryLabel(rule.category)}</td>
                    <td className={TD_CLASS}>{actionLabel(rule.action)}</td>
                    <td className={TD_CLASS}>
                      <div className="flex items-center gap-1">
                        <code className="max-w-[18rem] truncate text-[11px]" title={JSON.stringify(rule.match)}>{JSON.stringify(rule.match)}</code>
                        <Button
                          size="xs"
                          variant="ghost"
                          className="shrink-0 !h-6 !px-1"
                          icon={copied === `match-${rule.ruleId}` ? "check" : "content_copy"}
                          onClick={() => copy(JSON.stringify(rule.match), `match-${rule.ruleId}`)}
                        />
                      </div>
                    </td>
                    <td className={TD_CLASS}>{sourceLabel(rule.source)}</td>
                    <td className={TD_CLASS}>
                      <div className="flex gap-1">
                        <Button size="xs" variant="primary" loading={reviewBusyId === rule.ruleId} onClick={() => reviewRule(rule.ruleId, "active")}>{translate("Approve")}</Button>
                        <Button size="xs" variant="danger" loading={reviewBusyId === rule.ruleId} onClick={() => reviewRule(rule.ruleId, "archived")}>{translate("Reject")}</Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* 高命中规则审计 */}
        <div>
          <div className="text-xs font-medium text-text-muted">{translate("Top hit rules")}</div>
          <div className="mt-1 overflow-x-auto">
            <table className="w-full text-left text-xs text-text-main">
              <thead className="text-text-muted">
                <tr>
                  <th className={TH_CLASS}>{translate("Provider")}</th>
                  <th className={TH_CLASS}>{translate("Category")}</th>
                  <th className={TH_CLASS}>{translate("Action")}</th>
                  <th className={TH_CLASS}>{translate("Status")}</th>
                  <th className={TH_CLASS}>{translate("Hits")}</th>
                  <th className={TH_CLASS}>{translate("False positives")}</th>
                  <th className={TH_CLASS}>{translate("False positive rate")}</th>
                  <th className={TH_CLASS}>{translate("Last hit")}</th>
                </tr>
              </thead>
              <tbody>
                {(auditData?.topHits || []).length === 0 ? (
                  <tr><td colSpan={8} className="px-3 py-6 text-center text-text-muted">{loadingAudit ? translate("Loading…") : translate("No rules found")}</td></tr>
                ) : auditData.topHits.map((rule) => (
                  <tr key={rule.ruleId} className={ROW_CLASS}>
                    <td className={TD_CLASS}>{getProviderDisplayName(rule.provider)}</td>
                    <td className={TD_CLASS}>{categoryLabel(rule.category)}</td>
                    <td className={TD_CLASS}>{actionLabel(rule.action)}</td>
                    <td className={TD_CLASS}><StatusBadge status={rule.status} /></td>
                    <td className={TD_CLASS}>{rule.hitCount ?? 0}</td>
                    <td className={TD_CLASS}>{rule.falsePositiveCount ?? 0}</td>
                    <td className={TD_CLASS}>{Math.round((rule.falsePositiveRate || 0) * 100)}%</td>
                    <td className={TD_CLASS}>{rule.lastHitAt || "-"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* 未知签名队列 */}
        <div>
          <div className="text-xs font-medium text-text-muted">{translate("Unknown signature queue")}</div>
          {(auditData?.unknownSignatures || []).length === 0 ? (
            <div className="mt-1 text-xs text-text-muted">{loadingAudit ? translate("Loading…") : translate("No unknown signatures")}</div>
          ) : (
            <div className="mt-1 max-h-60 overflow-auto">
              <table className="w-full text-left text-[11px] text-text-main">
                <thead className="theme-sticky-surface sticky top-0 z-10 bg-surface-2 text-text-muted">
                  <tr>
                    <th className={TH_CLASS}>{translate("Signature")}</th>
                    <th className={TH_CLASS}>{translate("Provider")}</th>
                    <th className={TH_CLASS}>{translate("Count")}</th>
                    <th className={TH_CLASS}>{translate("Queue status")}</th>
                    <th className={TH_CLASS}>{translate("Last seen")}</th>
                  </tr>
                </thead>
                <tbody>
                  {auditData.unknownSignatures.map((item) => (
                    <tr key={item.signature} className={ROW_CLASS}>
                      <td className={`${TD_CLASS} font-mono`}>
                        <div className="flex items-center gap-1.5">
                          <span className="break-all">{item.signature}</span>
                          <Button
                            size="xs"
                            variant="ghost"
                            className="shrink-0 !h-6 !px-1"
                            icon={copied === `sig-${item.signature}` ? "check" : "content_copy"}
                            onClick={() => copy(item.signature, `sig-${item.signature}`)}
                          />
                          {/* 复制整条日志（含样本行），方便反馈问题时直接粘贴 */}
                          <Button
                            size="xs"
                            variant="ghost"
                            className="shrink-0 !h-6 !px-1"
                            icon={copied === `log-${item.signature}` ? "check" : "article"}
                            onClick={() => copy(buildUnknownSignatureLog(item), `log-${item.signature}`)}
                          />
                        </div>
                      </td>
                      <td className={TD_CLASS}>{getProviderDisplayName(item.provider)}</td>
                      <td className={TD_CLASS}>{item.count ?? 0}</td>
                      <td className={TD_CLASS}>{item.queueStatus ? translate(item.queueStatus) : "-"}</td>
                      <td className={TD_CLASS}>{item.lastSeen || "-"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
  );
}
