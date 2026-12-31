"use client";

import { getCurrentLocale, translate } from "@/i18n/runtime";
import { fmtTokens } from "@/shared/utils/compactNumber";
import Badge from "./Badge";

export default function ConnectionCreditsBadge({ remaining }) {
  const available = Number.isFinite(remaining);
  const label = translate("Remaining credits");
  return (
    <Badge
      size="sm"
      variant={available ? "primary" : "default"}
      className="whitespace-nowrap tabular-nums"
      title={`${label} · ${available ? remaining.toLocaleString() : translate("Unavailable")}`}
    >
      {label} {available ? fmtTokens(remaining, getCurrentLocale()) : "—"}
    </Badge>
  );
}
