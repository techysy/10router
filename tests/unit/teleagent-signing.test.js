import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function b64url(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function makeSsoToken(payload = { tokenType: "uc_auth_token_ty", sub: "user-1", exp: 4102444800 }) {
  return `${b64url({ alg: "RS256", typ: "JWT" })}.${b64url(payload)}.c2lnbmF0dXJl`;
}

// 独立参考实现：测试文件内直接写 HMAC，不复用被测函数（实施方案 §6.3）。
function referenceSignature({ token, installId, ts, nonce, pathname, appVersion, bodyStr, method = "POST" }) {
  const firstMessage = `superagent-auth-v1/${token}/${installId}/${ts}/${nonce}`;
  const firstDigest = crypto
    .createHmac("sha256", Buffer.from(token.split(".")[2], "utf8"))
    .update(firstMessage, "utf8")
    .digest("hex");
  const bodyHash = crypto.createHash("sha256").update(bodyStr, "utf8").digest("hex");
  const secondMessage = [
    "superagent-auth-v1",
    method,
    pathname,
    String(ts),
    String(nonce),
    appVersion,
    bodyHash,
  ].join("\n");
  // magpie sign.mjs 直接用 k1（hex 字符串）当第二段 HMAC key，
  // 不是 Buffer.from(hex, "hex") —— 两种 key 结果完全不同
  return crypto.createHmac("sha256", firstDigest).update(secondMessage, "utf8").digest("hex");
}

const CHAT_URL = "https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions";
const PATHNAME = "/superCowork/sapi/api/v1/chat/completions";

describe("teleagent two-stage HMAC", () => {
  let mod;

  beforeEach(async () => {
    vi.resetModules();
    process.env.TELEAGENT_GATEWAY_API_KEY = "gateway-test-key";
    mod = await import("../../open-sse/executors/teleagent.js");
  });

  afterEach(() => {
    delete process.env.TELEAGENT_GATEWAY_API_KEY;
    vi.unstubAllGlobals();
  });

  it("matches an independently computed fixed vector", () => {
    const input = {
      token: makeSsoToken(),
      installId: "11111111-2222-4333-8444-555555555555",
      ts: 1766000000,
      nonce: "55555555-6666-4777-8888-999999999999",
      pathname: PATHNAME,
      appVersion: "3.0.1",
      bodyStr: '{"model":"teleagent/chat-pro","messages":[{"role":"user","content":"hi"}]}',
    };
    const { signature } = mod.signTeleagent(input);
    expect(signature).toBe(referenceSignature(input));
    expect(signature).toMatch(/^[0-9a-f]{64}$/);
  });

  it("fails open when one body byte changes (reverse case: signature must differ)", () => {
    const base = {
      token: makeSsoToken(),
      installId: "11111111-2222-4333-8444-555555555555",
      ts: 1766000000,
      nonce: "55555555-6666-4777-8888-999999999999",
      pathname: PATHNAME,
      appVersion: "3.0.1",
      bodyStr: '{"model":"teleagent/chat-pro","messages":[{"role":"user","content":"hi"}]}',
    };
    const original = mod.signTeleagent(base).signature;
    const mutated = mod.signTeleagent({ ...base, bodyStr: base.bodyStr.replace('"hi"', '"ho"') }).signature;
    expect(mutated).not.toBe(original);
  });

  it("rejects a pathname outside /superCowork/sapi", () => {
    expect(() =>
      mod.signTeleagent({
        token: makeSsoToken(),
        installId: "11111111-2222-4333-8444-555555555555",
        ts: 1766000000,
        nonce: "n",
        pathname: "/api/v1/chat/completions",
        bodyStr: "{}",
      }),
    ).toThrow(/superCowork\/sapi/);
  });

  it("rejects a portal operationToken that is not the SSO JWT", () => {
    expect(mod.isTeleagentSsoJwt(makeSsoToken())).toBe(true);
    expect(mod.isTeleagentSsoJwt(makeSsoToken({ tokenType: "portal" }))).toBe(false);
    expect(mod.isTeleagentSsoJwt("opaque-token")).toBe(false);
  });

  it("builds all 13 required headers and per-attempt nonces", () => {
    const token = makeSsoToken();
    const credentials = {
      accessToken: token,
      providerSpecificData: {
        deviceId: "abcdef123456",
        installId: "11111111-2222-4333-8444-555555555555",
        appVersion: "3.0.1",
      },
    };
    const executor = new mod.TeleagentExecutor();
    const body = { model: "teleagent/chat-pro", messages: [{ role: "user", content: "hi" }] };
    const first = executor.buildHeaders(credentials, true, CHAT_URL, "chat-pro", body);
    const second = executor.buildHeaders(credentials, true, CHAT_URL, "chat-pro", body);

    expect(Object.keys(first).sort()).toEqual(
      [
        "Accept",
        "Authorization",
        "Content-Type",
        "X-App-Version",
        "X-Route-Target",
        "X-SuperAgent-Device-Id",
        "X-SuperAgent-Install-Id",
        "X-SuperAgent-Nonce",
        "X-SuperAgent-Sign-Version",
        "X-SuperAgent-Signature",
        "X-SuperAgent-Timestamp",
        "X-Teleai-Run-Unit-Type",
        "X-Token",
      ].sort(),
    );
    expect(first.Authorization).toBe("Bearer gateway-test-key");
    expect(first["X-Token"]).toBe(token);
    expect(first["X-Route-Target"]).toBe("ops-gateway");
    expect(first["X-Teleai-Run-Unit-Type"]).toBe("agent_loop");
    expect(first["X-SuperAgent-Sign-Version"]).toBe("v1");
    expect(first["X-SuperAgent-Nonce"]).not.toBe(second["X-SuperAgent-Nonce"]);
    expect(first["X-SuperAgent-Signature"]).not.toBe(second["X-SuperAgent-Signature"]);
  });

  it("signs exactly the bytes that are sent (stub fetch reverse-calculation)", async () => {
    vi.resetModules();
    const captured = [];
    vi.stubGlobal("fetch", async (url, init) => {
      captured.push({ url: String(url), init });
      return new Response(JSON.stringify({ id: "ok", choices: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    // proxyFetch captures globalThis.fetch at import time — import after the stub.
    const executorIndex = await import("../../open-sse/executors/index.js");
    const executor = executorIndex.getExecutor("teleagent");
    const token = makeSsoToken();
    const credentials = {
      accessToken: token,
      providerSpecificData: {
        deviceId: "abcdef123456",
        installId: "11111111-2222-4333-8444-555555555555",
        appVersion: "3.0.1",
      },
    };
    const body = {
      model: "teleagent/chat-pro",
      messages: [{ role: "user", content: "hello signature" }],
      stream: false,
    };
    const result = await executor.execute({ model: "chat-pro", body, stream: false, credentials, log: null });
    expect(result.response.status).toBe(200);
    expect(captured).toHaveLength(1);

    const { url, init } = captured[0];
    const headers = init.headers;
    const expected = referenceSignature({
      token,
      installId: "11111111-2222-4333-8444-555555555555",
      ts: headers["X-SuperAgent-Timestamp"],
      nonce: headers["X-SuperAgent-Nonce"],
      pathname: new URL(url).pathname,
      appVersion: headers["X-App-Version"],
      bodyStr: init.body,
    });
    expect(headers["X-SuperAgent-Signature"]).toBe(expected);
    expect(init.body).toBe(JSON.stringify(body));
  });

  it("returns 401 instead of sending when the SSO JWT is missing", async () => {
    const executor = new mod.TeleagentExecutor();
    const result = await executor.execute({
      model: "chat-pro",
      body: { messages: [] },
      stream: false,
      credentials: {
        accessToken: makeSsoToken({ tokenType: "portal" }),
        providerSpecificData: { deviceId: "a", installId: "b" },
      },
      log: null,
    });
    expect(result.response.status).toBe(401);
    expect(await result.response.text()).toContain("TELEAGENT_SSO_MISSING");
  });
});
