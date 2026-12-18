// TeleAgent 手动签到路由契约：
//   POST /api/usage/[connectionId]/teleagent-checkin
// 只做连接校验 + 结果透传；聊天 JWT 续期已统一交给执行器，签到路由不再写库。
import { describe, it, expect, vi, beforeEach } from "vitest";

const { dbMock, serviceMock } = vi.hoisted(() => ({
  dbMock: {
    getProviderConnectionById: vi.fn(),
    updateProviderConnection: vi.fn(),
  },
  serviceMock: vi.fn(),
}));

vi.mock("@/lib/localDb", () => dbMock);
vi.mock("@/sse/services/teleagentCheckin.js", () => ({ checkinTeleagentConnection: serviceMock }));

const { POST } = await import("../../src/app/api/usage/[connectionId]/teleagent-checkin/route.js");

const ctx = (connectionId = "ta-1") => ({ params: Promise.resolve({ connectionId }) });
const req = () => new Request("http://localhost/api/usage/ta-1/teleagent-checkin", { method: "POST" });

describe("TeleAgent 签到路由契约", () => {
  beforeEach(() => {
    dbMock.getProviderConnectionById.mockReset();
    dbMock.updateProviderConnection.mockReset();
    serviceMock.mockReset();
  });

  it("连接不存在 → 404", async () => {
    dbMock.getProviderConnectionById.mockResolvedValue(null);
    const res = await POST(req(), ctx());
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: "Connection not found" });
    expect(serviceMock).not.toHaveBeenCalled();
  });

  it("非 TeleAgent 连接 → 400", async () => {
    dbMock.getProviderConnectionById.mockResolvedValue({ id: "x", provider: "lingxi" });
    const res = await POST(req(), ctx("x"));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining("TeleAgent") });
    expect(serviceMock).not.toHaveBeenCalled();
  });

  it("今日已签 → 200 already 透传", async () => {
    dbMock.getProviderConnectionById.mockResolvedValue({ id: "ta-1", provider: "teleagent" });
    serviceMock.mockResolvedValue({ status: "already", claimed: false, points: 0, message: "今日已签到" });
    const res = await POST(req(), ctx());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "already", claimed: false, message: "今日已签到" });
  });

  it("签到成功 → 200 checked-in + 积分", async () => {
    dbMock.getProviderConnectionById.mockResolvedValue({ id: "ta-1", provider: "teleagent" });
    serviceMock.mockResolvedValue({ status: "checked-in", claimed: true, points: 100, message: "签到成功，+100 积分" });
    const res = await POST(req(), ctx());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "checked-in", claimed: true, points: 100 });
  });

  it("失败原因 → 200 failed（UI 直接回显 message）", async () => {
    dbMock.getProviderConnectionById.mockResolvedValue({ id: "ta-1", provider: "teleagent" });
    serviceMock.mockResolvedValue({ status: "failed", claimed: false, points: 0, message: "签到凭据已过期，自动续期失败，请重新导入 operationToken / Cookie" });
    const res = await POST(req(), ctx());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "failed", message: expect.stringContaining("重新导入") });
  });

  it("旧 refreshedCookie 字段不再写库，也不会出现在响应里", async () => {
    dbMock.getProviderConnectionById.mockResolvedValue({ id: "ta-1", provider: "teleagent" });
    serviceMock.mockResolvedValue({
      status: "checked-in",
      claimed: true,
      points: 100,
      message: "签到成功，+100 积分",
      refreshedCookie: "operationToken=new; operToken=op; userId=42",
    });
    const res = await POST(req(), ctx());
    const body = await res.json();
    expect(dbMock.updateProviderConnection).not.toHaveBeenCalled();
    expect(body.refreshedCookie).toBeUndefined();
    expect(body.status).toBe("checked-in");
  });

  it("服务返回 needs-reauth 时原样透传，不触发写库", async () => {
    dbMock.getProviderConnectionById.mockResolvedValue({ id: "ta-1", provider: "teleagent" });
    serviceMock.mockResolvedValue({
      status: "failed", claimed: false, points: 0, message: "门户登录凭据已过期", authExpired: true,
    });
    const res = await POST(req(), ctx());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "failed", authExpired: true });
    expect(dbMock.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("服务异常 → 500", async () => {
    dbMock.getProviderConnectionById.mockResolvedValue({ id: "ta-1", provider: "teleagent" });
    serviceMock.mockRejectedValue(new Error("boom"));
    const res = await POST(req(), ctx());
    expect(res.status).toBe(500);
  });
});
