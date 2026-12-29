/**
 * The announcements dialog used to render its cards in a two-column grid on
 * wide screens (`grid-cols-1 lg:grid-cols-2`). Each announcement is a
 * title + a multi-line body + a link, and a half-width column cut the body
 * into a narrow strip of text that wrapped mid-sentence; the date badge also
 * ended up squeezed against the title.
 *
 * These are source guards because the failure mode is invisible in CI: the
 * modal renders, every announcement is present, and only the layout is wrong.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const abs = (rel) => fileURLToPath(new URL(`../../${rel}`, import.meta.url));
const read = (rel) => readFileSync(abs(rel), "utf8");

const MODAL = "src/shared/components/AnnouncementsModal.js";

describe("announcements dialog renders one column", () => {
  it("does not split the cards into a two-column grid", () => {
    const src = read(MODAL);
    expect(src).not.toMatch(/lg:grid-cols-2/);
    expect(src).not.toMatch(/sm:grid-cols-2/);
    expect(src).not.toMatch(/md:grid-cols-2/);
    expect(src).not.toMatch(/xl:grid-cols-2/);
    // The container that holds the cards is still a grid — a single-column one.
    expect(src).toMatch(/grid[^"']*grid-cols-1/);
  });

  it("fills the dialog instead of leaving dead space on both sides", () => {
    const src = read(MODAL);
    // The cards are as wide as the dialog's own content area. A max-width cap
    // plus mx-auto here only produced empty margins inside a dialog that is
    // already width-limited by Modal's `size="full"` (max-w-4xl).
    const container = src.match(/<div className="([^"]*grid[^"]*)">/);
    expect(container).toBeTruthy();
    expect(container[1]).not.toMatch(/max-w-/);
    expect(container[1]).not.toMatch(/mx-auto/);
    expect(container[1]).toMatch(/\bw-full\b/);
  });

  it("drops the grid span that only existed for the two-column layout", () => {
    const src = read(MODAL);
    expect(src).not.toMatch(/lg:col-span-2/);
  });

  it("folds announcements beyond the first 5 behind a full-width secondary toggle", () => {
    const src = read(MODAL);
    expect(src).toMatch(/const\s+DEFAULT_VISIBLE_ITEMS\s*=\s*5;/);
    expect(src).toMatch(/const\s+MAX_DISPLAY_ITEMS\s*=\s*10;/);
    expect(src).toMatch(/variant="secondary"[\s\S]*?fullWidth/);
    expect(src).toMatch(/aria-expanded=\{expanded\}/);
    expect(src).toMatch(/Show more \(\{count\}\)/);
    expect(src).toMatch(/translate\("Collapse"\)/);
    // Keep opening the modal marking all loaded items as read, not just the first 5.
    expect(src).toMatch(/markSeen\(items\.map\(\(it\) => it\.id\)\)/);
  });

  it("uses theme semantic tokens instead of hardcoded Tailwind palettes", () => {
    const src = read(MODAL);
    expect(src).toMatch(/ui-tone-danger/);
    expect(src).toMatch(/ui-tone-warning/);
    expect(src).toMatch(/ui-tone-success/);
    expect(src).toMatch(/ui-tone-info/);
    expect(src).toMatch(/ui-alert-warning/);
    expect(src).not.toMatch(/(?:bg|text|border-l|ring)-(?:red|amber|emerald|blue|slate)-\d+/);
  });
});
