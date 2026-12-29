"use client";

// 规则列表页签：状态筛选、规则表格与只读内置模板。
import Button from "@/shared/components/Button";
import Badge from "@/shared/components/Badge";
// 规则引擎共享展示组件、词典与辅助函数。
import { Panel, ROW_CLASS, STATUS_FILTERS, StatusBadge, TD_CLASS, TH_CLASS, actionLabel, categoryLabel, formatCooldownMs, getProviderDisplayName, inputClassName, sourceLabel, translate } from "./ruleEngineUi";
// 展示层时间格式化。
import { formatTime } from "@/lib/optimizer/displayFormat.js";

// 规则列表页签。
export default function RuleListTab({ statusFilter, setStatusFilter, loadRules, loadingRules, clearingRules, setClearRulesOpen, rules, builtinRules, openRuleDetail, toggleRule, toggleBusyId, openEditRule, setDeleteTarget, formatRemaining }) {
  // 渲染规则列表。
  return (
          <Panel>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-text-muted">{translate("Status filter")}</span>
          <select className={`${inputClassName} w-auto`} value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
            {STATUS_FILTERS.map((item) => (
              <option key={item.value || "all"} value={item.value}>{translate(item.label)}</option>
            ))}
          </select>
          <Button size="sm" variant="outline" onClick={loadRules} loading={loadingRules}>{translate("Refresh")}</Button>
          {/* 一键清空学习规则：只删模板/实时解析/AI 生成的规则，内置模板与用户规则保留 */}
          <Button
            size="sm"
            variant="outline"
            className="ui-btn-retry-danger sm:ml-auto"
            icon="delete_sweep"
            disabled={loadingRules || clearingRules}
            onClick={() => setClearRulesOpen(true)}
          >
            {translate("Clear learned rules")}
          </Button>
        </div>
        {/* 归档说明常驻，避免用户误以为归档只是换个筛选条件。 */}
        <p className="mt-2 text-[11px] leading-5 text-text-muted">
          {translate("Archive = disable this rule and remove its effect on ordering; the record is kept for auditing, and after a manual archive the same error type will not be rebuilt automatically for 7 days.")}
        </p>

        {/* 规则表格 */}
        <div className="mt-3 overflow-x-auto custom-scrollbar">
          <table className="w-full min-w-[1600px] text-left text-xs text-text-main">
            <thead className="theme-sticky-surface sticky top-0 z-10 bg-surface text-text-muted">
              <tr>
                <th className={TH_CLASS}>{translate("Provider")}</th>
                <th className={TH_CLASS}>{translate("Model")}</th>
                <th className={TH_CLASS}>{translate("Category")}</th>
                <th className={TH_CLASS}>{translate("Action")}</th>
                <th className={TH_CLASS}>{translate("Cooldown (ms)")}</th>
                <th className={TH_CLASS}>{translate("Source")}</th>
                <th className={TH_CLASS}>{translate("Status")}</th>
                <th className={TH_CLASS}>{translate("Enabled")}</th>
                <th className={TH_CLASS}>{translate("Hits")}</th>
                <th className={TH_CLASS}>{translate("False positive rate")}</th>
                <th className={TH_CLASS}>{translate("TTL remaining")}</th>
                <th className={TH_CLASS}>{translate("Last hit")}</th>
                <th className={TH_CLASS}>{translate("Created")}</th>
                <th className={`${TH_CLASS} theme-sticky-surface sticky right-0 z-20 border-l border-border-subtle/60 bg-surface`}>{translate("Actions")}</th>
              </tr>
            </thead>
            <tbody>
              {rules.length === 0 ? (
                <tr><td colSpan={14} className="px-3 py-6 text-center text-text-muted">{loadingRules ? translate("Loading…") : translate("No rules found")}</td></tr>
              ) : rules.map((rule) => (
                <tr key={rule.ruleId} className={ROW_CLASS}>
                  <td className={TD_CLASS}>{getProviderDisplayName(rule.provider)}</td>
                  <td className={TD_CLASS}>{rule.model || <span className="text-text-muted">{translate("No model")}</span>}</td>
                  <td className={TD_CLASS}>{categoryLabel(rule.category)}</td>
                  <td className={TD_CLASS}>{actionLabel(rule.action)}</td>
                  <td className={`${TD_CLASS} tabular-nums`}>{formatCooldownMs(rule.cooldownMs)}</td>
                  <td className={TD_CLASS}>{sourceLabel(rule.source)}</td>
                  <td className={TD_CLASS}><StatusBadge status={rule.status} /></td>
                  <td className={TD_CLASS}>
                    <Badge variant={rule.enabled === false ? "default" : "success"} size="sm">
                      {translate(rule.enabled === false ? "Disabled" : "Enabled")}
                    </Badge>
                  </td>
                  <td className={`${TD_CLASS} tabular-nums`}>{rule.hitCount ?? 0}</td>
                  <td className={`${TD_CLASS} tabular-nums`}>{rule.hitCount > 0 ? `${Math.round(((rule.falsePositiveCount || 0) / rule.hitCount) * 100)}%` : "0%"}</td>
                  <td className={`${TD_CLASS} tabular-nums`}>{formatRemaining(rule)}</td>
                  <td className={TD_CLASS}>{formatTime(rule.lastHitAt)}</td>
                  <td className={TD_CLASS}>{formatTime(rule.createdAt)}</td>
                  <td className={`${TD_CLASS} theme-sticky-surface sticky right-0 border-l border-border-subtle/60 bg-surface`}>
                    <div className="flex flex-wrap items-center gap-1">
                      <Button size="xs" variant="ghost" onClick={() => openRuleDetail(rule.ruleId)}>{translate("Rule details")}</Button>
                      <Button size="xs" variant="outline" loading={toggleBusyId === rule.ruleId} onClick={() => toggleRule(rule)}>
                        {translate(rule.enabled === false ? "Enable" : "Disable")}
                      </Button>
                      <Button size="xs" variant="outline" onClick={() => openEditRule(rule)}>{translate("Edit")}</Button>
                      <Button size="xs" variant="outline" className="ui-btn-retry-danger" onClick={() => setDeleteTarget(rule)}>{translate("Delete")}</Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* 内置 auto:* 模板：只读展示，禁止删除/编辑 */}
        <div className="mt-4 rounded-xl border border-border-subtle p-3">
          <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-text-main">
            <span className="material-symbols-outlined text-[16px]">lock</span>
            {translate("Built-in rules")}
            <Badge variant="default" size="xs">{builtinRules.length}</Badge>
            <span className="text-[11px] font-normal text-text-muted">{translate("Read-only")}</span>
          </div>
          <p className="mt-1 text-[11px] leading-5 text-text-muted">
            {translate("Built-in auto rules are read-only and cannot be deleted.")}
          </p>
          <div className="mt-2 overflow-x-auto custom-scrollbar">
            <table className="w-full min-w-[720px] text-left text-[11px] text-text-main">
              <thead className="text-text-muted">
                <tr>
                  <th className={TH_CLASS}>auto:*</th>
                  <th className={TH_CLASS}>{translate("Category")}</th>
                  <th className={TH_CLASS}>{translate("Action")}</th>
                  <th className={TH_CLASS}>{translate("Cooldown (ms)")}</th>
                  <th className={TH_CLASS}>{translate("Hits")}</th>
                  <th className={TH_CLASS}>{translate("Last hit")}</th>
                </tr>
              </thead>
              <tbody>
                {builtinRules.map((rule) => (
                  <tr key={rule.ruleId} className={ROW_CLASS}>
                    <td className={`${TD_CLASS} font-mono`}>{rule.ruleId}</td>
                    <td className={TD_CLASS}>{categoryLabel(rule.category)}</td>
                    <td className={TD_CLASS}>{actionLabel(rule.action)}</td>
                    <td className={TD_CLASS}>{formatCooldownMs(rule.cooldownMs)}</td>
                    <td className={TD_CLASS}>{rule.hitCount ?? 0}</td>
                    <td className={TD_CLASS}>{formatTime(rule.lastHitAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </Panel>
  );
}
