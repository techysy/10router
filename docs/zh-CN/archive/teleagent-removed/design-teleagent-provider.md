> **已废弃（2026-12-19）**：TeleAgent 供应商已整体移除，本文仅作历史追溯。文中需求/验收条目（如 TA-REQ-*、ACC-TA-*）全部作废，所述代码路径、接口、配置均已删除；相对链接可能失效。

# TeleAgent 供应商接入设计（双路径授权）

- 文档状态：设计定稿 v1.1（产品设计，不含业务代码）
- 适用分支：`local/optimizer-v1.8.7-new`
- 需求依据：`docs/zh-CN/requirements-teleagent-provider.md` 的 TA-REQ-001～010、ACC-TA-001～012
- 设计输入：用户 2026-12-18 决定「两种都要，让用户自己选方便的」，替代此前「唯一主路径」的讨论稿
- 基线核对：本文所有代码行号以 `da1bb554` 为准

---

## 0. 结论摘要

1. **授权入口为一步选择页，不是并排两个按钮。** 弹窗先展示两张路径卡片（「浏览器登录」「从本机客户端读取」），用户选一张进入该路径的步骤页；风险确认在选择页统一完成，两条路径共用同一条同意记录。
2. **路径 A「浏览器登录」**：桌面壳内打开独立会话窗，登录后自动捕获登录态；纯浏览器/远端访问时，同一入口降级为「书签捕获」。这条路径不依赖上游回调，绕开「回调只白名单 teleai 域名」的限制。
3. **路径 B「从本机客户端读取」**：服务端读本机 TeleAgent 桌面端的 `token.json`，必要时回退到其 Electron Cookie 库；macOS 用系统 Keychain + Chromium `safeStorage` 方案，Windows 用 DPAPI。只有「10Router 与客户端同机且客户端已登录」时可用。
4. **两条路径不自动互相切换。** 任一失败都在当前路径报明确错误，并提供一键「改用另一条」；不自动弹窗、不自动重试另一条路径。
5. **共用出口**：两条路径都先落入服务端 10 分钟有效的临时捕获区（stash），再进入同一个「复核并保存」页；保存时写入同一套字段和同一条风险同意记录。取消则 stash 丢弃，`providerConnections` 不新增行。
6. **deviceId / installId 以「已有值优先」为稳定规则**：重新授权、换路径、重启、导出导入都不改；同账号经不同路径连接时归并到同一连接，不产生第二个设备身份。
7. **模型目录、五类错误文案、验收编号沿用上一版结论**；验收从 `ACC-TA-013` 继续编号。

---

## 1. 现状核对（真实代码，不是旧文档印象）

### 1.1 供应商卡片与详情页

