"use client";

import Link from "next/link";
import { Card } from "@/shared/components";
import Image from "next/image";

/**
 * Clickable card for MITM tools — navigates to /dashboard/mitm on click.
 */
export default function MitmLinkCard({ tool }) {
  return (
    <Link href="/dashboard/mitm" className="group block">
      <Card
        padding="none"
        className="overflow-hidden transition-all duration-200 group-hover:-translate-y-0.5 group-hover:shadow-[var(--shadow-float)] group-hover:border-primary/40"
      >
        <div className="flex items-center gap-3.5 p-4">
          <div
            className="shrink-0 flex items-center justify-center overflow-hidden"
            style={{
              width: "var(--tool-icon-size)",
              height: "var(--tool-icon-size)",
              borderRadius: "var(--tool-icon-radius)",
              backgroundColor: "var(--tool-icon-bg)",
            }}
          >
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
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h3 className="font-medium text-sm truncate">{tool.name}</h3>
              <span className="px-2 py-0.5 text-[10px] font-medium bg-purple-500/10 text-purple-600 dark:text-purple-400 rounded-full shrink-0">
                MITM
              </span>
            </div>
            <p className="text-xs text-text-muted truncate mt-1">{tool.description}</p>
          </div>
          <span className="material-symbols-outlined text-text-muted/60 group-hover:text-primary group-hover:translate-x-0.5 transition-all text-[18px] shrink-0">
            chevron_right
          </span>
        </div>
      </Card>
    </Link>
  );
}
