// Trae 回调代理：裸 GET 防误触（2026-11-12 浏览器登录 ERR_CONNECTION_REFUSED 根因修复）。
// 授权页渲染登录 UI 前会 GET 预检 auth_callback_url；裸请求绝不能进 exchangeTokens ——
// trae 的 paste-token 分支会把路径串误判成导入 token，写垃圾连接并杀掉代理，
// 真正的授权回调随之 ERR_CONNECTION_REFUSED。
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import http from "node:http";

// 本机回环代理的 exchange 失败分支在 Windows 慢机上会略超默认 5s，单独放宽此文件。
vi.setConfig({ testTimeout: 20000 });

// stub 掉 exchangeTokens / createProviderConnection（provider DB 层），只验证代理的请求分诊
const { exchangeTokensMock } = vi.hoisted(() => ({
  exchangeTokensMock: vi.fn(async () => { throw new Error("SHOULD NOT BE CALLED for bare GET"); }),
}));
vi.mock("../../src/lib/oauth/providers.js", () => ({
  exchangeTokens: (...args) => exchangeTokensMock(...args),
}));
vi.mock("@/models", () => ({
  createProviderConnection: vi.fn(async () => { throw new Error("SHOULD NOT CREATE CONNECTION"); }),
}));

describe("Trae proxy bare-GET guard", () => {
  let startTraeProxy, stopTraeProxy, registerTraeSession, getTraeSessionStatus;
  let fetchMock;

  beforeEach(async () => {
    vi.resetModules();
    exchangeTokensMock.mockReset();
    exchangeTokensMock.mockImplementation(async () => { throw new Error("SHOULD NOT BE CALLED for bare GET"); });
    ({ startTraeProxy, stopTraeProxy, registerTraeSession, getTraeSessionStatus } = await import("../../src/lib/oauth/utils/server.js"));
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    stopTraeProxy();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function hit(port, path) {
    return new Promise((resolve, reject) => {
      const req = http.get({ host: "127.0.0.1", port, path }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode, body }));
      });
      req.on("error", reject);
    });
  }

  it("裸 GET /authorize（授权页预检）不杀代理、不写连接，回提示页", async () => {
    const { port } = await startTraeProxy();
    registerTraeSession({ state: "s1", provider: "trae-cn" });
    const r1 = await hit(port, "/authorize");
    expect(r1.status).toBe(200);
    expect(r1.body).toContain("alive");
    // proxy 还活着：第二次探测仍 200
    const r2 = await hit(port, "/authorize");
    expect(r2.status).toBe(200);
    // 没有任何 DB 写入尝试
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("裸 GET /callback、/auth/callback 同样存活", async () => {
    const { port } = await startTraeProxy();
    registerTraeSession({ state: "s2", provider: "trae-cn" });
    for (const p of ["/callback", "/auth/callback"]) {
      const r = await hit(port, p);
      expect(r.status).toBe(200);
      expect(r.body).toContain("alive");
    }
    // 代理未死
    const r3 = await hit(port, "/authorize");
    expect(r3.status).toBe(200);
  });

  it("带授权参数（authCodeInfo）仍进 exchange 流程", async () => {
    const { port } = await startTraeProxy();
    registerTraeSession({ state: "s3", provider: "trae-cn" });
    const q = `authCodeInfo=${encodeURIComponent(JSON.stringify({ AuthCode: "ac-1", ExpireAt: Date.now() + 60000 }))}&loginHost=www.trae.cn`;
    const r = await hit(port, `/authorize?${q}`);
    // 进过 exchange 路径：失败页（非「alive」提示页）；代理随后被 stop
    expect(r.body).not.toContain("alive");
    expect(r.body).toContain("Authentication Failed");
    await new Promise((r2) => setTimeout(r2, 50));
    await expect(hit(port, "/authorize")).rejects.toThrow();
  });

  it("带 refreshToken 的旧式回调也进 exchange 流程", async () => {
    const { port } = await startTraeProxy();
    registerTraeSession({ state: "s4", provider: "trae-cn" });
    const r = await hit(port, `/authorize?refreshToken=rt-1&loginHost=www.trae.cn`);
    expect(r.body).not.toContain("alive");
    expect(r.body).toContain("Authentication Failed");
  });

  it("error 回调（用户取消）也进 exchange 流程并报告错误", async () => {
    const { port } = await startTraeProxy();
    registerTraeSession({ state: "s5", provider: "trae-cn" });
    const r = await hit(port, `/authorize?error=user_cancel&error_description=nope`);
    expect(r.body).not.toContain("alive");
    expect(r.body).toContain("Authentication Failed");
  });

  it("回调透传 session.state 给 exchangeTokens，并在失败时输出脱敏日志", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fakeJwt = "eyJhbGciOiJSUzI1NiJ9.secretpayload.secretsig";
    exchangeTokensMock.mockRejectedValueOnce(
      new Error(`Trae AuthCode ExchangeToken failed (intl): growsg-normal.trae.ai/trae/api/v3/oauth/ExchangeToken HTTP 400 (Code=10101 authCode=secret-ac-999 codeVerifier=secret-cv-999 ${fakeJwt})`)
    );
    const { port } = await startTraeProxy();
    registerTraeSession({ state: "trace-state-123", provider: "trae" });
    const r = await hit(port, `/authorize?authCode=secret-ac-999&loginHost=www.trae.ai`);
    expect(r.body).toContain("Authentication Failed");
    expect(exchangeTokensMock).toHaveBeenCalledTimes(1);
    const [providerArg, rawArg, redirectArg, verifierArg, stateArg] = exchangeTokensMock.mock.calls[0];
    expect(providerArg).toBe("trae");
    expect(rawArg).toContain("/authorize?");
    expect(redirectArg).toBeNull();
    expect(verifierArg).toBeNull();
    expect(stateArg).toBe("trace-state-123");

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = String(warnSpy.mock.calls[0][0]);
    expect(logged).toContain("[oauth] trae callback exchange failed:");
    expect(logged).toContain("Code=10101");
    expect(logged).not.toContain("secret-ac-999");
    expect(logged).not.toContain("secret-cv-999");
    expect(logged).not.toContain(fakeJwt);
    expect(logged).toContain("[REDACTED]");

    const status = getTraeSessionStatus("trace-state-123");
    expect(status.status).toBe("error");
    expect(status.error).not.toContain("secret-ac-999");
    expect(status.error).not.toContain(fakeJwt);
  });
});
