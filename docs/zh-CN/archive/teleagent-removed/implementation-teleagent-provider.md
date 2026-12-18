> **已废弃（2026-12-19）**：TeleAgent 供应商已整体移除，本文仅作历史追溯。文中需求/验收条目（如 TA-REQ-*、ACC-TA-*）全部作废，所述代码路径、接口、配置均已删除；相对链接可能失效。

# TeleAgent 双路径接入实施方案

- 文档状态：实施方案 v1.0（不含业务代码，可直接据此排期与写测试）
- 适用分支：`local/optimizer-v1.8.7-new`（执笔基线 `387970a5`，远端最新 `bb821d64` 之上的文档提交）
- 需求依据：`docs/zh-CN/requirements-teleagent-provider.md`（TA-REQ-001～010、ACC-TA-001～012）
- 设计依据：`docs/zh-CN/design-teleagent-provider.md`（双路径、ACC-TA-013～021）
- 边界依据：仓库根 `AGENTS.md` §1、`open-sse/AGENTS.md`

本文只回答「怎么改、改哪里、怎么验、怎么回滚」。凡本文与需求/设计冲突，以需求为准并在 §7 登记。

---

## 0. 结论摘要（先看这 12 条决策）

| # | 决策 | 一句话理由 |
|---|---|---|
| D-I-01 | 聊天执行器、供应商常量、registry 条目落在 `open-sse/`，**不**放宿主 | 签名必须与「最终发出的字节 + 实际 pathname + 每次重试的 nonce」同源，宿主拿不到翻译后的 body；见 §1.3 |
| D-I-02 | 两段 HMAC 全部在 `open-sse/executors/teleagent.js` 的 `buildHeaders()` 内完成 | `base.js:174-201` 每次尝试都重算 header，天然的 per-attempt nonce/ts；见 §3.1 |
| D-I-03 | 签名 payload 的 body 用 `JSON.stringify(transformedBody)`，与 `base.js:193` 同一对象、同一序列化调用 | 同一对象两次 stringify 结果逐字节相同；用「抓实际字节反算」的测试把假设变成回归断言；见 §3.4 |
| D-I-04 | 模型白名单、限流、401 熔断、错误再映射四项放宿主 | 这四项只需要 status/body/connection 级信息，宿主已全部具备；见 §5.1 |
| D-I-05 | **不新增表、不加列**，全部字段进 `providerConnections.data` JSON；只加一条数据迁移 `015` | `connectionsRepo.js:49-99` 的 data 是 JSON 且读写透明加密；见 §4.2 |
| D-I-06 | 迁移 `015` 会**清空**「把门户 token 当聊天 JWT 用」的旧 `accessToken`，并标记该行需重新授权 | 不清就会继续拿 operationToken 打网关，属主动送 401/风控；见 §4.3 |
| D-I-07 | 门户 token 续期（`refreshTeleagentToken`）**下线**；聊天 JWT 续期迁到 executor 的 `refreshCredentials` | 现状 `teleagentCheckin.js:200-230` 用 operationToken 当 X-Token 调 token-refresh，与 TA-REQ-003 直接冲突；见 §4.4 |
| D-I-08 | 双路径共用「stash → commit」两阶段，**不**复用 `/api/cookie-sites/*` 的「收割即落库」 | 设计 §5.1 要求取消不落库；现有 cookie-sites 路由收到即写连接；见 §1.4 |
| D-I-09 | 路径 A 在桌面壳用会话池（可读 HttpOnly Cookie），纯浏览器降级为书签模式 | `desktop/main.js:800-818` 的 `ses.cookies.get({})` 能拿到 HttpOnly；`document.cookie` 不能；见 §1.5 |
| D-I-10 | `deviceId`/`installId` 已有值优先，其次客户端值，最后账号派生；永不随机 | 现状 `teleagentCheckin.js:203` 由 token 哈希派生，token 变标识就变（TA-REQ-004 直接违反）；见 §3.5 |
| D-I-11 | 错误映射直连路径在宿主 remap，combo 座位靠 executor 的 `parseError` | `open-sse/utils/error.js:155-173` 是引擎内唯一错误 hook；宿主在 `chat.js:640` 之后也能 remap，两条都写；见 §5 |
| D-I-12 | 新增 registry 条目会打破 `verify-providers` 与 `audit-capabilities` 基线，必须同提交重基/加允许项 | 见 §6.4，不重基就是「新条目一进 CI 就红」 |

**开工前必须先过的两道门（否则写了也提交不了）**

- **S0-a 边界签字**：§1.3 的 4 个 `open-sse/` 文件超出白名单，按 `open-sse/AGENTS.md` 要求「书面提案 + 为何不能放宿主 + 用户签字」三件套缺一不可。本文即书面提案，签字前不得提交任何 `open-sse/` 改动。
- **S0-b 协议核对**：§3.7 列了 4 个「参考实现未覆盖、只能真机确认」的细节（时间戳单位、第一段摘要编码、`X-Token` 取哪个 token、网关 apiKey 来源）。这 4 条没确认前，签名模块可以先写、但**不得**以「已可用」状态发布。

---

## 1. 改动清单（按文件）

图例：`新增` / `修改`；「宿主」= `src/` 或 `desktop/`，「引擎」= `open-sse/`。

### 1.1 宿主侧新增

| 文件 | 作用 | 关键契约 |
|---|---|---|
| `src/sse/services/teleagentIdentity.js` | `deviceId`/`installId` 生成与复用、`accountKey` 派生、`appVersion` 校验 | 纯函数 + 一个 `resolveTeleagentIdentity(connection, incoming)`；不读写 DB |
| `src/sse/services/teleagentRateLimit.js` | 并发上限、每分钟上限、连续 401 熔断计数 | 见 §5；进程内 `Map<connectionId, state>`，不落库 |
| `src/sse/services/teleagentErrors.js` | 五类上游错误 → `/v1` 状态码/`type`/`code`/文案；`needs-reauth`/封禁标记 | 输入 `{status, errorText, provider}`，输出 `{status, type, code, message, action}` |
| `src/sse/services/teleagentStash.js` | captureId → 凭据快照，10 分钟 TTL，内存 only | `put/get/take`；`take` 后即失效；不写日志、不落盘 |
| `src/sse/services/teleagentDesktop.js` | 路径 B：探测 + 读取 + 解密（macOS Keychain/safeStorage、Windows DPAPI/Local State） | 返回 `{code, paths, credentials}`，错误码见 §1.6；解密实现依赖注入便于测试 |
| `src/lib/oauth/teleagent/oneTimeToken.js` | 书签模式一次性 `ot`（10 分钟） | 参考 `src/app/api/oauth/lingxi/import-init/route.js` 的 `issueImportToken` 用法，但**独立命名空间**，不与灵犀共用 owner 表 |
| `src/app/api/oauth/teleagent/desktop-probe/route.js` | `GET` 探测本机客户端 | 响应体同设计 §4.1 |
| `src/app/api/oauth/teleagent/desktop-import/route.js` | `POST` 读取 + 解密 + 探活 + 入 stash | 失败返回 `DESKTOP_*` 码，**不**自动转 A |
| `src/app/api/oauth/teleagent/capture-init/route.js` | `POST` 签发 `ot` | 同 lingxi 的 `import-init` 鉴权口径 |
| `src/app/api/oauth/teleagent/capture/route.js` | `POST` 书签回传 `document.cookie` | 只认 `ot`；同源校验；入 stash |
| `src/app/api/oauth/teleagent/session-capture/route.js` | `POST` 桌面壳收割回传（`x-10r-cli-token` 鉴权） | 入 stash，**不**建连接 |
| `src/app/api/oauth/teleagent/capture-status/route.js` | `GET` 轮询 captureId 状态 | 只回状态与脱敏账号，永不回 token |
| `src/app/api/oauth/teleagent/commit/route.js` | `POST` 校验 `captureId` + 风险同意版本 → 建/更新连接 | 唯一写 `providerConnections` 的入口；缺任一参数 400 |
| `src/app/(dashboard)/dashboard/providers/components/TeleagentConnectModal.js` | 选择页 + A/A2/B 三套状态机 + 共用复核页 | 见 §1.7 |

