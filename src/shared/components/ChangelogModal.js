"use client";

import { useEffect, useState, useRef, useMemo, useCallback } from "react";
import { createPortal } from "react-dom";
import PropTypes from "prop-types";
import Button from "./Button";
import { translate, getCurrentLocale } from "@/i18n/runtime";
import { GITHUB_CONFIG } from "@/shared/constants/config";
import { cn } from "@/shared/utils/cn";
import { resolveChangelogCap, capChangelogByVersion, parseVersion } from "@/shared/utils/changelogCap";
import {
  tokenizeInline,
  stripInlineMarkdown,
  parseChangelogMarkdown,
} from "@/shared/utils/changelogParser";

const DEFAULT_VISIBLE_ENTRIES = 8;

let markedPromise = null;
// marked is only used for the full raw CHANGELOG.md view (and any unexpected
// markdown that has no `## vX.Y.Z` sections). Load on demand and harden link
// schemes so `javascript:` / `data:` URLs never become clickable anchors.
function loadMarked() {
  if (!markedPromise) {
    markedPromise = import("marked").then(({ marked }) => {
      marked.setOptions({ gfm: true, breaks: true });
      marked.use({
        renderer: {
          link({ href, title, tokens }) {
            const rawHref = String(href || "").trim();
            const text = tokens ? this.parser.parseInline(tokens) : (title || rawHref);
            const isSafe = /^(?:https?:\/\/|\/|#)/i.test(rawHref);
            if (!isSafe) return text;
            const safeHref = rawHref.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
            return `<a href="${safeHref}" target="_blank" rel="noopener noreferrer">${text}</a>`;
          },
        },
      });
      return marked;
    });
  }
  return markedPromise;
}

// Locales with a dedicated changelog translation. Everything else falls back to en.md.
const CHANGELOG_LOCALES = ["en", "zh-CN", "zh-TW"];

function changelogFileForLocale(locale) {
  const normalized = locale === "zh" ? "zh-CN" : locale;
  return CHANGELOG_LOCALES.includes(normalized) ? normalized : "en";
}

function fetchWithTimeout(url, ms = 10000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { signal: ctrl.signal })
    .then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.text();
    })
    .finally(() => clearTimeout(timer));
}

// Try URLs in order, returning `{ text, source }` for the first that succeeds.
function fetchChangelogCandidates(candidates) {
  const [first, ...rest] = candidates;
  if (!first) return Promise.reject(new Error("Failed to load changelog"));
  return fetchWithTimeout(first.url)
    .then((text) => ({ text, source: first.source }))
    .catch(() => fetchChangelogCandidates(rest));
}

// Fetch `/api/version` once to get both the cap (published + running version)
// and this build's own `currentVersion` (used to mark the "Current" pill).
function fetchVersionInfo() {
  return fetchWithTimeout("/api/version")
    .then((r) => JSON.parse(r))
    .then((data) => ({
      cap: resolveChangelogCap(data),
      currentVersion: (() => {
        const parsed = parseVersion(data?.currentVersion);
        return parsed ? parsed.join(".") : "";
      })(),
    }))
    .catch(() => ({ cap: null, currentVersion: "" }));
}

function toneClassName(tone) {
  switch (tone) {
    case "danger":
      return "ui-tone-danger border";
    case "warning":
      return "ui-tone-warning border";
    case "success":
      return "ui-tone-success border";
    case "info":
      return "ui-tone-info border";
    case "primary":
      return "changelog-tone-primary border";
    default:
      return "changelog-tone-neutral border";
  }
}

