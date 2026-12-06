// gatewayRequests — the home page's "Today" bar must count THIS gateway's own
// traffic, matching the per-API-key digest card below it (keyed on apiKeyHash,
// which imported client-ledger rows never carry). totalRequests stays
// all-inclusive for the usage page's overview cards and daily-summary periods.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-gateway-requests-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
});

afterAll(() => {
  if (tempDir) { try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {} }
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

const liveRow = (n, extra = {}) => ({
  provider: "acme", model: "acme-1", connectionId: "conn-live",
  apiKey: `sk-gw-req-${n}`, endpoint: "/v1/chat/completions", status: "ok",
  timestamp: new Date().toISOString(),
  tokens: { prompt_tokens: 100, completion_tokens: 50 },
  usageKey: `gw-req-live-${n}`,
  ...extra,
});

const ledgerRow = (n, meta) => ({
  provider: "mirasim-antigravity", model: "gemini-4-hydrogen", connectionId: null,
  apiKey: null, endpoint: "mirasim://antigravity", status: "ok",
  timestamp: new Date().toISOString(),
  tokens: { prompt_tokens: 900, completion_tokens: 90 },
  usageKey: `gw-req-ledger-${n}`,
  meta,
});

describe("getUsageStats gatewayRequests (own-traffic subtotal)", () => {
  it("today/24h: excludes imported ledger rows, keeps live and gatewaySync rows; totalRequests stays all-inclusive", async () => {
    await db.saveRequestUsage(liveRow(1));
    await db.saveRequestUsage(liveRow(2));
    // mirasim client-ledger sync — the rows that made the two home cards disagree.
    await db.saveRequestUsage(ledgerRow(1, { imported: true, source: "mirasim" }));
    await db.saveRequestUsage(ledgerRow(2, { imported: true, source: "mirasim" }));
    // Native observation on a sibling gateway — a real gateway outcome, stays in.
    await db.saveRequestUsage(ledgerRow(3, { imported: true, gatewaySync: true, syncedFrom: "peer-nas" }));

    for (const period of ["today", "24h"]) {
      const stats = await db.getUsageStats(period);
      expect(stats.totalRequests, period).toBe(5);
      expect(stats.gatewayRequests, period).toBe(3);
      // The all-inclusive aggregates are untouched — tokens still add up.
      expect(stats.totalPromptTokens, period).toBe(2 * 100 + 3 * 900);
    }
  });

  it("no-key LOCAL traffic still counts as own traffic (only imports are excluded)", async () => {
    await db.saveRequestUsage(liveRow(3, { apiKey: null, usageKey: "gw-req-local-1" }));
    const stats = await db.getUsageStats("today");
    expect(stats.gatewayRequests).toBe(4);
    expect(stats.totalRequests).toBe(6);
  });

  it("daily-summary periods leave gatewayRequests at 0 (bar only reads today/24h)", async () => {
    const stats = await db.getUsageStats("7d");
    expect(stats.gatewayRequests).toBe(0);
    expect(stats.totalRequests).toBeGreaterThan(0);
  });
});

describe("home page wiring: Today bar and digest card share cadence and scope", () => {
  const abs = (rel) => fileURLToPath(new URL(`../../${rel}`, import.meta.url));
  const read = (rel) => readFileSync(abs(rel), "utf8");

  it("GatewayStatusBar reads gatewayRequests with a totalRequests fallback", () => {
    const bar = read("src/app/(dashboard)/dashboard/endpoint/components/GatewayStatusBar.js");
    expect(bar).toContain("today.gatewayRequests ?? today.totalRequests");
  });

  it("the endpoint page refreshes /api/keys on the bar's 60s cadence and on visibility return", () => {
    const page = read("src/app/(dashboard)/dashboard/endpoint/EndpointPageClient.js");
    expect(page).toMatch(/setInterval\(\(\) => \{ if \(!document\.hidden\) refreshDigest\(\); \}, 60000\)/);
    expect(page).toContain('document.addEventListener("visibilitychange", onVisible)');
    expect(page).toContain("if (Array.isArray(data.keys)) setKeys(data.keys)");
  });
});