### 1.2 宿主侧修改

| 文件 | 改什么 | 为什么必须改这里 |
|---|---|---|
| `src/shared/constants/teleaiProviders.js` | `TELEAGENT_PROVIDER` 的 `authHint` 改写为双路径；`TELEAGENT_PROVIDER_MODELS` 改为引用引擎目录常量并带 `version/source/reviewedAt`；B5 时把 `teleagent` 加入 `LOCAL_CHAT_MODEL_PROVIDERS`（`:73`） | 现状 `:73` 故意排除 TeleAgent，`:70-72` 注释写明「没有聊天适配器」；不在这里翻转，`/v1/models` 永远不输出 |
| `src/shared/constants/providers.js` | 不改逻辑；仅确认 `WEB_COOKIE_PROVIDERS` 追加（`:85`）与 `AI_PROVIDERS`（`:119`）仍能带出新字段 | 避免误动分类导致卡片搬家 |
| `src/app/api/providers/route.js` | `:78-113` 脱敏名单加 `psd.portalToken`/`psd.operToken`；新增布尔 `hasTeleagentSso`/`hasTeleagentPortal` | 现状只删 `mimoPassToken`/meoo 两个键；`portalToken` 会被原样回给仪表盘（TA-REQ-010 验收项 2） |
| `src/app/api/providers/[id]/route.js` | `toSafeConnection`（`:78-97`）同步同上 | 单条详情是另一个泄露口 |
| `src/app/api/providers/validate/route.js` | `:287-300` 拆成「门户探活」+「SSO 存在性」两段判定，缺 SSO 明确文案 | 现状把粘贴值一律当 operationToken 探活，无法表达缺 SSO |
| `src/app/api/providers/[id]/test/testUtils.js` | `:1689` 同上 | 详情页「测试连接」走这里 |
| `src/sse/services/teleagentCheckin.js` | 删除 operationToken→聊天 JWT 的续期调用（`:200-230`、`:298-318`）；`APP_VERSION`（`:29`）改为读 psd/常量；deviceId 改读 psd；`parseTeleagentCredential` 增加「分辨 SSO JWT 与门户 token」 | 该文件是 TA-REQ-003/004/005 的全部现状冲突点（三处） |
| `src/sse/services/tokenRefresh.js` | `checkAndRefreshToken`（`:380`）在 `_refreshProviderCredentials`（`:421`）之前加 `provider === "teleagent"` 分支，委托 `getExecutor("teleagent").refreshCredentials()` | 引擎 `oauthCredentialManager.js` 是白名单外文件，宿主要主动刷新只能在宿主分支委派，避免两套刷新实现 |
| `src/sse/handlers/chat.js` | `handleSingleModelChat`（`:342`）内加三处闸门：模型白名单（`:343` 之后）、限流（`:501` 之后）、错误 remap（`:640` 之后） | 直连与 combo 座位都收敛到 `handleSingleModelChat`（`:195`、`:244`、`:413` 全部指向它），这是唯一同时覆盖两条路径的宿主位置 |
| `src/app/api/v1/models/route.js` | `:703` 循环内对 `providerId === "teleagent"` 增加「无 SSO 则跳过」；`disabledModels` 已在公共路径 | 现状只要连接 active 就输出目录，会把「仅签到」账号的模型列成可调（TA-REQ-006） |
| `src/app/(dashboard)/dashboard/providers/[id]/page.js` | `:219-247` `triggerAddConnection` 对 `teleagent` 打开 `TeleagentConnectModal`；`:504-507` 保持 `isOAuth/supportsApiKeyAuth` 为假；模型区加「仅签到」标注；加重授权入口 | 现状落到通用 `AddApiKeyModal`，无路径选择、无强制风险同意 |
| `src/app/(dashboard)/dashboard/providers/[id]/ConnectionRow.js` | 加「仅签到」「已封禁」「冷却中」徽标；重授权按钮状态机；签到按钮在封禁态置灰 | 现只有签到按钮（`:813`） |
| `src/app/api/usage/[connectionId]/teleagent-checkin/route.js` | 封禁/凭据不可读时短路，不发上游请求 | 设计 §8.1 要求 40109/40110 后停止签到 |
| `src/app/api/providers/route.js` POST | 不改判定；但**新流程不再走它**，由 `commit/route.js` 直接 `createProviderConnection` | 避免 POST 的 webCookie 强制 `authType:"cookie"`（`:141-159`）与 stash 语义打架 |
| `src/lib/db/migrations/015-teleagent-credentials.js` + `migrations/index.js` | 新增 v15 数据迁移 | 见 §4.3 |
| `src/app/api/cookie-sites/cookieSiteRegistry.js` | 增 `teleagent` 条目（`loginUrl: https://agent.teleai.com.cn/teleagent`），但**捕获目标不是** `/api/cookie-sites/teleagent` | 会话池靠这张表决定开窗与站点名；落库出口换成 stash（见 D-I-08） |

### 1.3 引擎侧（`open-sse/`，需 S0-a 签字）

> 本节每一行都要单独回答「为什么不能放宿主」。判定命令：`npm run check:open-sse`。

#### (1) `open-sse/config/teleagentConfig.js`（新增）

内容：网关基址 `https://agent.teleai.com.cn/superCowork/sapi`、聊天路径 `/api/v1/chat/completions`、token-refresh 路径、必需 header 名与 `signVersion`、默认 `appVersion`、`pathPrefixAssert = "/superCowork/sapi"`、模型目录（含 `version/source/reviewedAt`）、限流与熔断常量、`retry` 覆盖（TeleAgent 取 0）、超时常量。

**为什么不能放宿主**

1. `open-sse/config/` 被 `AGENTS.md` §3 定为**唯一常量来源**（"禁止在别处硬编码模型名、超时、上限"），限流/超时写进 `src/` 是规则违规。
2. 模型目录必须被 registry（引擎）和宿主详情页同时读；如果目录放 `src/`，registry 就得 `import` 宿主，直接违反「引擎不反向依赖 src」（`providers/index.js` 只 `import` registry 与 config 即为例证）。
3. 宿主 `src/shared/constants/teleaiProviders.js` 已经被 `providers.js:2` 的 REGISTRY 引入链路复用，宿主从 `open-sse/config` 读常量是既有且唯一合法方向。

#### (2) `open-sse/providers/registry/teleagent.js`（新增）

内容：`id:"teleagent"`、`alias:"teleagent"`、`category:"webCookie"`、`authType:"cookie"`、`display`（含 `deprecationNotice:"RISK_NOTICE"`）、`transport{baseUrl, format:"openai", executor:"teleagent", timeoutMs, retry:{429:{attempts:0},...}, headers}`、`models`（引用 `teleagentConfig`）。

**为什么不能放宿主**

1. `PROVIDERS`/`PROVIDER_MODELS`/`PROVIDER_OAUTH` 是 `providers/index.js:31-49` 在 **import 期** 从 `REGISTRY` 编译出的常量对象，没有运行时注册 API。宿主无法「注册一个条目」，只能在每次取 executor 前打补丁。
2. 宿主补丁会导致 `DefaultExecutor` 构造取 `PROVIDERS[provider] || PROVIDERS.openai`（`default.js:72-75`），把 OpenAI 的 `timeoutMs/retry/format` 借给 TeleAgent——超时与重试次数直接变成风控变量。
3. `PROVIDER_MODELS[alias]` 缺失时，`/v1/models`（`route.js:712-717`）与 `model.js` 的 alias 表都要另开宿主分支，三处各写一份目录正是设计 §7.1 明令禁止的。

