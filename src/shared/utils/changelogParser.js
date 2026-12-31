// Structured parser & safe inline markdown tokenizer for user-facing
// changelog files (`public/i18n/changelog/{zh-CN,en,zh-TW}.md`).
// Zero DOM access and zero HTML string assembly: callers render the returned
// token / entry objects as React elements so raw HTML or `javascript:` URLs
// can never execute.

const SAFE_URL_RE = /^https?:\/\/[^\s)]+$/i;

// Split text into safe inline tokens: inline `code`, [label](https://...),
// and **bold** (which may contain nested `code`). Unclosed delimiters and
// masked runs like `380***392` remain literal text.
export function tokenizeInline(raw) {
  const s = raw === null || raw === undefined ? "" : String(raw);
  if (!s) return [];

  const re = /(`[^`\n]+`)|(\[[^\]\n]+\]\(([^)\s]+)\))|(\*\*(?=\S)(?:(?!\*\*).)*?\S\*\*|\*\*[^*\s]\*\*)/g;
  const tokens = [];
  let last = 0;
  let m;

  while ((m = re.exec(s)) !== null) {
    if (m.index > last) {
      tokens.push({ type: "text", value: s.slice(last, m.index) });
    }
    if (m[1]) {
      tokens.push({ type: "code", value: m[1].slice(1, -1) });
    } else if (m[2]) {
      const url = m[3];
      const linkMatch = /^\[([^\]\n]+)\]\(/.exec(m[2]);
      if (linkMatch && SAFE_URL_RE.test(url)) {
        tokens.push({ type: "link", label: linkMatch[1], href: url });
      } else {
        // Unsafe scheme (javascript:, data:, etc.) or malformed link -> literal text.
        tokens.push({ type: "text", value: m[2] });
      }
    } else if (m[4]) {
      const inner = m[4].slice(2, -2);
      const parts = [];
      for (const part of inner.split(/(`[^`\n]+`)/g)) {
        if (!part) continue;
        if (part.length >= 2 && part[0] === "`" && part[part.length - 1] === "`") {
          parts.push({ type: "code", value: part.slice(1, -1) });
        } else {
          parts.push({ type: "text", value: part });
        }
      }
      tokens.push({ type: "bold", parts });
    }
    last = re.lastIndex;
  }

  if (last < s.length) {
    tokens.push({ type: "text", value: s.slice(last) });
  }
  return tokens;
}

export function stripInlineMarkdown(raw) {
  return String(raw || "")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, "$1")
    .replace(/\*\*/g, "")
    .trim();
}

// Strip leading emoji / variation selectors from headings like `### ✨ 新增`.
function stripLeadingEmoji(text) {
  return String(text || "")
    .replace(/^(?:[\p{Extended_Pictographic}\uFE0F\u200D\u20E3\u2600-\u27BF]+)\s*/u, "")
    .trim();
}

export function classifyCategory(rawHeading) {
  const cleaned = stripLeadingEmoji(rawHeading);
  const key = cleaned.toLowerCase();

  if (/安全|security/.test(key)) {
    return { label: cleaned || "Security", tone: "danger", icon: "shield" };
  }
  if (/升级注意|升級注意|变更|變更|changed|notes?/.test(key)) {
    return { label: cleaned || "Changed", tone: "warning", icon: "warning" };
  }
  if (/新增|\bnew\b|added/.test(key)) {
    return { label: cleaned || "New", tone: "success", icon: "auto_awesome" };
  }
  if (/优化与修复|最佳化與修復|improvements?\s*&\s*fixes?/.test(key)) {
    return { label: /improvements/i.test(cleaned) ? "Improved" : cleaned, tone: "neutral", icon: "build" };
  }
  if (/修复|修復|修正|fixed|fixes|bug/.test(key)) {
    return { label: cleaned || "Fixed", tone: "info", icon: "bug_report" };
  }
  if (/界面|介面|\bui\b/.test(key)) {
    return { label: cleaned || "UI", tone: "primary", icon: "palette" };
  }
  if (/改进|改進|improv/.test(key)) {
    return { label: cleaned || "Improved", tone: "neutral", icon: "tune" };
  }
  if (/目录校准|目錄校準|catalog/.test(key)) {
    return { label: /catalog/i.test(cleaned) ? "Catalog" : cleaned, tone: "neutral", icon: "cleaning_services" };
  }
  if (/工程|engineering/.test(key)) {
    return { label: cleaned || "Engineering", tone: "neutral", icon: "settings" };
  }
  if (/额度|額度|quotas?/.test(key)) {
    return { label: cleaned || "Quotas", tone: "neutral", icon: "bar_chart" };
  }
  if (/许可证|許可證|license/.test(key)) {
    return { label: cleaned || "License", tone: "neutral", icon: "description" };
  }
  return { label: cleaned || "Other", tone: "neutral", icon: "more_horiz" };
}