function InlineMarkdown({ text, onOpenFull }) {
  const tokens = useMemo(() => tokenizeInline(text), [text]);
  if (!tokens.length) return null;

  return tokens.map((tok, i) => {
    if (tok.type === "code") {
      return (
        <code key={i} className="changelog-code">
          {tok.value}
        </code>
      );
    }
    if (tok.type === "bold") {
      return (
        <strong key={i} className="font-semibold text-text-main">
          {tok.parts.map((part, j) =>
            part.type === "code" ? (
              <code key={j} className="changelog-code">
                {part.value}
              </code>
            ) : (
              <span key={j}>{part.value}</span>
            )
          )}
        </strong>
      );
    }
    if (tok.type === "link") {
      const isFullChangelog = onOpenFull && /CHANGELOG\.md(\?|#|$)/.test(tok.href);
      return (
        <a
          key={i}
          href={tok.href}
          target="_blank"
          rel="noopener noreferrer"
          onClick={isFullChangelog ? onOpenFull : undefined}
          className="font-medium text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary transition-colors"
        >
          {tok.label}
        </a>
      );
    }
    return <span key={i}>{tok.value}</span>;
  });
}

InlineMarkdown.propTypes = {
  text: PropTypes.string,
  onOpenFull: PropTypes.func,
};

function EntryRow({ entry, expanded, onToggleExpand }) {
  const showClamp = entry.isLong && !expanded;
  const hasDesc = Boolean(entry.desc);
  const hasSubItems = entry.subItems && entry.subItems.length > 0;

  return (
    <li className="changelog-entry">
      <div className="flex items-start gap-2.5">
        <span
          className={cn(
            "mt-0.5 inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold leading-4 whitespace-nowrap",
            toneClassName(entry.category.tone)
          )}
        >
          <span>{entry.category.label}</span>
        </span>
        <div className="min-w-0 flex-1">
          {entry.title ? (
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <div className="text-[13.5px] font-semibold leading-snug text-text-main break-words">
                <InlineMarkdown text={entry.title} />
              </div>
              {entry.refs.map((ref) => (
                <span key={ref} className="changelog-ref">
                  {ref}
                </span>
              ))}
              {entry.credit && (
                <span className="text-[11px] text-text-muted">{entry.credit}</span>
              )}
            </div>
          ) : null}

          {hasDesc && (
            <div
              className={cn(
                "text-[13px] leading-[1.68] text-text-main/90 break-words",
                entry.title ? "mt-1" : "",
                showClamp ? "changelog-clamp" : ""
              )}
            >
              <InlineMarkdown text={entry.desc} />
            </div>
          )}

          {hasSubItems && expanded && (
            <ul className="mt-1.5 list-disc space-y-1 pl-4 text-[12.5px] leading-[1.6] text-text-main/85">
              {entry.subItems.map((sub, idx) => (
                <li key={idx} className="break-words">
                  <InlineMarkdown text={sub} />
                </li>
              ))}
            </ul>
          )}

          {entry.isLong && (
            <button
              type="button"
              onClick={onToggleExpand}
              className="mt-1 inline-flex items-center gap-0.5 text-xs font-medium text-primary hover:underline cursor-pointer"
            >
              {expanded ? translate("Collapse") : translate("Show full text")}
              <span className="material-symbols-outlined text-[14px]">
                {expanded ? "expand_less" : "expand_more"}
              </span>
            </button>
          )}
        </div>
      </div>
    </li>
  );
}

EntryRow.propTypes = {
  entry: PropTypes.object.isRequired,
  expanded: PropTypes.bool.isRequired,
  onToggleExpand: PropTypes.func.isRequired,
};

export default function ChangelogModal({ isOpen, onClose }) {
  const currentLocale = getCurrentLocale();
  const [loaded, setLoaded] = useState(null);
  const [loadError, setLoadError] = useState(null);

  // Expanded version IDs, expanded entry IDs, and versions showing all entries.
  const [openVersions, setOpenVersions] = useState(() => new Set());
  const [expandedEntries, setExpandedEntries] = useState(() => new Set());
  const [shownAllVersions, setShownAllVersions] = useState(() => new Set());

  // "Full CHANGELOG.md" opens inside this modal (fnOS webview cannot open
  // target="_blank" tabs reliably).
  const [fullHtml, setFullHtml] = useState("");
  const [fullLoading, setFullLoading] = useState(false);
  const [fullError, setFullError] = useState("");

  const modalRef = useRef(null);
  const scrollRef = useRef(null);

  const activeDoc = loaded && loaded.locale === currentLocale ? loaded : null;
  const markdown = activeDoc?.markdown || "";
  const fallbackHtml = activeDoc?.fallbackHtml || "";
  const source = activeDoc?.source || "";
  const currentVersion = activeDoc?.currentVersion || "";
  const error = loadError && loadError.locale === currentLocale ? loadError.message : "";
  const loading = isOpen && !activeDoc && !error;

  const parsed = useMemo(() => parseChangelogMarkdown(markdown), [markdown]);

  useEffect(() => {
    if (!isOpen) return;
    if (loaded && loaded.locale === currentLocale && (loaded.markdown || loaded.fallbackHtml)) {
      return;
    }

    let cancelled = false;
    const file = changelogFileForLocale(currentLocale);
    const candidatesFor = (name) => [
      { url: `${GITHUB_CONFIG.changelogUrlBase}${name}.md`, source: "online" },
      { url: `${GITHUB_CONFIG.changelogUrlFallbackBase}${name}.md`, source: "online" },
      { url: `/i18n/changelog/${name}.md`, source: "bundled" },
    ];
    const versionPromise = fetchVersionInfo();

    const applyMarkdown = (md, src, verInfo) => {
      if (cancelled) return Promise.resolve();
      const capped = capChangelogByVersion(md, verInfo.cap);
      const doc = parseChangelogMarkdown(capped);
      const ver = verInfo.currentVersion || "";
      if (doc.sections.length > 0) {
        setLoaded({ locale: currentLocale, markdown: capped, fallbackHtml: "", source: src, currentVersion: ver });
        setLoadError(null);
        setOpenVersions(new Set([doc.sections[0].id]));
        setExpandedEntries(new Set());
        setShownAllVersions(new Set());
        return Promise.resolve();
      }
      // Graceful fallback for unexpected markdown without `## vX.Y.Z` sections.
      return loadMarked().then((marked) => {
        if (cancelled) return;
        setLoaded({
          locale: currentLocale,
          markdown: capped,
          fallbackHtml: marked.parse(capped),
          source: src,
          currentVersion: ver,
        });
        setLoadError(null);
      });
    };

    Promise.all([fetchChangelogCandidates(candidatesFor(file)), versionPromise])
      .then(([{ text, source: src }, verInfo]) => applyMarkdown(text, src, verInfo))
      .catch(() => {
        if (cancelled) return;
        if (file !== "en") {
          fetchChangelogCandidates(candidatesFor("en"))
            .then(({ text, source: src }) =>
              versionPromise.then((verInfo) => applyMarkdown(text, src, verInfo))
            )
            .catch((enErr) => {
              if (!cancelled) {
                setLoadError({ locale: currentLocale, message: enErr?.message || "Failed to load" });
              }
            });
        } else {
          setLoadError({ locale: currentLocale, message: "Failed to load" });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen, currentLocale, loaded]);

  const handleClose = useCallback(() => {
    setFullHtml("");
    setFullError("");
    onClose();
  }, [onClose]);

  const openFullChangelog = useCallback((e) => {
    if (e?.preventDefault) e.preventDefault();
    setFullLoading(true);
    setFullError("");
    const candidates = [
      { url: `${GITHUB_CONFIG.changelogUrlBase.replace(/changelog\/$/, "")}CHANGELOG.md`, source: "online" },
      { url: `${GITHUB_CONFIG.changelogUrlFallbackBase.replace(/changelog\/$/, "")}CHANGELOG.md`, source: "online" },
      { url: "https://raw.githubusercontent.com/techysy/10router/refs/heads/main/CHANGELOG.md", source: "online" },
      { url: "https://gitee.com/techysy/10router/raw/main/CHANGELOG.md", source: "online" },
    ];
    fetchChangelogCandidates(candidates)
      .then(({ text }) => loadMarked().then((marked) => setFullHtml(marked.parse(text))))
      .then(() => {
        if (scrollRef.current) scrollRef.current.scrollTop = 0;
      })
      .catch((err) => setFullError(err?.message || "Failed to load"))
      .finally(() => setFullLoading(false));
  }, []);

  // Delegated click handler for the fallback marked HTML view.
  const handleBodyClick = (e) => {
    const a = e.target?.closest?.("a");
    if (!a) return;
    if (!/CHANGELOG\.md(\?|#|$)/.test(a.getAttribute("href") || "")) return;
    openFullChangelog(e);
  };

  useEffect(() => {
    if (!isOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const handleKeyDown = (e) => {
      if (e.key === "Escape") {
        if (fullHtml) {
          setFullHtml("");
          setFullError("");
        } else {
          handleClose();
        }
      }
    };
    const handleClickOutside = (e) => {
      if (modalRef.current && !modalRef.current.contains(e.target)) {
        handleClose();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("mousedown", handleClickOutside);
    return () => {
      document.body.style.overflow = prevOverflow;
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, [isOpen, fullHtml, handleClose]);

  if (!isOpen || typeof document === "undefined") return null;

  const allExpanded =
    parsed.sections.length > 0 && parsed.sections.every((s) => openVersions.has(s.id));

  const toggleAllVersions = () => {
    if (allExpanded) {
      setOpenVersions(new Set(parsed.sections[0] ? [parsed.sections[0].id] : []));
    } else {
      setOpenVersions(new Set(parsed.sections.map((s) => s.id)));
    }
  };

  const toggleVersion = (id) => {
    setOpenVersions((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleEntry = (id) => {
    setExpandedEntries((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const showAllEntriesFor = (id) => {
    setShownAllVersions((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  };

  const showingFull = Boolean(fullHtml || fullLoading || fullError);

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4">
      {/* Overlay */}
      <div
        className="absolute inset-0 bg-black/45 backdrop-blur-[3px] fade-in"
        onClick={handleClose}
      />

      {/* Modal panel */}
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-label={fullHtml ? "CHANGELOG.md" : translate("Change Log")}
        className="relative flex w-full max-w-[780px] max-h-[86vh] flex-col overflow-hidden bg-surface theme-card theme-modal border border-border-subtle rounded-[var(--radius-card)] shadow-[var(--shadow-elev)] fade-in"
      >
        {/* Sticky Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border-subtle px-4 py-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            {fullHtml ? (
              <button
                type="button"
                onClick={() => {
                  setFullHtml("");
                  setFullError("");
                }}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-text-muted hover:bg-surface-2 hover:text-text-main transition-colors cursor-pointer"
                aria-label={translate("Back")}
                title={translate("Back")}
              >
                <span className="material-symbols-outlined text-[20px]">arrow_back</span>
              </button>
            ) : (
              <span className="changelog-header-icon flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px]">
                <span className="material-symbols-outlined text-[18px]">history</span>
              </span>
            )}
            <h2 className="truncate text-[16px] font-bold tracking-tight text-text-main">
              {fullHtml ? "CHANGELOG.md" : translate("Change Log")}
            </h2>
            {!showingFull && source && !loading && !error && (
              <span
                className={cn(
                  "inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[11px] font-medium leading-4",
                  source === "online" ? "ui-tone-success" : "changelog-tone-neutral"
                )}
              >
                {source === "online"
                  ? translate("Online latest")
                  : translate("Bundled copy")}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={handleClose}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-text-muted hover:bg-surface-2 hover:text-text-main transition-colors cursor-pointer"
            aria-label={translate("Close")}
          >
            <span className="material-symbols-outlined text-[20px]">close</span>
          </button>
        </div>

        {/* Scrollable Body */}
        <div
          ref={scrollRef}
          className="flex-1 overflow-y-auto px-4 py-4 sm:px-5 custom-scrollbar"
        >
          {(loading || fullLoading) && (
            <div className="flex items-center justify-center py-14 text-sm text-text-muted">
              <span className="material-symbols-outlined animate-spin mr-2 text-[20px]">
                progress_activity
              </span>
              {translate("Loading...")}
            </div>
          )}

          {!loading && !fullLoading && (error || fullError) && (
            <div className="rounded-xl border px-4 py-3 text-sm ui-alert-danger">
              {translate("Failed to load changelog: ")}
              {fullError || error}
            </div>
          )}

          {!loading && !error && !showingFull && parsed.sections.length > 0 && (
            <div className="space-y-3">
              {parsed.sections.map((sec, idx) => {
                const isOpenSec = openVersions.has(sec.id);
                const isLatest = idx === 0;
                const isCurrent = Boolean(
                  currentVersion && sec.version && sec.version === currentVersion
                );
                const showingAll = shownAllVersions.has(sec.id);
                const hasMore = sec.entries.length > DEFAULT_VISIBLE_ENTRIES && !showingAll;
                const visibleEntries = hasMore
                  ? sec.entries.slice(0, DEFAULT_VISIBLE_ENTRIES)
                  : sec.entries;
                const remainingCount = sec.entries.length - visibleEntries.length;
                const previewText = sec.entries[0]
                  ? stripInlineMarkdown(sec.entries[0].title || sec.entries[0].desc)
                  : "";

                return (
                  <section
                    key={sec.id}
                    className={cn("changelog-card", isOpenSec ? "is-open" : "")}
                  >
                    <button
                      type="button"
                      onClick={() => toggleVersion(sec.id)}
                      aria-expanded={isOpenSec}
                      className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-surface-2/50 cursor-pointer"
                    >
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="shrink-0 text-[15px] font-bold tracking-tight text-text-main tabular-nums">
                          {sec.displayVersion}
                        </span>
                        {isLatest && (
                          <span className="inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[10.5px] font-semibold leading-4 ui-tone-success">
                            {translate("Latest")}
                          </span>
                        )}
                        {isCurrent && (
                          <span className="inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[10.5px] font-semibold leading-4 ui-tone-info">
                            {translate("Current")}
                          </span>
                        )}
                        {!isOpenSec && previewText && (
                          <span className="hidden sm:inline min-w-0 truncate text-xs text-text-muted">
                            {previewText}
                          </span>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-2.5 text-xs text-text-muted tabular-nums">
                        <span className="hidden sm:inline-flex items-center rounded-full border border-border-subtle bg-surface-2/70 px-2 py-0.5 text-[11px] font-medium text-text-muted">
                          {translate("{count} items").replace(
                            "{count}",
                            String(sec.entries.length)
                          )}
                        </span>
                        {sec.date && <span>{sec.date}</span>}
                        <span
                          className={cn(
                            "material-symbols-outlined text-[18px] text-text-muted transition-transform duration-150",
                            isOpenSec ? "rotate-180" : ""
                          )}
                        >
                          expand_more
                        </span>
                      </div>
                    </button>

                    {isOpenSec && (
                      <div className="border-t border-border-subtle px-4 py-3">
                        {sec.notes.length > 0 && (
                          <div className="mb-3 space-y-1 text-[13px] leading-relaxed text-text-main/90">
                            {sec.notes.map((note, nIdx) => (
                              <p key={nIdx}>
                                <InlineMarkdown text={note} />
                              </p>
                            ))}
                          </div>
                        )}
                        <ul className="space-y-2.5">
                          {visibleEntries.map((entry) => (
                            <EntryRow
                              key={entry.id}
                              entry={entry}
                              expanded={expandedEntries.has(entry.id)}
                              onToggleExpand={() => toggleEntry(entry.id)}
                            />
                          ))}
                        </ul>
                        {hasMore && (
                          <button
                            type="button"
                            onClick={() => showAllEntriesFor(sec.id)}
                            className="mt-3 flex w-full items-center justify-center gap-1 rounded-xl border border-border-subtle bg-surface-2/60 px-3 py-2 text-xs font-semibold text-text-main hover:bg-surface-2 transition-colors cursor-pointer"
                          >
                            {translate("Show remaining ({count})").replace(
                              "{count}",
                              String(remainingCount)
                            )}
                            <span className="material-symbols-outlined text-[15px]">
                              expand_more
                            </span>
                          </button>
                        )}
                      </div>
                    )}
                  </section>
                );
              })}
            </div>
          )}

          {!loading && !error && !showingFull && parsed.sections.length === 0 && fallbackHtml && (
            <div
              className="changelog-body text-text-main"
              onClick={handleBodyClick}
              dangerouslySetInnerHTML={{ __html: fallbackHtml }}
            />
          )}

          {!loading && !error && !showingFull && !markdown && !fallbackHtml && (
            <p className="py-12 text-center text-sm text-text-muted">
              {translate("No changelog entries available.")}
            </p>
          )}

          {!fullLoading && !fullError && fullHtml && (
            <div
              className="changelog-body text-text-main"
              dangerouslySetInnerHTML={{ __html: fullHtml }}
            />
          )}
        </div>

        {/* Sticky Footer */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border-subtle px-4 py-3 sm:px-5">
          <div className="flex items-center gap-2">
            {!showingFull && parsed.sections.length > 1 && !loading && !error && (
              <Button variant="ghost" size="sm" onClick={toggleAllVersions}>
                {allExpanded ? translate("Collapse all") : translate("Expand all")}
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            {!showingFull && (
              <Button variant="secondary" size="sm" onClick={openFullChangelog}>
                {translate("Full CHANGELOG.md")}
              </Button>
            )}
            <Button variant="primary" size="sm" onClick={handleClose}>
              {translate("Close")}
            </Button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}

ChangelogModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
};
