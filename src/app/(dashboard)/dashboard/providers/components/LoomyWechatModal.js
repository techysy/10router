"use client";

// Loomy 2.0 微信扫码登录（官网 workspace 协议）：生成二维码授权页 →
// 新标签扫码 → 用户把官网回调后的浏览器地址粘回 → 服务端换 2.0 Core 凭据
// 并落成连接。与 QuWork 微信绑定同款交互：回调在官网域，网关侧拿不到 code，
// 所以由用户做一次「复制地址」的搬运。
import { useState, useEffect } from "react";
import PropTypes from "prop-types";
import { Button, Input, Modal } from "@/shared/components";

export default function LoomyWechatModal({ isOpen, onClose, onAdded }) {
  const [qr, setQr] = useState(null);
  const [callback, setCallback] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  // 官网回调页在扫码成功后通过 window.opener.postMessage 把 {code,state} 交还
  // 发起页（2.0 客户端 Electron 窗口就是这么拿 code 的）。必须在 window.open
  // 时保留 opener，这里收下并自动拼成回调地址——用户无需复制粘贴。
  useEffect(() => {
    if (!isOpen) return undefined;
    const onMessage = (event) => {
      if (event.origin !== "https://loomy.xunfei.cn") return;
      const data = event.data;
      if (!data || data.type !== "loomy:wechat-binding") return;
      if (typeof data.code !== "string" || typeof data.state !== "string" || !data.code || !data.state) return;
      setCallback(`https://loomy.xunfei.cn/oauth/wechat/callback?code=${encodeURIComponent(data.code)}&state=${encodeURIComponent(data.state)}`);
      setQr((prev) => prev || { autoFilled: true });
      setError("");
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [isOpen]);

  const start = async () => {
    setError("");
    setBusy("qr");
    try {
      const res = await fetch("/api/oauth/loomy/wechat-qr", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "生成扫码链接失败");
      setQr(data);
      setCallback("");
      // 不要带 noopener：官网回调页要靠 window.opener.postMessage 把 code 传回来。
      window.open(data.url, "_blank");
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy("");
    }
  };

  const submit = async () => {
    setError("");
    setBusy("login");
    try {
      const res = await fetch("/api/oauth/loomy/wechat-login", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ callback: callback.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "微信登录失败");
      onAdded(data.connection);
      setQr(null);
      setCallback("");
      onClose();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy("");
    }
  };

  return (
    <Modal isOpen={isOpen} title="Loomy 微信扫码登录" onClose={onClose}>
      <div className="flex flex-col gap-3">
        <p className="text-xs leading-relaxed text-text-muted">
          打开 Loomy 官网微信扫码页，用微信扫码并确认；若提示绑定手机号，请先在官网完成绑定再重新扫码。
          扫码成功后授权码会自动回传并填入下方，点「登录并添加账号」即可；若没有自动填入，也可把官网回调地址手动粘贴进来。
          登录凭据为短期令牌，过期后重新扫码即可；积分卡若提示暂不可查，请在 Loomy 客户端完成签到后重试。
        </p>
        <Button onClick={start} disabled={busy === "qr"} variant="secondary">
          {busy === "qr" ? "生成中…" : qr ? "重新生成扫码链接" : "打开微信扫码页"}
        </Button>
        {qr && (
          <>
            <a href={qr.url} target="_blank" rel="noreferrer noopener" className="text-xs text-primary underline break-all">
              扫码页没有自动打开？点这里
            </a>
            <p className="text-xs text-text-muted">授权码约 {Math.round(qr.expiresIn / 60)} 分钟内有效，只能用一次。</p>
            <Input
              label="扫码后跳转的地址"
              value={callback}
              onChange={(e) => setCallback(e.target.value)}
              placeholder="https://loomy.xunfei.cn/oauth/wechat/callback?code=...&state=..."
            />
            <Button onClick={submit} disabled={busy === "login" || !callback.trim()}>
              {busy === "login" ? "登录中…" : "登录并添加账号"}
            </Button>
          </>
        )}
        {error && <p className="text-sm text-red-500">{error}</p>}
      </div>
    </Modal>
  );
}

LoomyWechatModal.propTypes = {
  isOpen: PropTypes.bool,
  onClose: PropTypes.func.isRequired,
  onAdded: PropTypes.func.isRequired,
};