// Parse trailing parenthetical refs like `（#263）` or `（#226，感谢 @sansenjian）`.
function extractTitleMeta(rawTitle) {
  let title = rawTitle.trim();
  const refs = [];
  let credit = "";

  const parenMatch = /\s*[（(]([^()（）]+)[）)]\s*$/.exec(title);
  if (parenMatch) {
    const inner = parenMatch[1].trim();
    const refMatches = inner.match(/(?:issue\s*)?#\d+/gi);
    if (refMatches && refMatches.length > 0) {
      for (const r of refMatches) {
        refs.push(r.replace(/\s+/g, " ").trim());
      }
      const leftover = inner
        .replace(/(?:issue\s*)?#\d+/gi, "")
        .replace(/^[\s,，、;；·]+|[\s,，、;；·]+$/g, "")
        .trim();
      if (leftover) credit = leftover;
      title = title.slice(0, parenMatch.index).trim();
    }
  }

  return { title, refs, credit };
}

export function parseEntry(raw, subItems = []) {
  const s = String(raw || "").trim();
  let rawTitle = "";
  let desc = "";

  // Match bold title followed by colon or em-dash, tolerating inline `code`
  // inside the bold span (e.g. `**Combo `fallback` strategy (#261)**: ...`).
  const boldMatch = /^\*\*((?:(?!\*\*).)+)\*\*\s*(?:[：:]\s*([\s\S]*)|[—–-]\s+([\s\S]*))?$/.exec(s);
  if (boldMatch) {
    rawTitle = boldMatch[1].trim();
    desc = (boldMatch[2] ?? boldMatch[3] ?? "").trim();
  } else {
    const colonMatch = /^([^：:\n]{2,56})[：:]\s+([\s\S]+)$/.exec(s);
    if (colonMatch && !/^https?$/i.test(colonMatch[1].trim())) {
      rawTitle = colonMatch[1].trim();
      desc = colonMatch[2].trim();
    } else {
      rawTitle = "";
      desc = s;
    }
  }

  const { title, refs, credit } = rawTitle
    ? extractTitleMeta(rawTitle)
    : { title: "", refs: [], credit: "" };

  const cleanedSubItems = Array.isArray(subItems)
    ? subItems.map((it) => String(it || "").trim()).filter(Boolean)
    : [];

  const plainDesc = stripInlineMarkdown(desc);
  const isLong = plainDesc.length > 150 || cleanedSubItems.length > 0;

  return {
    raw: s,
    title,
    desc,
    refs,
    credit,
    subItems: cleanedSubItems,
    isLong,
  };
}

function parseVersionHeader(headingText) {
  const clean = headingText.trim();
  const m = /^(v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\s*(?:[（(]\s*([^)）]+?)\s*[)）])?(.*)$/.exec(clean);
  if (!m) {
    return {
      version: "",
      displayVersion: clean,
      date: "",
      note: "",
    };
  }
  const rawVer = m[1];
  const version = rawVer.replace(/^v/i, "");
  const displayVersion = /^v/i.test(rawVer) ? rawVer : `v${rawVer}`;
  const date = (m[2] || "").trim();
  const note = (m[3] || "").replace(/^[\s—–-]+/, "").trim();
  return { version, displayVersion, date, note };
}

export function parseChangelogMarkdown(markdown) {
  if (!markdown || typeof markdown !== "string") {
    return { intro: [], sections: [], totalVersions: 0, totalEntries: 0 };
  }

  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const intro = [];
  const sections = [];

  let currentSection = null;
  let currentCategory = null;
  let lastEntryDraft = null;
  let entrySeq = 0;

  const commitEntry = () => {
    if (!lastEntryDraft || !currentSection) return;
    const entry = parseEntry(lastEntryDraft.raw, lastEntryDraft.subItems);
    const cat = lastEntryDraft.category || classifyCategory("Other");
    currentSection.entries.push({
      id: `${currentSection.id}-e${entrySeq++}`,
      category: cat,
      ...entry,
    });
    lastEntryDraft = null;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    if (/^#\s+/.test(rawLine) && !currentSection) {
      // Top-level `# 更新日志` heading is already shown in the modal header.
      continue;
    }

    if (/^##\s+/.test(rawLine)) {
      commitEntry();
      const headingText = rawLine.replace(/^##\s+/, "").trim();
      const meta = parseVersionHeader(headingText);
      const secId = `cl-v-${meta.version || sections.length}`;
      currentSection = {
        id: secId,
        ...meta,
        notes: [],
        entries: [],
      };
      sections.push(currentSection);
      currentCategory = null;
      continue;
    }

    if (!currentSection) {
      if (trimmed) intro.push(trimmed);
      continue;
    }

    if (/^###\s+/.test(rawLine)) {
      commitEntry();
      currentCategory = classifyCategory(rawLine.replace(/^###\s+/, "").trim());
      continue;
    }

    // Nested bullet (`  - ...` or `\t- ...`).
    if (/^(?:\s{2,}|\t+)(?:[-*]|\d+\.)\s+/.test(rawLine) && lastEntryDraft) {
      lastEntryDraft.subItems.push(rawLine.replace(/^\s+(?:[-*]|\d+\.)\s+/, "").trim());
      continue;
    }

    // Top-level bullet (`- ...`, `* ...`, `1. ...`).
    if (/^(?:[-*]|\d+\.)\s+/.test(rawLine)) {
      commitEntry();
      lastEntryDraft = {
        raw: rawLine.replace(/^(?:[-*]|\d+\.)\s+/, "").trim(),
        category: currentCategory || classifyCategory("Other"),
        subItems: [],
      };
      continue;
    }

    if (!trimmed) continue;

    if (lastEntryDraft) {
      lastEntryDraft.raw += ` ${trimmed}`;
    } else {
      currentSection.notes.push(trimmed);
    }
  }

  commitEntry();

  const totalEntries = sections.reduce((sum, s) => sum + s.entries.length, 0);
  return {
    intro,
    sections,
    totalVersions: sections.length,
    totalEntries,
  };
}
