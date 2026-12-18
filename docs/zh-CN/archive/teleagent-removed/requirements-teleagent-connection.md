> **已废弃（2026-12-19）**：TeleAgent 供应商已整体移除，本文仅作历史追溯。文中需求/验收条目（如 TA-REQ-*、ACC-TA-*）全部作废，所述代码路径、接口、配置均已删除；相对链接可能失效。

# TeleAgent 连接方式盘点与需求（含全供应商授权方式现状）

- 仓库：`10router`
- 分支：`local/optimizer-v1.8.7-new`（HEAD `9ac84344`；对比基线 `origin/main` `ee83de0`）
- 日期：2026-12-18
- 性质：只读盘点 + 需求条目；未对真实上游发请求，未修改源码
- 证据等级：
  - **【代码】** 本仓库可直接核对（给文件与行号）
  - **【外部参考】** 来自 `TeleAI-接入可行性评估.md` 转述的第三方参考实现，本仓库未内置、未复现
  - **【用户口述】** 用户反馈，仓库内无对应记录
  - **【未验证】** 需要真实账号/抓包才能确认，不得当成已成立的能力

---

## 一、结论摘要

1. 当前 UI 可见供应商约 195 条：registry 193 条（apikey 108、freeTier 26、oauth 43、webCookie 8、free 8），另加宿主侧 `teleai`（apikey）与 `teleagent`（webCookie）。分类派生见 [providers.js:54-85](../../src/shared/constants/providers.js#L54-L85)。
2. 授权方式实际有 7 类：浏览器 OAuth 回调、设备码、粘贴 API Key、粘贴 Cookie/Token、读本机客户端数据、扫码、短信/邮箱验证码。不是「OAuth 或 API Key」二分。
3. 所有上游凭据都落在同一张表 `providerConnections`，凭据本体在 `data` JSON 内（`accessToken`/`refreshToken`/`idToken`/`apiKey` 等），整段 `data` 以 AES-256-GCM 加密；`apiKeys` 表是 10Router 对外签发的网关 Key，不是上游凭据。见 [schema.js:34-49](../../src/lib/db/schema.js#L34-L49)、[credentialCipher.js:15-57](../../src/lib/db/crypto/credentialCipher.js#L15-L57)。
4. 浏览器 OAuth 有可复用的通用链路：`/callback` 中继页 + `OAuthModal` 的 postMessage/BroadcastChannel/localStorage + `/api/oauth/[provider]/[action]` 动态路由 + 本机 loopback 代理。读本机客户端数据没有通用抽象，每个供应商一套专用路由。
5. TeleAgent 目前只有「门户签到」一种能力：一个 `webCookie` 卡片、`authType=cookie`、用户手工粘贴 `operationToken` 或整段 Cookie，凭据落在 `data.apiKey`。见 [teleaiProviders.js:30-47](../../src/shared/constants/teleaiProviders.js#L30-L47)、[teleagentCheckin.js:277-290](../../src/sse/services/teleagentCheckin.js#L277-L290)。
6. TeleAgent 聊天链路尚未实现：无 executor、无 HMAC 签名；`/v1/models` 明确排除 TeleAgent，但详情页仍展示 5 个模型，存在「看得见、调不通」的误导。见 [teleaiProviders.js:70-73](../../src/shared/constants/teleaiProviders.js#L70-L73)、[models.js:20-23](../../src/shared/constants/models.js#L20-L23)。
7. 基于现有证据，TeleAgent 的 `operationToken` / SSO JWT **不能**靠标准 OAuth 本地回调自动取得（外部参考记录只接受 teleai 域回调）；能自动化的是版本/设备标识、续期、校验、签到。获取登录态本身必须用户参与一次，或依赖本机客户端/浏览器数据读取（路径尚未证实）。
8. 推荐分三步：先把「手工粘贴」做成可校验、可重新授权、字段完整的连接向导；再做「书签脚本捕获」（复用灵犀模式）；最后评估「桌面客户端目录导入」和「CDP 临时浏览器」两个重方案。聊天能力单独立项，默认关闭并要求风险知情同意。

---

## 二、全供应商「添加连接」授权方式盘点

### 2.1 统一入口与分类

| 事实 | 证据 |
|---|---|
| UI 分类由 registry 的 `category` 派生：`FREE_PROVIDERS`/`FREE_TIER_PROVIDERS`/`OAUTH_PROVIDERS`/`APIKEY_PROVIDERS`/`WEB_COOKIE_PROVIDERS` | [providers.js:54-85](../../src/shared/constants/providers.js#L54-L85) |
| `teleai` 由宿主追加进 APIKEY；`teleagent` 追加进 WEB_COOKIE | [providers.js:79-85](../../src/shared/constants/providers.js#L79-L85) |
| 详情页用 `isOAuth` / `supportsApiKeyAuth` / `hasDualAuthModes` 决定弹哪个连接框 | [page.js:180-247](../../src/app/(dashboard)/dashboard/providers/[id]/page.js#L180-L247)、[page.js:506-507](../../src/app/(dashboard)/dashboard/providers/[id]/page.js#L506-L507) |
| 双授权供应商（oauth+apikey）可在两种方式间选择 | [page.js:2663-2672](../../src/app/(dashboard)/dashboard/providers/[id]/page.js#L2663-L2672) |
| 通用粘贴框：`authType=cookie` 时字段名变成 “Cookie Value” | [AddApiKeyModal.js:12-23](../../src/app/(dashboard)/dashboard/providers/[id]/AddApiKeyModal.js#L12-L23) |
| 粘贴连接落库：webCookie → `authType:"cookie"`，否则 `authType:"apikey"`，凭据进 `apiKey` | [providers/route.js:215-223](../../src/app/api/providers/route.js#L215-L223) |

### 2.2 按授权方式分类（全量）

#### A. 浏览器 OAuth 回调（授权码 / PKCE）

| 供应商 | 机制与用户动作 | 证据 |
|---|---|---|
| antigravity | 浏览器授权，回仪表盘 `/callback` | [antigravity.js:5](../../src/lib/oauth/providers/antigravity.js#L5) |
| claude | PKCE，浏览器授权，回 `/callback` | [claude.js:5](../../src/lib/oauth/providers/claude.js#L5) |
| cline / clinepass | 授权码，浏览器授权，回 `/callback` | [cline.js:5](../../src/lib/oauth/providers/cline.js#L5)、[clinepass.js:5](../../src/lib/oauth/providers/clinepass.js#L5) |
| gemini-cli | 授权码，浏览器授权（free 分类也走 OAuth 弹窗） | [gemini-cli.js:5](../../src/lib/oauth/providers/gemini-cli.js#L5) |
| gitlab | PKCE，浏览器授权；也支持 PAT | [gitlab.js:7](../../src/lib/oauth/providers/gitlab.js#L7) |
| iflow | 浏览器授权；另有 Cookie 粘贴入口 | [iflow.js:5](../../src/lib/oauth/providers/iflow.js#L5) |
| meoo | PKCE，但 `oauthLoginHidden`：上游只登记 loopback，仪表盘发起的授权会被拒；实际走导入 Key | [meoo.js:24](../../src/lib/oauth/providers/meoo.js#L24)、[meoo.js:45](../../open-sse/providers/registry/meoo.js#L45) |
| junie | PKCE；JetBrains 只登记 `localhost:62345`，浏览器落到死链后由用户复制整段回调 URL 粘贴 | [junie.js:37](../../src/lib/oauth/providers/junie.js#L37)、[OAuthModal.js:357-361](../../src/shared/components/OAuthModal.js#L357-L361) |
| lobsterai | 授权码；只接受 `127.0.0.1:<port>/auth/callback`，本机代理或粘贴回调 URL | [lobsterai.js:47](../../src/lib/oauth/providers/lobsterai.js#L47)、[OAuthModal.js:362-366](../../src/shared/components/OAuthModal.js#L362-L366) |
| codex | PKCE；固定 `localhost:1455` 本机代理，可服务端自动换票 | [codex.js:6](../../src/lib/oauth/providers/codex.js#L6)、[server.js:269](../../src/lib/oauth/utils/server.js#L269) |
| xai | PKCE；固定 `127.0.0.1:56121` 本机代理，也支持手动粘贴 code | [xai.js:27](../../src/lib/oauth/providers/xai.js#L27)、[server.js:411](../../src/lib/oauth/utils/server.js#L411) |
| trae / trae-cn | 授权码 + PKCE；动态端口本机代理；另有粘贴 Cloud-IDE-JWT 兜底 | [trae.js:453](../../src/lib/oauth/providers/trae.js#L453)、[server.js:545](../../src/lib/oauth/utils/server.js#L545)、[OAuthModal.js:22-40](../../src/shared/components/OAuthModal.js#L22-L40) |
| windsurf | 授权码；动态端口本机代理；另有粘贴 API Key 兜底 | [windsurf.js:83](../../src/lib/oauth/providers/windsurf.js#L83)、[server.js:644](../../src/lib/oauth/utils/server.js#L644) |
| zed | 授权码 + 本机 RSA 密钥对；默认端口 58443；另有系统钥匙串导入 | [zed.js:15](../../src/lib/oauth/providers/zed.js#L15)、[oauth.js:321-328](../../src/lib/oauth/constants/oauth.js#L321-L328) |
| orcaterm | 专用 `authorize/exchange/cancel` 会话，非通用 OAuthModal | [route.js:17-25](../../src/app/api/oauth/orcaterm/[action]/route.js#L17-L25) |
| xiaomi-mimo / mimo-desktop | 自定义 ECDH 加密回调 + 本机代理；授权页可展示 code 供手动粘贴 | [xiaomi-mimo.js:129](../../src/lib/oauth/providers/xiaomi-mimo.js#L129)、[route.js:105-130](../../src/app/api/oauth/[provider]/[action]/route.js#L105-L130) |

#### B. 设备码（用户在浏览器输入 code / 打开验证页，插件轮询）

| 供应商 | 证据 |
|---|---|
| github | [github.js:5](../../src/lib/oauth/providers/github.js#L5) |
| kimi | [kimi.js:8](../../src/lib/oauth/providers/kimi.js#L8) |
| kilocode | [kilocode.js:5](../../src/lib/oauth/providers/kilocode.js#L5) |
| codebuddy-cn / codebuddy-intl | [codebuddy-cn.js:9](../../src/lib/oauth/providers/codebuddy-cn.js#L9)、[codebuddy-intl.js:6](../../src/lib/oauth/providers/codebuddy-intl.js#L6) |
| qoder / qoder-cn | [qoder.js:5](../../src/lib/oauth/providers/qoder.js#L5)、[qoder-cn.js:18](../../src/lib/oauth/providers/qoder-cn.js#L18) |
| qwenwork / qwenwork-cn | [qwenwork.js:19](../../src/lib/oauth/providers/qwenwork.js#L19)、[qwenwork-cn.js:4](../../src/lib/oauth/providers/qwenwork-cn.js#L4) |
| grok-cli | [grok-cli.js:8](../../src/lib/oauth/providers/grok-cli.js#L8) |
| nous | [nous.js:15](../../src/lib/oauth/providers/nous.js#L15) |
| glm | [glm.js:24](../../src/lib/oauth/providers/glm.js#L24) |
| zcode-cn | [zcode-cn.js:13](../../src/lib/oauth/providers/zcode-cn.js#L13) |
| muse | [muse.js:11](../../src/lib/oauth/providers/muse.js#L11) |
| atomcode / clixad / freepi | [atomcode.js:18](../../src/lib/oauth/providers/atomcode.js#L18)、[clixad.js:10](../../src/lib/oauth/providers/clixad.js#L10)、[freepi.js:23](../../src/lib/oauth/providers/freepi.js#L23) |
| minimax-code / minimax-code-global | [minimax-code.js:51](../../src/lib/oauth/providers/minimax-code.js#L51) |
| xiaohuanxiong | 设备码 + 微信小程序二维码 + 粘贴 code 兜底 | [xiaohuanxiong.js:6-10](../../src/lib/oauth/providers/xiaohuanxiong.js#L6-L10) |
| kiro（free 分类） | 设备码；另有社交登录和 `~/.aws/sso/cache` 导入 | [kiro.js:6](../../src/lib/oauth/providers/kiro.js#L6)、[auto-import/route.js:12-24](../../src/app/api/oauth/kiro/auto-import/route.js#L12-L24) |

设备码供应商清单在弹窗内硬编码维护，新增供应商必须同步： [OAuthModal.js:264-288](../../src/shared/components/OAuthModal.js#L264-L288)。

#### C. 粘贴 API Key

registry `apikey` 分类 108 条，全部走同一个粘贴框，保存为 `authType:"apikey"`、`data.apiKey`。完整清单：

```text
acemusic, agnes-ai-cn, agnes-ai, alicode-intl, alicode, alims-intl, alitp-cn, alitp-intl,
anthropic, apinex, assemblyai, atria, aws-polly, azure, bai, baidu, black-forest-labs,
blackbox, bluesminds, brave-search, cartesia, cerebras, chutes, codiv, cohere, comfyui,
commandcode, deepgram, deepseek, doubao, drex, elevenlabs, exa, fal-ai, featherless,
firecrawl, fireworks, fish-audio, gemini-decision, glm-cn, google-pse, groq, huggingface,
hyperbolic, inception, inworld, jina-ai, jina-reader, keenable, linkup, llm7, longcat-intl,
longcat, minimax-cn, minimax, mistral, mmf, modelscope, morph, nace, nanobanana, nebius,
ollama-local, ollama-search, openai, opencode-go, opencode-zen, oxion, perplexity-agent,
perplexity, playht, recraft, river, runwayml, sambanova, sdwebui, searchapi,
selfhosted-embedding, selfhosted-stt, selfhosted-tts, serper, siliconflow-cn, siliconflow,
stability-ai, stepfun-cn, stepfun-plan-cn, stepfun-plan, stepfun, tavily, tencent, thx,
together, tokenbom, tokenrouter, topaz, v1m, venice, veoaifree-web, vercel-ai-gateway,
vertex-partner, volcengine-ark, voyage-ai, xiaomi-tokenplan, xquik, youcom, amazonquick,
numes, atlascloud
```

证据：分类派生 [providers.js:81](../../src/shared/constants/providers.js#L81)；粘贴框 [AddApiKeyModal.js:12-23](../../src/app/(dashboard)/dashboard/providers/[id]/AddApiKeyModal.js#L12-L23)；落库 [providers/route.js:215-223](../../src/app/api/providers/route.js#L215-L223)。
宿主追加的 `teleai`（天翼 AI 开放平台）同属这一类： [teleaiProviders.js:10-28](../../src/shared/constants/teleaiProviders.js#L10-L28)。

#### D. 粘贴 Cookie / 会话 Token

| 供应商 | 方式 | 证据 |
|---|---|---|
| chatgpt-web | 粘贴 `__Secure-next-auth.session-token` 或 Playwright storage-state | [chatgpt-web.js:20-23](../../open-sse/providers/registry/chatgpt-web.js#L20-L23) |
| gemini-web | 粘贴 `__Secure-1PSID` / `__Secure-1PSIDTS` | [gemini-web.js:19-22](../../open-sse/providers/registry/gemini-web.js#L19-L22) |
| grok-web | 粘贴 `sso=` 或整段 Cookie | [grok-web.js:16-24](../../open-sse/providers/registry/grok-web.js#L16-L24) |
| perplexity-web | 粘贴 session-token | [perplexity-web.js:16-18](../../open-sse/providers/registry/perplexity-web.js#L16-L18) |
| uc-web | 粘贴整段 Cookie（`__client`） | [uc-web.js:12-18](../../open-sse/providers/registry/uc-web.js#L12-L18) |
| muse-web | 粘贴 `hatch_sess` 等 Cookie | [muse-web.js:19-25](../../open-sse/providers/registry/muse-web.js#L19-L25) |
| iflow | 专用 Cookie 弹窗，要求含 `BXAuth=` | [cookie/route.js:3-17](../../src/app/api/oauth/iflow/cookie/route.js#L3-L17) |
| dumate | 推荐扫码；也可粘贴百度 Cookie | [dumate.js:14-21](../../open-sse/providers/registry/dumate.js#L14-L21) |
| lingxi | 书签脚本或 F12 粘贴 `document.cookie` | [LingxiCaptureModal.js:3-10](../../src/app/(dashboard)/dashboard/providers/components/LingxiCaptureModal.js#L3-L10) |
| teleagent（现状） | 粘贴 `operationToken` 或整段 Cookie（`operationToken`/`operToken`/`userId`） | [teleaiProviders.js:38-44](../../src/shared/constants/teleaiProviders.js#L38-L44)、[teleagentCheckin.js:46-91](../../src/sse/services/teleagentCheckin.js#L46-L91) |

#### E. 读本机已安装客户端数据

| 供应商 | 数据源 | 证据 |
|---|---|---|
| cursor | `state.vscdb`（macOS/Windows/Linux 多路径），`itemTable` 的 `cursorAuth/accessToken`、`storage.serviceMachineId` | [auto-import/route.js:13-63](../../src/app/api/oauth/cursor/auto-import/route.js#L13-L63)、[auto-import/route.js:79-114](../../src/app/api/oauth/cursor/auto-import/route.js#L79-L114) |
| zed | Linux `secret-tool`、macOS Keychain、Windows Credential Manager；再读本地 `system_id` | [zedCredentials.js:118-154](../../src/lib/oauth/utils/zedCredentials.js#L118-L154) |
| kiro | `~/.aws/sso/cache/kiro-auth-token.json`，或任意含 `aorAAAAAG` refreshToken 的 JSON | [auto-import/route.js:12-63](../../src/app/api/oauth/kiro/auto-import/route.js#L12-L63) |
| xiaomi-mimo | `$XDG_DATA_HOME/mimocode/auth.json`（或 `~/.local/share/mimocode/auth.json`）的 `xiaomi.key` | [auto-import/route.js:35-48](../../src/app/api/oauth/xiaomi-mimo/auto-import/route.js#L35-L48)、[auto-import/route.js:96-141](../../src/app/api/oauth/xiaomi-mimo/auto-import/route.js#L96-L141) |
| mimo-desktop | MiMo Desktop Electron cookie store（`cookies` 表），读账号 session | [mimoAccount.js:72-117](../../open-sse/shared/mimoAccount.js#L72-L117)、[mimoAccount.js:130-177](../../open-sse/shared/mimoAccount.js#L130-L177) |
| trae / windsurf | 只检测 IDE 是否安装，用于提示；凭据仍是 OAuth 或粘贴 token | [ideDetect.js:61](../../src/lib/oauth/utils/ideDetect.js#L61) |
| deepai | 浏览器完成桌面授权后落到死链，粘贴整段回调 URL 换长期 Key | [exchange/route.js:1-30](../../src/app/api/oauth/deepai/exchange/route.js#L1-L30) |
| codebuddy-cn | 批量导入 JSON（账号切换器/CLI token dump），要求仪表盘密码 | [bulk-import/route.js:5-40](../../src/app/api/oauth/codebuddy-cn/bulk-import/route.js#L5-L40) |
| meoo | 粘贴 `meoo_ak_` 控制面 Key，服务端换项目 AK | [import-apikey/route.js:6-31](../../src/app/api/oauth/meoo/import-apikey/route.js#L6-L31) |

结论：**没有统一的「读桌面客户端」抽象**。`detectIdeInstalled` 只查二进制是否存在；凭据读取由各供应商路由各自实现，可复用的只有 `zedCredentials.js` / `mimoAccount.js` 这类单点 helper。

#### F. 扫码

| 供应商 | 方式 | 证据 |
|---|---|---|
| dumate | 创建百度 QR 会话，前端轮询；授权后服务端落库 | [qr-start/route.js:6-29](../../src/app/api/oauth/dumate/qr-start/route.js#L6-L29)、[qr-status/route.js:4-15](../../src/app/api/oauth/dumate/qr-status/route.js#L4-L15) |
| xiaohuanxiong | 微信小程序二维码 SVG + 设备码轮询；可粘贴 code 兜底 | [route.js:239-252](../../src/app/api/oauth/[provider]/[action]/route.js#L239-L252)、[xiaohuanxiong.js:6-10](../../src/lib/oauth/providers/xiaohuanxiong.js#L6-L10) |
| quwork | 微信二维码绑定 + 手机短信 | [wechat-qr/route.js](../../src/app/api/oauth/quwork/wechat-qr/route.js)、[sms-send/route.js:9-28](../../src/app/api/oauth/quwork/sms-send/route.js#L9-L28) |
| loomy | 微信二维码 + 手机短信 | [wechat-qr/route.js](../../src/app/api/oauth/loomy/wechat-qr/route.js)、[sms-send/route.js](../../src/app/api/oauth/loomy/sms-send/route.js) |

#### G. 短信 / 邮箱验证码 / 滑块 + 授权页

| 供应商 | 方式 | 证据 |
|---|---|---|
| quwork | 手机号 + 短信验证码；带滑块人机验证与限流 | [sms-send/route.js:9-28](../../src/app/api/oauth/quwork/sms-send/route.js#L9-L28)、[sms-login/route.js:10-38](../../src/app/api/oauth/quwork/sms-login/route.js#L10-L38) |
| loomy | 手机短信 / 微信登录 | [sms-login/route.js](../../src/app/api/oauth/loomy/sms-login/route.js)、[wechat-login/route.js](../../src/app/api/oauth/loomy/wechat-login/route.js) |
| autoclaw-cn | +86 手机短信两步登录 | [autoclaw-cn.js:13-83](../../src/lib/oauth/providers/autoclaw-cn.js#L13-L83) |
| capy | 邮箱验证码（Clerk Native API），换取 60s 会话 JWT | [capy.js:1-12](../../src/lib/oauth/providers/capy.js#L1-L12) |
| autoclaw | 阿里云滑块 → 账号面签发授权 URL → 浏览器授权 → 粘贴回调 URL | [autoclaw.js:1-27](../../src/lib/oauth/providers/autoclaw.js#L1-L27) |

#### H. 无认证 / 免登录

registry `free` 分类中 `noAuth`：`devin-cli`、`mimo-free`、`minimax-free`、`opencode`、`trae-free`、`zcode-free`；`freeTier` 中 `coqui`、`edge-tts`、`google-tts`、`local-device`、`searxng`、`tortoise` 也是 noAuth。证据：registry 条目 `noAuth: true`，分类派生见 [providers.js:58-59](../../src/shared/constants/providers.js#L58-L59)。

### 2.3 OAuth 43 条明细表

| # | provider | 机制 | redirect / 用户动作 | 证据 |
|---|---|---|---|---|
| 1 | antigravity | authorization_code | 仪表盘 `/callback` | [L5](../../src/lib/oauth/providers/antigravity.js#L5) |
| 2 | claude | authorization_code_pkce | 仪表盘 `/callback` | [L5](../../src/lib/oauth/providers/claude.js#L5) |
| 3 | cline | authorization_code | 仪表盘 `/callback` | [L5](../../src/lib/oauth/providers/cline.js#L5) |
| 4 | clinepass | authorization_code | 仪表盘 `/callback` | [L5](../../src/lib/oauth/providers/clinepass.js#L5) |
| 5 | codebuddy-cn | device_code | 浏览器输入 code | [L9](../../src/lib/oauth/providers/codebuddy-cn.js#L9) |
| 6 | codebuddy-intl | device_code | 浏览器输入 code | [L6](../../src/lib/oauth/providers/codebuddy-intl.js#L6) |
| 7 | codex | authorization_code_pkce | `localhost:1455` 代理 | [L6](../../src/lib/oauth/providers/codex.js#L6) |
| 8 | cursor | import_token | 读 `state.vscdb` 或粘贴 | [L5](../../src/lib/oauth/providers/cursor.js#L5) |
| 9 | github | device_code | 浏览器输入 code | [L5](../../src/lib/oauth/providers/github.js#L5) |
| 10 | gitlab | authorization_code_pkce | 仪表盘 `/callback` 或 PAT | [L7](../../src/lib/oauth/providers/gitlab.js#L7) |
| 11 | glm | device_code | 浏览器输入 code | [L24](../../src/lib/oauth/providers/glm.js#L24) |
| 12 | grok-cli | device_code | 浏览器输入 code | [L8](../../src/lib/oauth/providers/grok-cli.js#L8) |
| 13 | iflow | authorization_code | 仪表盘 `/callback` 或 Cookie | [L5](../../src/lib/oauth/providers/iflow.js#L5) |
| 14 | kilocode | device_code | 浏览器输入 code | [L5](../../src/lib/oauth/providers/kilocode.js#L5) |
| 15 | kimi | device_code | 浏览器输入 code | [L8](../../src/lib/oauth/providers/kimi.js#L8) |
| 16 | meoo | authorization_code_pkce | 登录按钮隐藏，导入 Key | [L24](../../src/lib/oauth/providers/meoo.js#L24) |
| 17 | mimo-desktop | 自定义 ECDH | 本机代理 + 可粘贴 code | [xiaomi-mimo.js:129](../../src/lib/oauth/providers/xiaomi-mimo.js#L129) |
| 18 | minimax-code | device_code | 浏览器输入 code | [L51](../../src/lib/oauth/providers/minimax-code.js#L51) |
| 19 | minimax-code-global | device_code | 浏览器输入 code | [L51](../../src/lib/oauth/providers/minimax-code.js#L51) |
| 20 | muse | device_code | 浏览器输入 code | [L11](../../src/lib/oauth/providers/muse.js#L11) |
| 21 | qoder | device_code | 浏览器输入 code + PKCE | [L5](../../src/lib/oauth/providers/qoder.js#L5) |
| 22 | qoder-cn | device_code | 浏览器输入 code + PKCE | [L18](../../src/lib/oauth/providers/qoder-cn.js#L18) |
| 23 | qwenwork | device_code | 打开验证页 + nonce 轮询 | [L19](../../src/lib/oauth/providers/qwenwork.js#L19) |
| 24 | qwenwork-cn | device_code | 同上（CN 站点） | [L4](../../src/lib/oauth/providers/qwenwork-cn.js#L4) |
| 25 | trae | authorization_code | 动态端口代理 / 粘贴 JWT | [L453](../../src/lib/oauth/providers/trae.js#L453) |
| 26 | trae-cn | authorization_code | 动态端口代理 / 粘贴 JWT | [L453](../../src/lib/oauth/providers/trae.js#L453) |
| 27 | windsurf | authorization_code | 动态端口代理 / 粘贴 Key | [L83](../../src/lib/oauth/providers/windsurf.js#L83) |
| 28 | xai | authorization_code_pkce | `127.0.0.1:56121` 代理 / 粘贴 code | [L27](../../src/lib/oauth/providers/xai.js#L27) |
| 29 | xiaomi-mimo | 自定义 ECDH | 本机代理 + 可粘贴 code | [xiaomi-mimo.js:129](../../src/lib/oauth/providers/xiaomi-mimo.js#L129) |
| 30 | zed | authorization_code | `:58443` 本机代理 + 密钥对 | [L15](../../src/lib/oauth/providers/zed.js#L15) |
| 31 | nous | device_code | 浏览器输入 code | [L15](../../src/lib/oauth/providers/nous.js#L15) |
| 32 | capy | 邮箱验证码 | 专用弹窗，两段式 | [capy.js:1-12](../../src/lib/oauth/providers/capy.js#L1-L12) |
| 33 | junie | authorization_code_pkce | 复制 `localhost:62345` 回调 URL 粘贴 | [L37](../../src/lib/oauth/providers/junie.js#L37) |
| 34 | autoclaw | 滑块 + 授权页 | 粘贴回调 URL | [autoclaw.js:1-27](../../src/lib/oauth/providers/autoclaw.js#L1-L27) |
| 35 | autoclaw-cn | 短信验证码 | 专用弹窗 | [autoclaw-cn.js:13-83](../../src/lib/oauth/providers/autoclaw-cn.js#L13-L83) |
| 36 | atomcode | device_code | 浏览器输入 code | [L18](../../src/lib/oauth/providers/atomcode.js#L18) |
| 37 | clixad | device_code | 浏览器输入 code | [L10](../../src/lib/oauth/providers/clixad.js#L10) |
| 38 | freepi | device_code | 浏览器输入 code | [L23](../../src/lib/oauth/providers/freepi.js#L23) |
| 39 | xiaohuanxiong | device_code + 二维码 | 微信扫码 / 粘贴 code | [L10](../../src/lib/oauth/providers/xiaohuanxiong.js#L10) |
| 40 | orcaterm | 自定义授权会话 | 专用弹窗 | [route.js:17-25](../../src/app/api/oauth/orcaterm/[action]/route.js#L17-L25) |
| 41 | quwork | sms_code | 手机短信 / 微信二维码 | [L28](../../src/lib/oauth/providers/quwork.js#L28) |
| 42 | zcode-cn | device_code | 浏览器输入 code | [L13](../../src/lib/oauth/providers/zcode-cn.js#L13) |
| 43 | lobsterai | authorization_code | `127.0.0.1:<port>/auth/callback` | [L47](../../src/lib/oauth/providers/lobsterai.js#L47) |

### 2.4 凭据落库：表、字段、加密

| 项 | 事实 | 证据 |
|---|---|---|
| 表 | `providerConnections`：`id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt` | [schema.js:34-49](../../src/lib/db/schema.js#L34-L49) |
| 凭据本体 | `data` JSON 内：`accessToken`、`refreshToken`、`idToken`、`apiKey`、`expiresAt`、`scope`、`projectId`、`testStatus` 等；`providerSpecificData` 承载供应商私有字段 | [connectionsRepo.js:9-40](../../src/lib/db/repos/connectionsRepo.js#L9-L40)、[connectionsRepo.js:288-310](../../src/lib/db/repos/connectionsRepo.js#L288-L310) |
| 加密 | `data` 整段 AES-256-GCM，格式 `enc:v1:<iv>:<tag>:<ciphertext>`；顶层秘密字段 `accessToken/refreshToken/idToken/apiKey`，嵌套键名匹配 `token|secret|password|cookie|credential|api[-_]?key|proxyurl` | [credentialCipher.js:15-57](../../src/lib/db/crypto/credentialCipher.js#L15-L57) |
| authType 取值 | `oauth`、`apikey`、`api_key`、`cookie`、`access_token`、`external`（代码内实际出现的字符串） | 例：[route.js:647](../../src/app/api/oauth/[provider]/[action]/route.js#L647)（oauth）、[providers/route.js:217](../../src/app/api/providers/route.js#L217)（cookie/apikey）、[route.js:529](../../src/app/api/oauth/[provider]/[action]/route.js#L529)（api_key）、[route.js:616](../../src/app/api/oauth/[provider]/[action]/route.js#L616)（access_token） |
| 网关 Key | `apiKeys` 表是 10Router 自己签发的调用 Key，与上游凭据无关 | [schema.js:78-95](../../src/lib/db/schema.js#L78-L95) |
| 自定义节点 | `providerNodes` 存 OpenAI/Anthropic 兼容节点的 baseUrl 等 | [schema.js:53-62](../../src/lib/db/schema.js#L53-L62) |

### 2.5 可复用的通用回调 / popup / 本机代理

| 能力 | 复用点 | 证据 |
|---|---|---|
| 浏览器回调中继页 | `/callback` 读取 `code/token/state/error`，用 postMessage、BroadcastChannel、localStorage 三路回传；只信任同源、`localhost:1455` 和 loopback 双生 origin | [callback/page.js:21-78](../../src/app/callback/page.js#L21-L78) |
| 弹窗监听 | `OAuthModal` 同时监听 `message`、`BroadcastChannel("oauth_callback")`、`storage` | [OAuthModal.js:586-620](../../src/shared/components/OAuthModal.js#L586-L620) |
| 授权 / 换票 / 设备码 / 轮询 | 动态路由 `GET/POST /api/oauth/[provider]/[action]`：`authorize`、`start-proxy`、`poll-status`、`device-code`、`exchange`、`poll`、`submit-code` | [route.js:100-144](../../src/app/api/oauth/[provider]/[action]/route.js#L100-L144)、[route.js:259-290](../../src/app/api/oauth/[provider]/[action]/route.js#L259-L290)、[route.js:440-510](../../src/app/api/oauth/[provider]/[action]/route.js#L440-L510)、[route.js:666-720](../../src/app/api/oauth/[provider]/[action]/route.js#L666-L720) |
| Loopback 代理 | 通用 `createCallbackServer`；Codex 1455、xAI 56121、Trae 动态端口、Windsurf 动态端口、Zed 58443、MiMo 动态端口 | [server.js:17-81](../../src/lib/oauth/utils/server.js#L17-L81)、[server.js:269](../../src/lib/oauth/utils/server.js#L269)、[server.js:411](../../src/lib/oauth/utils/server.js#L411)、[server.js:545](../../src/lib/oauth/utils/server.js#L545)、[server.js:644](../../src/lib/oauth/utils/server.js#L644)、[server.js:761](../../src/lib/oauth/utils/server.js#L761) |
| 书签脚本捕获 | 灵犀：登录页执行书签，把 `document.cookie` POST 回仪表盘一次性 `ot` 令牌 | [LingxiCaptureModal.js:5-35](../../src/app/(dashboard)/dashboard/providers/components/LingxiCaptureModal.js#L5-L35) |
| 本机凭据读取 | 无通用抽象；`zedCredentials.js`、`mimoAccount.js`、`ideDetect.js` 是单点 helper | [zedCredentials.js:118-154](../../src/lib/oauth/utils/zedCredentials.js#L118-L154)、[mimoAccount.js:72-117](../../open-sse/shared/mimoAccount.js#L72-L117)、[ideDetect.js:61](../../src/lib/oauth/utils/ideDetect.js#L61) |

---

## 三、TeleAgent 现状（`local/optimizer-v1.8.7-new`）

### 3.1 已实现

| 项 | 现状 | 证据 |
|---|---|---|
| 供应商卡片 | 宿主侧追加，`category:"webCookie"`、`authType:"cookie"`，名称 TeleAgent | [teleaiProviders.js:30-38](../../src/shared/constants/teleaiProviders.js#L30-L38) |
| 连接方式 | 通用粘贴框，字段显示 “Cookie Value”；提示粘贴 `operationToken` 或整段 Cookie | [teleaiProviders.js:39-44](../../src/shared/constants/teleaiProviders.js#L39-L44)、[AddApiKeyModal.js:15-23](../../src/app/(dashboard)/dashboard/providers/[id]/AddApiKeyModal.js#L15-L23) |
| 落库 | `providerConnections.data.apiKey` 存 Cookie 串，`authType=cookie` | [providers/route.js:215-223](../../src/app/api/providers/route.js#L215-L223)、[teleagentCheckin.js:282](../../src/sse/services/teleagentCheckin.js#L282) |
| 凭据解析 | 支持完整 Cookie 头或裸 token；提取 `operationToken`、`operToken`、`userId` | [teleagentCheckin.js:56-100](../../src/sse/services/teleagentCheckin.js#L56-L100) |
| 探活 | 用门户 `checkDayTask` 只读校验 | [validate/route.js:287-303](../../src/app/api/providers/validate/route.js#L287-L303)、[testUtils.js:1689-1704](../../src/app/api/providers/[id]/test/testUtils.js#L1689-L1704) |
| 签到 | 手动按钮；先查后领、领后复查、并发去重；`401/40101/40108/40109/40112` 视为过期 | [ConnectionRow.js:416-430](../../src/app/(dashboard)/dashboard/providers/[id]/ConnectionRow.js#L416-L430)、[teleagentCheckin.js:32](../../src/sse/services/teleagentCheckin.js#L32) |
| 续期尝试 | 用 `X-Token` + 时间戳/nonce/appVersion/deviceId 调聊天刷新端点；成功才回写 Cookie | [teleagentCheckin.js:200-224](../../src/sse/services/teleagentCheckin.js#L200-L224)、[checkin/route.js:23-40](../../src/app/api/usage/[connectionId]/teleagent-checkin/route.js#L23-L40) |
| 模型目录 | 详情页展示 5 个静态模型；`/v1/models` 故意不暴露 TeleAgent | [teleaiProviders.js:54-73](../../src/shared/constants/teleaiProviders.js#L54-L73)、[models.js:20-23](../../src/shared/constants/models.js#L20-L23) |
| 聊天 | 无 executor、无 HMAC 签名、无注册表条目 | `open-sse/executors/` 无 `teleagent`；registry 无 `teleagent` |

### 3.2 未实现 / 缺口

1. 没有「登录向导」：用户必须自己开浏览器、登录、开 DevTools、找 Cookie、整段粘贴。
2. 没有 SSO JWT / appVersion / deviceId / installId 字段，也没有对应采集或生成逻辑。
3. `APP_VERSION` 硬编码 `3.0.1`；没有版本探测或配置覆盖。[teleagentCheckin.js:31](../../src/sse/services/teleagentCheckin.js#L31)
4. 续期用的 `deviceId` 由 token 哈希派生（`sha256("teleagent-device:"+token)[0:12]`），每次 token 变化就变化，与「稳定设备指纹」的要求相反。[teleagentCheckin.js:203](../../src/sse/services/teleagentCheckin.js#L203)
5. 续期把门户 `operationToken` 当聊天 JWT 使用；而外部参考明确两者是不同 JWT，拿去聊天会 401。见 §4.1 冲突 C1。
6. 模型列表展示与可调用性不一致：详情页有 5 个模型，但没有 executor，`/v1/models` 又不列出。
7. 没有「重新授权」一键入口；过期后只能删除连接重加或编辑 Cookie。
8. 没有首次风险知情同意；`authHint` 只描述粘贴动作。

---

## 四、冲突与差异清单

| 编号 | 冲突点 | 原文/代码 | 建议口径 |
|---|---|---|---|
| C1 | 门户 token 与聊天 JWT 是否同一凭据 | `TeleAI-接入可行性评估.md` §4.2：「聊天 token：天翼 UPMS SSO JWT…门户 token：operationToken…拿去聊天会 401」；代码 `refreshTeleagentToken` 把 `operationToken` 直接作为 `X-Token` 调聊天刷新端点 [L196-224](../../src/sse/services/teleagentCheckin.js#L196-L224) | 需求按「两种 token 分离」写；现有续期实现标记为待验证缺陷，未实测前不得宣称可续期聊天 JWT |
| C2 | deviceId 是否稳定 | 外部参考 §4.2：「deviceId（12 hex）+ installId（UUIDv4），由账号确定派生，频繁变化会提高风控命中」；代码每次由 token 哈希派生 [L203](../../src/sse/services/teleagentCheckin.js#L203) | 改为首次生成/导入后持久化，token 轮换不改变 deviceId |
| C3 | appVersion 是否可硬编码 | 外部参考 §4.2/§5.2：appVersion 参与签名，协议漂移会 40104；代码常量 `3.0.1` [L31](../../src/sse/services/teleagentCheckin.js#L31) | 改为「客户端版本优先、配置覆盖、默认值兜底」，并记录实际使用版本 |
| C4 | TeleAgent 是否可聊天 | 需求方反馈要「添加连接」；可行性评估 §8.1 明确「TeleAgent 不接聊天路由，只做门户签到」；代码 `/v1/models` 排除 TeleAgent | 本需求只覆盖「连接/签到」；聊天另立需求，需 open-sse 边界审批与风险同意 |
| C5 | 模型是否应展示 | 详情页展示 5 个模型；`LOCAL_CHAT_MODEL_PROVIDERS` 只含 `teleai` [teleaiProviders.js:70-73](../../src/shared/constants/teleaiProviders.js#L70-L73) | 聊天未实现前，模型区标注「仅门户签到，不可聊天」或隐藏，避免误导 |
| C6 | 40109 封号案例的证据级别 | 用户口述「已知有 40109 案例」；仓库无记录；可行性评估 §5.2 转述第三方参考实现「两个账号因合成探测被封」 | 文档按「外部参考记录 + 用户反馈」呈现，不写成 10Router 实测结论 |
| C7 | 分支可用性 | 初始工作区在 `main` 快照，无 `local/optimizer-v1.8.7-new`；该分支与 TeleAgent 相关分支在 `origin` 存在，已 fetch 并切换 | 本文所有 TeleAgent 结论以 `9ac84344` 为准 |

---

## 五、TeleAgent 需求

### 5.1 问题与目标

**问题**：TeleAgent 连接要求用户手工找一长串 Cookie/Token；与其它供应商的「弹浏览器授权」或「读本机客户端」体验差距明显。但 TeleAgent 是逆向协议，凭据不止一个，不能简单照搬 OAuth。

**目标**：
1. 把「手工粘贴」从「一长串不知对错的字符串」变成「可校验、可解释、可重新授权」的连接向导。
2. 在证据允许的范围内尽量自动化：版本/设备标识、校验、续期、签到。
3. 明确告诉用户哪些步骤必须自己做、为什么做不到全自动、以及封号风险。
4. 不虚构上游能力；未实测的端点一律标注「待验证」。

**范围**：
- 本期：门户连接、签到、凭据管理、重新授权、风险提示。
- 不在本期：聊天 executor、HMAC 签名、聊天路由、自动签到调度（可另立需求）。

### 5.2 凭据模型（建议）

继续使用 `providerConnections`，不新增表。建议字段：

| 字段 | 含义 | 现状 |
|---|---|---|
| `apiKey` | 门户 Cookie 串（兼容存量），形如 `operationToken=…; operToken=…; userId=…` | 已有，[teleagentCheckin.js:105-110](../../src/sse/services/teleagentCheckin.js#L105-L110) |
| `providerSpecificData.portalToken` | 门户 `operationToken` | 解析时已有，未单独落库 |
| `providerSpecificData.operToken` | `operToken` | 解析时已有，未单独落库 |
| `providerSpecificData.portalUserId` | 门户 userId | 解析时已有，未单独落库 |
| `providerSpecificData.portalExpiresAt` | 门户 token 过期时间（JWT `exp`） | 未落库 |
| `providerSpecificData.ssoToken` | 聊天 SSO JWT（未取得则空；键名含 `token`，会被嵌套加密规则覆盖） | 未实现 |
| `providerSpecificData.chatDeviceId` | 稳定 deviceId | 未实现 |
| `providerSpecificData.chatInstallId` | UUIDv4 installId | 未实现 |
| `providerSpecificData.appVersion` | 实际使用的客户端版本 | 未实现 |
| `providerSpecificData.credentialSource` | `paste` / `bookmarklet` / `desktop-import` / `cdp` | 未实现 |

要求：
- **REQ-TA-001**：新增字段必须向后兼容；存量只有 `apiKey` 的连接继续可签到，不需要迁移。
- **REQ-TA-002**：`apiKey` 中的 Cookie 串与拆分字段必须由同一解析函数生成/读取，禁止两套解析逻辑漂移。
- **REQ-TA-003**：任何 token/cookie 不得出现在 URL、日志、错误消息、导出文件名中；导出/导入沿用 `accountTransfer` 的加密封装。

### 5.3 自动化边界（必须按此口径实现）

| 环节 | 能否自动化 | 依据 | 实现要求 |
|---|---|---|---|
| appVersion | 部分可以 | 外部参考称 appVersion 参与签名；本仓库无读取实现 | 优先从本机客户端安装包/配置读取；其次配置覆盖；最后内置保守默认值。实际值写入 `providerSpecificData.appVersion` 并在校验结果中展示 |
| deviceId / installId | 可以生成并持久化 | 外部参考称设备指纹频繁变化会提高风控；代码当前每次派生 | 首次连接生成一次并落库；导入客户端数据时优先用客户端的值；token 刷新不得改变 |
| operationToken 获取 | **不能无用户完成** | 外部参考记录回调只接受 teleai 域，`127.0.0.1` 被拒；本仓库无登录实现 | 必须由用户在已登录浏览器中产生；提供粘贴/书签/CDP 三种捕获方式 |
| SSO JWT 获取 | **不能无用户完成** | 同上；SSO 登录在天翼账号域 | 聊天能力未启用前不采集；启用后同样只能登录后捕获 |
| 门户 token 续期 | 可能可以 | 外部参考记录 `token-refresh` 端点，但本仓库未实测 | 先做只读探测与失败降级；未实测前不得默认开启 |
| 签到 / 积分查询 | 可以 | 已有代码与单测 | 保持先查后领、复查、并发去重 |
| 本机客户端数据读取 | 条件可以 | 路径/存储格式未证实 | 先交付「路径探测报告」；证实后再写死路径；读不到时明确列出检查过的路径 |
| 浏览器登录 | 必须用户一次 | 无公开短信→JWT 端点（外部参考） | 打开官方登录页，用户完成账密/短信；是否有扫码未证实，不得写进 UI 承诺 |
| 内置网关 apiKey | 技术上不应由用户填 | 外部参考称是桌面端内置常量 | 不作为连接字段；若聊天立项，单独评估合规与提取方式 |

### 5.4 需求条目

**REQ-TA-010（P0）连接向导替代裸粘贴框**
- 现状：`Add Connection` 直接打开通用 `AddApiKeyModal`，只有一个 “Cookie Value” 输入框。
- 期望：TeleAgent 使用专用弹窗，至少包含：凭据来源选择（粘贴 / 书签捕获 / 本机导入）、Cookie 或 token 输入、解析预览（userId、token 类型、过期时间）、校验按钮、风险提示。
- 禁止：把 SSO JWT、operationToken、Cookie 混为一个不解释的输入框。
- 验收：粘贴合法 Cookie 后显示 userId 与过期时间；粘贴非法内容时不落库并给出可操作错误。
- 依赖：`parseTeleagentCredential` 扩展为返回 `exp`、来源、字段缺失项。

**REQ-TA-011（P0）保存前只读校验**
- 现状：`/api/providers/validate` 已用 `checkDayTask` 探活。
- 期望：向导内校验与保存分离；校验失败不得创建连接；校验成功展示「门户可用 / 已过期 / 被封禁」三类结果。
- 验收：401/403 → 提示重新授权；`40109` → 提示封禁，不允许「重试」按钮；正常 → 显示签到状态。
- 证据：[validate/route.js:287-303](../../src/app/api/providers/validate/route.js#L287-L303)。

**REQ-TA-012（P0）重新授权入口**
- 现状：过期后只能编辑或删除连接。
- 期望：连接行提供「重新授权」，保留连接 id、名称、优先级、历史用量；重新授权成功后原位更新凭据并清除 `lastError`/`needs-reauth`。
- 验收：模拟 401 后点击重新授权，完成粘贴/捕获 → 同一连接 id 恢复可用，不新增重复行。
- 参考：`updateProviderConnection` 合并与错误态清理 [connectionsRepo.js:247-264](../../src/lib/db/repos/connectionsRepo.js#L247-L264)。

**REQ-TA-013（P0）过期、封禁与重试策略**
- 期望：
  - `401/40101/40108/40112`：先尝试一次续期；失败进入 `needs-reauth`，停止自动重试。
  - `40109`：终态封禁；停止签到与自动重试；展示封禁说明与申诉指引；不得自动更换 deviceId/installId 规避。
  - 网络错误/5xx：有限重试，不清除凭据。
- 验收：四类响应各有单测；封禁后连续点击签到不再发请求。
- 证据：现有过期码集合 [teleagentCheckin.js:31](../../src/sse/services/teleagentCheckin.js#L31)。

**REQ-TA-014（P0）风险知情同意**
- 期望：首次连接前展示并必须主动勾选：
  1. 该连接使用逆向协议，非官方开放平台；
  2. 已有外部参考记录账号因探测被 `40109` 封禁（注明证据级别）；
  3. 凭据会存放在本机数据库（加密）并可被本机进程读取；
  4. 聊天能力默认关闭，开启需再次确认；
  5. 用户可随时删除连接撤销本地凭据，但无法保证上游会话失效。
- 禁止：默认勾选、隐藏在小字里、只在失败后提示。
- 验收：未勾选无法点击「连接」；同意记录包含时间与文案版本。

**REQ-TA-015（P1）书签脚本捕获（推荐的低成本自动化）**
- 期望：复用灵犀模式：用户在 `agent.teleai.com.cn` 登录后点击书签，脚本把可读的 `document.cookie` / `localStorage` 候选 POST 回仪表盘一次性令牌；服务端校验后落库。
- 限制：若 `operationToken` 是 HttpOnly，`document.cookie` 读不到，必须检测并明确提示「请用粘贴或桌面导入」。
- 验收：登录态下 10 秒内完成导入；token 不出现在 URL；过期/非同源/重放令牌被拒。
- 参考：[LingxiCaptureModal.js:5-35](../../src/app/(dashboard)/dashboard/providers/components/LingxiCaptureModal.js#L5-L35)。

**REQ-TA-016（P1）本机客户端数据导入（条件能力）**
- 期望：探测 TeleAgent 桌面客户端/浏览器的已知数据目录，读取 SSO JWT、operationToken、deviceId/installId、appVersion；读不到时列出检查过的全部路径。
- 前置：先交付一份「路径与存储格式探测报告」，必须有真实安装样本；未证实前不得在代码中写死路径，也不得在 UI 宣称支持。
- 验收：安装并登录客户端时可一键导入；未安装时错误文案列出路径；桌面端锁定/加密时给出可操作提示（参考 MiMo 的 `DESKTOP_LOCKED`）。
- 参考：[mimoAccount.js:72-117](../../open-sse/shared/mimoAccount.js#L72-L117)、[xiaomi-mimo/auto-import:96-141](../../src/app/api/oauth/xiaomi-mimo/auto-import/route.js#L96-L141)。

**REQ-TA-017（P2）CDP 临时浏览器捕获（备选，高风险）**
- 期望：仅桌面版可选；启动带独立 profile 的 Chromium，用户在窗口内登录，服务端通过 CDP 读取 Cookie（可覆盖 HttpOnly），完成后关闭窗口并删除临时 profile。
- 前置：用户明确同意；说明会启动真实浏览器、读取该 profile 的 Cookie；不接触用户日常 profile。
- 验收：登录完成自动落库；取消/超时关闭窗口且不留凭据；profile 删除可验证。
- 风险：新增浏览器依赖、平台差异、被上游识别为自动化。

**REQ-TA-018（P1）deviceId / installId 稳定化**
- 现状：续期时用 token 哈希派生 deviceId。
- 期望：连接创建时生成/导入一次并持久化；后续请求复用；UI 只展示是否存在，不回显完整值。
- 验收：token 刷新前后 deviceId 不变；新连接 installId 为 UUIDv4；导出/导入保持原值。

**REQ-TA-019（P1）appVersion 可配置、可观测**
- 现状：硬编码 `3.0.1`。
- 期望：读取顺序为「客户端实际版本 → 设置覆盖 → 内置默认」；每次校验/签到记录实际使用版本；版本变化不静默。
- 验收：设置覆盖后请求头随之变化；未取得客户端版本时 UI 标注「使用默认版本」。

**REQ-TA-020（P1）模型展示与可调用性一致**
- 现状：详情页展示 5 个模型，但无 executor，`/v1/models` 不列出。
- 期望：聊天未实现前，模型区加「仅签到，暂不可聊天」标识，或隐藏模型；不得让用户以为可调用。
- 验收：详情页文案与 `/v1/models` 行为一致；用户点击测试模型时给出明确「未实现」提示。

**REQ-TA-021（P2）聊天能力（单独立项，默认关闭）**
- 前置：完成 `open-sse` 边界提案与用户签字；取得 SSO JWT、operationToken、appVersion、deviceId/installId；完成一次真实抓包核对两步 HMAC、pathname、body hash、网关 apiKey；用户接受封号风险。
- 要求：5 个模型白名单，未知 id 本地拒绝；401 刷新一次后重试；40104 不重试；SSO JWT 与门户 token 分离存储。
- 不作为本期「简化添加连接」的交付条件。

### 5.5 方案对比与推荐

| 方案 | 用户步骤 | 自动化程度 | 依赖/风险 | 结论 |
|---|---|---|---|---|
| S0 现状：裸粘贴 Cookie | 开浏览器→登录→DevTools→复制→粘贴 | 低 | 无 | 保留为兜底 |
| S1 结构化粘贴向导 | 同上，但只粘贴一次；自动解析/校验/预览 | 中 | 无 | **P0 必做** |
| S2 书签脚本捕获 | 登录后点书签 | 较高 | 受 HttpOnly 限制；需 CORS/一次性令牌 | **P1 推荐**（复用灵犀） |
| S3 本机客户端导入 | 安装并登录客户端，点导入 | 高 | 路径/加密未知；隐私 | **P1 条件能力**，先探测 |
| S4 CDP 临时浏览器 | 在弹出的浏览器登录一次 | 最高 | 浏览器依赖；自动化特征；封号风险 | **P2 备选**，桌面版可选 |
| S5 本地 OAuth 回调 | 登录后自动回跳 | 高 | 外部参考记录回调白名单拒绝 127.0.0.1 | **不可作为默认方案** |

推荐落地顺序：S1 → S2 → S3（探测通过后）→ S4（明确同意后）。聊天能力另立需求。

### 5.6 验收方式

| 编号 | 验收场景 | 通过标准 |
|---|---|---|
| AC-TA-001 | 粘贴合法 Cookie | 解析出 userId、token 类型、过期时间；`checkDayTask` 通过；连接创建成功 |
| AC-TA-002 | 粘贴非法/过期 Cookie | 不创建连接；错误文案区分「格式错」「已过期」「被封禁」 |
| AC-TA-003 | 模拟 401 后重新授权 | 同一连接 id 恢复；不产生重复行；`needs-reauth` 清除 |
| AC-TA-004 | 模拟 40109 | 停止重试与签到；展示封禁提示；deviceId 不变 |
| AC-TA-005 | 首次连接 | 未勾选风险同意不能提交；同意记录可查 |
| AC-TA-006 | 书签脚本 | 登录态下 10 秒内导入；HttpOnly 场景给出明确降级提示 |
| AC-TA-007 | 本机导入（探测通过后） | 有客户端时一键导入；无客户端时列出全部检查路径；锁定/加密有专门错误码 |
| AC-TA-008 | deviceId 稳定性 | 连续两次刷新 token，deviceId 不变 |
| AC-TA-009 | appVersion 覆盖 | 设置覆盖后请求头变化，日志/校验结果记录版本 |
| AC-TA-010 | 模型展示 | 详情页与 `/v1/models` 口径一致；不可聊天时有明确标识 |

### 5.7 失败与过期后的重新授权路径

```text
签到/校验失败
  ├─ 网络错误 / 5xx → 有限重试，保留凭据
  ├─ 401 / 40101 / 40108 / 40112
  │    ├─ 尝试一次 token-refresh（若已实测可用）
  │    │    ├─ 成功 → 原位更新 apiKey，继续
  │    │    └─ 失败 → needs-reauth
  │    └─ 重新授权：S1 粘贴 / S2 书签 / S3 本机导入 / S4 CDP
  └─ 40109 → 封禁终态
       ├─ 停止自动重试与签到
       ├─ 展示封禁说明 + 申诉指引
       └─ 不自动更换 deviceId/installId，不自动重建连接
```

### 5.8 风险与知情同意（必须写进 UI）

| 风险 | 证据级别 | 用户须知 | 缓解 |
|---|---|---|---|
| 账号被封（40109） | 【用户口述】+【外部参考】§5.2 记录两个账号因合成探测被封 | 逆向协议可能导致账号封禁；封禁后门户仍可能可查积分，不能以「积分能查」判断账号可用 | 默认关闭聊天；限制并发与频率；封禁后停止重试；提供申诉指引 |
| 协议漂移 | 【外部参考】§5.2：签名/路径/版本变化会 40104，无官方文档 | 上游改动可能导致连接突然失效，需要重新授权或升级 | 版本化、可观测、快速回滚；不静默重试 |
| 凭据范围 | 【代码】`data` 加密但本机进程可读 | SSO JWT / 门户 token 存在本机数据库；导出会带走加密凭据 | 最小化采集；不采集聊天 JWT 除非启用聊天；导出需密码 |
| 设备指纹 | 【外部参考】§4.2：频繁变化提高风控命中 | 不要频繁重建连接或更换设备标识 | deviceId 持久化；重新授权不重置 |
| 内置网关 apiKey | 【外部参考】§3.2/§5.2：桌面端内置常量，第三方复用有合规风险 | 若启用聊天，需要单独知情同意 | 聊天单独立项；默认关闭 |

### 5.9 待拍板清单

| 编号 | 问题 | 影响 | 建议 |
|---|---|---|---|
| Q1 | TeleAgent 本期只做门户签到，还是必须同时做聊天？ | 决定是否触碰 open-sse 边界与封号风险 | 先做签到连接体验；聊天另立需求 |
| Q2 | 是否接受「书签脚本」这种需要用户拖书签的方案？ | S2 的可行性 | 接受则优先做；不接受则只剩 S1/S3/S4 |
| Q3 | 是否允许读取本机 TeleAgent 客户端数据？ | S3 的隐私与合规 | 先做路径探测报告，再由用户决定 |
| Q4 | 是否接受 CDP 临时浏览器依赖？ | S4 的工程量与风险 | 仅桌面版可选，默认关闭 |
| Q5 | `authType` 是否从 `cookie` 改为 `oauth`？ | 影响后台预刷新与 UI 分组 | 门户-only 阶段保持 `cookie`；聊天落地时再评估 |
| Q6 | appVersion 默认值由谁维护？ | 协议漂移时是否立刻失效 | 客户端版本优先；设置可覆盖；默认值随版本发布更新 |
| Q7 | 40109 后是否永久禁用该连接？ | 用户能否换号重试 | 连接级永久禁用，允许用户新建但强提示风险 |
| Q8 | 详情页 5 个模型是否先隐藏？ | 误导风险 | 聊天未实现前隐藏或标注「不可聊天」 |

---

## 六、附录：统计口径与外部参考

- 供应商计数：`REGISTRY` 193 条来自 `open-sse/providers/registry/index.js`（脚本生成，禁止手改）；分类计数按 `category` 过滤，派生逻辑见 [providers.js:54-56](../../src/shared/constants/providers.js#L54-L56)。宿主追加 `teleai`、`teleagent` 后 UI 约 195 条。
- 外部参考（本仓库未内置、未复现）：
  - `TeleAI-接入可行性评估.md` §3.2、§4.1-4.3、§5.2：登录入口、token-refresh、deviceId/installId、40109、模型清单。
  - 该文档引用的第三方实现：`anbulang/opencode-teleagent-auth`、`goodtome/magpie-teleagent-login`。
- 本仓库已实测/已单测的范围：
  - 门户签到与凭据解析：`tests/unit/teleagent-checkin.test.js`、`tests/unit/teleagent-checkin-route.test.js`。
  - 未对真实上游发起登录、聊天或刷新请求。
