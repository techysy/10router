// Provider detail page: the long daily-grant strategy hint must be shown as a
// single-line summary with the full text on hover (2026-12-08 user feedback:
// the full paragraph crowded the connection list).
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

const src = readFileSync(
  new URL("../../src/app/(dashboard)/dashboard/providers/[id]/page.js", import.meta.url),
  "utf8",
);

describe("provider strategy hint collapses to one line", () => {
  it("renders the hint as a truncated summary with the full text in title", () => {
    const hint = src.indexOf('title={translate("Daily Grant First Hint")}');
    expect(hint, "hint element missing").toBeGreaterThan(-1);
    const block = src.slice(hint, hint + 400);
    expect(block).toMatch(/class(?:Name)?="[^"]*\btruncate\b/);
    expect(block).toMatch(/shortenHint\(translate\("Daily Grant First Hint"\),\s*\d+\)/);
  });

  it("shortenHint keeps short strings intact and truncates by code point", () => {
    const source = src.slice(src.indexOf("function shortenHint"), src.indexOf("const AUTO_PING_SETTINGS_KEYS"));
    const fn = new Function(`${source}; return shortenHint;`);
    const shorten = fn();
    expect(shorten("short text", 36)).toBe("short text");
    expect(shorten("abcdef", 3)).toBe("abc…");
    // emoji = surrogate pair; counting code points must never cut it in half.
    expect(shorten("😀😀😀😀", 2)).toBe("😀😀…");
  });
});