#### (3) `open-sse/executors/teleagent.js`（新增）

内容：`TeleagentExecutor extends BaseExecutor`；`buildUrl()` 断言 pathname 前缀；`buildHeaders()` 做两段 HMAC 与全部必需头；`refreshCredentials()` 调 token-refresh；`parseError()` 输出五类错误的结构化结果；`noAuth=false`。

**为什么不能放宿主（三条硬理由，任一成立即不可放）**

1. **序列化边界**：宿主只拿到 `handleChatCore` 之前的原始 body（`chat.js:574`）；翻译发生在 `chatCore.js` 内部（`:248` 附近），宿主看不到最终 body，更无法保证 `JSON.stringify` 与 `base.js:193` 逐字节一致。签名对象错位 = 全量 401，且错误信息只会说「签名不匹配」。
2. **每次尝试的 nonce**：`base.js:174-201` 是「每个 urlIndex 重新 `buildUrl` + `buildHeaders`」的循环，429/5xx 重试会重新签一次。宿主签一次只能给整个循环用同一个 nonce/ts，重放保护会直接拒。
3. **宿主没有执行器注入口**：`getExecutor` 只读 `executors/index.js:50-118` 的内部 map（`:122-126` 找不到就懒建 `DefaultExecutor`）。不新增条目，TeleAgent 永远走通用执行器，签名头不会被加。

补充：错误分类唯一 hook 是 `open-sse/utils/error.js:155-173` 的 `executor.parseError(response, bodyText)`，只有执行器能挂。

#### (4) `open-sse/executors/index.js`（修改，+3 行）

`import { TeleagentExecutor } from "./teleagent.js";`、map 里加 `teleagent: new TeleagentExecutor()`、`export` 里加一行。

**为什么不能放宿主**：同 (3) 第 3 条，map 是模块级常量，没有注册 API。改动仅 3 行，不重排 import、不改注释（`open-sse/AGENTS.md` 要求）。

#### (5) 连带必改的边界元数据（同一次签字内）

| 文件 | 改什么 | 不改成什么 |
|---|---|---|
| `scripts/check-open-sse-boundary.mjs` | `OPEN_SSE_WHITELIST` 增 4 条，带日期与签字说明 | 闸门直接 FAIL，CI 红，等于不能提交 |
| 根 `AGENTS.md` §1 | 白名单清单同步 4 条 + 本次授权说明 | 文档与脚本不一致，下一个人会按文档误判 |
| `open-sse/AGENTS.md` | 白名单清单同步 4 条 | 同上 |
| `open-sse/providers/registry/index.js` | **脚本重生成**，禁止手改：`node scripts/generate-registry-index.mjs` | 下次生成被覆盖，import 顺序漂移 |

### 1.4 桌面壳（路径 A）

| 文件 | 改什么 |
|---|---|
| `desktop/main.js` | `openSiteLoginWindow`（`:823`）：`site.autoCapture` 为真时，追加 2 秒轮询 `ses.cookies.get({})`，命中 `operationToken` 后再等 ≤10 秒补 SSO JWT，命中即收割 + 关窗；收割出口对 `teleagent` 改走 `POST /api/oauth/teleagent/session-capture`（入 stash），不再走 `/api/cookie-sites/<site>`；关窗收割（`:849-861`）保留为兜底 |
| `desktop/preload-container.js` | 不改：`sessionPool.login/onCaptured`（`:20-32`）已够用 |
| `src/app/api/cookie-sites/cookieSiteRegistry.js` | 增 `teleagent`，并新增可选字段 `captureSink: "teleagent-stash"` |

**为什么改桌面壳而不是宿主**：HttpOnly Cookie 只有 `ses.cookies.get({})` 能读，浏览器 JS 永远读不到（设计 §3.2 的 `http_only` 分支就是为纯浏览器准备的降级）。这是能力边界，不是便利问题。

### 1.5 路径 B（本机读取）落点

`src/sse/services/teleagentDesktop.js`：候选路径表按设计 §4.2/§4.3；解密依赖注入：

```js
// 形态（不是最终代码）
export async function readTeleagentDesktop({ platform, fs, decrypt, paths }) {
  return { code, credentials };
}
```

- `decrypt` 由调用方注入：生产用 `safeStorage`/DPAPI/`security`，测试注入假实现 → 解密分支可以被单测，且不依赖本机是否装了客户端。
- Cookie 库回退：复制到 `0600` 临时文件 → `node:sqlite` 只读 → 立即删除（对齐 `open-sse/shared/mimoAccount.js:110-208` 的既有做法与 `DESKTOP_LOCKED` 语义）。
- 探测只读，不复制、不缓存超过 30 秒（设计 §2.3）。

### 1.6 路径 B 的返回码（实现契约）

| code | 触发 | 是否自动切路径 |
|---|---|---|
| `DESKTOP_NOT_FOUND` | 候选路径均不存在 | 否 |
| `DESKTOP_LOCKED` | 文件被独占（`EBUSY`/`EPERM`） | 否 |
| `DESKTOP_DECRYPT_FAILED` | Keychain/DPAPI 不可用、密文前缀不匹配 | 否 |
| `DESKTOP_INCOMPLETE` | 有文件但缺 `operationToken` | 否 |
| `SSO_MISSING` | 有门户、无 SSO（不算错误） | 否（允许半连接） |
| `VERIFY_FAILED` | 门户探活 401/4001 | 否 |

**任何一条都不允许触发另一条路径**（TA-REQ-002 边界项，ACC-TA-018）。

### 1.7 前端挂载点

- `TeleagentConnectModal` 只在 `open` 时挂载，卸载即丢状态（对齐 `LingxiCaptureModal.js:11-13` 的挂载契约）。
- 选择页未勾选风险时两张卡片 `disabled`；未选中任何路径（无默认选中）。
- A 失败态底部固定三按钮：`重试` / `改用从本机客户端读取` / `粘贴凭据`；B 失败态为 `重试` / `改用浏览器登录` / `粘贴凭据`。一键切换只切状态机，不清风险同意。
- 「粘贴凭据」不占主路径卡，常驻底部，提交到同一个 `commit`。

---

## 2. 分层实现顺序

每一步都写清「做完能验什么」。**跨步骤不可提交的，明确标注。**

### B0 门禁与协议核对（不写业务代码）

- 产出：§1.3 签字；§3.7 四条协议假设的核对记录（真机抓一次登录 + 一次聊天，记录 header 名、ts 位数、签名长度与字符集）。
- 验证：签字记录入库；核对记录写成 `docs/zh-CN/teleagent-protocol-capture.md`（含抓包时间、appVersion、脱敏截图/字段）。
- 依赖：无。**未完成不得进入 B4。**

### B1 注册表与供应商常量

- 改动：`open-sse/config/teleagentConfig.js`、`open-sse/providers/registry/teleagent.js`、重生成 `registry/index.js`、（B4 才用但先建）`executors/index.js` 占位不提交；白名单三件套（脚本 + 两份 AGENTS）同提交。
- 做完能验：
  1. `node -e "import('./open-sse/config/providers.js').then(m=>console.log(m.PROVIDERS.teleagent))"` 打出 baseUrl/format/timeout/retry；
  2. `PROVIDER_MODELS.teleagent` 条数 = 目录条数；
  3. `node scripts/audit-capabilities.mjs --check`（先加 ALLOWLIST，见 §6.4）通过；
  4. `node tests/__baseline__/verify-providers.mjs` 需 `--snapshot` 重基，diff 只应出现 `+ provider added: teleagent`。
- 可独立提交：**是**（不接聊天，只多一个无 executor 的供应商条目；`/v1/models` 仍不输出，因为 §1.2 的开关还没翻）。
- 依赖：B0。

### B2 凭据字段与存储迁移

