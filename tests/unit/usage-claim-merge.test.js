import { describe, expect, it, vi } from "vitest";

// Mock DB / side-effect imports so we can test the usage route's claim merge guard in isolation.
vi.mock("open-sse/index.js", () => ({}));
vi.mock("@/lib/localDb", () => ({
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
}));
vi.mock("open-sse/services/usage.js", () => ({
  getUsageForProvider: vi.fn(),
}));
vi.mock("open-sse/services/tokenRefresh.js", () => ({
  isUnrecoverableRefreshError: vi.fn(() => false),
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  markConnectionNeedsReauth: vi.fn(),
  NEEDS_REAUTH_MESSAGE: "reauth",
}));
vi.mock("open-sse/executors/index.js", () => ({
  getExecutor: vi.fn(),
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: vi.fn(async () => ({})),
}));
vi.mock("@/lib/usageResultCache", () => ({
  createUsageResultCache: vi.fn(() => ({ run: (_id, fn) => fn() })),
}));
vi.mock("@/lib/externalQuota", () => ({
  buildExternalConnectionRows: vi.fn(async () => []),
  findClaimedExternalRow: vi.fn(() => null),
}));

import { shouldMergeClaimedExternalQuotas, computeConnectionUsage } from "@/app/api/usage/[connectionId]/route.js";
import { getUsageForProvider } from "open-sse/services/usage.js";
import { updateProviderConnection } from "@/lib/localDb";
import { buildExternalConnectionRows, findClaimedExternalRow } from "@/lib/externalQuota";

describe("shouldMergeClaimedExternalQuotas", () => {
  it("skips merging when native lingxi already carries a credit balance summary and external push does too", () => {
    const native = {
      智点余额: { used: 0, total: 200, remaining: 200, isCreditBalance: true, summarizesDetail: true },
      "01-31 到期": { used: 0, total: 200, remaining: 200, detailOnly: true, giftPack: true },
      每日签到: { used: 0, total: 0, checkinToday: true, detailOnly: true, summarizesDetail: true },
    };
    const ext = [
      { name: "剩余 200 (智点)", used: 0, total: 200, isCreditBalance: true, summarizesDetail: true },
      { name: "活动赠送包 1", used: 0, total: 100, isCreditBalance: true, detailOnly: true, giftPack: true },
      { name: "活动赠送包 2", used: 0, total: 100, isCreditBalance: true, detailOnly: true, giftPack: true },
    ];
    expect(shouldMergeClaimedExternalQuotas(native, ext)).toBe(false);
  });

  it("skips merging when native xiaohuanxiong or deepseek already carries a headline balance", () => {
    expect(shouldMergeClaimedExternalQuotas(
      { 可用积分: { used: 0, total: 6289, remaining: 6289, isCreditBalance: true, summarizesDetail: true } },
      [{ name: "每日 200 · 每月 0 (积分)", used: 0, total: 6289, isCreditBalance: true, summarizesDetail: true }],
    )).toBe(false);

    expect(shouldMergeClaimedExternalQuotas(
      { "Balance (CNY)": { used: 0, total: 10, unlimited: true } },
      [{ name: "充值余额：¥10.00", used: 0, total: 10, isCreditBalance: true, summarizesDetail: true }],
    )).toBe(false);
  });

  it("still falls back to external rows when native quotas are empty or missing", () => {
    const ext = [{ name: "剩余 200 (智点)", used: 0, total: 200, isCreditBalance: true, summarizesDetail: true }];
    expect(shouldMergeClaimedExternalQuotas(null, ext)).toBe(true);
    expect(shouldMergeClaimedExternalQuotas({}, ext)).toBe(true);
    expect(shouldMergeClaimedExternalQuotas(undefined, ext)).toBe(true);
  });

  it("still merges when native only carries a cycle window and external pushes a balance", () => {
    const native = { Weekly: { used: 10, total: 100, recurring: true } };
    const ext = [{ name: "余额 (CNY)", used: 0, total: 50, isCreditBalance: true }];
    expect(shouldMergeClaimedExternalQuotas(native, ext)).toBe(true);
  });

  it("does not treat a detailOnly checkin row as a native headline balance", () => {
    const native = { 每日签到: { used: 0, total: 0, checkinToday: true, detailOnly: true, summarizesDetail: true } };
    const ext = [{ name: "剩余 200 (智点)", used: 0, total: 200, isCreditBalance: true, summarizesDetail: true }];
    expect(shouldMergeClaimedExternalQuotas(native, ext)).toBe(true);
  });

  it("keeps native lingxi quotas intact and avoids overwriting quotaBalance with doubled totals", async () => {
    const nativeUsage = {
      plan: "智点余额",
      quotas: {
        智点余额: { used: 0, total: 200, remaining: 200, isCreditBalance: true, summarizesDetail: true, displayRemaining: true },
        "01-31 到期": { used: 0, total: 200, remaining: 200, detailOnly: true, giftPack: true, resetAt: "2027-01-31T00:00:00+08:00" },
        每日签到: { used: 0, total: 0, checkinToday: true, detailOnly: true, summarizesDetail: true },
      },
    };
    const extClaim = {
      quota: {
        plan: "智点余额",
        quotas: [
          { name: "剩余 200 (智点)", used: 0, total: 200, isCreditBalance: true, summarizesDetail: true, displayRemaining: true },
          { name: "活动赠送包 1", used: 0, total: 100, isCreditBalance: true, detailOnly: true, giftPack: true },
          { name: "活动赠送包 2", used: 0, total: 100, isCreditBalance: true, detailOnly: true, giftPack: true },
        ],
      },
    };
    getUsageForProvider.mockResolvedValueOnce(nativeUsage);
    buildExternalConnectionRows.mockResolvedValueOnce([extClaim]);
    findClaimedExternalRow.mockReturnValueOnce(extClaim);
    updateProviderConnection.mockClear();

    const res = await computeConnectionUsage({ id: "c-lx", provider: "lingxi", authType: "cookie", apiKey: "wps_sid=1", name: "WPS 灵犀(194****488)" });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.quotas)).toEqual(["智点余额", "01-31 到期", "每日签到"]);
    expect(res.body.quotas["剩余 200 (智点)"]).toBeUndefined();
    const balanceWrites = updateProviderConnection.mock.calls.map(([, patch]) => patch.quotaBalance).filter((v) => v !== undefined);
    expect(balanceWrites).not.toContain(400);
  });

  it("falls back to external rows when native lingxi returns only an error message", async () => {
    const extClaim = {
      quota: {
        plan: "智点余额",
        quotas: [
          { name: "剩余 200 (智点)", used: 0, total: 200, isCreditBalance: true, summarizesDetail: true, displayRemaining: true },
        ],
      },
    };
    getUsageForProvider.mockResolvedValueOnce({ message: "灵犀会话已失效" });
    buildExternalConnectionRows.mockResolvedValueOnce([extClaim]);
    findClaimedExternalRow.mockReturnValueOnce(extClaim);
    updateProviderConnection.mockClear();

    const res = await computeConnectionUsage({ id: "c-lx-exp", provider: "lingxi", authType: "cookie", apiKey: "wps_sid=old", name: "WPS 灵犀(194****488)" });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.quotas)).toEqual(["剩余 200 (智点)"]);
  });
});
