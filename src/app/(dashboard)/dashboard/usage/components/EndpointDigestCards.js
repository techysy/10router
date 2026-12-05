"use client";

import PropTypes from "prop-types";
import Card from "@/shared/components/Card";
import { fmtTokens } from "@/shared/utils/compactNumber";
import { translate, getCurrentLocale } from "@/i18n/runtime";

// 10Router is the endpoint behind the agents (Claude Code / Codex / Kimi Code…).
// The server digest groups today's usage rows by the endpoint field, so this
// component only presents the two numbers ShiYanG Yu asked for: how many
// endpoints were active today and which model each endpoint used most.
function endpointLabel(endpoint) {
  if (!endpoint) return "Unknown";
  // Imported Mira/ZCode/MiMo ledgers prefix the agent name so we can show it
  // directly (e.g. "mirasim://claude-code" → "claude-code").
  const scheme = endpoint.match(/^[a-z][a-z0-9+.-]*:\/\//i);
  return scheme ? endpoint.slice(scheme[0].length) || endpoint : endpoint;
}

export default function EndpointDigestCards({ digest }) {
  const locale = getCurrentLocale();
  const endpoints = digest?.endpoints || [];
  const top = endpoints[0] || null;
  const topModel = top?.topModel;

  return (
    <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4">
      <Card className="flex min-w-0 flex-col gap-1 px-3 py-3 sm:px-4">
        <span className="text-text-muted text-xs uppercase font-semibold sm:text-sm">{translate("Active endpoints today")}</span>
        <span className="truncate text-lg font-bold text-primary xl:text-xl" title={String(digest?.activeEndpoints || 0)}>
          {fmtTokens(digest?.activeEndpoints || 0, locale)}
        </span>
        <span className="truncate text-[10px] text-text-muted">
          {digest ? `${fmtTokens(digest.requests || 0, locale)} ${translate("requests")} · ${fmtTokens(digest.tokens || 0, locale)} ${translate("tokens")}` : " "}
        </span>
      </Card>
      <Card className="flex min-w-0 flex-col gap-1 px-3 py-3 sm:px-4">
        <span className="text-text-muted text-xs uppercase font-semibold sm:text-sm">{translate("Top endpoint today")}</span>
        <span className="w-full truncate text-lg font-bold xl:text-xl" title={top?.endpoint || ""}>
          {top ? endpointLabel(top.endpoint) : "—"}
        </span>
        <span className="truncate text-[10px] text-text-muted" title={topModel?.rawModel || ""}>
          {topModel
            ? `${translate("Most used model")}: ${topModel.modelDisplay || topModel.rawModel} · ${fmtTokens(topModel.tokens, locale)} ${translate("tokens")}`
            : " "}
        </span>
      </Card>
    </div>
  );
}

EndpointDigestCards.propTypes = {
  digest: PropTypes.object,
};