- 改动：字段契约（§4.1）落地到 `commit` 的写入格式与 `parseTeleagentCredential`；迁移 `015`；脱敏两处；导出/导入携带新字段。
- 做完能验：
  1. 造三种旧行（正常门户 / 门户当 JWT / 加密不可读）跑迁移，断言 §4.3 三种结果；
  2. 迁移重复执行不改变任何字节（幂等）；
  3. `GET /api/providers` 与 `/api/providers/[id]` 都无 `portalToken/operToken`；
  4. `sqlite3` 全文 grep 两个 token 原文无命中。
- 可独立提交：**是**（纯数据层 + 脱敏，不影响现有签到）。
- 依赖：B1（字段名与常量）。

### B3 双路径获取（可再拆 3 个提交）

- B3a「粘贴凭据结构化」：`parseTeleagentCredential` 分辨 SSO/门户；`commit` 支持 `authMethod:"paste"`。
  - 验：粘 `operationToken=...; operToken=...; userId=...` 与裸 JWT 两种输入，落库字段正确；只给门户时 `hasTeleagentSso=false`。
- B3b「路径 B 本机读取」：`teleagentDesktop.js` + `desktop-probe` + `desktop-import`。
  - 验：伪造临时目录/密文 → 六个返回码逐条命中；`decrypt` 注入假实现覆盖成功分支；`DESKTOP_*` 失败后 `providerConnections` 无新增行、无窗口打开。
- B3c「路径 A 浏览器会话」：会话池注册 + stash + `capture-init/capture/session-capture/capture-status`。
  - 验：stash 10 分钟 TTL、`take` 后不可复用、进程重启即失效；取消后无新增行；`capture-status` 只回脱敏账号。
- 可独立提交：B3a 是；B3b/B3c 各自是（互不依赖，只共享 stash）。
- 依赖：B2。

### B4 执行器与签名

- 改动：`open-sse/executors/teleagent.js` + `executors/index.js` 3 行。
- 做完能验：
  1. `signTeleagent()` 对固定输入的 golden vector 逐字节相等（fixture 见 §6.1）；
  2. 拦截 `fetch` 后反算签名 = 实际收到的签名（这条是核心，证明「签的就是发的」）；
  3. 伪造 502 触发重试 → 两次请求的 `Nonce`/`Timestamp` 不同；
  4. pathname 不以 `/superCowork/sapi` 开头时抛错，且不会被吞成 502。
- 可独立提交：**是**（此时还没有任何入口能建带 SSO 的连接，等于暗装；也可与 B5 合并）。
- 依赖：B0、B1。

### B5 模型目录对齐

- 改动：`LOCAL_CHAT_MODEL_PROVIDERS` 加 `teleagent`；`models/route.js` 的 SSO 过滤；`chat.js` 的模型白名单（未命中 → 404 `model_not_found`，不透传）。
- 做完能验：
  1. 仅门户连接 → `/v1/models` 无 teleagent；
  2. 有 SSO 连接 → 出现 5 个 `teleagent/*`；
  3. `disabledModels` 禁用后列表与调用同时拒绝；
  4. 请求 `teleagent/unknown-model` → 404 且上游零请求（用 stub fetch 断言未被调用）。
- 可独立提交：是。
- 依赖：B1（目录）、B2（SSO 字段判定）。

### B6 错误映射与风控

- 改动：`teleagentErrors.js`、`teleagentRateLimit.js`、`chat.js` 三处闸门、`parseError`（引擎侧已在 B4 落地则此处只补映射表）、签到短路。
- 做完能验：
  1. 五类 fixture 响应 → 状态码/`type`/`code`/文案逐条断言（§5.4 表）；
  2. 402 带重置时间 → `Retry-After` 存在；
  3. 并发 5 个请求（上限 2）→ 第 3 个起 429 且 `markAccountUnavailable` 未被调用（spy 断言）；
  4. 连续 3 次 401 → 第 4 次在 acquire 阶段直接 `needs-reauth`，上游零请求。
- 可独立提交：是。
- 依赖：B4（真实状态来源）、B5（`model_not_allowed` 与 404 的分工）。

### B7 UI

- 改动：`TeleagentConnectModal`、详情页挂载、ConnectionRow 徽标、重授权入口、模型区标注。
- 做完能验：ACC-TA-013/014/015/018/020/021 的手动清单（§6.2）；前端不出现任何 token 明文。
- 可独立提交：是。
- 依赖：B3（接口）、B6（错误文案）。

**依赖图**

```
B0 ─→ B1 ─→ B2 ─→ B3a/B3b/B3c ─┐
        └──→ B4 ─→ B6 ──────────┼─→ B7
        └──→ B5 ─────────────────┘
```

---

## 3. 签名与设备标识

### 3.1 放在哪一层

| 环节 | 位置 | 说明 |
|---|---|---|
| 组装 header + 两段 HMAC | `open-sse/executors/teleagent.js` → `buildHeaders(credentials, stream, url, model, body)` | 该函数签名的第 5 个参数就是**翻译后**的 body（`base.js:179` 调用时传 `transformedBody`），第 3 个参数是本次尝试的最终 URL |
| 调用时序 | `base.js:174` 循环 → `:175` `buildUrl` → `:176` `transformRequest` → `:179` `buildHeaders` → `:193` `JSON.stringify` → `:196` fetch | 每次重试都完整走一遍，nonce/ts 天然 per-attempt |
| 取 token | `credentials.accessToken`（SSO JWT）；门户 token 只在 `credentials.providerSpecificData.portalToken` | `auth.js:870-900` 已经把整份 psd 透传给执行器 |
| 网关 apiKey | `teleagentConfig.GATEWAY_API_KEY`，支持 `process.env.TELEAGENT_GATEWAY_API_KEY` 覆盖 | 属于引擎常量（D-14），**不进**用户字段、不进日志 |

**不允许**在 `src/sse/services/*` 里预签好 header 再塞进 `runtimeTransport.headers`：`runtimeTransport` 的 header 是静态对象（`default.js:165`），没有 body 也不参与重试循环。

### 3.2 两段 HMAC 规范

```text
输入（全部为字符串，UTF-8）：
  token      = SSO JWT（X-Token 的值）
  installId  = psd.installId（UUID 形状）
  deviceId   = psd.deviceId（12 hex）
  appVersion = psd.appVersion（默认取 config）
  method     = "POST"
  pathname   = new URL(url).pathname        // 必须含 /superCowork/sapi
  bodyStr    = JSON.stringify(transformedBody)
  ts         = Math.floor(Date.now() / 1000)  // 见 D-16：单位待真机核对
  nonce      = crypto.randomUUID()

第一段：key = JWT 第三段（accessToken.split(".")[2]）
  m1 = `superagent-auth-v1/{token}/{installId}/{ts}/{nonce}`
  s1 = HMAC-SHA256(key=k1, msg=m1)            // 编码见 D-16：十六进制假定

第二段：key = s1
  m2 = `superagent-auth-v1\n{method}\n{pathname}\n{ts}\n{nonce}\n{appVersion}\n{sha256hex(bodyStr)}`
  s2 = HMAC-SHA256(key=s1, msg=m2)
```

- 两段都导出成**纯函数** `signTeleagent({...})`，从 `executors/teleagent.js` 具名导出，供单测直接调用（不经过 HTTP）。
- 摘要编码、ts 单位、`sha256hex(bodyStr)` 是否小写，各自收敛为 `teleagentConfig` 上的一个常量（`DIGEST_ENCODING`/`TS_UNIT`/`HASH_CASE`），核对结果只需改一处。
- 失败即抛：`accessToken` 不足三段、`installId` 缺失、`pathname` 前缀不符——**不要**降级成「不带签名发出去」。

### 3.3 必需请求头（实现清单）

