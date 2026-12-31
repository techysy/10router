import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  tokenizeInline,
  stripInlineMarkdown,
  classifyCategory,
  parseEntry,
  parseChangelogMarkdown,
} from "@/shared/utils/changelogParser";

const rootDir = resolve(__dirname, "../..");
const LOCALES = ["zh-CN", "en", "zh-TW"];
const readChangelog = (locale) =>
  readFileSync(resolve(rootDir, "public/i18n/changelog", `${locale}.md`), "utf8");

describe("changelog inline tokenizer", () => {
  it("parses code, bold, nested code in bold, and safe https links", () => {
    const tokens = tokenizeInline(
      "Use `GET /v1/models` with **header `X-Test`** and see [docs](https://example.com/a)."
    );
    expect(tokens).toEqual([
      { type: "text", value: "Use " },
      { type: "code", value: "GET /v1/models" },
      { type: "text", value: " with " },
      {
        type: "bold",
        parts: [
          { type: "text", value: "header " },
          { type: "code", value: "X-Test" },
        ],
      },
      { type: "text", value: " and see " },
      { type: "link", label: "docs", href: "https://example.com/a" },
      { type: "text", value: "." },
    ]);
  });

  it("blocks unsafe link schemes and preserves raw HTML as literal text", () => {
    const tokens = tokenizeInline(
      "[bad](javascript:alert(1)) [data](data:text/html,hi) <img src=x onerror=alert(1)>"
    );
    expect(tokens.every((t) => t.type === "text")).toBe(true);
    expect(tokens.map((t) => t.value).join("")).toBe(
      "[bad](javascript:alert(1)) [data](data:text/html,hi) <img src=x onerror=alert(1)>"
    );
  });

  it("keeps unclosed backticks and masked strings intact", () => {
    const tokens = tokenizeInline("Account 380***392 with unclosed `token");
    expect(tokens).toEqual([
      { type: "text", value: "Account 380***392 with unclosed `token" },
    ]);
  });

  it("strips inline markdown for plain collapsed previews", () => {
    expect(stripInlineMarkdown("**Combo `fallback`** see [CHANGELOG](https://example.com)")).toBe(
      "Combo fallback see CHANGELOG"
    );
  });
});

describe("changelog entry & category parsing", () => {
  it("extracts bold title, trailing issue refs, credit, and body", () => {
    const e1 = parseEntry("**供应商账户剩余积分徽章与小浣熊积分去重（#263）**：修复重复累加问题。");
    expect(e1.title).toBe("供应商账户剩余积分徽章与小浣熊积分去重");
    expect(e1.refs).toEqual(["#263"]);
    expect(e1.credit).toBe("");
    expect(e1.desc).toBe("修复重复累加问题。");
    expect(e1.isLong).toBe(false);

    const e2 = parseEntry(
      "**商汤小浣熊支持 live 模型目录发现（#226，感谢 @sansenjian）**：支持拉取 `model_catalog`。"
    );
    expect(e2.title).toBe("商汤小浣熊支持 live 模型目录发现");
    expect(e2.refs).toEqual(["#226"]);
    expect(e2.credit).toBe("感谢 @sansenjian");
    expect(e2.desc).toBe("支持拉取 `model_catalog`。");
  });

  it("handles inline code inside bold titles and unbolded bullets", () => {
    const withCode = parseEntry(
      "**Combo `fallback` strategy preserves order (#261)**: Exempts `fallback` from rotation."
    );
    expect(withCode.title).toBe("Combo `fallback` strategy preserves order");
    expect(withCode.refs).toEqual(["#261"]);
    expect(withCode.desc).toBe("Exempts `fallback` from rotation.");

    const plain = parseEntry("首页卡片收紧为紧凑风格，请求量中文化。");
    expect(plain.title).toBe("");
    expect(plain.desc).toBe("首页卡片收紧为紧凑风格，请求量中文化。");
  });

  it("marks long bodies and nested sub-items as expandable", () => {
    const longText = "说明".repeat(90);
    expect(parseEntry(`**标题**：${longText}`).isLong).toBe(true);
    expect(parseEntry("**标题**：短说明", ["子项 1"]).isLong).toBe(true);
  });

  it("classifies categories across zh-CN, zh-TW, and en", () => {
    expect(classifyCategory("⚠️ 变更").tone).toBe("warning");
    expect(classifyCategory("⚠️ Changed").tone).toBe("warning");
    expect(classifyCategory("✨ 新增").tone).toBe("success");
    expect(classifyCategory("✨ New").tone).toBe("success");
    expect(classifyCategory("🐛 修复").tone).toBe("info");
    expect(classifyCategory("🐛 修復").tone).toBe("info");
    expect(classifyCategory("🐛 Fixed").tone).toBe("info");
    expect(classifyCategory("🎨 界面").tone).toBe("primary");
    expect(classifyCategory("🎨 UI").tone).toBe("primary");
    expect(classifyCategory("🔒 安全加固").tone).toBe("danger");
    expect(classifyCategory("🔒 Security").tone).toBe("danger");
    expect(classifyCategory("🧹 Catalog recalibration").label).toBe("Catalog");
  });
});

describe("parseChangelogMarkdown against real changelog files", () => {
  it("parses every version section across all 3 locales cleanly", () => {
    const counts = {};
    for (const locale of LOCALES) {
      const md = readChangelog(locale);
      const expectedSections = (md.match(/^##\s+/gm) || []).length;
      const doc = parseChangelogMarkdown(md);

      expect(doc.totalVersions, locale).toBe(expectedSections);
      expect(doc.totalEntries, locale).toBeGreaterThan(150);
      const latestRelease = doc.sections.find((s) => s.version);
      expect(latestRelease, locale).toBeTruthy();
      expect(latestRelease.displayVersion, locale).toMatch(/^v\d+\.\d+\.\d+/);
      expect(latestRelease.date, locale).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      counts[locale] = doc.totalVersions;

      // Every section has at least one entry or note.
      for (const sec of doc.sections) {
        expect(sec.entries.length + sec.notes.length, `${locale} ${sec.displayVersion}`).toBeGreaterThan(0);
      }
    }
    expect(counts["en"]).toBe(counts["zh-CN"]);
    expect(counts["zh-TW"]).toBe(counts["zh-CN"]);
  });

  it("handles CRLF line endings, nested sub-bullets, and numbered lists", () => {
    const sample = [
      "# 更新日志",
      "",
      "简介行",
      "",
      "## v1.0.0（2026-09-01）",
      "",
      "### ⚠️ 变更",
      "",
      "- **第一条**：主说明",
      "  - 子项 A",
      "  - 子项 B",
      "1. **编号项**：迁移说明",
      "",
    ].join("\r\n");

    const doc = parseChangelogMarkdown(sample);
    expect(doc.intro).toEqual(["简介行"]);
    expect(doc.sections).toHaveLength(1);
    expect(doc.sections[0].entries).toHaveLength(2);
    expect(doc.sections[0].entries[0].subItems).toEqual(["子项 A", "子项 B"]);
    expect(doc.sections[0].entries[0].isLong).toBe(true);
    expect(doc.sections[0].entries[1].title).toBe("编号项");
    expect(doc.sections[0].entries[1].desc).toBe("迁移说明");
  });
});
