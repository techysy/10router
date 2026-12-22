// Guards the dashboard toggle for the CodeBuddy 11128 redacted request-shape
// diagnostic (settings.debugCbRequestShape):
//   - settings API GET exposes the stored flag + debugCbRequestShapeEnv;
//   - settings PATCH persists the toggle (hot-switchable, no restart);
//   - settingsRepo DEFAULT_SETTINGS defaults it to false;
//   - chat.js wires chatSettings.debugCbRequestShape into handleChatCore;
//   - the Experimental page renders a toggle that PATCHes its own key;
//   - zh-CN / zh-TW dictionaries carry the new strings;
//   - env DEBUG_CB_REQUEST_SHAPE=1 stays a working alternative.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({ getSettings: mocks.getSettings, updateSettings: mocks.updateSettings }));
vi.mock("@/lib/network/outboundProxy", () => ({ applyOutboundProxyEnv: vi.fn() }));
vi.mock("open-sse/services/combo.js", () => ({ resetComboRotation: vi.fn() }));
vi.mock("open-sse/services/sessionAffinity.js", () => ({ accountSessions: { reset: vi.fn() } }));
vi.mock("@/lib/updateCheck", () => ({ isAutoUpdateCheckEnabled: vi.fn(() => true), syncUpdateCheckMarker: vi.fn() }));
vi.mock("@/lib/auth/dashboardSession", () => ({
  hasOwnDashboardCredential: vi.fn(() => true),
  setDashboardAuthCookie: vi.fn(),
}));
vi.mock("next/headers", () => ({ cookies: vi.fn(async () => ({})) }));

const { GET, PATCH } = await import("../../src/app/api/settings/route.js");

const abs = (rel) => fileURLToPath(new URL(`../../${rel}`, import.meta.url));
const read = (rel) => readFileSync(abs(rel), "utf8");
const literal = (lang) => JSON.parse(read(`public/i18n/literals/${lang}.json`));

const patch = (body) =>
  PATCH(new Request("http://localhost/api/settings", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }));

describe("settings API: debugCbRequestShape toggle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.DEBUG_CB_REQUEST_SHAPE;
    mocks.getSettings.mockResolvedValue({ debugCbRequestShape: false });
    mocks.updateSettings.mockImplementation(async (u) => ({ ...u }));
  });
  afterEach(() => {
    delete process.env.DEBUG_CB_REQUEST_SHAPE;
  });

  it("GET returns the stored flag and the env state", async () => {
    mocks.getSettings.mockResolvedValue({ debugCbRequestShape: true });
    const res = await GET();
    const data = await res.json();
    expect(data.debugCbRequestShape).toBe(true);
    expect(data.debugCbRequestShapeEnv).toBe(false);
  });

  it("GET reports debugCbRequestShapeEnv=true when the env var is set", async () => {
    process.env.DEBUG_CB_REQUEST_SHAPE = "1";
    const res = await GET();
    const data = await res.json();
    expect(data.debugCbRequestShapeEnv).toBe(true);
    expect(data.debugCbRequestShape).toBe(false);
  });

  it("PATCH persists the toggle (hot switch, no restart)", async () => {
    const res = await patch({ debugCbRequestShape: true });
    expect(res.status).toBe(200);
    expect(mocks.updateSettings).toHaveBeenCalledWith({ debugCbRequestShape: true });
    const data = await res.json();
    expect(data.debugCbRequestShape).toBe(true);
  });

  it("PATCH can turn it back off", async () => {
    await patch({ debugCbRequestShape: false });
    expect(mocks.updateSettings).toHaveBeenCalledWith({ debugCbRequestShape: false });
  });
});

describe("settingsRepo default + chat wiring + Experimental page + i18n", () => {
  it("DEFAULT_SETTINGS has debugCbRequestShape: false", async () => {
    const { mergeWithDefaults } = await import("../../src/lib/db/repos/settingsRepo.js");
    expect(mergeWithDefaults({}).debugCbRequestShape).toBe(false);
    expect(mergeWithDefaults({ debugCbRequestShape: true }).debugCbRequestShape).toBe(true);
    // existing installations without the key still get the default
    expect(mergeWithDefaults({ requireLogin: true }).debugCbRequestShape).toBe(false);
  });

  it("chat.js passes chatSettings.debugCbRequestShape into handleChatCore", () => {
    const src = read("src/sse/handlers/chat.js");
    expect(src).toContain("debugCbRequestShape: !!chatSettings.debugCbRequestShape");
  });

  it("chatCore accepts debugCbRequestShape and forwards it as settingsEnabled", () => {
    const src = read("open-sse/handlers/chatCore.js");
    expect(src).toContain("debugCbRequestShape = false");
    expect(src).toContain("settingsEnabled: debugCbRequestShape === true");
  });

  it("Experimental page renders a toggle that PATCHes debugCbRequestShape", () => {
    const src = read("src/app/(dashboard)/dashboard/experimental/ExperimentalClient.js");
    expect(src).toContain('translate("CodeBuddy 11128 request-shape log")');
    expect(src).toMatch(/\{\s*debugCbRequestShape:\s*!\(settings\.debugCbRequestShape === true\)\s*\}/);
    expect(src).toContain('translate("Diagnostics")');
  });

  it("zh-CN and zh-TW dictionaries carry the new strings", () => {
    const keys = [
      "Diagnostics",
      "CodeBuddy 11128 request-shape log",
      "When a CodeBuddy 11128 (unapproved channel) hits, log one redacted shape line — counts, field names and a structural hash; never message text, tool schemas, headers or credentials. Hot-switchable, no restart needed.",
      "Currently ON via environment variable DEBUG_CB_REQUEST_SHAPE — turning the toggle off here won't disable it until the env var is removed.",
      "Error toggling CodeBuddy 11128 request-shape log:",
    ];
    for (const lang of ["zh-CN", "zh-TW"]) {
      const dict = literal(lang);
      for (const k of keys) expect(dict[k], `${lang} ${k}`).toBeTruthy();
    }
  });
});