| Header | 值 | 来源 | 缺失时 |
|---|---|---|---|
| `Authorization` | `Bearer <网关 apiKey>` | config/env | 启动即抛（配置错误，不是连接错误） |
| `X-Token` | SSO JWT | `credentials.accessToken` | 抛 `TELEAGENT_SSO_MISSING` |
| `X-App-Version` | `psd.appVersion \|\| config.defaultAppVersion` | psd | 用默认值 |
| `X-Route-Target` | `ops-gateway` | config 常量 | — |
| `X-SuperAgent-Device-Id` | `psd.deviceId` | psd | 抛 `TELEAGENT_DEVICE_ID_MISSING` |
| `X-SuperAgent-Install-Id` | `psd.installId` | psd | 同上 |
| `X-SuperAgent-Timestamp` | `ts` | 本次尝试 | — |
| `X-SuperAgent-Nonce` | `nonce` | 本次尝试 | — |
| `X-SuperAgent-Signature` | `s2` | 两段 HMAC | — |
| `X-SuperAgent-Sign-Version` | `v1` | config 常量 | — |
| `X-Teleai-Run-Unit-Type` | `agent_loop` | config 常量 | — |
| `Content-Type` | `application/json` | 固定 | — |
| `Accept` | `text/event-stream`（stream 时） | `stream` 参数 | — |

网关 URL：`https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions`；`registry.transport.baseUrl` 必须**完整**（`DefaultExecutor` 那条「baseUrl 已完整就不拼 `/chat/completions`」的规则不适用于专用执行器，`buildUrl` 直接返回 config 拼好的地址）。

### 3.4 body 序列化一致性的三条保证

签名用的是 `JSON.stringify(body)`，发送用的是 `base.js:193` 的 `JSON.stringify(transformedBody)`。两者是**同一个对象**、同一个函数，因此逐字节相同，前提是三条不变式：

1. **不在 `buildHeaders` 之后改 body**。`buildHeaders` 只读不写；任何字段裁剪/补全必须放在 `transformRequest`（`base.js:176`，在 `buildHeaders` 之前）。
2. **`transformRequest` 返回对象不带 `toJSON`、不返回 getter/proxy**。`base.js` 每次尝试都会重新调一次 `transformRequest`，若它有随机性（时间戳字段、随机 id），两次 stringify 就会不同。TeleAgent 的 `transformRequest` 只做「原样返回 + 必要字段校验」，禁止注入任何动态字段。
3. **不依赖 key 顺序的稳定性，而是依赖同一对象**。不做排序、不做重排；签名与发送读同一份内存对象即可。

把它变成回归断言的方式（不是口头约定）：单测里 stub `globalThis.fetch`，捕获执行器实际发出的 `(url, init)`，然后用 `init.body` 重新算 `s2`，断言与 `init.headers["X-SuperAgent-Signature"]` 相等。**只要有人以后在 `buildHeaders` 与 fetch 之间插入改写，这条测试立刻变红。**

### 3.5 设备标识

优先级（从高到低）：

1. 该连接已有的 `psd.deviceId` / `psd.installId`；
2. 路径 B 读到的客户端值；
3. 账号派生：`deviceId = sha256("teleagent-device:v1:" + accountKey).slice(0,12)`，`installId = uuidFromSha256("teleagent-install:v1:" + accountKey)`，`accountKey = psd.portalUserId || JWT.sub`。

规则：重新授权、换路径、改名称/优先级、重启、导出导入**一律复用**；同账号再连接**归并更新同一行**（按 `portalUserId` 匹配），不产生第二个设备身份；v1 不提供重置入口。

实现位置：`src/sse/services/teleagentIdentity.js`（生成/复用）+ `commit/route.js`（写入）。执行器只读，不生成（避免每次请求算一次）。

### 3.6 签名路径的失败模式

| 场景 | 行为 | 用户看到 |
|---|---|---|
| 缺 SSO JWT | 执行器抛 `TELEAGENT_SSO_MISSING` | 「该连接只有门户凭据（仅签到），聊天需用浏览器登录或客户端导入补全」 |
| 缺 deviceId/installId | 执行器抛对应码 | 「连接缺少设备标识，请重新添加连接」 |
| pathname 前缀不符 | 执行器抛错（配置错误） | 「上游地址配置异常」+ 日志给完整 URL |
| 网关 apiKey 缺失 | 首次请求即抛 | 500 + 日志「gateway key not configured」 |
| 时钟偏移 > 容差（上游 401） | 映射为「协议/版本不匹配」类 | 「本机时间与上游偏差过大，请校准系统时间」（见 §7 R-04） |

### 3.7 必须真机核对的四条（D-16）

1. `X-SuperAgent-Timestamp` 是秒还是毫秒；上游容差窗口多大；
2. 第一段 HMAC 结果用 hex 还是 base64（影响第二段的 key 字节）；
3. 第一段 payload 里的 `{token}` 是 SSO JWT 还是网关 apiKey；
4. 网关 apiKey 的合法来源（客户端内置常量？设备注册下发？），以及它是否会随 `appVersion` 变化。

前三条任一错 → 全量 401/`40104`；第四条错 → 合规风险。核对方式：抓一次真实客户端请求，把 header 与 body 记录成 fixture（只记签名长度/字符集，不记 token 原文）。

---

## 4. 数据与迁移

### 4.1 字段契约（全部落在 `providerConnections.data`）

| 字段 | 层级 | 加密 | 来源 | 可改 | UI |
|---|---|---|---|---|---|
| `accessToken` | 顶层 | 是（`CONNECTION_SECRET_FIELDS`） | SSO JWT | 否 | 只显示「已获取」 |
| `expiresAt` | 顶层 | 否 | JWT `exp` | 否 | 只读 |
| `apiKey` | 顶层 | 是 | 由门户三件派生（兼容签到/导出） | 否 | 不显示 |
| `psd.portalToken` | psd | 是（键名含 `token`） | 门户 Cookie / token.json | 否 | 只显示「已获取」 |
| `psd.operToken` | psd | 是 | 同上 | 否 | 否 |
| `psd.portalUserId` | psd | 否 | JWT/Cookie | 否 | 脱敏显示 |
| `psd.deviceId` | psd | 否 | §3.5 | 否 | 「已生成」 |
| `psd.installId` | psd | 否 | §3.5 | 否 | 否 |
| `psd.appVersion` | psd | 否 | 默认/客户端 | 是（校验） | 高级里可改 |
| `psd.authMethod` | psd | 否 | `browser-session`/`browser-bookmarklet`/`desktop-import`/`paste` | 否 | 徽标 |
| `psd.riskNotice` | psd | 否 | `{version, agreedAt, source, renewedAt?}` | 否 | 摘要 |
| `psd.teleagentBan` | psd | 否 | `{code, at}`，仅 40109/40110 | 否 | 「已封禁」 |
| `psd.teleagentAuthFailedAt` | psd | 否 | 连续 401 熔断时间 | 否 | 「需重新授权」 |
| `psd.legacyPortalAsChat` | psd | 否 | 迁移 015 标记 | 否 | 「需重新授权」 |

约定：读一律走一个 `readTeleagentCredential(connection)`（宿主导出，签到/校验/执行器共用），禁止「Cookie 串一套、字段一套」。

### 4.2 表结构：**不变**

`providerConnections` 的固定列只有 `id/provider/authType/name/email/priority/isActive/data/createdAt/updatedAt`（`src/lib/db/schema.js:34-52`），其余全在 `data` JSON；读写都经 `connectionsRepo.js:49-99` 透明加解密。因此：

- 不新增列、不新增表、不改 `schema.js`；
- 新字段天然被加密覆盖（顶层 4 个字段 + psd 键名正则 `/(token|secret|password|cookie|credential|api[-_]?key|proxyurl)/i`，`credentialCipher.js:46,53`）；
- 「导出/导入/备份同时携带两者」由现有 transfer 机制自动满足，只需确认新键不被过滤。

### 4.3 迁移 `015-teleagent-credentials`

- 版本：`version: 15`；注册到 `src/lib/db/migrations/index.js` 的 `MIGRATIONS`。
- 幂等：只在该行缺字段时写入；重复执行零字节变化。
- 不打印任何 token（含截断/哈希），只记行数与分支计数。

