// Loomy 2.0 微信扫码登录：回调地址解析是安全边界——必须只接受官网回调域，
// 且 code/state 形状正确（state 48hex、code 可打印字符）。错误地址一律拒绝，
// 防止把用户引导到钓鱼回调或把垃圾送进登录交换。
import { describe, it, expect } from "vitest";
import { parseLoomyWechatCallback } from "../../src/lib/oauth/providers/loomyWechat.js";
import { readFileSync } from "node:fs";

describe("Loomy WeChat modal keeps window.opener for postMessage handoff", () => {
  const source = readFileSync(new URL("../../src/app/(dashboard)/dashboard/providers/components/LoomyWechatModal.js", import.meta.url), "utf8");
  it("does not pass noopener to window.open and listens for the official handoff", () => {
    expect(source).toMatch(/window\.open\(data\.url,\s*"_blank"\s*\)/);
    expect(source).not.toMatch(/window\.open\([^)]*noopener/);
    expect(source).toMatch(/addEventListener\("message"/);
    expect(source).toMatch(/loomy:wechat-binding/);
    expect(source).toMatch(/event\.origin !== "https:\/\/loomy\.xunfei\.cn"/);
  });
});

const STATE = "333e1939cc65de2bb9cbcba7e42cbfb86c0e3a09916917f5";
const CODE = "051AbC0123456789";

describe("parseLoomyWechatCallback", () => {
  it("extracts code and state from the official callback URL", () => {
    const url = `https://loomy.xunfei.cn/oauth/wechat/callback?code=${CODE}&state=${STATE}`;
    expect(parseLoomyWechatCallback(url)).toEqual({ code: CODE, state: STATE });
  });

  it("rejects other hosts, paths and protocols", () => {
    expect(() => parseLoomyWechatCallback(`https://evil.example/oauth/wechat/callback?code=${CODE}&state=${STATE}`)).toThrow(/不是 Loomy/);
    expect(() => parseLoomyWechatCallback(`https://loomy.xunfei.cn/other?code=${CODE}&state=${STATE}`)).toThrow(/不是 Loomy/);
    expect(() => parseLoomyWechatCallback(`http://loomy.xunfei.cn/oauth/wechat/callback?code=${CODE}&state=${STATE}`)).toThrow(/不是 Loomy/);
  });

  it("rejects missing or malformed code/state", () => {
    const base = "https://loomy.xunfei.cn/oauth/wechat/callback";
    expect(() => parseLoomyWechatCallback(base)).toThrow(/缺少有效/);
    expect(() => parseLoomyWechatCallback(`${base}?code=${CODE}`)).toThrow(/缺少有效/);
    expect(() => parseLoomyWechatCallback(`${base}?code=${CODE}&state=short`)).toThrow(/缺少有效/);
    expect(() => parseLoomyWechatCallback(`${base}?code=%0A&state=${STATE}`)).toThrow(/缺少有效/);
  });

  it("rejects non-URL and overlong input", () => {
    expect(() => parseLoomyWechatCallback("not a url")).toThrow(/格式不正确/);
    expect(() => parseLoomyWechatCallback(`https://loomy.xunfei.cn/oauth/wechat/callback?code=${"a".repeat(5000)}&state=${STATE}`)).toThrow();
  });
});

describe("Loomy WeChat handshake cookie", () => {
  it("keeps the start-endpoint cookie server-side and replays it on login", async () => {
    const source = readFileSync(new URL("../../src/lib/oauth/providers/loomyWechat.js", import.meta.url), "utf8");
    // The cookie is HttpOnly on another origin: it must never reach the browser.
    expect(source).toMatch(/rememberCookie\(data\.state, startCookie\)/);
    expect(source).toMatch(/takeCookie\(state\)/);
    expect(source).toMatch(/jar\.seed\(startCookie\)/);
    // The QR route must not leak the cookie to the client.
    const route = readFileSync(new URL("../../src/app/api/oauth/loomy/wechat-qr/route.js", import.meta.url), "utf8");
    expect(route).not.toMatch(/cookie/i);
  });
});
