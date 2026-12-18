import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  deriveTeleagentIdentity,
  isValidTeleagentDeviceId,
  isValidTeleagentInstallId,
  resolveTeleagentIdentity,
  sanitizeTeleagentAppVersion,
} from "@/sse/services/teleagentIdentity.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe("deriveTeleagentIdentity", () => {
  it("derives a stable 12-hex deviceId and v4 installId from the account key", () => {
    const first = deriveTeleagentIdentity("portal-user-123");
    const second = deriveTeleagentIdentity("portal-user-123");
    expect(first).toEqual(second);
    expect(first.deviceId).toMatch(/^[0-9a-f]{12}$/);
    expect(first.installId).toMatch(UUID_RE);
  });

  it("does not invent identity without an account key", () => {
    expect(deriveTeleagentIdentity("")).toEqual({ deviceId: "", installId: "" });
  });
});

describe("resolveTeleagentIdentity", () => {
  it("never replaces existing values on re-authorization", () => {
    const existing = {
      deviceId: "aaaaaaaaaaaa",
      installId: "11111111-2222-4333-8444-555555555555",
    };
    expect(resolveTeleagentIdentity({ existing, accountKey: "other-user" })).toEqual(existing);
  });

  it("uses client-provided values when the connection has none", () => {
    const client = {
      deviceId: "bbbbbbbbbbbb",
      installId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    };
    expect(resolveTeleagentIdentity({ client, accountKey: "x" })).toEqual(client);
  });

  it("fills only the missing half from the account-derived identity", () => {
    const existing = { deviceId: "cccccccccccc" };
    const resolved = resolveTeleagentIdentity({ existing, accountKey: "portal-user-123" });
    expect(resolved.deviceId).toBe("cccccccccccc");
    expect(resolved.installId).toMatch(UUID_RE);
  });
});

describe("validation", () => {
  it("accepts only well-formed device/install ids", () => {
    expect(isValidTeleagentDeviceId(crypto.randomBytes(6).toString("hex"))).toBe(true);
    expect(isValidTeleagentDeviceId("not-hex")).toBe(false);
    expect(isValidTeleagentInstallId("11111111-2222-4333-8444-555555555555")).toBe(true);
    expect(isValidTeleagentInstallId("11111111-2222-3333-8444-555555555555")).toBe(false);
  });

  it("sanitizes appVersion and falls back on injection-shaped values", () => {
    expect(sanitizeTeleagentAppVersion(" 3.0.2 ", "3.0.1")).toBe("3.0.2");
    expect(sanitizeTeleagentAppVersion("3.0", "3.0.1")).toBe("3.0");
    expect(sanitizeTeleagentAppVersion("3.0.1\nX-Evil: 1", "3.0.1")).toBe("3.0.1");
    expect(sanitizeTeleagentAppVersion(undefined, "3.0.1")).toBe("3.0.1");
  });
});