**三类旧行的处理**

| 旧行形态 | 判定 | 迁移动作 |
|---|---|---|
| 正常：`apiKey` 是门户 Cookie，`psd.portalToken` 缺 | `parseTeleagentCredential(apiKey)` 得到 operationToken | 补 `portalToken/operToken/portalUserId/authMethod="paste-legacy"`；补 `deviceId/installId/appVersion` |
| 危险：`accessToken` 其实是门户 token（`apiKey` 解析出的值与之相同，或 `accessToken` 不含两个 `.`） | 上述任一 | 把值移入 `psd.portalToken`（若缺）；**清空 `accessToken`**；置 `psd.legacyPortalAsChat=true`；不写 `riskNotice` |
| 不可读：`credentialCipher` 解密失败 | `rowToConn` 已降级 `testStatus:"unavailable"`（`connectionsRepo.js:53-64`） | **跳过不动**（写回会抹掉密文；`restoreUnreadableCredentials` 已保证不被写空） |

第二类是本次迁移的核心：现状 `teleagentCheckin.js:200-230` 会把门户 token 当聊天 JWT 往 `/superCowork/sapi` 送，迁移后这类连接直接进入「需重新授权」，而不是继续用错误凭据打上游。

### 4.4 `operationToken` 与 SSO JWT 分离后，旧逻辑下线清单

| # | 位置 | 现状 | 下线方式 |
|---|---|---|---|
| 1 | `teleagentCheckin.js:200-230` `refreshTeleagentToken(operationToken)` | 用门户 token 当 `X-Token` 调 `/cowork/auth/token-refresh`，把返回值写回连接 | 删除该函数；聊天 JWT 续期改由 `executor.refreshCredentials()`（`X-Token` = SSO JWT） |
| 2 | `teleagentCheckin.js:298-318` 签到 401 → 自动续期重试 | 续期成功后 `buildCredentialCookieString` 覆盖 `apiKey` | 删除续期分支；门户过期直接失败并点名 `operationToken`，提示重新授权 |
| 3 | `validate/route.js:288-300`、`testUtils.js:1689` | 粘贴值一律按门户探活，无法表达缺 SSO | 拆两段判定；只缺 SSO 时 `valid:true` + `warnings:["SSO missing"]` |
| 4 | `tokenRefresh.js:421` 主动刷新 | 走引擎 `_refreshProviderCredentials`，TeleAgent 无分支 → 永不主动刷新 | 宿主加 `teleagent` 分支委派执行器；引擎侧不新增分支 |
| 5 | `chat.js:558` 刷新后 `accessToken` 用于请求 | 若 `accessToken` 是门户 token 会直接送出 | 执行器在组装头之前校验 JWT 形状（三段），不符即抛 `TELEAGENT_SSO_MISSING` |

兼容保留：`apiKey` 仍写门户 Cookie 串（签到、导出、旧 UI 依赖），但它**只写不读**；所有读取以结构化字段为准。

### 4.5 脱敏与导出

- `GET /api/providers`、`GET /api/providers/[id]` 都删 `psd.portalToken`/`psd.operToken`，回 `hasTeleagentSso`/`hasTeleagentPortal` 布尔。
- 请求详情、错误文案、日志、导出文件名：不得出现 `accessToken`/`portalToken`/`apiKey` 原文（验收 ACC-TA-004 用 grep 判定）。
- 错误文案只允许出现「哪一类凭据缺失」，不允许出现凭据片段。

---

## 5. 风控与降级

### 5.1 三个闸门写在哪

| 闸门 | 模块 | 调用点 | 作用域 |
|---|---|---|---|
| 并发上限 | `src/sse/services/teleagentRateLimit.js` | `chat.js` `handleSingleModelChat`，`getProviderCredentials` 成功后、`checkAndRefreshToken` 之前 acquire；`handleChatCore` 返回后 release | 每 `connectionId` |
| 每分钟上限 | 同上（滑动窗口） | 同上 | 每 `connectionId` |
| 连续 401 熔断 | 同上 + `teleagentErrors.js` | `result.status === 401` 时累计；达阈值写 `psd.teleagentAuthFailedAt` + `markConnectionNeedsReauth` | 每 `connectionId` |
| 模型白名单 | `chat.js`（解析后立刻判） | `getModelInfo` 之后 | 全局目录 |

为什么必须在 `handleSingleModelChat`：直连（`:323`）与 combo 每个座位（`:244`/`:413`）都从这里进入，这是唯一能同时罩住两条路径、又能拿到 `connectionId` 的宿主位置。引擎层（`base.js` 的重试循环）不感知账号，放那里只会有「每尝试一次扣一次额度」的反向效果。

### 5.2 常量（`open-sse/config/teleagentConfig.js`）

| 常量 | 建议默认 | 说明 |
|---|---|---|
| `MAX_CONCURRENT_PER_CONNECTION` | 2 | 与官方客户端并发观感一致，先保守 |
| `MAX_PER_MINUTE_PER_CONNECTION` | 20 | 每分钟请求数硬上限 |
| `MIN_INTERVAL_MS` | 200 | 同连接两次请求最小间隔（挡双击连发） |
| `BREAKER_401_THRESHOLD` | 3 | 连续 401 次数 |
| `BREAKER_401_COOLDOWN_MS` | 10 分钟 | 熔断期内直接快速失败 |
| `transport.retry`（429/5xx） | 0 次 | 网关侧重试由上层 fallback 决定，执行器内不自造风暴 |

### 5.3 超限时返回什么

**限流（并发/分钟）**

```json
HTTP 429
Retry-After: <剩余秒>
{
  "error": {
    "type": "rate_limit_error",
    "code": "rate_limit_exceeded",
    "message": "[teleagent/<model>] local TeleAgent limit reached (2 concurrent / 20 per minute). This is a 10Router-side guard, not an upstream quota; retry in <n>s."
  }
}
```

- 必须显式说明「本地限流」，否则用户会去查积分。
- **不**调用 `markAccountUnavailable`，**不**写账号冷却、**不**扣模型锁（否则会污染账号状态、把本地限流误当成上游 429）。
- **不**触发 combo 换号（换号 = 在风控期内制造更多账号的并发，正是要避免的）。

**熔断（连续 401）**

```json
HTTP 401
{ "error": { "type": "authentication_error", "code": "invalid_api_key",
  "message": "TeleAgent 登录已过期（SSO JWT 无效，连续 3 次）。已停止自动重试，请点「重新授权」；门户签到凭据不受影响。" } }
```

同时 `testStatus` → `needs-reauth`，仪表盘行显示「需重新授权」，熔断窗口内请求在 acquire 阶段直接返回，上游零请求。

### 5.4 五类错误映射（`teleagentErrors.js` + `parseError`）

| 类 | 上游信号 | `/v1` | 连接状态 | 重试 |
|---|---|---|---|---|
| 凭据无效/过期 | 401；`40101/40108/40112/40116`；门户 `4001` | 401 `authentication_error/invalid_api_key` | `needs-reauth` | 先刷一次 SSO，失败不再重试 |
| 协议/版本不匹配 | `40104`（是否有其他码待 D-17 核对） | 401 `authentication_error/protocol_mismatch` | `needs-reauth`（附 appVersion） | 不重试 |
| 无该模型权限 | 403 带 model/permission；404；400 model not supported；本地白名单未命中 | 403 `permission_error/model_not_allowed`（本地未命中 → 404 `model_not_found`） | 模型锁（不锁账号） | 不重试 |
| 额度用尽 | 402；`4029`；403 文案含积分不足 | 402 `billing_error/payment_required` | 冷却 30 分钟 | 不立即重试 |
| 风控/账号受限 | 40109 封禁；40110 停用；40105 疑似攻击 | 403 `permission_error/account_restricted` | 40109/40110 终态禁用（签到也停）；40105 渠道级冷却 10 分钟 | 不重试 |
| 上游临时故障 | 5xx/超时/429 | 502/504/503；429 `rate_limit_exceeded` | 冷却 30 秒（429 按 `Retry-After`，上限 30 分钟） | 最多 2 次退避 |