| 事实 | 证据 |
|---|---|
| `teleagent` 由宿主侧追加进 `WEB_COOKIE_PROVIDERS`，`category:"webCookie"`、`authType:"cookie"` | [providers.js:79-85](../../src/shared/constants/providers.js#L79-L85)、[teleaiProviders.js:30-48](../../src/shared/constants/teleaiProviders.js#L30-L48) |
| 列表页把 `teleagent` 并入 OAuth 分组，连接类型按 `cookie` 统计 | [providers/page.js:431-432](../../src/app/(dashboard)/dashboard/providers/page.js#L431-L432)、[providers/page.js:458](../../src/app/(dashboard)/dashboard/providers/page.js#L458) |
| 详情页 `isOAuth`/`supportsApiKeyAuth` 都不命中 `teleagent`，`triggerAddConnection()` 最终打开通用 `AddApiKeyModal` | [[id]/page.js:219-247](../../src/app/(dashboard)/dashboard/providers/[id]/page.js#L219-L247)、[[id]/page.js:506-507](../../src/app/(dashboard)/dashboard/providers/[id]/page.js#L506-L507) |
| 通用粘贴框在 `authType:"cookie"` 时字段名变成 “Cookie Value”，提示粘贴 `operationToken` 或整段 Cookie | [[id]/AddApiKeyModal.js:12-27](../../src/app/(dashboard)/dashboard/providers/[id]/AddApiKeyModal.js#L12-L27) |
| 保存走 `POST /api/providers`，webCookie 供应商强制 `authType:"cookie"`，凭据写 `apiKey` | [providers/route.js:141-159](../../src/app/api/providers/route.js#L141-L159)、[providers/route.js:215-223](../../src/app/api/providers/route.js#L215-L223) |
| 详情页模型来自宿主静态目录，TeleAgent 展示 5 个模型 | [[id]/page.js:564](../../src/app/(dashboard)/dashboard/providers/[id]/page.js#L564)、[models.js:20-24](../../src/shared/constants/models.js#L20-L24)、[teleaiProviders.js:57-63](../../src/shared/constants/teleaiProviders.js#L57-L63) |
| 详情页已有「风险提示」确认弹窗，但只给 antigravity 用，且确认状态存 `localStorage`，不是按连接留痕 | [[id]/page.js:191-198](../../src/app/(dashboard)/dashboard/providers/[id]/page.js#L191-L198)、[[id]/page.js:3261-3271](../../src/app/(dashboard)/dashboard/providers/[id]/page.js#L3261-L3271) |

### 1.2 已实现的 TeleAgent 能力与缺口

| 能力 | 现状 | 证据 |
|---|---|---|
| 门户签到 | 已有手动签到按钮，先查后领、领后复查、并发去重 | [ConnectionRow.js:416-437](../../src/app/(dashboard)/dashboard/providers/[id]/ConnectionRow.js#L416-L437)、[teleagentCheckin.js:241-318](../../src/sse/services/teleagentCheckin.js#L241-L318) |
| 凭据解析 | 支持整段 Cookie 或裸 token，提取 `operationToken`/`operToken`/`userId` | [teleagentCheckin.js:56-94](../../src/sse/services/teleagentCheckin.js#L56-L94) |
| 门户探活 | 用 `checkDayTask` 只读校验 | [validate/route.js:288-303](../../src/app/api/providers/validate/route.js#L288-L303) |
| 聊天 | 无 executor、无 HMAC、无 registry，`/v1/models` 明确排除 TeleAgent | [teleaiProviders.js:70-73](../../src/shared/constants/teleaiProviders.js#L70-L73)、[models/route.js:712-717](../../src/app/api/v1/models/route.js#L712-L717) |
| appVersion | 硬编码 `3.0.1` | [teleagentCheckin.js:29](../../src/sse/services/teleagentCheckin.js#L29) |
| deviceId | 由 token 哈希派生，token 变就变，与「稳定设备指纹」相反 | [teleagentCheckin.js:203](../../src/sse/services/teleagentCheckin.js#L203) |
| 续期 | 把门户 `operationToken` 当聊天 JWT 用，与「两种 token 分离」冲突 | [teleagentCheckin.js:200-229](../../src/sse/services/teleagentCheckin.js#L200-L229) |
| 出站脱敏 | 只删顶层 token 和 `mimoPassToken`/meoo 字段；若把 `portalToken` 放进 `providerSpecificData` 会被原样返回 | [providers/route.js:78-113](../../src/app/api/providers/route.js#L78-L113)、[[id]/route.js:78-95](../../src/app/api/providers/[id]/route.js#L78-L95) |

### 1.3 可直接复用的本机能力

| 能力 | 现状 | 复用方式 |
|---|---|---|
| 桌面壳会话窗 | `sessionPool.login(siteId, slot)` 在独立持久分区打开登录窗，关窗时收割该分区全部 Cookie 并上报 | [preload-container.js:21-31](../../desktop/preload-container.js#L21-L31)、[desktop/main.js:820-860](../../desktop/main.js#L820-L860) |
| Cookie 收割 | `ses.cookies.get({})` 序列化为 `k=v; …`，POST `/api/cookie-sites/<site>` | [desktop/main.js:777-783](../../desktop/main.js#L777-L783)、[desktop/main.js:800-818](../../desktop/main.js#L800-L818) |
| 站点表 | `COOKIE_SITES` 目前只有 `lingxi`、`dumate`，新增站点即接入会话池 | [cookieSiteRegistry.js:11-29](../../src/app/api/cookie-sites/cookieSiteRegistry.js#L11-L29) |
| 书签捕获 | 灵犀用一次性 `ot` 令牌把 `document.cookie` POST 回仪表盘，弹窗轮询连接列表完成 | [LingxiCaptureModal.js:16-157](../../src/app/(dashboard)/dashboard/providers/components/LingxiCaptureModal.js#L16-L157) |
| 本机客户端读取 | MiMo 桌面端已实现 Electron Cookie 库读取 + `DESKTOP_LOCKED` 语义 | [mimoAccount.js:63-208](../../open-sse/shared/mimoAccount.js#L63-L208) |
| OS 凭据读取 | Zed 已实现 macOS Keychain / Windows Credential Manager / Linux secret-tool 三平台读取 | [zedCredentials.js:118-333](../../src/lib/oauth/utils/zedCredentials.js#L118-L333) |
| 凭据加密 | 顶层 `accessToken/refreshToken/idToken/apiKey` 加密；`providerSpecificData` 按键名正则加密 | [credentialCipher.js:46-53](../../src/lib/db/crypto/credentialCipher.js#L46-L53) |

---

## 2. 入口形态与信息架构

### 2.1 唯一结论：一步选择页

选择页结构（桌面宽 ≥640px 时两卡左右并排，窄屏上下堆叠）：

```text
┌──────────────────────────────────────────────────────────┐
│ 连接 TeleAgent                                            │
│ TeleAgent 使用逆向协议，需要你本人先登录一次。选择一种方式： │
│                                                          │
│ ┌────────────────────┐  ┌────────────────────────────┐   │
│ │ ① 浏览器登录   [推荐]│  │ ② 从本机客户端读取          │   │
│ │ 打开独立登录窗，登录 │  │ 读取本机已登录的 TeleAgent  │   │
│ │ 后自动读取登录态     │  │ 桌面端 token.json           │   │
│ │ [ 开始 ]            │  │ [ 开始 ]  或 置灰+原因      │   │
│ └────────────────────┘  └────────────────────────────┘   │
│                                                          │
│ ⚠ 风险说明（版本 teleagent-risk-2026-12-18.1）            │
│ □ 我已阅读并理解上述风险，仍要连接 TeleAgent              │
│                                                          │
│ 其他方式：粘贴凭据（DevTools / 客户端导出）                │
└──────────────────────────────────────────────────────────┘
```

为什么不是「并排两个按钮」：

- 两条路径的前置条件不同（桌面壳/浏览器/同机客户端），按钮式入口无法承载「为什么不可用」；
- 两条路径的状态机长度不同（A 有窗口和轮到捕获，B 有探测/解密/校验），同页原地切换会让进度文案互相覆盖；
- 选中后再进入步骤页，用户随时可「返回选择」，失败时也能一键换路径。

风险确认放在选择页，勾选后才可点任一卡片；两条路径共用这一条同意记录，保存时写入连接。

### 2.2 入口位置与文案

| 项 | 结论 |
|---|---|
| 详情页按钮 | 连接数为 0 时显示「添加连接」；已有连接时显示「添加」；均打开 `TeleagentConnectModal`，不再打开通用 `AddApiKeyModal` |
| 卡片入口 | 供应商列表 TeleAgent 卡片进入详情页，行为不变 |
| 粘贴兜底 | 弹窗底部常驻「粘贴凭据」，任何时候可点；不占两张卡片 |

### 2.3 两条路径的前置条件与置灰规则

| 路径 | 可用条件 | 不可用时的置灰理由（原文） | 检测时机 |
|---|---|---|---|
| A 浏览器登录（桌面壳） | `window.sessionPool` 存在，桌面壳能开窗 | 纯浏览器/远端不置灰，自动进入 A2 书签子模式；只有 `window.open` 被拦截时提示「浏览器拦截了新窗口，点此手动打开登录页」 | 弹窗打开时 |
| A2 浏览器书签 | 浏览器允许添加书签；关键 Cookie 可被 JS 读取 | 不置灰。若捕获后发现关键 Cookie 为 HttpOnly，报「登录 Cookie 为 HttpOnly，书签读不到，请改用粘贴凭据」 | 捕获时 |
| B 从本机客户端读取 | 探测到本机 TeleAgent 客户端数据文件/ Cookie 库，且当前 10Router 进程能读到 | 「未检测到本机 TeleAgent 客户端（已检查：{paths}）。安装并登录客户端后点「重新检测」；若 10Router 部署在 NAS/服务器，请用「浏览器登录」。」 | 弹窗打开时探测一次；「重新检测」再探 |
| B 客户端运行中占用文件 | 文件存在但被独占锁 | 「TeleAgent 桌面端正在运行并占用数据文件。请退出客户端后点「重新检测」，或改用「浏览器登录」。」 | 读取时 |

说明：

- B 卡片**在未装客户端时置灰**，按钮不可点；卡片下方保留「重新检测」链接。
- B 卡片在「已安装但解密失败/数据不完整」时**不置灰**，允许用户点击重试；由 B 的状态机给出具体错误。
- B 的探测结果不缓存超过 30 秒，避免用户刚装完客户端仍看到旧状态。

### 2.4 为什么两条都保留

| 路径 | 覆盖人群 | 不可替代的价值 |
|---|---|---|
| A 浏览器登录 | 所有用户（桌面壳、纯浏览器、NAS/远端） | 不依赖客户端安装；能通过会话窗/书签拿到 HttpOnly Cookie；是唯一能稳定拿到父域 SSO JWT 的通用路径 |
| B 从本机客户端读取 | 已在同一台机器安装并登录 TeleAgent 桌面端的用户 | 零登录、零浏览器窗口；客户端已维护登录态时最快；适合频繁重授权 |

不合并成一条「智能自动选」的原因：两者的前置条件和失败模式完全不同（浏览器同源策略 vs 本机文件/系统密钥），自动选择会把「为什么失败」藏起来，也会在用户不知情时打开窗口或读取本机文件。让用户显式选，失败时保留上下文并给一键切换，是可解释性和成功率的折中。

---

## 3. 路径 A：浏览器登录

### 3.1 A1 桌面壳会话窗（首选体验）

**发生什么**

1. 用户在选择页勾选风险，点「① 浏览器登录」。
2. 仪表盘调用 `sessionPool.login("teleagent", 1)`（新增站点注册，复用现有会话池窗口）。
3. 桌面壳在独立持久分区打开 480×720 登录窗，标题「登录 TeleAgent（会话 1）」，直接加载 `https://agent.teleai.com.cn/teleagent`。
4. 用户在窗口内完成天翼账号登录（账密/短信按官方页面），**不需要切回仪表盘**。
5. 桌面壳每 2 秒读取该分区 Cookie；命中门户 `operationToken` 后，再等最多 10 秒补 SSO JWT（payload `tokenType === "uc_auth_token_ty"`），随后自动收割全部 Cookie、关闭窗口，并 POST 到临时捕获区。若只拿到门户 token，仍按「仅签到」完成连接，复核页标注缺 SSO JWT。若自动检测未触发，用户手动关闭窗口也会触发收割（与现有会话池「关窗即收割」一致）。
6. 仪表盘轮询捕获状态，进入「复核并保存」页；点「完成连接」写入连接。
7. 成功后回到详情页，连接列表刷新，新增一行；用户点「完成」关闭弹窗。

**状态机**

| 状态 | 触发 | 界面 | 用户动作 | 超时/退出 |
|---|---|---|---|---|
| `idle` | 点卡片 | 按钮 loading，文案「正在打开登录窗口…」 | 无 | 3 秒未打开 → `error` |
| `opening` | 会话窗创建 | 「登录窗口已打开」+ 步骤条 ①登录 ②自动读取 ③完成 | 在窗口内登录 | 10 秒无窗口进程 → 提示重开 |
| `waiting_login` | 窗口加载完成 | 进度条 +「等待你在登录窗口完成登录…」+「取消」 | 登录 | 5 分钟未捕获 → `timeout`（窗口不强制关闭） |
| `capturing` | 命中门户 Cookie | 「正在读取登录态…」（补 SSO 最多 10 秒） | 无 | 15 秒 → `error` |
| `review` | 捕获成功 | 进入共用复核页 | 核对并点「完成连接」 | 10 分钟 stash 过期 → `stash_expired` |
| `committing` | 点完成连接 | 「正在保存…」 | 无 | 10 秒 → `error`（可重试） |
| `success` | 保存成功 | 「已连接」+ 账号（脱敏）+ 5 个模型 | 点「完成」 | — |
| `timeout` | 5 分钟未捕获 | 「登录超时（5 分钟）。窗口还开着，你可以继续登录；已停止自动检测。点「我已登录，继续」重新检测，或取消。」 | 继续登录/重试检测/取消 | 10 分钟彻底停止轮询 |
| `cancelled` | 点取消/关闭弹窗 | 关闭窗口、丢弃 stash | — | — |
| `error` | 开窗失败/捕获失败/保存失败 | 具体错误 +「重试」+「改用从本机客户端读取」+「粘贴凭据」 | 选下一步 | — |

**进度显示**：步骤条固定三步「① 登录 ② 读取登录态 ③ 完成」，当前步高亮；`waiting_login` 显示已用时间（`mm:ss`）与「登录窗口已打开」提示；`capturing`/`committing` 显示转圈与单行状态，不显示假进度百分比。

**用户实际点击（不含登录本身）**：添加连接（1）→ 勾选风险（1）→ 卡片（1）→ 完成连接（1）→ 完成（1），共 5 下；登录成功后不需要手动关窗。

**失败提示原文**

| 场景 | 文案 |
|---|---|
| 未命中门户凭据 | 「未检测到 TeleAgent 门户登录态（缺少 operationToken）。请重新打开登录窗口完成登录，或改用「从本机客户端读取」/「粘贴凭据」。」 |
| 只有门户 token | 不报错，按「仅签到」完成；复核页提示「未获取 SSO JWT，聊天模型暂不可用」 |
| 窗口被提前关闭 | 「登录窗口已关闭，但没有读到门户凭据。请重新打开登录窗口完成登录。」并保留「重新打开登录窗口」按钮 |
| 门户探活 401 | 「登录态无效或已过期（门户返回 401）。请重新登录后再试。」不保存 |
| 网络超时 | 「无法连接 TeleAgent（网络超时）。登录态已读到但未验证，未保存；可稍后重试或改用粘贴凭据。」 |
| 打开窗口失败 | 「无法打开登录窗口：{reason}。可改用「从本机客户端读取」或「粘贴凭据」。」 |

### 3.2 A2 纯浏览器书签捕获（A 的浏览器子模式）

仅在 `window.sessionPool` 不存在时进入。复用灵犀模式，但捕获目标改为 TeleAgent：

**发生什么**

1. 点「浏览器登录」后，弹窗切换到书签页：生成一次性 `ot` 令牌（10 分钟有效），展示可拖拽书签「捕获 TeleAgent 登录态」。
2. 用户点「打开登录页」，在新标签打开 `https://agent.teleai.com.cn/teleagent`。
3. 首次使用时把书签拖到书签栏（只做一次）；登录完成后在该页面点书签。
4. 书签脚本检查 `document.cookie` 中是否存在 `operationToken` 或 SSO Cookie；存在则 POST 到 `/api/oauth/teleagent/capture?ot=...`，不存在则 `alert` 提示 HttpOnly 并引导粘贴。
5. 仪表盘每 3 秒轮询捕获状态，成功进入共用复核页。

**状态机**

| 状态 | 触发 | 界面 | 用户动作 | 超时 |
|---|---|---|---|---|
| `minting` | 进入 A2 | 「正在生成捕获令牌…」 | 无 | 5 秒 → error |
| `instructions` | 令牌就绪 | 三步说明 + 可拖拽书签 +「打开登录页」 | 拖书签/打开登录页/登录 | — |
| `waiting_capture` | 用户已打开登录页 | 「等待你在浏览器中点击书签…」+ 已用时间 | 点书签 | 10 分钟（ot 过期）→ `ot_expired` |
| `review` | 捕获成功 | 共用复核页 | 核对并保存 | 10 分钟 stash 过期 |
| `ot_expired` | 10 分钟未捕获 | 「捕获令牌已过期。重新生成后可继续，不会丢失已登录状态。」+「重新生成」 | 重新生成 | — |
| `http_only` | 书签读不到关键 Cookie | 「登录 Cookie 为 HttpOnly，书签读不到。请改用「粘贴凭据」（F12 → Application → Cookies 复制）。」 | 转粘贴 | — |

**要点**

- 书签令牌一次性、10 分钟有效、只允许同源回传；token 不出现在 URL（`ot` 除外，且 `ot` 不是凭据）。
- 不承诺「一定能读到」：SSO JWT 是父域 Cookie，是否 HttpOnly 未验证；读不到时明确降级，不空转。
- 若只能读到 operationToken、读不到 SSO JWT，仍可完成门户连接（状态=仅签到）；复核页明确标注缺 SSO JWT，聊天需改用粘贴或客户端导入补全。
- 纯浏览器下没有「自动弹窗读取」能力，这是浏览器同源策略决定的，不在 UI 上做虚假承诺。
- 保存成功后的回流与 A1 相同：成功页点「完成」关闭弹窗，详情页刷新并定位到新连接行。

---

## 4. 路径 B：从本机客户端读取

### 4.1 探测与前置条件

弹窗打开时调用 `GET /api/oauth/teleagent/desktop-probe`，服务端按平台检查候选路径并返回：

```json
{
  "supported": true,
  "platform": "darwin | win32 | linux",
  "found": true,
  "locked": false,
  "decryptable": true,
  "paths": ["/Users/…/Library/Application Support/TeleAgent/token.json"],
  "clientVersion": "x.y.z | null",
  "checked": ["…"]
}
```

- `supported:false`（Linux 无桌面端）→ B 卡片置灰：「当前平台未提供 TeleAgent 桌面端，请用「浏览器登录」。」
- `found:false` → 置灰理由见 §2.3。
- `locked:true` → 卡片可点，进入 B 后直接报「客户端正在运行…」。
- 探测只读，不写文件、不复制凭据到临时目录（Cookie 库回退时按 MiMo 的做法复制到 0600 临时文件并立即删除）。

### 4.2 macOS 读什么、依赖什么

| 顺序 | 读取对象 | 解密依赖 |
|---|---|---|
| 1 | `~/Library/Application Support/TeleAgent/token.json` | 纯 JSON 直接读；若值为 Chromium `safeStorage` 密文（`v10` 前缀），用系统 `/usr/bin/security find-generic-password -s "TeleAgent Safe Storage" -w` 取 Keychain 密码，再按 Chromium 方案解密：PBKDF2-SHA1(password, `saltysalt`, 1003, 16) + AES-128-CBC + 16 空格 IV |
| 2 | `~/Library/Application Support/TeleAI/token.json` | 同上（产品名候选） |
| 3 | `~/Library/Application Support/TeleAgent/Network/Cookies` 或 `Partitions/*/Network/Cookies` | 复制到 0600 临时文件，用 `node:sqlite` 只读打开，`encrypted_value` 按上一条解密；用完立即删除 |

依赖：系统自带 `security`（无 npm 依赖）、Node 内置 `node:sqlite`（MiMo 已在用）。Keychain 弹窗被用户拒绝/钥匙串被锁 → `DESKTOP_DECRYPT_FAILED`。

### 4.3 Windows 读什么、依赖什么

| 顺序 | 读取对象 | 解密依赖 |
|---|---|---|
| 1 | `%APPDATA%\TeleAgent\token.json` | 纯 JSON 直接读；若为 Electron `safeStorage` 密文，用 DPAPI（CurrentUser）解密：PowerShell `[System.Security.Cryptography.ProtectedData]::Unprotect` |
| 2 | `%APPDATA%\TeleAI\token.json` | 同上 |
| 3 | `%LOCALAPPDATA%\TeleAgent\token.json` | 同上 |
| 4 | `%APPDATA%\TeleAgent\Network\Cookies` 或 `Partitions\*\Network\Cookies` | 读 `Local State` 的 `os_crypt.encrypted_key`，去 `DPAPI` 前缀后 DPAPI 解密得到密钥，再用 AES-256-GCM 解 `v10/v11` 值；临时副本 0600 并立即删除 |

依赖：系统 PowerShell（无 npm 依赖）、Node `crypto`（AES-256-GCM）、`node:sqlite`（Cookie 库）。PowerShell 被策略禁用 → `DESKTOP_DECRYPT_FAILED`。

> 路径与字段名来自两个参考实现的公开说明和 Electron/Chromium 既有方案；**具体安装样本的目录名、token.json 字段结构、是否使用 safeStorage 仍需在实现前用真实客户端核对（D-11）**。核对前代码按候选列表探测，错误里列出全部已检查路径，不把猜测写成唯一承诺。

### 4.4 读取失败：报错还是自动回退

**唯一结论：报错 + 一键切换，不自动回退。**

| 结果码 | 触发 | 用户看到的话 | 是否自动回退 |
|---|---|---|---|
| `DESKTOP_NOT_FOUND` | 候选路径都不存在 | 「未检测到本机 TeleAgent 客户端（已检查：{paths}）。安装并登录客户端后重试，或改用「浏览器登录」。」 | 否 |
| `DESKTOP_LOCKED` | 文件被客户端独占 | 「TeleAgent 桌面端正在运行并占用数据文件。请退出客户端后点「重试」，或改用「浏览器登录」。」 | 否 |
| `DESKTOP_DECRYPT_FAILED` | Keychain/DPAPI 不可用、密文格式不匹配 | 「检测到客户端数据，但无法解密（系统密钥不可用或客户端版本不匹配）。请改用「浏览器登录」。」 | 否 |
| `DESKTOP_INCOMPLETE` | 读到文件但缺 operationToken | 「客户端登录数据不完整（缺少：operationToken）。请在客户端重新登录后重试。」 | 否 |
| `SSO_MISSING` | 有 operationToken、无 SSO JWT | 不报错；复核页提示「未获取 SSO JWT，按「仅签到」保存；聊天需改用浏览器登录补全」 | 否（允许半连接） |
| `VERIFY_FAILED` | 门户探活 401/4001 | 「读取到的门户凭据已过期。请在客户端重新登录后重试，或改用「浏览器登录」。」 | 否 |

不自动回退的理由：

1. 用户明确选择了「读本机」，自动弹出登录窗会打断并造成「到底读了什么」的困惑；
2. 失败原因必须留在界面上可排障（路径、锁、解密），自动跳走会把它冲掉；
3. 避免两条路径同时产生捕获副作用和重复连接。

「改用「浏览器登录」」是一键切换：保留已勾选的风险同意，直接进入 A 的 `opening` 状态。

### 4.5 B 的状态机

| 状态 | 触发 | 界面 | 用户动作 | 超时/退出 |
|---|---|---|---|---|
| `probing` | 点 B 卡片 | 步骤条 ①定位客户端 ②解密凭据 ③验证门户 | 无 | 2 秒 → `DESKTOP_NOT_FOUND` |
| `reading` | 探测通过 | ①打勾，②转圈 | 无 | 15 秒 → `DESKTOP_LOCKED`/读取超时 |
| `decrypting` | 找到密文 | ②转圈，文案「正在解密本机登录态…」 | 无（Keychain/DPAPI 可能弹系统确认） | 15 秒 → `DESKTOP_DECRYPT_FAILED` |
| `verifying` | 门户凭据齐全 | ③转圈，文案「正在验证门户会话…」；缺 SSO JWT 时显示「仅签到」标记 | 无 | 15 秒 → `VERIFY_FAILED` |
| `review` | 校验通过 | 共用复核页 | 核对并保存 | 10 分钟 stash 过期 |
| `error` | 上述任一失败 | 错误码对应文案 +「重试」+「改用浏览器登录」+「粘贴凭据」 | 选下一步 | — |
| `success` | 保存成功 | 「已连接」+ 账号 + 模型 | 点「完成」关闭弹窗，详情页刷新并回到连接列表 | — |

**进度显示**：三步清单式（① 定位客户端 ② 解密凭据 ③ 验证门户），每步有「等待/进行中/完成/失败」四种图标；当前步显示具体动作（如「正在读取 token.json」），不显示裸文件内容。

**用户实际点击（不含客户端登录本身）**：添加连接（1）→ 勾选风险（1）→ 点「从本机客户端读取」（1）→ 完成连接（1）→ 完成（1），共 5 下；全程不打开浏览器，也不要求切换窗口。

---

## 5. 共用出口与凭据字段

### 5.1 两阶段捕获，保证「取消不落库」

```text
路径 A/B
  → 服务端读取/接收凭据
  → POST stash：内存临时区，10 分钟 TTL，返回 captureId（不写 DB）
  → 共用复核页（账号脱敏、凭据到位情况、风险摘要）
  → POST commit：校验 captureId + 风险同意版本
  → 写 providerConnections（同一套字段）
```

- stash 只存在服务端内存，进程重启即失效；不落盘、不写日志、不回传浏览器。
- `commit` 必须同时带 `captureId` 与当前风险文案版本；任一缺失/过期 → 400，不建行。
- 用户取消、关闭弹窗、stash 过期 → 丢弃，`providerConnections` 无新增行。

### 5.2 字段契约

| 字段 | 落点 | 来源 A | 来源 B | 用户可见 | 可改 | 加密 |
|---|---|---|---|---|---|---|
| SSO JWT | `accessToken`（顶层） | 登录窗/Cookie | `token.json` 的 accessToken | 否，只显示「已获取」 | 否 | 是（顶层字段） |
| SSO 过期时间 | `expiresAt`（顶层） | JWT `exp` | `token.json` 的 expiresAt | 可见（只读） | 否 | 否 |
| operationToken | `providerSpecificData.portalToken` | 门户 Cookie | `token.json` 的 operationToken | 否，只显示「已获取」 | 否 | 是（键名含 `token`） |
| operToken | `providerSpecificData.operToken` | 门户 Cookie | `token.json` 的 operToken | 否 | 否 | 是 |
| 门户 userId | `providerSpecificData.portalUserId` | JWT/Cookie | `token.json` 的 userId | 可见（脱敏） | 名称可改，ID 不可改 | 否 |
| deviceId | `providerSpecificData.deviceId` | 首次生成（12 hex） | 客户端值优先 | 否，只显示「已生成」 | 否 | 否 |
| installId | `providerSpecificData.installId` | 首次生成（UUID） | 客户端值优先 | 否 | 否 | 否 |
| appVersion | `providerSpecificData.appVersion` | 默认值 | 客户端值/默认值 | 可见（「高级」里） | 是，需校验 | 否 |
| 凭据来源 | `providerSpecificData.authMethod` | `browser-session` / `browser-bookmarklet` | `desktop-import` | 可见（徽标） | 否 | 否 |
| 风险同意 | `providerSpecificData.riskNotice` | 共用 | 共用 | 可见摘要 | 否 | 否 |
| 门户 Cookie 串 | `apiKey`（顶层，兼容签到/导出） | 由 portalToken/operToken/userId 派生 | 同左 | 否 | 否 | 是 |

约定：

- 所有读取走同一个解析函数，禁止「Cookie 串一套、字段一套」两套逻辑漂移；新行以结构化字段为准，`apiKey` 只是派生缓存。
- `portalToken`/`operToken` 必须加入 `GET /api/providers` 与 `GET /api/providers/[id]` 的脱敏名单，并返回布尔量 `hasTeleagentSso`、`hasTeleagentPortal`。
- `accessToken`/`portalToken`/`apiKey` 均不得出现在日志、请求详情、错误文案、导出文件名中。

### 5.3 deviceId / installId 的稳定性规则

**优先级（从高到低）：**

1. 该连接已有的 `providerSpecificData.deviceId/installId`；
2. 本机客户端提供的值（路径 B）；
3. 由账号稳定派生：
   - `deviceId = sha256("teleagent-device:v1:" + accountKey).slice(0, 12)`
   - `installId = uuidFromSha256("teleagent-install:v1:" + accountKey)`（按 UUIDv4 形状格式化）
   - `accountKey = portalUserId || SSO JWT.sub`

**规则：**

- 重新授权、换路径、改名称/优先级、服务重启、导出导入：一律复用已有值，不重新生成。
- 同账号（`portalUserId` 相同）第二次连接：默认更新现有连接（不新建），保留原 deviceId/installId；忽略新路径带来的不同值，避免同账号多设备身份。
- 不同账号：各自独立生成，不共享设备标识。
- v1 不提供「重置设备标识」入口；后续若提供，必须二次确认并提示风控影响（TA-REQ-004 边界项）。

---

## 6. 风险知情同意

### 6.1 文案（版本 `teleagent-risk-2026-12-18.1`）

> **TeleAgent 风险说明**
>
> TeleAgent 没有官方开放接口。本连接通过逆向协议使用你本人的账号，可能违反 TeleAgent/天翼 AI 的服务条款，账号可能被限流、停用或封禁；外部参考实现记录过账号因自动化探测被 `40109` 封禁的案例（非 10Router 实测）。由此产生的风险由你自行承担。
>
> 10Router 只把登录凭据加密保存在本机数据库，不会上传。删除连接可以撤销本地凭据，但无法保证上游会话立即失效；签到/积分可用不代表聊天账号未被封禁。
>
> 复选框：**我已阅读并理解上述风险，仍要连接 TeleAgent**

### 6.2 触发与留痕

| 项 | 结论 |
|---|---|
| 首次连接 | 选择页必须勾选，未勾选两张卡片都不可点；服务端 `commit` 再次校验版本 |
| 重新授权 | 在重授权弹窗顶部显示同一文案的精简版 + 原同意时间/版本，需再次点「我已知悉，继续」；更新 `renewedAt` |
| 第二条连接 | 重新展示并重新勾选，不继承上一条的同意（TA-REQ-009 边界） |
| 留痕位置 | `providerSpecificData.riskNotice = { version, agreedAt, source, renewedAt? }`，与连接同生命周期，导出/导入一并携带 |
| 留痕内容 | 文案版本、ISO 时间、来源（`browser-session` / `browser-bookmarklet` / `desktop-import` / `paste`）、连接 id |
| 取消 | 不写连接、不写留痕；stash 丢弃 |

---

## 7. 模型目录对齐

### 7.1 单一事实源

`TELEAGENT_PROVIDER_MODELS`（宿主常量）升级为带元数据的目录：

```json
{
  "version": "2026-12-18.1",
  "source": "TeleAgent 桌面端 TeleAgent.jsonc / 参考实现 MODELS 常量",
  "reviewedAt": "2026-12-18",
  "models": ["chat-pro", "chat-flagship", "chat-flash", "chat-lite", "chat-nano"]
}
```

详情页、`/v1/models`、实际调用都只读这一份；聊天 executor 的 registry 落地后，由 registry 引用同一份数据，不允许三处各写一份。

### 7.2 三面对齐规则

| 面 | 规则 |
|---|---|
| 详情页 | 未连接：显示 5 个模型 +「未连接，不可调用」；仅门户连接：显示 5 个模型但标注「仅签到，暂不可聊天」；有 SSO JWT：正常显示，可测试 |
| `/v1/models` | 仅当存在至少一条 active 且持有 SSO JWT 的 TeleAgent 连接时列出；只列目录内且未被 `disabledModels` 禁用的模型；输出 `teleagent/chat-*` |
| 实际调用 | 模型 id 必须命中本地白名单；未命中直接返回 404 `model_not_found`，**绝不透传给上游**（上游对未知 id 会静默回落，用户会以为在调 A 实际调 B） |
| 单账号无权限 | 只锁该连接该模型（模型锁），不改变全局目录；路由换一个有权限的账号 |
| 全体账号都不可用 | 人工复核后视为目录失效，更新目录版本并下架；不靠单次自动探测下架 |
| 断开/停用连接 | 立即从 `/v1/models` 移除该供应商模型（非 noAuth 出口） |
| 目录复核 | 详情页显示「目录复核日期」；不做每日自动探测（参考实现记录合成探测导致封号），只在用户主动「测试模型」或发布验收时探测 |

### 7.3 验收口径

- ACC-TA-007 的遍历脚本使用一个**有完整权限**的账号；若有模型返回 401/403/404/400-model，判定目录不一致。
- 429/积分不足/超时不算目录不一致（TA-REQ-006 边界）。
- `disabledModels` 禁用后，列表与调用同时拒绝。

---

## 8. 错误与额度

### 8.1 五类映射

| # | 类别 | 上游信号 | `/v1` 返回 | 连接状态 | 用户文案 | 重试 |
|---|---|---|---|---|---|---|
| 1 | 凭据无效/过期 | 401；`40101/40108/40112/40116`；门户 `4001`；token-refresh 401 | 401 `authentication_error/invalid_api_key` | `needs-reauth` | 「TeleAgent 登录已过期（SSO JWT 无效）。已停止自动重试，请点「重新授权」；门户签到凭据不受影响。」 | 先刷新一次，失败后不再重试 |
| 1b | 协议/版本不匹配 | `40104` | 401 `authentication_error/protocol_mismatch` | `needs-reauth`（附版本） | 「TeleAgent 客户端版本或签名协议已变更（appVersion={v}）。请更新 10Router 或改用默认版本后重试。」 | 不重试 |
| 2 | 无该模型权限 | 403 带 model/permission；404；400 model not supported；本地白名单未命中 | 403 `permission_error/model_not_allowed`；本地命中失败用 404 | 模型锁（不锁账号） | 「该账号无权调用模型 {model}。请在 TeleAgent 客户端确认套餐是否包含该模型，或换一个模型。」 | 不重试，combo 可切下一个模型 |
| 3 | 额度用尽 | 402；`4029`；403 文案含积分不足 | 402 `billing_error/payment_required` | 冷却 30 分钟，到期单次重探 | 「TeleAgent 积分不足（当前余额 {balance}）。签到可领取每日积分；余额恢复后会自动重试。」有重置时间则追加「预计 {time} 恢复」 | 不立即重试 |
| 4 | 风控/账号受限 | `40109` 封禁；`40110` 停用；`40105` 请求疑似攻击；403 风控 | 403 `permission_error/account_restricted` | 40109/40110 终态禁用；40105 渠道级冷却 10 分钟 | 40109：「该账号已被 TeleAgent 封禁，无法继续使用。请到天翼 AI 官方渠道申诉。10Router 已停止自动重试和签到，也不会更换设备标识规避。」40105：「请求被 TeleAgent 风控拦截（疑似自动化）。已暂停该渠道 10 分钟，请勿高频重试。」 | 不重试 |
| 5 | 上游临时故障 | 5xx、超时、网络错误；429 | 502/504/503；429 `rate_limit_exceeded` | 冷却 30 秒（429 按 `Retry-After`，上限 30 分钟） | 「TeleAgent 上游暂时不可用（{status}），已自动重试 {n} 次；请稍后重试。」 | 最多 2 次退避 |

补充：

- 403 在通用 `errorConfig` 里目前映射为 `insufficient_quota`；TeleAgent 需要按文案细分「无权限」与「额度不足」，不能把无权限说成额度不足，也不能把额度不足降级成 500。
- 40109/40110 后签到按钮也不应继续发请求；连接行显示「已封禁」，重新授权按钮置灰并提示申诉。
- 所有错误保留脱敏后的上游原文，方便排障；token 原文不得出现在错误里。

### 8.2 额度展示

- 连接行/详情页显示「积分余额」只读徽标，来源门户 `/points/detail`；手动刷新，不做高频轮询。
- 余额不足时，错误文案里带余额；签到按钮高亮，文案「签到可领取每日积分」。
- v1 不把 TeleAgent 积分接入 usage 计价表（无逐请求计价数据）；在详情页说明「积分由 TeleAgent 门户管理」，不伪造单价。

---

## 9. 连接状态与界面状态

| 状态 | 判定 | 详情页展示 | `/v1` 行为 |
|---|---|---|---|
| 未连接 | 无连接行 | 「添加连接」 | 不列模型 |
| 仅门户 | 有 operationToken、无 SSO JWT | 行徽标「仅签到」；模型区标注「暂不可聊天」 | 不列模型 |
| 可聊天 | 有 SSO JWT 且探活通过 | 行徽标「浏览器登录」/「客户端导入」 | 可列模型、可调用 |
| 冷却中 | 429/402/5xx | 行徽标倒计时 | 按冷却策略 |
| 需重新授权 | 401 且刷新失败 | 行徽标「Needs re-auth」+「重新授权」 | 返回 401 needs-reauth |
| 已封禁 | 40109/40110 | 行徽标「已封禁」+ 申诉说明；签到/重授权置灰 | 返回 403 account_restricted |
| 凭据不可读 | 解密密钥错误 | 行徽标「凭据不可读」 | 不自动重试 |

---

## 10. 影响面

### 10.1 文件改动（设计层面）

| 层 | 文件 | 改动 |
|---|---|---|
| 宿主常量 | `src/shared/constants/teleaiProviders.js` | TeleAgent 目录元数据；`LOCAL_CHAT_MODEL_PROVIDERS` 在聊天落地后加入 `teleagent` |
| 详情页 | `[id]/page.js` | 挂载 `TeleagentConnectModal`；模型区「仅签到」标注；重授权入口 |
| 新弹窗 | `providers/components/TeleagentConnectModal.js` | 选择页、A/A2/B 状态机、共用复核页 |
| 新 API | `src/app/api/oauth/teleagent/desktop-probe/route.js`、`desktop-import/route.js`、`capture/route.js`、`capture-status/route.js`、`commit/route.js`、`bookmarklet-init/route.js` | 探测、读取、stash、轮询、提交 |
| 会话池 | `src/app/api/cookie-sites/cookieSiteRegistry.js`、`desktop/main.js`、`desktop/preload-container.js` | 注册 `teleagent` 站点；`autoCapture` 策略（2 秒轮询、命中双 Cookie 自动收割） |
| 凭据服务 | `src/sse/services/teleagentCheckin.js` | 拆分 SSO/门户字段；deviceId 持久化；appVersion 可配；续期只刷 SSO |
| 脱敏 | `src/app/api/providers/route.js`、`src/app/api/providers/[id]/route.js` | 删除 `portalToken/operToken`，返回布尔量 |
| 连接行 | `[id]/ConnectionRow.js` | 「仅签到」「已封禁」徽标；重授权按钮状态 |
| 模型 | `src/app/api/v1/models/route.js` | TeleAgent 进入 `LOCAL_CHAT_MODEL_PROVIDERS` 后按目录输出 |
| 错误 | `open-sse/config/errorConfig.js` / TeleAgent 映射层 | 40104/40105/40109/40110/4029 细分；403 权限与额度分开 |
| 引擎（需审批） | `open-sse/providers/registry/teleagent.js`、`open-sse/executors/teleagent.js`、`executors/index.js`、`config/teleagentConfig.js` | 聊天签名、设备头、刷新；**超出 open-sse 白名单，需书面提案 + 用户签字** |

### 10.2 受影响条款

- **TA-REQ-002**：固定「①→②→③」降级顺序与本次「双路径自选」冲突，建议修订（见 §12）。
- **TA-REQ-003**：字段拆分与出站脱敏需要同步扩展现有脱敏名单。
- **TA-REQ-004/005**：deviceId/appVersion 的现有实现需要改。
- **TA-REQ-006/007**：模型与错误映射依赖聊天 executor 落地。
- **ACC-TA-002/003/004/005/011**：验收口径需要按双路径扩展（新增 ACC-TA-013～021）。
- `requirements-teleagent-connection.md` §5.1「不在本期：聊天」与 §5.5 的 S1→S2→S3 推荐顺序，已被本设计与新需求取代；建议在该文档头部标注「连接流程部分由 design-teleagent-provider.md 取代，门户盘点章节保留」。

---

## 11. 验收提案（接在既有清单后）

| 验收 ID | 对应需求 | 可判定项 | 方法 |
|---|---|---|---|
| ACC-TA-013 | TA-REQ-002 | 双入口与前置条件正确 | 桌面壳打开弹窗：两卡都可点；纯浏览器打开：A 可点并进入书签子模式；未装客户端：B 置灰且显示已检查路径；点「重新检测」状态可刷新 |
| ACC-TA-014 | TA-REQ-002 | 路径 A（桌面壳）端到端 | 点「浏览器登录」→ 出现独立登录窗 → 登录 → 窗口自动关闭 → 复核页出现 → 完成 → 详情页新增 1 行；`authMethod="browser-session"`；无重复行 |
| ACC-TA-015 | TA-REQ-002 | 路径 A2（纯浏览器）端到端 | 普通浏览器进入书签子模式 → 登录并点书签 → 10 分钟内完成；若关键 Cookie 为 HttpOnly，出现明确提示且「粘贴凭据」可点；无空白/死循环 |
| ACC-TA-016 | TA-REQ-002 | 路径 B（macOS）可判定 | 安装并登录客户端 → 点 B → 步骤条依次打勾 → 复核页出现 → 完成；`authMethod="desktop-import"`；`psd.deviceId/installId` 有值 |
| ACC-TA-017 | TA-REQ-002 | 路径 B（Windows）可判定 | 同上；退出客户端后读取报 `DESKTOP_LOCKED` 并给出「退出后重试」；PowerShell/DPAPI 不可用时报 `DESKTOP_DECRYPT_FAILED` |
| ACC-TA-018 | TA-REQ-002 | 读取失败不自动回退 | 删除客户端数据文件后点 B → 报 `DESKTOP_NOT_FOUND` 且**没有**自动打开登录窗；点「改用浏览器登录」后进入 A 的 `opening`；两种情况下 `providerConnections` 都不新增行 |
| ACC-TA-019 | TA-REQ-003/004 | 双路径字段同构且设备标识稳定 | A 建连接后记录 `deviceId/installId`；删除后用 B 对同账号重连（或直接重授权）→ 同账号归并到同一连接，两个值不变；`portalToken` 与 `accessToken` 明文不同且都以 `enc:v1:` 存储 |
| ACC-TA-020 | TA-REQ-009 | 同一次风险确认覆盖两条路径 | 未勾选时 A/B 卡片都不可点；A、B 各走一次，`riskNotice.version/agreedAt/source` 都存在；取消任一路径后 `providerConnections` 无新增行 |
| ACC-TA-021 | TA-REQ-002 | 超时与状态机无死路 | A 桌面壳 5 分钟不登录 → `timeout` 文案出现，窗口仍在、可「我已登录，继续」；A2 10 分钟不点书签 → `ot_expired` 可重新生成；B 读取 15 秒超时 → 报错并可重试；三种情况都不落库 |

编号说明：ACC-TA-001～012 保持原编号与含义不变；本表只做增量。

---

## 12. 冲突与修订建议

| 编号 | 冲突 | 冲突内容 | 建议修订 |
|---|---|---|---|
| C-TA-01 | TA-REQ-002 vs 用户 2026-12-18 决定 | 需求写「降级顺序固定为 ①→②→③」「本机客户端可作为第③种」；用户要求「两种都要，让用户自己选」 | 把 TA-REQ-002 改为「两条路径并列可选，不自动切换；任一不可用时给出另一条入口；本机客户端读取为与浏览器登录同级的第②条」 |
| C-TA-02 | `requirements-teleagent-connection.md` §5.1/§5.5 | 旧文档把聊天列为范围外，并推荐 S1→S2→S3→S4 顺序 | 旧文档头部标注连接流程被本设计取代；门户盘点/凭据链路章节保留 |
| C-TA-03 | `teleaiProviders.js:70-73` vs TA-REQ-006 | 代码故意把 TeleAgent 排除出 `/v1/models`，详情页却展示 5 个模型 | 聊天 executor 落地前保持排除并在详情页标注「仅签到」；落地后加入 `LOCAL_CHAT_MODEL_PROVIDERS`，三面同源 |
| C-TA-04 | `teleagentCheckin.js:29,203` vs TA-REQ-004/005 | appVersion 硬编码、deviceId 每次随 token 变化 | 按本设计 §5.3/§5.2 改为持久化 + 可配置 |
| C-TA-05 | `teleagentCheckin.js:200-229` vs TA-REQ-003 | 续期把 operationToken 当聊天 JWT | 续期只刷新 SSO JWT；门户 token 单独过期处理，不互相清除 |
| C-TA-06 | 通用 `AddApiKeyModal` vs TA-REQ-002/009 | 现有弹窗只有一个 Cookie 输入框，无路径选择、无强制风险同意 | 新建 `TeleagentConnectModal`；通用粘贴保留为兜底入口 |
| C-TA-07 | `open-sse` 白名单 vs 聊天 executor | 新增 registry/executor 会越过边界闸门 | 按 `open-sse/AGENTS.md` 走「书面提案 → 说明为何不能放 src → 用户签字」；未获批前聊天能力不发布，只保留门户连接 |

---

## 13. 待拍板

| 编号 | 问题 | 影响 | 建议 |
|---|---|---|---|
| D-11 | TeleAgent 桌面端在 macOS/Windows 的真实数据目录、`token.json` 字段结构、是否使用 `safeStorage` | 路径 B 的可用性与解密实现 | 实现前用真实安装样本做一次探测报告；未核对前按候选路径探测并如实报错，不宣称「一定支持」 |
| D-12 | 桌面端 `token.json` 是否同时含 SSO JWT 与 operationToken | B 是否能独立完成聊天授权 | 若只含门户 token，B 只创建「仅签到」连接，聊天仍需 A 补 SSO JWT |
| D-13 | 书签捕获能否读到 SSO JWT（是否 HttpOnly） | A2 能否覆盖聊天 | 以真实浏览器验证；读不到就明确降级粘贴 |
| D-14 | 内置网关 apiKey 的合规与提取方式 | 聊天 executor 的请求头 | 作为引擎常量，不进用户字段；聊天单独立项评估 |
| D-15 | 同账号多连接是否允许 | 设备标识与风控 | 本设计默认同账号归并更新；若要允许多行，需要重新评估 deviceId 共享风险 |

---

## 14. 变更记录

| 日期 | 版本 | 变更 | 依据 |
|---|---|---|---|
| 2026-12-18 | v1.0 | 初版：唯一主路径（桌面壳临时浏览器）+ 兜底顺序 | 需求 TA-REQ-001～010 |
| 2026-12-18 | v1.1 | 改为双路径并存：入口改为一步选择页；新增 A/A2/B 三套状态机、B 的 macOS/Windows 读取与解密、共用字段与设备标识稳定规则、双路径验收 ACC-TA-013～021；补充与 TA-REQ-002 的冲突修订建议 | 用户「两种都要，让用户自己选方便的」 |
