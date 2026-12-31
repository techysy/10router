import { XIAOHUANXIONG_CAPTCHA_CFG } from "open-sse/services/usage/xiaohuanxiong.js";

export const dynamic = "force-dynamic";

// GET /api/oauth/xiaohuanxiong/captcha — 阿里云滑块人机验证页（小浣熊每日签到 claim 前置）。
// 由连接卡「每日领积分」或实验功能页「手动验证」通过 window.open 打开（Web / NAS / Docker /
// 桌面端通用）；验证成功后把 captchaVerifyParam 经 postMessage 交回同源 opener 并自动关闭。
// 配置来自官网前端 bundle 硬编码：region=cn prefix=hk1r5l SceneId=1pkmy0x3。
// 严格边界：仅可见弹窗由用户本人手动拖动，绝不做静默/自动验证或自动重试。
const HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>小浣熊签到人机验证</title>
<style>
  :root {
    --bg: #FDFAF6;
    --surface: #fff;
    --text: #1f2329;
    --muted: #555;
    --brand: #E56A4A;
    --brand-hover: #cc5236;
    --warn-bg: #fffbeb;
    --warn-border: #fde68a;
    --warn-fg: #92400e;
    --border: #e5e7eb;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #1a1a1a;
      --surface: #262626;
      --text: #ededed;
      --muted: #9ca3af;
      --warn-bg: rgba(245, 158, 11, 0.12);
      --warn-border: rgba(245, 158, 11, 0.35);
      --warn-fg: #fcd34d;
      --border: #3a3a3a;
    }
  }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:grid; place-items:center; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif; background:var(--bg); color:var(--text); }
  .card { width:min(420px,92vw); padding:24px; background:var(--surface); border:1px solid var(--border); border-radius:16px; box-shadow:0 8px 40px rgba(0,0,0,.08); text-align:center; }
  h2 { margin:0 0 10px; font-size:18px; }
  .notice { margin:0 0 12px; padding:8px 10px; border-radius:8px; border:1px solid var(--warn-border); background:var(--warn-bg); color:var(--warn-fg); font-size:12px; line-height:1.45; text-align:left; }
  #status { min-height:24px; font-size:13px; color:var(--muted); margin-bottom:8px; }
  #captcha-element { min-height:40px; margin:0 auto; }
  .actions { margin-top:12px; display:flex; justify-content:center; gap:8px; }
  button { padding:8px 16px; border:0; border-radius:8px; background:var(--brand); color:#fff; font-size:14px; cursor:pointer; }
  button:hover { background:var(--brand-hover); }
  button.secondary { background:transparent; color:var(--muted); border:1px solid var(--border); }
  button.secondary:hover { color:var(--text); }
  #captcha-button { display:none; }
  textarea { width:100%; height:90px; margin-top:10px; font-size:11px; display:none; background:var(--bg); color:var(--text); border:1px solid var(--border); border-radius:8px; padding:6px; }
  .foot { margin-top:12px; font-size:11px; color:var(--muted); }
</style>
</head>
<body>
<div class="card">
  <h2>小浣熊签到 · 人机验证</h2>
  <p class="notice">仅在你本人点击后弹出。官方已于 2026-12-27 发布违规账号治理公告，使用第三方接入存在封号风险，请自行评估。</p>
  <div id="status">正在加载验证码组件…</div>
  <div id="captcha-element"></div>
  <button id="captcha-button" type="button">验证</button>
  <div class="actions">
    <button id="retry" type="button" onclick="trigger()">开始 / 重新验证</button>
    <button id="close-btn" type="button" class="secondary" onclick="window.close()">取消</button>
  </div>
  <textarea id="token" readonly></textarea>
  <div class="foot">仅支持本人手动拖动滑块完成验证，关闭窗口即取消。</div>
</div>
<script>
window.AliyunCaptchaConfig = { region: '${XIAOHUANXIONG_CAPTCHA_CFG.region}', prefix: '${XIAOHUANXIONG_CAPTCHA_CFG.prefix}' };
var ready = false;
function setStatus(t) { document.getElementById('status').textContent = t; }
function trigger() {
  if (!ready) { setStatus('组件尚未就绪，请稍等…'); return; }
  setStatus('请在弹出的窗口中完成滑动验证');
  document.getElementById('captcha-button').click();
}
function deliver(raw) {
  var token = String(raw || '').trim();
  if (!token) {
    setStatus('未获取到有效验证结果，请点击“开始 / 重新验证”再试一次');
    return;
  }
  var sent = false;
  try {
    if (window.opener && !window.opener.closed) {
      window.opener.postMessage({ type: 'xhx-captcha', token: token }, window.location.origin);
      sent = true;
    }
  } catch (e) {}
  if (sent) {
    setStatus('验证成功！正在返回领取积分…');
    setTimeout(function () { window.close(); }, 800);
  } else {
    setStatus('验证成功！请复制下面的验证结果，粘贴回领取页');
    var ta = document.getElementById('token'); ta.style.display = 'block'; ta.value = token; ta.select();
  }
}
function initCaptcha() {
  if (typeof window.initAliyunCaptcha !== 'function') { setTimeout(initCaptcha, 200); return; }
  window.initAliyunCaptcha({
    SceneId: '${XIAOHUANXIONG_CAPTCHA_CFG.sceneId}',
    region: '${XIAOHUANXIONG_CAPTCHA_CFG.region}',
    prefix: '${XIAOHUANXIONG_CAPTCHA_CFG.prefix}',
    mode: 'popup',
    element: '#captcha-element',
    button: '#captcha-button',
    language: 'cn',
    success: function (param) { deliver(typeof param === 'string' ? param : JSON.stringify(param)); },
    fail: function () { setStatus('验证未通过，点击“开始 / 重新验证”再试一次'); },
    onError: function (e) { setStatus('组件报错：' + ((e && (e.msg || e.message)) || '未知错误')); },
    getInstance: function () { ready = true; setStatus('组件就绪，正在弹出滑块…'); setTimeout(trigger, 400); }
  });
}
function loadSdk(src, onFail) {
  var s = document.createElement('script'); s.src = src; s.onload = initCaptcha; s.onerror = onFail; document.head.appendChild(s);
}
loadSdk('https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js', function () { setStatus('验证码组件加载失败，请检查网络'); });
</script>
</body>
</html>`;

export async function GET() {
  return new Response(HTML, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
    },
  });
}