注意：通用 `ERROR_TYPES`（`open-sse/config/errorConfig.js:2-17`）把 403 固定映射为 `insufficient_quota`，所以 TeleAgent 必须**在宿主 remap 时重建响应体**，不能只改 message——否则 `type/code` 仍是错的。

### 5.5 明确不做的三件事

1. 不做自动跨供应商换号来掩盖 TeleAgent 额度问题（TA-REQ-007 边界）；只有用户显式配置的 combo 才允许顺位。
2. 不做每日自动目录探测（参考实现记录合成探测导致封号）；只允许用户手动「测试模型」。
3. 不提供「重置设备标识」入口（v1）。

---

## 6. 测试策略

### 6.1 能完全用 mock 验到的（CI 必跑）

| 目标 | 测试文件（建议命名） | 断言要点 |
|---|---|---|
| 两段 HMAC 正确性 | `tests/unit/teleagent-signing.test.js` | 固定输入 → golden vector 全等；改动 body 任一字节 → 签名变 |
| **签名与实际发送一致** | 同上 | stub `globalThis.fetch`，用收到的 `init.body` 反算 `s2`，断言等于 `init.headers["X-SuperAgent-Signature"]` |
| 必需头齐全且值正确 | 同上 | 逐条比对 §3.3 表；`Authorization` 前缀是 `Bearer `；`X-Route-Target`/`X-Teleai-Run-Unit-Type`/`X-SuperAgent-Sign-Version` 常量值 |
| pathname 前缀断言 | 同上 | baseUrl 换成非 `/superCowork/sapi` → 抛错且错误含实际 URL |
| per-attempt nonce/ts | `teleagent-executor-retry.test.js` | 第一次响应 502、第二次 200 → 两次 `Nonce` 不同、`Timestamp` 非降 |
| 401 → 刷新 → 重试一次 | 同上 | 断言 `refreshCredentials` 被调 1 次、retry 1 次；刷新失败 → `needs-reauth` 回调被调 |
| 五类错误映射 | `teleagent-errors.test.js` | fixture 响应体 → `{status,type,code}` 逐条 |
| 限流/熔断 | `teleagent-ratelimit.test.js` | 并发 3/上限 2 → 第 3 个 429 且 `markAccountUnavailable` 零调用；3 连 401 → 第 4 次零上游 |
| 迁移 015 | `teleagent-migration.test.js` | 三类旧行 → §4.3 结果；跑两遍字节不变 |
| 脱敏 | `teleagent-redaction.test.js` | `GET` 两路由响应 JSON 全文不含 token；`psd` 无 `portalToken/operToken` |
| `/v1/models` 过滤 | `teleagent-models.test.js` | 仅门户 → 不列；有 SSO → 5 条；`disabledModels` → 不列 |
| 模型白名单 | `teleagent-model-guard.test.js` | `teleagent/unknown` → 404 且 fetch 未被调用 |
| 本机读取分支 | `teleagent-desktop.test.js` | 注入假 `decrypt`/假 `fs` → 六个返回码；锁文件 → `DESKTOP_LOCKED` |

**mock 的天花板**：以上全部通过，只能证明「我们按自己理解的协议自洽」。**不能**证明上游接受这套签名。

### 6.2 必须真实账号才能验的（发布验收，不进 CI）

| 项 | 为什么必须真号 | 记录方式 |
|---|---|---|
| 签名是否被上游接受 | 协议未公开，唯一证据是 200 | 抓一次成功请求的 `requestId` + `appVersion` + 时间 |
| `token-refresh` 端点语义（能否只刷 SSO） | 参考实现说法不一致 | 记录刷新前后 `exp` 变化、是否轮换 |
| 五类错误的真实码 | 码表来自参考实现，未覆盖全部 | 每类至少一条真实响应（脱敏） |
| 模型可调性遍历（ACC-TA-007） | 目录 ≠ 权限 | 每个模型 `max_tokens:1` 记录状态 |
| 桌面端目录/token.json 字段（D-11） | 各版本安装形态不同 | 目录树 + 字段名（值打码） |
| 书签能否读到 SSO（HttpOnly，D-13） | 浏览器行为 | 记录哪些 Cookie 含 `HttpOnly` |

### 6.3 没有真实账号时如何保证不「假绿」

四条机制，缺一不可：

1. **golden vector 必须来自真实录制**。`tests/fixtures/teleagent/signature.json` 里每条带 `capturedAt`、`appVersion`、`requestId`、`accountTail`（账号尾号，不是 token）。文件里没有录制信息 → 该用例 `it.skip`，且**发布闸门要求 skip 计数为 0**（`verify-no-regression.mjs` 允许新测试，但发布清单要单独检查 skip）。
2. **禁止自证式断言**。不允许「用被测函数生成期望值再比对」。期望值只能来自：录制 fixture、或用**独立实现的 10 行参考脚本**（测试文件内直接 `crypto.createHmac` 手写，不复用被测函数）。
3. **必须有反向用例**。签名测试里至少三条「改一个字节就该失败」：改 body、改 pathname、改 ts。只测正例的签名测试等于没测。
4. **真实链路单列为人工验收单**。ACC-TA-022～028（建议新增编号）写成 checklist，附账号尾号、时间、截图，由验收人签字；CI 里不出现「假装通过」的 live 测试。任何标记 `TELEAGENT_LIVE=1` 的用例默认 skip，只在验收机手动跑。

### 6.4 命令清单（提交前按序）

```bash
npm run check:open-sse                     # B1 起必须 PASS（白名单已更新）
npx eslint .
cd tests && npx vitest run unit/teleagent-signing.test.js unit/teleagent-errors.test.js unit/teleagent-ratelimit.test.js
node tests/__baseline__/verify-no-regression.mjs <results.json>
node tests/__baseline__/verify-providers.mjs          # B1 需先 --snapshot 重基
node scripts/audit-capabilities.mjs --check
```

基线影响（必须同提交处理，否则 CI 必红）：

- `tests/__baseline__/verify-providers.mjs`：新增 `teleagent` 条目 → `+ provider added: teleagent`；用 `--snapshot` 重基并把 diff 写进提交说明。
- `tests/unit/capability-floor-allowlist.test.js`：5 个模型若没有 capabilities 行会落入 `floor` 并失败。**处理方式**：在 `scripts/audit-capabilities.mjs` 的 `ALLOWLIST` 增加 5 条（带理由「TeleAgent 目录 2026-12-18，能力字段待真机核对」+ 复核日期）。**不要**去改 `open-sse/providers/capabilities.js`——那是又一次边界越界。
- `tests/__baseline__/verify-alias.mjs` / `verify-oauth-urls.mjs`：无 oauth 块、alias 与 id 同名，预期不受影响；若出现 diff 说明 alias 写错。

---

## 7. 风险与回滚

### 7.1 会导致请求失败的点

