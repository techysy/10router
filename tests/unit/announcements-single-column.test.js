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

  it("keeps the body text at a readable width instead of stretching it", () => {
    const src = read(MODAL);
    // A full-width single column would put one very long line of body text in
    // a wide dialog; the column is capped and centred instead.
    expect(src).toMatch(/mx-auto[^"']*max-w-/);
  });

  it("drops the grid span that only existed for the two-column layout", () => {
    const src = read(MODAL);
    expect(src).not.toMatch(/lg:col-span-2/);
  });
});
