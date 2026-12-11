// 2026-12-11 (user口径 #1785): the "active model families" card on the
// Endpoint & Key page counts a ROLLING 24-hour window (now-24h ~ now), not
// the calendar day — the card used to empty out and refill at local midnight.
//
// Two invariants are pinned here:
//  1. the window: the digest query uses a now-24h cutoff, while the per-key
//     daily quota sum keeps the local-midnight boundary (it meters the same
//     window the enforcement in src/sse/services/auth.js meters);
//  2. the Sidebar's CreditDaddy entry: it opens an explainer modal instead of
//     navigating away, and the jump to the download is on demand.
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

describe("active model families digest window", () => {
  const repo = read("src/app/api/keys/route.js");
  const usageRepo = read("src/lib/db/repos/usageRepo.js");

  it("computes a rolling 24h cutoff for the digest and a midnight cutoff for the quota", () => {
    expect(repo).toContain("const since = localStartOfDayIso();");
    expect(repo).toContain("const digestSince = localRolling24hIso();");
    // The digest rides the rolling window …
    expect(repo).toContain("getAllApiKeyEndpointDigests(digestSince)");
    // … the quota sum keeps the local-midnight boundary (same boundary the
    // daily-limit enforcement meters — changing it would make the dashboard
    // count a different window than the quota actually allows).
    expect(repo).toContain("sumAllApiKeyTokensSince(since)");
  });

  it("the rolling cutoff is now-24h, not a day boundary", () => {
    expect(usageRepo).toContain("export function localRolling24hIso(hours = 24)");
    expect(usageRepo).toMatch(
      /export function localRolling24hIso\(hours = 24\) \{\s*return new Date\(Date\.now\(\) - hours \* 60 \* 60 \* 1000\)\.toISOString\(\);/,
    );
    // It must NOT reuse the local-midnight helper — that is the whole point.
    expect(usageRepo).not.toMatch(/export function localRolling24hIso[\s\S]{0,200}setHours\(/);
  });

  it("exports the helper through the db barrel and the localDb shim", () => {
    expect(read("src/lib/db/index.js")).toContain("localRolling24hIso");
    expect(read("src/lib/localDb.js")).toContain("localRolling24hIso");
    expect(read("src/app/api/keys/route.js")).toContain("localRolling24hIso");
  });

  it("the card label says 24h, not today", () => {
    const page = read("src/app/(dashboard)/dashboard/endpoint/EndpointPageClient.js");
    expect(page).toContain('translate("Active model families (24h)")');
    expect(page).not.toContain('translate("Active model families today")');
  });
});

describe("Sidebar CreditDaddy entry", () => {
  const sidebar = read("src/shared/components/Sidebar.js");

  it("opens an explainer modal instead of navigating away", () => {
    expect(sidebar).toContain("setShowCreditDaddy(true)");
    expect(sidebar).toContain("<Modal");
    expect(sidebar).toContain('isOpen={showCreditDaddy}');
    // The row is a button, not an anchor — no direct jump on click.
    expect(sidebar).toMatch(/<button[\s\S]{0,400}setShowCreditDaddy\(true\)/);
  });

  it("offers the jump on demand, pointing at the CreditDaddy releases", () => {
    expect(sidebar).toContain("https://github.com/techysy/CreditDaddy/releases/latest");
    expect(sidebar).toContain('translate("About CreditDaddy")');
    expect(sidebar).toContain('translate("Open CreditDaddy")');
    expect(sidebar).toContain(
      'translate("CreditDaddy is a companion app for AI coding accounts: multi-account management and daily credit claiming.")',
    );
  });

  it("registers the modal strings in the Chinese dictionaries", () => {
    for (const file of ["zh-CN", "zh-TW"]) {
      const table = JSON.parse(read(`public/i18n/literals/${file}.json`));
      expect(table["CreditDaddy"], file).toBeTruthy();
      expect(table["About CreditDaddy"], file).toBeTruthy();
      expect(table["Open CreditDaddy"], file).toBeTruthy();
      expect(table["Active model families (24h)"], file).toBeTruthy();
      expect(table["Active model families (24h)"], file).not.toBe("Active model families (24h)");
    }
  });
});
