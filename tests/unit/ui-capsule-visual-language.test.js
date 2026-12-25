/**
 * Visual language guard: the "capsule" surface style.
 *
 * The dashboard was restyled to the floating-panel language — a large-radius
 * sidebar floating on a soft canvas, white cards with generous radius and a
 * soft shadow, pill-shaped nav rows. None of that changes behaviour, so there
 * is nothing for a behavioural test to catch: the page keeps working whether
 * the radius is 14px or 22px, and the selection highlight still works whether
 * it is a tinted square or a pill.
 *
 * These are therefore source guards. They pin the parts that a later edit
 * silently undoes — the radius/shadow tokens, the canvas wash, the floating
 * sidebar inset, and the pill nav row — because the failure mode is a slow
 * visual drift that no other test would ever report.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const abs = (rel) => fileURLToPath(new URL(`../../${rel}`, import.meta.url));
const read = (rel) => readFileSync(abs(rel), "utf8");

const GLOBALS = "src/app/globals.css";
const SIDEBAR = "src/shared/components/Sidebar.js";
const CARD = "src/shared/components/Card.js";
const LAYOUT = "src/shared/components/layouts/DashboardLayout.js";
const TOOL_CARD = "src/app/(dashboard)/dashboard/cli-tools/components/ToolSummaryCard.js";
const MITM_CARD = "src/app/(dashboard)/dashboard/cli-tools/components/MitmLinkCard.js";
const EXPERIMENTAL = "src/app/(dashboard)/dashboard/experimental/ExperimentalClient.js";

describe("capsule visual language", () => {
  it("defines the shared radius / shadow / canvas tokens", () => {
    const css = read(GLOBALS);
    // The three radius steps: panel (floating sidebar), card, pill (chips).
    expect(css).toMatch(/--radius-panel:\s*24px/);
    expect(css).toMatch(/--radius-card:\s*20px/);
    expect(css).toMatch(/--radius-pill:\s*14px/);
    // Cards need a shadow that lifts them off the canvas; the sidebar needs a
    // longer one that reads as "floating above" rather than "raised button".
    expect(css).toMatch(/--shadow-card:/);
    expect(css).toMatch(/--shadow-float:/);
    // The canvas is a separate colour from --color-bg so panels can sit on
    // their own tint without repainting every inset surface in the app.
    expect(css).toMatch(/--color-canvas:/);
    // Both are registered in @theme inline so Tailwind can emit utilities for
    // them; without the registration the token exists but no class resolves.
    const theme = css.slice(css.indexOf("@theme inline"));
    expect(theme).toMatch(/--radius-panel:/);
    expect(theme).toMatch(/--radius-card:/);
    expect(theme).toMatch(/--shadow-card:/);
    expect(theme).toMatch(/--shadow-float:/);
    expect(theme).toMatch(/--color-canvas:/);
  });

  it("keeps the canvas wash light and dark-mode aware", () => {
    const css = read(GLOBALS);
    expect(css).toMatch(/\.canvas-base\s*\{/);
    // Both modes need their own wash, otherwise the dark canvas shows the
    // light-mode tint and the whole page goes muddy.
    expect(css).toMatch(/\.dark \.canvas-base\s*\{/);
    // Brutal and Glass opt out: brutal has its own paper grid, and Glass draws
    // its colour blobs on the body, which an opaque canvas would cover.
    expect(css).toMatch(/\.brutal \.canvas-base/);
    expect(css).toMatch(/\.theme-glass-light \.canvas-base/);
    expect(css).toMatch(/\.theme-glass-dark \.canvas-base/);
  });

  it("floats the sidebar as a rounded panel instead of a full-bleed column", () => {
    const sidebar = read(SIDEBAR);
    // The panel geometry lives in globals.css (.sidebar-panel), driven by the
    // shared radius/shadow variables so the classic look can be restored.
    expect(sidebar).toMatch(/sidebar-panel/);
    expect(sidebar).not.toMatch(/border-r border-border-subtle/);
    // Fake macOS traffic lights would collide with the desktop shell's own
    // window controls, so the sidebar must not draw its own.
    expect(sidebar).not.toMatch(/FF5F56|FFBD2E|27C93F/);
  });

  it("marks the selected nav row with a pill, not a flat tint", () => {
    const sidebar = read(SIDEBAR);
    expect(sidebar).toMatch(/rounded-\[var\(--radius-nav\)\]/);
    // The active state is a raised surface pill, so it must not be the old
    // low-contrast primary tint.
    expect(sidebar).toMatch(/NAV_ROW_ACTIVE/);
    expect(sidebar).not.toMatch(/bg-primary\/10 text-primary/);
  });

  it("insets the sidebar from the canvas edge", () => {
    const layout = read(LAYOUT);
    // The inset on the sidebar column is what creates the floating gap.
    expect(layout).toMatch(/--sidebar-inset/);
    // The shell paints the canvas, not the plain page background.
    expect(layout).toMatch(/canvas-base/);
  });

  it("gives shared cards the capsule radius and shadow", () => {
    const card = read(CARD);
    expect(card).toMatch(/rounded-\[var\(--radius-card\)\]/);
    expect(card).toMatch(/shadow-\[var\(--shadow-card\)\]/);
    // The outer card must not keep the pre-restyle hard-coded 14px. (Card.Section
    // is an *inset* surface and legitimately stays a step smaller, so the
    // assertion is scoped to the outer card's own class list.)
    const outer = card.slice(card.indexOf("export default function Card"), card.indexOf("Card.Section"));
    expect(outer).not.toMatch(/rounded-\[14px\]/);
  });

  it("renders the CLI tool cards as standalone capsules with a badge", () => {
    const tool = read(TOOL_CARD);
    const mitm = read(MITM_CARD);
    for (const src of [tool, mitm]) {
      // Icon in its own rounded tile (geometry via the shared variables).
      expect(src).toMatch(/--tool-icon-radius/);
      expect(src).toMatch(/--tool-icon-bg/);
      // Title + pill badge.
      expect(src).toMatch(/rounded-full/);
      // Light chevron on the right marks the row as drill-down.
      expect(src).toMatch(/chevron_right/);
    }
  });

  it("keeps the experimental page on the shared card tokens", () => {
    const experimental = read(EXPERIMENTAL);
    const checkinCard = read("src/app/(dashboard)/dashboard/experimental/CheckinStatusCard.js");
    expect(experimental).toContain("<CheckinStatusCard");
    // Outer card uses shared <Card> (20px --radius-card); nested tiles use --radius-pill (14px).
    expect(checkinCard).toContain("<Card>");
    expect(checkinCard).toContain("rounded-[var(--radius-pill)]");
    expect(checkinCard).toContain('import { Button, Card, Toggle } from "@/shared/components";');
    // Container-query responsive grid scales up to 4 columns on desktop so
    // daily check-in tiles pack densely without orphan gaps.
    expect(checkinCard).toMatch(/@container/);
    expect(checkinCard).toMatch(/@min-\[(?:960|1020)px\]:grid-cols-4/);
  });
});

describe("capsule-style fallback", () => {
  const STORE = "src/store/capsuleStore.js";

  it("offers the fallback switch on the experimental page", () => {
    const experimental = read(EXPERIMENTAL);
    expect(experimental).toMatch(/useCapsuleStore/);
    expect(experimental).toMatch(/Capsule-style dashboard/);
    // The switch must be wired to the store, not to the server settings —
    // it is a per-browser display preference, so it must not PATCH /api/settings.
    expect(experimental).toMatch(/setCapsule\(!capsule\)/);
    expect(experimental).not.toMatch(/patch\(\s*\{[^}]*capsule/i);
  });

  it("persists the choice per browser and applies it as a root class", () => {
    const store = read(STORE);
    expect(store).toMatch(/persist\(/);
    expect(store).toMatch(/capsuleUi/);
    // One class on <html> flips the whole dashboard — no component re-render.
    expect(store).toMatch(/classList\.toggle\("capsule-off"/);
  });

  it("restores the classic values under html.capsule-off", () => {
    const css = read(GLOBALS);
    const classic = css.slice(css.indexOf("html.capsule-off {"));
    expect(classic.length).toBeGreaterThan(0);
    // Radius, nav geometry, canvas, sidebar inset and card shadow all revert.
    expect(classic).toMatch(/--radius-card:\s*14px/);
    expect(classic).toMatch(/--radius-nav:\s*8px/);
    expect(classic).toMatch(/--nav-px:\s*12px/);
    expect(classic).toMatch(/--sidebar-inset:\s*0px/);
    expect(classic).toMatch(/--color-canvas:\s*var\(--color-bg\)/);
    expect(classic).toMatch(/--shadow-card:\s*var\(--shadow-soft\)/);
    // The floating panel becomes a plain full-height column again. The rule
    // lives in the sidebar-panel block, so scan the whole file for it.
    expect(css).toMatch(/html\.capsule-off \.sidebar-panel/);
  });

  it("reads the choice before the first paint so the layout does not flash", () => {
    const layout = read("src/app/layout.js");
    expect(layout).toMatch(/capsuleUi/);
    expect(layout).toMatch(/capsule-off/);
  });

  it("ships the toggle label in both Chinese dictionaries", () => {
    for (const lang of ["zh-CN", "zh-TW"]) {
      const dict = JSON.parse(read(`public/i18n/literals/${lang}.json`));
      expect(dict["Capsule-style dashboard"], lang).toBeTruthy();
      expect(dict["Appearance"], lang).toBeTruthy();
    }
  });
});
