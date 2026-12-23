"use client";

import Link from "next/link";
import Image from "next/image";
import { Card } from "@/shared/components";

// Derive simple connected/configured/not-installed status from API payload
function getStatus(status, tool) {
  if (tool?.configType === "guide") return { label: "Guide", cls: "bg-blue-500/10 text-blue-600 dark:text-blue-400" };
  if (!status) return { label: "Unknown", cls: "bg-gray-500/10 text-gray-500" };
  if (!status.installed) return { label: "Not installed", cls: "bg-gray-500/10 text-gray-500" };
  if (status.has10Router) return { label: "Connected", cls: "bg-green-500/10 text-green-600 dark:text-green-400" };
  return { label: "Not configured", cls: "bg-yellow-500/10 text-yellow-600 dark:text-yellow-400" };
}

export default function ToolSummaryCard({ toolId, tool, status }) {
  const s = getStatus(status, tool);
  return (
    <Link href={`/dashboard/cli-tools/${toolId}`} className="group block">
      {/* Standalone rounded card: the icon sits in its own soft tile, the title
          carries a small capsule badge, and a light chevron marks the row as
          drill-down — the same vocabulary the reference layout uses. */}
      <Card
        padding="none"
        className="h-full overflow-hidden transition-all duration-200 group-hover:-translate-y-0.5 group-hover:shadow-[var(--shadow-float)] group-hover:border-primary/40"
      >
        <div className="flex h-full items-center gap-3.5 p-4">
          <div
            className="shrink-0 flex items-center justify-center overflow-hidden"
            style={{
              width: "var(--tool-icon-size)",
              height: "var(--tool-icon-size)",
              borderRadius: "var(--tool-icon-radius)",
              backgroundColor: "var(--tool-icon-bg)",
            }}
          >
            {tool.image ? (
              <Image
                src={tool.image}
                alt={tool.name}
                width={44}
                height={44}
                className="object-contain"
                style={{ width: "var(--tool-icon-img-size)", height: "var(--tool-icon-img-size)", borderRadius: "var(--tool-icon-img-radius)" }}
                sizes="32px"
                onError={(e) => { e.target.style.display = "none"; }}
                loading="lazy"
                decoding="async"
              />
            ) : tool.icon ? (
              <span className="material-symbols-outlined text-[24px]" style={{ color: tool.color }}>
                {tool.icon}
              </span>
            ) : null}
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="font-medium text-sm truncate">{tool.name}</h3>
            <span
              className={`mt-1.5 inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium ${s.cls}`}
            >
              {s.label}
            </span>
          </div>
          <span className="material-symbols-outlined text-text-muted/60 group-hover:text-primary group-hover:translate-x-0.5 transition-all text-[18px] shrink-0">
            chevron_right
          </span>
        </div>
      </Card>
    </Link>
  );
}
