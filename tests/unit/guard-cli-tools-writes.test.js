/**
 * dashboardGuard: writes under /api/cli-tools/* are local-only (2026-12-28).
 *
 * Those routes reconfigure coding CLIs ON THE HOST — ~/.claude/settings.json
 * with a caller-chosen `env`, ~/.codex/…, and so on. Only two of them sat in
 * LOCAL_ONLY_PATHS; the rest were reachable by any remote dashboard session,
 * and by any LAN client of a requireLogin=false instance. This suite pins the
 * method-aware gate added next to the path-based one: reads stay remote
 * (status pages need them), writes do not, and cowork-mcp-tools — a fetch,
 * not a host write — is untouched.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  nextResponse: Symbol("next"),
  jsonResponse: vi.fn((body, init) => ({ status: init?.status || 200, body })),
  getSettings: vi.fn(),
  validateApiKey: vi.fn(),
  getConsistentMachineId: vi.fn(),
  verifyDashboardAuthToken: vi.fn(),
}));

vi.mock("next/server", () => ({
  NextResponse: {
    next: vi.fn(() => mocks.nextResponse),
    json: mocks.jsonResponse,
    redirect: vi.fn((url) => ({ status: 307, url })),
  },
}));
vi.mock("@/lib/localDb", () => ({ getSettings: mocks.getSettings, validateApiKey: mocks.validateApiKey }));
vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: mocks.getConsistentMachineId }));
vi.mock("@/lib/auth/dashboardSession", () => ({
  verifyDashboardAuthToken: mocks.verifyDashboardAuthToken,
  isDashboardAuthConfigured: () => true,
}));

const { proxy } = await import("../../src/dashboardGuard.js");

const PEER = "peer-token-fixture";
const CLI = "cli-token-fixture";
const REMOTE = "10.0.0.5";
const LOCAL = "127.0.0.1";

function req(pathname, { ip = LOCAL, method = "POST", session = false, cli = false } = {}) {
  const headers = { "x-10r-peer-token": PEER, "x-10r-real-ip": ip, host: "localhost:20128" };
  if (cli) headers["x-10r-cli-token"] = CLI;
  return {
    nextUrl: { pathname, searchParams: new URL(`http://x${pathname}`).searchParams },
    headers: new Headers(headers),
    cookies: { get: (name) => (session && name === "auth_token" ? { value: "jwt" } : undefined) },
    url: `http://localhost${pathname}`,
    method,
  };
}

describe("guard: /api/cli-tools/* writes are local-only", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TENROUTER_PEER_TOKEN = PEER;
    mocks.getSettings.mockResolvedValue({ requireLogin: true });
    mocks.validateApiKey.mockResolvedValue(false);
    mocks.getConsistentMachineId.mockResolvedValue(CLI);
    mocks.verifyDashboardAuthToken.mockResolvedValue(false);
  });

  it("a remote dashboard session may read but not write", async () => {
    mocks.verifyDashboardAuthToken.mockResolvedValue(true);
    expect(await proxy(req("/api/cli-tools/claude-settings", { ip: REMOTE, session: true, method: "GET" }))).toBe(mocks.nextResponse);
    const refused = await proxy(req("/api/cli-tools/claude-settings", { ip: REMOTE, session: true }));
    expect(refused.status).toBe(403);
  });

  it("covers every non-GET verb on the prefix", async () => {
    mocks.verifyDashboardAuthToken.mockResolvedValue(true);
    for (const [method, pathname] of [
      ["DELETE", "/api/cli-tools/opencode-settings"],
      ["PUT", "/api/cli-tools/antigravity-mitm/alias"],
      ["PATCH", "/api/cli-tools/opencode-settings"],
      ["POST", "/api/cli-tools/codex-profiles"],
    ]) {
      expect((await proxy(req(pathname, { ip: REMOTE, session: true, method }))).status, `${method} ${pathname}`).toBe(403);
    }
  });

  it("requireLogin=false does not open the writes to the LAN", async () => {
    mocks.getSettings.mockResolvedValue({ requireLogin: false });
    expect((await proxy(req("/api/cli-tools/claude-settings", { ip: REMOTE }))).status).toBe(403);
    // …while the read side keeps working for a passwordless LAN dashboard.
    expect(await proxy(req("/api/cli-tools/claude-settings", { ip: REMOTE, method: "GET" }))).toBe(mocks.nextResponse);
  });

  it("the machine itself keeps writing: local session, local passwordless, or the real CLI token from anywhere", async () => {
    mocks.verifyDashboardAuthToken.mockResolvedValue(true);
    expect(await proxy(req("/api/cli-tools/claude-settings", { session: true }))).toBe(mocks.nextResponse);

    mocks.verifyDashboardAuthToken.mockResolvedValue(false);
    mocks.getSettings.mockResolvedValue({ requireLogin: false });
    expect(await proxy(req("/api/cli-tools/claude-settings"))).toBe(mocks.nextResponse);

    mocks.getSettings.mockResolvedValue({ requireLogin: true });
    expect(await proxy(req("/api/cli-tools/claude-settings", { ip: REMOTE, cli: true }))).toBe(mocks.nextResponse);
  });

  it("a forged CLI token does not unlock the writes", async () => {
    mocks.verifyDashboardAuthToken.mockResolvedValue(true);
    const forged = req("/api/cli-tools/claude-settings", { ip: REMOTE });
    forged.headers.set("x-10r-cli-token", "x");
    expect((await proxy(forged)).status).toBe(403);
  });

  it("cowork-mcp-tools (a fetch, not a host write) is not covered by the gate", async () => {
    mocks.verifyDashboardAuthToken.mockResolvedValue(true);
    expect(await proxy(req("/api/cli-tools/cowork-mcp-tools", { ip: REMOTE, session: true }))).toBe(mocks.nextResponse);
  });
});
