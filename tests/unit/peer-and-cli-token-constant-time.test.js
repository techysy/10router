// The peer-proof token and the CLI token gate local-only trust, so they are compared
// with crypto.timingSafeEqual rather than ===, which returns at the first differing byte.
import { describe, it, expect, vi, afterEach } from "vitest";
import crypto from "node:crypto";

vi.mock("next/server", () => ({
  NextResponse: { next: vi.fn(() => "next"), json: vi.fn((body, init) => ({ status: init?.status || 200, body })), redirect: vi.fn() },
}));
vi.mock("@/lib/localDb", () => ({ getSettings: vi.fn(async () => ({ requireLogin: true })), validateApiKey: vi.fn(async () => false) }));
vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: vi.fn(async () => "cli-token") }));
vi.mock("@/lib/auth/dashboardSession", () => ({
  verifyDashboardAuthToken: vi.fn(async () => false),
  isDashboardAuthConfigured: () => true,
}));

const { hasTrustedPeerHeaders } = await import("../../src/lib/auth/trustedPeer.js");

const requestWith = (headers) => ({ headers: new Headers(headers) });

describe("peer token compare", () => {
  afterEach(() => {
    delete process.env.TENROUTER_PEER_TOKEN;
    vi.restoreAllMocks();
  });

  it("goes through crypto.timingSafeEqual", () => {
    process.env.TENROUTER_PEER_TOKEN = "peer-token-fixture";
    const spy = vi.spyOn(crypto, "timingSafeEqual");
    expect(hasTrustedPeerHeaders(requestWith({ "x-10r-peer-token": "peer-token-fixture" }))).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("rejects wrong, shorter, longer and missing tokens without throwing", () => {
    process.env.TENROUTER_PEER_TOKEN = "peer-token-fixture";
    for (const bad of ["peer-token-fixturX", "peer", "peer-token-fixture-and-more", undefined]) {
      const headers = bad === undefined ? {} : { "x-10r-peer-token": bad };
      expect(hasTrustedPeerHeaders(requestWith(headers))).toBe(false);
    }
  });

  it("is off when no peer token is configured", () => {
    expect(hasTrustedPeerHeaders(requestWith({ "x-10r-peer-token": "" }))).toBe(false);
  });
});
