// 云端备份路由鉴权单测：CLI token 必须按值比对；虚拟代理 Key（Bearer sk-…）不得放行。
import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  sessionValid: false,
  passwordValid: false,
  settings: { requireLogin: true },
  cookieValue: "",
}));

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({ get: () => (mocks.cookieValue ? { value: mocks.cookieValue } : null) })),
}));
vi.mock("@/lib/auth/dashboardSession", () => ({
  getDashboardAuthSession: vi.fn(async (token) => Boolean(token && mocks.sessionValid)),
  verifyDashboardPassword: vi.fn(async (password) => Boolean(password && mocks.passwordValid && password === "right-password")),
}));
vi.mock("@/lib/localDb", () => ({
  getSettings: vi.fn(async () => mocks.settings),
}));
vi.mock("@/shared/utils/machineId", () => ({
  getConsistentMachineId: vi.fn(async (salt) => (salt === "9r-cli-auth" ? "expected-cli-token" : "other")),
}));

const { isCloudBackupAuthorized } = await import("@/lib/cloudBackup/routeAuth");

function request(headers = {}) {
  return new Request("http://localhost/api/cloud-backup", { headers });
}

beforeEach(() => {
  mocks.sessionValid = false;
  mocks.passwordValid = false;
  mocks.settings = { requireLogin: true };
  mocks.cookieValue = "";
});

describe("cloud backup route auth", () => {
  it("requires a valid CLI token value, not just header presence", async () => {
    expect(await isCloudBackupAuthorized(request({ "x-10r-cli-token": "expected-cli-token" }))).toBe(true);
    expect(await isCloudBackupAuthorized(request({ "x-10r-cli-token": "x" }))).toBe(false);
    expect(await isCloudBackupAuthorized(request({ "x-9r-cli-token": "x" }))).toBe(false);
  });

  it("does not allow virtual proxy keys (Bearer sk-…) to call cloud backup APIs", async () => {
    expect(await isCloudBackupAuthorized(request({ Authorization: "Bearer sk-valid-inference-key" }))).toBe(false);
  });

  it("allows dashboard session, dashboard password and requireLogin=false", async () => {
    mocks.cookieValue = "auth-token";
    mocks.sessionValid = true;
    expect(await isCloudBackupAuthorized(request())).toBe(true);

    mocks.sessionValid = false;
    mocks.passwordValid = true;
    expect(await isCloudBackupAuthorized(request({ "x-10r-password": "right-password" }))).toBe(true);
    expect(await isCloudBackupAuthorized(request({ "x-10r-password": "wrong-password" }))).toBe(false);

    mocks.passwordValid = false;
    mocks.settings = { requireLogin: false };
    expect(await isCloudBackupAuthorized(request())).toBe(true);
  });
});