| # | 风险 | 触发 | 表现 | 回滚 |
|---|---|---|---|---|
| R-01 | 两段 HMAC 细节与上游不一致（D-16） | 首请求 | 全量 401/`40104` | 关掉 `LOCAL_CHAT_MODEL_PROVIDERS` 里的 teleagent（一个 Set 项），聊天立刻回退到「不支持」，签到不受影响 |
| R-02 | body 序列化被后续改动打破 | 有人往 `buildHeaders` 后插改写 | 全量签名不匹配 | 由 §3.4 的反算测试在 CI 拦住；线上回滚同上 |
| R-03 | nonce 复用（若有人把签名移出重试循环） | 重试 | 重放拒绝 | 同上；测试 §6.1「per-attempt nonce」守 |
| R-04 | 本机时钟偏差 | 用户机器时间不准 | 401/协议不匹配 | 文案提示校准；不改代码 |
| R-05 | 网关 apiKey 失效/轮换 | 上游变化 | 全量 401 | config/env 单点改；**不**允许在 UI 暴露该 key |
| R-06 | 迁移 015 误清 `accessToken` | 迁移误判「门户当 JWT」 | 部分连接变「需重新授权」 | 迁移前先 `backup.js` 备份；误判条件收窄为「accessToken 不含两个 `.`」且「与 apiKey 解析值相同」二者**同时**满足才清（保守优先） |
| R-07 | 设备标识漂移 | 重新授权时误生成 | 上游判定新设备 → 登录失效 | 身份模块只读已有值；`commit` 更新路径显式跳过 `deviceId/installId` |
| R-08 | 限流误判 | 常量太小 | 正常用户频繁 429 | 常量在 config，改一处；返回文案已注明「本地限流」便于定位 |
| R-09 | 401 熔断阈值过低 | 上游偶发 401 | 账号被提前锁 | 阈值/冷却在 config；熔断只写状态，不删凭据 |
| R-10 | 新增 registry 条目打破能力审计/基线 | B1 提交 | CI 红 | 同提交重基 + ALLOWLIST（§6.4） |

### 7.2 会导致账号风险的点

| # | 风险 | 缓解 | 不可回滚的后果 |
|---|---|---|---|
| A-01 | 高频自动化触发风控（`40105`） | §5 三重限流 + 执行器内不重试 + 不做目录探测 | 账号临时受限 |
| A-02 | 多账号共用同一设备标识 | §3.5 不同账号独立派生 | 可能连带封禁 |
| A-03 | 被判定为自动化登录 | 路径 A 用真实浏览器会话窗/书签，不做协议模拟登录 | — |
| A-04 | 40109 封禁 | 终态禁用，停止签到与重试；文案引导申诉，**不**提供换设备标识规避 | 无法在本工具内恢复 |

### 7.3 回滚方式（按粒度）

| 粒度 | 操作 | 影响面 |
|---|---|---|
| 关聊天 | 从 `LOCAL_CHAT_MODEL_PROVIDERS` 移除 `teleagent` | `/v1/models` 立即不输出；签到、凭据、UI 均不受影响 |
| 关单条路径 | 环境变量/设置里关 `browser` 或 `desktop`，卡片置灰并显示原因 | 另一条路径仍可用（TA-REQ-002 验收 5） |
| 关引擎改动 | revert 掉 `open-sse/executors/teleagent.js` + `index.js` 3 行 + 白名单三处 | 回到「只有签到」的现状；数据库字段保留不报错 |
| 关数据 | 迁移不回滚（迁移框架无 down）；如需回退，从 `backup.js` 的备份恢复 | 明确代价：迁移后新增的字段在旧版本被忽略，不破坏旧版本读取 |

**回滚纪律**：任何回滚都不得使用「整文件取旧版」或批量还原提交（`AGENTS.md` 禁止项），必须是精确 revert。

---

## 8. 工作量与拆分

按「可独立提交、可独立验证」的块拆分。规模用改动面表示（文件数 / 新增行量级 / 风险），不估工时。

| 块 | 内容 | 规模 | 依赖 | 可独立提交 | 主要验证 |
|---|---|---|---|---|---|
| **C0** | 边界提案签字 + 协议真机核对记录 | 0 代码 / 2 文档 | — | 是 | 签字记录、抓包记录 |
| **C1** | `open-sse/config/teleagentConfig.js` + `registry/teleagent.js` + 重生成 index + 白名单三件套 | 2 新 / 3 改 / ≈200 行 / 中风险 | C0 | 是 | `verify-providers --snapshot`、`audit-capabilities --check` |
| **C2** | 字段契约 + `parseTeleagentCredential` 拆分 + 迁移 015 + 两处脱敏 | 1 新 / 4 改 / ≈250 行 / 中风险 | C1 | 是 | 迁移三态、脱敏 grep |
| **C3** | `teleagentIdentity.js` + `commit` 写入格式 + 导出导入 | 1 新 / 2 改 / ≈150 行 / 低 | C2 | 是 | 设备标识稳定性（重启/重授权/换路径） |
| **C4a** | 粘贴结构化入口 | 0 新 / 2 改 / ≈80 行 / 低 | C2 | 是 | 两种粘贴输入字段正确 |
| **C4b** | 路径 B：`teleagentDesktop.js` + probe/import 路由 | 1 新 / 2 新路由 / ≈400 行 / 中高（平台差异） | C2 | 是 | 六码 + 注入解密 |
| **C4c** | 路径 A：会话池注册 + stash + 5 个路由 + 壳 autoCapture | 1 新服务 / 5 新路由 / 2 改（desktop+registry）/ ≈450 行 / 中高 | C2 | 是 | stash TTL、取消不落库、壳收割 |
| **C5** | `executors/teleagent.js` + `executors/index.js` 3 行 | 1 新 / 1 改 / ≈300 行 / **高风险**（签名） | C0、C1 | 是 | 签名 golden + 反算 + 重试 nonce |
| **C6** | 目录对齐：`LOCAL_CHAT_MODEL_PROVIDERS` + models 过滤 + 白名单 404 | 0 新 / 3 改 / ≈120 行 / 中 | C1、C2 | 是 | models 三态、未知模型零上游 |
| **C7** | 错误映射 `teleagentErrors.js` + `parseError` + 五类文案 | 1 新 / 2 改 / ≈300 行 / 中 | C5 | 是 | 五类 fixture、403 重建响应体 |
| **C8** | 风控 `teleagentRateLimit.js` + `chat.js` 三闸门 + 签到短路 | 1 新 / 3 改 / ≈250 行 / 中 | C5、C7 | 是 | 限流不污染账号、401 熔断 |
| **C9** | UI：`TeleagentConnectModal` + 详情页 + ConnectionRow 徽标 | 1 新 / 2 改 / ≈700 行 / 中 | C4a/b/c、C7 | 是 | ACC-TA-013/015/018/020/021 手动清单 |
| **C10** | 文档收尾：ARCHITECTURE 冲突项 C-01、旧文档头注（C-TA-02） | 2 改 / 小 | C9 | 是 | — |

**建议提交顺序与批次**

1. 批 1（无引擎、可先上）：C2 → C3 → C4a → C4b → C4c（此时聊天仍关闭，用户可先用「双路径 + 签到」）。
2. 批 2（需签字）：C1 → C5 → C6 → C7 → C8（一次性打通聊天，逐块提交，每块各自跑 §6.4）。
3. 批 3：C9 → C10。

**为什么把 C1 放批 2 而不是批 1**：C1 一提交就会让 `check:open-sse` 从红变依赖白名单，若 C0 签字还没落，后续所有提交都会被闸门挡；把无引擎的 C2–C4 先落地，签字期间团队仍可推进双路径体验与数据层。

---

## 附：与需求/设计的差异与待确认

| 编号 | 事项 | 本文处理 |
|---|---|---|
| D-16 | 签名四个细节（ts 单位、段 1 编码、`X-Token` 取值、网关 key 来源） | §3.7 列为 S0-b 门禁；代码把三处编码收敛为常量，核对后改一处 |
| D-17 | 408/`40104` 是否同时存在，文案是否要区分 | 本文按 §5.4 分别映射；真实码核对后合并或拆开 |
| D-18 | 桌面端是否真的存在 `token.json`（D-11/D-12） | 路径 B 按候选路径探测 + 如实报错，不宣称「一定支持」 |
| D-19 | 同账号多连接是否允许（D-15） | 本文按「归并更新同一行」，v1 不提供多行 |
| C-01 | `ARCHITECTURE.md:553` 仍写「明文持久化」 | C10 修正，不在本方案内单方面改 |
